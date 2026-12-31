import { check } from '../../platform-core/protocol.mjs'
import {
  MATERIAL_WARNING,
  extractDirectBvid,
  isB23ShortUrl,
  isValidBiliInput,
  resolveBiliInput,
  extractBvidFromResource,
  sanitizeLabel,
  sanitizeText,
  toNonNegInt,
  normalizeVideoCandidate,
  normalizeComments,
  summarizeDanmaku,
  formatWatchOverview,
  formatInspectResult,
  createBrowseCoreService,
  createMockBrowseService,
  framePlan,
  compactVideo,
  createVideoReview,
  videoOutput,
  videoGuidance,
  parseDanmakuXml,
} from './core.mjs'

export {
  MATERIAL_WARNING,
  createBrowseCoreService,
  createMockBrowseService,
  framePlan,
  compactVideo,
  createVideoReview,
  videoOutput,
  videoGuidance,
  parseDanmakuXml,
  summarizeDanmaku,
}

export const BROWSE_TOOL_SPECS = Object.freeze({
  feed: Object.freeze({
    name: 'bili.browse_feed',
    description: '获取B站默认浏览推荐流（无需参数），返回候选视频并登记引用',
    effect: 'read',
    scenes: Object.freeze(['browse']),
    params: Object.freeze({}),
  }),
  search: Object.freeze({
    name: 'bili.browse_search',
    description: '按关键词搜索B站视频，返回候选列表并登记视频引用',
    effect: 'read',
    scenes: Object.freeze(['browse', 'watch']),
    params: Object.freeze({ query: 'text', page: 'int' }),
  }),
  recommend: Object.freeze({
    name: 'bili.browse_recommend',
    description: '获取B站推荐视频流，返回候选列表并登记视频引用',
    effect: 'read',
    scenes: Object.freeze(['browse']),
    params: Object.freeze({ page: 'int', limit: 'int' }),
  }),
  resolve: Object.freeze({
    name: 'bili.browse_resolve',
    description: '解析B站BV号或视频链接，校验后登记为本回合视频引用',
    effect: 'read',
    scenes: Object.freeze(['browse', 'watch']),
    params: Object.freeze({ input: 'text' }),
  }),
  watch: Object.freeze({
    name: 'bili.browse_watch',
    description: '观看已登记视频概览：元信息、全部可用字幕、抽帧计划与画面描述',
    effect: 'read',
    scenes: Object.freeze(['browse', 'watch']),
    params: Object.freeze({ video: 'ref' }),
  }),
  inspect: Object.freeze({
    name: 'bili.browse_inspect',
    description: '精看已登记视频指定秒数：detail九宫格、frame单帧或subtitles字幕段',
    effect: 'read',
    scenes: Object.freeze(['browse', 'watch']),
    params: Object.freeze({ video: 'ref', mode: 'text', at: 'int' }),
  }),
  comments: Object.freeze({
    name: 'bili.browse_comments',
    description: '阅读已登记视频评论区，支持hot热评或latest最新排序与分页',
    effect: 'read',
    scenes: Object.freeze(['browse', 'watch']),
    params: Object.freeze({ video: 'ref', sort: 'text', page: 'int' }),
  }),
  danmaku: Object.freeze({
    name: 'bili.browse_danmaku',
    description: '读取已登记视频弹幕，支持hotspots热区汇总或range指定秒数起60秒弹幕',
    effect: 'read',
    scenes: Object.freeze(['browse', 'watch']),
    params: Object.freeze({ video: 'ref', mode: 'text', at: 'int' }),
  }),
  favorites: Object.freeze({
    name: 'bili.browse_favorites',
    description: '浏览收藏夹里的B站视频列表并登记视频引用',
    effect: 'read',
    scenes: Object.freeze(['browse']),
    params: Object.freeze({ folder: 'text', page: 'int' }),
  }),
  favorite: Object.freeze({
    name: 'bili.browse_favorite',
    description: '将已登记B站视频保存到指定收藏夹（受保存权限策略约束）',
    effect: 'save',
    scenes: Object.freeze(['browse', 'watch']),
    params: Object.freeze({ video: 'ref', folder: 'text' }),
  }),
})

function ensureAlive(ctx) {
  check(!ctx?.signal?.aborted, 'closed')
}

function requireService(service, method) {
  check(service && typeof service[method] === 'function', 'service_unavailable')
  return service[method].bind(service)
}

function requireVideoRef(ctx) {
  const resource = ctx?.refs?.video
  check(resource && resource.platform === 'bili' && resource.kind === 'video', 'invalid_video_resource')
  return { resource, bvid: extractBvidFromResource(resource) }
}

function createTurnStateStore() {
  const store = new WeakMap()
  return function stateFor(ctx) {
    const key = ctx?.signal
    if (!key || typeof key !== 'object') {
      return { remembered: new Map(), watchCache: new Map(), reviewKey: {} }
    }
    let state = store.get(key)
    if (!state) {
      state = { remembered: new Map(), watchCache: new Map(), reviewKey: {} }
      store.set(key, state)
    }
    return state
  }
}

function cleanInputText(input) {
  return String(input ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function rememberVideo(ctx, state, bvid, rawLabel = '') {
  ensureAlive(ctx)
  const existing = state.remembered.get(bvid)
  if (existing) return existing
  const prebound = ctx?.source?.content?.find(
    seg => seg?.type === 'resource' && seg.resource?.id === bvid
  )?.resource
  if (prebound && prebound.platform === 'bili' && prebound.kind === 'video') {
    const res = ctx.remember({
      version: prebound.version,
      id: prebound.id,
      platform: prebound.platform,
      kind: prebound.kind,
      label: prebound.label,
    })
    state.remembered.set(bvid, res)
    return res
  }
  const candidate = { version: 1, platform: 'bili', kind: 'video', id: bvid, label: sanitizeLabel(rawLabel) }
  const res = ctx.remember(candidate)
  state.remembered.set(bvid, res)
  return res
}

function collectVideoItems(ctx, state, rawItems, maxItems = 20) {
  const seen = new Set()
  const items = []
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    if (items.length >= maxItems) break
    const item = normalizeVideoCandidate(raw)
    if (!item || seen.has(item.ref)) continue
    seen.add(item.ref)
    rememberVideo(ctx, state, item.ref, item.title)
    items.push(item)
  }
  return Object.freeze(items)
}

function extractRawList(raw) {
  if (Array.isArray(raw)) return raw
  if (Array.isArray(raw?.items)) return raw.items
  if (Array.isArray(raw?.videos)) return raw.videos
  if (Array.isArray(raw?.list)) return raw.list
  return []
}

export function install({ register, service } = {}) {
  check(typeof register === 'function', 'missing_register')
  const stateFor = createTurnStateStore()
  const defaultReview = typeof service?.review === 'function'
    ? service.review
    : service?.visionTools
      ? createVideoReview(service.visionTools)
      : null

  register(BROWSE_TOOL_SPECS.feed, async ctx => {
    ensureAlive(ctx)
    const run = requireService(service, 'feed')
    const raw = await run({ signal: ctx.signal })
    ensureAlive(ctx)
    const state = stateFor(ctx)
    const items = collectVideoItems(ctx, state, extractRawList(raw), 20)
    const total = Number.isFinite(Number(raw?.total)) ? toNonNegInt(raw.total) : items.length
    const hasMore = typeof raw?.hasMore === 'boolean' ? raw.hasMore : false
    return Object.freeze({
      total,
      hasMore,
      items,
      sourceWarning: MATERIAL_WARNING,
    })
  })

  register(BROWSE_TOOL_SPECS.search, async ctx => {
    ensureAlive(ctx)
    const query = cleanInputText(ctx.request.args.query)
    const { page } = ctx.request.args
    check(query.length > 0 && query.length <= 80 && !query.startsWith('-'), 'invalid_query')
    check(page >= 1 && page <= 5, 'invalid_page')
    const run = requireService(service, 'search')
    const raw = await run({ query, page, signal: ctx.signal })
    ensureAlive(ctx)
    const state = stateFor(ctx)
    const items = collectVideoItems(ctx, state, extractRawList(raw), 20)
    const total = Number.isFinite(Number(raw?.total)) ? toNonNegInt(raw.total) : items.length
    const hasMore = typeof raw?.hasMore === 'boolean' ? raw.hasMore : false
    return Object.freeze({
      query,
      page,
      total,
      hasMore,
      items,
      sourceWarning: MATERIAL_WARNING,
    })
  })

  register(BROWSE_TOOL_SPECS.recommend, async ctx => {
    ensureAlive(ctx)
    const { page, limit } = ctx.request.args
    check(page >= 1 && page <= 10, 'invalid_page')
    check(limit >= 1 && limit <= 20, 'invalid_limit')
    const run = requireService(service, 'recommend')
    const raw = await run({ page, limit, signal: ctx.signal })
    ensureAlive(ctx)
    const state = stateFor(ctx)
    const items = collectVideoItems(ctx, state, extractRawList(raw), limit)
    const total = Number.isFinite(Number(raw?.total)) ? toNonNegInt(raw.total) : items.length
    const hasMore = typeof raw?.hasMore === 'boolean' ? raw.hasMore : false
    return Object.freeze({
      page,
      limit,
      total,
      hasMore,
      items,
      sourceWarning: MATERIAL_WARNING,
    })
  })

  register(BROWSE_TOOL_SPECS.resolve, async ctx => {
    ensureAlive(ctx)
    const input = String(ctx.request.args.input ?? '').trim()
    check(isValidBiliInput(input), 'invalid_video_input')
    let bvid = extractDirectBvid(input)
    let title = ''
    if (!bvid && isB23ShortUrl(input)) {
      let resolved = null
      if (typeof service?.resolve === 'function') {
        const res = await service.resolve({ input, signal: ctx.signal })
        resolved = typeof res === 'string' ? res : res?.bvid ?? null
        title = typeof res === 'object' && res ? String(res.title ?? '') : ''
      } else if (typeof service?.fetch === 'function') {
        resolved = await resolveBiliInput(input, service.fetch)
      } else {
        check(false, 'service_unavailable')
      }
      bvid = extractDirectBvid(resolved)
    }
    ensureAlive(ctx)
    check(Boolean(bvid), 'invalid_video_input')
    const state = stateFor(ctx)
    const resource = rememberVideo(ctx, state, bvid, title)
    return Object.freeze({
      ref: resource.id,
      bvid,
      resource,
    })
  })

  register(BROWSE_TOOL_SPECS.watch, async ctx => {
    ensureAlive(ctx)
    const { resource, bvid } = requireVideoRef(ctx)
    const run = requireService(service, 'watch')
    const state = stateFor(ctx)
    const cached = state.watchCache.get(resource.id)
    if (cached && cached.status !== 'processing') return cached

    const raw = await run({ resource, bvid, signal: ctx.signal })
    ensureAlive(ctx)
    const review = defaultReview
    const exec = {
      agent: service?.visionExec?.agent ?? null,
      toolSet: service?.visionExec?.toolSet ?? null,
      signal: ctx.signal,
    }
    const out = await formatWatchOverview(raw, {
      resource,
      bvid,
      review,
      exec,
      turnKey: state.reviewKey,
      active: () => !ctx.signal?.aborted,
    })
    ensureAlive(ctx)
    if (out.status === 'ok' || out.status === 'partial') {
      state.watchCache.set(resource.id, out)
    }
    return out
  })

  register(BROWSE_TOOL_SPECS.inspect, async ctx => {
    ensureAlive(ctx)
    const { resource, bvid } = requireVideoRef(ctx)
    const mode = ctx.request.args.mode.trim()
    const { at } = ctx.request.args
    check(mode === 'detail' || mode === 'frame' || mode === 'subtitles', 'invalid_mode')
    check(at >= 0 && at <= 3600, 'invalid_timestamp')

    let raw
    if (typeof service?.inspect === 'function') {
      raw = await service.inspect({ resource, bvid, mode, at, signal: ctx.signal })
    } else if (mode === 'subtitles') {
      const state = stateFor(ctx)
      const cached = state.watchCache.get(resource.id)
      if (cached && Array.isArray(cached.subtitles)) {
        raw = { duration: cached.duration, subtitles: cached.subtitles }
      } else {
        const runWatch = requireService(service, 'watch')
        raw = await runWatch({ resource, bvid, signal: ctx.signal })
      }
    } else {
      check(false, 'service_unavailable')
    }
    ensureAlive(ctx)
    return formatInspectResult(raw, { resource, bvid, mode, at })
  })

  register(BROWSE_TOOL_SPECS.comments, async ctx => {
    ensureAlive(ctx)
    const { resource, bvid } = requireVideoRef(ctx)
    const sort = ctx.request.args.sort.trim()
    const { page } = ctx.request.args
    check(sort === 'hot' || sort === 'latest', 'invalid_sort')
    check(page >= 1 && page <= 10, 'invalid_page')
    const run = requireService(service, 'comments')
    const raw = await run({ resource, bvid, sort, page, signal: ctx.signal })
    ensureAlive(ctx)
    const normalized = normalizeComments(raw, { sort, page, limit: 20 })
    return Object.freeze({
      video: resource.id,
      ...(bvid ? { bvid } : {}),
      ...normalized,
    })
  })

  register(BROWSE_TOOL_SPECS.danmaku, async ctx => {
    ensureAlive(ctx)
    const { resource, bvid } = requireVideoRef(ctx)
    const mode = ctx.request.args.mode.trim()
    const { at } = ctx.request.args
    check(mode === 'hotspots' || mode === 'range', 'invalid_mode')
    check(at >= 0 && at <= 3600, 'invalid_timestamp')
    if (mode === 'hotspots') check(at === 0, 'invalid_timestamp')
    const run = requireService(service, 'danmaku')
    const raw = await run({ resource, bvid, mode, at, signal: ctx.signal })
    ensureAlive(ctx)
    const summary = summarizeDanmaku(raw, {
      mode,
      at,
      duration: typeof raw === 'object' && raw ? raw.duration : undefined,
    })
    return Object.freeze({
      video: resource.id,
      ...(bvid ? { bvid } : {}),
      ...summary,
    })
  })

  register(BROWSE_TOOL_SPECS.favorites, async ctx => {
    ensureAlive(ctx)
    const folder = cleanInputText(ctx.request.args.folder)
    const { page } = ctx.request.args
    check(folder.length > 0 && folder.length <= 64, 'invalid_folder')
    check(page >= 1 && page <= 10, 'invalid_page')
    const run = requireService(service, 'listFavorites')
    const raw = await run({ folder, page, signal: ctx.signal })
    ensureAlive(ctx)
    const state = stateFor(ctx)
    const items = collectVideoItems(ctx, state, extractRawList(raw), 20)
    const folders = Array.isArray(raw?.folders)
      ? Object.freeze(raw.folders.map(f => sanitizeLabel(f)).filter(Boolean).slice(0, 20))
      : Object.freeze([])
    const total = Number.isFinite(Number(raw?.total)) ? toNonNegInt(raw.total) : items.length
    const hasMore = typeof raw?.hasMore === 'boolean' ? raw.hasMore : false
    return Object.freeze({
      folder,
      folders,
      page,
      total,
      hasMore,
      items,
      sourceWarning: MATERIAL_WARNING,
    })
  })

  register(BROWSE_TOOL_SPECS.favorite, async ctx => {
    ensureAlive(ctx)
    const { resource, bvid } = requireVideoRef(ctx)
    const folder = cleanInputText(ctx.request.args.folder)
    check(folder.length > 0 && folder.length <= 64, 'invalid_folder')
    const run = requireService(service, 'favorite')
    const raw = await run({
      resource,
      bvid,
      folder,
      actionId: ctx.request.id,
      signal: ctx.signal,
    })
    ensureAlive(ctx)
    check(raw && typeof raw === 'object', 'invalid_favorite_response')
    return Object.freeze({
      video: resource.id,
      ...(bvid ? { bvid } : {}),
      folder: sanitizeText(raw.folder ?? folder, 64) || folder,
      saved: Boolean(raw.saved),
      alreadySaved: Boolean(raw.alreadySaved),
      ...(raw.receiptId ? { receiptId: sanitizeText(raw.receiptId, 64) } : {}),
    })
  })
}
