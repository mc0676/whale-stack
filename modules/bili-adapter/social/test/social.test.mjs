import test from 'node:test'
import assert from 'node:assert/strict'
import { createRegistry } from '../../../platform-core/index.mjs'
import { createBiliAdapter } from '../../index.mjs'
import {
  install,
  createSocialService,
  createFeedbackTracker,
  evaluateActivity,
  createSocialPolicy,
  createModerationQueue,
  isOwnerActor,
  classifyActor,
  RISK_CONTROL_CODES,
  TOOL_NAMES,
} from '../index.mjs'

const DAY_MS = 86_400_000
const BASE_TIME = Date.parse('2026-12-31T10:00:00+08:00')

const VIDEO_HOT = { version: 1, platform: 'bili', kind: 'video', id: 'video-hot' }
const VIDEO_NICHE = { version: 1, platform: 'bili', kind: 'video', id: 'video-niche' }

function makeEvent(resources = [VIDEO_HOT]) {
  return {
    version: 1,
    platform: 'bili',
    id: 'evt-social-1',
    at: BASE_TIME,
    type: 'content.available',
    conversation: { id: 'social-feed', kind: 'social' },
    sender: { id: 'actor-peer', label: 'Peer' },
    content: resources.map((resource) => ({ type: 'resource', resource })),
  }
}

function makeMockTransport() {
  const calls = {
    listNotifications: 0,
    listComments: 0,
    listDynamics: 0,
    publishReply: [],
    publishDynamic: [],
    publishShare: [],
    deleteItem: [],
  }
  const metaById = new Map([
    ['video-hot', { kind: 'video', playCount: 2_500_000, commentCount: 4_200, title: 'Hot Video' }],
    ['video-niche', { kind: 'video', playCount: 12_000, commentCount: 40, title: 'Niche Video' }],
    ['video-no-metrics', { kind: 'video', title: 'No Metrics Video' }],
  ])
  let nextReplyResult = { ok: true, receiptId: 'rpid-100' }
  let nextDynamicResult = { ok: true, receiptId: 'dyn-pub-100' }
  let nextShareResult = { ok: true, receiptId: 'share-pub-100' }
  let nextDeleteResult = { ok: true, receiptId: 'del-100' }

  const transport = {
    calls,
    setReplyResult(r) { nextReplyResult = r },
    setDynamicResult(r) { nextDynamicResult = r },
    setShareResult(r) { nextShareResult = r },
    setDeleteResult(r) { nextDeleteResult = r },
    async listNotifications() {
      calls.listNotifications += 1
      return [
        {
          id: 'notif-1',
          kind: 'reply',
          authorId: 'owner-1',
          subjectId: 'video-hot',
          subjectKind: 'video',
          commentId: 'comment-owner',
          unread: true,
          at: BASE_TIME - 10_000,
          text: 'Owner replied to your comment',
        },
        {
          id: 'notif-2',
          kind: 'mention',
          authorId: 'peer-1',
          subjectId: 'video-hot',
          subjectKind: 'video',
          commentId: 'comment-peer',
          unread: true,
          at: BASE_TIME - 5_000,
          text: 'Peer mentioned you',
        },
        {
          id: 'notif-3',
          kind: 'like',
          authorId: 'owner-1',
          subjectId: 'video-hot',
          subjectKind: 'video',
          unread: false,
          at: BASE_TIME - 2_000,
          text: 'Owner liked your comment',
        },
      ]
    },
    async listComments({ subjectId }) {
      calls.listComments += 1
      if (subjectId !== 'video-hot') return []
      return [
        { id: 'comment-owner', authorId: 'owner-1', at: BASE_TIME - 10_000, text: 'Nice find' },
        { id: 'comment-peer', authorId: 'peer-1', at: BASE_TIME - 5_000, text: 'What is the BGM?' },
        { id: 'comment-self', authorId: 'self-1', at: BASE_TIME - 3_000, text: 'My own comment' },
      ]
    },
    async listDynamics() {
      calls.listDynamics += 1
      return [
        { id: 'dyn-owner', authorId: 'owner-1', at: BASE_TIME - 20_000, text: 'Owner dynamic', playCount: 1_500_000, commentCount: 2_000 },
        { id: 'dyn-self', authorId: 'self-1', at: BASE_TIME - 15_000, text: 'Self dynamic' },
        { id: 'dyn-peer', authorId: 'peer-2', at: BASE_TIME - 12_000, text: 'Peer dynamic' },
      ]
    },
    async getItemMeta({ id }) {
      return metaById.get(id) ?? null
    },
    async publishReply(payload) {
      calls.publishReply.push(payload)
      return nextReplyResult
    },
    async publishDynamic(payload) {
      calls.publishDynamic.push(payload)
      return nextDynamicResult
    },
    async publishShare(payload) {
      calls.publishShare.push(payload)
      return nextShareResult
    },
    async deleteItem(payload) {
      calls.deleteItem.push(payload)
      return nextDeleteResult
    },
  }
  return transport
}

function makeDirectRegistry(service) {
  const registry = createRegistry()
  install({
    register(def, fn) {
      registry.register(def, fn)
    },
    service,
  })
  return registry
}

test('createBiliAdapter integration: enforces read-only public boundary, scene isolation and resource binding', async () => {
  const transport = makeMockTransport()
  const service = createSocialService({
    ownerId: 'owner-1',
    selfId: 'self-1',
    transport,
    now: () => BASE_TIME,
  })

  const adapter = createBiliAdapter({
    plugins: { social: install },
    services: { social: service },
    policy: () => true,
  })

  // Scene isolation: dm turn sees zero social tools.
  const dmTurn = adapter.start(makeEvent(), { turnId: 'turn-dm', scene: 'dm' })
  assert.deepEqual(dmTurn.snapshot().directory, [])
  dmTurn.close()

  // Social turn sees ONLY read tools; publish & delete tools are disabled by frozen adapter boundary.
  const turn = adapter.start(makeEvent([VIDEO_HOT, VIDEO_NICHE]), { turnId: 'turn-social', scene: 'social' })
  const dir = turn.snapshot().directory
  const expectedRead = [
    TOOL_NAMES.notifications,
    TOOL_NAMES.notificationsFilter,
    TOOL_NAMES.comments,
    TOOL_NAMES.dynamics,
    TOOL_NAMES.sharePreview,
    TOOL_NAMES.feedbackStatus,
    TOOL_NAMES.reviewQueue,
  ]
  assert.deepEqual([...dir].sort(), [...expectedRead].sort())

  // Publish and delete tools cannot be opened even when policy returns true.
  for (const blocked of [
    TOOL_NAMES.replyComment,
    TOOL_NAMES.publishDynamic,
    TOOL_NAMES.sharePublic,
    TOOL_NAMES.publishDraft,
    TOOL_NAMES.deleteItem,
  ]) {
    assert.throws(() => turn.whale_open([blocked]), { code: 'forbidden' })
  }

  // Open and execute read tools in batches of <= 3.
  turn.whale_open([TOOL_NAMES.notifications, TOOL_NAMES.comments, TOOL_NAMES.sharePreview])

  const notifs = await turn.call({
    version: 1,
    id: 'act-notifs',
    name: TOOL_NAMES.notifications,
    args: {},
  })
  assert.equal(notifs.total, 3)
  assert.equal(notifs.ownerCount, 2)
  assert.equal(notifs.unreadCount, 2)
  assert.equal(notifs.feedbackBand, 'normal')
  assert.equal(notifs.items[0].isOwner, true)
  assert.equal(notifs.items[0].replyPolicy, 'owner_direct_candidate')
  assert.equal(notifs.items[1].isOwner, false)
  assert.equal(notifs.items[1].replyPolicy, 'review_required')

  const comments = await turn.call({
    version: 1,
    id: 'act-comments',
    name: TOOL_NAMES.comments,
    args: { subject: 'video-hot', limit: 10 },
  })
  assert.equal(comments.total, 3)
  assert.equal(comments.items[0].isOwner, true)
  assert.equal(comments.items[1].isOwner, false)
  assert.equal(comments.items[2].isSelf, true)

  // Share preview evaluates heat + quota + public-send lock without sending anything.
  const hotPreview = await turn.call({
    version: 1,
    id: 'act-preview-hot',
    name: TOOL_NAMES.sharePreview,
    args: { subject: 'video-hot', reason: 'Strong pacing and clear storytelling' },
  })
  assert.equal(hotPreview.mode, 'preview_only')
  assert.equal(hotPreview.eligible, false)
  assert.ok(hotPreview.reasons.includes('public_quota_unset'))
  assert.ok(hotPreview.reasons.includes('public_send_disabled'))
  assert.equal(hotPreview.heat.ok, true)

  const nichePreview = await turn.call({
    version: 1,
    id: 'act-preview-niche',
    name: TOOL_NAMES.sharePreview,
    args: { subject: 'video-niche', reason: 'Strong pacing and clear storytelling' },
  })
  assert.equal(nichePreview.eligible, false)
  assert.ok(nichePreview.reasons.includes('below_heat_threshold'))

  // Fabricated ref not present in turn must fail with unknown_resource.
  await assert.rejects(
    turn.call({
      version: 1,
      id: 'act-bad-ref',
      name: TOOL_NAMES.comments,
      args: { subject: 'fabricated-video', limit: 5 },
    }),
    { code: 'unknown_resource' },
  )

  // Second batch: dynamics, feedback status, review queue.
  turn.whale_open([TOOL_NAMES.dynamics, TOOL_NAMES.feedbackStatus, TOOL_NAMES.reviewQueue])
  const dyns = await turn.call({
    version: 1,
    id: 'act-dyns',
    name: TOOL_NAMES.dynamics,
    args: { limit: 10, includeSelf: false },
  })
  assert.equal(dyns.total, 2)
  assert.ok(dyns.items.every((d) => !d.isSelf))

  const status = await turn.call({
    version: 1,
    id: 'act-status',
    name: TOOL_NAMES.feedbackStatus,
    args: {},
  })
  assert.equal(status.ownerConfigured, true)
  assert.equal(status.policy.publicQuotaConfigured, false)
  assert.equal(status.policy.publicSendEnabled, false)
  assert.equal(status.feedback.weakSignalCount, 1) // auto-ingested owner like from notif-3

  // Zero write transport calls occurred.
  assert.equal(transport.calls.publishReply.length, 0)
  assert.equal(transport.calls.publishDynamic.length, 0)
  assert.equal(transport.calls.publishShare.length, 0)
  assert.equal(transport.calls.deleteItem.length, 0)

  adapter.dispose()
})

test('unified owner judgment and cross-channel feedback silence bands & recovery', () => {
  assert.equal(isOwnerActor('owner-1', 'owner-1'), true)
  assert.equal(isOwnerActor('owner-1', 'owner-2'), false)
  assert.equal(isOwnerActor('owner-1', ''), false)
  assert.equal(isOwnerActor('', 'owner-1'), false)
  assert.equal(isOwnerActor('owner-1\n', 'owner-1'), false)
  assert.equal(classifyActor('self-1', { ownerId: 'owner-1', selfId: 'self-1' }), 'self')
  assert.equal(classifyActor('owner-1', { ownerId: 'owner-1', selfId: 'self-1' }), 'owner')
  assert.equal(classifyActor('peer-1', { ownerId: 'owner-1', selfId: 'self-1' }), 'other')
  assert.equal(classifyActor(null, { ownerId: 'owner-1', selfId: 'self-1' }), 'unknown')

  let clock = BASE_TIME
  const tracker = createFeedbackTracker({
    ownerId: 'owner-1',
    selfId: 'self-1',
    quietAfterDays: 3,
    pauseAfterDays: 7,
    now: () => clock,
  })

  // Before any share or interaction -> normal, 0 days.
  assert.equal(tracker.snapshot().band, 'normal')
  assert.equal(tracker.snapshot().daysSinceInteraction, 0)

  // First share anchors silence clock.
  tracker.noteShareSent(clock)
  clock += 4 * DAY_MS

  // Non-owner interaction NEVER resets owner silence clock.
  const peerRes = tracker.recordInteraction({ actorId: 'peer-1', channel: 'bili_comment', kind: 'reply', at: clock })
  assert.equal(peerRes.accepted, false)
  assert.equal(tracker.snapshot().band, 'quiet')
  assert.equal(tracker.snapshot().daysSinceInteraction, 4)

  // Weak owner signal (like) is recorded as auxiliary signal without resetting silence clock.
  const weakRes = tracker.recordInteraction({ actorId: 'owner-1', channel: 'bili_like', kind: 'like', at: clock })
  assert.equal(weakRes.accepted, true)
  assert.equal(weakRes.strength, 'weak')
  assert.equal(tracker.snapshot().weakSignalCount, 1)
  assert.equal(tracker.snapshot().band, 'quiet')

  // Mark check-in asked once.
  tracker.markAsked(clock)
  assert.equal(tracker.snapshot().askedOnce, true)

  // After 8 days without strong response -> paused.
  clock += 4 * DAY_MS
  assert.equal(tracker.snapshot().band, 'paused')
  assert.equal(tracker.snapshot().daysSinceInteraction, 8)

  // Cross-channel strong owner signal (e.g. QQ message) resets silence, clears askedOnce, and records recovery.
  const qqRes = tracker.recordInteraction({ actorId: 'owner-1', channel: 'qq', kind: 'message', at: clock, note: 'Busy week!' })
  assert.equal(qqRes.accepted, true)
  assert.equal(qqRes.strength, 'strong')
  const recovered = tracker.snapshot()
  assert.equal(recovered.band, 'normal')
  assert.equal(recovered.daysSinceInteraction, 0)
  assert.equal(recovered.askedOnce, false)
  assert.equal(recovered.recoveredFromDays, 8)
  assert.equal(recovered.lastStrongChannel, 'qq')
})

test('defense-in-depth: public quota unset or publicSendEnabled=false blocks ALL publish/delete transport calls', async () => {
  const configs = [
    { label: 'default unset', quotas: null, publicSendEnabled: false, expectedReason: 'public_quota_unset' },
    { label: 'send on but quota unset', quotas: null, publicSendEnabled: true, expectedReason: 'public_quota_unset' },
    { label: 'quota set but send off', quotas: { shareDaily: 3, replyDaily: 5, dynamicDaily: 2, deleteDaily: 2 }, publicSendEnabled: false, expectedReason: 'public_send_disabled' },
  ]

  for (const cfg of configs) {
    const transport = makeMockTransport()
    const service = createSocialService({
      ownerId: 'owner-1',
      selfId: 'self-1',
      transport,
      quotas: cfg.quotas,
      publicSendEnabled: cfg.publicSendEnabled,
      now: () => BASE_TIME,
    })

    const reg = makeDirectRegistry(service)
    const turn = reg.begin(makeEvent([VIDEO_HOT]), { turnId: 't-lock', scene: 'social', authorize: () => true })
    turn.open([TOOL_NAMES.comments, TOOL_NAMES.replyComment, TOOL_NAMES.publishDynamic])

    await turn.execute({ version: 1, id: 'a1', name: TOOL_NAMES.comments, args: { subject: 'video-hot', limit: 10 } })

    // Owner comment direct reply attempt -> must be blocked, 0 transport calls!
    const ownerReply = await turn.execute({
      version: 1,
      id: 'a2',
      name: TOOL_NAMES.replyComment,
      args: { comment: 'comment-owner', body: 'Got it!', draftOnly: false },
    })
    assert.equal(ownerReply.ok, false, cfg.label)
    assert.equal(ownerReply.sent, false, cfg.label)
    assert.equal(ownerReply.reason, cfg.expectedReason, cfg.label)

    // Non-owner reply -> queued for review (not sent).
    const peerReply = await turn.execute({
      version: 1,
      id: 'a3',
      name: TOOL_NAMES.replyComment,
      args: { comment: 'comment-peer', body: 'The BGM is track 2', draftOnly: false },
    })
    assert.equal(peerReply.status, 'queued_for_review', cfg.label)
    assert.equal(peerReply.sent, false, cfg.label)

    // Dynamic -> queued for review (not sent).
    const dyn = await turn.execute({
      version: 1,
      id: 'a4',
      name: TOOL_NAMES.publishDynamic,
      args: { body: 'Hello Bili', draftOnly: false },
    })
    assert.equal(dyn.status, 'queued_for_review', cfg.label)

    // Even AFTER owner approves drafts, publishApprovedDraft MUST still block!
    assert.equal(service.approveDraft(peerReply.draftId, { actorId: 'owner-1' }).ok, true)
    assert.equal(service.approveDraft(dyn.draftId, { actorId: 'owner-1' }).ok, true)

    turn.open([TOOL_NAMES.publishDraft, TOOL_NAMES.deleteItem])
    const pubPeer = await turn.execute({ version: 1, id: 'a5', name: TOOL_NAMES.publishDraft, args: { draft: peerReply.draftId } })
    assert.equal(pubPeer.ok, false, cfg.label)
    assert.equal(pubPeer.sent, false, cfg.label)
    assert.equal(pubPeer.reason, cfg.expectedReason, cfg.label)

    const pubDyn = await turn.execute({ version: 1, id: 'a6', name: TOOL_NAMES.publishDraft, args: { draft: dyn.draftId } })
    assert.equal(pubDyn.ok, false, cfg.label)
    assert.equal(pubDyn.sent, false, cfg.label)
    assert.equal(pubDyn.reason, cfg.expectedReason, cfg.label)

    // Deleting own published comment is also blocked when public send/quota is locked.
    const delSelf = await turn.execute({
      version: 1,
      id: 'a7',
      name: TOOL_NAMES.deleteItem,
      args: { item: 'comment-self', reason: 'cleanup' },
    })
    assert.equal(delSelf.ok, false, cfg.label)
    assert.equal(delSelf.deleted, false, cfg.label)
    assert.equal(delSelf.reason, cfg.expectedReason, cfg.label)

    assert.equal(transport.calls.publishReply.length, 0, cfg.label)
    assert.equal(transport.calls.publishDynamic.length, 0, cfg.label)
    assert.equal(transport.calls.publishShare.length, 0, cfg.label)
    assert.equal(transport.calls.deleteItem.length, 0, cfg.label)
    turn.close()
  }
})

test('moderation queue: owner-only approval, single-use publish, rejection feedback, and deduplication', async () => {
  const transport = makeMockTransport()
  const service = createSocialService({
    ownerId: 'owner-1',
    selfId: 'self-1',
    transport,
    quotas: { shareDaily: 2, replyDaily: 3, dynamicDaily: 1, deleteDaily: 2 },
    publicSendEnabled: true,
    now: () => BASE_TIME,
  })

  const reg = makeDirectRegistry(service)
  const turn = reg.begin(makeEvent([VIDEO_HOT]), { turnId: 't-mod', scene: 'social', authorize: () => true })
  turn.open([TOOL_NAMES.comments, TOOL_NAMES.replyComment, TOOL_NAMES.publishDraft])
  await turn.execute({ version: 1, id: 'm1', name: TOOL_NAMES.comments, args: { subject: 'video-hot', limit: 10 } })

  // Non-owner comment queues draft; identical retry deduplicates.
  const d1 = await turn.execute({
    version: 1,
    id: 'm2',
    name: TOOL_NAMES.replyComment,
    args: { comment: 'comment-peer', body: 'Here is the answer', draftOnly: false },
  })
  const d1Dup = await turn.execute({
    version: 1,
    id: 'm3',
    name: TOOL_NAMES.replyComment,
    args: { comment: 'comment-peer', body: 'Here is the answer', draftOnly: false },
  })
  assert.equal(d1.draftId, d1Dup.draftId)
  assert.equal(d1Dup.deduplicated, true)

  // Cannot publish pending draft without owner approval.
  const unapproved = await turn.execute({ version: 1, id: 'm4', name: TOOL_NAMES.publishDraft, args: { draft: d1.draftId } })
  assert.equal(unapproved.ok, false)
  assert.equal(unapproved.reason, 'review_required')

  // Non-owner cannot approve draft.
  assert.equal(service.approveDraft(d1.draftId, { actorId: 'peer-1' }).reason, 'owner_approval_required')
  assert.equal(service.approveDraft(d1.draftId, { actorId: 'self-1' }).reason, 'owner_approval_required')

  // Owner approves -> publish succeeds once -> second publish is blocked as already published.
  assert.equal(service.approveDraft(d1.draftId, { actorId: 'owner-1' }).ok, true)
  const pub1 = await turn.execute({ version: 1, id: 'm5', name: TOOL_NAMES.publishDraft, args: { draft: d1.draftId } })
  assert.equal(pub1.ok, true)
  assert.equal(pub1.sent, true)
  assert.equal(pub1.receiptId, 'rpid-100')
  assert.equal(transport.calls.publishReply.length, 1)

  const pub2 = await turn.execute({ version: 1, id: 'm6', name: TOOL_NAMES.publishDraft, args: { draft: d1.draftId } })
  assert.equal(pub2.ok, false)
  assert.equal(pub2.reason, 'draft_published')
  assert.equal(transport.calls.publishReply.length, 1)

  // Second reply to the same non-owner is blocked by 30-day oncePerPerson cooldown.
  const secondToPeer = await turn.execute({
    version: 1,
    id: 'm7',
    name: TOOL_NAMES.replyComment,
    args: { comment: 'comment-peer', body: 'Another message', draftOnly: false },
  })
  assert.equal(secondToPeer.ok, false)
  assert.equal(secondToPeer.reason, 'person_cooldown_active')

  // Rejecting a draft via deleteItem cancels it locally and logs rejection feedback.
  turn.open([TOOL_NAMES.publishDynamic, TOOL_NAMES.deleteItem])
  const dynDraft = await turn.execute({
    version: 1,
    id: 'm8',
    name: TOOL_NAMES.publishDynamic,
    args: { body: 'Draft to cancel', draftOnly: true },
  })
  const cancelled = await turn.execute({
    version: 1,
    id: 'm9',
    name: TOOL_NAMES.deleteItem,
    args: { item: dynDraft.draftId, reason: 'Too noisy' },
  })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.status, 'draft_cancelled')
  assert.equal(service.getStatus().feedback.rejectionCount, 1)
  assert.equal(transport.calls.deleteItem.length, 0)

  turn.close()
})

test('public share policy: zero quota strictly blocks, silence band clamps/pauses, 7-day cooldown and day rollover work', async () => {
  // Regression check: shareDaily: 0 must NOT coerce to 3.
  const zeroPolicy = createSocialPolicy({
    quotas: { shareDaily: 0, replyDaily: 0, dynamicDaily: 0, deleteDaily: 0 },
    publicSendEnabled: true,
    now: () => BASE_TIME,
  })
  const zeroEval = zeroPolicy.evaluateShare({
    targetId: 'video-hot',
    playCount: 2_000_000,
    commentCount: 5_000,
    reason: 'Very compelling video',
    forPublish: true,
  })
  assert.equal(zeroEval.eligible, false)
  assert.ok(zeroEval.reasons.includes('quota_exhausted'))
  assert.equal(zeroEval.quota.limit, 0)

  // Full share lifecycle with mock clock.
  let clock = BASE_TIME
  const transport = makeMockTransport()
  const service = createSocialService({
    ownerId: 'owner-1',
    selfId: 'self-1',
    transport,
    quotas: { shareDaily: 3, replyDaily: 5, dynamicDaily: 2, deleteDaily: 2 },
    publicSendEnabled: true,
    sameTargetCooldownDays: 7,
    now: () => clock,
  })

  // Missing heat metrics -> blocked.
  const missingEval = await service.evaluateShare({
    subject: { version: 1, platform: 'bili', kind: 'video', id: 'video-no-metrics', label: '' },
    reason: 'Worth sharing with owner',
  })
  assert.equal(missingEval.eligible, false)
  assert.ok(missingEval.reasons.includes('missing_heat_metrics'))

  // Short reason (<6 chars) -> blocked.
  const shortShare = await service.sharePublic({
    subject: VIDEO_HOT,
    body: 'Check this out!',
    reason: 'cool',
  })
  assert.equal(shortShare.ok, false)
  assert.equal(shortShare.reason, 'share_reason_too_short')

  // Valid share -> queued -> owner approves -> publishes once.
  const share1 = await service.sharePublic({
    subject: VIDEO_HOT,
    body: 'Great editing in this one',
    reason: 'Matches owner favorite genre',
  })
  assert.equal(share1.status, 'queued_for_review')
  assert.equal(service.approveDraft(share1.draftId, { actorId: 'owner-1' }).ok, true)
  const pubShare1 = await service.publishApprovedDraft(share1.draftId)
  assert.equal(pubShare1.ok, true)
  assert.equal(pubShare1.sent, true)
  assert.equal(transport.calls.publishShare.length, 1)

  // Same video within 7 days -> blocked by same_target_cooldown.
  const dupTarget = await service.sharePublic({
    subject: VIDEO_HOT,
    body: 'Sharing again',
    reason: 'Still really good video',
  })
  assert.equal(dupTarget.ok, false)
  assert.equal(dupTarget.reason, 'same_target_cooldown')

  // Advance 4 days (quiet band: 3 <= days < 7): effective daily share cap clamped from 3 -> 1.
  clock += 4 * DAY_MS
  const quietStatus = service.getStatus()
  assert.equal(quietStatus.feedback.band, 'quiet')
  assert.equal(quietStatus.policy.quotas.share.limit, 1)
  assert.equal(quietStatus.policy.quotas.share.baseLimit, 3)

  // Advance 4 more days (8 days since share1 -> paused band): all public shares blocked even though 7-day target cooldown elapsed.
  clock += 4 * DAY_MS
  const pausedShare = await service.sharePublic({
    subject: VIDEO_HOT,
    body: 'After 8 days',
    reason: 'Matches owner favorite genre',
  })
  assert.equal(pausedShare.ok, false)
  assert.equal(pausedShare.reason, 'silence_paused')

  // Owner replies via Bili DM -> returns to normal, target cooldown (>=7 days) passed -> eligible again!
  service.recordInteraction({ actorId: 'owner-1', channel: 'bili_dm', kind: 'message', at: clock })
  const afterRecover = await service.evaluateShare({
    subject: VIDEO_HOT,
    reason: 'Matches owner favorite genre',
  })
  assert.equal(afterRecover.eligible, true)
  assert.equal(afterRecover.silenceBand, 'normal')
})

test('risk-control circuit breaker halts writes on Bili risk codes and deleteItem enforces self-authorship', async () => {
  const transport = makeMockTransport()
  const service = createSocialService({
    ownerId: 'owner-1',
    selfId: 'self-1',
    transport,
    quotas: { shareDaily: 3, replyDaily: 5, dynamicDaily: 2, deleteDaily: 2 },
    publicSendEnabled: true,
    now: () => BASE_TIME,
  })

  // Load comments so metadata (authorId) is known.
  await service.listComments({ subject: VIDEO_HOT, limit: 10 })

  // Deleting another user's comment is blocked with not_self_authored.
  const delOther = await service.deleteItem({
    item: { version: 1, platform: 'bili', kind: 'comment', id: 'comment-peer', label: '' },
    reason: 'not mine',
  })
  assert.equal(delOther.ok, false)
  assert.equal(delOther.reason, 'not_self_authored')
  assert.equal(transport.calls.deleteItem.length, 0)

  // Deleting own comment succeeds when unlocked.
  const delOwn = await service.deleteItem({
    item: { version: 1, platform: 'bili', kind: 'comment', id: 'comment-self', label: '' },
    reason: 'typo',
  })
  assert.equal(delOwn.ok, true)
  assert.equal(delOwn.deleted, true)
  assert.equal(transport.calls.deleteItem.length, 1)

  // Cannot reply to own comment.
  const replySelf = await service.replyComment({
    comment: { version: 1, platform: 'bili', kind: 'comment', id: 'comment-self', label: '' },
    body: 'talking to myself',
  })
  assert.equal(replySelf.ok, false)
  assert.equal(replySelf.reason, 'cannot_reply_self')

  // Simulate Bili risk-control error (12015) on owner direct reply -> trips circuit breaker.
  transport.setReplyResult({ ok: false, code: RISK_CONTROL_CODES[0], message: 'captcha_required' })
  const hitRisk = await service.replyComment({
    comment: { version: 1, platform: 'bili', kind: 'comment', id: 'comment-owner', label: '' },
    body: 'Thanks owner!',
    draftOnly: false,
  })
  assert.equal(hitRisk.ok, false)
  assert.equal(hitRisk.status, 'risk_halted')
  assert.equal(hitRisk.riskCode, '12015')
  assert.equal(service.getStatus().policy.riskControl.halted, true)

  // Subsequent writes are immediately blocked without invoking transport.
  const callsBefore = transport.calls.publishReply.length
  const blockedAfterRisk = await service.replyComment({
    comment: { version: 1, platform: 'bili', kind: 'comment', id: 'comment-owner', label: '' },
    body: 'Second try',
    draftOnly: false,
  })
  assert.equal(blockedAfterRisk.ok, false)
  assert.equal(blockedAfterRisk.reason, 'risk_circuit_open')
  assert.equal(transport.calls.publishReply.length, callsBefore)

  // Clearing risk allows operations again.
  service.clearRisk()
  transport.setReplyResult({ ok: true, receiptId: 'rpid-200' })
  const resumed = await service.replyComment({
    comment: { version: 1, platform: 'bili', kind: 'comment', id: 'comment-owner', label: '' },
    body: 'Resumed reply',
    draftOnly: false,
  })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.sent, true)
  assert.equal(resumed.receiptId, 'rpid-200')
})

test('plain mock service injection and missing service fail cleanly without crashing install', async () => {
  // Missing service registers cleanly and fails closed on transport-dependent reads.
  const emptyAdapter = createBiliAdapter({
    plugins: { social: install },
    policy: () => true,
  })
  const emptyTurn = emptyAdapter.start(makeEvent(), { turnId: 't-empty', scene: 'social' })
  emptyTurn.whale_open([TOOL_NAMES.notifications, TOOL_NAMES.feedbackStatus])
  await assert.rejects(
    emptyTurn.call({
      version: 1,
      id: 'e1',
      name: TOOL_NAMES.notifications,
      args: {},
    }),
    { code: 'service_unavailable' },
  )
  const emptyStatus = await emptyTurn.call({
    version: 1,
    id: 'e2',
    name: TOOL_NAMES.feedbackStatus,
    args: {},
  })
  assert.equal(emptyStatus.ownerConfigured, false)
  assert.equal(emptyStatus.policy.publicQuotaConfigured, false)
  emptyAdapter.dispose()

  // Minimal plain mock implementing `service.notifications`: empty-args `bili.social_notifications` calls it directly,
  // and `bili.social_notifications_filter` preserves advanced filtering.
  let notificationsCalls = 0
  const plainMock = {
    ownerId: 'owner-qa',
    selfId: 'self-qa',
    async notifications() {
      notificationsCalls += 1
      return [
        { id: 'n-qa-1', kind: 'reply', authorId: 'owner-qa', subjectId: 'video-qa', subjectKind: 'video', unread: true, text: 'QA owner reply' },
        { id: 'n-qa-2', kind: 'mention', authorId: 'peer-qa', unread: false, text: 'QA peer mention' },
      ]
    },
    async listComments({ subjectId }) {
      return subjectId === 'video-qa' ? [{ id: 'c-qa-1', authorId: 'owner-qa', text: 'Linked comment' }] : []
    },
  }
  const qaAdapter = createBiliAdapter({
    plugins: { social: install },
    services: { social: plainMock },
    policy: () => true,
  })
  const qaTurn = qaAdapter.start(makeEvent([]), { turnId: 't-qa', scene: 'social' })
  qaTurn.whale_open([TOOL_NAMES.notifications, TOOL_NAMES.notificationsFilter, TOOL_NAMES.comments])
  const allNotifs = await qaTurn.call({
    version: 1,
    id: 'q0',
    name: TOOL_NAMES.notifications,
    args: {},
  })
  assert.equal(notificationsCalls, 1)
  assert.equal(allNotifs.total, 2)
  assert.equal(allNotifs.ownerCount, 1)

  // Resource returned by empty-args notifications is bound in the turn for subsequent ref calls.
  const linkedComments = await qaTurn.call({
    version: 1,
    id: 'q0-comments',
    name: TOOL_NAMES.comments,
    args: { subject: 'video-qa', limit: 5 },
  })
  assert.equal(linkedComments.total, 1)
  assert.equal(linkedComments.items[0].isOwner, true)

  // Advanced filtering via bili.social_notifications_filter calls the same service.notifications backend.
  const unread = await qaTurn.call({
    version: 1,
    id: 'q1',
    name: TOOL_NAMES.notificationsFilter,
    args: { kind: 'reply', limit: 10, unreadOnly: true },
  })
  assert.equal(notificationsCalls, 2)
  assert.equal(unread.total, 1)
  assert.equal(unread.items[0].id, 'n-qa-1')
  assert.equal(unread.items[0].isOwner, true)
  qaAdapter.dispose()

  // Empty `{ items: [] }` response from minimal mock also works cleanly.
  let emptyCalls = 0
  const minimalAdapter = createBiliAdapter({
    plugins: { social: install },
    services: {
      social: {
        async notifications() {
          emptyCalls += 1
          return { items: [] }
        },
      },
    },
    policy: () => true,
  })
  const minTurn = minimalAdapter.start(makeEvent([]), { turnId: 't-min', scene: 'social' })
  minTurn.whale_open([TOOL_NAMES.notifications])
  const minRes = await minTurn.call({ version: 1, id: 'm-empty', name: TOOL_NAMES.notifications, args: {} })
  assert.equal(emptyCalls, 1)
  assert.equal(minRes.total, 0)
  assert.deepEqual(minRes.items, [])
  minimalAdapter.dispose()

  // Invalid config properties (e.g. function passed as quietAfterDays) remain strictly rejected.
  assert.throws(
    () => createBiliAdapter({
      plugins: { social: install },
      services: { social: { quietAfterDays: async () => 3 } },
      policy: () => true,
    }),
    { code: 'invalid_quiet_days' },
  )
})

test('moderation queue unit boundaries: queue capacity eviction and owner revocation', () => {
  const q = createModerationQueue({ ownerId: 'owner-1', maxDrafts: 2, now: () => BASE_TIME })
  const first = q.enqueue({ kind: 'dynamic', body: 'Post 1' }).draft
  const second = q.enqueue({ kind: 'dynamic', body: 'Post 2' }).draft
  // Queue full with 2 pending items -> third throws moderation_queue_full.
  assert.throws(() => q.enqueue({ kind: 'dynamic', body: 'Post 3' }), { code: 'moderation_queue_full' })

  // Owner approves then revokes (rejects) first draft -> finalized slot can be evicted for Post 3.
  assert.equal(q.approve(first.id, { actorId: 'owner-1' }).ok, true)
  assert.equal(q.reject(first.id, { actorId: 'owner-1', reason: 'changed mind' }).ok, true)
  const third = q.enqueue({ kind: 'dynamic', body: 'Post 3' }).draft
  assert.equal(third.id, 'draft-3')
  assert.equal(q.get(second.id).status, 'pending')
})

test('concurrent publish race guard, failed transport rollback, daily quota rollover, notification dedup and abort safety', async () => {
  let clock = Date.parse('2026-12-31T23:58:00+08:00')
  let unblockDynamic
  const transport = makeMockTransport()
  transport.publishDynamic = async (payload) => {
    transport.calls.publishDynamic.push(payload)
    return new Promise((resolve) => { unblockDynamic = resolve })
  }

  const service = createSocialService({
    ownerId: 'owner-1',
    selfId: 'self-1',
    transport,
    quotas: { shareDaily: 1, replyDaily: 1, dynamicDaily: 1, deleteDaily: 1 },
    publicSendEnabled: true,
    now: () => clock,
  })

  // Repeated listNotifications calls must not double-count weak owner signals.
  await service.listNotifications({ kind: 'all', limit: 10 })
  await service.listNotifications({ kind: 'all', limit: 10 })
  assert.equal(service.getStatus().feedback.weakSignalCount, 1)

  // Control characters rejected without queuing or calling transport.
  const badBody = await service.publishDynamic({ body: 'bad\u0007text' })
  assert.equal(badBody.ok, false)
  assert.equal(badBody.reason, 'control_chars_forbidden')

  // Concurrent double-publish on the same approved draft -> second blocked with draft_publish_in_flight.
  const d = await service.publishDynamic({ body: 'Daily post 1' })
  assert.equal(service.approveDraft(d.draftId, { actorId: 'owner-1' }).ok, true)
  const p1 = service.publishApprovedDraft(d.draftId)
  const p2 = await service.publishApprovedDraft(d.draftId)
  assert.equal(p2.ok, false)
  assert.equal(p2.reason, 'draft_publish_in_flight')
  assert.equal(transport.calls.publishDynamic.length, 1)

  // Non-risk transport failure leaves draft approved and does NOT consume quota.
  unblockDynamic({ ok: false, errorCode: 'NETWORK_ERROR' })
  const r1 = await p1
  assert.equal(r1.ok, false)
  assert.equal(r1.status, 'failed')
  assert.equal(service.getStatus().policy.quotas.dynamic.used, 0)

  // Retry succeeds and consumes the 1 daily dynamic quota.
  const pRetry = service.publishApprovedDraft(d.draftId)
  unblockDynamic({ ok: true, receiptId: 'dyn-ok-1' })
  const rRetry = await pRetry
  assert.equal(rRetry.ok, true)
  assert.equal(rRetry.sent, true)
  assert.equal(service.getStatus().policy.quotas.dynamic.used, 1)

  // Second dynamic on same logical day hits quota_exhausted.
  const d2 = await service.publishDynamic({ body: 'Daily post 2' })
  assert.equal(service.approveDraft(d2.draftId, { actorId: 'owner-1' }).ok, true)
  const rExhausted = await service.publishApprovedDraft(d2.draftId)
  assert.equal(rExhausted.ok, false)
  assert.equal(rExhausted.reason, 'quota_exhausted')

  // Cross UTC+8 midnight -> quota resets cleanly for the new day.
  clock = Date.parse('2027-01-01T00:02:00+08:00')
  const pNextDay = service.publishApprovedDraft(d2.draftId)
  unblockDynamic({ ok: true, receiptId: 'dyn-ok-2' })
  const rNextDay = await pNextDay
  assert.equal(rNextDay.ok, true)
  assert.equal(rNextDay.sent, true)

  // Aborted signal prevents post-await quota/draft mutation.
  const d3 = await service.publishDynamic({ body: 'Aborted post' })
  assert.equal(service.approveDraft(d3.draftId, { actorId: 'owner-1' }).ok, true)
  clock = Date.parse('2027-01-02T09:00:00+08:00')
  const ac = new AbortController()
  const pAborted = service.publishApprovedDraft(d3.draftId, { signal: ac.signal })
  ac.abort()
  unblockDynamic({ ok: true, receiptId: 'dyn-aborted' })
  await assert.rejects(pAborted, { code: 'aborted' })
  assert.equal(service.getStatus().policy.quotas.dynamic.used, 0)
})

test('evaluateActivity pure function: owner private chat, Bili DM, prior feedback, and strict exclusions', () => {
  const now = BASE_TIME

  // 1. Owner private chat (QQ / local private chat) keeps activity normal even if prior feedback & first share are old.
  const privateChat = evaluateActivity({
    ownerId: 'owner-1',
    selfId: 'self-1',
    now,
    firstShareAt: now - 10 * DAY_MS,
    priorFeedbackAt: now - 9 * DAY_MS,
    activities: [
      { actorId: 'owner-1', channel: 'qq_private', kind: 'message', at: now - 1 * DAY_MS },
    ],
  })
  assert.equal(privateChat.active, true)
  assert.equal(privateChat.band, 'normal')
  assert.equal(privateChat.daysSinceInteraction, 1)
  assert.equal(privateChat.lastActiveSource, 'owner_private_chat')
  assert.equal(privateChat.acceptedCount, 2) // prior_feedback + owner_private_chat

  // 2. Owner Bili DM resets silence band and clears askedOnce.
  const dmActive = evaluateActivity({
    ownerId: 'owner-1',
    selfId: 'self-1',
    now,
    firstShareAt: now - 10 * DAY_MS,
    askedAt: now - 3 * DAY_MS,
    activities: [
      { actorId: 'owner-1', channel: 'bili_dm', kind: 'message', at: now - 2 * DAY_MS },
    ],
  })
  assert.equal(dmActive.active, true)
  assert.equal(dmActive.band, 'normal')
  assert.equal(dmActive.daysSinceInteraction, 2)
  assert.equal(dmActive.lastActiveSource, 'owner_dm')
  assert.equal(dmActive.askedOnce, false)

  // 3. Prior feedback alone drives quiet (3..6d) and paused (>=7d) bands cleanly.
  const priorQuiet = evaluateActivity({
    ownerId: 'owner-1',
    now,
    priorFeedbackAt: now - 4 * DAY_MS,
    askedAt: now - 1 * DAY_MS,
    activities: [],
  })
  assert.equal(priorQuiet.active, false)
  assert.equal(priorQuiet.band, 'quiet')
  assert.equal(priorQuiet.daysSinceInteraction, 4)
  assert.equal(priorQuiet.lastActiveSource, 'prior_feedback')
  assert.equal(priorQuiet.askedOnce, true)

  const priorPaused = evaluateActivity({
    ownerId: 'owner-1',
    now,
    priorFeedbackAt: now - 8 * DAY_MS,
    activities: [],
  })
  assert.equal(priorPaused.active, false)
  assert.equal(priorPaused.band, 'paused')
  assert.equal(priorPaused.daysSinceInteraction, 8)

  // 4. All exclusion categories MUST NOT reset owner silence clock.
  const excludedOnly = evaluateActivity({
    ownerId: 'owner-1',
    selfId: 'self-1',
    now,
    firstShareAt: now - 8 * DAY_MS,
    activities: [
      // Non-owner DM with spoofed isOwner flag -> excluded (not_owner)
      { actorId: 'peer-1', isOwner: true, channel: 'bili_dm', kind: 'message', at: now - 1000 },
      // Non-owner private chat -> excluded (not_owner)
      { actorId: 'peer-2', channel: 'qq_private', kind: 'message', at: now - 1000 },
      // Owner speaking in group chat -> excluded (excluded_channel)
      { actorId: 'owner-1', channel: 'qq_group', kind: 'message', at: now - 1000 },
      // Self / bot outbound message -> excluded (self_or_outbound)
      { actorId: 'self-1', channel: 'bili_dm', kind: 'message', at: now - 1000 },
      { actorId: 'owner-1', channel: 'qq_private', kind: 'message', outbound: true, at: now - 1000 },
      // System / scheduler / wake / heartbeat -> excluded
      { actorId: 'owner-1', channel: 'scheduler', kind: 'wake', at: now - 1000 },
      { actorId: 'owner-1', channel: 'qq_private', kind: 'heartbeat', at: now - 1000 },
      // Recalled owner message -> excluded (recalled)
      { actorId: 'owner-1', channel: 'qq_private', kind: 'message', recalled: true, at: now - 1000 },
      // Weak owner signal (like) -> counted in weakSignalCount, excluded from active clock
      { actorId: 'owner-1', channel: 'bili_like', kind: 'like', at: now - 1000 },
      // Invalid & future timestamps -> excluded
      { actorId: 'owner-1', channel: 'bili_dm', kind: 'message', at: 0 },
      { actorId: 'owner-1', channel: 'bili_dm', kind: 'message', at: now + 60_000 },
    ],
  })
  assert.equal(excludedOnly.active, false)
  assert.equal(excludedOnly.band, 'paused')
  assert.equal(excludedOnly.daysSinceInteraction, 8)
  assert.equal(excludedOnly.lastActiveAt, null)
  assert.equal(excludedOnly.acceptedCount, 0)
  assert.equal(excludedOnly.weakSignalCount, 1)
  assert.equal(excludedOnly.excludedCount, 11)
  const reasons = excludedOnly.excluded.map((e) => e.reason)
  assert.deepEqual(reasons, [
    'not_owner',
    'not_owner',
    'excluded_channel',
    'self_or_outbound',
    'self_or_outbound',
    'excluded_channel',
    'excluded_kind',
    'recalled',
    'weak_signal',
    'invalid_time',
    'future_time',
  ])

  // 5. Unconfigured ownerId fails closed for actor activities.
  const noOwner = evaluateActivity({
    ownerId: null,
    now,
    firstShareAt: now - 8 * DAY_MS,
    activities: [
      { actorId: 'owner-1', channel: 'bili_dm', kind: 'message', at: now - 1000 },
    ],
  })
  assert.equal(noOwner.ownerConfigured, false)
  assert.equal(noOwner.acceptedCount, 0)
  assert.equal(noOwner.excluded[0].reason, 'not_owner')
  assert.equal(noOwner.band, 'paused')
})
