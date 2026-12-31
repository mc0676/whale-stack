import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createRegistry,
  toJsonSchema,
  formatDirectory,
  estimateSchemaMetrics
} from '../index.mjs'
import {
  createHost,
  mountTurn,
  createHostAdapter
} from '../../../bridge/adapters/platform-v1/host.mjs'
import { createBiliAdapter } from '../../bili-adapter/index.mjs'

const video1 = { version: 1, platform: 'bili', kind: 'video', id: 'bv-1', label: 'Demo 1' }
const video2 = { version: 1, platform: 'bili', kind: 'video', id: 'bv-2', label: 'Demo 2' }
const foreignRes = { version: 1, platform: 'other', kind: 'video', id: 'ext-9', label: 'External' }

const baseEvent = {
  version: 1,
  platform: 'bili',
  id: 'evt-1',
  at: 1700000000000,
  type: 'content.available',
  conversation: { id: 'feed-1', kind: 'feed' },
  sender: { id: 'user-1', label: 'Alice' },
  content: [{ type: 'resource', resource: video1 }]
}

function makeBiliCatalog() {
  return [
    { name: 'bili.browse_search', description: 'Search Bili videos by keyword', scenes: ['browse', 'watch'], effect: 'read', params: { query: 'text', page: 'int' } },
    { name: 'bili.browse_feed', description: 'Read recommended feed items', scenes: ['browse'], effect: 'read', params: { limit: 'int' } },
    { name: 'bili.browse_inspect', description: 'Inspect video metadata and summary', scenes: ['browse', 'watch'], effect: 'read', params: { video: 'ref' } },
    { name: 'bili.browse_watch', description: 'Watch video keyframes and transcript', scenes: ['watch'], effect: 'read', params: { video: 'ref', detailed: 'bool' } },
    { name: 'bili.browse_comments', description: 'Read top comments for a video', scenes: ['watch'], effect: 'read', params: { video: 'ref', limit: 'int' } },
    { name: 'bili.browse_danmaku', description: 'Sample danmaku lines from a video', scenes: ['watch'], effect: 'read', params: { video: 'ref' } },
    { name: 'bili.browse_favorite', description: 'Save video into favorites folder', scenes: ['watch'], effect: 'save', params: { video: 'ref' } },
    { name: 'bili.dm_inbox', description: 'List recent unread direct messages', scenes: ['dm'], effect: 'read', params: { limit: 'int' } },
    { name: 'bili.dm_history', description: 'Read direct message thread history', scenes: ['dm'], effect: 'read', params: { limit: 'int' } },
    { name: 'bili.social_notify', description: 'Read social notifications and mentions', scenes: ['social'], effect: 'read', params: { limit: 'int' } },
    { name: 'bili.social_reply', description: 'Reply to a public comment thread', scenes: ['social'], effect: 'publish', params: { text: 'text' } },
    { name: 'bili.social_delete', description: 'Delete a previously published item', scenes: ['social'], effect: 'delete', params: { item: 'ref' } }
  ]
}

function createMockToolSink() {
  const registered = new Map()
  const history = []
  return {
    registered,
    history,
    register(toolDef) {
      assert.equal(typeof toolDef.name, 'string')
      assert.equal(typeof toolDef.execute, 'function')
      assert.ok(!registered.has(toolDef.name), `duplicate sink register: ${toolDef.name}`)
      registered.set(toolDef.name, toolDef)
      history.push({ op: 'register', name: toolDef.name })
      let removed = false
      return () => {
        if (removed) return
        removed = true
        registered.delete(toolDef.name)
        history.push({ op: 'unregister', name: toolDef.name })
      }
    }
  }
}

test('dynamic registration, atomic plugin mount rollback, and explicit seal', async () => {
  const events = []
  const reg = createRegistry({ dynamic: true, onEvent: e => events.push(e) })

  // Atomic mount rollback: second tool violates scene boundary, first must not persist.
  assert.throws(() => reg.mount(({ register }) => {
    register(makeBiliCatalog()[0], () => 'ok')
    register({ ...makeBiliCatalog()[7], name: 'bili.browse_sneaky' }, () => 'bad')
  }, { prefix: 'bili.browse_', scenes: ['browse', 'watch'], effects: ['read'] }), { code: 'plugin_boundary' })

  assert.equal(reg.size, 0)
  assert.equal(reg.version, 0)
  assert.equal(events.length, 0)

  // Valid plugin mount.
  const added = reg.mount(({ register, service }) => {
    register(makeBiliCatalog()[0], ctx => service.search(ctx.request.args.query))
    register(makeBiliCatalog()[2], ctx => service.inspect(ctx.refs.video))
  }, {
    prefix: 'bili.browse_',
    scenes: ['browse', 'watch'],
    effects: ['read'],
    service: { search: q => `q:${q}`, inspect: v => `v:${v.id}` }
  })
  assert.deepEqual(added, ['bili.browse_search', 'bili.browse_inspect'])
  assert.equal(reg.has('bili.browse_inspect'), true)
  assert.deepEqual(reg.scenes(), ['browse', 'watch'])
  assert.deepEqual(reg.specs('browse').map(d => d.name), ['bili.browse_inspect', 'bili.browse_search'])

  // Active turn sees dynamically registered and unregistered tools immediately.
  const turn = reg.begin(baseEvent, { turnId: 'dyn-1', scene: 'watch', authorize: () => true })
  assert.equal(reg.sealed, false)
  turn.open(['bili.browse_inspect'])
  assert.equal(await turn.execute({ version: 1, id: 'a1', name: 'bili.browse_inspect', args: { video: 'bv-1' } }), 'v:bv-1')

  // Dynamic register while turn is live.
  reg.register(makeBiliCatalog()[5], ctx => `dm:${ctx.refs.video.id}`)
  assert.ok(turn.directory().includes('bili.browse_danmaku'))

  // Dynamic unregister revokes an already-opened tool immediately.
  assert.equal(reg.unregister('bili.browse_inspect'), true)
  assert.equal(reg.unregister('bili.browse_inspect'), false)
  assert.ok(!turn.directory().includes('bili.browse_inspect'))
  assert.deepEqual(turn.opened(), [])
  await assert.rejects(
    turn.execute({ version: 1, id: 'a2', name: 'bili.browse_inspect', args: { video: 'bv-1' } }),
    { code: 'not_open' }
  )

  // Explicit seal locks registry against further mutations.
  reg.seal()
  assert.equal(reg.sealed, true)
  assert.throws(() => reg.register(makeBiliCatalog()[1], () => null), { code: 'sealed' })
  assert.throws(() => reg.unregister('bili.browse_search'), { code: 'sealed' })
  turn.close()
})

test('scene switching reclaims tools, expires resources, and aborts in-flight handlers', async () => {
  const reg = createRegistry()
  let unblock, inflightSignal, inflightRemember
  reg.register(makeBiliCatalog()[0], ctx => {
    ctx.remember(video2)
    return 'searched'
  })
  reg.register(makeBiliCatalog()[2], ctx => new Promise(resolve => {
    unblock = resolve
    inflightSignal = ctx.signal
    inflightRemember = ctx.remember
  }))
  reg.register(makeBiliCatalog()[7], () => 'inbox-items')

  const turn = reg.begin(baseEvent, { turnId: 'sc-1', scene: 'browse', authorize: () => true })
  turn.open(['bili.browse_search', 'bili.browse_inspect'])
  assert.equal(await turn.execute({ version: 1, id: 'a1', name: 'bili.browse_search', args: { query: 'test', page: 1 } }), 'searched')
  assert.equal(turn.resources().length, 2)

  // Invalid scene switch fails atomically without affecting active scene.
  assert.throws(() => turn.switchScene('../bad'), { code: 'invalid_scene' })
  assert.equal(turn.state().scene, 'browse')
  assert.equal(turn.opened().length, 2)

  // Start async tool execution, then switch scene before it completes.
  const inflight = turn.execute({ version: 1, id: 'a2', name: 'bili.browse_inspect', args: { video: 'bv-1' } })
  const switched = turn.switchScene('dm')
  assert.equal(switched.from, 'browse')
  assert.equal(switched.to, 'dm')
  assert.deepEqual(switched.reclaimedTools, ['bili.browse_search', 'bili.browse_inspect'])
  assert.equal(switched.expiredResources, 2)
  assert.equal(switched.revision, 1)

  // Previous epoch signal aborted, stale remember blocked, in-flight rejects with scene_changed.
  assert.equal(inflightSignal.aborted, true)
  assert.throws(() => inflightRemember(video1), { code: 'scene_changed' })
  unblock('late-result')
  await assert.rejects(inflight, { code: 'scene_changed' })

  // New scene only exposes dm tools and has 0 inherited resources.
  assert.deepEqual(turn.directory(), ['bili.dm_inbox'])
  assert.deepEqual(turn.opened(), [])
  assert.deepEqual(turn.resources(), [])

  // Switching back with keepSourceResources re-seeds only source event resources (not video2).
  const back = turn.switchScene('watch', { keepSourceResources: true })
  assert.equal(back.to, 'watch')
  assert.deepEqual(turn.resources().map(r => r.id), ['bv-1'])
  turn.close()
})

test('bounded LRU eviction, idle TTL step reclaim, manual reclaim, and KV-cache order preservation', async () => {
  const reg = createRegistry({ maxOpened: 3, maxOpenBatch: 3, idleTtlSteps: 2 })
  for (const spec of makeBiliCatalog().slice(0, 6)) {
    reg.register(spec, ctx => `${spec.name}:${ctx.request.id}`)
  }

  const turn = reg.begin(baseEvent, { turnId: 'lru-1', scene: 'watch', authorize: () => true })
  // Open 3 tools (order: search, inspect, watch). Duplicates in a single batch are deduplicated.
  const opened1 = turn.open(['bili.browse_search', 'bili.browse_inspect', 'bili.browse_search'])
  assert.deepEqual(opened1.map(d => d.name), ['bili.browse_search', 'bili.browse_inspect'])
  turn.open(['bili.browse_watch'])
  assert.deepEqual(turn.opened().map(d => d.name), ['bili.browse_search', 'bili.browse_inspect', 'bili.browse_watch'])

  // Execute bili.browse_search so it becomes recently used, WITHOUT reordering opened() list!
  await turn.execute({ version: 1, id: 'a1', name: 'bili.browse_search', args: { query: 'hi', page: 1 } })
  assert.deepEqual(turn.opened().map(d => d.name), ['bili.browse_search', 'bili.browse_inspect', 'bili.browse_watch'])

  // Opening a 4th tool evicts the least-recently-used tool (bili.browse_inspect), keeping search & watch in order.
  turn.open(['bili.browse_comments'])
  assert.deepEqual(turn.opened().map(d => d.name), ['bili.browse_search', 'bili.browse_watch', 'bili.browse_comments'])

  // Step 1: use bili.browse_comments; other two are idle by 1 step.
  assert.deepEqual(turn.advanceStep(), [])
  await turn.execute({ version: 1, id: 'a2', name: 'bili.browse_comments', args: { video: 'bv-1', limit: 5 } })

  // Step 2: search and watch reach idleTtlSteps (2 - 0 >= 2) and are automatically reclaimed; comments survives!
  const idleReclaimed = turn.advanceStep()
  assert.deepEqual(idleReclaimed, ['bili.browse_search', 'bili.browse_watch'])
  assert.deepEqual(turn.opened().map(d => d.name), ['bili.browse_comments'])

  // Manual reclaim clears remaining opened tool.
  assert.deepEqual(turn.reclaim(), ['bili.browse_comments'])
  assert.deepEqual(turn.opened(), [])
  assert.ok(turn.state().reclaimedCount >= 4)
  turn.close()
})

test('layered fail-closed policy, effect guardrail, resource-level execute authorization, and revocation reclaim', async () => {
  const deniedPhases = []
  let allowInspect = true
  let allowGlobal = true

  const reg = createRegistry({
    policy: () => allowGlobal,
    onEvent: e => { if (e.type === 'tool.denied') deniedPhases.push(e) }
  })
  for (const spec of makeBiliCatalog()) {
    reg.register(spec, ctx => ctx.refs?.video?.id ?? 'ok')
  }

  const evtWithTwo = {
    ...baseEvent,
    content: [
      { type: 'resource', resource: video1 },
      { type: 'resource', resource: foreignRes }
    ]
  }

  const turn = reg.begin(evtWithTwo, {
    turnId: 'perm-1',
    scene: 'watch',
    allowedEffects: ['read'],
    authorize(ctx) {
      if (ctx.def.name === 'bili.browse_inspect' && !allowInspect) return false
      // Resource-level authorization during execute phase: only allow bili platform resources!
      if (ctx.phase === 'execute' && ctx.refs?.video) {
        return ctx.refs.video.platform === 'bili'
      }
      return true
    }
  })

  // save-effect tool (bili.browse_favorite) is hidden & blocked by allowedEffects:['read'].
  assert.ok(!turn.directory().includes('bili.browse_favorite'))
  assert.throws(() => turn.open(['bili.browse_favorite']), { code: 'forbidden' })

  // Open inspect, execute on bili video succeeds.
  turn.open(['bili.browse_inspect'])
  assert.equal(await turn.execute({ version: 1, id: 'a1', name: 'bili.browse_inspect', args: { video: 'bv-1' } }), 'bv-1')

  // Execute on foreign-platform resource is rejected by resource-level policy AND reclaims tool.
  await assert.rejects(
    turn.execute({ version: 1, id: 'a2', name: 'bili.browse_inspect', args: { video: 'ext-9' } }),
    { code: 'forbidden' }
  )
  assert.deepEqual(turn.opened(), [])

  // Re-open, then revoke via globalPolicy -> pruned on list(), stays closed even if re-granted.
  turn.open(['bili.browse_inspect'])
  allowGlobal = false
  assert.deepEqual(turn.list(), [])
  assert.deepEqual(turn.opened(), [])
  allowGlobal = true
  await assert.rejects(
    turn.execute({ version: 1, id: 'a3', name: 'bili.browse_inspect', args: { video: 'bv-1' } }),
    { code: 'not_open' }
  )

  // Async / throwing / non-boolean global policy all fail closed without unhandledRejection.
  for (const badPolicy of [async () => true, () => Promise.reject(new Error('boom')), () => { throw new Error('err') }, () => 1]) {
    const r2 = createRegistry({ policy: badPolicy })
    r2.register(makeBiliCatalog()[2], () => 'x')
    const t2 = r2.begin(baseEvent, { turnId: 'bad-p', scene: 'watch', authorize: () => true })
    assert.deepEqual(t2.list(), [])
    t2.close()
  }

  assert.ok(deniedPhases.length >= 2)
  turn.close()
})

test('token reduction metrics, grouped directory, zero-tool scenes, and deterministic JSON schemas', () => {
  const reg = createRegistry()
  const catalog = makeBiliCatalog()
  for (const spec of catalog) reg.register(spec, () => 'ok')

  // Deterministic sorted parameter schema.
  const schema = toJsonSchema(catalog[0])
  assert.deepEqual(Object.keys(schema.properties), ['page', 'query'])
  assert.deepEqual(schema.required, ['page', 'query'])
  assert.equal(schema.additionalProperties, false)

  // Grouped compact directory.
  const grouped = formatDirectory(['bili.browse_watch', 'bili.browse_search', 'bili.browse_inspect'])
  assert.equal(grouped, 'bili.{browse_inspect,browse_search,browse_watch}')
  assert.equal(formatDirectory([]), '')

  const host = createHost(reg, { maxOpened: 4 })
  const turn = host.start(baseEvent, { turnId: 'tok-1', scene: 'watch', authorize: ctx => ctx.def.effect === 'read' })

  // Before opening any tool: only whale_open is exposed, massive token savings vs all 12 tools & vs 5 scene tools.
  const m0 = turn.metrics()
  assert.equal(m0.registeredCount, 12)
  assert.equal(m0.scenePermittedCount, 5)
  assert.equal(m0.openedCount, 0)
  assert.ok(m0.vsAll.reductionRatio > 0.8, `expected >80% reduction vs all tools, got ${m0.vsAll.reductionRatio}`)
  assert.ok(m0.vsScene.reductionRatio > 0.5, `expected >50% reduction vs scene tools, got ${m0.vsScene.reductionRatio}`)

  // KV-cache stability: opening 1 tool keeps whale_open description byte-identical!
  const s0 = turn.toolSchemas()
  assert.equal(s0.metaTools.length, 1)
  assert.equal(s0.activeTools.length, 0)

  turn.whale_open(['bili.browse_inspect'])
  const s1 = turn.toolSchemas()
  assert.equal(s1.metaTools.length, 1)
  assert.equal(s1.metaTools[0].description, s0.metaTools[0].description)
  assert.equal(s1.activeTools.length, 1)
  assert.equal(s1.activeTools[0].name, 'bili.browse_inspect')

  // Switching to an empty scene with 0 permitted tools exposes 0 meta-tools and 0 bytes!
  turn.switchScene('social')
  const sEmpty = turn.toolSchemas()
  assert.equal(sEmpty.directory.length, 1) // social_notify is read

  // Policy denying everything -> 0 meta-tools, 0 bytes exposed!
  const zeroTurn = host.start(baseEvent, { turnId: 'tok-zero', scene: 'social', authorize: () => false })
  const zSchemas = zeroTurn.toolSchemas()
  assert.deepEqual(zSchemas.metaTools, [])
  assert.deepEqual(zSchemas.activeTools, [])
  assert.equal(zeroTurn.metrics().vsAll.exposedBytes, 0)
  assert.equal(zeroTurn.metrics().vsAll.reductionRatio, 1)

  const direct = estimateSchemaMetrics(catalog, [])
  assert.equal(direct.exposedBytes, 0)
  assert.equal(direct.savedBytes, direct.fullBytes)
  host.dispose()
})

test('independent host adapter mounts/unmounts tools dynamically on duck-typed toolSink without DSH', async () => {
  const reg = createRegistry()
  for (const spec of makeBiliCatalog()) {
    reg.register(spec, ctx => ({ tool: spec.name, video: ctx.refs?.video?.id ?? null, args: ctx.request.args }))
  }

  let allowSocialRead = true
  const adapter = createHostAdapter(reg, { maxOpened: 2, allowCloseTool: true, idleTtlSteps: 2 })
  const sink = createMockToolSink()

  // Invalid toolSink cleans up started turn so turnId is not leaked.
  assert.throws(() => adapter.attach(baseEvent, { turnId: 'leak-check', scene: 'watch', authorize: () => true }, {}), { code: 'invalid_tool_sink' })
  assert.deepEqual(adapter.host.activeTurns(), [])

  const binding = adapter.attach(
    baseEvent,
    { turnId: 'host-1', scene: 'watch', authorize: ctx => ctx.def.effect === 'read' && (ctx.scene !== 'social' || allowSocialRead) },
    sink
  )

  // Only whale_open is mounted initially (no business tool schemas, no whale_close yet).
  assert.deepEqual([...sink.registered.keys()], ['whale_open'])
  assert.equal(binding.hasMetaTool('whale_open'), true)
  assert.equal(binding.hasMetaTool('whale_close'), false)

  // Model calls whale_open via sink to load 2 tools.
  const openRes = await sink.registered.get('whale_open').execute({ names: ['bili.browse_inspect', 'bili.browse_danmaku'] })
  assert.equal(openRes.ok, true)
  assert.deepEqual(openRes.opened, ['bili.browse_inspect', 'bili.browse_danmaku'])
  assert.deepEqual(binding.mountedNames(), ['bili.browse_inspect', 'bili.browse_danmaku'])
  assert.equal(sink.registered.has('whale_close'), true)

  // Execute mounted business tool via sink.
  const execRes = await sink.registered.get('bili.browse_inspect').execute({ video: 'bv-1' }, { callId: 'call-1' })
  assert.deepEqual(execRes, { tool: 'bili.browse_inspect', video: 'bv-1', args: { video: 'bv-1' } })

  // Duplicate callId is rejected.
  await assert.rejects(
    sink.registered.get('bili.browse_inspect').execute({ video: 'bv-1' }, { callId: 'call-1' }),
    { code: 'duplicate_action' }
  )

  // Opening a 3rd tool triggers LRU eviction of bili.browse_danmaku (since inspect was just executed) AND unmounts it from sink!
  const openRes2 = await sink.registered.get('whale_open').execute({ names: ['bili.browse_comments'] })
  assert.equal(openRes2.ok, true)
  assert.deepEqual(openRes2.evicted, ['bili.browse_danmaku'])
  assert.equal(sink.registered.has('bili.browse_danmaku'), false)
  assert.deepEqual(binding.mountedNames(), ['bili.browse_inspect', 'bili.browse_comments'])

  // Unauthorized tool open returns structured error without throwing or mutating sink.
  const badOpen = await sink.registered.get('whale_open').execute({ names: ['bili.browse_favorite'] })
  assert.deepEqual(badOpen, { ok: false, error: 'forbidden' })

  // whale_close meta-tool reclaims requested tool and unmounts it from sink.
  const closeRes = await sink.registered.get('whale_close').execute({ names: ['bili.browse_comments'] })
  assert.equal(closeRes.ok, true)
  assert.deepEqual(closeRes.reclaimed, ['bili.browse_comments'])
  assert.equal(sink.registered.has('bili.browse_comments'), false)

  // Switch scene to social -> unmounts all watch tools and refreshes whale_open for social!
  binding.switchScene('social')
  assert.deepEqual(binding.mountedNames(), [])
  assert.equal(sink.registered.has('bili.browse_inspect'), false)
  assert.equal(sink.registered.has('whale_close'), false)
  assert.ok(sink.registered.get('whale_open').description.includes('bili.social_notify'))

  // Open the ONLY permitted tool in social -> whale_open automatically unmounts since 0 unopened remain!
  const openSocial = await sink.registered.get('whale_open').execute({ names: ['bili.social_notify'] })
  assert.equal(openSocial.ok, true)
  assert.equal(sink.registered.has('whale_open'), false)
  assert.equal(sink.registered.has('bili.social_notify'), true)

  // Policy revokes social read -> sync() unmounts bili.social_notify and leaves sink completely empty!
  allowSocialRead = false
  binding.sync()
  assert.deepEqual([...sink.registered.keys()], [])

  // Dispose cleans everything idempotently.
  adapter.dispose()
  assert.deepEqual(adapter.host.activeTurns(), [])
  assert.equal(binding.turn.isClosed(), true)
})

test('works with frozen createBiliAdapter across browse, dm, and social plugins', async () => {
  const plugins = {
    browse: ({ register, service }) => {
      register(makeBiliCatalog()[0], ctx => service.search(ctx.request.args.query))
      register(makeBiliCatalog()[2], ctx => service.inspect(ctx.refs.video))
    },
    dm: ({ register, service }) => {
      register(makeBiliCatalog()[7], () => service.inbox())
    },
    social: ({ register, service }) => {
      register(makeBiliCatalog()[9], () => service.notify())
      register(makeBiliCatalog()[10], () => service.reply())
    }
  }
  const services = {
    browse: { search: q => `found:${q}`, inspect: v => `meta:${v.id}` },
    dm: { inbox: () => ['m1'] },
    social: { notify: () => ['n1'], reply: () => 'sent' }
  }

  const bili = createBiliAdapter({ plugins, services, policy: () => true })
  const sink = createMockToolSink()
  const turn = bili.start(baseEvent, { turnId: 'bili-e2e', scene: 'watch' })
  const mounted = mountTurn(turn, sink)

  assert.deepEqual(turn.snapshot().directory, ['bili.browse_inspect', 'bili.browse_search'])
  assert.deepEqual([...sink.registered.keys()], ['whale_open'])

  const opened = await sink.registered.get('whale_open').execute({ names: ['bili.browse_inspect'] })
  assert.equal(opened.ok, true)
  assert.equal(await sink.registered.get('bili.browse_inspect').execute({ video: 'bv-1' }), 'meta:bv-1')

  // Switch scene from watch -> social via mounted host adapter: only read-only social_notify is exposed.
  mounted.switchScene('social')
  assert.deepEqual(turn.snapshot().directory, ['bili.social_notify'])
  assert.equal(sink.registered.has('bili.browse_inspect'), false)
  assert.deepEqual(await sink.registered.get('whale_open').execute({ names: ['bili.social_reply'] }), { ok: false, error: 'forbidden' })

  mounted.unmount()
  assert.deepEqual([...sink.registered.keys()], [])
  bili.dispose()
})

test('reclaimAfterExecute, step TTL via mountTurn, safeToolErrors, turnId reuse, and fault-tolerant cleanup', async () => {
  const reg = createRegistry({
    onEvent() { throw new Error('observer_boom') }
  })
  reg.register(makeBiliCatalog()[2], ctx => `ok:${ctx.refs.video.id}`)
  reg.register(makeBiliCatalog()[5], ctx => `dm:${ctx.refs.video.id}`)

  // Explicit maxOpenBatch > maxOpened must reject cleanly.
  assert.throws(() => createRegistry({ maxOpenBatch: 4, maxOpened: 2 }), { code: 'invalid_option' })

  // 1. reclaimAfterExecute automatically unmounts tool after a single execution.
  const adapter1 = createHostAdapter(reg, { reclaimAfterExecute: true })
  const sink1 = createMockToolSink()
  const b1 = adapter1.attach(baseEvent, { turnId: 'one-shot', scene: 'watch', authorize: () => true }, sink1)
  await sink1.registered.get('whale_open').execute({ names: ['bili.browse_inspect'] })
  assert.equal(sink1.registered.has('bili.browse_inspect'), true)
  assert.equal(await sink1.registered.get('bili.browse_inspect').execute({ video: 'bv-1' }), 'ok:bv-1')
  assert.equal(sink1.registered.has('bili.browse_inspect'), false)
  assert.deepEqual(b1.mountedNames(), [])
  b1.unmount()

  // TurnId can be reused after close; host.get reflects active state accurately.
  assert.equal(adapter1.host.get('one-shot'), undefined)
  const reused = adapter1.host.start(baseEvent, { turnId: 'one-shot', scene: 'watch', authorize: () => true })
  assert.equal(adapter1.host.get('one-shot'), reused)
  reused.close()
  assert.equal(adapter1.host.get('one-shot'), undefined)
  adapter1.dispose()

  // 2. step() idle TTL eviction + safeToolErrors + throwing unregister during cleanup.
  let allowExecute = true
  const adapter2 = createHostAdapter(reg, { idleTtlSteps: 1 })
  let throwOnUnreg = false
  const faultySink = {
    registered: new Map(),
    register(toolDef) {
      faultySink.registered.set(toolDef.name, toolDef)
      return () => {
        faultySink.registered.delete(toolDef.name)
        if (throwOnUnreg) throw new Error('sink_unreg_boom')
      }
    }
  }
  const b2 = adapter2.attach(
    baseEvent,
    {
      turnId: 'ttl-safe',
      scene: 'watch',
      authorize: ctx => ctx.phase !== 'execute' || allowExecute
    },
    faultySink,
    { safeToolErrors: true, onSync() { throw new Error('sync_observer_boom') } }
  )

  await faultySink.registered.get('whale_open').execute({ names: ['bili.browse_inspect', 'bili.browse_danmaku'] })
  assert.equal(faultySink.registered.has('bili.browse_inspect'), true)
  assert.equal(faultySink.registered.has('bili.browse_danmaku'), true)

  // Execution denied under safeToolErrors returns structured error and unmounts revoked tool.
  allowExecute = false
  const denied = await faultySink.registered.get('bili.browse_inspect').execute({ video: 'bv-1' })
  assert.deepEqual(denied, { ok: false, error: 'forbidden' })
  assert.equal(faultySink.registered.has('bili.browse_inspect'), false)

  // Advancing 1 step evicts idle bili.browse_danmaku from sink.
  const evicted = b2.step()
  assert.deepEqual(evicted, ['bili.browse_danmaku'])
  assert.equal(faultySink.registered.has('bili.browse_danmaku'), false)

  // Even if sink unregister throws, unmount completes without throwing and closes the turn.
  throwOnUnreg = true
  assert.doesNotThrow(() => b2.unmount())
  assert.equal(b2.turn.isClosed(), true)
  assert.equal(faultySink.registered.size, 0)
  adapter2.dispose()
})

test('failed first begin() does not seal registry before resource validation succeeds (#121)', () => {
  const reg = createRegistry()
  reg.register(makeBiliCatalog()[2], ctx => ctx.refs.video.id)

  // Conflicting resources in initial event must fail begin() without sealing the registry.
  const conflictingEvent = {
    ...baseEvent,
    content: [
      { type: 'resource', resource: video1 },
      { type: 'resource', resource: { ...video1, label: 'Conflicting Label' } }
    ]
  }
  assert.throws(
    () => reg.begin(conflictingEvent, { turnId: 'fail-conflict', scene: 'watch', authorize: () => true }),
    { code: 'resource_conflict' }
  )
  assert.equal(reg.sealed, false)

  // Exceeding maxResources during initial seeding must also leave registry unsealed.
  const twoResEvent = {
    ...baseEvent,
    content: [
      { type: 'resource', resource: video1 },
      { type: 'resource', resource: video2 }
    ]
  }
  assert.throws(
    () => reg.begin(twoResEvent, { turnId: 'fail-limit', scene: 'watch', maxResources: 1, authorize: () => true }),
    { code: 'resource_limit' }
  )
  assert.equal(reg.sealed, false)

  // Can still register additional tools after failed begin() attempts.
  reg.register(makeBiliCatalog()[5], ctx => `dm:${ctx.refs.video.id}`)
  assert.equal(reg.has('bili.browse_danmaku'), true)

  // Only a successful begin() seals the default registry.
  const okTurn = reg.begin(baseEvent, { turnId: 'ok-1', scene: 'watch', authorize: () => true })
  assert.equal(reg.sealed, true)
  assert.throws(() => reg.register(makeBiliCatalog()[0], () => null), { code: 'sealed' })
  okTurn.close()
})

test('reclaim-on-deny and explicit reopen semantics across param denial, execute revoke, and list revoke (#100)', async () => {
  const reg = createRegistry()
  let calls = 0
  reg.register(makeBiliCatalog()[0], ctx => {
    calls += 1
    return `q:${ctx.request.args.query}`
  })

  let allowList = true
  let allowExecute = true
  const turn = reg.begin(baseEvent, {
    turnId: 'reopen-1',
    scene: 'watch',
    authorize(ctx) {
      if (ctx.phase === 'list') return allowList
      if (ctx.phase === 'execute') {
        if (!allowExecute) return false
        return ctx.request.args.query !== 'blocked'
      }
      return allowList
    }
  })

  // 1. Format/schema validation error happens before policy -> tool remains open.
  turn.open(['bili.browse_search'])
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-bad-fmt', name: 'bili.browse_search', args: { query: '   ', page: 1 } }),
    { code: 'invalid_text' }
  )
  assert.deepEqual(turn.opened().map(d => d.name), ['bili.browse_search'])

  // 2. Parameter-level policy denial -> forbidden + tool reclaimed -> next call gets not_open -> explicit reopen succeeds.
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-param-deny', name: 'bili.browse_search', args: { query: 'blocked', page: 1 } }),
    { code: 'forbidden' }
  )
  assert.deepEqual(turn.opened(), [])
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-retry-closed', name: 'bili.browse_search', args: { query: 'safe', page: 1 } }),
    { code: 'not_open' }
  )
  turn.open(['bili.browse_search'])
  assert.equal(
    await turn.execute({ version: 1, id: 'a-after-reopen', name: 'bili.browse_search', args: { query: 'safe', page: 1 } }),
    'q:safe'
  )

  // 3. Execution-phase revocation -> forbidden + reclaimed -> stays closed after recovery until explicitly reopened.
  allowExecute = false
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-exec-revoke', name: 'bili.browse_search', args: { query: 'safe', page: 1 } }),
    { code: 'forbidden' }
  )
  allowExecute = true
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-exec-no-reopen', name: 'bili.browse_search', args: { query: 'safe', page: 1 } }),
    { code: 'not_open' }
  )
  turn.open(['bili.browse_search'])
  assert.equal(
    await turn.execute({ version: 1, id: 'a-exec-reopen', name: 'bili.browse_search', args: { query: 'ok2', page: 1 } }),
    'q:ok2'
  )

  // 4. List-phase revocation -> pruned on list() -> stays closed after recovery until explicitly reopened.
  allowList = false
  assert.deepEqual(turn.list(), [])
  assert.deepEqual(turn.opened(), [])
  allowList = true
  await assert.rejects(
    turn.execute({ version: 1, id: 'a-list-no-reopen', name: 'bili.browse_search', args: { query: 'ok3', page: 1 } }),
    { code: 'not_open' }
  )
  turn.open(['bili.browse_search'])
  assert.equal(
    await turn.execute({ version: 1, id: 'a-list-reopen', name: 'bili.browse_search', args: { query: 'ok3', page: 1 } }),
    'q:ok3'
  )

  assert.equal(calls, 3)
  turn.close()
})

test('bili-adapter handles async policy rejections without unhandledRejection (#119) and rejects malformed inputs with coded errors (#123)', async () => {
  const unhandled = []
  const onUnhandled = err => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)

  try {
    let executed = false
    const browsePlugin = ({ register }) => {
      register(makeBiliCatalog()[2], () => {
        executed = true
        return 'should-not-run'
      })
    }

    const hostilePolicies = [
      async () => { throw new Error('async_policy_boom') },
      () => Promise.reject(new Error('rejected_promise_policy')),
      () => ({ then(_, reject) { reject(new Error('thenable_reject')) } }),
      async () => true,
      () => { throw new Error('sync_policy_boom') },
      () => 1
    ]

    for (let i = 0; i < hostilePolicies.length; i += 1) {
      const adapter = createBiliAdapter({
        plugins: { browse: browsePlugin },
        services: {},
        policy: hostilePolicies[i]
      })
      const t = adapter.start(baseEvent, { turnId: `async-pol-${i}`, scene: 'watch' })
      assert.deepEqual(t.snapshot().directory, [])
      assert.throws(() => t.whale_open(['bili.browse_inspect']), { code: 'forbidden' })
      adapter.dispose()
    }

    // Wait a macrotask turn to ensure no unhandledRejection fires asynchronously.
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled[0]}`)
    assert.equal(executed, false)

    // #123: malformed plugin descriptors & missing/invalid adapter/start options yield stable coded errors, never bare TypeError.
    const assertCodedNotTypeError = (fn, expectedCode) => {
      assert.throws(fn, err => {
        assert.ok(!(err instanceof TypeError), `expected coded Error, got TypeError: ${err.message}`)
        assert.equal(typeof err.code, 'string')
        if (expectedCode) assert.equal(err.code, expectedCode)
        return true
      })
    }

    assertCodedNotTypeError(() => createBiliAdapter(null), 'invalid_options')
    assertCodedNotTypeError(() => createBiliAdapter([]), 'invalid_options')
    assertCodedNotTypeError(() => createBiliAdapter({ plugins: null, policy: () => true }), 'bad_plugin')
    assertCodedNotTypeError(() => createBiliAdapter({ services: null, policy: () => true }), 'invalid_options')

    const badDefs = [
      null,
      undefined,
      {},
      { name: 123, description: 'x', effect: 'read', scenes: ['dm'], params: {} },
      { name: 'bili.dm_x', description: 'x', effect: 'read', scenes: 'dm', params: {} },
      { name: 'bili.dm_x', description: 'x', effect: 'read', scenes: [123], params: {} }
    ]
    for (const badDef of badDefs) {
      assertCodedNotTypeError(() => createBiliAdapter({
        plugins: { dm: ({ register }) => register(badDef, () => null) },
        policy: () => true
      }))
    }

    const validAdapter = createBiliAdapter({ plugins: { browse: browsePlugin }, policy: () => true })
    assertCodedNotTypeError(() => validAdapter.start(baseEvent), 'invalid_options')
    assertCodedNotTypeError(() => validAdapter.start(baseEvent, null), 'invalid_options')
    assertCodedNotTypeError(() => validAdapter.start(baseEvent, []), 'invalid_options')
    assertCodedNotTypeError(() => validAdapter.start(baseEvent, {}), 'wrong_platform_or_scene')
    assertCodedNotTypeError(() => validAdapter.start(baseEvent, { scene: 'watch' }), 'invalid_id')
    assertCodedNotTypeError(() => validAdapter.start(null, { turnId: 't1', scene: 'watch' }), 'invalid_fields')
    validAdapter.dispose()
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
