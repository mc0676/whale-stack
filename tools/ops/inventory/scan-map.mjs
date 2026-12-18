#!/usr/bin/env node
/**
 * 生成「全图视野」地图 + 索引
 * - map.md：所有文件/脚本的清单（名称 + 一句话 + 路径）
 * - map-index.json：关键词 → 文件（给被动注入用）
 *
 * 用法：node scan-map.mjs [--root ~/.dsh]
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = os.homedir()
const ROOT = process.argv.includes('--root')
  ? process.argv[process.argv.indexOf('--root') + 1]
  : path.join(HOME, '.dsh')

const SKIP = new Set(['node_modules', '.git', 'sessions', 'media', 'shots', 'attachments', 'tmp-android', 'logs', 'backups', '.plugin-manager', 'relays', 'relay', 'profiles', 'storages', 'tmp-dsh', 'appearance', 'ref', 'downloads', 'node_modules'])

function describe(file, text) {
  const base = path.basename(file)
  // 优先取文件开头的注释/标题
  const lines = text.split('\n').filter(l => !l.startsWith('#!')).slice(0, 12)
  for (const l of lines) {
    const m = l.match(/^\s*(?:\/\/|#|\*\s|<!--)\s*(.{6,80})$/)
    if (m && !/^[=*#-]+$/.test(m[1].trim())) return m[1].trim().replace(/[。.]$/, '')
  }
  const h = text.match(/^#\s+(.{2,60})/m)
  if (h) return h[1].trim()
  return base.replace(/\.(mjs|js|md|json|txt)$/, '') + '（配置文件）'
}

function keywordsOf(name, desc) {
  const words = new Set()
  const push = (s) => { if (s && s.length >= 2 && s.length <= 12) words.add(s) }
  push(name.replace(/\.(mjs|js|md|json|txt)$/, ''))
  desc.split(/[，。、；：\s（）()【】]+/).forEach(w => { if (/[\u4e00-\u9fa5]/.test(w)) push(w) })
  return [...words].slice(0, 12)
}

const files = []
function walk(dir, depth = 0, topOnly = false) {
  if (depth > 3) return
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of ents) {
    if (SKIP.has(e.name) || e.name.startsWith('.') || e.name.startsWith('tmp-')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (topOnly && !['docs','data'].includes(e.name)) continue; walk(p, depth + 1); continue }
    if (!/\.(mjs|js|md|json|txt)$/.test(e.name)) continue
    let text = ''
    try { text = fs.readFileSync(p, 'utf8').slice(0, 4000) } catch { continue }
    const desc = describe(p, text)
    files.push({ path: p.replace(ROOT, '~/.dsh'), name: e.name, desc, keywords: keywordsOf(e.name, desc), size: text.length })
  }
}

// 手工登记的外部工具（不在常规扫描范围内）
const MANUAL = [
  { name: 'archify', path: '~/.dsh/tools/archify-main/archify-main/archify/bin/archify.mjs', desc: '画架构图/流程图/树/时序图：JSON → 可交互 HTML', keywords: ['架构图','流程图','画图','tree','architecture','时序'] },
  { name: 'dsh-mini-remote', path: '（未安装）', desc: 'A/B 跨机协作：主身在服务器、手在本机的方案', keywords: ['远程','跨机','主身','B端'] },
  { name: 'Navidrome', path: '（未安装）', desc: '音乐服务器（Subsonic 协议，手机 app 可用）', keywords: ['音乐','歌单','播放'] },
  { name: 'MySQL', path: '（规划）', desc: '结构化存储：会话/任务/日志/用量/成员', keywords: ['数据库','结构化','存储'] }
]

walk(ROOT, 0, true)
files.push(...MANUAL.map(m => ({ ...m, size: 0 })))

// 按目录分组生成 map.md
const groups = {}
for (const f of files) {
  const dir = path.dirname(f.path).replace('~/.dsh', '') || '/'
  ;(groups[dir] = groups[dir] || []).push(f)
}

let md = '# 全图视野（自动生成）\n\n> 我有什么：文件、脚本、能力。每次会话开头看一眼，知道东西在哪。\n\n'
for (const [dir, list] of Object.entries(groups).sort()) {
  md += `## ${dir || '/'}\n\n`
  for (const f of list.sort((a, b) => a.name.localeCompare(b.name))) {
    md += `- \`${f.name}\` —— ${f.desc}\n`
  }
  md += '\n'
}
md += `\n_共 ${files.length} 个文件，生成于 ${new Date().toLocaleString('zh-CN')}_\n`

const index = files.map(f => ({ name: f.name, path: f.path, desc: f.desc, keywords: f.keywords }))

fs.writeFileSync(path.join(ROOT, 'map.md'), md)
fs.writeFileSync(path.join(ROOT, 'map-index.json'), JSON.stringify(index, null, 2))
console.log(`地图：${files.length} 个文件 → ${path.join(ROOT, 'map.md')}`)
console.log(`索引：${index.length} 条 → ${path.join(ROOT, 'map-index.json')}`)
