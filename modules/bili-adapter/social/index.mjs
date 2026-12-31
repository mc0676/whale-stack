import { check } from '../../platform-core/protocol.mjs'
import { resolveSocialService } from './service.mjs'

export { createSocialService, resolveSocialService } from './service.mjs'
export {
  createFeedbackTracker,
  evaluateActivity,
  normalizeActorId,
  isOwnerActor,
  classifyActor,
  STRONG_SIGNAL_KINDS,
  WEAK_SIGNAL_KINDS,
  INTERACTION_CHANNELS,
} from './owner-feedback.mjs'
export {
  createSocialPolicy,
  logicalDayKey,
  validatePublicText,
  isRiskControlCode,
  RISK_CONTROL_CODES,
  DEFAULT_HEAT_THRESHOLD,
} from './policy.mjs'
export {
  createModerationQueue,
  DRAFT_KINDS,
  DRAFT_STATUSES,
} from './moderation.mjs'

export const TOOL_NAMES = Object.freeze({
  notifications: 'bili.social_notifications',
  notificationsFilter: 'bili.social_notifications_filter',
  comments: 'bili.social_comments',
  dynamics: 'bili.social_dynamics',
  sharePreview: 'bili.social_share_preview',
  feedbackStatus: 'bili.social_feedback_status',
  reviewQueue: 'bili.social_review_queue',
  replyComment: 'bili.social_reply_comment',
  publishDynamic: 'bili.social_publish_dynamic',
  sharePublic: 'bili.social_share_public',
  publishDraft: 'bili.social_publish_draft',
  deleteItem: 'bili.social_delete_item',
})

function rememberAll(ctx, resources) {
  if (!Array.isArray(resources)) return
  const sourceResources = new Map()
  for (const seg of ctx.source?.content ?? []) {
    if (seg.type === 'resource') sourceResources.set(seg.resource.id, seg.resource)
  }
  for (const res of resources) {
    if (!res || typeof res !== 'object') continue
    const existing = sourceResources.get(res.id)
    if (existing && existing.platform === res.platform && existing.kind === res.kind) continue
    ctx.remember(res)
  }
}

/**
 * Shared R6 plugin entry point for `modules/bili-adapter/index.mjs`.
 *
 * Registers optional Bili social tools under `bili.social_*` and scene `social`.
 * - Read tools (`effect: 'read'`) are exposed when permitted by adapter policy.
 * - Publish/delete tools (`effect: 'publish' | 'delete'`) are registered with full
 *   moderation, quota, owner-judgment, and public-send guards, and remain disabled
 *   under the frozen `createBiliAdapter` read-only boundary until quotas are finalized.
 */
export function install({ register, service } = {}) {
  check(typeof register === 'function', 'missing_register')
  const social = resolveSocialService(service)

  // ── Read tools ───────────────────────────────────────────────────────────

  register(
    {
      name: TOOL_NAMES.notifications,
      description: 'List Bili social notifications with unified owner classification',
      scenes: ['social'],
      effect: 'read',
      params: {},
    },
    async (ctx) => {
      const result = await social.notifications({ signal: ctx.signal })
      rememberAll(ctx, result.resources)
      return Object.freeze({
        items: result.items,
        total: result.total,
        ownerCount: result.ownerCount,
        unreadCount: result.unreadCount,
        feedbackBand: result.feedbackBand,
      })
    },
  )

  register(
    {
      name: TOOL_NAMES.notificationsFilter,
      description: 'Filter Bili social notifications by kind, limit and unread state',
      scenes: ['social'],
      effect: 'read',
      params: { kind: 'text', limit: 'int', unreadOnly: 'bool' },
    },
    async (ctx) => {
      const { kind, limit, unreadOnly } = ctx.request.args
      const result = await social.listNotifications({ kind, limit, unreadOnly, signal: ctx.signal })
      rememberAll(ctx, result.resources)
      return Object.freeze({
        items: result.items,
        total: result.total,
        ownerCount: result.ownerCount,
        unreadCount: result.unreadCount,
        feedbackBand: result.feedbackBand,
      })
    },
  )

  register(
    {
      name: TOOL_NAMES.comments,
      description: 'Read comments on a Bili video or dynamic resource',
      scenes: ['social'],
      effect: 'read',
      params: { subject: 'ref', limit: 'int' },
    },
    async (ctx) => {
      const { limit } = ctx.request.args
      const result = await social.listComments({ subject: ctx.refs.subject, limit, signal: ctx.signal })
      rememberAll(ctx, result.resources)
      return Object.freeze({
        subjectId: result.subjectId,
        items: result.items,
        total: result.total,
      })
    },
  )

  register(
    {
      name: TOOL_NAMES.dynamics,
      description: 'List recent Bili dynamics with owner classification',
      scenes: ['social'],
      effect: 'read',
      params: { limit: 'int', includeSelf: 'bool' },
    },
    async (ctx) => {
      const { limit, includeSelf } = ctx.request.args
      const result = await social.listDynamics({ limit, includeSelf, signal: ctx.signal })
      rememberAll(ctx, result.resources)
      return Object.freeze({
        items: result.items,
        total: result.total,
      })
    },
  )

  register(
    {
      name: TOOL_NAMES.sharePreview,
      description: 'Evaluate public share eligibility, heat, quota and feedback band',
      scenes: ['social'],
      effect: 'read',
      params: { subject: 'ref', reason: 'text' },
    },
    async (ctx) => {
      const { reason } = ctx.request.args
      return social.evaluateShare({ subject: ctx.refs.subject, reason, signal: ctx.signal })
    },
  )

  register(
    {
      name: TOOL_NAMES.feedbackStatus,
      description: 'Read unified owner interaction, silence band, quota and review status',
      scenes: ['social'],
      effect: 'read',
      params: {},
    },
    async (ctx) => {
      const status = social.getStatus()
      rememberAll(ctx, status.resources)
      return Object.freeze({
        ownerConfigured: status.ownerConfigured,
        feedback: status.feedback,
        policy: status.policy,
        moderation: status.moderation,
      })
    },
  )

  register(
    {
      name: TOOL_NAMES.reviewQueue,
      description: 'List pending or decided public social drafts in moderation queue',
      scenes: ['social'],
      effect: 'read',
      params: { status: 'text', limit: 'int' },
    },
    async (ctx) => {
      const { status, limit } = ctx.request.args
      const result = social.listDrafts({ status, limit })
      rememberAll(ctx, result.resources)
      return Object.freeze({
        items: result.items,
        counts: result.counts,
      })
    },
  )

  // ── Publish tools (disabled under frozen adapter; gated in service) ──────

  register(
    {
      name: TOOL_NAMES.replyComment,
      description: 'Draft or publish a Bili comment reply with review and quota guard',
      scenes: ['social'],
      effect: 'publish',
      params: { comment: 'ref', body: 'text', draftOnly: 'bool' },
    },
    async (ctx) => {
      const { body, draftOnly } = ctx.request.args
      const result = await social.replyComment({
        comment: ctx.refs.comment,
        body,
        draftOnly,
        signal: ctx.signal,
      })
      if (result.resource) ctx.remember(result.resource)
      return result
    },
  )

  register(
    {
      name: TOOL_NAMES.publishDynamic,
      description: 'Draft a Bili dynamic for owner review before public publish',
      scenes: ['social'],
      effect: 'publish',
      params: { body: 'text', draftOnly: 'bool' },
    },
    async (ctx) => {
      const { body, draftOnly } = ctx.request.args
      const result = await social.publishDynamic({ body, draftOnly, signal: ctx.signal })
      if (result.resource) ctx.remember(result.resource)
      return result
    },
  )

  register(
    {
      name: TOOL_NAMES.sharePublic,
      description: 'Draft a public Bili share gated by feedback, heat, review and quota',
      scenes: ['social'],
      effect: 'publish',
      params: { subject: 'ref', body: 'text', reason: 'text', draftOnly: 'bool' },
    },
    async (ctx) => {
      const { body, reason, draftOnly } = ctx.request.args
      const result = await social.sharePublic({
        subject: ctx.refs.subject,
        body,
        reason,
        draftOnly,
        signal: ctx.signal,
      })
      if (result.resource) ctx.remember(result.resource)
      return result
    },
  )

  register(
    {
      name: TOOL_NAMES.publishDraft,
      description: 'Publish an owner-approved draft when public quota and send are enabled',
      scenes: ['social'],
      effect: 'publish',
      params: { draft: 'ref' },
    },
    async (ctx) => {
      check(ctx.refs.draft.kind === 'draft', 'invalid_draft_ref')
      return social.publishApprovedDraft(ctx.refs.draft.id, { signal: ctx.signal })
    },
  )

  // ── Delete tool ──────────────────────────────────────────────────────────

  register(
    {
      name: TOOL_NAMES.deleteItem,
      description: 'Cancel a pending draft or delete own Bili comment or dynamic',
      scenes: ['social'],
      effect: 'delete',
      params: { item: 'ref', reason: 'text' },
    },
    async (ctx) => {
      const { reason } = ctx.request.args
      return social.deleteItem({ item: ctx.refs.item, reason, signal: ctx.signal })
    },
  )
}
