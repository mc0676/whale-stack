import { Buffer } from 'node:buffer'
import {
  event,
  toJsonSchema,
  formatDirectory,
  estimateSchemaMetrics
} from '../../../modules/platform-core/index.mjs'
import { check, token } from '../../../modules/platform-core/protocol.mjs'

function safeUnregister(fn) {
  if (typeof fn !== 'function') return
  try {
    fn()
  } catch {
    /* Host unregister errors must not prevent cleanup of remaining tools. */
  }
}

function buildOpenToolSchema(directoryText, maxOpenBatch, grouped) {
  const hint = grouped
    ? `Open tools (prefix.tool, max ${maxOpenBatch}): ${directoryText}`
    : `Open tools (max ${maxOpenBatch}): ${directoryText}`
  return Object.freeze({
    name: 'whale_open',
    description: hint,
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        names: Object.freeze({
          type: 'array',
          minItems: 1,
          maxItems: maxOpenBatch,
          items: Object.freeze({ type: 'string' })
        })
      }),
      required: Object.freeze(['names']),
      additionalProperties: false
    })
  })
}

function buildCloseToolSchema() {
  return Object.freeze({
    name: 'whale_close',
    description: 'Reclaim opened tools to free context (omit names to close all).',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        names: Object.freeze({
          type: 'array',
          minItems: 1,
          items: Object.freeze({ type: 'string' })
        })
      }),
      additionalProperties: false
    })
  })
}

// Bridge-side host facade. Tools and resource references expire on scene/turn changes.
export function createHost(registry, hostOptions = {}) {
  check(registry && typeof registry.begin === 'function', 'invalid_registry')
  check(hostOptions && typeof hostOptions === 'object' && !Array.isArray(hostOptions), 'invalid_options')
  const defaultGrouped = hostOptions.groupedDirectory ?? true
  const defaultAllowClose = hostOptions.allowCloseTool ?? false
  const defaultMaxOpened = hostOptions.maxOpened
  const defaultMaxOpenBatch = hostOptions.maxOpenBatch !== undefined
    ? hostOptions.maxOpenBatch
    : (defaultMaxOpened !== undefined ? Math.min(3, defaultMaxOpened) : 3)
  const defaultIdleTtlSteps = hostOptions.idleTtlSteps
  const defaultReclaimAfterExecute = hostOptions.reclaimAfterExecute

  const active = new Map() // Map<turnId, { handle, close }>

  function start(input, options = {}) {
    check(options && typeof options === 'object' && !Array.isArray(options), 'invalid_options')
    const source = event(input)
    const turnId = token(options.turnId)
    let currentScene = options.scene
    check(!active.has(turnId), 'turn_in_use')

    const effectiveMaxOpened = options.maxOpened ?? defaultMaxOpened
    const batchLimit = options.maxOpenBatch !== undefined
      ? options.maxOpenBatch
      : (effectiveMaxOpened !== undefined ? Math.min(defaultMaxOpenBatch, effectiveMaxOpened) : defaultMaxOpenBatch)
    const beginOpts = { ...options }
    if (beginOpts.maxOpenBatch === undefined) beginOpts.maxOpenBatch = batchLimit
    if (beginOpts.maxOpened === undefined && defaultMaxOpened !== undefined) beginOpts.maxOpened = defaultMaxOpened
    if (beginOpts.idleTtlSteps === undefined && defaultIdleTtlSteps !== undefined) beginOpts.idleTtlSteps = defaultIdleTtlSteps
    if (beginOpts.reclaimAfterExecute === undefined && defaultReclaimAfterExecute !== undefined) {
      beginOpts.reclaimAfterExecute = defaultReclaimAfterExecute
    }

    const turn = registry.begin(source, beginOpts)
    const visible = new Map()

    function syncVisible(allowedNames) {
      if (turn.isClosed?.()) {
        visible.clear()
        return
      }
      if (typeof turn.opened === 'function') {
        const currentOpened = turn.opened()
        const openedSet = new Set(currentOpened.map(d => d.name))
        for (const key of [...visible.keys()]) {
          if (!openedSet.has(key) || (allowedNames && !allowedNames.has(key))) visible.delete(key)
        }
        for (const def of currentOpened) {
          if (!allowedNames || allowedNames.has(def.name)) visible.set(def.name, def)
        }
        return
      }
      if (allowedNames) {
        for (const key of [...visible.keys()]) {
          if (!allowedNames.has(key)) visible.delete(key)
        }
      }
    }

    function directory() {
      const defs = turn.list()
      const names = new Set(defs.map(d => d.name))
      syncVisible(names)
      return defs.map(d => d.name)
    }

    function whale_open(names) {
      const defs = turn.open(names)
      for (const d of defs) visible.set(d.name, d)
      syncVisible()
      return defs
    }

    function reclaim(names) {
      if (typeof turn.reclaim === 'function') {
        const removed = turn.reclaim(names)
        syncVisible()
        return removed
      }
      const removed = []
      if (names === undefined) {
        for (const key of [...visible.keys()]) {
          visible.delete(key)
          removed.push(key)
        }
      } else {
        check(Array.isArray(names), 'invalid_batch')
        for (const key of names) {
          if (visible.delete(key)) removed.push(key)
        }
      }
      return removed
    }

    function step() {
      const removed = typeof turn.advanceStep === 'function' ? turn.advanceStep() : []
      syncVisible()
      return removed
    }

    function switchScene(nextScene, opts) {
      check(typeof turn.switchScene === 'function', 'unsupported_scene_switch')
      const res = turn.switchScene(nextScene, opts)
      currentScene = res.to
      visible.clear()
      const names = directory()
      return Object.freeze({ ...res, directory: Object.freeze(names) })
    }

    function snapshot() {
      const names = directory()
      return {
        scene: currentScene,
        platform: source.platform,
        channel: source.conversation.kind,
        sender: source.sender.label,
        content: source.content,
        replyTo: source.replyTo,
        directory: names,
        tools: [...visible.values()]
      }
    }

    function toolSchemas(schemaOptions = {}) {
      check(schemaOptions && typeof schemaOptions === 'object' && !Array.isArray(schemaOptions), 'invalid_options')
      const { grouped = defaultGrouped, includeClose = defaultAllowClose } = schemaOptions
      const names = directory()
      const directoryText = formatDirectory(names, { grouped })
      const activeTools = [...visible.values()].map(def => Object.freeze({
        name: def.name,
        description: def.description,
        parameters: toJsonSchema(def)
      }))
      const metaTools = []
      const hasUnopened = names.some(n => !visible.has(n))
      if (names.length > 0 && hasUnopened) {
        metaTools.push(buildOpenToolSchema(directoryText, batchLimit, grouped))
      }
      if (includeClose && activeTools.length > 0) {
        metaTools.push(buildCloseToolSchema())
      }
      return Object.freeze({
        scene: currentScene,
        directory: Object.freeze(names),
        directoryText,
        metaTools: Object.freeze(metaTools),
        activeTools: Object.freeze(activeTools)
      })
    }

    function metrics(schemaOpts) {
      const sceneDefs = turn.list()
      syncVisible(new Set(sceneDefs.map(d => d.name)))
      const schemas = toolSchemas(schemaOpts)
      const metaBytes = schemas.metaTools.length
        ? Buffer.byteLength(JSON.stringify(schemas.metaTools))
        : 0
      const exposedDefs = [...visible.values()]
      const allDefs = typeof registry.specs === 'function' ? registry.specs() : sceneDefs
      const st = typeof turn.state === 'function' ? turn.state() : {
        turnId,
        scene: currentScene,
        step: 0,
        revision: 0,
        actionCount: 0,
        reclaimedCount: 0
      }
      return Object.freeze({
        turnId,
        scene: currentScene,
        step: st.step,
        revision: st.revision,
        registeredCount: allDefs.length,
        scenePermittedCount: sceneDefs.length,
        openedCount: exposedDefs.length,
        reclaimedCount: st.reclaimedCount,
        actionCount: st.actionCount,
        vsAll: estimateSchemaMetrics(allDefs, exposedDefs, metaBytes),
        vsScene: estimateSchemaMetrics(sceneDefs, exposedDefs, metaBytes)
      })
    }

    async function call(actionInput) {
      directory()
      check(visible.has(actionInput?.name), 'not_open')
      try {
        return await turn.execute(actionInput)
      } finally {
        if (!turn.isClosed?.()) syncVisible()
      }
    }

    function isClosed() {
      return typeof turn.isClosed === 'function' ? turn.isClosed() : !active.has(turnId)
    }

    function close() {
      if (active.get(turnId)?.close !== close) return
      active.delete(turnId)
      turn.close()
      visible.clear()
    }

    const handle = Object.freeze({
      snapshot,
      whale_open,
      call,
      switchScene,
      reclaim,
      step,
      toolSchemas,
      metrics,
      isClosed,
      close
    })
    active.set(turnId, { handle, close })
    return handle
  }

  function get(turnId) {
    return active.get(turnId)?.handle
  }

  function activeTurns() {
    return Object.freeze([...active.keys()])
  }

  function dispose() {
    for (const entry of [...active.values()]) entry.close()
  }

  return Object.freeze({ start, get, activeTurns, dispose })
}

// Independent host tool-sink binder. Compatible with DSH agent.ctx.tools or any
// generic LLM runtime providing { register(toolDef) -> unregister }.
export function mountTurn(hostTurn, toolSink, options = {}) {
  check(hostTurn && typeof hostTurn.snapshot === 'function' && typeof hostTurn.whale_open === 'function'
    && typeof hostTurn.call === 'function' && typeof hostTurn.close === 'function', 'invalid_turn')
  check(toolSink && typeof toolSink.register === 'function', 'invalid_tool_sink')
  check(options && typeof options === 'object' && !Array.isArray(options), 'invalid_options')

  const grouped = options.groupedDirectory ?? true
  const allowCloseTool = options.allowCloseTool ?? false
  const actionIdPrefix = options.actionIdPrefix ?? 'act'
  const safeToolErrors = options.safeToolErrors ?? false
  const formatOutput = typeof options.formatOutput === 'function' ? options.formatOutput : null
  const onSync = typeof options.onSync === 'function' ? options.onSync : null

  const mountedTools = new Map() // Map<name, unregisterFn>
  let openMetaKey = null
  let openMetaUnregister = null
  let closeMetaUnregister = null
  let actionSeq = 0
  let unmounted = false

  function nextActionId() {
    actionSeq += 1
    return `${actionIdPrefix}_${actionSeq}`
  }

  function teardownHandles() {
    const removed = []
    for (const [name, unreg] of [...mountedTools.entries()]) {
      mountedTools.delete(name)
      safeUnregister(unreg)
      removed.push(name)
    }
    if (openMetaUnregister) {
      safeUnregister(openMetaUnregister)
      openMetaUnregister = null
      openMetaKey = null
    }
    if (closeMetaUnregister) {
      safeUnregister(closeMetaUnregister)
      closeMetaUnregister = null
    }
    return removed
  }

  function registerBusinessTool(schema) {
    const unreg = toolSink.register({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
      async execute(args = {}, execCtx = {}) {
        if (unmounted || hostTurn.isClosed?.() || execCtx?.signal?.aborted) {
          const err = Object.assign(new Error('closed'), { code: 'closed' })
          if (safeToolErrors) return { ok: false, error: 'closed' }
          throw err
        }
        const id = typeof execCtx?.actionId === 'string' && execCtx.actionId
          ? execCtx.actionId
          : (typeof execCtx?.callId === 'string' && execCtx.callId ? execCtx.callId : nextActionId())
        try {
          const result = await hostTurn.call({
            version: 1,
            id,
            name: schema.name,
            args: args ?? {}
          })
          if (!unmounted && !hostTurn.isClosed?.()) sync()
          return formatOutput ? formatOutput(result, schema) : result
        } catch (err) {
          if (!unmounted) sync()
          if (safeToolErrors) return { ok: false, error: err?.code || 'failed' }
          throw err
        }
      }
    })
    mountedTools.set(schema.name, typeof unreg === 'function' ? unreg : null)
  }

  function sync() {
    if (unmounted || hostTurn.isClosed?.()) {
      const removed = teardownHandles()
      return Object.freeze({ mounted: Object.freeze([]), unmounted: Object.freeze(removed), closed: true })
    }

    const schemas = hostTurn.toolSchemas({ grouped, includeClose: allowCloseTool })
    const desiredActive = new Map(schemas.activeTools.map(t => [t.name, t]))
    const newlyMounted = []
    const newlyUnmounted = []

    // 1. Unmount tools that are no longer open or no longer permitted.
    for (const [name, unreg] of [...mountedTools.entries()]) {
      if (!desiredActive.has(name)) {
        mountedTools.delete(name)
        safeUnregister(unreg)
        newlyUnmounted.push(name)
      }
    }

    // 2. Mount newly opened tools (preserving already-mounted ones without churn).
    for (const [name, schema] of desiredActive.entries()) {
      if (!mountedTools.has(name)) {
        registerBusinessTool(schema)
        newlyMounted.push(name)
      }
    }

    // 3. Reconcile whale_open meta-tool (KV-cache-stable within same scene & directory).
    const openMeta = schemas.metaTools.find(m => m.name === 'whale_open')
    const desiredKey = openMeta ? `${schemas.scene}|${openMeta.description}` : null
    if (desiredKey !== openMetaKey) {
      if (openMetaUnregister) {
        safeUnregister(openMetaUnregister)
        openMetaUnregister = null
        openMetaKey = null
      }
      if (openMeta) {
        const unreg = toolSink.register({
          name: openMeta.name,
          description: openMeta.description,
          parameters: openMeta.parameters,
          async execute(args = {}, execCtx = {}) {
            if (unmounted || hostTurn.isClosed?.() || execCtx?.signal?.aborted) {
              return { ok: false, error: 'closed' }
            }
            try {
              const opened = hostTurn.whale_open(args?.names)
              const delta = sync()
              return {
                ok: true,
                opened: opened.map(d => d.name),
                evicted: delta.unmounted,
                active: [...mountedTools.keys()]
              }
            } catch (err) {
              sync()
              return { ok: false, error: err?.code || 'failed' }
            }
          }
        })
        openMetaUnregister = typeof unreg === 'function' ? unreg : null
        openMetaKey = desiredKey
      }
    }

    // 4. Reconcile optional whale_close meta-tool.
    const closeMeta = schemas.metaTools.find(m => m.name === 'whale_close')
    if (closeMeta && !closeMetaUnregister) {
      const unreg = toolSink.register({
        name: closeMeta.name,
        description: closeMeta.description,
        parameters: closeMeta.parameters,
        async execute(args = {}, execCtx = {}) {
          if (unmounted || hostTurn.isClosed?.() || execCtx?.signal?.aborted) {
            return { ok: false, error: 'closed' }
          }
          try {
            const reclaimed = hostTurn.reclaim(args?.names)
            sync()
            return { ok: true, reclaimed, active: [...mountedTools.keys()] }
          } catch (err) {
            sync()
            return { ok: false, error: err?.code || 'failed' }
          }
        }
      })
      closeMetaUnregister = typeof unreg === 'function' ? unreg : null
    } else if (!closeMeta && closeMetaUnregister) {
      safeUnregister(closeMetaUnregister)
      closeMetaUnregister = null
    }

    const delta = Object.freeze({
      mounted: Object.freeze(newlyMounted),
      unmounted: Object.freeze(newlyUnmounted),
      closed: false
    })
    if (onSync && (newlyMounted.length || newlyUnmounted.length)) {
      try {
        onSync(delta)
      } catch {
        /* Observer error ignored. */
      }
    }
    return delta
  }

  function switchScene(nextScene, opts) {
    const res = hostTurn.switchScene(nextScene, opts)
    sync()
    return res
  }

  function reclaim(names) {
    const removed = hostTurn.reclaim(names)
    sync()
    return removed
  }

  function step() {
    const removed = hostTurn.step()
    sync()
    return removed
  }

  function mountedNames() {
    return Object.freeze([...mountedTools.keys()])
  }

  function hasMetaTool(name = 'whale_open') {
    if (name === 'whale_open') return openMetaKey !== null
    if (name === 'whale_close') return closeMetaUnregister !== null
    return false
  }

  function metrics() {
    return hostTurn.metrics({ grouped, includeClose: allowCloseTool })
  }

  function unmount() {
    if (unmounted) return
    unmounted = true
    teardownHandles()
    hostTurn.close()
  }

  // Perform initial mount (0 tools registered if scene has 0 permitted tools).
  sync()

  return Object.freeze({
    turn: hostTurn,
    sync,
    switchScene,
    reclaim,
    step,
    mountedNames,
    hasMetaTool,
    metrics,
    unmount
  })
}

// Standalone host adapter entry combining registry turn lifecycle with any host tool sink.
export function createHostAdapter(registry, options = {}) {
  check(options && typeof options === 'object' && !Array.isArray(options), 'invalid_options')
  const host = createHost(registry, options)
  const bindings = new Set()

  function attach(input, turnOptions, toolSink, mountOptions = {}) {
    check(mountOptions && typeof mountOptions === 'object' && !Array.isArray(mountOptions), 'invalid_options')
    const turn = host.start(input, turnOptions)
    let binding
    try {
      binding = mountTurn(turn, toolSink, {
        groupedDirectory: options.groupedDirectory,
        allowCloseTool: options.allowCloseTool,
        ...mountOptions
      })
    } catch (err) {
      turn.close()
      throw err
    }
    const wrapped = Object.freeze({
      ...binding,
      unmount() {
        bindings.delete(wrapped)
        binding.unmount()
      }
    })
    bindings.add(wrapped)
    return wrapped
  }

  function dispose() {
    for (const b of [...bindings]) b.unmount()
    host.dispose()
  }

  return Object.freeze({ host, attach, dispose })
}
