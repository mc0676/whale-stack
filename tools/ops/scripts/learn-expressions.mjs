#!/usr/bin/env node
/**
 * 学表达：翻最近的群聊，把「什么情况怎么说」抽成一条条。
 *
 *   node ~/.dsh/scripts/learn-expressions.mjs [--days 3] [--out 路径] [--dry]
 *
 * 只读会话文件，不动机器人；抽完落成 md，给人看，也留给以后按话题挂进提示词。
 * 不学自己说过的话、不学人名和具体事，只学怎么说。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'

const HOME = os.homedir()
const DSH = process.env.DSH_HOME || path.join(HOME, '.dsh')
const argv = process.argv.slice(2)
const flag = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? (argv[i + 1] ?? true) : d }
const DAYS = Number(flag('days', 3)) || 3
const DRY = argv.includes('--dry')
const OUT = String(flag('out', path.join(DSH, 'expression-notes.md')))
const MAX_SAMPLES = 400

const cutoff = new Date(Date.now() - DAYS * 86400_000).getTime()
const samples = []

// 读桥 /bridge/export 拿近 N 天群消息（洁净流水，不再解压 .zstd）
const BRIDGE = process.env.WHALE_BRIDGE_URL || 'http://127.0.0.1:3010/bridge'
const expRes = await fetch(`${BRIDGE}/export?limit=1000&excludeBot=1`)
if (!expRes.ok) { console.error('读桥失败', expRes.status, await expRes.text()); process.exit(1) }
const expData = await expRes.json()
for (const row of expData.items ?? []) {
  if (row.chatType !== 'group') continue
  if ((Number(row.ts) || 0) * 1000 < cutoff) continue
  const said = (row.text ?? '').trim()
  if (said.length < 2 || said.length > 60) continue
  if (/^\[[^\]]+\]$/.test(said)) continue
  if (said.startsWith('【')) continue    // 注入块不是人话
  samples.push(said)
}

const uniq = [...new Set(samples)].slice(-MAX_SAMPLES)
console.error(`样本 ${uniq.length} 条（近 ${DAYS} 天）`)
if (DRY) { console.log(uniq.slice(-40).join('\n')); process.exit(0) }
if (uniq.length < 30) { console.error('样本太少，先攒攒'); process.exit(2) }

// 调模型归纳：走统一 llm.mjs helper（deepseek-chat）
const prompt = `下面是一个 QQ 群里不同的人说过的话。请归纳出这个群「什么情况下怎么说话」的习惯。

要求：
1. 只归纳表达方式，不要学具体的人名、昵称、专有名词、具体事件
2. 每条写成「场景 → 说法」的形式，说法要像群里真会打出来的字，短，不带解释
3. 归纳 12 到 18 条，按场景归类（吐槽、附和、调侃、反问、敷衍、惊讶……）
4. 不要总结成道理，不要评价，只给可用的句子

群里的话：
${uniq.join('\n')}`

const res = JSON.parse(execFileSync(process.execPath, [path.join(DSH, 'llm.mjs')], {
  input: JSON.stringify({ prompt, maxTokens: 6000 }),
  encoding: 'utf8',
}))
if (!res.ok) { console.error('模型调用失败', res.error); process.exit(1) }
const body = (res.content ?? '').trim()

const now = new Date()
const stamp = now.toISOString().slice(0, 10)
const md = `# 群里的说法（${stamp} 抽，样本 ${uniq.length} 条 / ${DAYS} 天）\n\n> 从群会话里抽出来的表达习惯，不学自己、不学人名、只学怎么说。\n> 用的时候按话题挑几条，别整段念。\n\n${body}\n`
fs.writeFileSync(OUT, md)
console.log('写到', OUT, md.length, '字')
