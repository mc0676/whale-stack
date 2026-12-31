import { check } from '../../platform-core/protocol.mjs'
import { createFeedbackTracker, normalizeActorId } from './owner-feedback.mjs'
import { createSocialPolicy, isRiskControlCode, validatePublicText } from './policy.mjs'
import { createModerationQueue } from './moderation.mjs'

export const SOCIAL_SERVICE_BRAND = Symbol.for('whale.bili.social.service.v1')

const MAX_KNOWN_ITEMS = 500
const NOTIFICATION_KINDS = new Set(['all', 'reply', 'mention', 'like', 'dynamic'])
const DRAFT_STATUS_FILTERS = new Set(['all', 'pending', 'approved', 'rejected', 'published'])

function cleanLabel(text, fallback = '') {
  const raw = typeof text === 'string' && text.trim() ? text : fallback
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
}

function canonicalResource(kind, id) {
  return Object.freeze({
    version: 1,
    platform: 'bili',
    kind,
    id,
    label: cleanLabel(`${kind}:${id}`),
  })
}

function isProtocolToken(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/.test(value)
}

function clampLimit(limit, fallback = 20, max = 50) {
  if (!Number.isSafeInteger(limit) || limit <= 0) return fallback
  return Math.min(limit, max)
}

function toSafeInt(v) {
  return Number.isSafeInteger(v) && v >= 0 ? v : null
}

function notificationSignal(kind) {
  if (kind === 'reply') return { channel: 'bili_comment', signalKind: 'reply' }
  if (kind === 'mention') return { channel: 'bili_mention', signalKind: 'mention' }
  if (kind === 'dynamic') return { channel: 'bili_dynamic', signalKind: 'dynamic_reply' }
  if (kind === 'like') return { channel: 'bili_like', signalKind: 'like' }
  return null
}

/**
 * Create the unified offline Bili social service.
 *
 * All external reads/writes go strictly through the injected `transport` callbacks.
 * Never performs live network I/O, shell execution, or direct credential/filesystem reads.
 */
export function createSocialService({
  ownerId = null,
  selfId = null,
  transport = {},
  quotas = null,
  publicSendEnabled = false,
  requireReviewForOwner = false,
  oncePerPerson = true,
  personCooldownDays = 30,
  sameTargetCooldownDays = 7,
  minPlay,
  minComments,
  minShareReasonLen,
  quietAfterDays = 3,
  pauseAfterDays = 7,
  tzOffsetMin,
  now = () => Date.now(),
} = {}) {
  check(transport && typeof transport === 'object', 'invalid_transport')
  check(typeof now === 'function', 'invalid_clock')

  const feedback = createFeedbackTracker({
    ownerId,
    selfId,
    quietAfterDays,
    pauseAfterDays,
    now,
  })

  const policy = createSocialPolicy({
    quotas,
    publicSendEnabled,
    requireReviewForOwner,
    oncePerPerson,
    personCooldownDays,
    sameTargetCooldownDays,
    minPlay,
    minComments,
    minShareReasonLen,
    tzOffsetMin,
    now,
  })

  const moderation = createModerationQueue({
    ownerId,
    now,
  })

  // Bounded cache of normalized resource metadata observed during reads.
  const knownItems = new Map()
  // Track already-ingested notification IDs so repeated listNotifications calls don't double-count weak signals.
  const seenNotificationIds = new Set()
  // Prevent concurrent double-publish of the same approved draft while transport is in-flight.
  const inflightDraftIds = new Set()

  function rememberItemMeta(id, meta) {
    const key = normalizeActorId(id)
    if (!key) return
    const prev = knownItems.get(key) ?? {}
    const merged = { ...prev, id: key }
    for (const [k, v] of Object.entries(meta)) {
      if (v !== null && v !== undefined) merged[k] = v
    }
    knownItems.set(key, merged)
    if (knownItems.size > MAX_KNOWN_ITEMS) {
      const oldest = knownItems.keys().next().value
      knownItems.delete(oldest)
    }
  }

  async function resolveMeta(ref, signal, { requireHeat = false, requireAuthor = false } = {}) {
    const cached = knownItems.get(ref.id) ?? null
    const hasHeat = cached && cached.playCount !== undefined && cached.playCount !== null &&
      cached.commentCount !== undefined && cached.commentCount !== null
    const hasAuthor = cached && cached.authorId !== undefined && cached.authorId !== null
    if (cached && (!requireHeat || hasHeat) && (!requireAuthor || hasAuthor)) return cached
    if (typeof transport.getItemMeta === 'function') {
      const fetched = await transport.getItemMeta({ id: ref.id, kind: ref.kind, signal })
      if (signal?.aborted) check(false, 'aborted')
      if (fetched && typeof fetched === 'object') {
        const meta = {
          kind: fetched.kind ?? ref.kind,
          authorId: normalizeActorId(fetched.authorId ?? fetched.mid),
          subjectId: normalizeActorId(fetched.subjectId ?? fetched.targetId ?? ref.id),
          playCount: toSafeInt(fetched.playCount ?? fetched.play),
          commentCount: toSafeInt(fetched.commentCount ?? fetched.comments),
          title: cleanLabel(fetched.title ?? fetched.label, ref.label ?? ''),
        }
        rememberItemMeta(ref.id, meta)
        return knownItems.get(ref.id) ?? null
      }
    }
    return cached
  }

  function handleTransportOutcome(kind, res, contextMeta) {
    const errCode = res?.errorCode ?? res?.code
    if (isRiskControlCode(errCode)) {
      const risk = policy.tripRisk(errCode, res?.detail ?? res?.message ?? '', now())
      return Object.freeze({
        ok: false,
        sent: false,
        status: 'risk_halted',
        reason: 'risk_circuit_open',
        riskCode: risk.code,
      })
    }
    if (!res || res.ok !== true) {
      return Object.freeze({
        ok: false,
        sent: false,
        status: 'failed',
        reason: typeof errCode === 'string' && errCode ? errCode : 'transport_failed',
      })
    }

    const ts = now()
    policy.recordPublished(kind, {
      targetId: contextMeta.targetId ?? null,
      actorId: contextMeta.actorId ?? null,
      isOwner: Boolean(contextMeta.isOwner),
      at: ts,
    })
    if (kind === 'share') feedback.noteShareSent(ts)
    return Object.freeze({
      ok: true,
      sent: true,
      status: 'published',
      receiptId: normalizeActorId(res.receiptId ?? res.id ?? res.rpid) ?? null,
      publishedAt: ts,
    })
  }

  // ── Read APIs ────────────────────────────────────────────────────────────

  async function listNotifications({ kind = 'all', limit = 20, unreadOnly = false, signal } = {}) {
    check(NOTIFICATION_KINDS.has(kind), 'invalid_notification_kind')
    const hasNotifications = typeof transport.notifications === 'function'
    const hasListNotifications = typeof transport.listNotifications === 'function'
    check(hasNotifications || hasListNotifications, 'service_unavailable')
    if (signal?.aborted) check(false, 'aborted')

    const max = clampLimit(limit, 20, 50)
    const opts = { kind, limit: max, unreadOnly: Boolean(unreadOnly), signal }
    const raw = hasNotifications
      ? await transport.notifications(opts)
      : await transport.listNotifications(opts)
    if (signal?.aborted) check(false, 'aborted')
    const rawList = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : [])
    const list = rawList.slice(0, max)

    let ownerCount = 0
    let unreadCount = 0
    const items = []
    const resources = []
    const emittedResourceIds = new Set()

    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const id = normalizeActorId(entry.id)
      if (!id) continue
      const itemKind = NOTIFICATION_KINDS.has(entry.kind) && entry.kind !== 'all' ? entry.kind : 'reply'
      const unread = Boolean(entry.unread)
      if (kind !== 'all' && itemKind !== kind) continue
      if (unreadOnly && !unread) continue

      const authorId = normalizeActorId(entry.authorId ?? entry.mid)
      const role = feedback.classify(authorId)
      const isOwner = role === 'owner'
      const at = Number.isSafeInteger(entry.at) && entry.at > 0 ? entry.at : null
      const subjectId = normalizeActorId(entry.subjectId)
      const subjectKind = typeof entry.subjectKind === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(entry.subjectKind)
        ? entry.subjectKind
        : 'video'
      const text = cleanLabel(entry.text ?? entry.snippet, '')

      if (isOwner) ownerCount += 1
      if (unread) unreadCount += 1

      // Auto-feed verified owner notifications into the unified feedback tracker (once per notification ID).
      if (isOwner && !seenNotificationIds.has(id)) {
        seenNotificationIds.add(id)
        if (seenNotificationIds.size > MAX_KNOWN_ITEMS) {
          const first = seenNotificationIds.values().next().value
          seenNotificationIds.delete(first)
        }
        const sig = notificationSignal(itemKind)
        if (sig) {
          feedback.recordInteraction({
            actorId: authorId,
            channel: sig.channel,
            kind: sig.signalKind,
            at: at ?? now(),
            subjectId: subjectId ?? id,
            note: text,
          })
        }
      }

      if (isProtocolToken(id) && !emittedResourceIds.has(id)) {
        emittedResourceIds.add(id)
        resources.push(canonicalResource('notification', id))
      }
      rememberItemMeta(id, {
        kind: 'notification',
        notificationKind: itemKind,
        authorId,
        subjectId: subjectId ?? id,
        commentId: normalizeActorId(entry.commentId) ?? id,
        text,
      })

      if (subjectId && subjectId !== id) {
        if (isProtocolToken(subjectId) && !emittedResourceIds.has(subjectId)) {
          emittedResourceIds.add(subjectId)
          resources.push(canonicalResource(subjectKind, subjectId))
        }
        rememberItemMeta(subjectId, {
          kind: subjectKind,
          playCount: toSafeInt(entry.playCount),
          commentCount: toSafeInt(entry.commentCount),
        })
      }

      items.push(Object.freeze({
        id,
        kind: itemKind,
        authorRole: role,
        isOwner,
        replyPolicy: isOwner && !policy.requireReviewForOwner ? 'owner_direct_candidate' : 'review_required',
        unread,
        at,
        subjectId,
        text,
      }))
    }

    const fb = feedback.snapshot()
    return Object.freeze({
      items: Object.freeze(items),
      resources: Object.freeze(resources),
      total: items.length,
      ownerCount,
      unreadCount,
      feedbackBand: fb.band,
    })
  }

  async function listComments({ subject, limit = 20, signal } = {}) {
    check(subject && typeof subject === 'object' && normalizeActorId(subject.id), 'invalid_subject')
    check(typeof transport.listComments === 'function', 'service_unavailable')
    if (signal?.aborted) check(false, 'aborted')

    const max = clampLimit(limit, 20, 50)
    const raw = await transport.listComments({ subjectId: subject.id, subjectKind: subject.kind, limit: max, signal })
    if (signal?.aborted) check(false, 'aborted')
    const list = Array.isArray(raw) ? raw.slice(0, max) : []

    const items = []
    const resources = []
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const id = normalizeActorId(entry.id)
      if (!id) continue
      const authorId = normalizeActorId(entry.authorId ?? entry.mid)
      const role = feedback.classify(authorId)
      const isOwner = role === 'owner'
      const text = cleanLabel(entry.text, '')
      const at = Number.isSafeInteger(entry.at) && entry.at > 0 ? entry.at : null

      resources.push(canonicalResource('comment', id))
      rememberItemMeta(id, {
        kind: 'comment',
        authorId,
        subjectId: subject.id,
        text,
      })

      items.push(Object.freeze({
        id,
        authorRole: role,
        isOwner,
        isSelf: role === 'self',
        replyPolicy: isOwner && !policy.requireReviewForOwner ? 'owner_direct_candidate' : 'review_required',
        at,
        text,
      }))
    }

    return Object.freeze({
      subjectId: subject.id,
      items: Object.freeze(items),
      resources: Object.freeze(resources),
      total: items.length,
    })
  }

  async function listDynamics({ limit = 20, includeSelf = false, signal } = {}) {
    check(typeof transport.listDynamics === 'function', 'service_unavailable')
    if (signal?.aborted) check(false, 'aborted')

    const max = clampLimit(limit, 20, 50)
    const raw = await transport.listDynamics({ limit: max, includeSelf: Boolean(includeSelf), signal })
    if (signal?.aborted) check(false, 'aborted')
    const list = Array.isArray(raw) ? raw.slice(0, max) : []

    const items = []
    const resources = []
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      const id = normalizeActorId(entry.id)
      if (!id) continue
      const authorId = normalizeActorId(entry.authorId ?? entry.mid)
      const role = feedback.classify(authorId)
      if (!includeSelf && role === 'self') continue
      const text = cleanLabel(entry.text, '')
      const at = Number.isSafeInteger(entry.at) && entry.at > 0 ? entry.at : null

      resources.push(canonicalResource('dynamic', id))
      rememberItemMeta(id, {
        kind: 'dynamic',
        authorId,
        subjectId: id,
        playCount: toSafeInt(entry.playCount),
        commentCount: toSafeInt(entry.commentCount),
        text,
      })

      items.push(Object.freeze({
        id,
        authorRole: role,
        isOwner: role === 'owner',
        isSelf: role === 'self',
        at,
        text,
      }))
    }

    return Object.freeze({
      items: Object.freeze(items),
      resources: Object.freeze(resources),
      total: items.length,
    })
  }

  async function evaluateShare({ subject, reason, signal } = {}) {
    check(subject && typeof subject === 'object' && normalizeActorId(subject.id), 'invalid_subject')
    check(['video', 'dynamic'].includes(subject.kind), 'invalid_share_subject')
    if (signal?.aborted) check(false, 'aborted')

    const meta = await resolveMeta(subject, signal, { requireHeat: true })
    const fb = feedback.snapshot()
    const evalRes = policy.evaluateShare({
      targetId: subject.id,
      playCount: meta?.playCount ?? null,
      commentCount: meta?.commentCount ?? null,
      reason,
      feedbackBand: fb.band,
      forPublish: false,
      at: now(),
    })

    return Object.freeze({
      subjectId: subject.id,
      mode: 'preview_only',
      eligible: evalRes.eligible,
      reasons: evalRes.reasons,
      silenceBand: evalRes.silenceBand,
      heat: evalRes.heat,
      cooldown: evalRes.cooldown,
      quota: evalRes.quota,
      requiresReview: evalRes.requiresReview,
    })
  }

  function listDrafts({ status = 'all', limit = 50 } = {}) {
    check(DRAFT_STATUS_FILTERS.has(status), 'invalid_draft_status')
    const items = moderation.list({ status, limit: clampLimit(limit, 50, 200) })
    const resources = items.map((d) => canonicalResource('draft', d.id))
    return Object.freeze({
      items,
      resources: Object.freeze(resources),
      counts: moderation.counts(),
    })
  }

  function getStatus() {
    const fb = feedback.snapshot()
    const pol = policy.snapshot(fb.band)
    const counts = moderation.counts()
    const pendingDrafts = moderation.list({ status: 'pending', limit: 20 })
    return Object.freeze({
      ownerConfigured: fb.ownerConfigured,
      feedback: fb,
      policy: pol,
      moderation: Object.freeze({
        ...counts,
        pendingIds: Object.freeze(pendingDrafts.map((d) => d.id)),
      }),
      resources: Object.freeze(pendingDrafts.map((d) => canonicalResource('draft', d.id))),
    })
  }

  // ── Publish / Draft / Delete APIs (strictly gated) ───────────────────────

  async function replyComment({ comment, body, draftOnly = false, signal } = {}) {
    check(comment && typeof comment === 'object' && normalizeActorId(comment.id), 'invalid_comment')
    check(['comment', 'notification'].includes(comment.kind), 'invalid_comment_kind')
    if (signal?.aborted) check(false, 'aborted')

    const textCheck = validatePublicText(body, { minLen: 1, maxLen: 500 })
    if (!textCheck.ok) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: textCheck.reason })
    }
    if (policy.isRiskHalted()) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'risk_circuit_open' })
    }

    const meta = await resolveMeta(comment, signal, { requireAuthor: true })
    const authorId = meta?.authorId ?? null
    const role = feedback.classify(authorId)
    const isOwnerTarget = role === 'owner'

    if (role === 'self') {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'cannot_reply_self' })
    }

    const cooldown = policy.checkPersonCooldown(authorId, { isOwner: isOwnerTarget, at: now() })
    if (!cooldown.ok) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: cooldown.reason, isOwnerTarget })
    }

    const mustReview = draftOnly || !isOwnerTarget || policy.requireReviewForOwner
    if (mustReview) {
      const { draft, deduplicated } = moderation.enqueue({
        kind: 'reply',
        subjectId: comment.id,
        subjectKind: comment.kind,
        targetActorId: authorId,
        isOwnerTarget,
        body: textCheck.text,
        at: now(),
      })
      return Object.freeze({
        ok: true,
        sent: false,
        status: 'queued_for_review',
        draftId: draft.id,
        deduplicated,
        isOwnerTarget,
        resource: canonicalResource('draft', draft.id),
      })
    }

    // Owner direct reply path: still strictly gated by public-send lock, quota, and injected transport.
    const gate = policy.checkPublicWriteGate()
    if (!gate.ok) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: gate.reason, isOwnerTarget })
    }
    const quota = policy.checkQuota('reply', { at: now() })
    if (!quota.ok) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: quota.reason, isOwnerTarget })
    }
    if (typeof transport.publishReply !== 'function') {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'transport_unavailable', isOwnerTarget })
    }

    const res = await transport.publishReply({
      commentId: meta?.commentId ?? comment.id,
      subjectId: meta?.subjectId ?? comment.id,
      targetActorId: authorId,
      isOwnerTarget: true,
      body: textCheck.text,
      signal,
    })
    if (signal?.aborted) check(false, 'aborted')
    return handleTransportOutcome('reply', res, { actorId: authorId, isOwner: true })
  }

  async function publishDynamic({ body, signal } = {}) {
    if (signal?.aborted) check(false, 'aborted')
    const textCheck = validatePublicText(body, { minLen: 1, maxLen: 1000 })
    if (!textCheck.ok) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: textCheck.reason })
    }
    if (policy.isRiskHalted()) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'risk_circuit_open' })
    }

    // Public dynamics always queue for owner review first; actual publish goes through publishApprovedDraft.
    const { draft, deduplicated } = moderation.enqueue({
      kind: 'dynamic',
      body: textCheck.text,
      at: now(),
    })
    return Object.freeze({
      ok: true,
      sent: false,
      status: 'queued_for_review',
      draftId: draft.id,
      deduplicated,
      resource: canonicalResource('draft', draft.id),
    })
  }

  async function sharePublic({ subject, body, reason, draftOnly = false, signal } = {}) {
    check(subject && typeof subject === 'object' && normalizeActorId(subject.id), 'invalid_subject')
    check(['video', 'dynamic'].includes(subject.kind), 'invalid_share_subject')
    if (signal?.aborted) check(false, 'aborted')

    const textCheck = validatePublicText(body, { minLen: 1, maxLen: 500 })
    if (!textCheck.ok) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: textCheck.reason })
    }
    if (policy.isRiskHalted()) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'risk_circuit_open' })
    }

    const meta = await resolveMeta(subject, signal, { requireHeat: true })
    const fb = feedback.snapshot()
    const evalRes = policy.evaluateShare({
      targetId: subject.id,
      playCount: meta?.playCount ?? null,
      commentCount: meta?.commentCount ?? null,
      reason,
      feedbackBand: fb.band,
      forPublish: !draftOnly,
      at: now(),
    })

    // Non-publish-lock blockers (silence pause, low heat, cooldown, short reason, risk) block even drafting.
    const hardBlockers = evalRes.reasons.filter(
      (r) => r !== 'public_quota_unset' && r !== 'public_send_disabled',
    )
    if (hardBlockers.length > 0) {
      return Object.freeze({
        ok: false,
        sent: false,
        status: 'blocked',
        reason: hardBlockers[0],
        reasons: Object.freeze(hardBlockers),
        silenceBand: evalRes.silenceBand,
      })
    }

    // Public shares always require moderation approval before publish.
    const { draft, deduplicated } = moderation.enqueue({
      kind: 'share',
      subjectId: subject.id,
      subjectKind: subject.kind,
      body: textCheck.text,
      reason,
      at: now(),
    })
    return Object.freeze({
      ok: true,
      sent: false,
      status: 'queued_for_review',
      draftId: draft.id,
      deduplicated,
      silenceBand: evalRes.silenceBand,
      resource: canonicalResource('draft', draft.id),
    })
  }

  /**
   * Publish an owner-approved draft. Used both by `bili.social_publish_draft`
   * and by host-side approval execution.
   */
  async function publishApprovedDraft(draftId, { signal } = {}) {
    if (signal?.aborted) check(false, 'aborted')
    if (inflightDraftIds.has(draftId)) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'draft_publish_in_flight', draftId })
    }
    const draft = moderation.get(draftId)
    if (!draft) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'draft_not_found' })
    }
    if (draft.status !== 'approved') {
      return Object.freeze({
        ok: false,
        sent: false,
        status: 'blocked',
        reason: draft.status === 'pending' ? 'review_required' : `draft_${draft.status}`,
        draftId: draft.id,
      })
    }

    const gate = policy.checkPublicWriteGate()
    if (!gate.ok) {
      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: gate.reason, draftId: draft.id })
    }

    const fb = feedback.snapshot()
    inflightDraftIds.add(draft.id)
    try {
      if (draft.kind === 'reply') {
        const cooldown = policy.checkPersonCooldown(draft.targetActorId, { isOwner: draft.isOwnerTarget, at: now() })
        if (!cooldown.ok) {
          return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: cooldown.reason, draftId: draft.id })
        }
        const quota = policy.checkQuota('reply', { at: now() })
        if (!quota.ok) {
          return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: quota.reason, draftId: draft.id })
        }
        if (typeof transport.publishReply !== 'function') {
          return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'transport_unavailable', draftId: draft.id })
        }
        const meta = draft.subjectId ? knownItems.get(draft.subjectId) : null
        const res = await transport.publishReply({
          commentId: meta?.commentId ?? draft.subjectId,
          subjectId: meta?.subjectId ?? draft.subjectId,
          targetActorId: draft.targetActorId,
          isOwnerTarget: draft.isOwnerTarget,
          body: draft.body,
          draftId: draft.id,
          signal,
        })
        if (signal?.aborted) check(false, 'aborted')
        const outcome = handleTransportOutcome('reply', res, {
          actorId: draft.targetActorId,
          isOwner: draft.isOwnerTarget,
        })
        if (outcome.ok) moderation.markPublished(draft.id, { receiptId: outcome.receiptId, at: outcome.publishedAt })
        return Object.freeze({ ...outcome, draftId: draft.id })
      }

      if (draft.kind === 'dynamic') {
        const quota = policy.checkQuota('dynamic', { at: now() })
        if (!quota.ok) {
          return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: quota.reason, draftId: draft.id })
        }
        if (typeof transport.publishDynamic !== 'function') {
          return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'transport_unavailable', draftId: draft.id })
        }
        const res = await transport.publishDynamic({ body: draft.body, draftId: draft.id, signal })
        if (signal?.aborted) check(false, 'aborted')
        const outcome = handleTransportOutcome('dynamic', res, {})
        if (outcome.ok) moderation.markPublished(draft.id, { receiptId: outcome.receiptId, at: outcome.publishedAt })
        return Object.freeze({ ...outcome, draftId: draft.id })
      }

      if (draft.kind === 'share') {
        const meta = draft.subjectId
          ? await resolveMeta({ id: draft.subjectId, kind: draft.subjectKind ?? 'video', label: '' }, signal, { requireHeat: true })
          : null
        const evalRes = policy.evaluateShare({
          targetId: draft.subjectId,
          playCount: meta?.playCount ?? null,
          commentCount: meta?.commentCount ?? null,
          reason: draft.reason,
          feedbackBand: fb.band,
          forPublish: true,
          at: now(),
        })
        if (!evalRes.eligible) {
          return Object.freeze({
            ok: false,
            sent: false,
            status: 'blocked',
            reason: evalRes.reasons[0],
            reasons: evalRes.reasons,
            draftId: draft.id,
          })
        }
        if (typeof transport.publishShare !== 'function') {
          return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'transport_unavailable', draftId: draft.id })
        }
        const res = await transport.publishShare({
          subjectId: draft.subjectId,
          subjectKind: draft.subjectKind,
          body: draft.body,
          reason: draft.reason,
          draftId: draft.id,
          signal,
        })
        if (signal?.aborted) check(false, 'aborted')
        const outcome = handleTransportOutcome('share', res, { targetId: draft.subjectId })
        if (outcome.ok) moderation.markPublished(draft.id, { receiptId: outcome.receiptId, at: outcome.publishedAt })
        return Object.freeze({ ...outcome, draftId: draft.id })
      }

      return Object.freeze({ ok: false, sent: false, status: 'blocked', reason: 'unsupported_draft_kind', draftId: draft.id })
    } finally {
      inflightDraftIds.delete(draft.id)
    }
  }

  async function deleteItem({ item, reason, signal } = {}) {
    check(item && typeof item === 'object' && normalizeActorId(item.id), 'invalid_item')
    check(['draft', 'comment', 'dynamic'].includes(item.kind), 'invalid_delete_kind')
    if (signal?.aborted) check(false, 'aborted')

    // Local pending/approved draft cancellation never touches external transport.
    if (item.kind === 'draft') {
      const res = moderation.reject(item.id, { reason, allowSystemCancel: true, at: now() })
      if (!res.ok) {
        return Object.freeze({ ok: false, deleted: false, status: 'blocked', reason: res.reason })
      }
      feedback.recordRejection({ draftId: item.id, kind: res.draft.kind, reason, at: now() })
      return Object.freeze({ ok: true, deleted: true, status: 'draft_cancelled', itemId: item.id })
    }

    // External delete of a published comment/dynamic requires self-authorship + write gate + quota.
    const meta = await resolveMeta(item, signal, { requireAuthor: true })
    const role = feedback.classify(meta?.authorId)
    if (role !== 'self') {
      return Object.freeze({ ok: false, deleted: false, status: 'blocked', reason: 'not_self_authored' })
    }

    const gate = policy.checkPublicWriteGate()
    if (!gate.ok) {
      return Object.freeze({ ok: false, deleted: false, status: 'blocked', reason: gate.reason })
    }
    const quota = policy.checkQuota('delete', { at: now() })
    if (!quota.ok) {
      return Object.freeze({ ok: false, deleted: false, status: 'blocked', reason: quota.reason })
    }
    if (typeof transport.deleteItem !== 'function') {
      return Object.freeze({ ok: false, deleted: false, status: 'blocked', reason: 'transport_unavailable' })
    }

    const res = await transport.deleteItem({ itemId: item.id, itemKind: item.kind, reason, signal })
    if (signal?.aborted) check(false, 'aborted')
    const outcome = handleTransportOutcome('delete', res, { targetId: item.id })
    return Object.freeze({
      ok: outcome.ok,
      deleted: outcome.ok,
      status: outcome.ok ? 'deleted' : outcome.status,
      reason: outcome.reason ?? null,
      itemId: item.id,
      receiptId: outcome.receiptId ?? null,
    })
  }

  // ── Host-side moderation & feedback controls ─────────────────────────────

  function approveDraft(draftId, { actorId, at } = {}) {
    return moderation.approve(draftId, { actorId, at })
  }

  function rejectDraft(draftId, { actorId, reason = '', at } = {}) {
    const res = moderation.reject(draftId, { actorId, reason, at })
    if (res.ok) {
      feedback.recordRejection({ draftId, kind: res.draft.kind, reason, at })
    }
    return res
  }

  return Object.freeze({
    [SOCIAL_SERVICE_BRAND]: true,
    // Read APIs
    notifications: listNotifications,
    listNotifications,
    listComments,
    listDynamics,
    evaluateShare,
    listDrafts,
    getStatus,
    // Write/draft APIs
    replyComment,
    publishDynamic,
    sharePublic,
    publishApprovedDraft,
    deleteItem,
    // Host-side feedback, moderation, and risk controls
    isOwner: feedback.isOwner,
    classifyActor: feedback.classify,
    recordInteraction: feedback.recordInteraction,
    markAsked: feedback.markAsked,
    recentFeedback: feedback.recent,
    approveDraft,
    rejectDraft,
    tripRisk: policy.tripRisk,
    clearRisk: policy.clearRisk,
  })
}

/**
 * Normalize an injected `service` value from `install({ register, service })`:
 * - Already a `createSocialService` instance -> return directly.
 * - Plain mock/transport object -> wrap safely with fail-closed policy defaults.
 * - Missing/undefined -> wrap empty transport (fail-closed on transport-backed calls).
 */
export function resolveSocialService(service) {
  if (service && service[SOCIAL_SERVICE_BRAND] === true) return service
  if (service && typeof service === 'object') {
    return createSocialService({
      ownerId: service.ownerId ?? null,
      selfId: service.selfId ?? null,
      transport: service,
      quotas: service.quotas ?? null,
      publicSendEnabled: service.publicSendEnabled === true,
      requireReviewForOwner: service.requireReviewForOwner === true,
      oncePerPerson: service.oncePerPerson !== false,
      personCooldownDays: service.personCooldownDays,
      sameTargetCooldownDays: service.sameTargetCooldownDays,
      minPlay: service.minPlay,
      minComments: service.minComments,
      minShareReasonLen: service.minShareReasonLen,
      quietAfterDays: service.quietAfterDays,
      pauseAfterDays: service.pauseAfterDays,
      now: typeof service.now === 'function' ? service.now : undefined,
    })
  }
  return createSocialService({ transport: {} })
}
