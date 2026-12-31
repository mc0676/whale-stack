import test from 'node:test'
import assert from 'node:assert/strict'
import { createRegistry } from '../../../platform-core/index.mjs'
import { createHost } from '../../../../bridge/adapters/platform-v1/host.mjs'
import { createBiliAdapter } from '../../index.mjs'
import {
  install,
  BROWSE_TOOL_SPECS,
  MATERIAL_WARNING,
  createBrowseCoreService,
  createMockBrowseService,
  framePlan,
  parseDanmakuXml,
  summarizeDanmaku,
} from '../index.mjs'

const BV1 = 'BV1J8SYzvEia'
const BV2 = 'BV1MpoXBqEWX'
const BV3 = 'BV1ab411c7mD'

function makeEvent({ id = 'evt-1', platform = 'bili', content = [], kind = 'feed' } = {}) {
  return {
    version: 1,
    platform,
    id,
    at: 1767140000000,
    type: 'content.available',
    conversation: { id: 'bili-browse-1', kind },
    sender: { id: 'actor-1', label: '测试用户' },
    content,
  }
}

function makeFixtures() {
  const spamLines = Array.from({ length: 24 }, (_, i) => ({ t: 5 + i * 0.5, text: '刷屏刷屏' }))
  const realLines = [
    { t: 12.5, text: '前排围观' },
    { t: 15.0, text: '前排围观' },
    { t: 120.2, text: '这里太帅了' },
    { t: 122.0, text: '高能名场面' },
    { t: 124.5, text: '高能名场面' },
    { t: 126.1, text: '高能名场面' },
    { t: 130.0, text: '哈哈哈' },
    { t: 240.0, text: '结尾好评' },
  ]
  return {
    videos: [
      {
        bvid: BV1,
        title: '<em class="keyword">MC</em> 圣诞小屋教程\x00',
        author: '方块匠人',
        duration: 660,
        views: 125000,
        danmaku: [...spamLines, ...realLines],
        danmakuTotal: 320,
        description: '完整搭建过程\n含材料清单',
        subtitles: [
          [0.5, '大家好今天来搭圣诞小屋'],
          [120.25, '这里是屋顶的关键收边步骤'],
          [150.0, '注意留出烟囱位置'],
          [510.25, '最后点亮壁炉完成展示'],
        ],
        viewsData: undefined,
        comments: [
          { id: 'c1', author: '路人甲', likes: 88, rcount: 2, at: 1700000100, text: '教程太细了，已三连', topReplies: [{ author: 'UP', likes: 12, text: '感谢支持' }] },
          { id: 'c2', author: '路人乙', likes: 5, rcount: 0, at: 1700000900, text: '<b>最新</b>来打卡\x07！' },
        ],
        stat: { view: 125000, like: 8000, favorite: 3400, danmaku: 320, reply: 190 },
      },
      {
        bvid: BV2,
        title: '猫猫雪地踩脚印合集',
        author: '吸猫小站',
        duration: 180,
        views: 56000,
        subtitles: [],
        danmakuXml: '<i version="1"><d p="10.5,1,25,16777215">猫猫好可爱 &amp; 暖呼呼</d><d p="14.2,1,25,16777215">好可爱</d><d p="42.0,1,25,16777215">脚印排成一串</d></i>',
        comments: [
          { id: 'c9', author: '猫奴', likes: 42, at: 1700000500, text: '看十遍都不腻' },
        ],
      },
      {
        bvid: BV3,
        title: '超长一小时半纪录片',
        author: '长片频道',
        duration: 5400,
        views: 9000,
        subtitles: [[1, '片头']],
      },
    ],
    shortLinks: {
      'https://b23.tv/FewZzPz': BV1,
    },
    favorites: {
      default: [BV2],
      tutorials: [BV1],
    },
  }
}

test('createBiliAdapter enforces namespace, scene scoping, and read-only boundary for browse plugin', async () => {
  const service = createMockBrowseService(makeFixtures())
  const adapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: service },
    policy: () => true,
  })
  try {
    // Reject installing browse plugin under another namespace (dm/social)
    assert.throws(() => createBiliAdapter({ plugins: { dm: install }, policy: () => true }), { code: 'plugin_boundary' })
    assert.throws(() => createBiliAdapter({ plugins: { social: install }, policy: () => true }), { code: 'plugin_boundary' })

    // Non-browse scenes see zero browse tools
    const dmTurn = adapter.start(makeEvent({ id: 'evt-dm' }), { turnId: 't-dm', scene: 'dm' })
    assert.deepEqual(dmTurn.snapshot().directory, [])
    dmTurn.close()

    const socialTurn = adapter.start(makeEvent({ id: 'evt-social' }), { turnId: 't-social', scene: 'social' })
    assert.deepEqual(socialTurn.snapshot().directory, [])
    socialTurn.close()

    // Browse scene exposes all read tools (not effect:'save')
    const browseTurn = adapter.start(makeEvent({ id: 'evt-browse' }), { turnId: 't-browse', scene: 'browse' })
    const browseDir = browseTurn.snapshot().directory
    assert.ok(browseDir.includes('bili.browse_feed'))
    assert.ok(browseDir.includes('bili.browse_search'))
    assert.ok(browseDir.includes('bili.browse_recommend'))
    assert.ok(browseDir.includes('bili.browse_resolve'))
    assert.ok(browseDir.includes('bili.browse_watch'))
    assert.ok(browseDir.includes('bili.browse_inspect'))
    assert.ok(browseDir.includes('bili.browse_comments'))
    assert.ok(browseDir.includes('bili.browse_danmaku'))
    assert.ok(browseDir.includes('bili.browse_favorites'))
    assert.ok(!browseDir.includes('bili.browse_favorite'))
    assert.deepEqual(browseTurn.snapshot().tools, [])
    assert.throws(() => browseTurn.whale_open(['bili.browse_favorite']), { code: 'forbidden' })
    browseTurn.close()

    // Watch scene hides feed-only tools (feed, recommend, favorites) and keeps video tools
    const watchTurn = adapter.start(
      makeEvent({
        id: 'evt-watch',
        content: [{ type: 'resource', resource: { version: 1, platform: 'bili', kind: 'video', id: BV1, label: 'MC' } }],
      }),
      { turnId: 't-watch', scene: 'watch' },
    )
    const watchDir = watchTurn.snapshot().directory
    assert.ok(!watchDir.includes('bili.browse_feed'))
    assert.ok(!watchDir.includes('bili.browse_recommend'))
    assert.ok(!watchDir.includes('bili.browse_favorites'))
    assert.ok(!watchDir.includes('bili.browse_favorite'))
    assert.deepEqual(
      watchDir.sort(),
      [
        'bili.browse_comments',
        'bili.browse_danmaku',
        'bili.browse_inspect',
        'bili.browse_resolve',
        'bili.browse_search',
        'bili.browse_watch',
      ],
    )
    watchTurn.close()
  } finally {
    adapter.dispose()
  }
})

test('selective browse workflow: search -> watch -> inspect -> comments -> danmaku without opening unused tools', async () => {
  const service = createMockBrowseService(makeFixtures())
  const adapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: service },
    policy: () => true,
  })
  try {
    const turn = adapter.start(makeEvent(), { turnId: 't-flow-1', scene: 'browse' })

    // Step 1: open only search
    turn.whale_open(['bili.browse_search'])
    assert.deepEqual(turn.snapshot().tools.map(t => t.name), ['bili.browse_search'])

    const found = await turn.call({
      version: 1,
      id: 'act-search',
      name: 'bili.browse_search',
      args: { query: 'MC', page: 1 },
    })
    assert.equal(found.items.length, 1)
    assert.equal(found.items[0].ref, BV1)
    assert.equal(found.items[0].title, 'MC 圣诞小屋教程') // HTML & control char stripped
    assert.equal(found.sourceWarning, MATERIAL_WARNING)

    // Step 2: open watch, comments, danmaku together (max batch 3)
    turn.whale_open(['bili.browse_watch', 'bili.browse_comments', 'bili.browse_danmaku'])

    const watched = await turn.call({
      version: 1,
      id: 'act-watch',
      name: 'bili.browse_watch',
      args: { video: BV1 },
    })
    assert.equal(watched.bvid, BV1)
    assert.equal(watched.subtitleStatus, 'all_available')
    assert.equal(watched.subtitleCount, 4)
    assert.equal(watched.sheetCount, 2) // 660s -> 2 overview grids via framePlan
    assert.deepEqual(watched.plan.map(s => [s.from, s.to]), framePlan(660).map(s => [s.from, s.to]))

    // Calling watch again in same turn uses per-turn cache without re-fetching service
    const watchCallsBefore = service.calls.filter(c => c.op === 'watch').length
    const watchedAgain = await turn.call({
      version: 1,
      id: 'act-watch-2',
      name: 'bili.browse_watch',
      args: { video: BV1 },
    })
    assert.equal(service.calls.filter(c => c.op === 'watch').length, watchCallsBefore)
    assert.equal(watchedAgain.subtitleCount, 4)

    // Comments (hot and latest)
    const hotComments = await turn.call({
      version: 1,
      id: 'act-comments-hot',
      name: 'bili.browse_comments',
      args: { video: BV1, sort: 'hot', page: 1 },
    })
    assert.equal(hotComments.comments[0].id, 'c1')
    assert.equal(hotComments.comments[1].text, '最新来打卡 ！') // HTML & control char stripped
    assert.equal(hotComments.sourceWarning, MATERIAL_WARNING)

    const latestComments = await turn.call({
      version: 1,
      id: 'act-comments-latest',
      name: 'bili.browse_comments',
      args: { video: BV1, sort: 'latest', page: 1 },
    })
    assert.equal(latestComments.comments[0].id, 'c2')

    // Danmaku hotspots (spam wave filtered!) and range
    const dmHot = await turn.call({
      version: 1,
      id: 'act-dm-hot',
      name: 'bili.browse_danmaku',
      args: { video: BV1, mode: 'hotspots', at: 0 },
    })
    assert.equal(dmHot.filteredSpam, 24)
    assert.equal(dmHot.validCount, 8)
    assert.equal(dmHot.peaks[0].from, 120)
    assert.equal(dmHot.peaks[0].topTexts[0].text, '高能名场面')
    assert.equal(dmHot.peaks[0].topTexts[0].count, 3)

    const dmRange = await turn.call({
      version: 1,
      id: 'act-dm-range',
      name: 'bili.browse_danmaku',
      args: { video: BV1, mode: 'range', at: 120 },
    })
    assert.equal(dmRange.from, 120)
    assert.equal(dmRange.to, 180)
    assert.equal(dmRange.items.length, 5)
    assert.equal(dmRange.items[0].clock, '02:00')

    // Step 3: open inspect for detail, frame, subtitles
    turn.whale_open(['bili.browse_inspect'])

    const detail = await turn.call({
      version: 1,
      id: 'act-detail',
      name: 'bili.browse_inspect',
      args: { video: BV1, mode: 'detail', at: 120 },
    })
    assert.equal(detail.mode, 'detail')
    assert.deepEqual(detail.times, framePlan(660, 'detail', 120)[0].times)
    assert.ok(detail.times.includes(120))

    const frame = await turn.call({
      version: 1,
      id: 'act-frame',
      name: 'bili.browse_inspect',
      args: { video: BV1, mode: 'frame', at: 120 },
    })
    assert.deepEqual(frame.times, [120])

    const subRange = await turn.call({
      version: 1,
      id: 'act-sub',
      name: 'bili.browse_inspect',
      args: { video: BV1, mode: 'subtitles', at: 120 },
    })
    assert.equal(subRange.status, 'ok')
    assert.equal(subRange.from, 120)
    assert.match(subRange.excerpt, /120\.25 这里是屋顶的关键收边步骤/)

    const subEmpty = await turn.call({
      version: 1,
      id: 'act-sub-empty',
      name: 'bili.browse_inspect',
      args: { video: BV1, mode: 'subtitles', at: 300 },
    })
    assert.equal(subEmpty.status, 'empty')
    assert.equal(subEmpty.error, 'no_subtitles_in_range')

    const outOfRange = await turn.call({
      version: 1,
      id: 'act-bad-ts',
      name: 'bili.browse_inspect',
      args: { video: BV1, mode: 'frame', at: 660 },
    })
    assert.equal(outOfRange.status, 'error')
    assert.equal(outOfRange.error, 'invalid_timestamp')

    turn.close()
  } finally {
    adapter.dispose()
  }
})

test('recommend, favorites read, XML danmaku parsing, and duration_limit reuse video core', async () => {
  const service = createMockBrowseService(makeFixtures())
  const adapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: service },
    policy: () => true,
  })
  try {
    const turn = adapter.start(makeEvent({ id: 'evt-rec' }), { turnId: 't-rec', scene: 'browse' })
    turn.whale_open(['bili.browse_recommend', 'bili.browse_favorites', 'bili.browse_danmaku'])

    const rec = await turn.call({
      version: 1,
      id: 'act-rec',
      name: 'bili.browse_recommend',
      args: { page: 1, limit: 3 },
    })
    assert.equal(rec.items.length, 3)

    // Favorites list remembers BV2 again in same turn without resource_conflict
    const favs = await turn.call({
      version: 1,
      id: 'act-favs',
      name: 'bili.browse_favorites',
      args: { folder: 'default', page: 1 },
    })
    assert.deepEqual(favs.folders, ['default', 'tutorials'])
    assert.equal(favs.items[0].ref, BV2)

    // XML danmaku decoded & summarized cleanly
    const dm = await turn.call({
      version: 1,
      id: 'act-xml-dm',
      name: 'bili.browse_danmaku',
      args: { video: BV2, mode: 'hotspots', at: 0 },
    })
    assert.equal(dm.validCount, 3)
    assert.ok(dm.peaks[0].topTexts.some(x => x.text === '猫猫好可爱 & 暖呼呼'))

    // Over-3600s video cleanly reports duration_limit from framePlan
    turn.whale_open(['bili.browse_watch'])
    const tooLong = await turn.call({
      version: 1,
      id: 'act-too-long',
      name: 'bili.browse_watch',
      args: { video: BV3 },
    })
    assert.equal(tooLong.status, 'error')
    assert.equal(tooLong.error, 'duration_limit')

    turn.close()
  } finally {
    adapter.dispose()
  }
})

test('watch reuses createVideoReview once per turn and never leaks /tmp paths', async () => {
  let visionBatches = 0
  const visionTools = {
    async execute({ calls, signal }) {
      visionBatches += 1
      assert.ok(signal)
      assert.equal(calls.length, 2)
      return {
        results: calls.map((c, idx) => ({
          callId: c.id,
          result: {
            isError: idx === 1,
            content: [{ type: 'text', text: `grid-${idx} 画面描述` }],
          },
        })),
      }
    },
  }
  const coreService = createBrowseCoreService({
    visionTools,
    async watch() {
      return {
        title: '九宫格测试',
        author: '测试UP',
        duration: 660,
        subtitles: [[1, '字幕一']],
        sheets: framePlan(660).map((s, i) => ({
          ...s,
          image: `/tmp/whale-bili-Test123/overview-0-${i}.jpg`,
        })),
      }
    },
  })
  const adapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: coreService },
    policy: () => true,
  })
  try {
    const turn = adapter.start(
      makeEvent({
        content: [{ type: 'resource', resource: { version: 1, platform: 'bili', kind: 'video', id: BV1, label: '测试' } }],
      }),
      { turnId: 't-review', scene: 'watch' },
    )
    turn.whale_open(['bili.browse_watch'])
    const out = await turn.call({
      version: 1,
      id: 'act-rev-1',
      name: 'bili.browse_watch',
      args: { video: BV1 },
    })
    assert.equal(visionBatches, 1)
    assert.equal(out.sheetCount, 2)
    assert.equal(out.sheetsRead, 1)
    assert.equal(out.status, 'partial')
    assert.equal(out.views[0].description, 'grid-0 画面描述')
    assert.equal(out.views[1].error, 'sheet_not_read')
    assert.ok(!JSON.stringify(out).includes('/tmp/'))
    turn.close()
  } finally {
    adapter.dispose()
  }
})

test('resolve handles BV, bilibili URL, injected b23 redirect, and rejects unsafe inputs offline', async () => {
  const fetchCalls = []
  const coreService = createBrowseCoreService({
    fetchImpl: async url => {
      fetchCalls.push(url)
      if (url === 'https://b23.tv/Good123') {
        return { headers: new Headers({ location: `https://www.bilibili.com/video/${BV1}?from=test` }) }
      }
      return { headers: new Headers({ location: `https://evil.example/video/${BV1}` }) }
    },
  })
  const adapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: coreService },
    policy: () => true,
  })
  try {
    const turn = adapter.start(makeEvent(), { turnId: 't-resolve', scene: 'watch' })
    turn.whale_open(['bili.browse_resolve'])

    const r1 = await turn.call({
      version: 1,
      id: 'res-1',
      name: 'bili.browse_resolve',
      args: { input: `https://www.bilibili.com/video/${BV2}?p=1` },
    })
    assert.equal(r1.ref, BV2)
    assert.equal(fetchCalls.length, 0)

    const r2 = await turn.call({
      version: 1,
      id: 'res-2',
      name: 'bili.browse_resolve',
      args: { input: 'https://b23.tv/Good123' },
    })
    assert.equal(r2.ref, BV1)
    assert.equal(fetchCalls.length, 1)

    await assert.rejects(
      turn.call({
        version: 1,
        id: 'res-bad-redirect',
        name: 'bili.browse_resolve',
        args: { input: 'https://b23.tv/Evil123' },
      }),
      { code: 'invalid_video_input' },
    )

    await assert.rejects(
      turn.call({
        version: 1,
        id: 'res-bad-url',
        name: 'bili.browse_resolve',
        args: { input: 'https://example.org/video/BV1J8SYzvEia' },
      }),
      { code: 'invalid_video_input' },
    )
    turn.close()
  } finally {
    adapter.dispose()
  }
})

test('favorite (effect: save) is blocked by read-only adapter and works under explicit save policy with idempotency', async () => {
  const service = createMockBrowseService(makeFixtures())
  const registry = createRegistry()
  install({ register: registry.register, service })
  const host = createHost(registry)
  try {
    let allowSave = true
    const turn = host.start(
      makeEvent({
        content: [{ type: 'resource', resource: { version: 1, platform: 'bili', kind: 'video', id: BV1, label: 'MC' } }],
      }),
      {
        turnId: 't-save',
        scene: 'watch',
        authorize: ctx => (ctx.def.effect === 'save' ? allowSave : true),
      },
    )
    assert.ok(turn.snapshot().directory.includes('bili.browse_favorite'))
    turn.whale_open(['bili.browse_favorite'])

    const saved = await turn.call({
      version: 1,
      id: 'act-fav-1',
      name: 'bili.browse_favorite',
      args: { video: BV1, folder: 'watch-later' },
    })
    assert.equal(saved.saved, true)
    assert.equal(saved.alreadySaved, false)
    assert.equal(saved.folder, 'watch-later')
    assert.equal(saved.receiptId, 'fav-act-fav-1')
    assert.deepEqual(service.saved.get('watch-later'), [BV1])

    const savedAgain = await turn.call({
      version: 1,
      id: 'act-fav-2',
      name: 'bili.browse_favorite',
      args: { video: BV1, folder: 'watch-later' },
    })
    assert.equal(savedAgain.alreadySaved, true)

    // Policy revocation mid-turn evicts tool from host directory and blocks call
    allowSave = false
    assert.ok(!turn.snapshot().directory.includes('bili.browse_favorite'))
    await assert.rejects(
      turn.call({
        version: 1,
        id: 'act-fav-3',
        name: 'bili.browse_favorite',
        args: { video: BV1, folder: 'default' },
      }),
      { code: 'not_open' },
    )
    turn.close()
  } finally {
    host.dispose()
  }
})

test('watch processing state is not cached, inspect subtitles reuses watch cache, and invalid modes/sorts fail closed', async () => {
  let watchCalls = 0
  const svc = createBrowseCoreService({
    async watch() {
      watchCalls += 1
      if (watchCalls === 1) return { status: 'processing', next: '稍后再试' }
      return {
        title: '分段测试',
        author: '作者',
        duration: 300,
        subtitles: [
          [10, '开场白'],
          [65, '第二分钟重点'],
        ],
      }
    },
    async comments() { return { comments: [] } },
    async danmaku() { return { items: [] } },
  })
  const adapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: svc },
    policy: () => true,
  })
  try {
    const turn = adapter.start(
      makeEvent({
        content: [{ type: 'resource', resource: { version: 1, platform: 'bili', kind: 'video', id: BV1, label: '分段' } }],
      }),
      { turnId: 't-proc', scene: 'watch' },
    )
    turn.whale_open(['bili.browse_watch', 'bili.browse_inspect', 'bili.browse_danmaku'])

    const first = await turn.call({ version: 1, id: 'p-1', name: 'bili.browse_watch', args: { video: BV1 } })
    assert.equal(first.status, 'processing')

    const second = await turn.call({ version: 1, id: 'p-2', name: 'bili.browse_watch', args: { video: BV1 } })
    assert.equal(watchCalls, 2)
    assert.equal(second.subtitleCount, 2)

    // Without service.inspect, mode:'subtitles' falls back to cached watch subtitles; detail/frame fail closed
    const sub = await turn.call({ version: 1, id: 'p-3', name: 'bili.browse_inspect', args: { video: BV1, mode: 'subtitles', at: 60 } })
    assert.equal(sub.status, 'ok')
    assert.match(sub.excerpt, /65 第二分钟重点/)
    assert.equal(watchCalls, 2)

    await assert.rejects(
      turn.call({ version: 1, id: 'p-4', name: 'bili.browse_inspect', args: { video: BV1, mode: 'frame', at: 60 } }),
      { code: 'service_unavailable' },
    )
    await assert.rejects(
      turn.call({ version: 1, id: 'p-5', name: 'bili.browse_inspect', args: { video: BV1, mode: 'overview', at: 0 } }),
      { code: 'invalid_mode' },
    )
    await assert.rejects(
      turn.call({ version: 1, id: 'p-6', name: 'bili.browse_danmaku', args: { video: BV1, mode: 'hotspots', at: 30 } }),
      { code: 'invalid_timestamp' },
    )
    await assert.rejects(
      turn.call({ version: 1, id: 'p-7', name: 'bili.browse_danmaku', args: { video: BV1, mode: 'raw', at: 0 } }),
      { code: 'invalid_mode' },
    )

    turn.whale_open(['bili.browse_comments'])
    await assert.rejects(
      turn.call({ version: 1, id: 'p-8', name: 'bili.browse_comments', args: { video: BV1, sort: 'random', page: 1 } }),
      { code: 'invalid_sort' },
    )
    turn.close()
  } finally {
    adapter.dispose()
  }
})

test('resource isolation, non-bili/non-video rejection, missing service fail-closed, and abort cancellation', async () => {
  // 1. Missing service registers cleanly and fails closed on invocation
  const emptyAdapter = createBiliAdapter({
    plugins: { browse: install },
    services: {},
    policy: () => true,
  })
  try {
    const t0 = emptyAdapter.start(makeEvent(), { turnId: 't-empty', scene: 'browse' })
    t0.whale_open(['bili.browse_search', 'bili.browse_resolve'])
    await assert.rejects(
      t0.call({ version: 1, id: 'a-empty-1', name: 'bili.browse_search', args: { query: 'test', page: 1 } }),
      { code: 'service_unavailable' },
    )
    // Direct BV works offline even with no service, while b23 fails closed without touching live network
    const direct = await t0.call({ version: 1, id: 'a-empty-2', name: 'bili.browse_resolve', args: { input: BV1 } })
    assert.equal(direct.ref, BV1)
    await assert.rejects(
      t0.call({ version: 1, id: 'a-empty-3', name: 'bili.browse_resolve', args: { input: 'https://b23.tv/NoNet1' } }),
      { code: 'service_unavailable' },
    )
    t0.close()
  } finally {
    emptyAdapter.dispose()
  }

  // 2. Non-bili or non-video resources rejected; cross-turn refs isolated; invalid inputs rejected
  const service = createMockBrowseService(makeFixtures())
  const adapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: service },
    policy: () => true,
  })
  try {
    const tBadRes = adapter.start(
      makeEvent({
        content: [
          { type: 'resource', resource: { version: 1, platform: 'qq', kind: 'video', id: 'qq-vid-1', label: 'QQ视频' } },
          { type: 'resource', resource: { version: 1, platform: 'bili', kind: 'user', id: 'uid-99', label: '用户' } },
        ],
      }),
      { turnId: 't-bad-res', scene: 'watch' },
    )
    tBadRes.whale_open(['bili.browse_watch', 'bili.browse_comments', 'bili.browse_search'])
    await assert.rejects(
      tBadRes.call({ version: 1, id: 'bad-1', name: 'bili.browse_watch', args: { video: 'qq-vid-1' } }),
      { code: 'invalid_video_resource' },
    )
    await assert.rejects(
      tBadRes.call({ version: 1, id: 'bad-2', name: 'bili.browse_comments', args: { video: 'uid-99', sort: 'hot', page: 1 } }),
      { code: 'invalid_video_resource' },
    )
    await assert.rejects(
      tBadRes.call({ version: 1, id: 'bad-3', name: 'bili.browse_search', args: { query: '--flag', page: 1 } }),
      { code: 'invalid_query' },
    )
    await assert.rejects(
      tBadRes.call({ version: 1, id: 'bad-4', name: 'bili.browse_search', args: { query: 'MC', page: 0 } }),
      { code: 'invalid_page' },
    )
    // Turn 1 remembers BV1 via search; Turn 2 cannot use BV1 without discovering/binding it
    await tBadRes.call({ version: 1, id: 'ok-search', name: 'bili.browse_search', args: { query: 'MC', page: 1 } })
    const tIsolated = adapter.start(makeEvent({ id: 'evt-iso' }), { turnId: 't-iso', scene: 'watch' })
    tIsolated.whale_open(['bili.browse_watch'])
    await assert.rejects(
      tIsolated.call({ version: 1, id: 'iso-1', name: 'bili.browse_watch', args: { video: BV1 } }),
      { code: 'unknown_resource' },
    )
    tBadRes.close()
    tIsolated.close()
  } finally {
    adapter.dispose()
  }

  // 3. In-flight abort when host disposes
  let releaseSearch
  let seenSignal
  const slowAdapter = createBiliAdapter({
    plugins: { browse: install },
    services: {
      browse: {
        search: ({ signal }) => new Promise(resolve => {
          seenSignal = signal
          releaseSearch = () => resolve({ items: [{ bvid: BV1, title: 'x' }] })
        }),
      },
    },
    policy: () => true,
  })
  const tSlow = slowAdapter.start(makeEvent(), { turnId: 't-slow', scene: 'browse' })
  tSlow.whale_open(['bili.browse_search'])
  const inflight = tSlow.call({ version: 1, id: 'slow-1', name: 'bili.browse_search', args: { query: 'MC', page: 1 } })
  slowAdapter.dispose()
  assert.equal(seenSignal.aborted, true)
  releaseSearch()
  await assert.rejects(inflight, { code: 'closed' })
})

test('pre-bound video in source.content does not conflict when rediscovered by search, while non-video conflicts still throw', async () => {
  const service = createMockBrowseService(makeFixtures())
  const adapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: service },
    policy: () => true,
  })
  try {
    // Pre-bound video with a different label
    const tOk = adapter.start(
      makeEvent({
        content: [{ type: 'resource', resource: { version: 1, platform: 'bili', kind: 'video', id: BV1, label: '原始标题' } }],
      }),
      { turnId: 't-prebound', scene: 'browse' },
    )
    tOk.whale_open(['bili.browse_search'])
    const found = await tOk.call({ version: 1, id: 'pre-1', name: 'bili.browse_search', args: { query: 'MC', page: 1 } })
    assert.equal(found.items[0].ref, BV1)
    tOk.close()

    // Pre-bound non-video resource colliding with BV1 ID still triggers resource_conflict
    const tConflict = adapter.start(
      makeEvent({
        content: [{ type: 'resource', resource: { version: 1, platform: 'bili', kind: 'user', id: BV1, label: '伪造用户' } }],
      }),
      { turnId: 't-conflict', scene: 'browse' },
    )
    tConflict.whale_open(['bili.browse_search'])
    await assert.rejects(
      tConflict.call({ version: 1, id: 'conf-1', name: 'bili.browse_search', args: { query: 'MC', page: 1 } }),
      { code: 'resource_conflict' },
    )
    tConflict.close()
  } finally {
    adapter.dispose()
  }
})

test('bili.browse_feed accepts empty args, invokes service.feed, handles empty payloads, and binds refs for follow-up tools', async () => {
  // 1. Empty payloads across all common shapes return clean empty feed without remembering invalid items
  for (const [idx, emptyPayload] of [[], {}, { items: [] }, null, undefined].entries()) {
    let feedCalls = 0
    const emptyAdapter = createBiliAdapter({
      plugins: { browse: install },
      services: {
        browse: {
          async feed({ signal }) {
            feedCalls += 1
            assert.ok(signal)
            return emptyPayload
          },
        },
      },
      policy: () => true,
    })
    try {
      const turn = emptyAdapter.start(makeEvent({ id: `evt-empty-feed-${idx}` }), { turnId: `t-ef-${idx}`, scene: 'browse' })
      turn.whale_open(['bili.browse_feed', 'bili.browse_watch'])
      const out = await turn.call({
        version: 1,
        id: `act-ef-${idx}`,
        name: 'bili.browse_feed',
        args: {},
      })
      assert.equal(feedCalls, 1)
      assert.equal(out.total, 0)
      assert.equal(out.hasMore, false)
      assert.deepEqual(out.items, [])
      assert.equal(out.sourceWarning, MATERIAL_WARNING)
      // No ref was created from empty feed
      await assert.rejects(
        turn.call({ version: 1, id: `act-ef-watch-${idx}`, name: 'bili.browse_watch', args: { video: BV1 } }),
        { code: 'unknown_resource' },
      )
      turn.close()
    } finally {
      emptyAdapter.dispose()
    }
  }

  // 2. Plain mock service: feed returns both BV item, symbolic token id item, and invalid entries (skipped)
  const mockCalls = []
  const plainAdapter = createBiliAdapter({
    plugins: { browse: install },
    services: {
      browse: {
        async feed() {
          mockCalls.push('feed')
          return {
            items: [
              { bvid: BV1, title: '<em>首页推荐</em>视频' },
              { id: 'mock-vid-1', title: '普通模拟视频', duration: 120 },
              { url: 'https://evil.example/video/BV1J8SYzvEia', title: '非法外链应忽略' },
              { platform: 'qq', kind: 'video', id: 'qq-1', title: '跨平台应忽略' },
            ],
          }
        },
        async watch({ resource, bvid }) {
          mockCalls.push(`watch:${resource.id}:${bvid ?? 'none'}`)
          return { title: resource.label, duration: 120, subtitles: [[5, '模拟字幕']] }
        },
        async comments({ resource }) {
          mockCalls.push(`comments:${resource.id}`)
          return { comments: [{ id: 'cm-1', author: '观众', likes: 3, text: '好看' }] }
        },
      },
    },
    policy: () => true,
  })
  try {
    const turn = plainAdapter.start(makeEvent({ id: 'evt-feed-flow' }), { turnId: 't-feed-1', scene: 'browse' })
    turn.whale_open(['bili.browse_feed', 'bili.browse_watch', 'bili.browse_comments'])

    const feedOut = await turn.call({
      version: 1,
      id: 'act-feed-1',
      name: 'bili.browse_feed',
      args: {},
    })
    assert.equal(feedOut.items.length, 2)
    assert.equal(feedOut.items[0].ref, BV1)
    assert.equal(feedOut.items[0].title, '首页推荐视频')
    assert.equal(feedOut.items[1].ref, 'mock-vid-1')
    assert.equal(feedOut.items[1].bvid, undefined)

    // Both BV ref and symbolic token ref from feed can be watched / commented in the same turn
    const w1 = await turn.call({ version: 1, id: 'act-fw-1', name: 'bili.browse_watch', args: { video: BV1 } })
    assert.equal(w1.bvid, BV1)
    const w2 = await turn.call({ version: 1, id: 'act-fw-2', name: 'bili.browse_watch', args: { video: 'mock-vid-1' } })
    assert.equal(w2.video, 'mock-vid-1')
    assert.equal(w2.subtitleCount, 1)
    const c2 = await turn.call({ version: 1, id: 'act-fc-2', name: 'bili.browse_comments', args: { video: 'mock-vid-1', sort: 'hot', page: 1 } })
    assert.equal(c2.comments[0].text, '好看')
    assert.deepEqual(mockCalls, ['feed', `watch:${BV1}:${BV1}`, 'watch:mock-vid-1:none', 'comments:mock-vid-1'])

    // Cross-turn isolation: feed refs from turn 1 are unavailable in turn 2
    const turn2 = plainAdapter.start(makeEvent({ id: 'evt-feed-iso' }), { turnId: 't-feed-2', scene: 'browse' })
    turn2.whale_open(['bili.browse_watch'])
    await assert.rejects(
      turn2.call({ version: 1, id: 'act-fw-iso', name: 'bili.browse_watch', args: { video: 'mock-vid-1' } }),
      { code: 'unknown_resource' },
    )
    turn.close()
    turn2.close()
  } finally {
    plainAdapter.dispose()
  }

  // 3. MockBrowseService supports both empty-args feed and paginated recommend together; missing feed fails closed
  const svc = createMockBrowseService(makeFixtures())
  const fullAdapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: svc },
    policy: () => true,
  })
  try {
    const turn = fullAdapter.start(makeEvent({ id: 'evt-feed-rec' }), { turnId: 't-feed-rec', scene: 'browse' })
    turn.whale_open(['bili.browse_feed', 'bili.browse_recommend'])
    const f = await turn.call({ version: 1, id: 'fr-1', name: 'bili.browse_feed', args: {} })
    const r = await turn.call({ version: 1, id: 'fr-2', name: 'bili.browse_recommend', args: { page: 1, limit: 2 } })
    assert.equal(f.items.length, 3)
    assert.equal(r.items.length, 2)
    assert.equal(svc.calls.filter(c => c.op === 'feed').length, 1)
    assert.equal(svc.calls.filter(c => c.op === 'recommend').length, 1)
    turn.close()
  } finally {
    fullAdapter.dispose()
  }

  const missingFeedAdapter = createBiliAdapter({
    plugins: { browse: install },
    services: { browse: {} },
    policy: () => true,
  })
  try {
    const turn = missingFeedAdapter.start(makeEvent({ id: 'evt-no-feed' }), { turnId: 't-no-feed', scene: 'browse' })
    turn.whale_open(['bili.browse_feed'])
    await assert.rejects(
      turn.call({ version: 1, id: 'nf-1', name: 'bili.browse_feed', args: {} }),
      { code: 'service_unavailable' },
    )
    turn.close()
  } finally {
    missingFeedAdapter.dispose()
  }
})

test('standalone danmaku parser and specs metadata sanity', () => {
  const parsed = parseDanmakuXml('<d p="1.5,1">A &lt; B</d><d p="bad">skip</d><d p="2.0,1">  </d>')
  assert.deepEqual(parsed, [{ t: 1.5, text: 'A < B' }])
  const emptySummary = summarizeDanmaku([], { mode: 'hotspots' })
  assert.equal(emptySummary.validCount, 0)
  assert.deepEqual(emptySummary.peaks, [])
  assert.equal(Object.keys(BROWSE_TOOL_SPECS).length, 10)
  assert.deepEqual(BROWSE_TOOL_SPECS.feed.params, {})
  assert.deepEqual(BROWSE_TOOL_SPECS.feed.scenes, ['browse'])
})
