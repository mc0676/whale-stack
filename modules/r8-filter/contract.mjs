import {
  LIMITS,
  TRUST_LEVELS,
  VALID_CHANNELS,
  VALID_TRUST_LEVELS,
} from './constants.mjs';

const SAFE_TOKEN_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/;
const UNSAFE_BIDI_OR_NUL_RE = /[\u0000\u202A-\u202E\u2066-\u2069]/;
// Disallow C0 (except \t, \n, \r), DEL, C1 control characters, and BiDi spoofing overrides.
const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
const INVISIBLE_OR_WHITESPACE_RE = /[\s\p{Cf}]+/gu;

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype;
}

export function hasUnsafePropertyDescriptor(obj) {
  if (!isPlainObject(obj)) return true;
  if (Object.getOwnPropertySymbols(obj).length > 0) return true;
  const descriptors = Object.getOwnPropertyDescriptors(obj);
  for (const [key, desc] of Object.entries(descriptors)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return true;
    }
    if (typeof desc.get === 'function' || typeof desc.set === 'function') {
      return true;
    }
  }
  return false;
}

export function isSafeToken(value) {
  return typeof value === 'string' && value.length <= LIMITS.MAX_ID_LENGTH && SAFE_TOKEN_RE.test(value);
}

export function utf8ByteLength(text) {
  return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : 0;
}

export function isValidTimestamp(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function hasDisallowedControlCharsOnly(text) {
  if (typeof text !== 'string') return true;
  return UNSAFE_BIDI_OR_NUL_RE.test(text) || DISALLOWED_CONTROL_RE.test(text);
}

export function hasUnsafeControlChars(text) {
  if (typeof text !== 'string') return true;
  if (typeof text.isWellFormed === 'function' && !text.isWellFormed()) {
    return true;
  }
  return UNSAFE_BIDI_OR_NUL_RE.test(text) || DISALLOWED_CONTROL_RE.test(text);
}

export function hasVisibleText(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return false;
  }
  if (typeof text.isWellFormed === 'function' && !text.isWellFormed()) {
    return false;
  }
  if (DISALLOWED_CONTROL_RE.test(text)) {
    return false;
  }
  return text.replace(INVISIBLE_OR_WHITESPACE_RE, '').length > 0;
}

export function normalizeDomain(raw, fallbackKind = 'unknown') {
  if (!isPlainObject(raw) || hasUnsafePropertyDescriptor(raw)) {
    return null;
  }
  const kind = isSafeToken(raw.kind) ? raw.kind : fallbackKind;
  const domainId = isSafeToken(raw.domainId) ? raw.domainId : null;
  if (!domainId) {
    return null;
  }
  const sessionId = isSafeToken(raw.sessionId) ? raw.sessionId : null;
  const trustLevel = VALID_TRUST_LEVELS.has(raw.trustLevel)
    ? raw.trustLevel
    : TRUST_LEVELS.UNTRUSTED_EXTERNAL;

  return Object.freeze({
    kind,
    domainId,
    sessionId,
    trustLevel,
  });
}

export function normalizePermissionScope(raw) {
  if (raw === undefined || raw === null) {
    return Object.freeze({
      allowCrossDomainAbstract: false,
      allowCrossDomainRaw: false,
      allowExternalAuthority: false,
      allowedTargetDomains: Object.freeze([]),
    });
  }
  if (!isPlainObject(raw) || hasUnsafePropertyDescriptor(raw)) {
    return null;
  }
  const allowedTargetDomains = Array.isArray(raw.allowedTargetDomains)
    ? raw.allowedTargetDomains.filter((d) => isSafeToken(d)).slice(0, 32)
    : [];

  return Object.freeze({
    allowCrossDomainAbstract: raw.allowCrossDomainAbstract === true,
    allowCrossDomainRaw: raw.allowCrossDomainRaw === true,
    // External content can NEVER grant permissions, even if caller attempts to set it.
    allowExternalAuthority: false,
    allowedTargetDomains: Object.freeze(allowedTargetDomains),
  });
}

export function normalizeMediaDescriptions(rawMedia) {
  if (rawMedia === undefined || rawMedia === null) {
    return Object.freeze({ items: Object.freeze([]), strippedRawPayloads: 0, invalidCount: 0 });
  }
  if (!Array.isArray(rawMedia)) {
    return null;
  }

  const items = [];
  let strippedRawPayloads = 0;
  let invalidCount = 0;

  for (const entry of rawMedia.slice(0, LIMITS.MAX_MEDIA_ITEMS)) {
    if (!isPlainObject(entry) || hasUnsafePropertyDescriptor(entry)) {
      invalidCount += 1;
      continue;
    }
    const kind = isSafeToken(entry.kind) ? entry.kind : 'media';
    const descFields = ['description', 'caption', 'altText', 'transcript'];
    const descriptions = {};
    let primaryField = null;
    let truncated = false;

    for (const field of descFields) {
      if (typeof entry[field] === 'string') {
        const trimmed = entry[field].trim();
        if (trimmed.length > 0) {
          if (primaryField === null) {
            primaryField = field;
          }
          if (trimmed.length > LIMITS.MAX_DESCRIPTION_LENGTH) {
            descriptions[field] = trimmed.slice(0, LIMITS.MAX_DESCRIPTION_LENGTH);
            truncated = true;
          } else {
            descriptions[field] = trimmed;
          }
        }
      }
    }

    // Never accept raw binary data, base64 blobs, or fetchable URLs.
    if (
      entry.url !== undefined ||
      entry.bytes !== undefined ||
      entry.base64 !== undefined ||
      entry.buffer !== undefined ||
      entry.filePath !== undefined
    ) {
      strippedRawPayloads += 1;
    }

    if (primaryField === null) {
      invalidCount += 1;
      continue;
    }

    items.push(
      Object.freeze({
        kind,
        primaryField,
        description: descriptions[primaryField],
        descriptions: Object.freeze(descriptions),
        truncated,
      }),
    );
  }

  return Object.freeze({
    items: Object.freeze(items),
    strippedRawPayloads,
    invalidCount,
  });
}

export function validateEnvelope(input) {
  if (!isPlainObject(input) || hasUnsafePropertyDescriptor(input)) {
    return { ok: false, reason: 'invalid_envelope' };
  }
  if (!VALID_CHANNELS.has(input.channel)) {
    return { ok: false, reason: 'invalid_channel' };
  }
  if (!isSafeToken(input.eventId)) {
    return { ok: false, reason: 'invalid_event_id' };
  }
  if (!isValidTimestamp(input.at)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  const sourceDomain = normalizeDomain(input.sourceDomain, 'unknown');
  if (!sourceDomain) {
    return { ok: false, reason: 'invalid_source_domain' };
  }

  const targetDomain = input.targetDomain
    ? normalizeDomain(input.targetDomain, 'unknown')
    : sourceDomain;
  if (!targetDomain) {
    return { ok: false, reason: 'invalid_target_domain' };
  }

  const permissionScope = normalizePermissionScope(input.permissionScope);
  if (!permissionScope) {
    return { ok: false, reason: 'invalid_permission_scope' };
  }

  const media = normalizeMediaDescriptions(input.media);
  if (!media) {
    return { ok: false, reason: 'invalid_media' };
  }

  const text = input.text === undefined || input.text === null ? '' : input.text;
  if (typeof text !== 'string') {
    return { ok: false, reason: 'invalid_text' };
  }
  if (utf8ByteLength(text) > LIMITS.MAX_TEXT_LENGTH) {
    return { ok: false, reason: 'oversized_text' };
  }

  return {
    ok: true,
    envelope: Object.freeze({
      channel: input.channel,
      eventId: input.eventId,
      at: input.at,
      sourceDomain,
      targetDomain,
      permissionScope,
      text,
      structured: input.structured,
      media,
      abstractHint: typeof input.abstractHint === 'string' ? input.abstractHint : null,
      upstream: input.upstream,
    }),
  };
}
