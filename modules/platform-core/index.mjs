import { Buffer } from 'node:buffer'
import { event, resource, capability, action, check, token } from './protocol.mjs'
export { event, resource, capability, action } from './protocol.mjs'

const SCENE_RE = /^[a-z][a-z0-9_-]{0,31}$/
const DEFAULT_MAX_RESOURCES = 256
const DEFAULT_MAX_ACTIONS = 128
const DEFAULT_MAX_OPEN_BATCH = 3
const DEFAULT_MAX_OPENED = 6

function validScene(value) {
  check(typeof value === 'string' && SCENE_RE.test(value), 'invalid_scene')
  return value
}

function positiveInt(value, fallback, code = 'invalid_option') {
  if (value === undefined) return fallback
  check(Number.isSafeInteger(value) && value > 0, code)
  return value
}

function nonNegativeInt(value, fallback, code = 'invalid_option') {
  if (value === undefined) return fallback
  check(Number.isSafeInteger(value) && value >= 0, code)
  return value
}

function safeEmit(onEvent, entry) {
  if (typeof onEvent !== 'function') return
  try {
    onEvent(Object.freeze(entry))
  } catch {
    /* Observer errors never disrupt registry execution. */
  }
}

function callPolicy(fn, ctx, aborted) {
  if (aborted() || typeof fn !== 'function') return false
  try {
    const granted = fn(ctx)
    if (granted && typeof granted.then === 'function') {
      Promise.resolve(granted).catch(() => {})
      return false
    }
    return granted === true && !aborted()
  } catch {
    return false
  }
}

// Deterministic, minimal JSON Schema projection for LLM tool calling.
export function toJsonSchema(def) {
  check(def && typeof def === 'object' && def.params && typeof def.params === 'object', 'invalid_tool')
  const properties = {}
  const keys = Object.keys(def.params).sort()
  for (const key of keys) {
    const type = def.params[key]
    if (type === 'text' || type === 'ref') properties[key] = Object.freeze({ type: 'string' })
    else if (type === 'int') properties[key] = Object.freeze({ type: 'integer', minimum: 0 })
    else if (type === 'bool') properties[key] = Object.freeze({ type: 'boolean' })
    else if (type === 'number' || type === 'float') properties[key] = Object.freeze({ type: 'number' })
    else properties[key] = Object.freeze({ type: 'string' })
  }
  const schema = {
    type: 'object',
    properties: Object.freeze(properties),
    additionalProperties: false
  }
  if (keys.length > 0) schema.required = Object.freeze(keys)
  return Object.freeze(schema)
}

// Compact tool directory formatter to minimize prompt token footprint.
export function formatDirectory(names, { grouped = true } = {}) {
  const unique = [...new Set(names)].sort()
  if (!unique.length) return ''
  if (!grouped || unique.length === 1) return unique.join(' ')
  const buckets = new Map()
  const plain = []
  for (const full of unique) {
    const dot = full.indexOf('.')
    if (dot > 0) {
      const ns = full.slice(0, dot)
      const short = full.slice(dot + 1)
      let list = buckets.get(ns)
      if (!list) {
        list = []
        buckets.set(ns, list)
      }
      list.push(short)
    } else {
      plain.push(full)
    }
  }
  const parts = []
  for (const [ns, list] of buckets.entries()) {
    if (list.length === 1) parts.push(`${ns}.${list[0]}`)
    else parts.push(`${ns}.{${list.join(',')}}`)
  }
  for (const p of plain) parts.push(p)
  return parts.join(' ')
}

function serializeToolForMeter(def) {
  return JSON.stringify({
    name: def.name,
    description: def.description,
    parameters: toJsonSchema(def)
  })
}

export function estimateTokens(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0
  return Math.ceil(bytes / 4)
}

// Computes deterministic byte and token savings between full eager schemas and lazy exposed schemas.
export function estimateSchemaMetrics(allDefs, exposedDefs, metaBytes = 0) {
  let fullBytes = 0
  for (const def of allDefs) fullBytes += Buffer.byteLength(serializeToolForMeter(def))
  let activeBytes = 0
  for (const def of exposedDefs) activeBytes += Buffer.byteLength(serializeToolForMeter(def))
  const exposedBytes = activeBytes + Math.max(0, metaBytes)
  const savedBytes = Math.max(0, fullBytes - exposedBytes)
  const reductionRatio = fullBytes > 0 ? Number((savedBytes / fullBytes).toFixed(4)) : 0
  return Object.freeze({
    fullBytes,
    activeBytes,
    metaBytes: Math.max(0, metaBytes),
    exposedBytes,
    savedBytes,
    reductionRatio,
    estimatedFullTokens: estimateTokens(fullBytes),
    estimatedExposedTokens: estimateTokens(exposedBytes),
    estimatedSavedTokens: estimateTokens(savedBytes)
  })
}

// Registry supporting sealed-on-use (default) or dynamic registration, per-scene discovery,
// bounded on-demand loading, policy re-verification, and turn/scene-scoped reclamation.
export function createRegistry(options = {}) {
  check(options && typeof options === 'object' && !Array.isArray(options), 'invalid_options')
  const sealOnUse = options.dynamic === true ? false : (options.sealOnUse ?? true)
  const globalPolicy = options.policy
  const onEvent = options.onEvent
  const defaultMaxOpened = positiveInt(options.maxOpened, DEFAULT_MAX_OPENED)
  const defaultMaxOpenBatch = positiveInt(
    options.maxOpenBatch,
    Math.min(DEFAULT_MAX_OPEN_BATCH, defaultMaxOpened)
  )
  check(defaultMaxOpened >= defaultMaxOpenBatch, 'invalid_option')
  const defaultMaxResources = positiveInt(options.maxResources, DEFAULT_MAX_RESOURCES)
  const defaultMaxActions = positiveInt(options.maxActions, DEFAULT_MAX_ACTIONS)
  const defaultIdleTtlSteps = nonNegativeInt(options.idleTtlSteps, 0)
  if (globalPolicy !== undefined) check(typeof globalPolicy === 'function', 'invalid_policy')

  const tools = new Map()
  let sealed = false
  let version = 0

  function register(spec, handler) {
    check(!sealed, 'sealed')
    const def = capability(spec)
    check(typeof handler === 'function' && !tools.has(def.name), 'duplicate_or_invalid')
    tools.set(def.name, { def, handler })
    version += 1
    safeEmit(onEvent, { type: 'tool.register', tool: def.name, effect: def.effect, scenes: def.scenes.length })
    return def
  }

  function unregister(name) {
    check(!sealed, 'sealed')
    check(typeof name === 'string', 'invalid_tool')
    const existed = tools.delete(name)
    if (existed) {
      version += 1
      safeEmit(onEvent, { type: 'tool.unregister', tool: name })
    }
    return existed
  }

  // Atomically installs a plugin ({ register, service }) with optional prefix, scene, and effect boundaries.
  function mount(install, mountOptions = {}) {
    check(!sealed, 'sealed')
    check(typeof install === 'function', 'bad_plugin')
    check(mountOptions && typeof mountOptions === 'object' && !Array.isArray(mountOptions), 'invalid_options')
    const { prefix, scenes, effects, service } = mountOptions
    if (prefix !== undefined) check(typeof prefix === 'string' && prefix.length > 0, 'invalid_prefix')
    if (scenes !== undefined) {
      check(Array.isArray(scenes) && scenes.length > 0, 'invalid_scene')
      for (const s of scenes) validScene(s)
    }
    if (effects !== undefined) {
      check(Array.isArray(effects) && effects.length > 0, 'invalid_effect')
    }
    const staged = new Map()
    install({
      register(spec, handler) {
        const def = capability(spec)
        check(typeof handler === 'function' && !tools.has(def.name) && !staged.has(def.name), 'duplicate_or_invalid')
        if (prefix !== undefined) check(def.name.startsWith(prefix), 'plugin_boundary')
        if (effects !== undefined) check(effects.includes(def.effect), 'plugin_boundary')
        if (scenes !== undefined) check(def.scenes.every(s => scenes.includes(s)), 'plugin_boundary')
        staged.set(def.name, { def, handler })
      },
      service
    })
    const added = []
    for (const [name, entry] of staged.entries()) {
      tools.set(name, entry)
      added.push(name)
      version += 1
      safeEmit(onEvent, { type: 'tool.register', tool: entry.def.name, effect: entry.def.effect, scenes: entry.def.scenes.length })
    }
    return Object.freeze(added)
  }

  function seal() {
    sealed = true
  }

  function has(name) {
    return tools.has(name)
  }

  function get(name) {
    return tools.get(name)?.def
  }

  function specs(sceneFilter) {
    if (sceneFilter !== undefined) validScene(sceneFilter)
    const list = []
    for (const { def } of tools.values()) {
      if (sceneFilter === undefined || def.scenes.includes(sceneFilter)) list.push(def)
    }
    list.sort((a, b) => a.name.localeCompare(b.name))
    return Object.freeze(list)
  }

  function scenes() {
    const set = new Set()
    for (const { def } of tools.values()) {
      for (const s of def.scenes) set.add(s)
    }
    return Object.freeze([...set].sort())
  }

  function begin(input, turnOptions = {}) {
    check(turnOptions && typeof turnOptions === 'object' && !Array.isArray(turnOptions), 'invalid_options')
    const {
      turnId,
      scene: initialScene,
      authorize,
      allowedEffects,
      maxOpenBatch = defaultMaxOpenBatch,
      maxOpened = defaultMaxOpened,
      maxResources = defaultMaxResources,
      maxActions = defaultMaxActions,
      idleTtlSteps = defaultIdleTtlSteps,
      reclaimAfterExecute = false
    } = turnOptions

    const source = event(input)
    token(turnId)
    let currentScene = validScene(initialScene)
    check(typeof authorize === 'function', 'missing_policy')
    const openLimit = positiveInt(maxOpened, defaultMaxOpened)
    const batchLimit = turnOptions.maxOpenBatch !== undefined
      ? positiveInt(turnOptions.maxOpenBatch, defaultMaxOpenBatch)
      : Math.min(defaultMaxOpenBatch, openLimit)
    check(openLimit >= batchLimit, 'invalid_option')
    const resLimit = positiveInt(maxResources, DEFAULT_MAX_RESOURCES)
    const actLimit = positiveInt(maxActions, DEFAULT_MAX_ACTIONS)
    const ttlSteps = nonNegativeInt(idleTtlSteps, 0)
    const effectSet = allowedEffects !== undefined
      ? (check(Array.isArray(allowedEffects), 'invalid_effect'), new Set(allowedEffects))
      : null

    const turnController = new AbortController()
    const turnSignal = turnController.signal
    let sceneController = new AbortController()
    let refs = new Map()
    const opened = new Map() // Map<name, { def, openedStep, lastUsedStep, lastUsedSeq, uses }>
    const executed = new Set()
    let step = 0
    let revision = 0
    let usageSeq = 0
    let reclaimedCount = 0

    function isClosed() {
      return turnSignal.aborted
    }

    function alive() {
      check(!turnSignal.aborted, 'closed')
    }

    function makeRemember(epochSignal, epochRefs) {
      return function remember(value) {
        alive()
        check(!epochSignal.aborted, 'scene_changed')
        const r = resource(value)
        const old = epochRefs.get(r.id)
        check(!old || JSON.stringify(old) === JSON.stringify(r), 'resource_conflict')
        check(old || epochRefs.size < resLimit, 'resource_limit')
        epochRefs.set(r.id, r)
        return r
      }
    }

    function seedSourceResources() {
      const rem = makeRemember(sceneController.signal, refs)
      for (const seg of source.content) {
        if (seg.type === 'resource') rem(seg.resource)
      }
    }

    seedSourceResources()

    // Seal only after all turn validation and initial resource seeding succeed.
    if (sealOnUse) sealed = true

    function buildContext(epochSignal) {
      return Object.freeze({ source, turnId, scene: currentScene, signal: epochSignal })
    }

    function permitted(def, phase, request, boundRefs) {
      const epochSignal = sceneController.signal
      const aborted = () => turnSignal.aborted || epochSignal.aborted
      if (aborted() || !def || !tools.has(def.name) || !def.scenes.includes(currentScene)) return false
      if (effectSet && !effectSet.has(def.effect)) return false
      const baseCtx = {
        source,
        turnId,
        scene: currentScene,
        signal: epochSignal,
        def,
        phase,
        request
      }
      if (boundRefs !== undefined) baseCtx.refs = boundRefs
      const frozenCtx = Object.freeze(baseCtx)
      if (globalPolicy && !callPolicy(globalPolicy, frozenCtx, aborted)) return false
      return callPolicy(authorize, frozenCtx, aborted)
    }

    function pruneRevoked(allowedNames) {
      const removed = []
      for (const name of [...opened.keys()]) {
        const stillExists = tools.has(name)
        const ok = stillExists && (allowedNames ? allowedNames.has(name) : permitted(tools.get(name).def, 'list'))
        if (!ok) {
          opened.delete(name)
          removed.push(name)
          reclaimedCount += 1
          safeEmit(onEvent, { type: 'tool.reclaim', turnId, scene: currentScene, tool: name, reason: stillExists ? 'revoked' : 'unregistered' })
        }
      }
      return removed
    }

    function list() {
      alive()
      const defs = []
      const allowedNames = new Set()
      for (const { def } of tools.values()) {
        if (permitted(def, 'list')) {
          defs.push(def)
          allowedNames.add(def.name)
        }
      }
      pruneRevoked(allowedNames)
      defs.sort((a, b) => a.name.localeCompare(b.name))
      return defs
    }

    function directory() {
      return list().map(d => d.name)
    }

    function openedDefs() {
      alive()
      pruneRevoked()
      return [...opened.values()].map(entry => entry.def)
    }

    function evictToFit(neededNew, protectedNames) {
      const evicted = []
      while (opened.size + neededNew > openLimit) {
        let victim = null
        for (const [name, meta] of opened.entries()) {
          if (protectedNames.has(name)) continue
          if (!victim || meta.lastUsedSeq < victim.lastUsedSeq) {
            victim = { name, lastUsedSeq: meta.lastUsedSeq }
          }
        }
        if (!victim) break
        opened.delete(victim.name)
        evicted.push(victim.name)
        reclaimedCount += 1
        safeEmit(onEvent, { type: 'tool.reclaim', turnId, scene: currentScene, tool: victim.name, reason: 'lru_capacity' })
      }
      return evicted
    }

    function open(names) {
      alive()
      check(Array.isArray(names) && names.length > 0 && names.length <= batchLimit, 'invalid_batch')
      const uniqueNames = []
      const seen = new Set()
      for (const n of names) {
        check(typeof n === 'string', 'forbidden')
        if (!seen.has(n)) {
          seen.add(n)
          uniqueNames.push(n)
        }
      }
      // Atomic validation before mutating opened set or evicting any tool.
      const defs = uniqueNames.map(n => {
        const def = tools.get(n)?.def
        if (!permitted(def, 'open')) {
          safeEmit(onEvent, { type: 'tool.denied', turnId, scene: currentScene, tool: n, phase: 'open' })
          check(false, 'forbidden')
        }
        return def
      })
      const newCount = defs.filter(d => !opened.has(d.name)).length
      if (newCount > 0) evictToFit(newCount, seen)
      for (const def of defs) {
        usageSeq += 1
        const existing = opened.get(def.name)
        if (existing) {
          existing.def = def
          existing.lastUsedStep = step
          existing.lastUsedSeq = usageSeq
        } else {
          opened.set(def.name, {
            def,
            openedStep: step,
            lastUsedStep: step,
            lastUsedSeq: usageSeq,
            uses: 0
          })
          safeEmit(onEvent, { type: 'tool.open', turnId, scene: currentScene, tool: def.name, effect: def.effect })
        }
      }
      return defs
    }

    function reclaim(names) {
      alive()
      const removed = []
      if (names === undefined) {
        for (const name of [...opened.keys()]) {
          opened.delete(name)
          removed.push(name)
          reclaimedCount += 1
          safeEmit(onEvent, { type: 'tool.reclaim', turnId, scene: currentScene, tool: name, reason: 'manual' })
        }
        return removed
      }
      check(Array.isArray(names), 'invalid_batch')
      for (const name of names) {
        if (typeof name === 'string' && opened.delete(name)) {
          removed.push(name)
          reclaimedCount += 1
          safeEmit(onEvent, { type: 'tool.reclaim', turnId, scene: currentScene, tool: name, reason: 'manual' })
        }
      }
      return removed
    }

    function advanceStep() {
      alive()
      step += 1
      const removed = []
      if (ttlSteps > 0) {
        for (const [name, meta] of [...opened.entries()]) {
          if (step - meta.lastUsedStep >= ttlSteps) {
            opened.delete(name)
            removed.push(name)
            reclaimedCount += 1
            safeEmit(onEvent, { type: 'tool.reclaim', turnId, scene: currentScene, tool: name, reason: 'idle_ttl' })
          }
        }
      }
      return removed
    }

    function switchScene(nextScene, switchOptions = {}) {
      alive()
      check(switchOptions && typeof switchOptions === 'object' && !Array.isArray(switchOptions), 'invalid_options')
      const { keepSourceResources = false } = switchOptions
      const target = validScene(nextScene)
      const from = currentScene
      const reclaimedTools = [...opened.keys()]
      const expiredResources = refs.size

      // Abort previous scene epoch so in-flight handlers cannot complete or pollute new scene.
      sceneController.abort()
      opened.clear()
      reclaimedCount += reclaimedTools.length
      refs = new Map()
      currentScene = target
      revision += 1
      sceneController = new AbortController()
      if (keepSourceResources) seedSourceResources()

      safeEmit(onEvent, {
        type: 'scene.switch',
        turnId,
        from,
        to: target,
        reclaimedCount: reclaimedTools.length,
        expiredResources,
        revision
      })

      return Object.freeze({
        from,
        to: target,
        reclaimedTools: Object.freeze(reclaimedTools),
        expiredResources,
        revision
      })
    }

    async function execute(input) {
      alive()
      const epochSignal = sceneController.signal
      const epochRefs = refs
      const tool = tools.get(input?.name)
      if (!tool) {
        if (typeof input?.name === 'string' && opened.delete(input.name)) reclaimedCount += 1
        check(false, 'not_open')
      }
      check(opened.has(input.name), 'not_open')
      const { def, handler } = tool
      const request = action(input, def)
      check(!executed.has(request.id), 'duplicate_action')
      check(executed.size < actLimit, 'action_limit')
      const bound = {}
      for (const [k, type] of Object.entries(def.params)) {
        if (type === 'ref') {
          const r = epochRefs.get(request.args[k])
          check(r, 'unknown_resource')
          bound[k] = r
        }
      }
      const frozenRefs = Object.freeze(bound)
      if (!permitted(def, 'execute', request, frozenRefs)) {
        if (opened.delete(def.name)) {
          reclaimedCount += 1
          safeEmit(onEvent, { type: 'tool.reclaim', turnId, scene: currentScene, tool: def.name, reason: 'revoked' })
        }
        safeEmit(onEvent, { type: 'tool.denied', turnId, scene: currentScene, tool: def.name, phase: 'execute' })
        check(false, 'forbidden')
      }
      executed.add(request.id)
      const meta = opened.get(def.name)
      if (meta) {
        usageSeq += 1
        meta.lastUsedStep = step
        meta.lastUsedSeq = usageSeq
        meta.uses += 1
      }
      const remember = makeRemember(epochSignal, epochRefs)
      const ctx = Object.freeze({
        ...buildContext(epochSignal),
        request,
        refs: frozenRefs,
        remember
      })
      safeEmit(onEvent, { type: 'tool.execute', turnId, scene: currentScene, tool: def.name, effect: def.effect })
      const result = await handler(ctx)
      alive()
      check(!epochSignal.aborted, 'scene_changed')
      if (reclaimAfterExecute && opened.delete(def.name)) {
        reclaimedCount += 1
        safeEmit(onEvent, { type: 'tool.reclaim', turnId, scene: currentScene, tool: def.name, reason: 'after_execute' })
      }
      return result
    }

    function resources() {
      alive()
      return Object.freeze([...refs.values()])
    }

    function state() {
      return Object.freeze({
        turnId,
        scene: currentScene,
        closed: turnSignal.aborted,
        step,
        revision,
        opened: Object.freeze([...opened.keys()]),
        resourceCount: refs.size,
        actionCount: executed.size,
        reclaimedCount
      })
    }

    function close() {
      if (turnSignal.aborted) return
      reclaimedCount += opened.size
      turnController.abort()
      sceneController.abort()
      opened.clear()
      refs.clear()
      executed.clear()
      safeEmit(onEvent, { type: 'turn.close', turnId, scene: currentScene })
    }

    safeEmit(onEvent, { type: 'turn.begin', turnId, scene: currentScene })

    return Object.freeze({
      list,
      directory,
      open,
      opened: openedDefs,
      reclaim,
      advanceStep,
      switchScene,
      execute,
      resources,
      state,
      isClosed,
      close
    })
  }

  return Object.freeze({
    register,
    unregister,
    mount,
    seal,
    has,
    get,
    specs,
    scenes,
    get sealed() { return sealed },
    get version() { return version },
    get size() { return tools.size },
    begin
  })
}
