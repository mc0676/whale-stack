import { DECISIONS, LIMITS } from './constants.mjs';
import {
  hasUnsafeControlChars,
  hasUnsafePropertyDescriptor,
  hasVisibleText,
  isPlainObject,
  isSafeToken,
  isValidTimestamp,
  utf8ByteLength,
} from './contract.mjs';
import { registerVerifiedResult } from './policy.mjs';
import { redactText } from './redact.mjs';
import { detectAuthorityEscalationInText, detectInstructionInjection } from './rules.mjs';

export const REVIEW_EVENT_VERSION = 1;

export const REVIEW_DOMAIN_KINDS = Object.freeze(new Set(['group_chat', 'private_chat']));

const EVENT_ALLOWED_KEYS = Object.freeze([
  'version',
  'eventId',
  'timestamp',
  'domain',
  'scopeId',
  'subjectId',
  'topicKey',
  'value',
]);

const DOMAIN_ALLOWED_KEYS = Object.freeze(['kind', 'domainId', 'sessionId']);

function hasExactKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) {
    return false;
  }
  const keySet = new Set(keys);
  return expectedKeys.every((k) => keySet.has(k));
}

function validateReviewDomain(rawDomain) {
  if (!isPlainObject(rawDomain) || hasUnsafePropertyDescriptor(rawDomain)) {
    return null;
  }
  if (!hasExactKeys(rawDomain, DOMAIN_ALLOWED_KEYS)) {
    return null;
  }
  if (!REVIEW_DOMAIN_KINDS.has(rawDomain.kind)) {
    return null;
  }
  if (!isSafeToken(rawDomain.domainId) || !isSafeToken(rawDomain.sessionId)) {
    return null;
  }
  return Object.freeze({
    kind: rawDomain.kind,
    domainId: rawDomain.domainId,
    sessionId: rawDomain.sessionId,
  });
}

function validateReviewInput(rawEvent) {
  if (!isPlainObject(rawEvent) || hasUnsafePropertyDescriptor(rawEvent)) {
    return null;
  }
  if (!hasExactKeys(rawEvent, EVENT_ALLOWED_KEYS)) {
    return null;
  }
  if (rawEvent.version !== REVIEW_EVENT_VERSION) {
    return null;
  }
  if (!isValidTimestamp(rawEvent.timestamp)) {
    return null;
  }
  if (
    !isSafeToken(rawEvent.eventId) ||
    !isSafeToken(rawEvent.scopeId) ||
    !isSafeToken(rawEvent.subjectId) ||
    !isSafeToken(rawEvent.topicKey)
  ) {
    return null;
  }
  const domain = validateReviewDomain(rawEvent.domain);
  if (!domain) {
    return null;
  }
  if (
    typeof rawEvent.value !== 'string' ||
    !hasVisibleText(rawEvent.value) ||
    utf8ByteLength(rawEvent.value) > LIMITS.MAX_TEXT_LENGTH
  ) {
    return null;
  }

  return Object.freeze({
    version: REVIEW_EVENT_VERSION,
    eventId: rawEvent.eventId,
    timestamp: rawEvent.timestamp,
    domain,
    scopeId: rawEvent.scopeId,
    subjectId: rawEvent.subjectId,
    topicKey: rawEvent.topicKey,
    value: rawEvent.value,
  });
}

function isSameFullDomainTuple(sourceDomain, targetDomain) {
  // Compare each tuple component independently to prevent delimiter concatenation collisions.
  return (
    sourceDomain.kind === targetDomain.kind &&
    sourceDomain.domainId === targetDomain.domainId &&
    sourceDomain.sessionId === targetDomain.sessionId
  );
}

function hasUnsafeOrSensitiveText(text) {
  if (
    hasUnsafeControlChars(text) ||
    detectInstructionInjection(text).detected ||
    detectAuthorityEscalationInText(text)
  ) {
    return DECISIONS.BLOCK;
  }
  const redacted = redactText(text, { redactPii: true });
  if (redacted.redactedCount > 0) {
    return DECISIONS.REDACT;
  }
  return null;
}

export const REVIEW_TTL_CLASSES = Object.freeze(new Set(['short_term', 'long_term']));

function validateReviewOptions(rawOptions) {
  if (rawOptions === undefined || rawOptions === null) {
    return { ok: true, ttlClass: undefined };
  }
  if (!isPlainObject(rawOptions) || hasUnsafePropertyDescriptor(rawOptions)) {
    return { ok: false, ttlClass: undefined };
  }
  const keys = Object.keys(rawOptions);
  if (keys.some((k) => k !== 'ttlClass')) {
    return { ok: false, ttlClass: undefined };
  }
  if (rawOptions.ttlClass === undefined) {
    return { ok: true, ttlClass: undefined };
  }
  if (typeof rawOptions.ttlClass !== 'string' || !REVIEW_TTL_CLASSES.has(rawOptions.ttlClass)) {
    return { ok: false, ttlClass: undefined };
  }
  return { ok: true, ttlClass: rawOptions.ttlClass };
}

export function reviewEvent(rawEvent, rawTargetDomain, rawOptions = undefined) {
  try {
    const cleanOptions = validateReviewOptions(rawOptions);
    const cleanEvent = validateReviewInput(rawEvent);
    const cleanTarget = validateReviewDomain(rawTargetDomain);
    if (!cleanOptions.ok || !cleanEvent || !cleanTarget) {
      return Object.freeze({ decision: DECISIONS.BLOCK, event: null });
    }

    if (!isSameFullDomainTuple(cleanEvent.domain, cleanTarget)) {
      return Object.freeze({ decision: DECISIONS.BLOCK, event: null });
    }

    const metadataFields = [
      cleanEvent.eventId,
      cleanEvent.domain.domainId,
      cleanEvent.domain.sessionId,
      cleanEvent.scopeId,
      cleanEvent.subjectId,
      cleanEvent.topicKey,
    ];

    for (const meta of metadataFields) {
      const metaIssue = hasUnsafeOrSensitiveText(meta);
      if (metaIssue !== null) {
        return Object.freeze({ decision: metaIssue, event: null });
      }
    }

    const valueIssue = hasUnsafeOrSensitiveText(cleanEvent.value);
    if (valueIssue !== null) {
      return Object.freeze({ decision: valueIssue, event: null });
    }

    // Whitelist copy only: never return caller's mutable reference.
    const eventCopy = {
      version: cleanEvent.version,
      eventId: cleanEvent.eventId,
      timestamp: cleanEvent.timestamp,
      domain: Object.freeze({
        kind: cleanEvent.domain.kind,
        domainId: cleanEvent.domain.domainId,
        sessionId: cleanEvent.domain.sessionId,
      }),
      scopeId: cleanEvent.scopeId,
      subjectId: cleanEvent.subjectId,
      topicKey: cleanEvent.topicKey,
      value: cleanEvent.value,
    };
    if (cleanOptions.ttlClass !== undefined) {
      eventCopy.ttlClass = cleanOptions.ttlClass;
    }
    const whitelistedEvent = Object.freeze(eventCopy);

    return registerVerifiedResult(
      Object.freeze({
        decision: DECISIONS.PASS,
        event: whitelistedEvent,
      }),
    );
  } catch {
    return Object.freeze({ decision: DECISIONS.BLOCK, event: null });
  }
}
