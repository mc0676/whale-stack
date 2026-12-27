export const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

export function isValidTs(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function toBeijingDay(ts) {
  if (!isValidTs(ts)) return null;
  const d = new Date(ts + BEIJING_OFFSET_MS);
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function formatBeijingDateTime(ts) {
  if (!isValidTs(ts)) return '未知';
  const d = new Date(ts + BEIJING_OFFSET_MS);
  if (!Number.isFinite(d.getTime())) return '未知';
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

export function formatBeijingShort(ts) {
  if (!isValidTs(ts)) return '未知';
  const d = new Date(ts + BEIJING_OFFSET_MS);
  if (!Number.isFinite(d.getTime())) return '未知';
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

export function computeDuration(startTs, endTs) {
  const hasStart = isValidTs(startTs);
  const hasEnd = isValidTs(endTs);
  if (!hasStart) {
    return {
      ms: null,
      missingStart: true,
      missingEnd: !hasEnd,
      negative: false,
    };
  }
  if (!hasEnd) {
    return {
      ms: null,
      missingStart: false,
      missingEnd: true,
      negative: false,
    };
  }
  const diff = endTs - startTs;
  if (!Number.isFinite(diff) || diff < 0) {
    return {
      ms: null,
      rawDiff: diff,
      missingStart: false,
      missingEnd: false,
      negative: true,
    };
  }
  return {
    ms: diff,
    missingStart: false,
    missingEnd: false,
    negative: false,
  };
}

export function formatDurationMs(ms) {
  if (ms == null || typeof ms !== 'number' || !Number.isFinite(ms)) return '未知';
  if (ms < 0) return `异常(${Math.round(ms)} ms)`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms < 3_600_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    if (secs === 60) return `${mins + 1}m 0s`;
    return `${mins}m ${secs}s`;
  }
  const hours = Math.floor(ms / 3_600_000);
  const mins = Math.round((ms % 3_600_000) / 60_000);
  if (mins === 60) return `${hours + 1}h 0m`;
  return `${hours}h ${mins}m`;
}

export function formatMicroCny(microCny) {
  if (microCny == null || typeof microCny !== 'number' || !Number.isFinite(microCny)) return '未知';
  if (microCny === 0) return '¥0.0000';
  const sign = microCny < 0 ? '-' : '';
  const abs = Math.abs(microCny);
  const yuan = abs / 1_000_000;
  if (abs < 100) return `${sign}¥${yuan.toFixed(6)}`;
  return `${sign}¥${yuan.toFixed(4)}`;
}

export function formatRatio(ratio) {
  if (ratio == null || typeof ratio !== 'number' || !Number.isFinite(ratio)) return '未知';
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatInt(n) {
  if (n == null || typeof n !== 'number' || !Number.isFinite(n)) return '未知';
  const rounded = Math.round(n);
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
