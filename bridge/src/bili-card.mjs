import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
const CRED_PATH = process.env.BILI_CRED_PATH || path.join(os.homedir(), '.bili-ai', 'credentials.json')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
function loadBiliAuth() {
  try {
    const c = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'))
    return {
      cookie: `SESSDATA=${c.sessdata}; bili_jct=${c.bili_jct}; buvid3=${c.buvid3}`,
      buvid3: String(c.buvid3 || ''),
    }
  } catch {
    return { cookie: '', buvid3: '' }
  }
}

function biliCookie() {
  return loadBiliAuth().cookie
}

async function resolveBvid(input) {
  const raw = String(input || '').trim()
  const bv = raw.match(/BV[0-9A-Za-z]{10}/)
  if (bv) return bv[0]
  const av = raw.match(/av(\d+)/i)
  if (av) return 'av' + av[1]
  const short = raw.match(/https?:\/\/b23\.tv\/[0-9A-Za-z]+/)
  if (!short) throw new Error('认不出这个链接：' + raw)
  const r = await fetch(short[0], { signal: AbortSignal.timeout(5000), redirect: 'manual', headers: { 'user-agent': UA } })
  const loc = r.headers.get('location') || ''
  const m = loc.match(/BV[0-9A-Za-z]{10}/)
  if (!m) throw new Error('短链没跳到位：' + loc)
  return m[0]
}

function fmtDur(sec) {
  const s = Number(sec) || 0
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = s % 60
  return h > 0 ? `${h}小时${m}分` : `${m}分${ss}秒`
}

function fmtCount(n) {
  const v = Number(n) || 0
  if (v >= 1e8) return (v / 1e8).toFixed(1).replace(/\.0$/, '') + '亿'
  if (v >= 1e4) return (v / 1e4).toFixed(1).replace(/\.0$/, '') + '万'
  return String(v)
}

async function fetchVideo(bvid) {
  const url = bvid.startsWith('av')
    ? `https://api.bilibili.com/x/web-interface/view?aid=${bvid.slice(2)}`
    : `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`
  const r = await fetch(url, { signal: AbortSignal.timeout(6000),
    headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: biliCookie() },
  })
  const j = await r.json()
  if (j.code !== 0) throw new Error(`B站接口回 ${j.code}：${j.message || ''}（cookie 过期了？）`)
  return j.data
}

async function fetchShareClick(aid, bvid) {
  const { cookie, buvid3 } = loadBiliAuth()
  try {
    const body = new URLSearchParams({
      build: '7710300',
      buvid: buvid3,
      oid: String(aid),
      platform: 'android',
      share_channel: 'QQ',
      share_id: 'main.ugc-video-detail.0.0.pv',
      share_mode: '7',
    })
    const r = await fetch('https://api.bilibili.com/x/share/click', {
      method: 'POST',
      headers: {
        'user-agent': UA,
        cookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    })
    const j = await r.json()
    if (j?.code === 0 && j.data) return j.data
  } catch {
    // 短链接口异常时走兜底拼接
  }
  return null
}

function encodeVarint(num) {
  let n = BigInt(num)
  const out = []
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n))
    n >>= 7n
  }
  out.push(Number(n))
  return Buffer.from(out)
}

function pbEncode(fields) {
  const chunks = []
  for (const key of Object.keys(fields).map(Number).sort((a, b) => a - b)) {
    const val = fields[key]
    if (val === undefined || val === null || val === '') continue
    if (Buffer.isBuffer(val)) {
      chunks.push(encodeVarint((key << 3) | 2), encodeVarint(val.length), val)
    } else if (typeof val === 'string') {
      const b = Buffer.from(val, 'utf8')
      chunks.push(encodeVarint((key << 3) | 2), encodeVarint(b.length), b)
    } else if (typeof val === 'object') {
      const b = pbEncode(val)
      chunks.push(encodeVarint((key << 3) | 2), encodeVarint(b.length), b)
    } else if (typeof val === 'number' || typeof val === 'bigint') {
      chunks.push(encodeVarint((key << 3) | 0), encodeVarint(val))
    }
  }
  return Buffer.concat(chunks)
}

function readVarint(buf, offset) {
  let val = 0n
  let shift = 0n
  let i = offset
  while (i < buf.length) {
    const b = buf[i++]
    val |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return [val, i]
    shift += 7n
  }
  throw new Error('protobuf varint truncated')
}

function pbDecode(buf) {
  const out = {}
  let i = 0
  while (i < buf.length) {
    const [tag, next] = readVarint(buf, i)
    i = next
    const fn = Number(tag >> 3n)
    const wt = Number(tag & 7n)
    if (wt === 0) {
      const [v, after] = readVarint(buf, i)
      out[fn] = Number(v)
      i = after
    } else if (wt === 2) {
      const [len, after] = readVarint(buf, i)
      const n = Number(len)
      out[fn] = buf.subarray(after, after + n)
      i = after + n
    } else if (wt === 5) {
      out[fn] = buf.subarray(i, i + 4)
      i += 4
    } else if (wt === 1) {
      out[fn] = buf.subarray(i, i + 8)
      i += 8
    } else {
      break
    }
  }
  return out
}

async function requestSignedBiliCard(onebot, { title, pic, programPath, qqdocurl }) {
  const inner = pbEncode({
    2: '1109937557',
    3: '哔哩哔哩',
    4: title,
    5: Date.now(),
    6: 1,
    7: 1,
    8: 0,
    9: pic,
    11: programPath,
    12: 'https://open.gtimg.cn/open/app_icon/00/95/17/76/100951776_100_m.png',
    13: 3, // verType = 3（正式版），缺省为 0 会触发「小程序已下架」
    15: 'cfc5f7b05b44b5956502edaecf9d2240',
    16: 0,
    17: qqdocurl,
  })
  const outer = pbEncode({
    2: 'V1_PC_MINISDK_99.99.99_1_APP_A',
    4: inner,
  })
  const hexOut = await onebot('send_packet', {
    cmd: 'LightAppSvc.mini_app_share.AdaptShareInfo',
    data: outer.toString('hex'),
    rsp: true,
  })
  if (typeof hexOut !== 'string' || !hexOut) {
    throw new Error('AdaptShareInfo 返回空包')
  }
  const dec = pbDecode(Buffer.from(hexOut, 'hex'))
  const respBody = Buffer.isBuffer(dec[4]) ? pbDecode(dec[4]) : {}
  let parsed = null
  for (const val of Object.values(respBody)) {
    if (Buffer.isBuffer(val) && val.length > 2 && val[0] === 0x7b) {
      parsed = JSON.parse(val.toString('utf8'))
      break
    }
  }
  if (!parsed?.appName || !parsed?.metaData?.detail_1?.qqdocurl) {
    throw new Error('AdaptShareInfo 响应缺少卡片或 qqdocurl')
  }
  return {
    ver: parsed.ver,
    prompt: parsed.prompt,
    config: parsed.config,
    app: parsed.appName,
    view: parsed.appView,
    meta: parsed.metaData,
    miniappShareOrigin: 3,
    miniappOpenRefer: '10002',
  }
}

async function fetchCoverSegment(picUrl) {
  try {
    const r = await fetch(picUrl, {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(10_000),
    })
    if (r.ok) {
      const buf = Buffer.from(await r.arrayBuffer())
      if (buf.length > 0) {
        return {
          segment: { type: 'image', data: { file: `base64://${buf.toString('base64')}` } },
          coverBytes: buf.length,
          mode: 'base64',
        }
      }
    }
  } catch {
    // 封面抓取失败时降级传原 URL
  }
  return {
    segment: picUrl ? { type: 'image', data: { file: picUrl } } : null,
    coverBytes: 0,
    mode: picUrl ? 'url-fallback' : 'none',
  }
}

export async function buildVideoCard(video, onebot) {
  const bvid = await resolveBvid(video)
  const v = await fetchVideo(bvid)
  const share = await fetchShareClick(v.aid, v.bvid)
  const title = String(share?.title || v.title || '')
  const desc = `${v.owner?.name || '未知'} · ${fmtDur(v.duration)} · ${fmtCount(v.stat?.view)}播放`
  const picRaw = share?.picture || v.pic || ''
  const pic = picRaw ? `https://${String(picRaw).replace(/^https?:\/\//, '')}` : ''
  const qqdocurl = String(share?.link || `https://www.bilibili.com/video/${v.bvid}${v.pages?.length > 1 ? '?p=1' : ''}`)
  const programPath = String(share?.program_path || `pages/video/video?bvid=${v.bvid}`)

  let card = null
  let segments = []
  let cover = { mode: 'none', coverBytes: 0, segment: null }

  try {
    card = await requestSignedBiliCard(onebot, { title, pic, programPath, qqdocurl })
    segments.push({ type: 'json', data: { data: JSON.stringify(card) } })
  } catch (err) {
    cover = await fetchCoverSegment(pic)
    if (cover.segment) segments.push(cover.segment)
    segments.push({
      type: 'text',
      data: { text: `《${title}》\nUP：${desc}\n${qqdocurl}` },
    })
  }
  return segments
}
