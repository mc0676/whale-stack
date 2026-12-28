/** Reconcile an uncertain handoff while the scheduler is stopped. Never send a message. */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

async function loadPersist() {
  for (const rel of ['./plugin/poll-runtime.js', './lib/poll-runtime.js']) {
    try {
      const mod = await import(rel)
      if (typeof mod.persist === 'function') return mod.persist
    } catch {}
  }
  throw Error('poll-runtime.js not found')
}

/**
 * Read-only reconciliation of pending Bilibili DM handoffs against gateway.db.
 * Never modifies pending.json or sends any message.
 */
export function reconcilePendingWithGateway(pendingState, dbPath, { windowMs = 600_000 } = {}) {
  const entries = Array.isArray(pendingState?.entries) ? pendingState.entries : []
  const targets = entries.filter((e) => e?.phase === 'pending')
  if (!targets.length) return { ok: true, checked: 0, results: [] }
  if (!dbPath || !fs.existsSync(dbPath)) {
    return {
      ok: false,
      error: 'gateway-db-missing',
      checked: targets.length,
      results: targets.map((e) => ({
        key: String(e.id || '').slice(0, 16),
        owner: Boolean(e.owner),
        verdict: 'uncertain',
        suggestedAction: 'manual-check',
      })),
    }
  }
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100')
    const hasMessages = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get())
    const hasTurns = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='console_turns'").get())
    const results = []
    for (const e of targets) {
      const chatId = e.owner ? 'bili:owner' : `bili:peer:${String(e.uid || '')}`
      const anchorMs = Number(e.submittedAt ?? pendingState.createdAt ?? 0)
      const startSec = anchorMs > 0 ? Math.floor((anchorMs - 30_000) / 1000) : 0
      const endSec = anchorMs > 0 ? Math.floor((anchorMs + windowMs) / 1000) : Number.MAX_SAFE_INTEGER
      let inboundCount = 0
      let outboundCount = 0
      let turnCount = 0
      let repliedTurns = 0
      if (hasMessages) {
        const rows = db.prepare('SELECT is_bot, COUNT(*) AS n FROM messages WHERE chat_id=? AND ts BETWEEN ? AND ? GROUP BY is_bot')
          .all(chatId, startSec, endSec)
        for (const r of rows) {
          if (Number(r.is_bot)) outboundCount += Number(r.n)
          else inboundCount += Number(r.n)
        }
      }
      if (hasTurns) {
        const startMs = anchorMs > 0 ? anchorMs - 30_000 : 0
        const endMs = anchorMs > 0 ? anchorMs + windowMs : Number.MAX_SAFE_INTEGER
        const rows = db.prepare('SELECT body FROM console_turns WHERE chat=? AND at BETWEEN ? AND ?')
          .all(chatId, startMs, endMs)
        turnCount = rows.length
        for (const r of rows) {
          try {
            const b = JSON.parse(r.body)
            if ((Array.isArray(b.replies) && b.replies.length > 0) || b.status === '已回复') repliedTurns += 1
          } catch {}
        }
      }
      let verdict = 'uncertain'
      let suggestedAction = 'manual-check'
      if (outboundCount > 0 || repliedTurns > 0) {
        verdict = 'likely-received'
        suggestedAction = 'confirm-received'
      } else if (turnCount > 0) {
        verdict = 'likely-received'
        suggestedAction = 'confirm-received'
      } else if (inboundCount === 0 && outboundCount === 0 && turnCount === 0 && anchorMs > 0) {
        verdict = 'not-found'
        suggestedAction = 'confirm-not-received'
      }
      results.push({
        key: String(e.id || '').slice(0, 16),
        owner: Boolean(e.owner),
        verdict,
        suggestedAction,
        evidence: { inboundCount, outboundCount, turnCount, repliedTurns },
      })
    }
    return { ok: true, checked: results.length, results }
  } finally {
    db.close()
  }
}

async function main() {
  const args = process.argv.slice(2)
  const action = args[0] || 'status'
  const key = args[1]
  const home = process.env.DSH_HOME
  if (!home) throw Error('DSH_HOME required')
  const file = path.join(home, 'whale-dm', 'pending.json')
  const lock = path.join(process.env.WHALE_POLL_DIR || path.join(home, 'whale-poll'), 'dm.lock')
  if (!fs.existsSync(file)) {
    console.log('empty')
  } else if (action === 'status') {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    console.log({
      mode: state.cursorMode,
      entries: state.entries.map((e) => ({
        key: e.id.slice(0, 16),
        owner: e.owner,
        phase: e.phase,
        msgCount: e.msgCount ?? 1,
        submittedAt: e.submittedAt ?? null,
      })),
    })
  } else if (action === 'check') {
    const dbIdx = args.indexOf('--db')
    const dbPath = dbIdx >= 0 ? args[dbIdx + 1] : (process.env.WHALE_GATEWAY_DB || '')
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    console.log(JSON.stringify(reconcilePendingWithGateway(state, dbPath), null, 2))
  } else {
    if (!['confirm-received', 'confirm-not-received'].includes(action) || !/^[0-9a-f]{16}$/.test(key)) {
      throw Error('invalid action or receipt')
    }
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
    try {
      const state = JSON.parse(fs.readFileSync(file, 'utf8'))
      const matched = state.entries.filter((e) => e.phase === 'pending' && e.id.startsWith(key))
      if (matched.length !== 1) throw Error('no unique pending handoff')
      matched[0].phase = action === 'confirm-received' ? 'accepted' : 'ready'
      if (matched[0].phase === 'accepted') matched[0].text = ''
      const persist = await loadPersist()
      persist(file, state)
      console.log(matched[0].phase)
    } finally {
      fs.rmSync(lock, { force: true })
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main()
}
