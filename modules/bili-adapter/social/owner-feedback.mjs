import { check } from '../../platform-core/protocol.mjs'

const DAY_MS = 86_400_000
const MAX_HISTORY = 100

export const STRONG_SIGNAL_KINDS = Object.freeze([
  'message',
  'reply',
  'mention',
  'dynamic_reply',
  'note',
])

export const WEAK_SIGNAL_KINDS = Object.freeze([
  'like',
  'reaction',
  'favorite',
])

export const INTERACTION_CHANNELS = Object.freeze([
  'bili_comment',
  'bili_mention',
  'bili_dynamic',
  'bili_dm',
  'bili_like',
  'dm',
  'qq',
  'qq_private',
  'private_chat',
  'local_chat',
  'owner_chat',
  'feedback',
  'host',
])

const STRONG_SET = new Set(STRONG_SIGNAL_KINDS)
const WEAK_SET = new Set(WEAK_SIGNAL_KINDS)
const CHANNEL_SET = new Set(INTERACTION_CHANNELS)

const ACTIVE_PRIVATE_CHAT_CHANNELS = new Set(['qq', 'qq_private', 'private_chat', 'local_chat', 'owner_chat'])
const ACTIVE_DM_CHANNELS = new Set(['bili_dm', 'dm'])
const ACTIVE_FEEDBACK_CHANNELS = new Set(['bili_comment', 'bili_mention', 'bili_dynamic', 'feedback', 'host'])
const ACTIVE_STRONG_KINDS = new Set([...STRONG_SIGNAL_KINDS, 'chat', 'dm', 'feedback', 'react'])
const EXCLUDED_CHANNELS = new Set(['qq_group', 'group', 'group_chat', 'live', 'live_danmaku', 'system', 'scheduler', 'cron'])
const EXCLUDED_KINDS = new Set(['system', 'wake', 'heartbeat', 'auto', 'recalled'])

/**
 * Normalize an actor ID into a clean non-empty string, or return null if invalid.
 * Never trusts display labels or boolean flags on untrusted payloads.
 */
export function normalizeActorId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return String(value)
  }
  if (typeof value !== 'string') return null
  if (/[\u0000-\u001f\u007f]/.test(value)) return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 128) return null
  return trimmed
}

/**
 * Canonical owner check. Fail-closed when ownerId is unconfigured or actorId is invalid.
 */
export function isOwnerActor(actorId, ownerId) {
  const actor = normalizeActorId(actorId)
  const owner = normalizeActorId(ownerId)
  return Boolean(actor && owner && actor === owner)
}

/**
 * Classify an actor against configured ownerId and selfId.
 */
export function classifyActor(actorId, { ownerId = null, selfId = null } = {}) {
  const actor = normalizeActorId(actorId)
  if (!actor) return 'unknown'
  const self = normalizeActorId(selfId)
  if (self && actor === self) return 'self'
  if (isOwnerActor(actor, ownerId)) return 'owner'
  return 'other'
}

function sanitizeNote(note) {
  if (typeof note !== 'string') return ''
  return note.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
}

function bandFromDays(days, quietAfterDays, pauseAfterDays) {
  if (days < quietAfterDays) return 'normal'
  if (days < pauseAfterDays) return 'quiet'
  return 'paused'
}

/**
 * Pure, deterministic evaluation of cross-channel owner activity.
 *
 * Recognizes:
 * - Owner private chat (`qq_private` / `private_chat` / `qq` / `local_chat` / `owner_chat`)
 * - Owner Bili DM (`bili_dm` / `dm`)
 * - Prior owner feedback/reactions (`priorFeedbackAt`, `feedback`, `bili_comment`, `bili_mention`, `bili_dynamic`)
 *
 * Explicitly excludes:
 * - Non-owner actors (never trusts spoofed `isOwner` flags; fail-closed when `ownerId` is unset)
 * - Self/bot or outbound messages (`selfId`, `outbound: true`, `direction: 'outbound'`)
 * - Group chats, live rooms, system/scheduler events (`qq_group`, `group`, `live`, `system`, `scheduler`)
 * - Recalled or automated events (`recalled: true`, `wake`, `heartbeat`, `system`, `auto`)
 * - Weak passive signals (`like`, `reaction`, `favorite`, `bili_like`) — tracked only as `weakSignalCount`
 * - Invalid or future timestamps
 */
export function evaluateActivity({
  ownerId = null,
  selfId = null,
  now = Date.now(),
  quietAfterDays = 3,
  pauseAfterDays = 7,
  firstShareAt = null,
  priorFeedbackAt = null,
  askedAt = null,
  activities = [],
} = {}) {
  const normalizedOwner = normalizeActorId(ownerId)
  const normalizedSelf = normalizeActorId(selfId)
  check(Number.isSafeInteger(now) && now > 0, 'invalid_time')
  check(Number.isSafeInteger(quietAfterDays) && quietAfterDays >= 1, 'invalid_quiet_days')
  check(Number.isSafeInteger(pauseAfterDays) && pauseAfterDays > quietAfterDays, 'invalid_pause_days')
  check(Array.isArray(activities), 'invalid_activities')

  const accepted = []
  const excluded = []
  let lastActiveAt = null
  let lastActiveSource = null
  let weakSignalCount = 0

  function considerStrong(source, channel, kind, at) {
    accepted.push(Object.freeze({ source, channel, kind, at }))
    if (lastActiveAt === null || at >= lastActiveAt) {
      lastActiveAt = at
      lastActiveSource = source
    }
  }

  // Evaluate prior legacy/recorded owner feedback timestamp if provided.
  if (priorFeedbackAt !== null && priorFeedbackAt !== undefined) {
    if (!Number.isSafeInteger(priorFeedbackAt) || priorFeedbackAt <= 0) {
      excluded.push(Object.freeze({ index: -1, channel: 'feedback', kind: 'prior_feedback', reason: 'invalid_time' }))
    } else if (priorFeedbackAt > now) {
      excluded.push(Object.freeze({ index: -1, channel: 'feedback', kind: 'prior_feedback', reason: 'future_time' }))
    } else {
      considerStrong('prior_feedback', 'feedback', 'feedback', priorFeedbackAt)
    }
  }

  for (let index = 0; index < activities.length; index += 1) {
    const item = activities[index]
    if (!item || typeof item !== 'object') {
      excluded.push(Object.freeze({ index, channel: null, kind: null, reason: 'invalid_entry' }))
      continue
    }

    const channel = typeof item.channel === 'string' ? item.channel.trim().toLowerCase() : ''
    const kind = typeof item.kind === 'string' && item.kind.trim()
      ? item.kind.trim().toLowerCase()
      : 'message'

    if (item.recalled === true || kind === 'recalled') {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'recalled' }))
      continue
    }

    if (item.outbound === true || item.direction === 'outbound') {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'self_or_outbound' }))
      continue
    }

    const role = classifyActor(item.actorId, { ownerId: normalizedOwner, selfId: normalizedSelf })
    if (role === 'self') {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'self_or_outbound' }))
      continue
    }
    if (role !== 'owner') {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'not_owner' }))
      continue
    }

    if (EXCLUDED_CHANNELS.has(channel)) {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'excluded_channel' }))
      continue
    }

    if (EXCLUDED_KINDS.has(kind)) {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'excluded_kind' }))
      continue
    }

    const at = item.at
    if (!Number.isSafeInteger(at) || at <= 0) {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'invalid_time' }))
      continue
    }
    if (at > now) {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'future_time' }))
      continue
    }

    if (channel === 'bili_like' || WEAK_SET.has(kind)) {
      weakSignalCount += 1
      excluded.push(Object.freeze({ index, channel, kind, reason: 'weak_signal' }))
      continue
    }

    if (!ACTIVE_STRONG_KINDS.has(kind)) {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'excluded_kind' }))
      continue
    }

    if (ACTIVE_PRIVATE_CHAT_CHANNELS.has(channel)) {
      considerStrong('owner_private_chat', channel, kind, at)
    } else if (ACTIVE_DM_CHANNELS.has(channel)) {
      considerStrong('owner_dm', channel, kind, at)
    } else if (ACTIVE_FEEDBACK_CHANNELS.has(channel)) {
      considerStrong('owner_feedback', channel, kind, at)
    } else {
      excluded.push(Object.freeze({ index, channel, kind, reason: 'excluded_channel' }))
    }
  }

  const validFirstShare = Number.isSafeInteger(firstShareAt) && firstShareAt > 0 && firstShareAt <= now
    ? firstShareAt
    : null
  const anchorAt = lastActiveAt ?? validFirstShare
  const daysSinceInteraction = anchorAt !== null && now > anchorAt
    ? Math.floor((now - anchorAt) / DAY_MS)
    : 0
  const band = bandFromDays(daysSinceInteraction, quietAfterDays, pauseAfterDays)
  const validAsked = Number.isSafeInteger(askedAt) && askedAt > 0 && askedAt <= now ? askedAt : null
  const askedOnce = Boolean(validAsked !== null && (lastActiveAt === null || validAsked > lastActiveAt))

  return Object.freeze({
    ownerConfigured: normalizedOwner !== null,
    active: band === 'normal',
    band,
    daysSinceInteraction,
    quietAfterDays,
    pauseAfterDays,
    lastActiveAt,
    lastActiveSource,
    anchorAt,
    askedOnce,
    acceptedCount: accepted.length,
    weakSignalCount,
    excludedCount: excluded.length,
    accepted: Object.freeze(accepted),
    excluded: Object.freeze(excluded),
  })
}

/**
 * Unified cross-channel owner interaction & feedback tracker.
 *
 * Replaces scattered file-mtime scanning (feedback.json, onebot session files,
 * dm-await-state.json, silence-seen.json, diary self-heal prompts) with one
 * deterministic, offline state tracker.
 */
export function createFeedbackTracker({
  ownerId = null,
  selfId = null,
  quietAfterDays = 3,
  pauseAfterDays = 7,
  now = () => Date.now(),
} = {}) {
  const normalizedOwner = normalizeActorId(ownerId)
  const normalizedSelf = normalizeActorId(selfId)
  check(Number.isSafeInteger(quietAfterDays) && quietAfterDays >= 1, 'invalid_quiet_days')
  check(Number.isSafeInteger(pauseAfterDays) && pauseAfterDays > quietAfterDays, 'invalid_pause_days')
  check(typeof now === 'function', 'invalid_clock')

  let lastStrongAt = null
  let lastStrongChannel = null
  let lastStrongKind = null
  let firstShareAt = null
  let askedAt = null
  let recoveredFromDays = null
  let weakSignalCount = 0
  let rejectionCount = 0
  const history = []

  function pushHistory(entry) {
    history.push(Object.freeze(entry))
    if (history.length > MAX_HISTORY) history.shift()
  }

  function resolveTime(at) {
    if (at === undefined || at === null) return now()
    check(Number.isSafeInteger(at) && at > 0, 'invalid_time')
    return at
  }

  function computeDays(nowMs) {
    const anchor = lastStrongAt ?? firstShareAt
    if (anchor === null || nowMs <= anchor) return 0
    return Math.floor((nowMs - anchor) / DAY_MS)
  }

  function bandForDays(days) {
    if (days < quietAfterDays) return 'normal'
    if (days < pauseAfterDays) return 'quiet'
    return 'paused'
  }

  function noteShareSent(at) {
    const ts = resolveTime(at)
    if (firstShareAt === null || ts < firstShareAt) firstShareAt = ts
  }

  /**
   * Record an interaction signal.
   * Only verified owner signals affect the owner silence clock and feedback state.
   */
  function recordInteraction({
    actorId,
    channel = 'host',
    kind = 'message',
    at,
    subjectId = null,
    note = '',
  } = {}) {
    check(CHANNEL_SET.has(channel), 'invalid_channel')
    const isStrong = STRONG_SET.has(kind)
    const isWeak = WEAK_SET.has(kind)
    check(isStrong || isWeak, 'invalid_signal_kind')

    const ts = resolveTime(at)
    const role = classifyActor(actorId, { ownerId: normalizedOwner, selfId: normalizedSelf })
    if (role !== 'owner') {
      return Object.freeze({ accepted: false, role, reason: 'not_owner' })
    }

    const cleanNote = sanitizeNote(note)
    if (isStrong) {
      const priorDays = computeDays(ts)
      if (lastStrongAt === null || ts >= lastStrongAt) {
        if (priorDays >= quietAfterDays) recoveredFromDays = priorDays
        else if (ts > (lastStrongAt ?? 0)) recoveredFromDays = null
        lastStrongAt = ts
        lastStrongChannel = channel
        lastStrongKind = kind
        // Strong owner response clears any prior check-in ask.
        if (askedAt !== null && ts >= askedAt) askedAt = null
      }
    } else {
      weakSignalCount += 1
    }

    pushHistory({
      at: ts,
      channel,
      kind,
      strength: isStrong ? 'strong' : 'weak',
      subjectId: normalizeActorId(subjectId),
      note: cleanNote,
    })

    return Object.freeze({
      accepted: true,
      role: 'owner',
      strength: isStrong ? 'strong' : 'weak',
      at: ts,
      band: bandForDays(computeDays(ts)),
    })
  }

  function recordRejection({ draftId = null, kind = 'draft', reason = '', at } = {}) {
    const ts = resolveTime(at)
    rejectionCount += 1
    pushHistory({
      at: ts,
      channel: 'host',
      kind: 'draft_rejected',
      strength: 'feedback',
      subjectId: normalizeActorId(draftId),
      note: sanitizeNote(`${kind}: ${reason}`),
    })
    return Object.freeze({ recorded: true, rejectionCount, at: ts })
  }

  function markAsked(at) {
    const ts = resolveTime(at)
    askedAt = ts
    return Object.freeze({ askedAt })
  }

  function snapshot(at) {
    const ts = resolveTime(at)
    const days = computeDays(ts)
    const band = bandForDays(days)
    const askedOnce = Boolean(askedAt !== null && (lastStrongAt === null || askedAt > lastStrongAt))
    return Object.freeze({
      ownerConfigured: normalizedOwner !== null,
      band,
      daysSinceInteraction: days,
      quietAfterDays,
      pauseAfterDays,
      lastStrongAt,
      lastStrongChannel,
      lastStrongKind,
      firstShareAt,
      askedOnce,
      recoveredFromDays: band === 'normal' ? recoveredFromDays : null,
      weakSignalCount,
      rejectionCount,
      recentCount: history.length,
    })
  }

  function recent(limit = 20) {
    const n = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, MAX_HISTORY) : 20
    return Object.freeze(history.slice(-n))
  }

  return Object.freeze({
    isOwner: (actorId) => isOwnerActor(actorId, normalizedOwner),
    classify: (actorId) => classifyActor(actorId, { ownerId: normalizedOwner, selfId: normalizedSelf }),
    recordInteraction,
    recordRejection,
    noteShareSent,
    markAsked,
    snapshot,
    recent,
  })
}
