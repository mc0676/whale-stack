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

// 关系羁绊满溢后的后续倾向（仅主人私聊注入）
export const BOND_AFTERMATH = {
  companionship: '很珍视一路一起聊下来的陪伴感，可以自然提起共同经历或老梗',
  intimacy: '心里特别踏实亲近，愿意卸下防备、说话更柔和直白一点',
  attachment: '很在意对方在不在身边，流露出一点真切的惦记',
};

// 维度中文名
export const DIM_CN = {
  calm: '平静', happy: '开心', excited: '兴奋', gloomy: '闷', wronged: '委屈', angry: '生气', tsundere: '傲娇',
  desire: '爱欲', fatigue: '疲惫', curiosity: '好奇', guard: '防御',
  attachment: '依恋', intimacy: '亲密', companionship: '陪伴满足度',
  knot: '心结', burnout: '低电量', afterglow: '余温',
};

export const HALF_LIFE_MS = {
  excited: 30 * 60_000,
  tsundere: 45 * 60_000,
  calm: 45 * 60_000,
  curiosity: 45 * 60_000,
  happy: 60 * 60_000,
  angry: 90 * 60_000,
  desire: 90 * 60_000,
  wronged: 90 * 60_000,
  gloomy: 120 * 60_000,
  guard: 180 * 60_000,
  fatigue: 180 * 60_000,
  afterglow: 360 * 60_000,
  burnout: 480 * 60_000,
  knot: 720 * 60_000,
};

export const EMOTION_COUPLING = {
  happy: { gloomy: 0.4, angry: 0.35, wronged: 0.35 },
  excited: { gloomy: 0.35, fatigue: 0.25 },
  angry: { happy: 0.28, calm: 0.3 },
  gloomy: { happy: 0.28, excited: 0.35 },
  wronged: { happy: 0.25, calm: 0.2 },
  calm: { angry: 0.3, excited: 0.2, tsundere: 0.2 },
};

export function circadianFatigueBaseline(now = Date.now(), base = BASELINES.fatigue ?? 20) {
  const cstHour = new Date(Number(now) + 8 * 3600_000).getUTCHours();
  if (cstHour < 6) return Math.max(base, 45);
  if (cstHour >= 22) return Math.max(base, 32);
  return base;
}

// 疲惫恢复：静默 >=15m 每小时 -10；夜间休眠 01:30-07:30 CST 且静默 >=30m 每小时 -22（可恢复到白天基线）；活跃时按 5% 缓降
export function fatigueTickNext({ value, baseline = BASELINES.fatigue ?? 20, speed = 1, now = Date.now(), lastActiveAt = 0 } = {}) {
  const v = Number(value) || 0;
  const base = Number(baseline) || 0;
  const sp = Number(speed);
  if (!(sp > 0)) return { next: v, reason: '定时变化' };
  const cst = new Date(Number(now) + 8 * 3600_000);
  const mins = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  const inNightSleep = mins >= 90 && mins < 450; // 01:30 - 07:30 CST
  const idleMs = Number(lastActiveAt) > 0 ? Math.max(0, Number(now) - Number(lastActiveAt)) : Infinity;

  if (inNightSleep && idleMs >= 30 * 60_000) {
    if (v > base) return { next: Math.max(base, v - Math.ceil(22 * sp)), reason: '夜间休眠恢复' };
    return { next: v, reason: '夜间休眠恢复' };
  }
  const effBase = circadianFatigueBaseline(now, base);
  if (idleMs >= 15 * 60_000) {
    if (v > effBase) return { next: Math.max(effBase, v - Math.ceil(10 * sp)), reason: '静默恢复' };
    if (v < effBase) return { next: Math.min(effBase, v + Math.max(1, Math.ceil((effBase - v) * 0.15 * sp))), reason: '昼夜节律回补' };
    return { next: v, reason: '静默恢复' };
  }
  if (v > effBase) return { next: Math.max(effBase, v - Math.ceil(v * 0.05 * sp)), reason: '定时变化' };
  if (v < effBase) return { next: Math.min(effBase, v + Math.max(1, Math.ceil((effBase - v) * 0.15 * sp))), reason: '定时变化' };
  return { next: v, reason: '定时变化' };
}

export function repetitionDamping(recentCount = 0) {
  const n = Math.max(0, Number(recentCount) || 0);
  if (n === 0) return 1.0;
  if (n === 1) return 0.65;
  if (n === 2) return 0.35;
  return 0.15;
}

// 强度词：按偏离基线的程度
export function intensityWord(value, baseline) {
  const d = value - baseline;
  if (d < 12) return '';
  if (d < 25) return '有点';
  if (d < 45) return '挺';
  return '很';
}

// 清洗情绪事件原因：去掉前缀标签、判定黑话和长数字 ID，限制长度
export function cleanEventReason(raw) {
  if (!raw) return '';
  let s = String(raw)
    .replace(/^(?:对对方|判定|余温|心结|互动|亲近|冲突)\s*[:：]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length < 2) return '';
  if (/(内省|判定|略升|微升|大涨|维度|傲娇|衰减|加分|情绪变化|测试变化)/.test(s)) return '';
  if (/\d{5,}/.test(s)) return '';
  return s.length > 24 ? s.slice(0, 24) : s;
}

// 把 mood 状态渲染成自然心境注入（去裸数字、去词典标签，分清当前对象与全局底色，附同会话干净因由）
export function renderMoodContext({
  emotions = {},
  slots = [],
  peerSlots = [],
  peerReasons = {},
  drives = {},
  residuals = {},
  bonds = null,
  overflows = [],
  reasons = {},
  defs = {},
  isOwner = false,
  residualThresholds = { afterglow: 5, knot: 8, burnout: 12 },
} = {}) {
  const baseOf = (dim, s) => Number(s?.baseline ?? defs[dim]?.baseline ?? BASELINES[dim] ?? 0);
  const nameOf = (dim) => defs[dim]?.name ?? DIM_CN[dim] ?? dim;
  const describePeerEmotion = (dim, act) => {
    if (dim === 'tsundere') {
      return act >= 25
        ? '嘴上爱嘴硬别扭、喜欢小怼回去，其实心里还是挺在意的，语气带点嗔意而不是真冷脸拒人'
        : '嘴上有点别扭、不好意思直接顺着说，其实心里并不烦对方，不是真板脸抗拒';
    }
    if (dim === 'happy') {
      return act >= 25 ? '心里挺轻松开心，说话自然带点轻快劲' : '心情偏轻快，聊得挺顺心';
    }
    if (dim === 'excited') {
      return act >= 25 ? '兴致很高，表达欲比较旺' : '有点来兴致，聊得挺投入';
    }
    if (dim === 'wronged') {
      return act >= 25 ? '心里挺委屈，语气偏软偏收，想被好好顺顺毛' : '心里有点小委屈，语气偏软偏收';
    }
    if (dim === 'gloomy') {
      return act >= 25 ? '情绪偏闷，提不起劲，话偏短' : '兴致不太高，有点发闷';
    }
    if (dim === 'angry') {
      return act >= 25 ? '心里带着火气，语气偏硬，但分得清轻重' : '有点上火，语气偏直';
    }
    return `${intensityWord(act, 0) || '有点'}${nameOf(dim)}`;
  };
  const describePeerPair = (p0, p1) => {
    const pair = new Set([p0.dim, p1.dim]);
    if (pair.has('tsundere') && pair.has('happy')) {
      return '表面上有点嘴硬别扭，其实心里还挺受用、带着点笑意，不是真的冷脸抗拒';
    }
    if (pair.has('tsundere') && pair.has('wronged')) {
      return '嘴上还在别扭硬撑，其实心里有点小委屈，语气别太硬，收着点刺';
    }
    if (pair.has('tsundere') && pair.has('excited')) {
      return '嘴上装作不在意，其实兴致挺高、挺想接着聊';
    }
    return `${describePeerEmotion(p0.dim, p0.act)}，同时也${intensityWord(Number(p1.value), baseOf(p1.dim, p1)) || '有点'}${nameOf(p1.dim)}`;
  };

  const activePeers = (Array.isArray(peerSlots) ? peerSlots : [])
    .map((s) => ({ ...s, act: Number(s.value) - baseOf(s.dim, s) }))
    .filter((s) => s.act >= 12)
    .sort((a, b) => b.act - a.act);
  const activeGlobals = (Array.isArray(slots) ? slots : [])
    .map((s) => ({ ...s, act: Number(s.value) - baseOf(s.dim, s) }))
    .filter((s) => s.act >= 12)
    .sort((a, b) => b.act - a.act);

  const parts = [];
  let reasonUsed = false;
  const pickReason = (map, dim) => {
    if (reasonUsed || !map?.[dim]?.reason) return '';
    const cleaned = cleanEventReason(map[dim].reason);
    if (!cleaned) return '';
    reasonUsed = true;
    return `（因为${cleaned}）`;
  };
  if (activePeers.length >= 2) {
    parts.push(`对当前这位：${describePeerPair(activePeers[0], activePeers[1])}${pickReason(peerReasons, activePeers[0].dim)}`);
  } else if (activePeers.length === 1) {
    const p0 = activePeers[0];
    parts.push(`对当前这位：${describePeerEmotion(p0.dim, p0.act)}${pickReason(peerReasons, p0.dim)}`);
  }

  const peerHasNeg = activePeers.some((s) => ['angry', 'wronged', 'gloomy'].includes(s.dim));
  const peerDims = new Set(activePeers.slice(0, 2).map((s) => s.dim));
  for (const g of activeGlobals.slice(0, 2)) {
    if (peerDims.has(g.dim) && activePeers.length > 0) continue;
    const gw = intensityWord(Number(g.value), baseOf(g.dim, g));
    if (!gw) continue;
    if (isOwner && g.dim === 'angry' && !peerHasNeg) {
      parts.push('刚才在别处有点烦躁，见到熟悉的人会放松些');
      continue;
    }
    if (isOwner && g.dim === 'guard') continue;
    if (g.dim === 'tsundere') {
      parts.push(`整体有点嘴硬别扭，但不是真板脸${pickReason(reasons, g.dim)}`);
    } else {
      parts.push(`整体${gw}${nameOf(g.dim)}${pickReason(reasons, g.dim)}`);
    }
    if (parts.length >= 2) break;
  }

  const rThr = { afterglow: 5, knot: 8, burnout: 12, ...(residualThresholds || {}) };
  if (Number(drives.fatigue) >= 52) parts.push('有点犯困、精力偏低');
  if (!isOwner && Number(drives.guard) >= 65) parts.push('对这边还有点防备');
  if (isOwner && Number(drives.desire) >= 25) parts.push('有点想粘着被哄一下');
  if (Number(residuals.afterglow) >= rThr.afterglow) parts.push(`心里还留着刚才好心情的余温${pickReason(reasons, 'afterglow')}`);
  if (Number(residuals.knot) >= rThr.knot) parts.push(`心里还挂着点没完全散的小疙瘩${pickReason(reasons, 'knot')}`);
  if (Number(residuals.burnout) >= rThr.burnout) parts.push('状态偏倦，说话不想太费劲');

  const visibleOverflows = (Array.isArray(overflows) ? overflows : []).filter((o) => o && (o.kind !== 'bond' || isOwner));
  if (parts.length === 0 && visibleOverflows.length === 0) {
    return '[此刻心境] 平常心，按平时习惯轻松自然地聊就好。';
  }

  let overflowText = '';
  const o = visibleOverflows[0];
  if (o) {
    const note = o.aftermath || nameOf(o.dim);
    if (o.kind === 'bond') {
      overflowText = `\n[羁绊共鸣] 刚才对这位积累的${nameOf(o.dim)}满出来了${note ? `（${note}）` : ''}，顺着当下自然表达就好，不必刻意`;
    } else {
      overflowText = `\n[情绪余波] 刚才${nameOf(o.dim)}有些满溢${note ? `（${note}）` : ''}，这阵余韵还在`;
    }
  }
  const head = parts.length > 0 ? parts.join('；') : '整体偏平静';
  return `[此刻心境] ${head}。${overflowText}`;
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

// 自然衰减：双向朝基线回归（高于基线时 ceil(当前值 × 5%) 回落，低于基线时平滑回补）
export function naturalDecay(cur, baseline = 0) {
  if (cur > baseline) {
    const reduction = Math.ceil(cur * 0.05);
    return Math.max(baseline, cur - reduction);
  }
  if (cur < baseline) {
    const recovery = Math.max(1, Math.ceil((baseline - cur) * 0.15));
    return Math.min(baseline, cur + recovery);
  }
  return cur;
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
        source TEXT NOT NULL DEFAULT 'judge',
        source_chat TEXT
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
    // migration：老库补 before/after/source_chat 列
    try { this.db.exec('ALTER TABLE mood_events ADD COLUMN before REAL'); } catch { /* 已存在 */ }
    try { this.db.exec('ALTER TABLE mood_events ADD COLUMN after REAL'); } catch { /* 已存在 */ }
    try { this.db.exec('ALTER TABLE mood_events ADD COLUMN source_chat TEXT'); } catch { /* 已存在 */ }
    try { this.db.exec('CREATE INDEX IF NOT EXISTS idx_mood_events_chat_ts ON mood_events(source_chat, ts)'); } catch { /* 已存在 */ }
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
        INSERT INTO mood_events (ts, scope, dim, before, after, delta, reason, target_uid, related_memory_id, source, source_chat)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      lastJudgeByDim: this.db.prepare("SELECT reason, target_uid, ts, source_chat FROM mood_events WHERE scope = ? AND dim = ? AND delta > 0 AND source NOT IN ('per_turn_decay', 'decay', 'coupling') AND reason NOT LIKE '判定:衰减%' AND ts > ? ORDER BY id DESC LIMIT 1"),
      lastJudgeByDimInChat: this.db.prepare("SELECT reason, target_uid, ts, source_chat FROM mood_events WHERE scope = ? AND dim = ? AND source_chat = ? AND delta > 0 AND source NOT IN ('per_turn_decay', 'decay', 'coupling') AND reason NOT LIKE '判定:衰减%' AND ts > ? ORDER BY id DESC LIMIT 1"),
      recentBoostCount: this.db.prepare("SELECT count(*) AS n FROM mood_events WHERE scope = ? AND dim = ? AND delta > 0 AND source = 'judge' AND ts > ?"),
      recentSourceCount: this.db.prepare("SELECT count(*) AS n FROM mood_events WHERE scope = ? AND dim = ? AND delta > 0 AND source = ? AND ts > ?"),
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
  applyDelta(scope, dim, delta, { reason = '', targetUid = '', relatedMemoryId = '', source = 'judge', sourceChat = '', ceiling = 100, now = Date.now() } = {}) {
    const cur = this.get(scope, dim);
    const before = Number(cur.value);
    const d=this.defs?.[dim]
    const factor=d?.template==='A2' && before>=d.threshold && delta>0?1.4:1
    const next = applyDelta(before, delta*factor, ceiling);
    this.stmts.upsert.run(scope, dim, next, cur.baseline, now, cur.last_decay_at ?? now);
    this.stmts.insertEvent.run(now, scope, dim, before, next, delta, reason || null, targetUid || null, relatedMemoryId || null, source, sourceChat || null);
    this.onDelta?.(dim,before,next,reason,scope);
    return next;
  }

  // 直接设值（用于极端事件「抬到 90」、满溢回弹等）
  setValue(scope, dim, value, { baseline = undefined, now = Date.now() } = {}) {
    const cur = this.get(scope, dim);
    const b = baseline === undefined ? cur.baseline : baseline;
    this.stmts.upsert.run(scope, dim, value, b, now, cur.last_decay_at ?? now);
    return value;
  }

  // 满溢回弹并写入事件流水（供关系羁绊满溢循环审计）
  reboundValue(scope, dim, targetValue, { reason = '', targetUid = '', source = 'bond_overflow_rebound', sourceChat = '', now = Date.now() } = {}) {
    const cur = this.get(scope, dim);
    const before = Number(cur.value);
    const next = Math.max(0, Math.min(100, Number(targetValue)));
    this.stmts.upsert.run(scope, dim, next, cur.baseline, now, cur.last_decay_at ?? now);
    this.stmts.insertEvent.run(now, scope, dim, before, next, next - before, reason || null, targetUid || null, null, source, sourceChat || null);
    this.onDelta?.(dim, before, next, reason, scope);
    return next;
  }

  recentBoosts(scope, dim, windowMs = 1_800_000, now = Date.now()) {
    const row = this.stmts.recentBoostCount.get(scope, dim, now - windowMs);
    return Number(row?.n || 0);
  }

  recentSourceBoosts(scope, dim, source, windowMs = 1_800_000, now = Date.now()) {
    const row = this.stmts.recentSourceCount.get(scope, dim, source, now - windowMs);
    return Number(row?.n || 0);
  }

  // 情绪互斥联动：某维度上涨时温和压低冲突维度（正向情绪不低于 base * floorRatio）
  applyCoupling(scope, dim, effectiveDelta, { now = Date.now(), reason = '', floorRatio = 0.5, sourceChat = '' } = {}) {
    if (effectiveDelta <= 0) return;
    const weights = EMOTION_COUPLING[dim];
    if (!weights) return;
    const ratio = Math.max(0, Math.min(1, Number(floorRatio)));
    for (const [targetDim, w] of Object.entries(weights)) {
      if (this.defs && !this.defs[targetDim]) continue;
      const cur = this.get(scope, targetDim);
      const val = Number(cur.value);
      const base = Number(cur.baseline);
      const floor = ['happy', 'calm', 'excited'].includes(targetDim) ? Math.max(0, base * ratio) : base;
      if (val <= floor) continue;
      const drop = Math.min(val - floor, effectiveDelta * w);
      if (drop < 0.5) continue;
      const next = Math.max(floor, val - drop);
      this.stmts.upsert.run(scope, targetDim, next, cur.baseline, now, cur.last_decay_at ?? now);
      this.stmts.insertEvent.run(now, scope, targetDim, val, next, -(val - next), reason || `${DIM_CN[dim] ?? dim}联动回落`, null, null, 'coupling', sourceChat || null);
      this.onDelta?.(targetDim, val, next, reason || '情绪联动', scope);
    }
  }

  // 每轮与时间结合的衰减：按经过时间半衰期 + 轻量每轮回落，低于基线时也双向回补
  decayExcess(scope, dims = EMOTIONS, { rate = 0.04, now = Date.now(), skip = null, useHalfLife = true } = {}) {
    for (const dim of dims) {
      if (skip && skip.has(dim)) continue; // 本轮刚涨过 → 跳过衰减
      const cur = this.get(scope, dim);
      const val = Number(cur.value);
      const base = Number(cur.baseline);
      if (Math.abs(val - base) < 0.5) continue;
      const speed = Number(this.defs?.[dim]?.speed ?? 1);
      if (speed <= 0) continue;
      let frac = rate * speed;
      if (useHalfLife) {
        const dt = Math.max(0, now - Number(cur.updated_at || now));
        const hl = HALF_LIFE_MS[dim] || 3600_000;
        const timeFrac = 1 - Math.pow(0.5, (dt * speed) / hl);
        frac = Math.max(frac, timeFrac);
      }
      frac = Math.min(0.65, frac);
      let next = val;
      if (val > base) {
        next = Math.max(base, val - (val - base) * frac);
      } else {
        const rebound = Math.min(0.65, Math.max(0.12 * speed, frac));
        next = Math.min(base, val + (base - val) * rebound);
      }
      if (Math.abs(next - val) < 0.5) continue;
      const before = val;
      this.stmts.upsert.run(scope, dim, next, cur.baseline, now, cur.last_decay_at ?? now);
      this.onDelta?.(dim, before, next, '随时间与回合回落', scope);
      this.stmts.insertEvent.run(now, scope, dim, before, next, next - before, '随时间与回合回落', null, null, 'per_turn_decay', null);
    }
  }

  // 自然衰减：停止对话后每小时一次，双向朝基线回归
  decay(scope, dim, { now = Date.now(), baseline = undefined } = {}) {
    const cur = this.get(scope, dim);
    const effBase = baseline === undefined ? Number(cur.baseline) : Number(baseline);
    const next = naturalDecay(Number(cur.value), effBase);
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

  // 槽位：按「超出基线的正激活度」排序取 top-3（避免 calm=50 掩盖情绪波动）
  topSlots(scope, dims = EMOTIONS, count = 3) {
    const state = this.getScope(scope);
    const list = dims
      .map((dim) => {
        const value = Number(state[dim]?.value ?? this.defs?.[dim]?.baseline ?? BASELINES[dim] ?? 0);
        const baseline = Number(state[dim]?.baseline ?? this.defs?.[dim]?.baseline ?? BASELINES[dim] ?? 0);
        return { dim, value, baseline, activation: Math.max(0, value - baseline) };
      })
      .sort((a, b) => (b.activation - a.activation) || (b.value - a.value));
    return list.slice(0, count);
  }

  // 返回 { [dim]: { reason, targetUid, ts } } 供 renderMoodContext 展示原因（传入 sourceChat 时严格同会话隔离）
  getLastJudgeReasons(scope, dims, windowMs = 2 * 3600_000, { sourceChat = '', now = Date.now() } = {}) {
    const result = {};
    const since = now - windowMs;
    for (const dim of dims) {
      const row = sourceChat
        ? this.stmts.lastJudgeByDimInChat.get(scope, dim, sourceChat, since)
        : this.stmts.lastJudgeByDim.get(scope, dim, since);
      if (row) result[dim] = { reason: row.reason || '', targetUid: row.target_uid || '', ts: row.ts, sourceChat: row.source_chat || '' };
    }
    return result;
  }

  close() {
    this.db.close();
  }
}
