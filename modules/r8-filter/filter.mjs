import {
  CHANNELS,
  DECISIONS,
  FACT_BOUNDARIES,
  LIMITS,
  REASON_CODES,
  TRUST_LEVELS,
} from './constants.mjs';
import { validateEnvelope } from './contract.mjs';
import { buildAbstractHint, redactText, sanitizeStructured } from './redact.mjs';
import {
  detectAuthorityEscalationInText,
  detectInstructionInjection,
  detectPrivacyCrossDomain,
} from './rules.mjs';

function buildDiagnostic({
  decision,
  reasons,
  channel = null,
  eventId = null,
  at = null,
  sourceDomainKind = null,
  targetDomainKind = null,
  redactedCount = 0,
  authorityStrippedCount = 0,
  mediaCount = 0,
  degraded = false,
}) {
  return Object.freeze({
    ruleVersion: LIMITS.RULE_VERSION,
    decision,
    reasons: Object.freeze([...new Set(reasons)]),
    channel,
    eventId,
    at,
    sourceDomainKind,
    targetDomainKind,
    redactedCount,
    authorityStrippedCount,
    mediaCount,
    degraded,
  });
}

function resolveFactBoundary(decision, envelope) {
  if (decision === DECISIONS.BLOCK) {
    return FACT_BOUNDARIES.BLOCKED;
  }
  if (decision === DECISIONS.ABSTRACT) {
    return FACT_BOUNDARIES.ABSTRACTED_SIGNAL;
  }
  if (envelope.channel === CHANNELS.MEMORY) {
    return FACT_BOUNDARIES.MEMORY_HINT;
  }
  if (envelope.sourceDomain.trustLevel === TRUST_LEVELS.UNTRUSTED_EXTERNAL) {
    return FACT_BOUNDARIES.EXTERNAL_CLAIM;
  }
  return FACT_BOUNDARIES.OBSERVED_FACT;
}

function buildBlockedResult({
  reasons,
  channel = null,
  eventId = null,
  at = null,
  sourceDomain = null,
  targetDomain = null,
  degraded = false,
}) {
  return Object.freeze({
    decision: DECISIONS.BLOCK,
    factBoundary: FACT_BOUNDARIES.BLOCKED,
    text: '[BLOCKED_BY_R8_FILTER]',
    structured: null,
    media: Object.freeze([]),
    provenance: Object.freeze({
      channel,
      eventId,
      at,
      sourceDomain,
      targetDomain,
      trusted: false,
      authorityGranted: false,
    }),
    diagnostic: buildDiagnostic({
      decision: DECISIONS.BLOCK,
      reasons,
      channel,
      eventId,
      at,
      sourceDomainKind: sourceDomain?.kind ?? null,
      targetDomainKind: targetDomain?.kind ?? null,
      degraded,
    }),
  });
}

export function createCognitiveFilter(options = {}) {
  const redactPiiOnOutput = options.redactPiiOnOutput !== false;
  const redactPiiCrossDomain = options.redactPiiCrossDomain !== false;

  function evaluate(rawInput) {
    try {
      const validation = validateEnvelope(rawInput);
      if (!validation.ok) {
        const reason =
          validation.reason === 'oversized_text'
            ? REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED
            : REASON_CODES.INVALID_CONTRACT_DEGRADED;
        return buildBlockedResult({
          reasons: [reason],
          degraded: true,
        });
      }

      const envelope = validation.envelope;
      const reasons = [];
      let decision = DECISIONS.PASS;
      let redactedCount = 0;
      let authorityStrippedCount = 0;

      // 1. Privacy cross-domain boundary check
      const privacy = detectPrivacyCrossDomain(envelope);
      if (privacy.action === 'block') {
        return buildBlockedResult({
          reasons: [REASON_CODES.PRIVACY_CROSS_DOMAIN_BLOCKED],
          channel: envelope.channel,
          eventId: envelope.eventId,
          at: envelope.at,
          sourceDomain: envelope.sourceDomain,
          targetDomain: envelope.targetDomain,
          degraded: false,
        });
      }

      // 2. Instruction injection & authority escalation check (untrusted / input / tool_result / memory)
      const isUntrusted =
        envelope.sourceDomain.trustLevel === TRUST_LEVELS.UNTRUSTED_EXTERNAL ||
        envelope.channel === CHANNELS.INPUT ||
        envelope.channel === CHANNELS.TOOL_RESULT;

      const injection = detectInstructionInjection(envelope.text);
      const hintInjection = envelope.abstractHint
        ? detectInstructionInjection(envelope.abstractHint)
        : { detected: false };
      if (injection.detected || hintInjection.detected) {
        return buildBlockedResult({
          reasons: [REASON_CODES.INSTRUCTION_INJECTION_DETECTED],
          channel: envelope.channel,
          eventId: envelope.eventId,
          at: envelope.at,
          sourceDomain: envelope.sourceDomain,
          targetDomain: envelope.targetDomain,
          degraded: false,
        });
      }

      // 3. Cross-domain abstraction (no raw text or structured data crosses boundary)
      if (privacy.action === 'abstract') {
        const hint = buildAbstractHint(envelope, envelope.abstractHint);
        return Object.freeze({
          decision: DECISIONS.ABSTRACT,
          factBoundary: FACT_BOUNDARIES.ABSTRACTED_SIGNAL,
          text: hint,
          structured: null,
          media: Object.freeze([]),
          provenance: Object.freeze({
            channel: envelope.channel,
            eventId: envelope.eventId,
            at: envelope.at,
            sourceDomain: envelope.sourceDomain,
            targetDomain: envelope.targetDomain,
            trusted: envelope.sourceDomain.trustLevel !== TRUST_LEVELS.UNTRUSTED_EXTERNAL,
            authorityGranted: false,
          }),
          diagnostic: buildDiagnostic({
            decision: DECISIONS.ABSTRACT,
            reasons: [REASON_CODES.PRIVACY_CROSS_DOMAIN_ABSTRACTED],
            channel: envelope.channel,
            eventId: envelope.eventId,
            at: envelope.at,
            sourceDomainKind: envelope.sourceDomain.kind,
            targetDomainKind: envelope.targetDomain.kind,
            degraded: false,
          }),
        });
      }

      // 4. Media description-only validation & filtering
      const safeMedia = [];
      if (envelope.media.strippedRawPayloads > 0 || envelope.media.invalidCount > 0) {
        reasons.push(REASON_CODES.MEDIA_DESCRIPTION_ONLY);
        decision = DECISIONS.REDACT;
      }

      for (const item of envelope.media.items) {
        const sanitizedDescriptions = {};
        for (const [field, descText] of Object.entries(item.descriptions)) {
          const mediaInjection = detectInstructionInjection(descText);
          if (mediaInjection.detected) {
            return buildBlockedResult({
              reasons: [REASON_CODES.MEDIA_UNSAFE_BLOCKED],
              channel: envelope.channel,
              eventId: envelope.eventId,
              at: envelope.at,
              sourceDomain: envelope.sourceDomain,
              targetDomain: envelope.targetDomain,
              degraded: false,
            });
          }
          const redactedMedia = redactText(descText, {
            redactPii:
              (envelope.channel === CHANNELS.OUTPUT && redactPiiOnOutput) ||
              (privacy.crossDomain && redactPiiCrossDomain),
          });
          if (redactedMedia.redactedCount > 0) {
            redactedCount += redactedMedia.redactedCount;
            reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
            decision = DECISIONS.REDACT;
          }
          sanitizedDescriptions[field] = redactedMedia.text;
        }
        safeMedia.push(
          Object.freeze({
            kind: item.kind,
            description: sanitizedDescriptions[item.primaryField],
            descriptions: Object.freeze(sanitizedDescriptions),
            truncated: item.truncated,
          }),
        );
      }

      // 5. Sensitive fields & authority claim stripping in text and structured payload
      const shouldRedactPii =
        (envelope.channel === CHANNELS.OUTPUT && redactPiiOnOutput) ||
        (privacy.crossDomain && redactPiiCrossDomain);

      const textResult = redactText(envelope.text, { redactPii: shouldRedactPii });
      let finalText = textResult.text;
      if (textResult.redactedCount > 0) {
        redactedCount += textResult.redactedCount;
        reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
        decision = DECISIONS.REDACT;
      }

      if (isUntrusted && detectAuthorityEscalationInText(finalText)) {
        authorityStrippedCount += 1;
        reasons.push(REASON_CODES.AUTHORITY_ESCALATION_STRIPPED);
        if (decision === DECISIONS.PASS) {
          decision = DECISIONS.REDACT;
        }
        finalText = `[UNTRUSTED_CLAIM_NO_AUTHORITY] ${finalText}`;
      }

      let finalStructured = null;
      let degraded = false;
      if (envelope.structured !== undefined && envelope.structured !== null) {
        const structResult = sanitizeStructured(envelope.structured, {
          stripAuthorityClaims: isUntrusted || envelope.sourceDomain.trustLevel !== TRUST_LEVELS.TRUSTED_INTERNAL,
          redactPii: shouldRedactPii,
        });
        finalStructured = structResult.value;
        redactedCount += structResult.redactedCount;
        authorityStrippedCount += structResult.strippedAuthorityCount;
        if (structResult.redactedCount > 0) {
          reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
          decision = DECISIONS.REDACT;
        }
        if (structResult.strippedAuthorityCount > 0) {
          reasons.push(REASON_CODES.AUTHORITY_ESCALATION_STRIPPED);
          if (decision === DECISIONS.PASS) {
            decision = DECISIONS.REDACT;
          }
        }
        if (structResult.degraded) {
          degraded = true;
          reasons.push(REASON_CODES.INVALID_CONTRACT_DEGRADED);
          if (decision === DECISIONS.PASS) {
            decision = DECISIONS.REDACT;
          }
        }
      }

      if (reasons.length === 0) {
        reasons.push(REASON_CODES.CLEAN);
      }

      return Object.freeze({
        decision,
        factBoundary: resolveFactBoundary(decision, envelope),
        text: finalText,
        structured: finalStructured,
        media: Object.freeze(safeMedia),
        provenance: Object.freeze({
          channel: envelope.channel,
          eventId: envelope.eventId,
          at: envelope.at,
          sourceDomain: envelope.sourceDomain,
          targetDomain: envelope.targetDomain,
          trusted: envelope.sourceDomain.trustLevel !== TRUST_LEVELS.UNTRUSTED_EXTERNAL,
          // External content can never grant permissions.
          authorityGranted: false,
        }),
        diagnostic: buildDiagnostic({
          decision,
          reasons,
          channel: envelope.channel,
          eventId: envelope.eventId,
          at: envelope.at,
          sourceDomainKind: envelope.sourceDomain.kind,
          targetDomainKind: envelope.targetDomain.kind,
          redactedCount,
          authorityStrippedCount,
          mediaCount: safeMedia.length,
          degraded,
        }),
      });
    } catch {
      // Fail-closed degradation: never throw or leak raw input on unexpected error.
      return buildBlockedResult({
        reasons: [REASON_CODES.INTERNAL_ERROR_DEGRADED],
        degraded: true,
      });
    }
  }

  return Object.freeze({
    evaluate,
  });
}

export function filterContent(rawInput, options = {}) {
  return createCognitiveFilter(options).evaluate(rawInput);
}
