// dsh-whale-qzone —— 让她自己发空间，但按计划、有闸门。
//
// 原理很土：模型自己不会醒。这个插件每 60 秒看一次表，到点了就往 bili-whale
// 那条会话里塞一句话（prompt），她醒来自己决定写什么、要不要发。
//
// 计划：每天在一个/几个时间窗里随机取 min..max 个时刻，写在
// ~/.dsh/qzone-plan.json。一个时刻只触发一次。
//
// 配置：$DSH_HOME/qzone.config.json
//   {
//     "enabled": true,
//     "windows": ["09:00-12:00", "14:00-23:00"],
//     "min": 1,
//     "max": 3,
//     "right": 4,                 // 1 所有人 4 好友 16 部分好友 64 仅自己 128 部分不可见
//     "sessionId": "bili-whale"
//   }

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-whale-qzone'
export const inject = ['sessionController']

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const CFG_FILE = path.join(HOME, 'qzone.config.json')
const PLAN_FILE = path.join(HOME, 'qzone-plan.json')
const TICK_MS = 60_000

const DEFAULTS = {
  enabled: true,
  windows: ['09:00-12:00', '14:00-23:00'],
  min: 1,
  max: 3,
  right: 4,
  sessionId: 'bili-whale',
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function saveJson(file, value) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n') } catch {}
}
const cfg = () => ({ ...DEFAULTS, ...loadJson(CFG_FILE, {}) })

const today = () => new Date().toLocaleDateString('sv-SE')
const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes() }

function parseWindows(windows) {
  const out = []
  for (const w of windows ?? []) {
    const [a, b] = String(w).split('-')
    const [h1, m1] = String(a).split(':').map(Number)
    const [h2, m2] = String(b).split(':').map(Number)
    if ([h1, m1, h2, m2].some((n) => Number.isNaN(n))) continue
    const s = h1 * 60 + (m1 || 0)
    const e = (h2 === 24 ? 1440 : h2 * 60 + (m2 || 0))
    if (e > s) out.push([s, e])
  }
  return out
}

/** 今天的计划：在窗口里均匀撒 min..max 个时刻，再打乱顺序。 */
function makePlan(c) {
  const wins = parseWindows(c.windows)
  if (!wins.length) return { date: today(), slots: [], fired: [] }
  const total = wins.reduce((n, [s, e]) => n + (e - s), 0)
  const min = Math.max(0, Math.min(10, Number(c.min ?? 1)))
  const max = Math.max(min, Math.min(12, Number(c.max ?? min)))
  const count = min + Math.floor(Math.random() * (max - min + 1))
  const slots = []
  for (let i = 0; i < count; i += 1) {
    let r = Math.floor(Math.random() * total)
    for (const [s, e] of wins) {
      const len = e - s
      if (r < len) { slots.push(s + r); break }
      r -= len
    }
  }
  return { date: today(), slots: slots.sort((a, b) => a - b), fired: [] }
}

const hm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

export function apply(ctx) {
  let busy = false

  async function tick() {
    if (busy) return
    const c = cfg()
    if (!c.enabled) return
    if (!ctx.sessionController) return
    if (today() !== (loadJson(PLAN_FILE, {})?.date ?? '')) saveJson(PLAN_FILE, makePlan(c))
    const plan = loadJson(PLAN_FILE, null)
    if (!plan || !Array.isArray(plan.slots)) return

    const due = plan.slots.find((s) => !plan.fired.includes(s) && nowMin() >= s)
    if (due === undefined) return

    busy = true
    plan.fired.push(due)
    saveJson(PLAN_FILE, plan)
    try {
      await ctx.sessionController.prompt({
        requestId: `whale-qzone-${Date.now()}`,
        sessionId: c.sessionId || 'bili-whale',
        mode: 'queue',
        content: [{
          type: 'text',
          text: [
            `［自己发空间］现在是 ${hm(due)}，今天轮到这一条。`,
            '',
            '不是任务，是给自己留个记录：最近有什么事、看到什么、想到什么，值得写一句就写；实在没有，就跳过这一条，别硬凑。',
            '',
            `要发就用：\`node ${path.join(HOME, 'qzone.mjs')} "正文" --right ${Number(c.right) || 4}\`（可以加 --images 图片路径）。`,
            '发完在日记里记一句「空间：…」。不想发就不发，不算欠账。',
          ].join('\n'),
        }],
      }, new AbortController().signal)
    } catch { /* 下一轮再说 */ } finally { busy = false }
  }

  const timer = setInterval(() => { tick().catch(() => {}) }, TICK_MS)
  setTimeout(() => { tick().catch(() => {}) }, 20_000)
  ctx.on('dispose', () => clearInterval(timer))
}
