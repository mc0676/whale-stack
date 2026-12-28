// 私信监听 —— 主人 + （可选）其他人（支持多条未读正序拉取与异常降级）
//
// 用法:
//   node dm-await.mjs --baseline          把当前状态记为"已读"，从现在起只认新消息
//   node dm-await.mjs --once [--json]     轮询一次（命中打印 DM_HIT / OTHER_DM）
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../lib/config.mjs'
import { fetchSessionMessages, parseDmContent } from '../lib/dm-fetch.mjs'

const argv = process.argv.slice(2)
const opt = {}
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith('--')) {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) opt[argv[i].slice(2)] = true
    else { opt[argv[i].slice(2)] = v; i += 1 }
  }
}
const BASE = !!opt.baseline
const ONCE = !!opt.once || BASE
const JSONOUT = !!opt.json

const U = process.env.USERPROFILE || process.env.HOME || '/'
const STATE = process.env.WHALE_DM_CURSOR || path.join(U, '.bili-ai', 'dm-await-state.json')
const c = JSON.parse(fs.readFileSync(path.join(U, '.bili-ai', 'credentials.json'), 'utf8'))
const cfg = config()
const OWNER = String(cfg.owner?.mid ?? '').trim()
const OWNER_NAME = String(cfg.owner?.name ?? '主人')
const OTHERS_ON = cfg.listen?.dmOthers === true
const SELF = String(cfg.self?.mid ?? '').trim()
if (!OWNER) { console.error('✗ 配置里 owner.mid 为空'); process.exit(2) }

const H = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  referer: 'https://www.bilibili.com/',
  cookie: `SESSDATA=${c.sessdata}; bili_jct=${c.bili_jct}; buvid3=${c.buvid3}`,
}
const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return {} } }
const saveState = (o) => {
  fs.mkdirSync(path.dirname(STATE), { recursive: true })
  fs.writeFileSync(STATE, JSON.stringify(o, null, 2) + '\n')
}

async function poll(state) {
  const u = 'https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions?session_type=1&group_id=0&count=50&mobi_app=web'
  const r = await fetch(u, { headers: H })
  const j = await r.json().catch(() => ({}))
  if (j.code !== 0) return { ok: false, why: `get_sessions code=${j.code} ${j.message ?? ''}` }
  const list = j.data?.session_list ?? []
  const mine = list.find((s) => String(s.talker_id) === OWNER)
  const seen = state.seen ?? {}
  const seenSeqno = state.seenSeqno ?? {}
  const others = []
  for (const s of list) {
    const mid = String(s.talker_id)
    if (mid === OWNER) continue
    if (!OTHERS_ON) continue
    const last = s.last_msg ?? {}
    const ts = Number(last.timestamp ?? 0)
    const seqno = Number(last.msg_seqno ?? 0)
    if (SELF && String(last.sender_uid ?? '') === SELF) continue
    if (ts > Number(seen[mid] ?? 0) || (seqno > 0 && seqno > Number(seenSeqno[mid] ?? 0)) || Number(s.unread_count ?? 0) > 0) {
      const name = (s.members ?? []).find((x) => String(x.mid) === mid)?.name ?? mid
      others.push({ mid, name, ts, seqno, text: parseDmContent(last.content), unread: Number(s.unread_count ?? 0), rawLast: last })
    }
  }
  if (!mine) return { ok: true, hit: false, why: '没找到主人的会话', others }
  const last = mine.last_msg ?? {}
  const ts = Number(last.timestamp ?? 0)
  const seqno = Number(last.msg_seqno ?? 0)
  const text = parseDmContent(last.content)
  const sender = Number(last.sender_uid ?? 0)
  const fromOwner = String(sender) === OWNER
  return { ok: true, ts, seqno, text, fromOwner, unread: Number(mine.unread_count ?? 0), rawLast: last, others }
}

if (BASE) {
  const st0 = loadState()
  const r = await poll(st0)
  if (!r.ok) { console.error(`✗ ${r.why}`); process.exit(3) }
  const seen = { ...(st0.seen ?? {}) }
  const seenSeqno = { ...(st0.seenSeqno ?? {}) }
  for (const o of r.others ?? []) {
    seen[o.mid] = o.ts
    if (o.seqno > 0) seenSeqno[o.mid] = o.seqno
  }
  saveState({
    lastSeen: r.ts || 0,
    ...(r.seqno > 0 ? { lastSeqno: r.seqno } : {}),
    seen,
    seenSeqno,
    at: new Date().toISOString(),
  })
  console.log(`已把当前私信状态标记为已读（lastSeen=${r.ts}，其他人 ${Object.keys(seen).length} 个会话）✓`)
  process.exit(0)
}

const st = loadState()
const r = await poll(st)
if (!r.ok) { console.error(`✗ ${r.why}`); process.exit(3) }
const lastSeen = Number(st.lastSeen ?? 0)
const lastSeqno = Number(st.lastSeqno ?? 0)
const ownerHasNew = r.fromOwner && ((lastSeqno > 0 && r.seqno > 0) ? r.seqno > lastSeqno : r.ts > lastSeen)
const hit = Boolean(ownerHasNew)
const seen = { ...(st.seen ?? {}) }
const seenSeqno = { ...(st.seenSeqno ?? {}) }
const othersRaw = (r.others ?? []).filter((o) => {
  const prevSeq = Number(seenSeqno[o.mid] ?? 0)
  return (prevSeq > 0 && o.seqno > 0) ? o.seqno > prevSeq : o.ts > Number(seen[o.mid] ?? 0)
})

let ownerMessages = []
let ownerText = r.text
let ownerTs = r.ts
let nextLastSeen = lastSeen
let nextLastSeqno = lastSeqno

if (hit) {
  const fetched = await fetchSessionMessages({
    talkerId: OWNER,
    selfUid: SELF,
    headers: H,
    sinceTs: lastSeen,
    sinceSeqno: lastSeqno,
    limit: 20,
    fallbackMsg: r.rawLast,
  })
  ownerMessages = fetched.messages
  if (ownerMessages.length) {
    ownerText = ownerMessages.map((m) => m.text).join('\n')
    ownerTs = ownerMessages.at(-1).ts || r.ts
    nextLastSeen = Math.max(lastSeen, ownerTs)
    const maxSeq = Math.max(0, ...ownerMessages.map((m) => Number(m.seqno || 0)))
    nextLastSeqno = Math.max(lastSeqno, maxSeq, r.seqno || 0)
  } else {
    nextLastSeen = Math.max(lastSeen, r.ts || 0)
    nextLastSeqno = Math.max(lastSeqno, r.seqno || 0)
  }
}

const others = []
for (const o of othersRaw) {
  const prevTs = Number(seen[o.mid] ?? 0)
  const prevSeq = Number(seenSeqno[o.mid] ?? 0)
  const fetched = await fetchSessionMessages({
    talkerId: o.mid,
    selfUid: SELF,
    headers: H,
    sinceTs: prevTs,
    sinceSeqno: prevSeq,
    limit: 20,
    fallbackMsg: o.rawLast,
  })
  const messages = fetched.messages
  const lastMsgTs = messages.length ? (messages.at(-1).ts || o.ts) : o.ts
  const maxSeq = Math.max(o.seqno || 0, ...messages.map((m) => Number(m.seqno || 0)))
  seen[o.mid] = Math.max(prevTs, lastMsgTs)
  if (maxSeq > 0) seenSeqno[o.mid] = Math.max(prevSeq, maxSeq)
  others.push({
    mid: o.mid,
    name: o.name,
    ts: lastMsgTs,
    text: messages.length ? messages.map((m) => m.text).join('\n') : o.text,
    unread: o.unread,
    ...(messages.length ? { messages } : {}),
  })
}

if (hit || others.length) {
  if (others.length) {
    try {
      const f = path.join(U, '.bili-ai', 'dm-others-inbox.jsonl')
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.appendFileSync(f, others.map((o) => JSON.stringify({ at: new Date().toISOString(), ...o })).join('\n') + '\n')
    } catch { /* 记账失败不影响监听 */ }
  }
  saveState({
    lastSeen: hit ? nextLastSeen : lastSeen,
    ...(nextLastSeqno > 0 ? { lastSeqno: nextLastSeqno } : {}),
    seen,
    seenSeqno,
    at: new Date().toISOString(),
  })
  if (JSONOUT) {
    console.log(JSON.stringify({
      hit,
      mid: hit ? OWNER : undefined,
      name: hit ? OWNER_NAME : undefined,
      text: hit ? ownerText : undefined,
      ts: hit ? ownerTs : undefined,
      ...(hit && ownerMessages.length ? { ownerMessages } : {}),
      others,
    }))
  } else {
    if (hit) console.log(`DM_HIT mid=${OWNER} name=${OWNER_NAME} ts=${ownerTs} text=${String(ownerText || '').replace(/\n/g, ' ').slice(0, 200)}`)
    for (const o of others) console.log(`OTHER_DM mid=${o.mid} name=${o.name} ts=${o.ts} text=${String(o.text || '').replace(/\n/g, ' ').slice(0, 200)}`)
  }
  process.exit(0)
}

if (r.ts > lastSeen || (r.seqno > 0 && r.seqno > lastSeqno)) {
  saveState({
    lastSeen: Math.max(lastSeen, r.ts || 0),
    ...(Math.max(lastSeqno, r.seqno || 0) > 0 ? { lastSeqno: Math.max(lastSeqno, r.seqno || 0) } : {}),
    seen,
    seenSeqno,
    at: new Date().toISOString(),
  })
}
if (JSONOUT) console.log(JSON.stringify({ hit: false }))
else if (!ONCE) console.log('无新私信')
process.exit(1)
