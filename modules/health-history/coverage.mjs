import { MAX_HEARTBEAT_GAP_MS } from './schema.mjs';

/**
 * Convert ascending heartbeat timestamps into clipped continuous coverage intervals
 * within the left-closed, right-open window [from, to).
 *
 * Rules:
 * - Isolated single points never form a coverage interval.
 * - Adjacent valid observations with delta <= maxGapMs (default 90s) form continuous coverage.
 * - Gaps strictly greater than maxGapMs are never filled.
 */
export function buildCoverage(timestamps, from, to, maxGapMs = MAX_HEARTBEAT_GAP_MS) {
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    !Number.isSafeInteger(maxGapMs) ||
    maxGapMs <= 0 ||
    !Array.isArray(timestamps) ||
    timestamps.length < 2
  ) {
    return [];
  }

  const segments = [];
  let segStart = null;
  let segEnd = null;
  let prev = null;

  for (let i = 0; i < timestamps.length; i++) {
    const cur = timestamps[i];
    if (!Number.isSafeInteger(cur) || cur < 0) continue;
    if (prev === null) {
      prev = cur;
      continue;
    }
    if (cur <= prev) continue;

    if (cur - prev <= maxGapMs) {
      if (segStart === null) {
        segStart = prev;
        segEnd = cur;
      } else {
        segEnd = cur;
      }
    } else if (segStart !== null) {
      if (segEnd > segStart) segments.push([segStart, segEnd]);
      segStart = null;
      segEnd = null;
    }
    prev = cur;
  }

  if (segStart !== null && segEnd > segStart) {
    segments.push([segStart, segEnd]);
  }

  const clipped = [];
  for (const [s, e] of segments) {
    const cFrom = Math.max(from, s);
    const cTo = Math.min(to, e);
    if (cTo > cFrom) clipped.push({ from: cFrom, to: cTo });
  }
  return clipped;
}
