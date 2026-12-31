import { check } from '../../platform-core/protocol.mjs'
import { normalizeActorId } from './owner-feedback.mjs'

const DAY_MS = 86_400_000
const DEFAULT_TZ_OFFSET_MIN = 480 // UTC+8 logical day boundary

// Bili risk-control / anti-spam error codes that immediately halt public writes.
export const RISK_CONTROL_CODES = Object.freeze([12015, 12051, 10031])
const RISK_CODE_SET = new Set(RISK_CONTROL_CODES.map(String))

export const DEFAULT_HEAT_THRESHOLD = Object.freeze({
  minPlay: 1_000_000,
  minComments: 1_000,
})

function validateNonNegInt(value, code) {
  check(Number.isSafeInteger(value) && value >= 0, code)
  return value
}

/**
 * Deterministic YYYY-MM-DD key in the configured fixed timezone offset.
 */
export function logicalDayKey(ms, tzOffsetMin = DEFAULT_TZ_OFFSET_MIN) {
  check(Number.isSafeInteger(ms) && ms > 0, 'invalid_time')
  const shifted = new Date(ms + tzOffsetMin * 60_000)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Validate and normalize user-visible public text (preserves newlines, strips NUL/control chars).
 */
export function validatePublicText(text, { minLen = 1, maxLen = 1000 } = {}) {
  if (typeof text !== 'string') return { ok: false, reason: 'invalid_text', text: '' }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    return { ok: false, reason: 'control_chars_forbidden', text: '' }
  }
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (normalized.length < minLen) return { ok: false, reason: 'text_too_short', text: normalized }
  if (normalized.length > maxLen) return { ok: false, reason: 'text_too_long', text: normalized }
  return { ok: true, reason: null, text: normalized }
}

/**
 * Detect whether a transport error/code represents a Bili risk-control stop signal.
 */
export function isRiskControlCode(code) {
  if (code === undefined || code === null) return false
  const s = String(code).trim().toUpperCase()
  return RISK_CODE_SET.has(s) || s === 'RISK_CONTROL' || s === 'RATE_LIMITED'
}

/**
 * Unified quota, heat-threshold, cooldown, risk-control and public-send guard.
 *
 * Safety defaults (fail-closed):
 * - `quotas` defaults to `null` (public quota not finalized -> all public sends blocked).
 * - `publicSendEnabled` defaults to `false` (no real send even if quotas are configured).
 * - Zero quotas (e.g. `shareDaily: 0`) strictly allow 0 actions (no `|| 3` fallback).
 */
export function createSocialPolicy({
  quotas = null,
  publicSendEnabled = false,
  requireReviewForOwner = false,
  oncePerPerson = true,
  personCooldownDays = 30,
  sameTargetCooldownDays = 7,
  minPlay = DEFAULT_HEAT_THRESHOLD.minPlay,
  minComments = DEFAULT_HEAT_THRESHOLD.minComments,
  minShareReasonLen = 6,
  tzOffsetMin = DEFAULT_TZ_OFFSET_MIN,
  now = () => Date.now(),
} = {}) {
  check(typeof now === 'function', 'invalid_clock')
  check(typeof publicSendEnabled === 'boolean', 'invalid_public_send_flag')
  check(typeof requireReviewForOwner === 'boolean', 'invalid_review_flag')
  check(typeof oncePerPerson === 'boolean', 'invalid_once_per_person')
  validateNonNegInt(personCooldownDays, 'invalid_person_cooldown')
  validateNonNegInt(sameTargetCooldownDays, 'invalid_target_cooldown')
  validateNonNegInt(minPlay, 'invalid_min_play')
  validateNonNegInt(minComments, 'invalid_min_comments')
  validateNonNegInt(minShareReasonLen, 'invalid_min_reason_len')

  let configuredQuotas = null
  if (quotas !== null && quotas !== undefined) {
    check(typeof quotas === 'object' && !Array.isArray(quotas), 'invalid_quotas')
    configuredQuotas = Object.freeze({
      shareDaily: validateNonNegInt(quotas.shareDaily ?? 0, 'invalid_share_quota'),
      replyDaily: validateNonNegInt(quotas.replyDaily ?? 0, 'invalid_reply_quota'),
      dynamicDaily: validateNonNegInt(quotas.dynamicDaily ?? 0, 'invalid_dynamic_quota'),
      deleteDaily: validateNonNegInt(quotas.deleteDaily ?? 0, 'invalid_delete_quota'),
    })
  }

  // Daily counters keyed by YYYY-MM-DD -> { share, reply, dynamic, delete }
  const dailyUsage = new Map()
  // Target cooldown map for public shares: targetId -> lastSharedAtMs
  const targetShares = new Map()
  // Non-owner per-person reply cooldown map: actorId -> lastRepliedAtMs
  const personReplies = new Map()
  // Risk-control circuit breaker
  let riskState = { halted: false, code: null, detail: '', haltedAt: null }

  function resolveTime(at) {
    if (at === undefined || at === null) return now()
    check(Number.isSafeInteger(at) && at > 0, 'invalid_time')
    return at
  }

  function bucketFor(ms) {
    const key = logicalDayKey(ms, tzOffsetMin)
    let bucket = dailyUsage.get(key)
    if (!bucket) {
      bucket = { share: 0, reply: 0, dynamic: 0, delete: 0 }
      dailyUsage.set(key, bucket)
      // Keep only recent days to bound memory.
      if (dailyUsage.size > 14) {
        const oldest = dailyUsage.keys().next().value
        dailyUsage.delete(oldest)
      }
    }
    return { key, bucket }
  }

  function effectiveShareLimit(feedbackBand = 'normal') {
    if (!configuredQuotas) return null
    const base = configuredQuotas.shareDaily
    if (feedbackBand === 'paused') return 0
    if (feedbackBand === 'quiet') return Math.min(base, 1)
    return base
  }

  function checkPublicWriteGate() {
    if (riskState.halted) return { ok: false, reason: 'risk_circuit_open' }
    if (!configuredQuotas) return { ok: false, reason: 'public_quota_unset' }
    if (!publicSendEnabled) return { ok: false, reason: 'public_send_disabled' }
    return { ok: true, reason: null }
  }

  function checkQuota(kind, { feedbackBand = 'normal', at } = {}) {
    const ts = resolveTime(at)
    const { key, bucket } = bucketFor(ts)
    if (!configuredQuotas) {
      return Object.freeze({ ok: false, reason: 'public_quota_unset', day: key, used: bucket[kind] ?? 0, limit: null, remaining: 0 })
    }
    let limit
    if (kind === 'share') limit = effectiveShareLimit(feedbackBand)
    else if (kind === 'reply') limit = configuredQuotas.replyDaily
    else if (kind === 'dynamic') limit = configuredQuotas.dynamicDaily
    else if (kind === 'delete') limit = configuredQuotas.deleteDaily
    else check(false, 'invalid_quota_kind')

    const used = bucket[kind]
    if (kind === 'share' && feedbackBand === 'paused') {
      return Object.freeze({ ok: false, reason: 'silence_paused', day: key, used, limit: 0, remaining: 0 })
    }
    const remaining = Math.max(0, limit - used)
    return Object.freeze({
      ok: used < limit,
      reason: used < limit ? null : 'quota_exhausted',
      day: key,
      used,
      limit,
      remaining,
    })
  }

  function checkPersonCooldown(actorId, { isOwner = false, at } = {}) {
    if (isOwner || !oncePerPerson || personCooldownDays === 0) {
      return Object.freeze({ ok: true, reason: null })
    }
    const id = normalizeActorId(actorId)
    if (!id) return Object.freeze({ ok: true, reason: null })
    const ts = resolveTime(at)
    const last = personReplies.get(id)
    if (last !== undefined && ts - last < personCooldownDays * DAY_MS) {
      return Object.freeze({ ok: false, reason: 'person_cooldown_active', lastRepliedAt: last })
    }
    return Object.freeze({ ok: true, reason: null })
  }

  function checkTargetCooldown(targetId, { at } = {}) {
    if (sameTargetCooldownDays === 0) return Object.freeze({ ok: true, reason: null })
    const id = normalizeActorId(targetId)
    if (!id) return Object.freeze({ ok: false, reason: 'invalid_target' })
    const ts = resolveTime(at)
    const last = targetShares.get(id)
    if (last !== undefined && ts - last < sameTargetCooldownDays * DAY_MS) {
      return Object.freeze({ ok: false, reason: 'same_target_cooldown', lastSharedAt: last })
    }
    return Object.freeze({ ok: true, reason: null })
  }

  function checkHeat({ playCount, commentCount } = {}) {
    const validPlay = Number.isSafeInteger(playCount) && playCount >= 0
    const validComments = Number.isSafeInteger(commentCount) && commentCount >= 0
    if (!validPlay || !validComments) {
      return Object.freeze({ ok: false, reason: 'missing_heat_metrics', minPlay, minComments })
    }
    if (playCount < minPlay || commentCount < minComments) {
      return Object.freeze({
        ok: false,
        reason: 'below_heat_threshold',
        playCount,
        commentCount,
        minPlay,
        minComments,
      })
    }
    return Object.freeze({ ok: true, reason: null, playCount, commentCount, minPlay, minComments })
  }

  /**
   * Single unified public-share evaluation used by both preview and publish.
   */
  function evaluateShare({ targetId, playCount, commentCount, reason, feedbackBand = 'normal', forPublish = false, at } = {}) {
    const ts = resolveTime(at)
    const reasons = []

    if (riskState.halted) reasons.push('risk_circuit_open')
    if (feedbackBand === 'paused') reasons.push('silence_paused')

    const reasonCheck = validatePublicText(reason, { minLen: minShareReasonLen, maxLen: 500 })
    if (!reasonCheck.ok) reasons.push(reasonCheck.reason === 'text_too_short' ? 'share_reason_too_short' : reasonCheck.reason)

    const heat = checkHeat({ playCount, commentCount })
    if (!heat.ok) reasons.push(heat.reason)

    const cooldown = checkTargetCooldown(targetId, { at: ts })
    if (!cooldown.ok) reasons.push(cooldown.reason)

    const quota = checkQuota('share', { feedbackBand, at: ts })
    if (!quota.ok && !reasons.includes(quota.reason)) reasons.push(quota.reason)

    if (forPublish) {
      const gate = checkPublicWriteGate()
      if (!gate.ok && !reasons.includes(gate.reason)) reasons.push(gate.reason)
    } else if (!publicSendEnabled && !reasons.includes('public_send_disabled')) {
      reasons.push('public_send_disabled')
    }

    return Object.freeze({
      eligible: reasons.length === 0,
      reasons: Object.freeze(reasons),
      silenceBand: feedbackBand,
      heat,
      cooldown,
      quota,
      requiresReview: true,
    })
  }

  function recordPublished(kind, { targetId = null, actorId = null, isOwner = false, at } = {}) {
    const ts = resolveTime(at)
    const { bucket } = bucketFor(ts)
    if (Object.hasOwn(bucket, kind)) bucket[kind] += 1
    if (kind === 'share') {
      const id = normalizeActorId(targetId)
      if (id) targetShares.set(id, ts)
    }
    if (kind === 'reply' && !isOwner) {
      const id = normalizeActorId(actorId)
      if (id) personReplies.set(id, ts)
    }
  }

  function tripRisk(code, detail = '', at) {
    const ts = resolveTime(at)
    riskState = {
      halted: true,
      code: String(code ?? 'RISK_CONTROL'),
      detail: String(detail ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 160),
      haltedAt: ts,
    }
    return Object.freeze({ ...riskState })
  }

  function clearRisk() {
    riskState = { halted: false, code: null, detail: '', haltedAt: null }
    return Object.freeze({ ...riskState })
  }

  function snapshot(feedbackBand = 'normal', at) {
    const ts = resolveTime(at)
    const { key, bucket } = bucketFor(ts)
    const shareLimit = effectiveShareLimit(feedbackBand)
    return Object.freeze({
      day: key,
      publicQuotaConfigured: configuredQuotas !== null,
      publicSendEnabled,
      requireReviewForOwner,
      oncePerPerson,
      personCooldownDays,
      sameTargetCooldownDays,
      heatThreshold: Object.freeze({ minPlay, minComments }),
      quotas: configuredQuotas ? Object.freeze({
        share: Object.freeze({ used: bucket.share, limit: shareLimit, baseLimit: configuredQuotas.shareDaily }),
        reply: Object.freeze({ used: bucket.reply, limit: configuredQuotas.replyDaily }),
        dynamic: Object.freeze({ used: bucket.dynamic, limit: configuredQuotas.dynamicDaily }),
        delete: Object.freeze({ used: bucket.delete, limit: configuredQuotas.deleteDaily }),
      }) : null,
      riskControl: Object.freeze({ ...riskState }),
    })
  }

  return Object.freeze({
    get publicQuotaConfigured() { return configuredQuotas !== null },
    get publicSendEnabled() { return publicSendEnabled },
    get requireReviewForOwner() { return requireReviewForOwner },
    isRiskHalted: () => riskState.halted,
    checkPublicWriteGate,
    checkQuota,
    checkPersonCooldown,
    checkTargetCooldown,
    checkHeat,
    evaluateShare,
    recordPublished,
    tripRisk,
    clearRisk,
    snapshot,
  })
}
