#!/usr/bin/env node
/**
 * 看门的小进程：每 60 秒读一遍 ~/.dsh/schedule.md，到点就跑。
 *
 *   nohup node ~/.dsh/scripts/whale-schedule.mjs &
 *
 * 只认三种行：每周X HH:MM、每天 HH:MM、以及带「从没跑过/上次跑 YYYY-MM-DD」的。
 * 跑过的会回写日期，重启也不会一天跑两回。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'

const HOME = os.homedir()
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh')
const TABLE = path.join(DSH_HOME, 'schedule.md')
const LOG = path.join(DSH_HOME, 'logs', 'schedule.log')
const TICK = 60_000
const WEEK = ['日', '一', '二', '三', '四', '五', '六']

const log = (...a) => {
  const line = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + ' ' + a.join(' ')
  console.log(line)
  try { fs.appendFileSync(LOG, line + '\n') } catch {}
}

function parseLine(line) {
  // - 每周一 05:00 | `cmd` | 2026-11-28 | 备注
  const m = line.match(/^\s*-\s*(每周[日一二三四五六]|每天)\s*(\d{2}):(\d{2})\s*\|\s*(.*)$/)
  if (!m) return undefined
  const [, when, hh, mm, rest] = m
  const parts = rest.split('|').map((s) => s.trim())
  const cmdRaw = parts[0] ?? ''
  const cmd = cmdRaw.replace(/^`|`$/g, '').replace(/（.*?）/g, '').trim()
  const last = (parts[1] ?? '').match(/(\d{4}-\d{2}-\d{2})/)?.[1]
  return {
    when,
    weekday: when === '每天' ? -1 : WEEK.indexOf(when.slice(1)),
    hh: Number(hh),
    mm: Number(mm),
    cmd,
    last,
    raw: line,
  }
}

function due(job, now) {
  const d = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }))
  if (d.getHours() !== job.hh || d.getMinutes() !== job.mm) return false
  if (job.weekday >= 0 && d.getDay() !== job.weekday) return false
  const today = d.toISOString().slice(0, 10)
  return job.last !== today
}

function markRan(job, today) {
  try {
    const text = fs.readFileSync(TABLE, 'utf8')
    fs.writeFileSync(TABLE, text.replace(job.raw, job.raw.replace(/\|\s*[^|]*\|\s*[^|]*$/, '| ' + today + ' |')))
  } catch (e) { log('回写失败', e.message) }
}

function tick() {
  let text
  try { text = fs.readFileSync(TABLE, 'utf8') } catch { return }
  const jobs = text.split('\n').map(parseLine).filter(Boolean)
  const now = new Date()
  for (const job of jobs) {
    if (!due(job, now)) continue
    const today = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' })).toISOString().slice(0, 10)
    log('到点跑：', job.cmd)
    execFile('/bin/bash', ['-lc', job.cmd], { timeout: 300_000 }, (err, stdout, stderr) => {
      if (err) log('失败：', err.message, (stderr || '').slice(0, 200))
      else log('跑完：', (stdout || '').trim().split('\n').slice(-3).join(' / ').slice(0, 200))
      markRan(job, today)
    })
  }
}

log('看门进程起来了，表在', TABLE, '每分钟看一次')
tick()
setInterval(tick, TICK)
