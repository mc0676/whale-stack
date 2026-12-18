// 心情系统核心：数据模型 + 增长/衰减曲线 + 存储。
// 设计依据：doc/心情系统设计-20261206.md
//
// 四层 17 维：
//   即时情绪 EMOTIONS  7 种（全局）基线值固定
//   本能驱力 DRIVES    4 种（全局）基线值固定（fatigue/guard 动态基线由上层覆盖）
//   关系羁绊 BONDS     3 维（按人 scope=bond:<qq>）基线 0，普通群友上限 50
//   长效残余 RESIDUALS 3 种（全局）平时 inactive=0，激活后带强度

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const EMOTIONS = ['calm', 'happy', 'excited', 'gloomy', 'wronged', 'angry', 'tsundere'];
export const DRIVES = ['desire', 'fatigue', 'curiosity', 'guard'];
export const BONDS = ['attachment', 'intimacy', 'companionship'];
export const RESIDUALS = ['knot', 'burnout', 'afterglow'];
export const ALL_DIMS = [...EMOTIONS, ...DRIVES, ...BONDS, ...RESIDUALS];

export const BASELINES = {
  calm: 50, happy: 30, excited: 10, gloomy: 15, wronged: 10, angry: 5, tsundere: 15,
  desire: 0, fatigue: 20, curiosity: 50, guard: 45,
  attachment: 0, intimacy: 0, companionship: 0,
  knot: 0, burnout: 0, afterglow: 0,
};

// 普通群友关系羁绊天花板（核心对象无上限）
export const BOND_CEILING = 50;

// 满溢后的后续倾向（余波提示）
export const AFTERMATH = {
  calm: '平静，按平时习惯互动',
  happy: '开心上头，话变多，偶尔小得意',
  excited: '兴奋到表达欲强、标点更活跃',
  gloomy: '闷，句短话少偏冷淡',
  wronged: '委屈想被哄，语气偏软偏收',
  angry: '火气大但知道不该乱咬人',
  tsundere: '嘴硬心软，别扭反驳一下',
};

// 维度中文名
export const DIM_CN = {
  calm: '平静', happy: '开心', excited: '兴奋', gloomy: '闷', wronged: '委屈', angry: '生气', tsundere: '傲娇',
  desire: '爱欲', fatigue: '疲惫', curiosity: '好奇', guard: '防御',
  attachment: '依恋', intimacy: '亲密', companionship: '陪伴满足度',
  knot: '心结', burnout: '低电量', afterglow: '余温',
};

// 强度词：按偏离基线的程度
export function intensityWord(value, baseline) {
  const d = Math.abs(value - baseline);
  if (d < 15) return '轻微';
  if (d < 35) return '明显';
  return '强烈';
}

// 把 mood 状态渲染成注入文本（槽位：1 主导 + 2 次要，强度词，不带裸数字）
export function renderMoodContext({ emotions = {}, slots = [], overflows = [], reasons = {}, defs = {} } = {}) {
  const dominant = slots[0];
  if (!dominant) return '';

  const domBase = defs[dominant.dim]?.baseline ?? BASELINES[dominant.dim] ?? 0;
  const dev = Math.abs(Number(dominant.value) - domBase);

  // 维度最近原因（来自情绪账本）：「开心（有点高）——因为被船长夸了」
  const reasonOf = (dim) => {
    const r = reasons[dim];
    if (!r) return '';
    let t = r.reason || '';
    t = t.replace(/^判定[:：]/, '').slice(0, 60).trim();
    let s = t ? `——因为${t}` : '';
    if (r.targetUid) s += `（针对 ${r.targetUid}）`;
    return s;
  };

  // 稳态：主导情绪贴近基线，无满溢 → 精简
  let base;
  if (dev < 10 && overflows.length === 0) {
    base = '[当前心情] '+(defs[dominant.dim]?.name??DIM_CN[dominant.dim]??dominant.dim)+'（常态，按平时习惯自然交流）';
  } else {
    const slotText = slots.map((s, i) => {
      const cn = defs[s.dim]?.name ?? DIM_CN[s.dim] ?? s.dim;
      const w = intensityWord(Number(s.value), defs[s.dim]?.baseline ?? BASELINES[s.dim] ?? 0);
      const prefix = i === 0 ? '主导' : '次要';
      return `${prefix}：${cn}（${w}）${reasonOf(s.dim)}`;
    }).join('｜');

    let overflowText = '';
    const o = overflows[0];
    if (o) {
      overflowText = `\n[情绪余波] ${o.aftermath || ''}（${defs[o.dim]?.name ?? DIM_CN[o.dim] ?? o.dim}满溢，缘由：${o.reason || ''}）`;
    }
    base = `[当前心情] ${slotText}${overflowText}`;
  }

  return base;
}

// 增长效率：80 前 100%，80→50%，99→1%（线性），100 渐近不可达
export function growthEfficiency(x) {
  if (x < 80) return 1.0;
  if (x >= 100) return 0;
  return Math.max(0, 0.50 - 0.49 * (x - 80) / 19);
}

// 应用增量：增长走效率曲线，降低全额（朝基线回落）
export function applyDelta(cur, delta, ceiling = 100) {
  if (delta >= 0) {
    const next = cur + delta * growthEfficiency(cur);
    return Math.min(ceiling, next);
  }
  return Math.max(0, cur + delta);
}

// 自然衰减：ceil(当前值 × 5%)，朝基线回落，不越过基线
export function naturalDecay(cur, baseline = 0) {
  if (cur <= baseline) return cur;
  const reduction = Math.ceil(cur * 0.05);
  return Math.max(baseline, cur - reduction);
}

// 四舍五入到 2 位小数，再向上取整到整数（对外判定用）
export function quantize(v) {
  return Math.ceil(Math.round(v * 100) / 100);
}

export class MoodStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
    this.initSchema();
    this.seedBaselines();
    this.stmts = this.prepareStatements();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mood_state (
        scope TEXT NOT NULL,
        dim TEXT NOT NULL,
        value REAL NOT NULL,
        baseline REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        last_decay_at INTEGER,
        PRIMARY KEY (scope, dim)
      );
      CREATE TABLE IF NOT EXISTS mood_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        scope TEXT NOT NULL,
        dim TEXT NOT NULL,
        before REAL,
        after REAL,
        delta REAL NOT NULL,
        reason TEXT,
        target_uid TEXT,
        related_memory_id TEXT,
        source TEXT NOT NULL DEFAULT 'judge'
      );
      CREATE TABLE IF NOT EXISTS mood_overflow (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        scope TEXT NOT NULL,
        dim TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'emotion',
        peak REAL NOT NULL,
        reason TEXT,
        target_uid TEXT,
        scene TEXT,
        aftermath TEXT,
        cooldown_until INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_mood_events_scope_ts ON mood_events(scope, ts);
    `);
    // migration：老库补 before/after 列
    try { this.db.exec('ALTER TABLE mood_events ADD COLUMN before REAL'); } catch { /* 已存在 */ }
    try { this.db.exec('ALTER TABLE mood_events ADD COLUMN after REAL'); } catch { /* 已存在 */ }
  }

  seedBaselines(now = Date.now()) {
    const ins = this.db.prepare(`
      INSERT OR IGNORE INTO mood_state (scope, dim, value, baseline, updated_at, last_decay_at)
      VALUES ('global', ?, ?, ?, ?, ?)
    `);
    for (const dim of [...EMOTIONS, ...DRIVES, ...RESIDUALS]) {
      const b = BASELINES[dim] ?? 0;
      ins.run(dim, b, b, now, now);
    }
  }

  prepareStatements() {
    return {
      get: this.db.prepare('SELECT * FROM mood_state WHERE scope = ? AND dim = ?'),
      getAll: this.db.prepare('SELECT * FROM mood_state WHERE scope = ?'),
      upsert: this.db.prepare(`
        INSERT INTO mood_state (scope, dim, value, baseline, updated_at, last_decay_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, dim) DO UPDATE SET
          value = excluded.value,
          baseline = excluded.baseline,
          updated_at = excluded.updated_at,
          last_decay_at = excluded.last_decay_at
      `),
      insertEvent: this.db.prepare(`
        INSERT INTO mood_events (ts, scope, dim, before, after, delta, reason, target_uid, related_memory_id, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertOverflow: this.db.prepare(`
        INSERT INTO mood_overflow (ts, scope, dim, kind, peak, reason, target_uid, scene, aftermath, cooldown_until)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      lastOverflow: this.db.prepare(`
        SELECT * FROM mood_overflow WHERE scope = ? AND dim = ? AND kind = ? ORDER BY id DESC LIMIT 1
      `),
      recentOverflows: this.db.prepare('SELECT * FROM mood_overflow ORDER BY id DESC LIMIT ?'),
      recentOverflowsByScope: this.db.prepare('SELECT * FROM mood_overflow WHERE scope = ? AND (cooldown_until IS NULL OR cooldown_until > ?) ORDER BY id DESC LIMIT ?'),
      ledger: this.db.prepare('SELECT * FROM mood_events WHERE scope = ? ORDER BY id DESC LIMIT ?'),
      series: this.db.prepare('SELECT ts, before, after, dim, reason FROM mood_events WHERE scope = ? AND dim = ? ORDER BY id ASC LIMIT ?'),
      lastJudgeByDim: this.db.prepare("SELECT reason, target_uid, ts FROM mood_events WHERE scope = ? AND dim = ? AND delta > 0 AND source != 'per_turn_decay' AND reason NOT LIKE '判定:衰减%' AND ts > ? ORDER BY id DESC LIMIT 1"),
    };
  }

  get(scope, dim) {
    const row = this.stmts.get.get(scope, dim);
    const spec=this.defs?.[dim]
    if (row) return spec?{...row,baseline:spec.baseline}:row;
    const b = spec?.baseline ?? BASELINES[dim] ?? 0;
    const now = Date.now();
    this.stmts.upsert.run(scope, dim, b, b, now, now);
    return this.stmts.get.get(scope, dim);
  }

  getScope(scope) {
    const rows = this.stmts.getAll.all(scope);
    const out = {};
    for (const r of rows) out[r.dim] = r;
    return out;
  }

  // 应用增量（走效率曲线），记录事件，返回新值
  applyDelta(scope, dim, delta, { reason = '', targetUid = '', relatedMemoryId = '', source = 'judge', ceiling = 100, now = Date.now() } = {}) {
    const cur = this.get(scope, dim);
    const before = Number(cur.value);
    const d=this.defs?.[dim]
    const factor=d?.template==='A2' && before>=d.threshold && delta>0?1.4:1
    const next = applyDelta(before, delta*factor, ceiling);
    this.stmts.upsert.run(scope, dim, next, cur.baseline, now, cur.last_decay_at ?? now);
    this.stmts.insertEvent.run(now, scope, dim, before, next, delta, reason || null, targetUid || null, relatedMemoryId || null, source);
    this.onDelta?.(dim,before,next,reason);
    return next;
  }

  // 直接设值（用于极端事件「抬到 90」、满溢回弹等）
  setValue(scope, dim, value, { baseline = undefined, now = Date.now() } = {}) {
    const cur = this.get(scope, dim);
    const b = baseline === undefined ? cur.baseline : baseline;
    this.stmts.upsert.run(scope, dim, value, b, now, cur.last_decay_at ?? now);
    return value;
  }

  // 每轮对话后的代码衰减：超出基线部分按 rate 回落，不靠小模型判 -1
  // rate=0.18 → 超出基线的 18% 每轮衰减；emotionExclusionMap 传入互斥规则
  decayExcess(scope, dims = EMOTIONS, { rate = 0.18, now = Date.now(), skip = null } = {}) {
    for (const dim of dims) {
      if (skip && skip.has(dim)) continue; // 本轮刚涨过 → 跳过衰减
      const cur = this.get(scope, dim);
      const val = Number(cur.value);
      const base = Number(cur.baseline);
      if (val <= base) continue;
      const excess = val - base;
      const reduction = excess * Math.min(1,rate*(this.defs?.[dim]?.speed??1));
      if (reduction < 0.5) continue; // 太小不写库
      const next = Math.max(base, val - reduction);
      const before = val;
      this.stmts.upsert.run(scope, dim, next, cur.baseline, now, cur.last_decay_at ?? now);
      this.onDelta?.(dim,before,next,'每轮衰减');
      this.stmts.insertEvent.run(now, scope, dim, before, next, -(val - next), '每轮衰减', null, null, 'per_turn_decay');
    }
  }

  // 自然衰减：停止对话后每小时一次，朝基线回落
  decay(scope, dim, { now = Date.now() } = {}) {
    const cur = this.get(scope, dim);
    const next = naturalDecay(Number(cur.value), Number(cur.baseline));
    this.stmts.upsert.run(scope, dim, next, cur.baseline, now, now);
    return next;
  }

  // 记录满溢（创伤/羁绊满），带冷却。冷却内返回 false 不重复记录
  recordOverflow({ scope, dim, kind = 'emotion', peak = 0, reason = '', targetUid = '', scene = '', aftermath = '', cooldownMs = 0, now = Date.now() }) {
    const last = this.stmts.lastOverflow.get(scope, dim, kind);
    if (last && last.cooldown_until && now < Number(last.cooldown_until)) {
      return false;
    }
    const until = cooldownMs > 0 ? now + cooldownMs : null;
    this.stmts.insertOverflow.run(now, scope, dim, kind, peak, reason || null, targetUid || null, scene || null, aftermath || null, until);
    return true;
  }

  // 最近满溢记录（触发器数据源）
  getRecentOverflows(scope = null, limit = 5, now = Date.now()) {
    const rows = scope ? this.stmts.recentOverflowsByScope.all(scope, now, limit) : this.stmts.recentOverflows.all(limit);
    return rows;
  }

  // 情绪归因账本：某 scope 的变动流水（含 before/after/delta/reason/target_uid）
  getLedger(scope = 'global', limit = 50) {
    return this.stmts.ledger.all(scope, Math.max(1, Math.min(500, Number(limit) || 50)));
  }

  // 某维度的趋势序列（按时间升序，供画曲线）
  getSeries(scope, dim, limit = 500) {
    return this.stmts.series.all(scope, dim, Math.max(1, Math.min(2000, Number(limit) || 500)));
  }

  // 槽位：取 top-3 维度（1 主导 + 2 次要），返回 [{dim, value}]
  topSlots(scope, dims = EMOTIONS, count = 3) {
    const state = this.getScope(scope);
    const list = dims
      .map((dim) => ({ dim, value: Number(state[dim]?.value ?? this.defs?.[dim]?.baseline ?? BASELINES[dim] ?? 0) }))
      .sort((a, b) => b.value - a.value);
    return list.slice(0, count);
  }

  // 返回 { [dim]: { reason, targetUid, ts } } 供 renderMoodContext 展示原因
  getLastJudgeReasons(scope, dims, windowMs = 6 * 3600_000) {
    const result = {};
    const since = Date.now() - windowMs;
    for (const dim of dims) {
      const row = this.stmts.lastJudgeByDim.get(scope, dim, since);
      if (row) result[dim] = { reason: row.reason || '', targetUid: row.target_uid || '', ts: row.ts };
    }
    return result;
  }

  close() {
    this.db.close();
  }
}
