import { Buffer } from 'node:buffer'

export const PROTOCOL_VERSION = 1
export const PROTOCOL_MINOR = 1
export const PROTOCOL_SPEC = 'whale-platform/1.1'
export const SUPPORTED_VERSIONS = Object.freeze([1])

export const EVENT_TYPES = Object.freeze([
  'message.received',
  'message.updated',
  'message.recalled',
  'content.available',
  'interaction.received',
  'session.started',
  'session.ended',
  'embed.updated'
])

export const V1_0_EVENT_TYPES = Object.freeze([
  'message.received',
  'message.recalled',
  'content.available',
  'session.started'
])

export const EMBED_KINDS = Object.freeze([
  'quote',
  'forward',
  'repost',
  'card',
  'attachment',
  'widget',
  'snapshot'
])

export const EFFECTS = Object.freeze([
  'read',
  'save',
  'reply',
  'publish',
  'delete'
])

export const PARAM_TYPES = Object.freeze(['text', 'int', 'bool', 'ref'])

export const ACTION_STATUSES = Object.freeze([
  'ok',
  'denied',
  'failed',
  'unknown',
  'suppressed'
])

export const LIMITS = Object.freeze({
  maxIdLength: 128,
  maxNameLength: 32,
  maxLabelLength: 120,
  maxTextLength: 65536,
  maxActionTextLength: 8192,
  maxSegments: 64,
  maxTotalSegments: 128,
  maxEmbedDepth: 3,
  maxScenes: 16,
  maxPlatforms: 16,
  maxParams: 32,
  maxRefKinds: 8,
  maxResourcesPerResult: 64,
  maxEventBytes: 65536,
  maxArgsBytes: 16384,
  maxResourceBytes: 1024,
  maxResultBytes: 65536
})

// Routing, identity, authority, credential, and prototype keys are forbidden in capability params.
const RESERVED_PARAM_LIST = Object.freeze([
  'target',
  'recipient',
  'chatId',
  'conversation',
  'conversationId',
  'sessionId',
  'channelId',
  'roomId',
  'groupId',
  'peerId',
  'replyTo',
  'account',
  'accountId',
  'sender',
  'senderId',
  'actor',
  'actorId',
  'platform',
  'owner',
  'isOwner',
  'admin',
  'isAdmin',
  'role',
  'authority',
  'privilege',
  'trust',
  'trustLevel',
  'trusted',
  'scope',
  'policy',
  'bypass',
  'token',
  'auth',
  'authorization',
  'cookie',
  'cookies',
  'secret',
  'apiKey',
  'credential',
  'credentials',
  '__proto__',
  'constructor',
  'prototype'
])

export const RESERVED_PARAMS = RESERVED_PARAM_LIST
const RESERVED_LOWER = new Set(RESERVED_PARAM_LIST.map(k => k.toLowerCase()))

const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/
const ID_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/
const TOOL_RE = /^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,47}$/
const PARAM_RE = /^[a-z][a-zA-Z0-9]{0,31}$/

export function check(ok, code = 'invalid') {
  if (!ok) throw Object.assign(new Error(code), { code })
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false
  if (Object.getPrototypeOf(value) !== Object.prototype) return false
  if (Object.getOwnPropertySymbols(value).length > 0) return false
  return true
}

function checkNoAccessors(value) {
  for (const key of Object.keys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key)
    check(desc && !('get' in desc) && !('set' in desc), 'invalid_fields')
  }
}

function checkDenseArray(value, code) {
  check(Array.isArray(value), code)
  for (let i = 0; i < value.length; i++) {
    check(Object.hasOwn(value, i), code)
  }
}

export function fields(value, keys) {
  check(isPlainObject(value), 'invalid_fields')
  checkNoAccessors(value)
  const allowed = new Set(keys)
  for (const k of Object.keys(value)) {
    check(allowed.has(k), 'invalid_fields')
  }
}

export function token(value) {
  check(typeof value === 'string' && ID_RE.test(value), 'invalid_id')
  return value
}

export function label(value) {
  check(
    typeof value === 'string' &&
      value.length <= LIMITS.maxLabelLength &&
      !CONTROL_OR_BIDI_RE.test(value) &&
      value.isWellFormed(),
    'invalid_label'
  )
  return value
}

export function name(value) {
  check(typeof value === 'string' && NAME_RE.test(value), 'invalid_name')
  return value
}

function checkMajorVersion(version, supported = SUPPORTED_VERSIONS) {
  check(
    Number.isSafeInteger(version) && supported.includes(version),
    'unsupported_version'
  )
  return version
}

export function isVersionCompatible(version, supported = SUPPORTED_VERSIONS) {
  if (!Number.isSafeInteger(version)) return false
  if (!Array.isArray(supported)) return false
  return supported.includes(version)
}

export function negotiateVersion(offered, supported = SUPPORTED_VERSIONS) {
  const offeredList = Array.isArray(offered) ? offered : [offered]
  const supportedList = Array.isArray(supported) ? supported : [supported]
  const supportedSet = new Set(
    supportedList.filter(v => Number.isSafeInteger(v) && v >= 1)
  )
  let best = null
  for (const v of offeredList) {
    if (Number.isSafeInteger(v) && v >= 1 && supportedSet.has(v)) {
      if (best === null || v > best) best = v
    }
  }
  return best
}

function header(input) {
  const version = checkMajorVersion(input.version)
  return { version, platform: name(input.platform), id: token(input.id) }
}

function normalizeActor(input) {
  fields(input, ['id', 'label'])
  return Object.freeze({
    id: token(input.id),
    label: label(input.label === undefined ? '' : input.label)
  })
}

function normalizeConversation(input) {
  fields(input, ['id', 'kind', 'label', 'parentId'])
  const out = {
    id: token(input.id),
    kind: name(input.kind)
  }
  if (input.label !== undefined) out.label = label(input.label)
  if (input.parentId !== undefined) out.parentId = token(input.parentId)
  return Object.freeze(out)
}

export function resource(input) {
  fields(input, ['version', 'id', 'platform', 'kind', 'label', 'parentId', 'revision'])
  const r = header(input)
  const out = {
    ...r,
    kind: name(input.kind),
    label: label(input.label === undefined ? '' : input.label)
  }
  if (input.parentId !== undefined) out.parentId = token(input.parentId)
  if (input.revision !== undefined) out.revision = token(input.revision)
  check(Buffer.byteLength(JSON.stringify(out)) <= LIMITS.maxResourceBytes, 'resource_too_large')
  return Object.freeze(out)
}

function normalizeTextSegment(x) {
  fields(x, ['type', 'text'])
  check(
    typeof x.text === 'string' &&
      x.text.length <= LIMITS.maxTextLength &&
      !x.text.includes('\u0000') &&
      x.text.isWellFormed(),
    'invalid_text'
  )
  return Object.freeze({ type: 'text', text: x.text })
}

function normalizeMentionSegment(x) {
  fields(x, ['type', 'id', 'label'])
  const out = { type: 'mention', id: token(x.id) }
  if (x.label !== undefined) out.label = label(x.label)
  return Object.freeze(out)
}

function normalizeResourceSegment(x) {
  fields(x, ['type', 'resource'])
  return Object.freeze({ type: 'resource', resource: resource(x.resource) })
}

function normalizeEmbedSegment(x, parentPlatform, depth, counter) {
  const kindDesc = Object.getOwnPropertyDescriptor(x, 'kind')
  check(!kindDesc || (!('get' in kindDesc) && !('set' in kindDesc)), 'invalid_fields')
  check(
    Object.hasOwn(x, 'kind') && typeof x.kind === 'string' && EMBED_KINDS.includes(x.kind),
    'invalid_segment'
  )
  check(depth <= LIMITS.maxEmbedDepth, 'embed_too_deep')
  fields(x, ['type', 'kind', 'platform', 'id', 'title', 'author', 'resource', 'content', 'truncated'])
  const embedPlatform = x.platform !== undefined ? name(x.platform) : parentPlatform
  const out = { type: 'embed', kind: x.kind, platform: embedPlatform }
  if (x.id !== undefined) out.id = token(x.id)
  if (x.title !== undefined) out.title = label(x.title)
  if (x.author !== undefined) out.author = normalizeActor(x.author)
  if (x.resource !== undefined) out.resource = resource(x.resource)
  if (x.content !== undefined) {
    out.content = normalizeSegments(x.content, embedPlatform, depth, counter)
  }
  if (x.truncated !== undefined) {
    check(typeof x.truncated === 'boolean', 'invalid_segment')
    out.truncated = x.truncated
  }
  const hasPayload =
    (typeof out.title === 'string' && out.title.length > 0) ||
    out.resource !== undefined ||
    (Array.isArray(out.content) && out.content.length > 0) ||
    out.truncated === true
  check(hasPayload, 'invalid_segment')
  return Object.freeze(out)
}

function normalizeSegments(list, currentPlatform, depth, counter) {
  check(Array.isArray(list) && list.length <= LIMITS.maxSegments, 'invalid_content')
  const out = []
  for (let i = 0; i < list.length; i++) {
    counter.total += 1
    check(counter.total <= LIMITS.maxTotalSegments, 'invalid_content')
    check(Object.hasOwn(list, i), 'invalid_segment')
    const x = list[i]
    check(x && typeof x === 'object' && !Array.isArray(x), 'invalid_segment')
    const typeDesc = Object.getOwnPropertyDescriptor(x, 'type')
    check(!typeDesc || (!('get' in typeDesc) && !('set' in typeDesc)), 'invalid_fields')
    const segType = Object.hasOwn(x, 'type') ? x.type : undefined
    if (segType === 'text') {
      out.push(normalizeTextSegment(x))
    } else if (segType === 'mention') {
      out.push(normalizeMentionSegment(x))
    } else if (segType === 'resource') {
      out.push(normalizeResourceSegment(x))
    } else if (segType === 'embed') {
      out.push(normalizeEmbedSegment(x, currentPlatform, depth + 1, counter))
    } else {
      check(false, 'invalid_segment')
    }
  }
  return Object.freeze(out)
}

export function event(input) {
  fields(input, [
    'version',
    'schemaMinor',
    'id',
    'platform',
    'type',
    'conversation',
    'sender',
    'at',
    'content',
    'replyTo',
    'threadId'
  ])
  const h = header(input)
  if (input.schemaMinor !== undefined) {
    check(Number.isSafeInteger(input.schemaMinor) && input.schemaMinor >= 0, 'unsupported_version')
  }
  check(EVENT_TYPES.includes(input.type), 'invalid_type')
  check(Number.isSafeInteger(input.at) && input.at > 0, 'invalid_time')
  const conversation = normalizeConversation(input.conversation)
  const sender = normalizeActor(input.sender)
  const counter = { total: 0 }
  const content = normalizeSegments(input.content, h.platform, 0, counter)
  check(
    (input.type !== 'message.received' && input.type !== 'message.updated') || content.length > 0,
    'empty_message'
  )
  const out = {
    ...h,
    type: input.type,
    at: input.at,
    conversation,
    sender,
    content
  }
  if (input.schemaMinor !== undefined) out.schemaMinor = input.schemaMinor
  if (input.replyTo !== undefined) out.replyTo = token(input.replyTo)
  if (input.threadId !== undefined) out.threadId = token(input.threadId)
  check(Buffer.byteLength(JSON.stringify(out)) <= LIMITS.maxEventBytes, 'event_too_large')
  return Object.freeze(out)
}

function uniqueNames(list, maxLen, code) {
  checkDenseArray(list, code)
  check(list.length > 0 && list.length <= maxLen, code)
  const seen = new Set()
  const out = []
  for (let i = 0; i < list.length; i++) {
    const n = name(list[i])
    check(!seen.has(n), code)
    seen.add(n)
    out.push(n)
  }
  return Object.freeze(out)
}

// Capabilities are registered by local code. Arguments are scalars or scoped refs, never routing/authority fields.
export function capability(input) {
  fields(input, [
    'version',
    'name',
    'description',
    'scenes',
    'effect',
    'params',
    'platforms',
    'refKinds',
    'optionalParams',
    'idempotent',
    'deprecated'
  ])
  if (input.version !== undefined) checkMajorVersion(input.version)
  check(typeof input.name === 'string' && TOOL_RE.test(input.name), 'invalid_tool')
  check(EFFECTS.includes(input.effect), 'invalid_effect')
  const scenes = uniqueNames(input.scenes, LIMITS.maxScenes, 'invalid_scene')
  const rawParams = input.params === undefined ? {} : input.params
  check(isPlainObject(rawParams), 'invalid_fields')
  checkNoAccessors(rawParams)
  const paramKeys = Object.keys(rawParams)
  check(paramKeys.length <= LIMITS.maxParams, 'invalid_param')
  const params = {}
  for (const key of paramKeys) {
    const type = rawParams[key]
    check(PARAM_RE.test(key) && !RESERVED_LOWER.has(key.toLowerCase()), 'invalid_param')
    check(PARAM_TYPES.includes(type), 'invalid_param')
    params[key] = type
  }
  const out = {
    name: input.name,
    description: label(input.description),
    effect: input.effect,
    scenes,
    params: Object.freeze(params)
  }
  if (input.version !== undefined) out.version = input.version
  if (input.platforms !== undefined) {
    out.platforms = uniqueNames(input.platforms, LIMITS.maxPlatforms, 'invalid_platform')
  }
  if (input.refKinds !== undefined) {
    check(isPlainObject(input.refKinds), 'invalid_ref_kind')
    checkNoAccessors(input.refKinds)
    const rk = {}
    for (const key of Object.keys(input.refKinds)) {
      check(Object.hasOwn(params, key) && params[key] === 'ref', 'invalid_ref_kind')
      rk[key] = uniqueNames(input.refKinds[key], LIMITS.maxRefKinds, 'invalid_ref_kind')
    }
    out.refKinds = Object.freeze(rk)
  }
  if (input.optionalParams !== undefined) {
    checkDenseArray(input.optionalParams, 'invalid_param')
    const seenOpt = new Set()
    const optList = []
    for (let i = 0; i < input.optionalParams.length; i++) {
      const k = input.optionalParams[i]
      check(
        typeof k === 'string' &&
          Object.hasOwn(params, k) &&
          params[k] !== 'ref' &&
          !seenOpt.has(k),
        'invalid_param'
      )
      seenOpt.add(k)
      optList.push(k)
    }
    out.optionalParams = Object.freeze(optList)
  }
  if (input.idempotent !== undefined) {
    check(typeof input.idempotent === 'boolean', 'invalid_capability')
    out.idempotent = input.idempotent
  }
  if (input.deprecated !== undefined) {
    check(typeof input.deprecated === 'boolean', 'invalid_capability')
    out.deprecated = input.deprecated
  }
  return Object.freeze(out)
}

export function action(input, def) {
  check(
    def &&
      typeof def === 'object' &&
      typeof def.name === 'string' &&
      TOOL_RE.test(def.name) &&
      isPlainObject(def.params),
    'invalid_capability'
  )
  fields(input, ['version', 'id', 'name', 'args', 'idempotencyKey'])
  check(
    Number.isSafeInteger(input.version) &&
      SUPPORTED_VERSIONS.includes(input.version) &&
      input.name === def.name,
    'invalid_action'
  )
  const paramKeys = Object.keys(def.params)
  const optionalSet = new Set(Array.isArray(def.optionalParams) ? def.optionalParams : [])
  const args = {}
  fields(input.args, paramKeys)
  for (const k of paramKeys) {
    const type = def.params[k]
    if (!Object.hasOwn(input.args, k)) {
      check(optionalSet.has(k), 'missing_param')
      continue
    }
    const v = input.args[k]
    if (type === 'ref') {
      args[k] = token(v)
    } else if (type === 'int') {
      check(Number.isSafeInteger(v) && v >= 0, 'invalid_integer')
      args[k] = v === 0 ? 0 : v
    } else if (type === 'bool') {
      check(typeof v === 'boolean', 'invalid_boolean')
      args[k] = v
    } else if (type === 'text') {
      check(
        typeof v === 'string' &&
          v.trim().length > 0 &&
          v.length <= LIMITS.maxActionTextLength &&
          !v.includes('\u0000') &&
          v.isWellFormed(),
        'invalid_text'
      )
      args[k] = v
    } else {
      check(false, 'invalid_param')
    }
  }
  check(Buffer.byteLength(JSON.stringify(args)) <= LIMITS.maxArgsBytes, 'args_too_large')
  const out = {
    version: PROTOCOL_VERSION,
    id: token(input.id),
    name: def.name,
    args: Object.freeze(args)
  }
  if (input.idempotencyKey !== undefined) out.idempotencyKey = token(input.idempotencyKey)
  return Object.freeze(out)
}

export function actionResult(input) {
  fields(input, ['version', 'actionId', 'status', 'code', 'summary', 'content', 'resources', 'platform'])
  const version = checkMajorVersion(input.version)
  check(ACTION_STATUSES.includes(input.status), 'invalid_status')
  const out = {
    version,
    actionId: token(input.actionId),
    status: input.status
  }
  if (input.platform !== undefined) out.platform = name(input.platform)
  if (input.code !== undefined) out.code = token(input.code)
  if (input.summary !== undefined) out.summary = label(input.summary)
  if (input.content !== undefined) {
    const basePlatform = out.platform ?? 'embedded'
    out.content = normalizeSegments(input.content, basePlatform, 0, { total: 0 })
  }
  if (input.resources !== undefined) {
    checkDenseArray(input.resources, 'invalid_resources')
    check(input.resources.length <= LIMITS.maxResourcesPerResult, 'invalid_resources')
    const seen = new Map()
    const list = []
    for (let i = 0; i < input.resources.length; i++) {
      const r = resource(input.resources[i])
      const key = resourceKey(r)
      const prev = seen.get(key)
      check(!prev || JSON.stringify(prev) === JSON.stringify(r), 'resource_conflict')
      if (!prev) {
        seen.set(key, r)
        list.push(r)
      }
    }
    out.resources = Object.freeze(list)
  }
  check(Buffer.byteLength(JSON.stringify(out)) <= LIMITS.maxResultBytes, 'result_too_large')
  return Object.freeze(out)
}

// --- Identity Boundary Helpers ---
// Because platform and kind match NAME_RE (no ':'), '<platform>:<kind>:<id>' is collision-free and injective.

export function actorKey(platform, actorId) {
  return `${name(platform)}:actor:${token(actorId)}`
}

export function conversationKey(platformOrEvent, kind, conversationId) {
  if (platformOrEvent && typeof platformOrEvent === 'object' && platformOrEvent.conversation) {
    return `${name(platformOrEvent.platform)}:${name(platformOrEvent.conversation.kind)}:${token(platformOrEvent.conversation.id)}`
  }
  return `${name(platformOrEvent)}:${name(kind)}:${token(conversationId)}`
}

export function resourceKey(res) {
  check(res && typeof res === 'object', 'invalid_resource')
  return `${name(res.platform)}:${name(res.kind)}:${token(res.id)}`
}

export function sameActor(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  try {
    return actorKey(a.platform, a.id) === actorKey(b.platform, b.id)
  } catch {
    return false
  }
}

export function sameConversation(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  try {
    const ka = a.conversation ? conversationKey(a) : conversationKey(a.platform, a.kind, a.id)
    const kb = b.conversation ? conversationKey(b) : conversationKey(b.platform, b.kind, b.id)
    return ka === kb
  } catch {
    return false
  }
}

export function sameResource(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  try {
    return resourceKey(a) === resourceKey(b)
  } catch {
    return false
  }
}

// --- Embedded Content Traversal & Resource Extraction ---

export function walkContent(content, visitor, options = {}) {
  check(typeof visitor === 'function', 'invalid_visitor')
  checkDenseArray(content, 'invalid_content')
  const basePlatform = options.platform !== undefined ? name(options.platform) : 'embedded'
  function visit(list, currentPlatform, depth) {
    check(depth <= LIMITS.maxEmbedDepth, 'embed_too_deep')
    for (let i = 0; i < list.length; i++) {
      const seg = list[i]
      visitor(seg, { depth, platform: currentPlatform })
      if (seg?.type === 'embed' && Array.isArray(seg.content)) {
        const nextPlatform = seg.platform !== undefined ? name(seg.platform) : currentPlatform
        visit(seg.content, nextPlatform, depth + 1)
      }
    }
  }
  visit(content, basePlatform, 0)
}

export function extractResources(evtOrContent) {
  const isEvent = evtOrContent && typeof evtOrContent === 'object' && !Array.isArray(evtOrContent)
  const content = isEvent ? evtOrContent.content : evtOrContent
  const basePlatform = isEvent && evtOrContent.platform !== undefined ? evtOrContent.platform : 'embedded'
  const seen = new Map()
  const out = []
  function add(raw) {
    const r = resource(raw)
    const key = resourceKey(r)
    const prev = seen.get(key)
    check(!prev || JSON.stringify(prev) === JSON.stringify(r), 'resource_conflict')
    if (!prev) {
      seen.set(key, r)
      out.push(r)
    }
  }
  walkContent(content, seg => {
    if (seg?.type === 'resource') add(seg.resource)
    else if (seg?.type === 'embed' && seg.resource !== undefined) add(seg.resource)
  }, { platform: basePlatform })
  return Object.freeze(out)
}

export function identityBoundary(input) {
  const evt = event(input)
  const embeddedPlatforms = new Set()
  walkContent(evt.content, seg => {
    if (seg.type === 'resource') {
      embeddedPlatforms.add(seg.resource.platform)
    } else if (seg.type === 'embed') {
      embeddedPlatforms.add(seg.platform)
      if (seg.resource) embeddedPlatforms.add(seg.resource.platform)
    }
  }, { platform: evt.platform })
  const platformsList = Object.freeze([...embeddedPlatforms].sort())
  const crossPlatform = platformsList.some(p => p !== evt.platform)
  return Object.freeze({
    platform: evt.platform,
    conversationKey: conversationKey(evt),
    conversationId: evt.conversation.id,
    conversationKind: evt.conversation.kind,
    senderKey: actorKey(evt.platform, evt.sender.id),
    senderId: evt.sender.id,
    embeddedPlatforms: platformsList,
    crossPlatform
  })
}

export function validateRefBinding(def, boundRefs, options = {}) {
  check(def && typeof def === 'object' && isPlainObject(def.params), 'invalid_capability')
  check(isPlainObject(boundRefs), 'invalid_fields')
  const allowedPlatforms = options.platform !== undefined
    ? [name(options.platform)]
    : Array.isArray(def.platforms) ? def.platforms : null
  const validated = {}
  for (const [k, type] of Object.entries(def.params)) {
    if (type !== 'ref') continue
    const raw = boundRefs[k]
    check(raw !== undefined, 'unknown_resource')
    const r = resource(raw)
    if (def.refKinds && Object.hasOwn(def.refKinds, k)) {
      check(def.refKinds[k].includes(r.kind), 'wrong_resource_kind')
    }
    if (allowedPlatforms) {
      check(allowedPlatforms.includes(r.platform), 'wrong_resource_platform')
    }
    validated[k] = r
  }
  return Object.freeze(validated)
}

// --- Version Compatibility: Migration (v0 -> v1) & Downlevel Projection (v1.x -> v1.0 core) ---

export function migrateResource(input) {
  check(isPlainObject(input), 'invalid_fields')
  checkNoAccessors(input)
  const v = input.version
  if (v === PROTOCOL_VERSION) return resource(input)
  check(v === undefined || v === 0, 'unsupported_version')
  fields(input, ['version', 'id', 'platform', 'provider', 'kind', 'label', 'title', 'parentId', 'revision'])
  check(!(input.platform !== undefined && input.provider !== undefined), 'invalid_fields')
  check(!(input.label !== undefined && input.title !== undefined), 'invalid_fields')
  const mapped = {
    version: PROTOCOL_VERSION,
    id: input.id,
    platform: input.platform ?? input.provider,
    kind: input.kind
  }
  const lbl = input.label ?? input.title
  if (lbl !== undefined) mapped.label = lbl
  if (input.parentId !== undefined) mapped.parentId = input.parentId
  if (input.revision !== undefined) mapped.revision = input.revision
  return resource(mapped)
}

function migrateSegments(content, depth = 0) {
  check(depth <= LIMITS.maxEmbedDepth, 'embed_too_deep')
  checkDenseArray(content, 'invalid_content')
  return content.map(seg => {
    if (!isPlainObject(seg)) return seg
    checkNoAccessors(seg)
    if (seg.type === 'resource' && isPlainObject(seg.resource)) {
      if (seg.resource.version === undefined || seg.resource.version === 0) {
        return { ...seg, resource: migrateResource(seg.resource) }
      }
      return seg
    }
    if (seg.type === 'embed') {
      const next = { ...seg }
      if (isPlainObject(seg.resource) && (seg.resource.version === undefined || seg.resource.version === 0)) {
        next.resource = migrateResource(seg.resource)
      }
      if (Array.isArray(seg.content)) {
        next.content = migrateSegments(seg.content, depth + 1)
      }
      return next
    }
    return seg
  })
}

export function migrateEvent(input) {
  check(isPlainObject(input), 'invalid_fields')
  checkNoAccessors(input)
  const v = input.version
  if (v === PROTOCOL_VERSION) return event(input)
  check(v === undefined || v === 0, 'unsupported_version')
  fields(input, [
    'version',
    'id',
    'platform',
    'type',
    'conversation',
    'channel',
    'sender',
    'user',
    'at',
    'timestamp',
    'content',
    'text',
    'replyTo',
    'threadId'
  ])
  check(!(input.conversation !== undefined && input.channel !== undefined), 'invalid_fields')
  check(!(input.sender !== undefined && input.user !== undefined), 'invalid_fields')
  check(!(input.at !== undefined && input.timestamp !== undefined), 'invalid_fields')
  check(!(input.content !== undefined && input.text !== undefined), 'invalid_fields')
  let content = input.content
  if (content === undefined && input.text !== undefined) {
    content = [{ type: 'text', text: input.text }]
  } else if (content !== undefined) {
    content = migrateSegments(content, 0)
  }
  const mapped = {
    version: PROTOCOL_VERSION,
    id: input.id,
    platform: input.platform,
    type: input.type,
    conversation: input.conversation ?? input.channel,
    sender: input.sender ?? input.user,
    at: input.at ?? input.timestamp,
    content
  }
  if (input.replyTo !== undefined) mapped.replyTo = input.replyTo
  if (input.threadId !== undefined) mapped.threadId = input.threadId
  return event(mapped)
}

export function migrateAction(input, def) {
  check(isPlainObject(input), 'invalid_fields')
  checkNoAccessors(input)
  const v = input.version
  if (v === PROTOCOL_VERSION) return action(input, def)
  check(v === undefined || v === 0, 'unsupported_version')
  fields(input, ['version', 'id', 'name', 'args', 'idempotencyKey'])
  const mapped = {
    version: PROTOCOL_VERSION,
    id: input.id,
    name: input.name,
    args: input.args
  }
  if (input.idempotencyKey !== undefined) mapped.idempotencyKey = input.idempotencyKey
  return action(mapped, def)
}

const V1_0_TYPE_FALLBACK = Object.freeze({
  'message.received': 'message.received',
  'message.updated': 'message.received',
  'message.recalled': 'message.recalled',
  'content.available': 'content.available',
  'interaction.received': 'content.available',
  'session.started': 'session.started',
  'session.ended': 'content.available',
  'embed.updated': 'content.available'
})

function stripToV1_0Resource(res) {
  return {
    version: 1,
    platform: res.platform,
    id: res.id,
    kind: res.kind,
    label: res.label
  }
}

function summarizeEmbedForV1_0(embed, liftedResources, seenResourceKeys) {
  const parts = []
  const tag = `[embed:${embed.platform}:${embed.kind}]`
  parts.push(tag)
  if (embed.title) parts.push(embed.title)
  if (embed.author) {
    const who = embed.author.label ? `${embed.author.label}(${embed.author.id})` : embed.author.id
    parts.push(`@${who}`)
  }
  if (embed.resource) {
    const key = resourceKey(embed.resource)
    if (!seenResourceKeys.has(key)) {
      seenResourceKeys.add(key)
      liftedResources.push(stripToV1_0Resource(embed.resource))
    }
  }
  if (Array.isArray(embed.content)) {
    for (const child of embed.content) {
      if (child.type === 'text') {
        if (child.text) parts.push(child.text)
      } else if (child.type === 'mention') {
        parts.push(`@${child.id}`)
      } else if (child.type === 'resource') {
        const key = resourceKey(child.resource)
        if (!seenResourceKeys.has(key)) {
          seenResourceKeys.add(key)
          liftedResources.push(stripToV1_0Resource(child.resource))
        }
      } else if (child.type === 'embed') {
        parts.push(summarizeEmbedForV1_0(child, liftedResources, seenResourceKeys))
      }
    }
  }
  if (embed.truncated) parts.push('[truncated]')
  return parts.join(' ')
}

// Projects any v1.x event down to the strict v1.0 baseline subset (only text/mention/resource segments & v1.0 fields).
export function projectEventV1Core(input) {
  const evt = event(input)
  const flat = []
  const seenResourceKeys = new Set()
  const pushResource = r => {
    const key = resourceKey(r)
    if (seenResourceKeys.has(key)) return
    seenResourceKeys.add(key)
    flat.push({ type: 'resource', resource: stripToV1_0Resource(r) })
  }
  for (const seg of evt.content) {
    if (seg.type === 'text') {
      flat.push({ type: 'text', text: seg.text })
    } else if (seg.type === 'mention') {
      flat.push({ type: 'mention', id: seg.id })
    } else if (seg.type === 'resource') {
      pushResource(seg.resource)
    } else if (seg.type === 'embed') {
      const lifted = []
      let text = summarizeEmbedForV1_0(seg, lifted, seenResourceKeys)
      if (text.length > LIMITS.maxTextLength) {
        text = `${text.slice(0, LIMITS.maxTextLength - 13)} [truncated]`
      }
      if (text) flat.push({ type: 'text', text })
      for (const r of lifted) flat.push({ type: 'resource', resource: r })
    }
  }
  let bounded = flat
  if (bounded.length > LIMITS.maxSegments) {
    bounded = bounded.slice(0, LIMITS.maxSegments - 1)
    bounded.push({ type: 'text', text: '[truncated]' })
  }
  const projected = {
    version: 1,
    platform: evt.platform,
    id: evt.id,
    type: V1_0_TYPE_FALLBACK[evt.type],
    at: evt.at,
    conversation: { id: evt.conversation.id, kind: evt.conversation.kind },
    sender: { id: evt.sender.id, label: evt.sender.label },
    content: bounded
  }
  if (evt.replyTo !== undefined) projected.replyTo = evt.replyTo
  while (Buffer.byteLength(JSON.stringify(projected)) > LIMITS.maxEventBytes && projected.content.length > 1) {
    projected.content.pop()
  }
  if (Buffer.byteLength(JSON.stringify(projected)) > LIMITS.maxEventBytes) {
    projected.content = [{ type: 'text', text: '[truncated]' }]
  }
  return event(projected)
}
