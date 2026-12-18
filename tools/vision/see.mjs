// see.mjs —— 看图一步到位：先让 vision-router 量复杂度，再挑模型调 modlens。
//
//   node ~/.dsh/see.mjs <图片路径>
//   node ~/.dsh/see.mjs <图片路径> --focus "只看表格里的数字"
//   node ~/.dsh/see.mjs <图片路径> --tier deep      # 手动指定档位，跳过量测
//   node ~/.dsh/see.mjs <图片路径> --json           # 输出完整结构化 JSON
//
// 走 modlens 配置里的 openai 兼容口（provider 与 key 在 ~/.modlens/config.json）。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { routeImage } from './vision-router.mjs'

const run = promisify(execFile)
const CLI = path.join(os.homedir(), '.dsh/profiles/web/node_modules/@liustack/modlens/dist/main.js')

const args = process.argv.slice(2)
const file = args.find((a) => !a.startsWith('--'))
const val = (n) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : undefined }

if (!file) {
  console.error('用法: node see.mjs <图片路径> [--focus 文字] [--tier fast|standard|deep|group] [--json]')
  process.exit(2)
}
if (!fs.existsSync(file)) {
  console.error('文件不存在: ' + file)
  process.exit(2)
}

const forced = val('tier')
let route
if (forced) {
  const tiers = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh/vision-models.json'), 'utf8'))
  route = { tier: forced, provider: tiers[forced].provider || 'openai', model: tiers[forced].model, reason: '手动指定' }
} else {
  route = await routeImage(file)
}

const cliArgs = ['analyze', '-p', route.provider || 'openai', '-i', file, '-m', route.model, '--timeout', '180000']
const focus = val('focus')
if (focus) cliArgs.push('--prompt', focus)


// DS 原生视觉：deepseek-flash 直接吃图（OpenAI 兼容口），比走中转便宜且不丢字
async function seeDeepseekDeepseek(file, focus) {
  const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.modlens/config.json'), 'utf8'))
  const key = cfg.providers?.deepseek?.apiKey
  if (!key) throw new Error('没有 deepseek 的 key')
  const ext = path.extname(file).toLowerCase()
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
  const b64 = fs.readFileSync(file).toString('base64')
  const ask = [
    focus ? `重点：${focus}` : '',
    '看图作答，先一句话说清这张图是什么，再另起一行用「文字：」把图里出现的关键文字按顺序抄下来（没有文字就写 无）。',
  ].filter(Boolean).join('\n')
  const r = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({
      model: 'deepseek-flash',
      thinking: { type: 'disabled' },
      max_tokens: 1500,
      messages: [{ role: 'user', content: [
        { type: 'text', text: ask },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
      ] }],
    }),
  })
  const j = await r.json()
  if (!r.ok) throw new Error('DS 看图失败: ' + JSON.stringify(j.error || j).slice(0, 200))
  const text = j.choices?.[0]?.message?.content?.trim() || ''
  const idx = text.indexOf('文字：')
  return {
    summary: (idx >= 0 ? text.slice(0, idx) : text).trim(),
    ocr: idx >= 0 ? text.slice(idx + 3).trim() : '',
  }
}

const t0 = Date.now()
if (route.provider === 'deepseek') {
  try {
    const r = await seeDeepseekDeepseek(file, focus)
    const ms = Date.now() - t0
    if (args.includes('--json')) console.log(JSON.stringify({ route, elapsedMs: ms, result: r }, null, 1))
    else {
      console.log(`${path.basename(file)} → ${route.tier} · deepseek/deepseek-flash · ${(ms / 1000).toFixed(1)}s`)
      if (route.reason) console.log(`  依据：${route.reason}`)
      console.log(`  内容：${r.summary || '(无摘要)'}`)
      if (r.ocr) console.log(`  文字：${r.ocr.slice(0, 300).replace(/\n/g, ' / ')}`)
    }
  } catch (e) {
    console.error('看失败：' + e.message)
    process.exit(1)
  }
  process.exit(0)
}
try {
  const { stdout } = await run('node', [CLI, ...cliArgs], { maxBuffer: 32 * 1024 * 1024 })
  const ms = Date.now() - t0
  const parsed = JSON.parse(stdout)
  if (args.includes('--json')) {
    console.log(JSON.stringify({ route, elapsedMs: ms, result: parsed.result ?? parsed }, null, 1))
  } else {
    const r = parsed.result ?? parsed
    console.log(`${path.basename(file)} → ${route.tier} · ${route.provider || 'openai'}/${route.model} · ${(ms / 1000).toFixed(1)}s`)
    if (route.reason) console.log(`  依据：${route.reason}`)
    console.log(`  内容：${r.summary || '(无摘要)'}`)
    const text = r.ocr?.full_text?.trim()
    if (text) console.log(`  文字：${text.slice(0, 300).replace(/\n/g, ' / ')}`)
  }
} catch (e) {
  const msg = String(e.stderr || e.message || e).slice(0, 400)
  console.error('看失败：' + msg)
  process.exit(1)
}
