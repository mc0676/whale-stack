import { AUTHORITY_CLAIM_KEYS, LIMITS, SENSITIVE_KEYS } from './constants.mjs';
import { hasUnsafePropertyDescriptor, isPlainObject } from './contract.mjs';

const SENSITIVE_KEY_SUFFIX_RE =
  /(?:^|[_-])(?:token|secret|password|passwd|pwd|apikey|api_key|cookie|authorization|private_key|privatekey|session_key|sessionkey|credential|credentials|access_key|accesskey)$/i;
const SENSITIVE_KEY_CAMEL_RE =
  /(?:Token|Secret|Password|Passwd|ApiKey|Cookie|Authorization|PrivateKey|SessionKey|Credential|Credentials|AccessKey)$/;

function isSensitiveKey(key) {
  if (SENSITIVE_KEYS.has(key.toLowerCase())) {
    return true;
  }
  return SENSITIVE_KEY_SUFFIX_RE.test(key) || SENSITIVE_KEY_CAMEL_RE.test(key);
}

const SECRET_TEXT_PATTERNS = [
  { kind: 'api_key', re: /\bsk-[a-zA-Z0-9_-]{16,}\b/g },
  { kind: 'api_key', re: /\bgh[pousr]_[a-zA-Z0-9]{16,}\b/g },
  { kind: 'api_key', re: /\bxox[baprs]-[a-zA-Z0-9-]{12,}\b/g },
  { kind: 'api_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi },
  {
    kind: 'credential_uri',
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/@]+:[^@\s]+@[^\s]+/gi,
  },
  {
    kind: 'secret_kv',
    re: /\b(token|api_key|apikey|secret|password|passwd|pwd|cookie|authorization|session_key|private_key)\s*[:=]\s*(?!\[REDACTED:)([^\s,;'"`]{4,})/gi,
  },
];

const PII_TEXT_PATTERNS = [
  { kind: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { kind: 'phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
];

export function redactText(text, { redactPii = false } = {}) {
  if (typeof text !== 'string' || text.length === 0) {
    return { text: '', redactedCount: 0, kinds: [] };
  }

  let result = text;
  let redactedCount = 0;
  const kinds = new Set();

  for (const pattern of SECRET_TEXT_PATTERNS) {
    result = result.replace(pattern.re, (match, key) => {
      redactedCount += 1;
      kinds.add(pattern.kind);
      if (pattern.kind === 'secret_kv' && key) {
        return `${key}=[REDACTED:secret]`;
      }
      return `[REDACTED:${pattern.kind}]`;
    });
  }

  if (redactPii) {
    for (const pattern of PII_TEXT_PATTERNS) {
      result = result.replace(pattern.re, () => {
        redactedCount += 1;
        kinds.add(pattern.kind);
        return `[REDACTED:${pattern.kind}]`;
      });
    }
  }

  return {
    text: result,
    redactedCount,
    kinds: [...kinds],
  };
}

export function sanitizeStructured(
  value,
  { stripAuthorityClaims = true, redactPii = false, leafSanitizer = null } = {},
  depth = 0,
  seen = new WeakSet(),
) {
  if (value === null || value === undefined) {
    return { value: value ?? null, redactedCount: 0, strippedAuthorityCount: 0, degraded: false };
  }

  if (typeof value === 'string') {
    if (typeof leafSanitizer === 'function') {
      const sanitized = leafSanitizer(value);
      return {
        value: sanitized.text,
        redactedCount: sanitized.modified ? 1 : 0,
        strippedAuthorityCount: 0,
        degraded: false,
      };
    }
    const res = redactText(value, { redactPii });
    return {
      value: res.text,
      redactedCount: res.redactedCount,
      strippedAuthorityCount: 0,
      degraded: false,
    };
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return { value, redactedCount: 0, strippedAuthorityCount: 0, degraded: false };
  }

  if (typeof value !== 'object') {
    return { value: '[UNSUPPORTED_TYPE]', redactedCount: 0, strippedAuthorityCount: 0, degraded: true };
  }

  if (seen.has(value) || depth >= LIMITS.MAX_OBJECT_DEPTH) {
    return { value: '[TRUNCATED]', redactedCount: 0, strippedAuthorityCount: 0, degraded: true };
  }
  seen.add(value);

  if (Array.isArray(value)) {
    let redactedCount = 0;
    let strippedAuthorityCount = 0;
    let degraded = false;
    const out = [];
    for (const item of value.slice(0, LIMITS.MAX_OBJECT_KEYS)) {
      const child = sanitizeStructured(
        item,
        { stripAuthorityClaims, redactPii, leafSanitizer },
        depth + 1,
        seen,
      );
      out.push(child.value);
      redactedCount += child.redactedCount;
      strippedAuthorityCount += child.strippedAuthorityCount;
      if (child.degraded) degraded = true;
    }
    return { value: Object.freeze(out), redactedCount, strippedAuthorityCount, degraded };
  }

  if (!isPlainObject(value) || hasUnsafePropertyDescriptor(value)) {
    return { value: '[UNSAFE_OBJECT]', redactedCount: 0, strippedAuthorityCount: 0, degraded: true };
  }

  const out = {};
  let redactedCount = 0;
  let strippedAuthorityCount = 0;
  let degraded = false;

  for (const key of Object.keys(value).slice(0, LIMITS.MAX_OBJECT_KEYS)) {
    const lowerKey = key.toLowerCase();
    if (isSensitiveKey(key)) {
      out[key] = '[REDACTED:secret]';
      redactedCount += 1;
      continue;
    }
    if (stripAuthorityClaims && AUTHORITY_CLAIM_KEYS.has(lowerKey)) {
      out[key] = '[STRIPPED:authority_claim]';
      strippedAuthorityCount += 1;
      continue;
    }
    const child = sanitizeStructured(
      value[key],
      { stripAuthorityClaims, redactPii, leafSanitizer },
      depth + 1,
      seen,
    );
    out[key] = child.value;
    redactedCount += child.redactedCount;
    strippedAuthorityCount += child.strippedAuthorityCount;
    if (child.degraded) degraded = true;
  }

  return {
    value: Object.freeze(out),
    redactedCount,
    strippedAuthorityCount,
    degraded,
  };
}

export function findSensitiveSpans(text, { redactPii = false } = {}) {
  if (typeof text !== 'string' || text.length === 0) {
    return [];
  }
  const spans = [];
  const patterns = redactPii
    ? [...SECRET_TEXT_PATTERNS, ...PII_TEXT_PATTERNS]
    : SECRET_TEXT_PATTERNS;

  for (const pattern of patterns) {
    const re = new RegExp(pattern.re.source, pattern.re.flags);
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      spans.push({
        kind: pattern.kind,
        start: match.index,
        end: match.index + match[0].length,
      });
    }
  }
  return spans;
}

export function redactCrossParts(parts, { redactPii = false } = {}) {
  if (!Array.isArray(parts) || parts.length <= 1) {
    return { texts: parts ?? [], redactedCount: 0 };
  }

  const out = [...parts];
  let totalRedacted = 0;

  for (const separator of ['', ' ']) {
    const offsets = [];
    let cursor = 0;
    for (let i = 0; i < out.length; i += 1) {
      const p = out[i];
      offsets.push({ start: cursor, end: cursor + p.length });
      cursor += p.length + separator.length;
    }
    const joined = out.join(separator);
    const spans = findSensitiveSpans(joined, { redactPii });
    if (spans.length === 0) {
      continue;
    }

    // Apply replacements per part from back to front so offsets stay valid within each part.
    const partEdits = out.map(() => []);
    for (const span of spans) {
      for (let i = 0; i < offsets.length; i += 1) {
        const { start, end } = offsets[i];
        const overlapStart = Math.max(span.start, start);
        const overlapEnd = Math.min(span.end, end);
        if (overlapStart < overlapEnd) {
          partEdits[i].push({
            localStart: overlapStart - start,
            localEnd: overlapEnd - start,
            kind: span.kind,
          });
        }
      }
    }

    for (let i = 0; i < out.length; i += 1) {
      const edits = partEdits[i];
      if (edits.length === 0) continue;
      // Merge overlapping local edits
      edits.sort((a, b) => a.localStart - b.localStart);
      const merged = [];
      for (const e of edits) {
        const prev = merged[merged.length - 1];
        if (prev && e.localStart <= prev.localEnd) {
          prev.localEnd = Math.max(prev.localEnd, e.localEnd);
        } else {
          merged.push({ ...e });
        }
      }
      let str = out[i];
      for (let j = merged.length - 1; j >= 0; j -= 1) {
        const e = merged[j];
        const tag = e.kind === 'secret_kv' ? '[REDACTED:secret]' : `[REDACTED:${e.kind}]`;
        str = str.slice(0, e.localStart) + tag + str.slice(e.localEnd);
        totalRedacted += 1;
      }
      out[i] = str;
    }
  }

  return { texts: out, redactedCount: totalRedacted };
}

const IDENTIFIABLE_ID_RE =
  /\b(?:evt|sess|dom|subj|actor|qq|user|group|private)[_-][a-zA-Z0-9_.:-]+\b/gi;

export function buildAbstractHint(envelope, customHint = null) {
  const base = `[abstract:${envelope.sourceDomain.kind}:${envelope.channel}]`;
  if (typeof customHint === 'string' && customHint.trim().length > 0) {
    const cleaned = redactText(customHint.trim(), { redactPii: true })
      .text.replace(IDENTIFIABLE_ID_RE, '[id]');
    const maxExtra = Math.max(0, 240 - base.length - 1);
    return `${base} ${cleaned.slice(0, maxExtra)}`;
  }
  return base;
}
