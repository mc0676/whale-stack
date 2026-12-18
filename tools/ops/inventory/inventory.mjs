#!/usr/bin/env node
// inventory.mjs v2 —— 全图视野（系统清单）的唯一入口。
//
// 真源：~/.dsh/system-inventory.json（只能通过本工具的 add / set / rm / stamp 修改）
// 规范：~/.dsh/全图视野-规范.md（改清单前必须读，写命令需带 --ack=<规范哈希>）
//
// 读：  q 关键词 | list [关键词] | sql "SELECT …" | rules | discover
// 校验：check [--push] [--baseline] [--strict] [--verbose] [--json]
// 写：  add <section> '<json>' | set <id> <字段> <值> | rm <id> --reason=… | stamp <id>   （都要 --ack=）
// 生成：render（强制重生成）| sync（真源比生成物新才生成，给 cron 用）
//
// 生成物（全图视野.md / 全图视野-索引.md / inventory.db）禁止手改。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { execSync } from 'node:child_process'
const require = createRequire(import.meta.url)
process.emitWarning = () => {} // node:sqlite 仍是实验特性，静音警告
const { DatabaseSync } = require('node:sqlite')

const HOME = os.homedir()
const DSH = process.env.INVENTORY_DIR || path.join(HOME, '.dsh')
const F = {
  SRC: path.join(DSH, 'system-inventory.json'),
  OUT: path.join(DSH, '全图视野.md'),
  INDEX: path.join(DSH, '全图视野-索引.md'),
  RULES: path.join(DSH, '全图视野-规范.md'),
  DB: path.join(DSH, 'inventory.db'),
  CHANGELOG: path.join(DSH, 'inventory-changelog.jsonl'),
  HISTORY: path.join(DSH, 'inventory-check-history.jsonl'),
  REPORT_MD: path.join(DSH, 'inventory-check.md'),
  REPORT_JSON: path.join(DSH, 'inventory-check.json'),
  STATE: path.join(DSH, 'inventory-check-state.json'),
  LOCK: path.join(DSH, '.inventory.lock'),
  BAKDIR: path.join(DSH, 'bak', 'inventory'),
}

// ---------------------------------------------------------------- 常量
const STATUS = { active: '在用', disabled: '停用', deprecated: '弃用', planned: '计划', removed: '已删/不装' }
const EXPOSE = { local: '仅本机', blocked: '绑定对外但防火墙未放行', open: '防火墙已放行' }
const ALLOWED_FIELDS = new Set([
  'id', 'name', 'what', 'where', 'cmd', 'status', 'port', 'ports', 'optional_ports', 'expose', 'service',
  'check', 'secret_files', 'depends_on', 'cron_match', 'covers_globs', 'note', 'host',
])
const SETTABLE = [...ALLOWED_FIELDS].filter((k) => k !== 'id')
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/
const STALE_DAYS = 7 // 机器核验超过这么多天没通过 → 警告

// ---------------------------------------------------------------- 小工具
const SH_ENV = { ...process.env, PATH: '/usr/local/sbin:/usr/sbin:/sbin:/usr/local/bin:/usr/bin:/bin:' + (process.env.PATH || '') } // cron 的 PATH 里没有 /usr/sbin（ufw 在那）
const sh = (c) => {
  try { return execSync(c, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, env: SH_ENV }) } catch { return '' }
}
const today = () => new Date().toLocaleDateString('sv-SE')
const nowIso = () => new Date().toISOString()
const lt = (iso) => new Date(iso).toLocaleString('sv-SE') // 本地时间 YYYY-MM-DD HH:MM:SS（服务器 UTC+8）
const expand = (p) => (p.startsWith('~') ? path.join(HOME, p.slice(1)) : p)
const arr = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v])
const stable = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v))
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex')
const mtime = (p) => { try { return fs.statSync(p).mtimeMs } catch { return 0 } }
const readJsonl = (p, max = 100000) => {
  try { return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).slice(-max).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] }
}
const appendJsonl = (p, obj, keep = 0) => {
  fs.appendFileSync(p, JSON.stringify(obj) + '\n')
  if (keep) {
    const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean)
    if (lines.length > keep) fs.writeFileSync(p, lines.slice(-keep).join('\n') + '\n')
  }
}
const rulesHash = () => { try { return sha1(fs.readFileSync(F.RULES, 'utf8')).slice(0, 8) } catch { return 'norules' } }

function withLock(fn) {
  let fd
  try {
    try { if (Date.now() - fs.statSync(F.LOCK).mtimeMs > 60000) fs.unlinkSync(F.LOCK) } catch {}
    fd = fs.openSync(F.LOCK, 'wx')
  } catch { console.error('另一个 inventory 操作正在进行（锁 ' + F.LOCK + '），稍后重试'); process.exit(4) }
  // process.exit() 会绕过 finally，所以用 exit 事件兜底清锁
  const release = () => { try { fs.closeSync(fd) } catch {} try { fs.unlinkSync(F.LOCK) } catch {} }
  process.once('exit', release)
  try { return fn() } finally { release(); process.removeListener('exit', release) }
}

// ---------------------------------------------------------------- 文本版流程图
const CJK = /[ᄀ-ᅟ①-⓿⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/
const dw = (s) => { let n = 0; for (const ch of String(s)) n += CJK.test(ch) ? 2 : 1; return n }
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - dw(s)))
function wrapDisplay(text, width) {
  const tokens = String(text).match(/[A-Za-z0-9_./:•·\-]+|\s+|./gu) || []
  const out = []
  let line = '', w = 0
  for (const tk of tokens) {
    const tw = dw(tk)
    if (w + tw > width && line.trim()) { out.push(line.replace(/\s+$/, '')); line = tk.trimStart(); w = dw(line) } else { line += tk; w += tw }
  }
  if (line.trim()) out.push(line.replace(/\s+$/, ''))
  return out.length ? out : ['']
}
function flowText(section) {
  const INNER = 62
  const row = (c) => '│' + pad(c, INNER) + '│'
  const blank = '│' + ' '.repeat(INNER) + '│'
  const out = []
  section.items.forEach((it, i) => {
    out.push('┌' + '─'.repeat(INNER) + '┐', row(' ' + it.name), blank)
    for (const part of wrapDisplay(it.what, INNER - 4)) out.push(row('   ' + part))
    if (it.where) { out.push(blank); for (const part of wrapDisplay('模块：' + it.where, INNER - 4)) out.push(row('   ' + part)) }
    out.push('└' + '─'.repeat(INNER) + '┘')
    if (i < section.items.length - 1) out.push('      │', '      ▼')
  })
  return out
}

// ---------------------------------------------------------------- 读写真源
function load() {
  try { return JSON.parse(fs.readFileSync(F.SRC, 'utf8')) } catch (e) { console.error('读不了真源 ' + F.SRC + '：' + e.message); process.exit(2) }
}
function* items(d) { for (const s of d.sections || []) for (const it of s.items || []) yield { s, it, host: it.host || s.host || 'server' } }
const portsOf = (it) => [...arr(it.port), ...arr(it.ports)].map(Number)

function validate(d) {
  const issues = []
  const bad = (kind, id, msg) => issues.push({ level: 'ERROR', kind, id: id || '', msg })
  if (d.version !== 2) bad('data', '', 'version 必须是 2')
  if (!Array.isArray(d.sections)) { bad('data', '', 'sections 缺失'); return issues }
  const ids = new Set()
  const secIds = new Set()
  for (const s of d.sections) {
    if (!ID_RE.test(s.id || '')) bad('data', s.id, `分类 id 不合法：${s.id}`)
    if (secIds.has(s.id)) bad('data', s.id, `分类 id 重复：${s.id}`)
    secIds.add(s.id)
    if (!s.title || /\d/.test(s.title)) bad('data', s.id, `分类标题不能含数字（计数由 render 生成）：「${s.title}」`)
    if (!Array.isArray(s.items)) bad('data', s.id, `分类 ${s.id} 没有 items`)
  }
  for (const { s, it } of items(d)) {
    const id = it.id
    if (!ID_RE.test(id || '')) { bad('data', id, `[${s.id}] 条目 id 不合法或缺失：${it.name}（小写字母/数字/.-_，2–64 位）`); continue }
    if (ids.has(id)) bad('data', id, `id 重复：${id}`)
    ids.add(id)
    for (const k of Object.keys(it)) if (!ALLOWED_FIELDS.has(k)) bad('data', id, `${id} 含未知字段「${k}」`)
    if (!it.name || typeof it.name !== 'string') bad('data', id, `${id} 缺 name`)
    if (!it.what || typeof it.what !== 'string') bad('data', id, `${id} 缺 what`)
    if (!(it.status in STATUS)) bad('data', id, `${id} status「${it.status}」不在枚举 ${Object.keys(STATUS).join('/')}`)
    const ps = portsOf(it)
    for (const p of ps) if (!Number.isInteger(p) || p < 1 || p > 65535) bad('data', id, `${id} 端口不合法：${p}`)
    if (ps.length && !(it.expose in EXPOSE)) bad('data', id, `${id} 有端口但 expose 缺失或不在枚举 ${Object.keys(EXPOSE).join('/')}`)
    if (!ps.length && it.expose) bad('data', id, `${id} 没有端口却写了 expose`)
    if (it.service && !/^[A-Za-z0-9@._-]+$/.test(it.service)) bad('data', id, `${id} service 只写单元名（不带 .service 之外的内容）`)
    for (const c of arr(it.check)) if (typeof c !== 'string' || !(c.startsWith('/') || c.startsWith('~'))) bad('data', id, `${id} check 必须是绝对路径：${c}`)
    for (const sf of arr(it.secret_files)) {
      if (!sf || typeof sf.path !== 'string' || !(sf.path.startsWith('/') || sf.path.startsWith('~'))) bad('data', id, `${id} secret_files 每项要 {path:绝对路径, max_mode?:'600'}`)
      if (sf && sf.max_mode && !/^[0-7]{3}$/.test(sf.max_mode)) bad('data', id, `${id} secret_files.max_mode 要三位八进制`)
    }
    if (it.cron_match !== undefined && typeof it.cron_match !== 'string') bad('data', id, `${id} cron_match 要字符串`)
  }
  for (const { it } of items(d)) for (const dep of arr(it.depends_on)) if (!ids.has(dep)) bad('data', it.id, `${it.id} depends_on 指向不存在的 id：${dep}`)
  return issues
}

function atomicWrite(file, text) { const t = file + '.tmp'; fs.writeFileSync(t, text); fs.renameSync(t, file) }
function saveSrc(d) {
  const issues = validate(d)
  if (issues.length) { console.error('改后校验不通过，未写入：'); issues.slice(0, 12).forEach((i) => console.error('  ✗ ' + i.msg)); process.exit(2) }
  fs.mkdirSync(F.BAKDIR, { recursive: true })
  try { fs.copyFileSync(F.SRC, path.join(F.BAKDIR, `system-inventory.${new Date().toISOString().replace(/[:.]/g, '-')}.json`)) } catch {}
  const olds = fs.readdirSync(F.BAKDIR).filter((f) => f.startsWith('system-inventory.')).sort()
  for (const f of olds.slice(0, Math.max(0, olds.length - 10))) fs.unlinkSync(path.join(F.BAKDIR, f))
  d.updated = today()
  atomicWrite(F.SRC, JSON.stringify(d, null, 2) + '\n')
}

// ---------------------------------------------------------------- 规范强制阅读
function requireAck(args, what) {
  const h = rulesHash()
  if (args.flags.ack === h) return
  console.log('═'.repeat(60))
  console.log(`动清单（${what}）前必须先读规范。规范全文如下：`)
  console.log('═'.repeat(60))
  try { console.log(fs.readFileSync(F.RULES, 'utf8')) } catch { console.log('（找不到 ' + F.RULES + '）') }
  console.log('═'.repeat(60))
  console.log(`读完后，在原命令末尾加 --ack=${h} 重新执行即可。（规范改过，哈希会变，需重新读）`)
  process.exit(3)
}
const footer = () => console.log('\n（改清单前必读规范：node ~/.dsh/inventory.mjs rules）')

// ---------------------------------------------------------------- 系统探测
function scanListening() {
  const m = new Map() // port -> {addrs:Set, procs:Set}
  for (const line of sh('ss -ltnpH').split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length < 5) continue
    const local = f[3]
    const i = local.lastIndexOf(':')
    const port = Number(local.slice(i + 1))
    let addr = local.slice(0, i).replace(/^\[|\]$/g, '')
    if (addr === '*') addr = '0.0.0.0'
    if (!port) continue
    const e = m.get(port) || { addrs: new Set(), procs: new Set() }
    e.addrs.add(addr)
    const pm = line.match(/users:\(\("([^"]+)"/)
    if (pm) e.procs.add(pm[1])
    m.set(port, e)
  }
  return m
}
const isLoop = (a) => a === '127.0.0.1' || a === '::1' || a.startsWith('127.')
function ufwOpen() {
  const t = sh('ufw status')
  const active = /Status:\s*active/i.test(t)
  const ports = new Set(), ranges = []
  for (const line of t.split('\n')) {
    const m = line.match(/^(\d+)(?::(\d+))?(?:\/(tcp|udp))?\s+ALLOW(?:\s+IN)?\s+Anywhere\s*$/)
    if (!m || m[3] === 'udp') continue
    if (m[2]) ranges.push([+m[1], +m[2]]); else ports.add(+m[1])
  }
  return { known: t.trim().length > 0, active, allows: (p) => ports.has(p) || ranges.some(([a, b]) => p >= a && p <= b) }
}
function effectiveExpose(port, listening, ufw) {
  const e = listening.get(port)
  if (!e) return null
  if ([...e.addrs].every(isLoop)) return 'local'
  if (!ufw.known) return 'unknown'
  if (!ufw.active) return 'open'
  return ufw.allows(port) ? 'open' : 'blocked'
}
function systemctlActive(unit) { return sh(`systemctl is-active ${unit}`).trim() }
function globToRe(g) { return new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$') }

// ---------------------------------------------------------------- 校验
const SECRET_PATTERNS = [
  ['aliyun-ak', /(?:LTAI|AKID)[A-Za-z0-9]{12,}/],
  ['sk-key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['github-token', /\bghp_[A-Za-z0-9]{30,}/],
  ['assigned-secret', /(?:secret|passw(?:or)?d|token|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*['"][A-Za-z0-9+/_=.-]{8,}['"]/i], // 8 位起：曾因 16 位阈值漏掉 15 位的 OneBot token
]

function runCheck(d) {
  const issues = []
  const okIds = new Set()
  const add = (level, kind, id, msg, key) => issues.push({ level, kind, id: id || '', msg, key: key || `${kind}:${id}:${msg.slice(0, 60)}` })
  const disc = d.discover || {}
  const listening = scanListening()
  const ufw = ufwOpen()
  const crontab = sh('crontab -l')
  const cronLines = crontab.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(l))
  const registeredPorts = new Set(), registeredUnits = new Set()
  let unverifiable = 0, remote = 0, total = 0

  for (const v of validate(d)) add('ERROR', 'data', v.id, v.msg)

  for (const { it, host } of items(d)) {
    total++
    if (host !== 'server') { remote++; continue }
    for (const p of portsOf(it)) registeredPorts.add(p)
    if (it.service) registeredUnits.add(it.service.replace(/\.service$/, ''))
    // 密钥文件权限（不论状态）
    for (const sf of arr(it.secret_files)) {
      const p = expand(sf.path)
      try {
        const mode = fs.statSync(p).mode & 0o777
        const max = parseInt(sf.max_mode || '600', 8)
        if (mode & ~max & 0o777) add('ERROR', 'secret-perm', it.id, `${it.id}：${p} 权限 ${mode.toString(8)} 过宽（上限 ${(max).toString(8)}）`)
      } catch { add('ERROR', 'path', it.id, `${it.id}：密钥文件不存在 ${p}`) }
    }
    if (it.status !== 'active') continue
    let machine = 0, failed = false
    for (const c of arr(it.check)) {
      machine++
      if (fs.existsSync(expand(c))) continue
      failed = true; add('ERROR', 'path', it.id, `${it.id}（${it.name}）：路径不存在 ${expand(c)}`)
    }
    if (it.service) {
      machine++
      const st = systemctlActive(it.service)
      if (st !== 'active') { failed = true; add('ERROR', 'service', it.id, `${it.id}：systemd ${it.service} 状态 ${st || '未知'}（应为 active）`) }
    }
    for (const p of portsOf(it)) {
      machine++
      const eff = effectiveExpose(p, listening, ufw)
      if (eff === null) {
        if (it.optional_ports) add('WARN', 'port', it.id, `${it.id}：端口 ${p} 当前没在监听（optional）`)
        else { failed = true; add('ERROR', 'port', it.id, `${it.id}：端口 ${p} 没在监听`) }
      } else if (eff === 'unknown') {
        add('WARN', 'ufw', it.id, `ufw status 读不到，${it.id} 端口 ${p} 暴露面未校验`, 'ufw:unreadable')
      } else if (eff !== it.expose) {
        failed = true
        add('ERROR', 'expose', it.id, `${it.id}：端口 ${p} 实际暴露面=${eff}（${EXPOSE[eff]}），清单写的是 ${it.expose}`)
      }
    }
    if (it.cron_match) {
      machine++
      if (!cronLines.some((l) => l.includes(it.cron_match))) { failed = true; add('ERROR', 'cron', it.id, `${it.id}：crontab 里找不到「${it.cron_match}」`) }
    }
    if (!machine) unverifiable++
    else if (!failed) okIds.add(it.id)
  }

  // ---- 反向发现：系统里有、清单里没有
  const ignorePorts = new Set(arr(disc.ports_ignore).map(Number))
  const ignoreProcs = arr(disc.procs_ignore)
  for (const [p, e] of [...listening].sort((a, b) => a[0] - b[0])) {
    if (registeredPorts.has(p) || ignorePorts.has(p)) continue
    if ([...e.procs].some((n) => ignoreProcs.includes(n))) continue
    add('WARN', 'undeclared-port', '', `端口 ${p}（${[...e.procs].join('/') || '未知进程'}，绑 ${[...e.addrs].join('/')}）在监听但清单没登记`, `undeclared-port:${p}`)
  }
  const corpus = [...items(d)].map(({ it }) => [it.name, it.what, it.where, it.cmd, ...arr(it.check), it.cron_match].filter(Boolean).join(' ')).join('\n')
  const globs = [...items(d)].flatMap(({ it }) => arr(it.covers_globs)).concat(arr(disc.scripts_ignore)).map(globToRe)
  const sdir = disc.script_dir || DSH
  const exts = arr(disc.script_ext).length ? arr(disc.script_ext) : ['.mjs', '.js', '.sh', '.py']
  let files = []
  try { files = fs.readdirSync(sdir).filter((f) => exts.includes(path.extname(f)) && fs.statSync(path.join(sdir, f)).isFile()) } catch {}
  for (const f of files) {
    if (globs.some((re) => re.test(f)) || corpus.includes(f)) continue
    add('WARN', 'undeclared-script', '', `脚本 ${path.join(sdir, f)} 清单里没提到`, `undeclared-script:${f}`)
  }
  const ignoreUnits = arr(disc.units_ignore).map((x) => new RegExp('^(?:' + x + ')$'))
  for (const u of sh('systemctl list-units --type=service --state=running --no-legend --plain').split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean)) {
    const name = u.replace(/\.service$/, '')
    if (registeredUnits.has(name) || ignoreUnits.some((re) => re.test(name))) continue
    add('WARN', 'undeclared-unit', '', `systemd 服务 ${name} 在运行但清单没登记`, `undeclared-unit:${name}`)
  }
  for (const l of cronLines) {
    if ([...items(d)].some(({ it }) => it.cron_match && l.includes(it.cron_match))) continue
    add('WARN', 'undeclared-cron', '', `crontab 有一条清单没登记：${l.slice(0, 90)}`, `undeclared-cron:${sha1(l).slice(0, 8)}`)
  }
  // ---- nginx 死路由
  const vh = disc.nginx_vhost_dir
  if (vh && fs.existsSync(vh)) {
    for (const f of fs.readdirSync(vh).filter((x) => x.endsWith('.conf'))) {
      let loc = ''
      fs.readFileSync(path.join(vh, f), 'utf8').split('\n').forEach((line, i) => {
        const lm = line.match(/^\s*location\s+(?:[=~*^]+\s+)?(\S+)/)
        if (lm) loc = lm[1]
        const pm = line.match(/^\s*proxy_pass\s+https?:\/\/(?:127\.0\.0\.1|localhost|10\.0\.0\.15):(\d+)/)
        if (pm && !listening.has(Number(pm[1]))) {
          const known = arr(disc.dead_route_ok).find((x) => x.file === f && x.location === loc)
          if (known) add('WARN', 'dead-route-known', '', `nginx ${f}:${i + 1} location ${loc} → 端口 ${pm[1]} 没在监听（已知：${known.reason}）`, `dead-route-known:${f}:${loc}`)
          else add('ERROR', 'dead-route', '', `nginx ${f}:${i + 1} location ${loc || '?'} → 端口 ${pm[1]} 没在监听（死路由）`, `dead-route:${f}:${loc}:${pm[1]}`)
        }
      })
    }
  }
  // ---- 脚本里硬编码密钥（只报文件:行与类型，不输出值）
  const scanFiles = []
  for (const g of arr(disc.secret_scan_dirs)) {
    try { for (const f of fs.readdirSync(g)) { const p = path.join(g, f); if (exts.includes(path.extname(f)) && fs.statSync(p).isFile() && f !== 'inventory.mjs') scanFiles.push(p) } } catch {}
  }
  const secIgnore = arr(disc.secret_scan_ignore)
  for (const p of scanFiles) {
    let lines = []
    try { lines = fs.readFileSync(p, 'utf8').split('\n') } catch { continue }
    lines.forEach((ln, i) => {
      for (const [type, re] of SECRET_PATTERNS) {
        if (re.test(ln) && !secIgnore.some((x) => p.endsWith(x.file) && ln.includes(x.contains))) add('ERROR', 'hardcoded-secret', '', `${p}:${i + 1} 疑似硬编码密钥（${type}）——改读 600 权限配置文件`, `hardcoded-secret:${p}:${i + 1}:${type}`)
      }
    })
  }
  // ---- 生成物新鲜度
  const sm = mtime(F.SRC)
  for (const [label, p] of [['全图视野.md', F.OUT], ['索引', F.INDEX], ['inventory.db', F.DB]]) {
    if (mtime(p) + 1000 < sm) add('ERROR', 'stale-artifact', '', `${label} 比真源旧，跑 node ~/.dsh/inventory.mjs render`, `stale-artifact:${label}`)
  }
  try {
    const db = new DatabaseSync(F.DB, { readOnly: true })
    const n = db.prepare('SELECT count(*) AS n FROM items').get().n
    db.close()
    if (n !== total) add('ERROR', 'stale-artifact', '', `inventory.db 有 ${n} 条，真源有 ${total} 条`, 'stale-artifact:dbcount')
  } catch (e) { add('ERROR', 'stale-artifact', '', `inventory.db 读不了：${e.message}`, 'stale-artifact:db') }
  // ---- 核验时效
  const ver = loadVerified()
  let stale = 0
  for (const id of okIds) ver.set(id, nowIso())
  for (const { it, host } of items(d)) {
    if (host !== 'server' || it.status !== 'active') continue
    const t = ver.get(it.id)
    if (t && (Date.now() - Date.parse(t)) / 86400000 > STALE_DAYS) stale++
  }
  if (stale) add('WARN', 'stale-verify', '', `${stale} 项机器核验已超过 ${STALE_DAYS} 天没通过`, 'stale-verify')
  return { issues, okIds: [...okIds], stats: { total, remote, unverifiable, machineOk: okIds.size } }
}

function loadVerified() {
  const m = new Map()
  for (const h of readJsonl(F.HISTORY, 200)) for (const id of h.ok_ids || []) m.set(id, h.ts)
  for (const c of readJsonl(F.CHANGELOG)) if (c.action === 'stamp') m.set(c.id, c.ts)
  return m
}

// ---------------------------------------------------------------- 生成
function render() {
  const d = load()
  const v = validate(d)
  if (v.length) { console.error('真源校验不通过，拒绝生成：'); v.slice(0, 15).forEach((i) => console.error('  ✗ ' + i.msg)); process.exit(2) }
  const hash = rulesHash()
  const ver = loadVerified()
  const flat = [...items(d)]
  const total = flat.length
  const chk = (() => { try { return JSON.parse(fs.readFileSync(F.REPORT_JSON, 'utf8')) } catch { return null } })()

  // 变更日志：和上次建库时的快照对比
  logDiff(d)

  const lines = []
  lines.push('<!-- 自动生成，禁止手改。改清单：node ~/.dsh/inventory.mjs add|set|rm（需先读规范）。 -->')
  lines.push('# 全图视野')
  lines.push('')
  lines.push(`> 更新 ${d.updated} · ${d.sections.length} 类 ${total} 项 · 真源 \`~/.dsh/system-inventory.json\` · **改前必读** \`~/.dsh/全图视野-规范.md\`（规范哈希 \`${hash}\`）`)
  const mach = chk ? `${chk.stats.machineOk}/${chk.stats.total - chk.stats.remote} 项服务器条目通过机器核验，${chk.stats.unverifiable} 项无法机验` : '尚无校验记录'
  lines.push(`> 校验：${chk ? `${lt(chk.ts).slice(0, 16)} · ❌${chk.errors} ⚠${chk.warnings} · ` : ''}${mach}（详见 \`inventory-check.md\`）`)
  lines.push('')
  if (d.diagram) {
    const flow = d.sections.find((x) => x.id === 'flow')
    lines.push('## 流程图（文本）', '')
    if (flow) lines.push('```text', ...flowText(flow), '```', '')
    lines.push(`可缩放版（HTML 架构图）：[${d.diagram.title}](${d.diagram.path})`, '')
    if (d.diagram.note) lines.push(`> ${d.diagram.note}`, '')
  }
  lines.push('## 目录', '')
  d.sections.forEach((s, i) => lines.push(`${i + 1}. ${s.title} —— ${s.items.length} 项`))
  lines.push('')
  d.sections.forEach((s, i) => {
    lines.push(`## ${i + 1}. ${s.title}`, '')
    lines.push('| id | 名称 | 是什么 | 位置 / 备注 | 状态 | 核验 |', '| --- | --- | --- | --- | --- | --- |')
    for (const it of s.items) {
      const ps = portsOf(it)
      let loc = it.cmd ? '`' + it.cmd + '`' : it.where || '—'
      if (ps.length) loc += ` · :${ps.join('/')} [${it.expose}]`
      if (it.note) loc += ` · ${it.note}`
      const t = ver.get(it.id)
      const vtxt = (it.host || s.host || 'server') !== 'server' ? '远端' : t ? lt(t).slice(0, 10) : '—'
      lines.push(`| ${it.id} | ${it.name} | ${it.what} | ${loc.replace(/\|/g, '\\|')} | ${STATUS[it.status]} | ${vtxt} |`)
    }
    lines.push('')
  })
  const exp = flat.filter(({ it }) => portsOf(it).length)
  lines.push('## 端口与暴露面（自动汇总）', '', '| 端口 | 条目 | 暴露面 | 说明 |', '| --- | --- | --- | --- |')
  for (const { it } of exp.sort((a, b) => portsOf(a.it)[0] - portsOf(b.it)[0])) lines.push(`| ${portsOf(it).join('/')} | ${it.id} | ${it.expose} | ${EXPOSE[it.expose]} |`)
  lines.push('', '> 暴露面只看服务器本机（绑定地址 + ufw）。腾讯云安全组在服务器上看不到，以实际可达性为准。', '')
  atomicWrite(F.OUT, lines.join('\n'))

  const idx = [`# 全图视野 · 索引`, '', `> ${d.updated} · ${d.sections.length} 类 ${total} 项 · 规范哈希 ${hash}`, '']
  d.sections.forEach((s) => idx.push(`- ${s.title}（${s.items.length}）`))
  idx.push('', '查东西：`node ~/.dsh/inventory.mjs q 关键词`（直接出结果，别翻 json）')
  idx.push('写 SQL：`node ~/.dsh/inventory.mjs sql "SELECT …"`（表 items / relations / ports / secrets / verifications / changelog，视图 v_exposed v_unverified v_deps）')
  idx.push('校验：`node ~/.dsh/inventory.mjs check`；改清单前必读：`node ~/.dsh/inventory.mjs rules`')
  if (chk) idx.push(`上次校验：${lt(chk.ts).slice(0, 16)} ❌${chk.errors} ⚠${chk.warnings}`)
  atomicWrite(F.INDEX, idx.join('\n') + '\n')

  buildDb(d, ver, hash)
  console.log(`已生成 全图视野.md + 索引 + inventory.db（${d.sections.length} 类 ${total} 项）`)
}

function snapshotOld() {
  try {
    const db = new DatabaseSync(F.DB, { readOnly: true })
    const rows = db.prepare('SELECT id, h, name FROM items').all()
    db.close()
    return new Map(rows.map((r) => [r.id, r]))
  } catch { return null }
}
function logDiff(d) {
  const old = snapshotOld()
  const by = process.env.INVENTORY_BY || 'tool'
  const ts = nowIso()
  const cur = new Map([...items(d)].map(({ it }) => [it.id, it]))
  if (!old) { appendJsonl(F.CHANGELOG, { ts, action: 'init', id: '*', detail: `v2 初始化，${cur.size} 项`, by }); return }
  for (const [id, it] of cur) {
    if (!old.has(id)) appendJsonl(F.CHANGELOG, { ts, action: 'added', id, detail: it.name, by })
    else if (old.get(id).h !== sha1(stable(it))) appendJsonl(F.CHANGELOG, { ts, action: 'changed', id, detail: it.name, by })
  }
  for (const [id, r] of old) if (!cur.has(id)) appendJsonl(F.CHANGELOG, { ts, action: 'removed', id, detail: r.name, by })
}

function buildDb(d, ver, hash) {
  const tmp = F.DB + '.tmp'
  for (const x of [tmp, tmp + '-journal']) try { fs.unlinkSync(x) } catch {}
  const db = new DatabaseSync(tmp)
  db.exec(`
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE items(
      id TEXT PRIMARY KEY, ord INTEGER, section TEXT, section_title TEXT, host TEXT,
      name TEXT, what TEXT, loc TEXT, cmd TEXT, status TEXT, expose TEXT, ports TEXT,
      service TEXT, check_paths TEXT, cron_match TEXT, depends_on TEXT, note TEXT, h TEXT, verified TEXT);
    CREATE TABLE relations(src TEXT, dst TEXT, kind TEXT);
    CREATE TABLE ports(port INTEGER, item_id TEXT, expose TEXT);
    CREATE TABLE secrets(item_id TEXT, path TEXT, max_mode TEXT);
    CREATE TABLE verifications(item_id TEXT, ts TEXT, source TEXT);
    CREATE TABLE changelog(ts TEXT, action TEXT, id TEXT, detail TEXT, by TEXT);
    CREATE INDEX i_items_section ON items(section);
    CREATE INDEX i_ports ON ports(port);
    CREATE VIEW v_exposed AS SELECT p.port, i.id, i.name, p.expose FROM ports p JOIN items i ON i.id=p.item_id ORDER BY p.port;
    CREATE VIEW v_unverified AS SELECT id, section, name FROM items WHERE host='server' AND status='active' AND verified IS NULL;
    CREATE VIEW v_deps AS SELECT a.id AS id, a.name AS name, b.id AS depends_on_id, b.name AS depends_on_name FROM relations r JOIN items a ON a.id=r.src JOIN items b ON b.id=r.dst WHERE r.kind='depends_on';
  `)
  const insI = db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
  const insR = db.prepare('INSERT INTO relations VALUES(?,?,?)')
  const insP = db.prepare('INSERT INTO ports VALUES(?,?,?)')
  const insS = db.prepare('INSERT INTO secrets VALUES(?,?,?)')
  db.exec('BEGIN')
  let n = 0
  for (const { s, it, host } of items(d)) {
    const ps = portsOf(it)
    insI.run(it.id, n++, s.id, s.title, host, it.name, it.what, it.where ?? null, it.cmd ?? null, it.status, it.expose ?? null,
      ps.join(',') || null, it.service ?? null, arr(it.check).join(',') || null, it.cron_match ?? null,
      arr(it.depends_on).join(',') || null, it.note ?? null, sha1(stable(it)), (ver.get(it.id) ? lt(ver.get(it.id)).slice(0, 10) : null))
    for (const dep of arr(it.depends_on)) insR.run(it.id, dep, 'depends_on')
    for (const p of ps) insP.run(p, it.id, it.expose)
    for (const sf of arr(it.secret_files)) insS.run(it.id, sf.path, sf.max_mode || '600')
  }
  const insV = db.prepare('INSERT INTO verifications VALUES(?,?,?)')
  for (const h of readJsonl(F.HISTORY, 200)) for (const id of h.ok_ids || []) insV.run(id, h.ts, 'auto')
  for (const c of readJsonl(F.CHANGELOG)) if (c.action === 'stamp') insV.run(c.id, c.ts, 'manual')
  const insC = db.prepare('INSERT INTO changelog VALUES(?,?,?,?,?)')
  for (const c of readJsonl(F.CHANGELOG)) insC.run(c.ts, c.action, c.id, c.detail ?? null, c.by ?? null)
  const insM = db.prepare('INSERT INTO meta VALUES(?,?)')
  for (const [k, v] of Object.entries({ built_at: nowIso(), json_updated: d.updated, item_count: String(n), rules_hash: hash })) insM.run(k, v)
  db.exec('COMMIT')
  db.close()
  fs.renameSync(tmp, F.DB)
}

function sync(quiet) {
  const stale = [F.OUT, F.INDEX, F.DB].some((p) => mtime(p) + 1000 < mtime(F.SRC))
  if (stale) withLock(render)
  else if (!quiet) console.log('生成物已是最新')
}

// ---------------------------------------------------------------- 查询
function fmtRows(rows) {
  if (!rows.length) return console.log('没有匹配')
  const cols = Object.keys(rows[0])
  const w = Object.fromEntries(cols.map((c) => [c, Math.min(46, Math.max(dw(c), ...rows.map((r) => dw(String(r[c] ?? '')))))]))
  const cut = (v, n) => { const s = String(v ?? ''); return dw(s) <= n ? s : [...s].slice(0, n - 1).join('') + '…' }
  console.log(cols.map((c) => pad(c, w[c])).join('  '))
  console.log(cols.map((c) => '─'.repeat(w[c])).join('  '))
  for (const r of rows) console.log(cols.map((c) => pad(cut(r[c], w[c]), w[c])).join('  '))
  console.log(`\n${rows.length} 行`)
}
function openDb() { sync(true); return new DatabaseSync(F.DB, { readOnly: true }) }
function q(kw) {
  if (!kw) return console.error('用法: node ~/.dsh/inventory.mjs q 关键词')
  const db = openDb()
  const like = '%' + kw + '%'
  const rows = db.prepare(`SELECT section_title AS 类, id, name AS 名称, what AS 是什么, COALESCE(cmd, loc) AS 位置, status AS 状态, COALESCE(verified,'—') AS 核验
    FROM items WHERE id LIKE ? OR name LIKE ? OR what LIKE ? OR loc LIKE ? OR cmd LIKE ? OR note LIKE ? OR section_title LIKE ? OR service LIKE ?
    ORDER BY ord LIMIT 60`).all(like, like, like, like, like, like, like, like)
  db.close()
  fmtRows(rows); footer()
}
function sqlCmd(str) {
  if (!str) return console.error('用法: node ~/.dsh/inventory.mjs sql "SELECT …"')
  if (!/^\s*(select|with|pragma\s+table_info)/i.test(str) || /;\s*\S/.test(str)) return console.error('只允许单条 SELECT / WITH 查询')
  const db = openDb()
  try { fmtRows(db.prepare(str).all()) } catch (e) { console.error('SQL 出错：' + e.message) } finally { db.close() }
  footer()
}
function list(kw) {
  const d = load(); const k = (kw || '').toLowerCase(); let n = 0
  for (const s of d.sections) {
    const hits = s.items.filter((it) => !k || [it.id, it.name, it.what, it.where, it.cmd, it.note].filter(Boolean).join(' ').toLowerCase().includes(k))
    if (!hits.length) continue
    console.log(`\n## ${s.title}`)
    for (const it of hits) { n++; console.log(`- [${it.id}] ${it.name} —— ${it.what}${it.where ? '（' + it.where + '）' : ''} [${STATUS[it.status]}]`) }
  }
  if (!n) console.log('没找到'); footer()
}

// ---------------------------------------------------------------- check 命令
function sendQQ(text) {
  const y = fs.readFileSync(path.join(DSH, 'profiles/web/cordis.patch.yml'), 'utf8')
  const tok = y.match(/accessToken:\s*([^\s]+)/)?.[1]
  const owner = y.match(/adminUsers:\s*\[\s*"?(\d+)"?/)?.[1]
  if (!tok || !owner) throw new Error('取不到 token/owner')
  return fetch('http://127.0.0.1:3000/send_private_msg', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ user_id: owner, message: [{ type: 'text', data: { text } }] }), signal: AbortSignal.timeout(8000),
  }).then((r) => r.json())
}

async function check(args) {
  const d = load()
  const { issues, okIds, stats } = runCheck(d)
  const errors = issues.filter((i) => i.level === 'ERROR')
  const warns = issues.filter((i) => i.level === 'WARN')
  const ts = nowIso()
  const report = { ts, errors: errors.length, warnings: warns.length, stats, issues }

  // 报告文件
  const md = ['# 全图视野 · 校验报告', '', `> ${lt(ts)} · ${errors.length ? '❌' : '✅'} 错误 ${errors.length} · ⚠ 警告 ${warns.length} · ${stats.machineOk}/${stats.total - stats.remote} 项服务器条目通过机器核验 · ${stats.unverifiable} 项无法机验 · ${stats.remote} 项在远端（Windows）不校验`, '']
  for (const [title, list_] of [['错误（必须当轮处理）', errors], ['警告（当轮登记或进 ignore）', warns]]) {
    if (!list_.length) continue
    md.push(`## ${title}`, '')
    for (const i of list_) md.push(`- \`${i.kind}\` ${i.msg}`)
    md.push('')
  }
  if (!issues.length) md.push('全部正常。', '')
  atomicWrite(F.REPORT_MD, md.join('\n'))
  atomicWrite(F.REPORT_JSON, JSON.stringify(report))
  appendJsonl(F.HISTORY, { ts, errors: errors.length, warnings: warns.length, ok_ids: okIds, issue_keys: issues.map((i) => i.key) }, 200)

  // 终端输出
  if (args.flags.json) console.log(JSON.stringify(report, null, 1))
  else {
    console.log(`检查完成：${stats.machineOk}/${stats.total - stats.remote} 项通过机验 · ❌ ${errors.length} · ⚠ ${warns.length} · 无法机验 ${stats.unverifiable} · 远端 ${stats.remote}`)
    const lim = args.flags.verbose ? 1e9 : 25
    errors.slice(0, lim).forEach((i) => console.log('  ✗ ' + i.msg))
    warns.slice(0, lim).forEach((i) => console.log('  ! ' + i.msg))
    if (errors.length + warns.length > lim * 2) console.log('  …（--verbose 看全部，或读 ~/.dsh/inventory-check.md）')
  }
  // 推送：只推「新出现」的问题
  let state = {}
  try { state = JSON.parse(fs.readFileSync(F.STATE, 'utf8')) } catch {}
  const seen = new Set(state.reported || [])
  const fresh = issues.filter((i) => !seen.has(i.key))
  if (args.flags.baseline) {
    atomicWrite(F.STATE, JSON.stringify({ reported: issues.map((i) => i.key), ts }))
    console.log(`已设基线：${issues.length} 条现存问题不再推送`)
  } else if (args.flags.push) {
    if (fresh.length) {
      const text = `【全图视野校验】新增 ${fresh.length} 条异常（❌${errors.length} ⚠${warns.length}）\n` + fresh.slice(0, 6).map((i) => `${i.level === 'ERROR' ? '✗' : '!'} ${i.msg}`.slice(0, 120)).join('\n') + (fresh.length > 6 ? `\n…还有 ${fresh.length - 6} 条` : '') + '\n详见服务器 ~/.dsh/inventory-check.md'
      try { const r = await sendQQ(text); console.log('已推送 QQ：', r.status) } catch (e) { console.log('推送失败：' + e.message) }
    }
    atomicWrite(F.STATE, JSON.stringify({ reported: issues.map((i) => i.key), ts })) // 已恢复的问题自动移出，复发时会再推
  }
  // 真源未变时只增量写入本次核验时间戳，不再全量重画 md 与重建全库
  const stale = [F.OUT, F.INDEX, F.DB].some((p) => mtime(p) + 1000 < mtime(F.SRC))
  if (stale) {
    withLock(render)
  } else if (okIds.length) {
    withLock(() => {
      const db = new DatabaseSync(F.DB)
      const insV = db.prepare('INSERT INTO verifications VALUES(?,?,?)')
      const updI = db.prepare('UPDATE items SET verified = ? WHERE id = ?')
      const dayTag = lt(ts).slice(0, 10)
      db.exec('BEGIN')
      for (const id of okIds) {
        insV.run(id, ts, 'auto')
        updI.run(dayTag, id)
      }
      db.exec('COMMIT')
      db.close()
    })
  }
  const bad = errors.length || (args.flags.strict && warns.length)
  process.exitCode = bad ? 1 : 0
}

function discover() {
  const { issues } = runCheck(load())
  const u = issues.filter((i) => i.kind.startsWith('undeclared') || i.kind === 'dead-route')
  if (!u.length) return console.log('没有未登记项，也没有死路由')
  u.forEach((i) => console.log((i.level === 'ERROR' ? '✗ ' : '! ') + i.msg))
}

// ---------------------------------------------------------------- 写命令
function parseValue(v) {
  if (v === undefined) return undefined
  if (/^(\[|\{|-?\d+$|true$|false$|null$)/.test(v)) { try { return JSON.parse(v) } catch {} }
  return v
}
function cmdAdd(args) {
  requireAck(args, 'add')
  const [secId, json] = args.pos
  const d = load(); const s = d.sections.find((x) => x.id === secId)
  if (!s) { console.error('没有这个分类：' + secId + '（可选：' + d.sections.map((x) => x.id).join(', ') + '）'); process.exit(2) }
  let it; try { it = JSON.parse(json) } catch { console.error('第二个参数要是 JSON'); process.exit(2) }
  if (!it.id) { console.error('必须带 id（小写字母/数字/.-_，稳定不变，别用序号）'); process.exit(2) }
  if (!it.status) it.status = 'active'
  s.items.push(it)
  withLock(() => { saveSrc(d); appendJsonl(F.CHANGELOG, { ts: nowIso(), action: 'add-cmd', id: it.id, detail: it.name, by: process.env.INVENTORY_BY || 'cli' }); render() })
  console.log(`已加入「${s.title}」：${it.id}。接下来跑 check，并确认没有新增 ERROR。`)
}
function cmdSet(args) {
  requireAck(args, 'set')
  const [id, field, ...rest] = args.pos
  if (!id || !field) { console.error('用法: set <id> <字段> <值>（值可写 JSON）'); process.exit(2) }
  if (id !== '_discover' && !SETTABLE.includes(field)) { console.error(`字段不可改：${field}。可改：${SETTABLE.join(' ')}（id 不可改）`); process.exit(2) }
  const d = load()
  if (id === '_discover') { // 改 discover 配置：set _discover <键> <值(JSON)>
    const v = parseValue(rest.join(' '))
    if (v === undefined || v === '') delete (d.discover || {})[field]; else (d.discover ||= {})[field] = v
    withLock(() => { saveSrc(d); appendJsonl(F.CHANGELOG, { ts: nowIso(), action: 'set-discover', id: field, detail: String(rest.join(' ')).slice(0, 120), by: process.env.INVENTORY_BY || 'cli' }); render() })
    console.log(`已更新 discover.${field}。注意：放宽忽略名单需要用户同意（见规范第 3 节）。`); return
  }
  const hit = [...items(d)].find(({ it }) => it.id === id)
  if (!hit) { console.error('没有这个 id：' + id); process.exit(2) }
  const val = parseValue(rest.join(' '))
  if (val === undefined || val === null || val === '') delete hit.it[field]; else hit.it[field] = val
  withLock(() => { saveSrc(d); appendJsonl(F.CHANGELOG, { ts: nowIso(), action: 'set-cmd', id, detail: `${field}=${String(rest.join(' ')).slice(0, 80)}`, by: process.env.INVENTORY_BY || 'cli' }); render() })
  console.log(`已更新 ${id}.${field}。接下来跑 check。`)
}
function cmdRm(args) {
  requireAck(args, 'rm')
  const [id] = args.pos
  if (!args.flags.reason) { console.error('必须带 --reason="为什么删"（能改成 status=removed 的优先改状态，别直接删）'); process.exit(2) }
  const d = load(); let ok = false
  for (const s of d.sections) { const i = s.items.findIndex((x) => x.id === id); if (i >= 0) { s.items.splice(i, 1); ok = true } }
  if (!ok) { console.error('没有这个 id：' + id); process.exit(2) }
  withLock(() => { saveSrc(d); appendJsonl(F.CHANGELOG, { ts: nowIso(), action: 'rm-cmd', id, detail: String(args.flags.reason), by: process.env.INVENTORY_BY || 'cli' }); render() })
  console.log('已删除 ' + id)
}
function cmdStamp(args) {
  requireAck(args, 'stamp')
  const [id] = args.pos
  const d = load()
  if (![...items(d)].some(({ it }) => it.id === id)) { console.error('没有这个 id：' + id); process.exit(2) }
  appendJsonl(F.CHANGELOG, { ts: nowIso(), action: 'stamp', id, detail: '人工核验', by: process.env.INVENTORY_BY || 'cli' })
  withLock(render)
  console.log(`已记录 ${id} 的人工核验（只有你真的亲自验证过才能盖章）`)
}

// ---------------------------------------------------------------- 入口
function parseArgs(argv) {
  const pos = [], flags = {}
  for (const a of argv) {
    const m = a.match(/^--([a-z-]+)(?:=(.*))?$/)
    if (m) flags[m[1]] = m[2] === undefined ? true : m[2]; else pos.push(a)
  }
  return { pos, flags }
}
const [cmd, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)
switch (cmd) {
  case 'render': withLock(render); break
  case 'sync': sync(!!args.flags.quiet); break
  case 'q': q(args.pos[0]); break
  case 'sql': sqlCmd(args.pos[0]); break
  case 'list': list(args.pos[0]); break
  case 'check': await check(args); break
  case 'discover': discover(); break
  case 'rules': console.log(fs.readFileSync(F.RULES, 'utf8')); console.log(`\n（规范哈希：${rulesHash()}；写命令需 --ack=${rulesHash()}）`); break
  case 'add': cmdAdd(args); break
  case 'set': cmdSet(args); break
  case 'rm': cmdRm(args); break
  case 'stamp': cmdStamp(args); break
  default:
    console.log('用法：\n  读：q 关键词 | list [关键词] | sql "SELECT …" | rules | discover\n  校验：check [--push] [--baseline] [--strict] [--verbose] [--json]\n  写（需先读规范，加 --ack=哈希）：add <分类> \'<json>\' | set <id> <字段> <值> | rm <id> --reason=… | stamp <id>\n  生成：render | sync')
}
