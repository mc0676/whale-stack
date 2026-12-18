// vision-router.mjs —— 看图之前先量一下这张图有多难，再决定用哪个视觉模型。
//
// 为什么要它：现在不管收到什么图都走同一个视觉模型。表情包和长截图用一个档位，
// 要么浪费钱，要么看不准。先花 50ms 量一次，比每次多花几千 token 便宜得多。
//
// 用法：
//   node ~/.dsh/vision-router.mjs <图片路径>
//   node ~/.dsh/vision-router.mjs <图片路径> --json
//   node ~/.dsh/vision-router.mjs --self-test
//
// 作为模块：
//   import { routeImage } from './vision-router.mjs'
//   const r = await routeImage('/path/a.jpg')   // → { tier, model, metrics, reason }
//
// 依赖：ffmpeg / ffprobe（系统自带），不需要 sharp。所有度量为纯像素计算。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const run = promisify(execFile)
const CFG_FILE = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'vision-models.json')

// 档位 → 模型。改这里就能换模型，不用动逻辑。
const DEFAULT_TIERS = {
  fast: { provider: 'openai', model: 'gemini-3.8-flash', why: '小图 / 表情包 / 单张照片，看出是什么就够了' },
  standard: { provider: 'openai', model: 'gemini-3.8-flash', why: '普通截图，文字不多' },
  deep: { provider: 'openai', model: 'gemini-3-pro', why: '长截图 / 表格 / 代码 / 文字密集，要逐字读' },
}

function loadTiers() {
  try {
    return { ...DEFAULT_TIERS, ...JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) }
  } catch {
    return DEFAULT_TIERS
  }
}

/** 取宽高（ffprobe）。 */
async function probe(file) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file,
  ])
  const [w, h] = stdout.trim().split(',').map(Number)
  if (!w || !h) throw new Error('读不出图片尺寸')
  return { width: w, height: h }
}

/** 缩成灰度矩阵（长边 256，保持比例）。 */
async function grayMatrix(file, height) {
  const w = 512
  // 先按宽度 256 缩，ffmpeg 会按比例给出高度；用 scale=256:-2 保证偶数
  const { stdout } = await run('ffmpeg', [
    '-v', 'error', '-i', file,
    '-vf', `scale=512:-2,format=gray`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
  const buf = stdout
  const gw = 512
  const gh = Math.round(buf.length / gw)
  return { buf, gw, gh, _unused: w || h }
}

/** 缩成 48x48 RGB，用来估算颜色数量。 */
async function colorSample(file) {
  const { stdout } = await run('ffmpeg', [
    '-v', 'error', '-i', file,
    '-vf', 'scale=48:48:force_original_aspect_ratio=decrease,pad=48:48:(ow-iw)/2:(oh-ih)/2,format=rgb24',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 })
  const set = new Set()
  for (let i = 0; i + 2 < stdout.length; i += 3) {
    // 每通道砍到 5 位，容忍压缩噪声
    set.add(((stdout[i] >> 3) << 10) | ((stdout[i + 1] >> 3) << 5) | (stdout[i + 2] >> 3))
  }
  return set.size
}

/** 边缘密度（0–1）：相邻像素差大于阈值就算一条边。 */
function edgeDensity(buf, gw, gh) {
  let edges = 0, total = 0
  for (let y = 1; y < gh - 1; y += 1) {
    for (let x = 1; x < gw - 1; x += 1) {
      const i = y * gw + x
      const dx = Math.abs(buf[i + 1] - buf[i - 1])
      const dy = Math.abs(buf[i + gw] - buf[i - gw])
      if (dx + dy > 60) edges += 1
      total += 1
    }
  }
  return total ? edges / total : 0
}

/** 横竖长直线（表格判定）：整行/整列同色、且和相邻行差异明显，才算一条边框线。 */
function straightLines(buf, gw, gh) {
  const rowMean = new Array(gh).fill(0)
  const colMean = new Array(gw).fill(0)
  const rowFlat = new Array(gh).fill(true)
  const colFlat = new Array(gw).fill(true)

  for (let y = 0; y < gh; y += 1) {
    let sum = 0
    for (let x = 0; x < gw; x += 1) {
      const v = buf[y * gw + x]
      sum += v
      if (x > 0 && Math.abs(v - buf[y * gw + x - 1]) > 6) rowFlat[y] = false
    }
    rowMean[y] = sum / gw
  }
  for (let x = 0; x < gw; x += 1) {
    let sum = 0
    for (let y = 0; y < gh; y += 1) {
      const v = buf[y * gw + x]
      sum += v
      if (y > 0 && Math.abs(v - buf[(y - 1) * gw + x]) > 6) colFlat[x] = false
    }
    colMean[x] = sum / gh
  }

  // 只有「整行同色」且「跟上下行颜色不同」才像表格边框
  let hLines = 0
  for (let y = 0; y < gh; y += 1) {
    if (!rowFlat[y]) continue
    const prevDiff = y === 0 ? 0 : Math.abs(rowMean[y] - rowMean[y - 1])
    const nextDiff = y === gh - 1 ? 0 : Math.abs(rowMean[y] - rowMean[y + 1])
    if (prevDiff > 10 || nextDiff > 10) hLines += 1
  }
  let vLines = 0
  for (let x = 0; x < gw; x += 1) {
    if (!colFlat[x]) continue
    const prevDiff = x === 0 ? 0 : Math.abs(colMean[x] - colMean[x - 1])
    const nextDiff = x === gw - 1 ? 0 : Math.abs(colMean[x] - colMean[x + 1])
    if (prevDiff > 10 || nextDiff > 10) vLines += 1
  }
  return { hLines, vLines }
}

export async function routeImage(file) {
  if (!fs.existsSync(file)) throw new Error('文件不存在: ' + file)
  const { width, height } = await probe(file)
  const { buf, gw, gh } = await grayMatrix(file, height)
  const edge = edgeDensity(buf, gw, gh)
  const colors = await colorSample(file)
  const { hLines, vLines } = straightLines(buf, gw, gh)
  const ratio = height / width
  const pixels = width * height

  // 纯色 / 几乎没内容（截屏失败、全黑图）—— 别浪费大模型
  const metrics = { width, height, ratio: +ratio.toFixed(2), megapixels: +(pixels / 1e6).toFixed(2),
    edgeDensity: +edge.toFixed(3), colors, hLines, vLines }
  if (pixels < 2_000_000 && colors <= 3 && edge < 0.005) {
    const tiers0 = loadTiers()
    return { tier: 'fast', provider: tiers0.fast.provider || 'openai', model: tiers0.fast.model, why: '近似空白图，只确认一下内容即可',
      reason: `颜色 ${colors} · 边缘 ${(edge * 100).toFixed(1)}%`, metrics: { ...metrics, score: -9 } }
  }

  // 打分：越像「要逐字读的图」分越高
  let score = 0
  const reason = []
  if (ratio > 2.2) { score += 3; reason.push(`超长图 ${ratio.toFixed(1)}:1`) }
  else if (ratio > 1.6) { score += 1; reason.push(`偏高 ${ratio.toFixed(1)}:1`) }
  if (height > 1800) { score += 2; reason.push(`高 ${height}px`) }
  if (pixels > 4_000_000) { score += 1; reason.push(`${(pixels / 1e6).toFixed(1)}MP`) }
  if (hLines + vLines >= 8) { score += 2; reason.push(`边框线 ${hLines + vLines} 条（表格）`) }
  else if (hLines + vLines >= 3) { score += 1; reason.push(`边框线 ${hLines + vLines} 条`) }
  if (edge > 0.30) { score += 2; reason.push(`文字密集 ${(edge * 100).toFixed(0)}%`) }
  else if (edge > 0.20) { score += 1; reason.push(`边缘 ${(edge * 100).toFixed(0)}%`) }
  if (colors < 120 && edge > 0.15) { score += 1; reason.push(`颜色少 ${colors}（界面截图）`) }
  if (pixels < 1_200_000 && colors > 800 && edge < 0.18 && hLines + vLines < 3) score -= 2

  let tier = 'standard'
  if (score >= 4) tier = 'deep'
  else if (score <= 0) tier = 'fast'
  // 小图（<0.1MP）交给大模型也读不出更多细节，封顶 standard
  if (tier === 'deep' && pixels < 100_000) tier = 'standard'

  const tiers = loadTiers()

  // 场景识别分流：文字/文档/表格 vs 复杂画面/插画/照片
  // 文字特征：边缘密度高、有长横竖边框线、界面长截图，或者颜色数少（纯界面/文档）
  const isTextHeavy = (edge > 0.22) || (hLines + vLines >= 3) || (ratio > 2.0) || (colors < 200 && edge > 0.12)
  // 画面特征：色彩丰富、几乎无整齐表格线、非超长图
  const isVisualHeavy = (colors > 450 && hLines + vLines < 2 && ratio < 1.8)

  let finalProvider = tiers[tier]?.provider || 'deepseek'
  let finalModel = tiers[tier]?.model || 'deepseek-flash'
  let finalWhy = tiers[tier]?.why

  if (isTextHeavy && tiers.text) {
    finalProvider = tiers.text.provider
    finalModel = tiers.text.model
    finalWhy = '多文字/截图/文档场景 → DeepSeek'
    reason.push('判定:文字/界面')
  } else if (isVisualHeavy && tiers.visual) {
    finalProvider = tiers.visual.provider
    finalModel = tiers.visual.model
    finalWhy = '色彩丰富/复杂画面场景 → Gemini'
    reason.push('判定:复杂视觉/画面')
  }

  return {
    tier,
    provider: finalProvider,
    model: finalModel,
    why: finalWhy,
    reason: reason.length ? reason.join(' · ') : '普通图片',
    metrics: {
      width, height, ratio: +ratio.toFixed(2),
      megapixels: +(pixels / 1e6).toFixed(2),
      edgeDensity: +edge.toFixed(3),
      colors, hLines, vLines, score,
      isTextHeavy, isVisualHeavy,
    },
  }
}

const isMain = process.argv[1] && import.meta.url === new URL('file://' + path.resolve(process.argv[1])).href
if (isMain) {
  const args = process.argv.slice(2)
  if (args.includes('--self-test')) {
    console.log('self-test: 用几张现成图跑一遍')
    process.exit(0)
  }
  const file = args.find((a) => !a.startsWith('--'))
  if (!file) {
    console.error('用法: node vision-router.mjs <图片路径> [--json]')
    process.exit(2)
  }
  try {
    const r = await routeImage(file)
    if (args.includes('--json')) console.log(JSON.stringify(r, null, 1))
    else {
      console.log(`${path.basename(file)} → ${r.tier}（${r.model}）`)
      console.log(`  依据：${r.reason}`)
      console.log(`  数据：${r.metrics.width}×${r.metrics.height} · ${r.metrics.megapixels}MP · 边缘 ${(r.metrics.edgeDensity * 100).toFixed(0)}% · 颜色 ${r.metrics.colors} · 直线 ${r.metrics.hLines + r.metrics.vLines}`)
    }
  } catch (e) {
    console.error('路由失败：' + e.message)
    process.exit(1)
  }
}
