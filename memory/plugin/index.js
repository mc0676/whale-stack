// dsh-whale-memory —— 给服务器上每一个会话挂一段「共享记忆」。
// 2026-11-29 优化版：
//   1) 经 agent.ctx.systemPrompt.context 注入召回记忆（修复 dsh-agent-loop 0.2.2 丢弃 source.kind='runtime-context' 自定义消息的问题）。
//   2) 跳过 plugin:dsh-bridge-context 注入的增量上下文消息，确保图召回 query 只取当前真发言。
//   3) 移除每步同步写 recall-debug.log（改走 ctx.logger.info）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export const name = 'dsh-whale-memory'
import { registerMemory } from './memory-tool.mjs'
export const inject = ['systemPrompt', 'tools']

const HOME = os.homedir()
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh')
const MEM_FILE = path.join(DSH_HOME, 'persona-card.md')
const MEM_CAP = 8000
const RECALL_SCRIPT = path.join(DSH_HOME, 'memory', 'memory_graph.py')
// 可信私聊白名单：环境变量逗号分隔；缺省空集 → 私聊一律按 group scope
const TRUSTED = new Set((process.env.WHALE_TRUSTED_QQS || '').split(',').map(s => s.trim()).filter(Boolean))

const RECALL_TOPK = 3
const RECALL_MIN_QUERY = 4
const RECALL_COOLDOWN_MS = 60_000
const RECALL_ID_COOLDOWN_MS = 15 * 60_000
const RECALL_STOPWORDS = new Set(['我们','你们','他们','她们','什么','怎么','为什么','是不是','没有','这个','那个','觉得','感觉','刚才','现在','已经','但是','因为','所以','如果','可以','不是','这里','那里','哈哈','哈哈哈','呜呜','啊啊','那个啥','怎么说','干嘛'])

const run = promisify(execFile)
const lastRecall = new Map() // sessionKey -> { text, recallText, ts }
const recentRecallIds = new Map() // sessionKey -> Map<id, ts>
const recallBySession = new Map() // sessionKey -> string (for systemPrompt.context)
const pendingUsedBySession = new Map() // sessionKey -> { turn, queryTokens, hits, ts }

export function cleanRecallQuery(raw) {
  return String(raw || '')
    .replace(/<内省>[\s\S]*?<\/内省>/g, ' ')
    .replace(/\[卡片[:：]([^\]]*)\]/g, (_, body) => ' ' + String(body || '').replace(/https?:\/\/\S+/g, ' ') + ' ')
    .replace(/\[引用[^\]]*\]/g, ' ')
    .replace(/\[(?:图片|表情包|动画表情|语音[^\]]*|视频|文件|卡片)\]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim()
}

export function extractRecallTokens(q) {
  const toks = new Set()
  for (const m of String(q || '').toLowerCase().matchAll(/[a-z0-9]{3,}|[\u4e00-\u9fff]{2,}/gu)) {
    const w = m[0]
    if (/^[a-z0-9]+$/.test(w)) {
      if (!RECALL_STOPWORDS.has(w)) toks.add(w)
    } else if (w.length <= 4) {
      if (!RECALL_STOPWORDS.has(w)) toks.add(w)
    } else {
      for (let i = 0; i <= w.length - 2; i++) {
        const bg = w.slice(i, i + 2)
        if (!RECALL_STOPWORDS.has(bg)) toks.add(bg)
      }
    }
  }
  return toks
}

function unwrapMsgText(msg) {
  const raw = (msg?.content || [])
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n')
    .trim()
  if (!raw) return { text: '', nick: '' }
  const match = raw.match(/<user_message([^>]*)>([\s\S]*?)<\/user_message>/)
  if (match) {
    const nick = match[1].match(/\bnickname="([^"]+)"/)?.[1] || ''
    return { text: match[2].replace(/@\d+/g, '').trim(), nick: nick.trim() }
  }
  return { text: raw.replace(/<内省>[\s\S]*?<\/内省>/g, '').replace(/@\d+/g, '').trim(), nick: '' }
}

/** 构建召回 query：短句、纯图片/表情包或卡片消息自动向前借用最多 2 条对话主题词（总长 <= 100）。 */
export function buildRecallQuery(messages) {
  if (!Array.isArray(messages)) return { raw: '', cleaned: '' }
  let curIdx = -1
  let cur = { text: '', nick: '' }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const sk = m.source?.kind
    if (sk === 'runtime-context' || sk === 'plugin:dsh-bridge-context') continue
    const u = unwrapMsgText(m)
    if (u.text) {
      curIdx = i
      cur = u
      break
    }
  }
  if (curIdx < 0) return { raw: '', cleaned: '' }
  let cleaned = cleanRecallQuery(cur.text)
  if (cleaned.length < 8) {
    const extra = []
    if (cur.nick) extra.push(cleanRecallQuery(cur.nick))
    let scanned = 0
    for (let i = curIdx - 1; i >= 0 && scanned < 2; i--) {
      const m = messages[i]
      if (!m || !['user', 'assistant'].includes(m.role)) continue
      const sk = m.source?.kind
      if (sk === 'runtime-context' || sk === 'plugin:dsh-bridge-context') continue
      const u = unwrapMsgText(m)
      const c = cleanRecallQuery(u.text)
      if (!c) continue
      extra.push(c)
      scanned++
    }
    const merged = [cleaned, ...extra].filter(Boolean).join(' ').trim()
    cleaned = merged.slice(0, 100).trim()
  }
  return { raw: cur.text, cleaned }
}

/** 严格判断哪些注入记忆在回复/内省中被实际使用（排除复述用户原话）。 */
export function detectUsedMemoryIds(hits, replyText, queryTokens = new Set()) {
  if (!Array.isArray(hits) || !hits.length || !replyText) return []
  const replyTokens = extractRecallTokens(String(replyText))
  if (!replyTokens.size) return []
  const used = []
  for (const h of hits) {
    if (!h || h.id == null) continue
    const memTokens = extractRecallTokens((h.content || '') + ' ' + (h.context || ''))
    let matches = 0
    let strong = false
    for (const tok of memTokens) {
      if (queryTokens?.has?.(tok)) continue
      if (replyTokens.has(tok)) {
        matches++
        if (tok.length >= 4) strong = true
      }
    }
    if (matches >= 2 || strong) used.push(h.id)
  }
  return used
}

function markMemoryIds(cmd, ids) {
  const valid = [...new Set((ids || []).filter(x => Number.isInteger(Number(x)) && Number(x) > 0).map(String))].slice(0, 20)
  if (!valid.length) return
  run('python3', [RECALL_SCRIPT, cmd, valid.join(',')], { timeout: 3000 }).catch(() => {})
}

function filterRelevantHits(hits, query, sessionKey, now) {
  const toks = extractRecallTokens(query)
  let seen = recentRecallIds.get(sessionKey)
  if (!seen) {
    seen = new Map()
    recentRecallIds.set(sessionKey, seen)
  }
  for (const [id, ts] of seen) {
    if (now - ts >= RECALL_ID_COOLDOWN_MS) seen.delete(id)
  }
  const kept = []
  for (const m of hits) {
    if (!m || typeof m.content !== 'string') continue
    if (m.id != null && seen.has(m.id) && !(m.verified && /记得|记忆|查一下|之前|说过/.test(query))) continue
    const hay = (m.content + ' ' + (m.context || '')).toLowerCase()
    const tokenHit = toks.size === 0 || [...toks].some(t => hay.includes(t))
    const highScore = Number(m.score) >= 0.08
    if (!tokenHit && !highScore) continue
    kept.push(m)
    if (m.id != null) seen.set(m.id, now)
  }
  if (recentRecallIds.size > 200) recentRecallIds.delete(recentRecallIds.keys().next().value)
  return kept
}

function readFileCapped(file, cap) {
  try {
    const s = fs.readFileSync(file, 'utf8').trim()
    return s.length > cap ? s.slice(-cap) : s
  } catch { return '' }
}

export function memoryText() {
  return readFileCapped(MEM_FILE, MEM_CAP)
}

/** 提取本轮最后一条真用户发言（跳过 runtime-context 与桥增量上下文）。 */
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const sk = m.source?.kind
    if (sk === 'runtime-context' || sk === 'plugin:dsh-bridge-context') continue
    const text = (m.content || [])
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
      .trim()
    if (text) {
      const match = text.match(/<user_message[^>]*>([\s\S]*?)<\/user_message>/)
      if (match && match[1] != null) {
        return match[1].replace(/@\d+/g, '').trim()
      }
      return text
    }
  }
  return ''
}

function glyph(text) {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length <= 90 ? t : t.slice(0, 90) + '…'
}

async function recallMemory(query, scope = 'group', session = '', mid = '') {
  try {
    const trustedPriv = /^private:[1-9]\d+$/.test(scope) ? scope.slice(8)
      : scope === 'bili:owner' && TRUSTED.size ? [...TRUSTED][0] : ''
    const { stdout, stderr } = await run(
      'python3',
      [RECALL_SCRIPT, 'recall', query, '--topk', String(RECALL_TOPK), '--scope', scope, '--json'],
      { timeout: 8_000, maxBuffer: 1 << 20,
        env: {...process.env, WHALE_VERIFIED_PRIVATE_QQ: trustedPriv, WHALE_RECALL_LONG_ONLY: '1',
          WHALE_RECALL_SESSION: session, WHALE_RECALL_MID: mid,
          WHALE_GATEWAY_DB: process.env.WHALE_GATEWAY_DB || path.join(HOME,'whale-gateway','data','gateway.db')} }
    )
    const list = JSON.parse(stdout || '[]')
    if (!Array.isArray(list)) return []
    // score 是 PPR 概率质量，随图规模稀释（节点越多值越小），不做固定阈值过滤；
    // recall 内部已在无种子/PPR 全零时返回空，这里只要 content 合法即可。
    const hits = list.filter(m => m && typeof m.content === 'string')
    if (stderr?.includes('scoped_search_unavailable')) {
      hits.degraded = true
      console.warn('[whale-memory] scoped_search_unavailable')
    }
    return hits
  } catch { return Object.assign([], { degraded: true }) }
}

function formatRecall(hits) {
  if (!hits.length) return ''
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const tag = (m) => (m.created_at ? `[${String(m.created_at).slice(0, 10)}] ` : '')
  const top = hits[0]
  const rest = hits.slice(1, RECALL_TOPK)
  // 最贴切 1 条：带日期与完整细节；其余仅列 1 行要点
  let detail = '重点：' + tag(top) + clean(top.content)
  if (top.context) detail += '\n细节：' + clean(top.context)
  let restTxt = ''
  if (rest.length) {
    restTxt = '\n其余：\n' + rest.map(m => '- ' + tag(m) + clean(m.content).slice(0, 72)).join('\n')
  }
  return '[记忆] 你想到了这些：\n' + detail + restTxt + '\n（仅与当前话题直接相关时自然带过，无关则完全忽略，不生硬转折。）'
}

// sessionId -> chatId（onebot-group-<qq> / onebot-private-<qq> / bili:owner）
function chatIdOfKey(key) {
  const k = String(key || '')
  const g = k.match(/^onebot-group-(\d+)(?:-|$)/)
  if (g) return 'group:' + g[1]
  const p = k.match(/^onebot-private-(\d+)(?:-|$)/)
  if (p) return 'private:' + p[1]
  if (/^bili-whale-(?:chat|night)(?:-|$)/.test(k) && TRUSTED.size) return 'bili:owner'
  return ''
}

export function apply(ctx, rawConfig = {}) {
  const manual=new WeakMap()
  const bindMemory = registerMemory(ctx, DSH_HOME, process.env.WHALE_GATEWAY_DB || path.join(HOME,'whale-gateway','data','gateway.db'), undefined, rawConfig,
    (agent,hits,confirm)=>{
      const p=manual.get(agent)
      if(p && p.session===agent.session?.id){
        p.confirm=confirm
        p.hits.push(...hits.slice(0,Math.max(0,128-p.hits.length)))
      }
    })
  const cfg = { bridgeUrl: 'http://127.0.0.1:3010/bridge', accessToken: '', ...rawConfig };
  const base = String(cfg.bridgeUrl).replace(/\/+$/, '');
  const skipStrangerPriv = cfg.skipStrangerPrivateRecall ?? (process.env.WHALE_SKIP_STRANGER_PRIVATE_RECALL === '1')

  // 召回文本或跳过原因上报到桥（注入检视器展示；fire-and-forget，失败静默）
  function reportRecall(chatId, sessionId, text, mid, skippedReason = '') {
    if (!chatId || (!text && !skippedReason)) return
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (cfg.accessToken) headers.Authorization = 'Bearer ' + cfg.accessToken
      fetch(base + '/report/memory', {
        method: 'POST',
        headers,
        body: JSON.stringify({ chatId, sessionId, text: text || '', mid: mid || '', skippedReason, ts: Date.now() }),
        signal: AbortSignal.timeout(500),
      }).catch(() => {})
    } catch { /* ignore */ }
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'whale:persona-card',
    order: 60,
    interpolate: false,
    text: () => memoryText(),
  }), 'whale.persona.section')

  if (typeof ctx.systemPrompt?.context === 'function') {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'whale:memory-recall',
      order: 905,
      interpolate: false,
      text: (c) => {
        const sid = String(c?.session?.id ?? c?.agent?.session?.id ?? c?.agent?.id ?? '')
        return recallBySession.get(sid) || ''
      },
    }), 'whale.memory.context')
  }

  const lastTurnBySession = new Map()

  ctx.effect(() => ctx.on('agent/pre-step', async ({ agent, signal, turn }, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter' || signal?.aborted) return decision
    const key = String((agent && agent.session && agent.session.id) || (agent && agent.id) || '')
    if (key && Number.isInteger(turn)) {
      if (lastTurnBySession.get(key) === turn) return decision
      lastTurnBySession.set(key, turn)
      if (lastTurnBySession.size > 200) lastTurnBySession.delete(lastTurnBySession.keys().next().value)
    }
    const list = Array.isArray(decision.messages) ? decision.messages : []
    const built = buildRecallQuery(list)
    const query = built.raw || lastUserText(list)
    const senderMessage=list.findLast(m=>m?.source?.kind==='plugin:dsh-onebot'&&m.role==='user')
    const mid=senderMessage?.content?.find(b=>b?.type==='text'&&b.text?.includes('<user_message'))?.text?.match(/<user_message\b[^>]*\bmid="(-?\d+)"/)?.[1]
    bindMemory(agent,mid)

    const cleanedQuery = built.cleaned || cleanRecallQuery(query)
    if(agent)manual.set(agent,{session:agent.session?.id,turn,hits:[],queryTokens:extractRecallTokens(cleanedQuery||'')})
    const chatForSkip = chatIdOfKey(key)
    if (!cleanedQuery || cleanedQuery.length < RECALL_MIN_QUERY) {
      if (key) recallBySession.delete(key)
      if (chatForSkip) reportRecall(chatForSkip, key, '', mid, '查询过短(<4字)')
      return decision
    }

    const now = Date.now()
    const prev = lastRecall.get(key)
    if (prev && now - prev.ts < RECALL_COOLDOWN_MS && prev.text === query && !prev.scoped) {
      recallBySession.set(key, prev.recallText || '')
      if(mid)reportRecall(chatIdOfKey(key),key,prev.recallText,mid)
      return decision
    }

    const chat = chatIdOfKey(key)
    if (skipStrangerPriv && chat?.startsWith('private:') && !TRUSTED.has(chat.slice(8))) {
      if (key) recallBySession.delete(key)
      reportRecall(chat, key, '', mid, '陌生私聊跳过群记忆')
      return decision
    }
    const scope = (chat?.startsWith('private:') && TRUSTED.has(chat.slice(8))) || (chat === 'bili:owner' && TRUSTED.size) ? chat : 'group'
    const rawHits = await recallMemory(cleanedQuery, scope, key, mid)
    const hits = filterRelevantHits(rawHits, cleanedQuery, key, now)
    const recallText = formatRecall(hits)
    recallBySession.set(key, recallText)
    lastRecall.set(key, { text: query, recallText, ts: now, scoped: rawHits.degraded || hits.some(h => h.verified) })
    if (hits.length > 0) {
      markMemoryIds('mark-injected', hits.map(h => h.id))
      pendingUsedBySession.set(key, { turn, queryTokens: extractRecallTokens(cleanedQuery), hits, ts: now })
      if (pendingUsedBySession.size > 200) pendingUsedBySession.delete(pendingUsedBySession.keys().next().value)
    } else {
      pendingUsedBySession.delete(key)
    }

    // 上报召回文本或跳过原因到桥（注入检视器展示；fire-and-forget）
    if (chat) {
      const skipWhy = hits.length ? '' : rawHits.degraded ? '记忆检索降级' : (rawHits.length ? '相关性过滤未命中' : '图谱无命中')
      try { reportRecall(chat, key, recallText, mid, skipWhy) } catch { /* ignore */ }
    }
    if (lastRecall.size > 200) lastRecall.delete(lastRecall.keys().next().value)
    if (recallBySession.size > 200) recallBySession.delete(recallBySession.keys().next().value)

    try {
      if (hits.length === 0) ctx.logger?.info?.('[whale-memory] 召回 0 条 | ' + glyph(query))
      else ctx.logger?.info?.('[whale-memory] 召回 ' + hits.length + ' 条 ' + hits.map(h => '#' + h.id).join(',') + ' | ' + glyph(query))
    } catch { /* ignore */ }

    return decision
  }), 'whale.memory.hook')

  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('agent/turn-stopping', ({ agent, turn }) => {
      const key = String((agent && agent.session && agent.session.id) || (agent && agent.id) || '')
      const pend = pendingUsedBySession.get(key)
      const tool=manual.get(agent)
      const active=tool && tool.turn===turn && tool.session===agent?.session?.id
      if(active)manual.delete(agent)
      const auto=pend && pend.turn===turn
      if(!auto && !(active && tool.hits.length))return
      if(auto)pendingUsedBySession.delete(key)
      try {
        const last = agent?.session?.deriveMessages?.()?.at?.(-1)
        if (last?.role === 'assistant' && Array.isArray(last.content)) {
          const replyText = last.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
          if(active && tool.hits.length){
            const used=detectUsedMemoryIds(tool.hits,replyText,tool.queryTokens)
            if(used.length)void tool.confirm(used)
          }
          const matched = auto ? detectUsedMemoryIds(pend.hits, replyText, pend.queryTokens) : []
          if (matched.length) {
            markMemoryIds('mark-used', matched)
            ctx.logger?.info?.('[whale-memory] 命中复用 ' + matched.map(id => '#' + id).join(','))
          }
        }
      } catch { /* ignore */ }
    }), 'whale.memory.used')
  }
}
