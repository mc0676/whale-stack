import { check } from '../../platform-core/protocol.mjs'
import { isOwnerActor, normalizeActorId } from './owner-feedback.mjs'

export const DRAFT_KINDS = Object.freeze(['reply', 'dynamic', 'share'])
export const DRAFT_STATUSES = Object.freeze(['pending', 'approved', 'rejected', 'published'])

const KIND_SET = new Set(DRAFT_KINDS)
const MAX_DRAFTS = 200

function freezeDraft(d) {
  return Object.freeze({
    id: d.id,
    kind: d.kind,
    status: d.status,
    subjectId: d.subjectId,
    subjectKind: d.subjectKind,
    targetActorId: d.targetActorId,
    isOwnerTarget: d.isOwnerTarget,
    body: d.body,
    reason: d.reason,
    createdAt: d.createdAt,
    decidedAt: d.decidedAt,
    publishedAt: d.publishedAt,
    rejectReason: d.rejectReason,
    receiptId: d.receiptId,
  })
}

/**
 * Simplified moderation queue for public social interactions.
 *
 * State transitions:
 *   pending -> approved (owner-only) -> published (single-use)
 *   pending | approved -> rejected
 */
export function createModerationQueue({
  ownerId = null,
  now = () => Date.now(),
  maxDrafts = MAX_DRAFTS,
} = {}) {
  const normalizedOwner = normalizeActorId(ownerId)
  check(typeof now === 'function', 'invalid_clock')
  check(Number.isSafeInteger(maxDrafts) && maxDrafts >= 1, 'invalid_max_drafts')

  let seq = 0
  const drafts = new Map()

  function resolveTime(at) {
    if (at === undefined || at === null) return now()
    check(Number.isSafeInteger(at) && at > 0, 'invalid_time')
    return at
  }

  function pruneIfNeeded() {
    if (drafts.size < maxDrafts) return
    // Evict oldest finalized (rejected/published) draft first.
    for (const [id, d] of drafts) {
      if (d.status === 'rejected' || d.status === 'published') {
        drafts.delete(id)
        return
      }
    }
    check(false, 'moderation_queue_full')
  }

  function enqueue({
    kind,
    subjectId = null,
    subjectKind = null,
    targetActorId = null,
    isOwnerTarget = false,
    body,
    reason = '',
    at,
  } = {}) {
    check(KIND_SET.has(kind), 'invalid_draft_kind')
    check(typeof body === 'string' && body.trim().length > 0, 'invalid_draft_body')
    const ts = resolveTime(at)
    const cleanSubject = normalizeActorId(subjectId)
    const cleanBody = body.trim()

    // Deduplicate identical pending draft for the same kind/subject/body.
    for (const existing of drafts.values()) {
      if (
        existing.status === 'pending' &&
        existing.kind === kind &&
        existing.subjectId === cleanSubject &&
        existing.body === cleanBody
      ) {
        return Object.freeze({ draft: freezeDraft(existing), deduplicated: true })
      }
    }

    pruneIfNeeded()
    seq += 1
    const id = `draft-${seq}`
    const record = {
      id,
      kind,
      status: 'pending',
      subjectId: cleanSubject,
      subjectKind: typeof subjectKind === 'string' ? subjectKind : null,
      targetActorId: normalizeActorId(targetActorId),
      isOwnerTarget: Boolean(isOwnerTarget),
      body: cleanBody,
      reason: typeof reason === 'string' ? reason.trim().slice(0, 300) : '',
      createdAt: ts,
      decidedAt: null,
      publishedAt: null,
      rejectReason: null,
      receiptId: null,
    }
    drafts.set(id, record)
    return Object.freeze({ draft: freezeDraft(record), deduplicated: false })
  }

  /**
   * Owner-only approval. Prevents agent or non-owner self-approval.
   */
  function approve(draftId, { actorId, at } = {}) {
    if (!isOwnerActor(actorId, normalizedOwner)) {
      return Object.freeze({ ok: false, reason: 'owner_approval_required', draft: null })
    }
    const record = drafts.get(draftId)
    if (!record) return Object.freeze({ ok: false, reason: 'draft_not_found', draft: null })
    if (record.status !== 'pending') {
      return Object.freeze({ ok: false, reason: `draft_${record.status}`, draft: freezeDraft(record) })
    }
    record.status = 'approved'
    record.decidedAt = resolveTime(at)
    return Object.freeze({ ok: true, reason: null, draft: freezeDraft(record) })
  }

  function reject(draftId, { actorId = null, reason = '', allowSystemCancel = false, at } = {}) {
    if (!allowSystemCancel && !isOwnerActor(actorId, normalizedOwner)) {
      return Object.freeze({ ok: false, reason: 'owner_approval_required', draft: null })
    }
    const record = drafts.get(draftId)
    if (!record) return Object.freeze({ ok: false, reason: 'draft_not_found', draft: null })
    if (record.status !== 'pending' && record.status !== 'approved') {
      return Object.freeze({ ok: false, reason: `draft_${record.status}`, draft: freezeDraft(record) })
    }
    record.status = 'rejected'
    record.decidedAt = resolveTime(at)
    record.rejectReason = typeof reason === 'string'
      ? reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
      : ''
    return Object.freeze({ ok: true, reason: null, draft: freezeDraft(record) })
  }

  function markPublished(draftId, { receiptId = null, at } = {}) {
    const record = drafts.get(draftId)
    if (!record) return Object.freeze({ ok: false, reason: 'draft_not_found', draft: null })
    if (record.status !== 'approved') {
      return Object.freeze({ ok: false, reason: `draft_${record.status}`, draft: freezeDraft(record) })
    }
    record.status = 'published'
    record.publishedAt = resolveTime(at)
    record.receiptId = normalizeActorId(receiptId)
    return Object.freeze({ ok: true, reason: null, draft: freezeDraft(record) })
  }

  function get(draftId) {
    const record = drafts.get(draftId)
    return record ? freezeDraft(record) : null
  }

  function list({ status = 'all', limit = 50 } = {}) {
    const n = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, maxDrafts) : 50
    const all = [...drafts.values()]
    const filtered = status === 'all' ? all : all.filter((d) => d.status === status)
    return Object.freeze(filtered.slice(-n).map(freezeDraft))
  }

  function counts() {
    let pending = 0
    let approved = 0
    let rejected = 0
    let published = 0
    for (const d of drafts.values()) {
      if (d.status === 'pending') pending += 1
      else if (d.status === 'approved') approved += 1
      else if (d.status === 'rejected') rejected += 1
      else if (d.status === 'published') published += 1
    }
    return Object.freeze({ pending, approved, rejected, published, total: drafts.size })
  }

  return Object.freeze({
    enqueue,
    approve,
    reject,
    markPublished,
    get,
    list,
    counts,
  })
}
