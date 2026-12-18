import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function dayStamp(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function clockStamp(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export class GatewayLogger {
  constructor(opts = {}) {
    this.dir = opts.dir || null;
    this.level = LEVELS[opts.level] ?? LEVELS.info;
    this.console = opts.console !== false;
    this.auditEnabled = opts.audit !== false;
    this.retainDays = Number(opts.retainDays ?? 14);
    this.lastPruneDay = '';
    if (this.dir) {
      fs.mkdirSync(this.dir, { recursive: true });
      this.pruneOldLogs();
    }
  }

  log(level, msg, meta) {
    const num = LEVELS[level] ?? LEVELS.info;
    if (num < this.level) return;
    const now = Date.now();
    const day = dayStamp(now);
    const suffix = meta !== undefined ? ' ' + (typeof meta === 'string' ? meta : safeJson(meta)) : '';
    const line = `${clockStamp(now)} [${level.toUpperCase()}] ${msg}${suffix}`;
    if (this.console) {
      if (num >= LEVELS.error) console.error(line);
      else if (num >= LEVELS.warn) console.warn(line);
      else console.log(line);
    }
    if (this.dir) {
      try {
        fs.appendFileSync(path.join(this.dir, `gateway-${day}.log`), line + '\n', 'utf8');
        if (day !== this.lastPruneDay) {
          this.lastPruneDay = day;
          this.pruneOldLogs(now);
        }
      } catch {
        // Logging failure must never crash the gateway
      }
    }
  }

  debug(msg, meta) { this.log('debug', msg, meta); }
  info(msg, meta) { this.log('info', msg, meta); }
  warn(msg, meta) { this.log('warn', msg, meta); }
  error(msg, meta) { this.log('error', msg, meta); }

  audit(entry) {
    if (!this.auditEnabled || !this.dir) return;
    const now = entry.ts ?? Date.now();
    const day = dayStamp(now);
    const row = { ts: new Date(now).toISOString(), ...entry };
    try {
      fs.appendFileSync(path.join(this.dir, `audit-${day}.jsonl`), JSON.stringify(row) + '\n', 'utf8');
    } catch {
      // Never throw on audit append failure
    }
  }

  tail({ type = 'gateway', lines = 50, chatId = '', level = '', traceId = '' } = {}) {
    if (!this.dir || !fs.existsSync(this.dir)) return [];
    const prefix = type === 'audit' ? 'audit-' : 'gateway-';
    const ext = type === 'audit' ? '.jsonl' : '.log';
    const files = fs.readdirSync(this.dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(ext))
      .sort()
      .reverse();
    if (files.length === 0) return [];

    const maxLines = Math.max(1, Math.min(500, Number(lines) || 50));
    const collected = [];
    for (const file of files) {
      if (collected.length >= maxLines) break;
      let content = '';
      try { content = fs.readFileSync(path.join(this.dir, file), 'utf8'); } catch { continue; }
      const rawLines = content.split('\n').filter(Boolean);
      for (let i = rawLines.length - 1; i >= 0 && collected.length < maxLines; i--) {
        const line = rawLines[i];
        if (type === 'audit') {
          try {
            const obj = JSON.parse(line);
            if (chatId && obj.chatId !== chatId) continue;
            if (traceId && obj.traceId !== traceId) continue;
            if (level && obj.action !== level) continue;
            collected.push(obj);
          } catch {
            continue;
          }
        } else {
          if (chatId && !line.includes(chatId)) continue;
          if (traceId && !line.includes(traceId)) continue;
          if (level && !line.includes(`[${level.toUpperCase()}]`)) continue;
          collected.push(line);
        }
      }
    }
    return collected.reverse();
  }

  pruneOldLogs(now = Date.now()) {
    if (!this.dir || !Number.isFinite(this.retainDays) || this.retainDays <= 0) return;
    const cutoff = now - this.retainDays * 86_400_000;
    try {
      for (const f of fs.readdirSync(this.dir)) {
        if (!/^(?:gateway-\d{4}-\d{2}-\d{2}\.log|audit-\d{4}-\d{2}-\d{2}\.jsonl)$/.test(f)) continue;
        const full = path.join(this.dir, f);
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) fs.unlinkSync(full);
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

function safeJson(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}
