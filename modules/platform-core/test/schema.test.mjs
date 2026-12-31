import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PROTOCOL_VERSION,
  PROTOCOL_MINOR,
  PROTOCOL_SPEC,
  SUPPORTED_VERSIONS,
  EVENT_TYPES,
  V1_0_EVENT_TYPES,
  EMBED_KINDS,
  EFFECTS,
  PARAM_TYPES,
  ACTION_STATUSES,
  RESERVED_PARAMS,
  LIMITS,
  check,
  fields,
  token,
  name,
  label,
  resource,
  event,
  capability,
  action,
  actionResult,
  actorKey,
  conversationKey,
  resourceKey,
  sameActor,
  sameConversation,
  sameResource,
  walkContent,
  extractResources,
  identityBoundary,
  validateRefBinding,
  isVersionCompatible,
  negotiateVersion,
  migrateResource,
  migrateEvent,
  migrateAction,
  projectEventV1Core
} from '../protocol.mjs'
import { createRegistry } from '../index.mjs'
import { createHost } from '../../../bridge/adapters/platform-v1/host.mjs'
import { createBiliAdapter } from '../../bili-adapter/index.mjs'

const baseVideo = {
  version: 1,
  platform: 'bili',
  kind: 'video',
  id: 'res-video-1',
  label: 'Sample Video'
}

const baseEvent = {
  version: 1,
  platform: 'bili',
  id: 'evt-1',
  at: 1735600000000,
  type: 'message.received',
  conversation: { id: 'conv-1', kind: 'dm' },
  sender: { id: 'actor-1', label: 'Alice' },
  content: [{ type: 'text', text: 'hello' }]
}

test('protocol constants are frozen and coherent', () => {
  assert.equal(PROTOCOL_VERSION, 1)
  assert.equal(PROTOCOL_MINOR, 1)
  assert.equal(PROTOCOL_SPEC, 'whale-platform/1.1')
  assert.deepEqual(SUPPORTED_VERSIONS, [1])
  assert.ok(Object.isFrozen(EVENT_TYPES))
  assert.ok(Object.isFrozen(V1_0_EVENT_TYPES))
  assert.ok(Object.isFrozen(EMBED_KINDS))
  assert.ok(Object.isFrozen(EFFECTS))
  assert.ok(Object.isFrozen(PARAM_TYPES))
  assert.ok(Object.isFrozen(ACTION_STATUSES))
  assert.ok(Object.isFrozen(RESERVED_PARAMS))
  assert.ok(Object.isFrozen(LIMITS))
  for (const t of V1_0_EVENT_TYPES) assert.ok(EVENT_TYPES.includes(t))
})

test('primitives reject getters, symbols, non-plain objects, control/BiDi chars, and lone surrogates', () => {
  assert.equal(token('a:b.c_d-1'), 'a:b.c_d-1')
  assert.throws(() => token(''), { code: 'invalid_id' })
  assert.throws(() => token('.leading-dot'), { code: 'invalid_id' })
  assert.throws(() => token('a'.repeat(129)), { code: 'invalid_id' })
  assert.throws(() => token('has space'), { code: 'invalid_id' })

  assert.equal(name('bili_v1-a'), 'bili_v1-a')
  assert.throws(() => name('Bili'), { code: 'invalid_name' })
  assert.throws(() => name('has:colon'), { code: 'invalid_name' })
  assert.throws(() => name('1start'), { code: 'invalid_name' })

  assert.equal(label('鲸栈 🐳 OK'), '鲸栈 🐳 OK')
  assert.throws(() => label('a\nb'), { code: 'invalid_label' })
  assert.throws(() => label('a\u0085b'), { code: 'invalid_label' })
  assert.throws(() => label('spoof\u202ename'), { code: 'invalid_label' })
  assert.throws(() => label('spoof\u2066name'), { code: 'invalid_label' })
  assert.throws(() => label('bad\ud800surrogate'), { code: 'invalid_label' })
  assert.throws(() => label('x'.repeat(121)), { code: 'invalid_label' })

  // Getter/accessor TOCTOU protection
  let flip = 0
  const withGetter = {
    get id() {
      return flip++ === 0 ? 'safe' : 'evil'
    }
  }
  assert.throws(() => fields(withGetter, ['id']), { code: 'invalid_fields' })

  // Symbol key protection
  const withSym = { id: 'a', [Symbol('secret')]: 1 }
  assert.throws(() => fields(withSym, ['id']), { code: 'invalid_fields' })

  // Non-plain object rejection (including null-prototype external objects per v1 baseline)
  const nullProto = Object.assign(Object.create(null), { id: 'ok' })
  for (const bad of [null, undefined, [], new Date(), new Map(), 'str', 123, nullProto]) {
    assert.throws(() => fields(bad, ['id']), { code: 'invalid_fields' })
  }
  assert.throws(() => event(Object.assign(Object.create(null), baseEvent)), { code: 'invalid_fields' })
  assert.throws(() => resource(Object.assign(Object.create(null), baseVideo)), { code: 'invalid_fields' })
  assert.throws(() => event({ ...baseEvent, content: [Object.assign(Object.create(null), { type: 'text', text: 'x' })] }), { code: 'invalid_fields' })
  assert.throws(() => event({ ...baseEvent, content: [Object.create(null)] }), { code: 'invalid_segment' })
  check(true)
  assert.throws(() => check(false, 'custom_err'), { code: 'custom_err' })
})

test('resource preserves baseline shape, supports parentId/revision, and rejects URLs/authority', () => {
  // Exact baseline shape when optional fields omitted
  const minimal = resource({ version: 1, platform: 'bili', kind: 'video', id: 'res-1' })
  assert.deepEqual(Object.keys(minimal).sort(), ['id', 'kind', 'label', 'platform', 'version'])
  assert.equal(minimal.label, '')
  assert.ok(Object.isFrozen(minimal))
  // Idempotent
  assert.deepEqual(resource(minimal), minimal)

  // With structural parentId & revision
  const comment = resource({
    version: 1,
    platform: 'bili',
    kind: 'comment',
    id: 'cmt-9',
    parentId: 'res-1',
    revision: 'rev-2',
    label: 'Comment #9'
  })
  assert.equal(comment.parentId, 'res-1')
  assert.equal(comment.revision, 'rev-2')
  assert.throws(() => { comment.parentId = 'other' })

  // Rejects authority / raw URL / null label / unsupported version
  for (const bad of [
    { ...baseVideo, url: 'https://example.invalid/v' },
    { ...baseVideo, token: 'secret' },
    { ...baseVideo, owner: true },
    { ...baseVideo, scope: 'admin' },
    { ...baseVideo, label: null },
    { ...baseVideo, version: 2 },
    { ...baseVideo, version: 0 }
  ]) {
    assert.throws(() => resource(bad))
  }
})

test('event supports multi-platform types, optional threading fields, and defensive deep freezing', () => {
  // Baseline shape check (no extra undefined keys leaked)
  const minimal = event(baseEvent)
  assert.deepEqual(
    Object.keys(minimal).sort(),
    ['at', 'content', 'conversation', 'id', 'platform', 'sender', 'type', 'version']
  )
  assert.deepEqual(Object.keys(minimal.conversation).sort(), ['id', 'kind'])
  assert.deepEqual(event(minimal), minimal)

  // All v1.1 event types
  for (const type of EVENT_TYPES) {
    const e = event({ ...baseEvent, type })
    assert.equal(e.type, type)
  }

  // Empty content rules
  assert.throws(() => event({ ...baseEvent, type: 'message.received', content: [] }), { code: 'empty_message' })
  assert.throws(() => event({ ...baseEvent, type: 'message.updated', content: [] }), { code: 'empty_message' })
  assert.doesNotThrow(() => event({ ...baseEvent, type: 'content.available', content: [] }))
  assert.doesNotThrow(() => event({ ...baseEvent, type: 'session.started', content: [] }))
  assert.doesNotThrow(() => event({ ...baseEvent, type: 'session.ended', content: [] }))
  assert.doesNotThrow(() => event({ ...baseEvent, type: 'interaction.received', content: [] }))
  assert.doesNotThrow(() => event({ ...baseEvent, type: 'embed.updated', content: [] }))

  // Optional conversation.parentId/label, mention.label, threadId, schemaMinor
  const input = {
    ...baseEvent,
    schemaMinor: 1,
    platform: 'discord',
    replyTo: 'msg-0',
    threadId: 'thr-9',
    conversation: { id: 'chan-2', kind: 'thread', label: 'General', parentId: 'guild-1' },
    content: [
      { type: 'mention', id: 'actor-2', label: 'Bob' },
      { type: 'text', text: 'check this' }
    ]
  }
  const normalized = event(input)
  // Mutating caller input does not mutate frozen event
  input.conversation.id = 'mutated'
  input.content[0].label = 'mutated'
  assert.equal(normalized.conversation.id, 'chan-2')
  assert.equal(normalized.conversation.parentId, 'guild-1')
  assert.equal(normalized.content[0].label, 'Bob')
  assert.equal(normalized.threadId, 'thr-9')
  assert.equal(normalized.schemaMinor, 1)

  // Sparse array & NUL byte & lone surrogate rejection
  const sparse = []
  sparse[1] = { type: 'text', text: 'x' }
  assert.throws(() => event({ ...baseEvent, content: sparse }), { code: 'invalid_segment' })
  assert.throws(() => event({ ...baseEvent, content: [null] }), { code: 'invalid_segment' })
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'raw' }] }), { code: 'invalid_segment' })
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'text', text: 'a\u0000b' }] }), { code: 'invalid_text' })
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'text', text: 'bad\udc00' }] }), { code: 'invalid_text' })
  assert.throws(() => event({ ...baseEvent, schemaMinor: -1 }), { code: 'unsupported_version' })
})

test('embedded content preserves cross-platform provenance, enforces depth/size limits, and rejects authority', () => {
  const qqGroupWithBiliCard = event({
    version: 1,
    platform: 'qq',
    id: 'evt-qq-1',
    at: 1735600001000,
    type: 'message.received',
    conversation: { id: 'grp-100', kind: 'group', label: 'Dev Group' },
    sender: { id: 'qq-user-1', label: 'Sender' },
    content: [
      { type: 'text', text: 'Look at this forwarded video card:' },
      {
        type: 'embed',
        kind: 'forward',
        id: 'fwd-1',
        author: { id: 'qq-user-2', label: 'QuotedUser' },
        content: [
          { type: 'text', text: 'Original share' },
          {
            type: 'embed',
            kind: 'card',
            platform: 'bili',
            title: 'Bili Video Card',
            author: { id: 'bili-up-7', label: 'Uploader' },
            resource: baseVideo,
            content: [
              {
                type: 'embed',
                kind: 'quote',
                content: [{ type: 'text', text: 'Depth 3 quote inherits bili platform' }]
              }
            ]
          }
        ]
      }
    ]
  })

  // Provenance inheritance & isolation
  const outerEmbed = qqGroupWithBiliCard.content[1]
  assert.equal(outerEmbed.platform, 'qq') // inherited from outer event
  const biliCard = outerEmbed.content[1]
  assert.equal(biliCard.platform, 'bili') // explicit cross-platform provenance
  assert.equal(biliCard.resource.platform, 'bili')
  const depth3Quote = biliCard.content[0]
  assert.equal(depth3Quote.platform, 'bili') // inherited from enclosing bili card

  // Deep freeze on nested embed
  assert.throws(() => { outerEmbed.author.id = 'hijack' })
  assert.throws(() => { biliCard.content.push({ type: 'text', text: 'x' }) })

  // Depth 4 exceeds MAX_EMBED_DEPTH (3)
  const depth4 = {
    type: 'embed',
    kind: 'quote',
    content: [{
      type: 'embed',
      kind: 'quote',
      content: [{
        type: 'embed',
        kind: 'quote',
        content: [{
          type: 'embed',
          kind: 'quote',
          content: [{ type: 'text', text: 'too deep' }]
        }]
      }]
    }]
  }
  assert.throws(() => event({ ...baseEvent, content: [depth4] }), { code: 'embed_too_deep' })

  // Empty embed & invalid embed kind report invalid_segment (v1 baseline compatibility)
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'embed' }] }), { code: 'invalid_segment' })
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'embed', raw: 'x' }] }), { code: 'invalid_segment' })
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'embed', kind: 'quote' }] }), { code: 'invalid_segment' })
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'embed', kind: 'quote', truncated: 'yes' }] }), { code: 'invalid_segment' })
  assert.doesNotThrow(() => event({ ...baseEvent, content: [{ type: 'embed', kind: 'forward', truncated: true }] }))

  // Invalid embed kind reports invalid_segment; authority/URL smuggling on valid-kind embed reports invalid_fields
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'embed', kind: 'iframe', title: 'x' }] }), { code: 'invalid_segment' })
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'embed', kind: 'card', title: 'x', owner: true }] }), { code: 'invalid_fields' })
  assert.throws(() => event({ ...baseEvent, content: [{ type: 'embed', kind: 'card', title: 'x', url: 'https://x' }] }), { code: 'invalid_fields' })
  assert.throws(() => event({
    ...baseEvent,
    content: [{ type: 'embed', kind: 'quote', title: 'x', author: { id: 'u1', isOwner: true } }]
  }), { code: 'invalid_fields' })

  // Total segments limit across nested tree (128)
  const bigTree = Array.from({ length: 4 }, (_, i) => ({
    type: 'embed',
    kind: 'forward',
    id: `f-${i}`,
    content: Array.from({ length: 32 }, (_, j) => ({ type: 'text', text: `${i}-${j}` }))
  }))
  // 4 embeds + 128 texts = 132 > 128
  assert.throws(() => event({ ...baseEvent, content: bigTree }), { code: 'invalid_content' })

  // extractResources & walkContent collect nested resources and keep cross-platform distinct IDs
  const seen = []
  walkContent(qqGroupWithBiliCard.content, (seg, info) => {
    seen.push({ type: seg.type, depth: info.depth, platform: info.platform })
  }, { platform: qqGroupWithBiliCard.platform })
  assert.equal(seen[0].depth, 0)
  assert.equal(seen.some(s => s.depth === 2 && s.platform === 'bili'), true)

  const resources = extractResources(qqGroupWithBiliCard)
  assert.equal(resources.length, 1)
  assert.equal(resources[0].id, 'res-video-1')
  assert.equal(resources[0].platform, 'bili')

  // Same raw local id on two different platforms coexists cleanly
  const multiPlatformSameId = event({
    ...baseEvent,
    platform: 'qq',
    content: [
      { type: 'resource', resource: { version: 1, platform: 'qq', kind: 'image', id: '42' } },
      {
        type: 'embed',
        kind: 'card',
        platform: 'bili',
        resource: { version: 1, platform: 'bili', kind: 'video', id: '42' }
      }
    ]
  })
  const extracted = extractResources(multiPlatformSameId)
  assert.equal(extracted.length, 2)
  assert.deepEqual(extracted.map(resourceKey), ['qq:image:42', 'bili:video:42'])

  // Conflicting duplicate resource on same (platform, kind, id) throws resource_conflict
  const conflicting = event({
    ...baseEvent,
    content: [
      { type: 'resource', resource: { version: 1, platform: 'bili', kind: 'video', id: 'v1', label: 'A' } },
      {
        type: 'embed',
        kind: 'card',
        platform: 'bili',
        resource: { version: 1, platform: 'bili', kind: 'video', id: 'v1', label: 'B' }
      }
    ]
  })
  assert.throws(() => extractResources(conflicting), { code: 'resource_conflict' })
})

test('identity boundaries scope actors/conversations/resources by platform and ignore display labels', () => {
  assert.equal(actorKey('qq', '10001'), 'qq:actor:10001')
  assert.equal(actorKey('bili', '10001'), 'bili:actor:10001')
  assert.notEqual(actorKey('qq', '10001'), actorKey('bili', '10001'))

  // Tokens with colons remain unambiguous because platform/kind cannot contain ':'
  assert.equal(conversationKey('bili', 'dm', 'peer:10001'), 'bili:dm:peer:10001')
  assert.notEqual(conversationKey('bili', 'dm', '10001'), conversationKey('bili', 'group', '10001'))

  assert.equal(sameActor({ platform: 'qq', id: '10001', label: 'Old' }, { platform: 'qq', id: '10001', label: 'New' }), true)
  assert.equal(sameActor({ platform: 'qq', id: '10001' }, { platform: 'bili', id: '10001' }), false)
  assert.equal(sameActor(null, { platform: 'qq', id: '10001' }), false)

  assert.equal(
    sameConversation(
      { platform: 'bili', kind: 'dm', id: 'c1' },
      event({ ...baseEvent, platform: 'bili', conversation: { id: 'c1', kind: 'dm', label: 'Other' } })
    ),
    true
  )
  assert.equal(
    sameConversation(
      { platform: 'bili', kind: 'dm', id: 'c1' },
      { platform: 'qq', kind: 'dm', id: 'c1' }
    ),
    false
  )

  assert.equal(
    sameResource(
      { platform: 'bili', kind: 'video', id: 'v1', label: 'A' },
      { platform: 'bili', kind: 'video', id: 'v1', label: 'B' }
    ),
    true
  )
  assert.equal(
    sameResource(
      { platform: 'bili', kind: 'video', id: 'v1' },
      { platform: 'bili', kind: 'comment', id: 'v1' }
    ),
    false
  )

  // identityBoundary never leaks embed author as outer sender
  const crossEvt = event({
    version: 1,
    platform: 'qq',
    id: 'evt-cross',
    at: 1735600002000,
    type: 'message.received',
    conversation: { id: 'grp-1', kind: 'group' },
    sender: { id: 'qq-stranger', label: 'OwnerNicknameSpoof' },
    content: [
      {
        type: 'embed',
        kind: 'quote',
        platform: 'bili',
        author: { id: 'bili-owner', label: 'RealOwner' },
        resource: baseVideo
      }
    ]
  })
  const boundary = identityBoundary(crossEvt)
  assert.equal(boundary.platform, 'qq')
  assert.equal(boundary.senderId, 'qq-stranger')
  assert.equal(boundary.senderKey, 'qq:actor:qq-stranger')
  assert.equal(boundary.conversationKey, 'qq:group:grp-1')
  assert.deepEqual(boundary.embeddedPlatforms, ['bili'])
  assert.equal(boundary.crossPlatform, true)
  assert.ok(Object.isFrozen(boundary))
})

test('capability, action, validateRefBinding, and actionResult enforce routing/type/ref boundaries', () => {
  // Baseline 5-key shape preserved when optional fields omitted
  const baseCap = capability({
    name: 'bili.browse_inspect',
    description: 'Inspect video',
    scenes: ['watch'],
    effect: 'read',
    params: { video: 'ref' }
  })
  assert.deepEqual(Object.keys(baseCap).sort(), ['description', 'effect', 'name', 'params', 'scenes'])

  // Reserved routing/identity/authority/credential/prototype params rejected case-insensitively
  for (const badParam of [
    'target', 'recipient', 'chatId', 'chatid', 'conversationId', 'sessionId',
    'account', 'sender', 'platform', 'owner', 'isOwner', 'isowner',
    'admin', 'role', 'scope', 'bypass', 'token', 'cookie', 'apiKey', 'replyTo'
  ]) {
    assert.throws(
      () => capability({
        name: 'bili.dm_read',
        description: 'Read',
        scenes: ['dm'],
        effect: 'read',
        params: { [badParam]: 'text' }
      }),
      { code: 'invalid_param' },
      `Expected reserved param ${badParam} to be rejected`
    )
  }

  // Legitimate Bili plugin params pass
  const searchCap = capability({
    version: 1,
    name: 'bili.browse_search',
    description: 'Search videos',
    scenes: ['browse', 'watch'],
    effect: 'read',
    platforms: ['bili'],
    params: { query: 'text', page: 'int', detailed: 'bool', folder: 'ref' },
    optionalParams: ['page', 'detailed'],
    refKinds: { folder: ['folder', 'collection'] },
    idempotent: true
  })
  assert.equal(searchCap.version, 1)
  assert.deepEqual(searchCap.platforms, ['bili'])
  assert.deepEqual(searchCap.optionalParams, ['page', 'detailed'])
  assert.deepEqual(searchCap.refKinds.folder, ['folder', 'collection'])

  // Duplicate scenes rejected; ref param cannot be in optionalParams; invalid refKinds rejected
  assert.throws(() => capability({ ...baseCap, scenes: ['watch', 'watch'] }), { code: 'invalid_scene' })
  assert.throws(() => capability({ ...baseCap, optionalParams: ['video'] }), { code: 'invalid_param' })
  assert.throws(() => capability({ ...searchCap, refKinds: { query: ['video'] } }), { code: 'invalid_ref_kind' })
  assert.throws(() => capability({ ...baseCap, version: 2 }), { code: 'unsupported_version' })
  assert.throws(() => capability({ ...baseCap, params: null }), { code: 'invalid_fields' })

  // action allows omitting optional scalar params and normalizes -0 to 0
  const act1 = action({
    version: 1,
    id: 'act-1',
    name: searchCap.name,
    args: { query: 'whale', folder: 'fld-1' },
    idempotencyKey: 'idem-1'
  }, searchCap)
  assert.deepEqual(act1.args, { query: 'whale', folder: 'fld-1' })
  assert.equal(act1.idempotencyKey, 'idem-1')

  const act2 = action({
    version: 1,
    id: 'act-2',
    name: searchCap.name,
    args: { query: 'whale', page: -0, detailed: false, folder: 'fld-1' }
  }, searchCap)
  assert.ok(Object.is(act2.args.page, 0))

  // Missing required param, whitespace-only text, NUL byte, negative int, wrong version rejected (v1 baseline: invalid_action)
  assert.throws(() => action({ version: 1, id: 'a', name: searchCap.name, args: { folder: 'fld-1' } }, searchCap), { code: 'missing_param' })
  assert.throws(() => action({ version: 1, id: 'a', name: searchCap.name, args: { query: '   ', folder: 'fld-1' } }, searchCap), { code: 'invalid_text' })
  assert.throws(() => action({ version: 1, id: 'a', name: searchCap.name, args: { query: 'a\u0000b', folder: 'fld-1' } }, searchCap), { code: 'invalid_text' })
  assert.throws(() => action({ version: 1, id: 'a', name: searchCap.name, args: { query: 'x', page: -1, folder: 'fld-1' } }, searchCap), { code: 'invalid_integer' })
  assert.throws(() => action({ version: 2, id: 'a', name: searchCap.name, args: { query: 'x', folder: 'fld-1' } }, searchCap), { code: 'invalid_action' })
  assert.throws(() => action({ version: 0, id: 'a', name: searchCap.name, args: { query: 'x', folder: 'fld-1' } }, searchCap), { code: 'invalid_action' })
  assert.throws(() => action({ version: 1, id: 'a', name: 'bili.other', args: { query: 'x', folder: 'fld-1' } }, searchCap), { code: 'invalid_action' })
  assert.throws(() => action({ version: 1, id: 'a', name: searchCap.name, args: {} }, null), { code: 'invalid_capability' })

  // validateRefBinding enforces refKinds & platform boundary
  const goodFolder = resource({ version: 1, platform: 'bili', kind: 'folder', id: 'fld-1' })
  const wrongKind = resource({ version: 1, platform: 'bili', kind: 'comment', id: 'fld-1' })
  const wrongPlatform = resource({ version: 1, platform: 'qq', kind: 'folder', id: 'fld-1' })
  assert.equal(validateRefBinding(searchCap, { folder: goodFolder }).folder.id, 'fld-1')
  assert.throws(() => validateRefBinding(searchCap, { folder: wrongKind }), { code: 'wrong_resource_kind' })
  assert.throws(() => validateRefBinding(searchCap, { folder: wrongPlatform }), { code: 'wrong_resource_platform' })
  assert.throws(() => validateRefBinding(searchCap, {}), { code: 'unknown_resource' })

  // actionResult supports ok / unknown / denied / failed / suppressed + resources & content
  const res = actionResult({
    version: 1,
    actionId: 'act-1',
    platform: 'bili',
    status: 'unknown',
    code: 'RECEIPT_TIMEOUT',
    summary: 'Delivery outcome uncertain; reconcile before retry',
    resources: [baseVideo, baseVideo] // identical duplicate deduplicated
  })
  assert.equal(res.status, 'unknown')
  assert.equal(res.resources.length, 1)
  assert.ok(Object.isFrozen(res))
  assert.deepEqual(actionResult(res), res)
  assert.throws(() => actionResult({ version: 1, actionId: 'act-1', status: 'maybe' }), { code: 'invalid_status' })
  assert.throws(() => actionResult({
    version: 1,
    actionId: 'act-1',
    status: 'ok',
    resources: [
      { ...baseVideo, label: 'A' },
      { ...baseVideo, label: 'B' }
    ]
  }), { code: 'resource_conflict' })
})

test('version negotiation, v0->v1 migration, and v1.1->v1.0 downlevel projection', () => {
  assert.equal(isVersionCompatible(1), true)
  assert.equal(isVersionCompatible(2), false)
  assert.equal(isVersionCompatible(0), false)
  assert.equal(isVersionCompatible('1'), false)
  assert.equal(negotiateVersion([1, 2]), 1)
  assert.equal(negotiateVersion([2, 3]), null)
  assert.equal(negotiateVersion(1), 1)
  assert.equal(negotiateVersion([1, 2], [1, 2]), 2)

  // migrateResource: v0 legacy fields -> canonical v1
  const migratedRes = migrateResource({
    provider: 'bili',
    kind: 'video',
    id: 'res-legacy-1',
    title: 'Legacy Title'
  })
  assert.deepEqual(migratedRes, {
    version: 1,
    platform: 'bili',
    id: 'res-legacy-1',
    kind: 'video',
    label: 'Legacy Title'
  })
  assert.deepEqual(migrateResource(migratedRes), migratedRes)
  // Still fails closed on URL/authority and v2+
  assert.throws(() => migrateResource({ provider: 'bili', kind: 'video', id: 'r', url: 'http://x' }), { code: 'invalid_fields' })
  assert.throws(() => migrateResource({ version: 2, platform: 'bili', kind: 'video', id: 'r' }), { code: 'unsupported_version' })

  // migrateEvent: v0 legacy fields + nested v0 embed resource -> canonical v1
  const legacyEvt = {
    version: 0,
    platform: 'qq',
    id: 'evt-v0',
    type: 'message.received',
    timestamp: 1735600003000,
    channel: { id: 'grp-1', kind: 'group' },
    user: { id: 'u-1', label: 'Tester' },
    content: [
      { type: 'text', text: 'hello' },
      {
        type: 'embed',
        kind: 'card',
        platform: 'bili',
        resource: { provider: 'bili', kind: 'video', id: 'bv-1', title: 'Clip' }
      }
    ]
  }
  const v1Evt = migrateEvent(legacyEvt)
  assert.equal(v1Evt.version, 1)
  assert.equal(v1Evt.at, 1735600003000)
  assert.equal(v1Evt.conversation.id, 'grp-1')
  assert.equal(v1Evt.sender.id, 'u-1')
  assert.equal(v1Evt.content[1].resource.version, 1)
  assert.equal(v1Evt.content[1].resource.platform, 'bili')
  assert.deepEqual(migrateEvent(v1Evt), v1Evt)

  // Legacy text shorthand
  const v1Text = migrateEvent({
    platform: 'bili',
    id: 'evt-v0-text',
    type: 'message.received',
    at: 1735600004000,
    conversation: { id: 'dm-1', kind: 'dm' },
    sender: { id: 'u-1' },
    text: 'plain v0 text'
  })
  assert.deepEqual(v1Text.content, [{ type: 'text', text: 'plain v0 text' }])

  // Rejects ambiguous dual fields, authority smuggling, and v2
  assert.throws(() => migrateEvent({ ...legacyEvt, at: 1735600003000 }), { code: 'invalid_fields' })
  assert.throws(() => migrateEvent({ ...legacyEvt, user: { id: 'u-1', owner: true } }), { code: 'invalid_fields' })
  assert.throws(() => migrateEvent({ ...baseEvent, version: 2 }), { code: 'unsupported_version' })

  // migrateAction: v0 -> v1
  const cap = capability({
    name: 'bili.browse_inspect',
    description: 'Inspect',
    scenes: ['watch'],
    effect: 'read',
    params: { video: 'ref' }
  })
  const migratedAct = migrateAction({ id: 'act-v0', name: cap.name, args: { video: 'bv-1' } }, cap)
  assert.equal(migratedAct.version, 1)
  assert.deepEqual(migrateAction(migratedAct, cap), migratedAct)
  assert.throws(() => migrateAction({ version: 2, id: 'a', name: cap.name, args: { video: 'bv-1' } }, cap), { code: 'unsupported_version' })

  // projectEventV1Core: v1.1 event with embeds & new fields -> strict v1.0 baseline subset
  const richV11 = event({
    version: 1,
    schemaMinor: 1,
    platform: 'bili',
    id: 'evt-v11',
    at: 1735600005000,
    type: 'interaction.received',
    threadId: 'thr-1',
    replyTo: 'msg-parent',
    conversation: { id: 'dyn-1', kind: 'comment', label: 'Comments', parentId: 'vid-0' },
    sender: { id: 'actor-9', label: 'Viewer' },
    content: [
      { type: 'mention', id: 'actor-0', label: 'Host' },
      {
        type: 'embed',
        kind: 'repost',
        platform: 'bili',
        title: 'Original Post',
        author: { id: 'actor-5', label: 'Author5' },
        resource: { ...baseVideo, parentId: 'folder-1', revision: 'r1' },
        content: [{ type: 'text', text: 'Nested body' }]
      }
    ]
  })

  const projected = projectEventV1Core(richV11)
  assert.equal(projected.version, 1)
  assert.equal(projected.type, 'content.available')
  assert.ok(V1_0_EVENT_TYPES.includes(projected.type))
  assert.equal(projected.schemaMinor, undefined)
  assert.equal(projected.threadId, undefined)
  assert.equal(projected.replyTo, 'msg-parent')
  assert.deepEqual(Object.keys(projected.conversation).sort(), ['id', 'kind'])
  assert.equal(projected.content.every(seg => ['text', 'mention', 'resource'].includes(seg.type)), true)
  // Mention stripped to v1.0 keys
  assert.deepEqual(Object.keys(projected.content[0]).sort(), ['id', 'type'])
  // Embed summarized as safe text + lifted resource stripped to v1.0 keys
  assert.equal(projected.content[1].type, 'text')
  assert.match(projected.content[1].text, /\[embed:bili:repost\]/)
  assert.equal(projected.content[2].type, 'resource')
  assert.deepEqual(Object.keys(projected.content[2].resource).sort(), ['id', 'kind', 'label', 'platform', 'version'])
  assert.equal(projected.content[2].resource.id, 'res-video-1')
  // Idempotent
  assert.deepEqual(projectEventV1Core(projected), projected)
})

test('interoperates cleanly with frozen createRegistry, createHost, and createBiliAdapter', async () => {
  const cap = capability({
    name: 'bili.browse_inspect',
    description: 'Inspect',
    scenes: ['watch'],
    effect: 'read',
    platforms: ['bili'],
    params: { video: 'ref', detailed: 'bool' },
    optionalParams: ['detailed'],
    refKinds: { video: ['video'] }
  })

  // Event carrying video ONLY inside an embed -> projectEventV1Core lifts it for v1.0 registry binding
  const embeddedEvt = event({
    version: 1,
    platform: 'bili',
    id: 'evt-embed-1',
    at: 1735600006000,
    type: 'content.available',
    conversation: { id: 'feed-1', kind: 'feed' },
    sender: { id: 'actor-1' },
    content: [
      {
        type: 'embed',
        kind: 'card',
        platform: 'bili',
        title: 'Recommended',
        resource: baseVideo
      }
    ]
  })
  const v1CoreEvt = projectEventV1Core(embeddedEvt)

  const adapter = createBiliAdapter({
    plugins: {
      browse: ({ register, service }) => {
        register(cap, ctx => {
          const bound = validateRefBinding(cap, ctx.refs, { platform: 'bili' })
          return actionResult({
            version: 1,
            actionId: ctx.request.id,
            platform: 'bili',
            status: 'ok',
            summary: service.inspect(bound.video, ctx.request.args.detailed ?? false)
          })
        })
      }
    },
    services: {
      browse: {
        inspect: (v, detailed) => `${v.id}:${detailed ? 'full' : 'brief'}`
      }
    },
    policy: () => true
  })

  const turn = adapter.start(v1CoreEvt, { turnId: 'turn-compat-1', scene: 'watch' })
  turn.whale_open([cap.name])
  const out = await turn.call({
    version: 1,
    id: 'act-compat-1',
    name: cap.name,
    args: { video: baseVideo.id }
  })
  assert.equal(out.status, 'ok')
  assert.equal(out.summary, 'res-video-1:brief')
  adapter.dispose()

  // Also verify direct createHost + createRegistry with optional scalar arg supplied
  const reg = createRegistry()
  reg.register(cap, ctx => ctx.request.args.detailed)
  const host = createHost(reg)
  const ht = host.start(v1CoreEvt, { turnId: 'turn-host-1', scene: 'watch', authorize: () => true })
  ht.whale_open([cap.name])
  assert.equal(
    await ht.call({ version: 1, id: 'act-h1', name: cap.name, args: { video: baseVideo.id, detailed: true } }),
    true
  )
  host.dispose()
})

test('adversarial payloads: __proto__ JSON smuggling, byte/segment truncation, and multi-platform embedded host', () => {
  // JSON-parsed __proto__ key rejected on event, resource, capability params, and actionResult
  const protoPayload = JSON.parse('{"__proto__":{"owner":true},"version":1,"platform":"bili","kind":"video","id":"r1"}')
  assert.throws(() => resource(protoPayload), { code: 'invalid_fields' })
  const protoParams = JSON.parse('{"__proto__":"text"}')
  assert.throws(() => capability({
    name: 'bili.dm_read',
    description: 'Read',
    scenes: ['dm'],
    effect: 'read',
    params: protoParams
  }), { code: 'invalid_param' })

  // args_too_large and result_too_large
  const multiTextCap = capability({
    name: 'bili.social_draft',
    description: 'Draft',
    scenes: ['social'],
    effect: 'publish',
    params: { a: 'text', b: 'text', c: 'text' }
  })
  assert.throws(() => action({
    version: 1,
    id: 'act-big',
    name: multiTextCap.name,
    args: { a: 'x'.repeat(6000), b: 'y'.repeat(6000), c: 'z'.repeat(6000) }
  }, multiTextCap), { code: 'args_too_large' })

  assert.throws(() => actionResult({
    version: 1,
    actionId: 'act-big-res',
    status: 'ok',
    content: [{ type: 'text', text: '字'.repeat(23000) }]
  }), { code: 'result_too_large' })

  // actionResult rejects authority/URL fields
  assert.throws(() => actionResult({ version: 1, actionId: 'a1', status: 'ok', token: 'secret' }), { code: 'invalid_fields' })
  assert.throws(() => actionResult({ version: 1, actionId: 'a1', status: 'ok', url: 'https://x' }), { code: 'invalid_fields' })

  // Embedded host wrapping multiple distinct external platforms
  const hostEvt = event({
    version: 1,
    platform: 'embedded',
    id: 'evt-widget-1',
    at: 1735600007000,
    type: 'embed.updated',
    conversation: { id: 'panel-1', kind: 'embedded', label: 'Console Panel' },
    sender: { id: 'host-viewport', label: 'Viewport' },
    content: [
      {
        type: 'embed',
        kind: 'widget',
        platform: 'bili',
        title: 'Player',
        resource: baseVideo
      },
      {
        type: 'embed',
        kind: 'quote',
        platform: 'qq',
        author: { id: 'qq-u1', label: 'Member' },
        content: [{ type: 'text', text: 'cross-platform note' }]
      }
    ]
  })
  const b = identityBoundary(hostEvt)
  assert.equal(b.platform, 'embedded')
  assert.deepEqual(b.embeddedPlatforms, ['bili', 'qq'])
  assert.equal(b.crossPlatform, true)

  // projectEventV1Core bounds segment count <= 64 and bytes <= 65536 when expanding many embeds
  const manyEmbeds = event({
    version: 1,
    platform: 'bili',
    id: 'evt-many',
    at: 1735600008000,
    type: 'content.available',
    conversation: { id: 'feed-1', kind: 'feed' },
    sender: { id: 'sys-1' },
    content: Array.from({ length: 40 }, (_, i) => ({
      type: 'embed',
      kind: 'card',
      platform: 'bili',
      title: `Card ${i}`,
      resource: { version: 1, platform: 'bili', kind: 'video', id: `vid-${i}` }
    }))
  })
  const projectedMany = projectEventV1Core(manyEmbeds)
  assert.equal(projectedMany.content.length, LIMITS.maxSegments)
  assert.deepEqual(projectedMany.content[LIMITS.maxSegments - 1], { type: 'text', text: '[truncated]' })

  const hugeEmbed = event({
    version: 1,
    platform: 'bili',
    id: 'evt-huge',
    at: 1735600009000,
    type: 'message.received',
    conversation: { id: 'dm-1', kind: 'dm' },
    sender: { id: 'u-1' },
    content: [
      { type: 'embed', kind: 'quote', content: [{ type: 'text', text: 'a'.repeat(32500) }] },
      { type: 'embed', kind: 'quote', content: [{ type: 'text', text: 'b'.repeat(32500) }] }
    ]
  })
  const projectedHuge = projectEventV1Core(hugeEmbed)
  assert.ok(Buffer.byteLength(JSON.stringify(projectedHuge)) <= LIMITS.maxEventBytes)
  assert.ok(projectedHuge.content.length >= 1)
})
