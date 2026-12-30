/**
 * Pure ESM anonymization and time-bucketing helpers for qa/memory-audit.
 * Never outputs raw QQ numbers, group IDs, or chat text.
 */
import crypto from 'node:crypto';

const ALREADY_ANON = /^(?:group_[a-z0-9]+|private_owner|private_stranger|private_[a-z0-9]+|bili_owner|bili_peer_[a-z0-9]+|global|unknown)$/i;

function shortHash(value, salt = '') {
  return crypto
    .createHash('sha256')
    .update(`${salt}|${String(value)}`)
    .digest('hex')
    .slice(0, 8);
}

/**
 * Normalize Unix timestamp (seconds or milliseconds) or ISO string to milliseconds.
 */
export function toMs(ts) {
  if (ts === null || ts === undefined || ts === '') return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return Math.abs(ts) < 1e12 ? ts * 1000 : ts;
  }
  const num = Number(ts);
  if (Number.isFinite(num) && String(ts).trim() !== '') {
    return Math.abs(num) < 1e12 ? num * 1000 : num;
  }
  const raw = String(ts).trim();
  // SQLite datetime('now') uses 'YYYY-MM-DD HH:MM:SS' in UTC
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Convert timestamp to Beijing calendar day (UTC+8) in YYYY-MM-DD format.
 */
export function calendarDayCst(ts) {
  const ms = toMs(ts);
  if (ms === null) return 'unknown';
  const cst = new Date(ms + 8 * 3600_000);
  return cst.toISOString().slice(0, 10);
}

/**
 * Map raw chat/source scopes into anonymized domain labels with zero raw numeric IDs.
 */
export function anonymizeScope(rawScope, opts = {}) {
  const salt = String(opts.salt || 'whale-memory-audit');
  const trustedSet = new Set((opts.trustedQQs || []).map((x) => String(x).trim()).filter(Boolean));
  if (rawScope === null || rawScope === undefined) return 'unknown';
  let s = String(rawScope).trim();
  if (!s) return 'unknown';
  if (ALREADY_ANON.test(s)) return s.toLowerCase();

  if (s.startsWith('chat:')) s = s.slice(5);
  const lower = s.toLowerCase();

  if (lower === 'global') return 'global';
  if (lower === 'bili:owner') return 'bili_owner';
  if (lower.startsWith('bili-whale-chat') || lower.startsWith('bili-whale-night')) return 'bili_owner';

  let m = s.match(/^group:([1-9]\d*)$/);
  if (m) return `group_${shortHash(`group:${m[1]}`, salt)}`;

  m = s.match(/^onebot-group-([1-9]\d*)(?:-|$)/);
  if (m) return `group_${shortHash(`group:${m[1]}`, salt)}`;

  m = s.match(/^private:([1-9]\d*)$/);
  if (m) {
    return trustedSet.has(m[1]) ? 'private_owner' : `private_${shortHash(`private:${m[1]}`, salt)}`;
  }

  m = s.match(/^onebot-private-([1-9]\d*)(?:-|$)/);
  if (m) {
    return trustedSet.has(m[1]) ? 'private_owner' : `private_${shortHash(`private:${m[1]}`, salt)}`;
  }

  m = s.match(/^bili:peer:(.+)$/i);
  if (m) return `bili_peer_${shortHash(`bili:peer:${m[1]}`, salt)}`;

  if (lower.startsWith('bili:')) return `bili_peer_${shortHash(lower, salt)}`;
  if (lower.includes('private')) return `private_${shortHash(lower, salt)}`;
  if (lower.includes('group')) return `group_${shortHash(lower, salt)}`;
  return `unknown_${shortHash(lower, salt)}`;
}

/**
 * Coarse domain type classification from an anonymized (or raw) scope.
 */
export function scopeKind(scope) {
  const s = String(scope || '').toLowerCase();
  if (s === 'private_owner') return 'private_owner';
  if (s === 'private_stranger' || s.startsWith('private_') || s.startsWith('private:')) return 'private_stranger';
  if (s === 'bili_owner' || s === 'bili:owner') return 'bili_owner';
  if (s.startsWith('bili_peer') || s.startsWith('bili:')) return 'bili_peer';
  if (s.startsWith('group_') || s.startsWith('group:')) return 'group';
  return 'unknown';
}

export function ratio(num, den) {
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return null;
  return num / den;
}

export function fmtPct(v, digits = 1) {
  return v === null || v === undefined || !Number.isFinite(v) ? 'N/A' : `${(v * 100).toFixed(digits)}%`;
}

export function anonymizeId(rawId, prefix = 'id', salt = 'whale-memory-audit') {
  if (rawId === null || rawId === undefined) return 'unknown';
  const s = String(rawId).trim();
  if (!s) return 'unknown';
  const p = String(prefix || 'id').trim() || 'id';
  const already = new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_[a-f0-9]{8}$`, 'i');
  if (already.test(s)) return s.toLowerCase();
  return `${p}_${shortHash(`${p}:${s}`, String(salt || 'whale-memory-audit'))}`;
}

export function anonymizeRef(rawRef, salt = 'whale-memory-audit') {
  const s = rawRef === null || rawRef === undefined ? '' : String(rawRef).trim();
  const useSalt = String(salt || 'whale-memory-audit');
  if (!s) return { ref: 'unknown', refKind: 'other' };
  if (s.startsWith('v:')) {
    return { ref: `v_${shortHash(s, useSalt)}`, refKind: 'version' };
  }
  if (s.startsWith('m:')) {
    return { ref: `m_${shortHash(s, useSalt)}`, refKind: 'memory' };
  }
  if (/^v_[a-f0-9]{8}$/i.test(s)) return { ref: s.toLowerCase(), refKind: 'version' };
  if (/^m_[a-f0-9]{8}$/i.test(s)) return { ref: s.toLowerCase(), refKind: 'memory' };
  return { ref: `ref_${shortHash(s, useSalt)}`, refKind: 'other' };
}

/**
 * Assert serialized output contains none of the forbidden raw tokens (for offline tests).
 */
export function assertNoRawLeak(serialized, forbiddenTokens = []) {
  const hay = String(serialized || '');
  const leaked = forbiddenTokens.filter((tok) => tok !== '' && tok !== null && tok !== undefined && hay.includes(String(tok)));
  if (leaked.length > 0) {
    throw new Error(`raw leak detected: ${leaked.length} forbidden token(s) present`);
  }
  return true;
}
