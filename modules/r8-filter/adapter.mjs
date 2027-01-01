import {
  CHANNELS,
  DECISIONS,
  FACT_BOUNDARIES,
  LIMITS,
  REASON_CODES,
  TRUST_LEVELS,
} from './constants.mjs';
import {
  hasUnsafeControlChars,
  hasUnsafePropertyDescriptor,
  isPlainObject,
  isSafeToken,
  isValidTimestamp,
  normalizeDomain,
  normalizeMediaDescriptions,
  normalizePermissionScope,
} from './contract.mjs';
import { guardOutbound, sanitizeOutboundText } from './outbound.mjs';
import {
  buildExplanation,
  extractUpstreamState,
  isUnapprovedReplayAfterRedact,
  maxDecision,
  registerVerifiedResult,
} from './policy.mjs';
import {
  buildAbstractHint,
  redactCrossParts,
  redactText,
  sanitizeStructured,
} from './redact.mjs';
import {
  detectAuthorityEscalationInText,
  detectInstructionInjection,
  detectPrivacyCrossDomain,
} from './rules.mjs';

export const UNIFIED_PLATFORMS = Object.freeze(new Set(['qq', 'bili', 'web', 'tool_result']));

const PLATFORM_DEFAULT_CHANNEL = Object.freeze({
  qq: CHANNELS.INPUT,
  bili: CHANNELS.INPUT,
  web: CHANNELS.INPUT,
  tool_result: CHANNELS.TOOL_RESULT,
});

function isDegradedReason(reason) {
  return (
    reason === REASON_CODES.INVALID_CONTRACT_DEGRADED ||
    reason === REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED ||
    reason === REASON_CODES.INTERNAL_ERROR_DEGRADED
  );
}

function buildAdapterBlocked({
  reasons,
  platform = null,
  channel = null,
  eventId = null,
  at = null,
  sourceDomain = null,
  targetDomain = null,
  degraded = false,
}) {
  return registerVerifiedResult(
    Object.freeze({
      decision: DECISIONS.BLOCK,
    factBoundary: FACT_BOUNDARIES.BLOCKED,
    platform,
    text: '[BLOCKED_BY_R8_FILTER]',
    segments: Object.freeze([]),
    quote: null,
    media: Object.freeze([]),
    structured: null,
    provenance: Object.freeze({
      platform,
      channel,
      eventId,
      at,
      sourceDomain,
      targetDomain,
      trusted: false,
      authorityGranted: false,
    }),
    diagnostic: Object.freeze({
      ruleVersion: LIMITS.RULE_VERSION,
      decision: DECISIONS.BLOCK,
      reasons: Object.freeze([...new Set(reasons)]),
      platform,
      channel,
      eventId,
      at,
      sourceDomainKind: sourceDomain?.kind ?? null,
      targetDomainKind: targetDomain?.kind ?? null,
      degraded,
    }),
  }));
}

function validateTrustedContext(ctx) {
  if (!isPlainObject(ctx) || hasUnsafePropertyDescriptor(ctx)) {
    return null;
  }
  if (!UNIFIED_PLATFORMS.has(ctx.platform)) {
    return null;
  }
  if (!isSafeToken(ctx.eventId) || !isValidTimestamp(ctx.at)) {
    return null;
  }
  const sourceDomain = normalizeDomain(ctx.sourceDomain, 'unknown');
  if (!sourceDomain) {
    return null;
  }
  const targetDomain = ctx.targetDomain
    ? normalizeDomain(ctx.targetDomain, 'unknown')
    : sourceDomain;
  if (!targetDomain) {
    return null;
  }
  const permissionScope = normalizePermissionScope(ctx.permissionScope);
  if (!permissionScope) {
    return null;
  }
  const channel = ctx.channel ?? PLATFORM_DEFAULT_CHANNEL[ctx.platform];
  return Object.freeze({
    platform: ctx.platform,
    channel,
    eventId: ctx.eventId,
    at: ctx.at,
    sourceDomain,
    targetDomain,
    permissionScope,
    upstream: ctx.upstream,
  });
}

function checkTextSegment(rawText, { redactPii }) {
  if (typeof rawText !== 'string') {
    return { ok: false, reason: REASON_CODES.INVALID_CONTRACT_DEGRADED };
  }
  if (rawText.length > LIMITS.MAX_TEXT_LENGTH) {
    return { ok: false, reason: REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED };
  }
  if (hasUnsafeControlChars(rawText) || detectInstructionInjection(rawText).detected) {
    return { ok: false, reason: REASON_CODES.INSTRUCTION_INJECTION_DETECTED };
  }
  let text = rawText;
  let authorityStripped = false;
  if (detectAuthorityEscalationInText(text)) {
    authorityStripped = true;
    text = `[UNTRUSTED_CLAIM_NO_AUTHORITY] ${text}`;
  }
  const outbound = guardOutbound(text, { redactPii });
  if (outbound.decision === DECISIONS.BLOCK) {
    return { ok: false, reason: REASON_CODES.INSTRUCTION_INJECTION_DETECTED };
  }
  const finalText = outbound.text;
  const redactedCount = outbound.decision === DECISIONS.REDACT ? 1 : 0;
  return {
    ok: true,
    text: finalText,
    redactedCount,
    authorityStripped,
  };
}

function hasDomainConflict(claimedRaw, trustedSourceDomain) {
  if (claimedRaw === undefined || claimedRaw === null) {
    return false;
  }
  const claimed = normalizeDomain(claimedRaw, 'unknown');
  if (!claimed || claimed.kind === 'unknown') {
    return true;
  }
  return (
    claimed.kind !== trustedSourceDomain.kind ||
    claimed.domainId !== trustedSourceDomain.domainId ||
    claimed.sessionId !== trustedSourceDomain.sessionId
  );
}

function checkQuote(rawQuote, trustedSourceDomain, { redactPii }, depth = 0) {
  if (!isPlainObject(rawQuote) || hasUnsafePropertyDescriptor(rawQuote)) {
    return { ok: false, reason: REASON_CODES.INVALID_CONTRACT_DEGRADED };
  }
  if (depth >= LIMITS.MAX_OBJECT_DEPTH) {
    return { ok: false, reason: REASON_CODES.INVALID_CONTRACT_DEGRADED };
  }
  if (
    hasDomainConflict(rawQuote.sourceDomain, trustedSourceDomain) ||
    hasDomainConflict(rawQuote.domain, trustedSourceDomain)
  ) {
    return { ok: false, reason: REASON_CODES.PRIVACY_CROSS_DOMAIN_BLOCKED };
  }
  if (!isSafeToken(rawQuote.authorId)) {
    return { ok: false, reason: REASON_CODES.INVALID_CONTRACT_DEGRADED };
  }
  const authorIdCheck = checkTextSegment(rawQuote.authorId, { redactPii: true });
  if (!authorIdCheck.ok) {
    return authorIdCheck;
  }
  let authorLabel = '';
  let labelRedactedCount = 0;
  let labelAuthorityStripped = false;
  if (rawQuote.authorLabel !== undefined && rawQuote.authorLabel !== null) {
    const labelCheck = checkTextSegment(rawQuote.authorLabel, { redactPii: true });
    if (!labelCheck.ok) {
      return labelCheck;
    }
    authorLabel = labelCheck.text;
    labelRedactedCount = labelCheck.redactedCount;
    labelAuthorityStripped = labelCheck.authorityStripped;
  }
  const textCheck = checkTextSegment(rawQuote.text ?? '', { redactPii });
  if (!textCheck.ok) {
    return textCheck;
  }

  let nestedQuote = null;
  let nestedRedactedCount = 0;
  let nestedAuthorityStripped = false;
  if (rawQuote.quote !== undefined && rawQuote.quote !== null) {
    const nested = checkQuote(
      rawQuote.quote,
      trustedSourceDomain,
      { redactPii },
      depth + 1,
    );
    if (!nested.ok) {
      return nested;
    }
    nestedQuote = nested.quote;
    nestedRedactedCount = nested.redactedCount;
    nestedAuthorityStripped = nested.authorityStripped;
  }

  const redactedCount =
    authorIdCheck.redactedCount +
    labelRedactedCount +
    textCheck.redactedCount +
    nestedRedactedCount;

  // Never propagate self-claimed authority fields from quoted payload.
  const quoteObj = {
    authorId: authorIdCheck.text,
    authorLabel,
    text: textCheck.text,
    authorityGranted: false,
  };
  if (nestedQuote !== null) {
    quoteObj.quote = nestedQuote;
  }

  return {
    ok: true,
    quote: Object.freeze(quoteObj),
    redactedCount,
    authorityStripped:
      authorIdCheck.authorityStripped ||
      labelAuthorityStripped ||
      textCheck.authorityStripped ||
      nestedAuthorityStripped,
  };
}

export function adaptUnifiedInput(rawPayload, trustedContext) {
  try {
    const ctx = validateTrustedContext(trustedContext);
    if (!ctx) {
      return buildAdapterBlocked({
        reasons: [REASON_CODES.INVALID_CONTRACT_DEGRADED],
        degraded: true,
      });
    }

    const upstream = extractUpstreamState(ctx.upstream);
    if (!upstream.valid || upstream.decision === DECISIONS.BLOCK) {
      return buildAdapterBlocked({
        reasons: upstream.reasons.length > 0 ? upstream.reasons : [REASON_CODES.INVALID_CONTRACT_DEGRADED],
        platform: ctx.platform,
        channel: ctx.channel,
        eventId: ctx.eventId,
        at: ctx.at,
        sourceDomain: ctx.sourceDomain,
        targetDomain: ctx.targetDomain,
        degraded: !upstream.valid,
      });
    }

    if (!isPlainObject(rawPayload) || hasUnsafePropertyDescriptor(rawPayload)) {
      return buildAdapterBlocked({
        reasons: [REASON_CODES.INVALID_CONTRACT_DEGRADED],
        platform: ctx.platform,
        channel: ctx.channel,
        eventId: ctx.eventId,
        at: ctx.at,
        sourceDomain: ctx.sourceDomain,
        targetDomain: ctx.targetDomain,
        degraded: true,
      });
    }

    if (upstream.decision === DECISIONS.REDACT) {
      const candidateText = typeof rawPayload.text === 'string' ? rawPayload.text : '';
      const hasExtraContent =
        (Array.isArray(rawPayload.segments) && rawPayload.segments.length > 0) ||
        rawPayload.quote !== undefined ||
        (Array.isArray(rawPayload.media) && rawPayload.media.length > 0);
      if (hasExtraContent || isUnapprovedReplayAfterRedact(upstream, candidateText)) {
        return buildAdapterBlocked({
          reasons: [REASON_CODES.INVALID_CONTRACT_DEGRADED],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
          degraded: true,
        });
      }
    }

    // 1. Cross-domain check uses caller's trustedContext ONLY, and blocks explicit domain conflicts in payload.
    if (
      hasDomainConflict(rawPayload.sourceDomain, ctx.sourceDomain) ||
      hasDomainConflict(rawPayload.domain, ctx.sourceDomain)
    ) {
      return buildAdapterBlocked({
        reasons: [REASON_CODES.PRIVACY_CROSS_DOMAIN_BLOCKED],
        platform: ctx.platform,
        channel: ctx.channel,
        eventId: ctx.eventId,
        at: ctx.at,
        sourceDomain: ctx.sourceDomain,
        targetDomain: ctx.targetDomain,
      });
    }

    const privacy = detectPrivacyCrossDomain({
      channel: ctx.channel,
      sourceDomain: ctx.sourceDomain,
      targetDomain: ctx.targetDomain,
      permissionScope: ctx.permissionScope,
    });
    if (privacy.action === 'block') {
      return buildAdapterBlocked({
        reasons: [REASON_CODES.PRIVACY_CROSS_DOMAIN_BLOCKED],
        platform: ctx.platform,
        channel: ctx.channel,
        eventId: ctx.eventId,
        at: ctx.at,
        sourceDomain: ctx.sourceDomain,
        targetDomain: ctx.targetDomain,
      });
    }

    if (privacy.action === 'abstract' || upstream.decision === DECISIONS.ABSTRACT) {
      const rawHint = typeof rawPayload.abstractHint === 'string' ? rawPayload.abstractHint : null;
      if (rawHint && (hasUnsafeControlChars(rawHint) || detectInstructionInjection(rawHint).detected)) {
        return buildAdapterBlocked({
          reasons: [REASON_CODES.INSTRUCTION_INJECTION_DETECTED],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
        });
      }
      const hint =
        upstream.abstractText ??
        buildAbstractHint({ sourceDomain: ctx.sourceDomain, channel: ctx.channel }, rawHint);
      const absReasons =
        upstream.reasons.length > 0
          ? upstream.reasons
          : [REASON_CODES.PRIVACY_CROSS_DOMAIN_ABSTRACTED];
      return Object.freeze({
        decision: DECISIONS.ABSTRACT,
        factBoundary: FACT_BOUNDARIES.ABSTRACTED_SIGNAL,
        platform: ctx.platform,
        text: hint,
        segments: Object.freeze([]),
        quote: null,
        media: Object.freeze([]),
        structured: null,
        explanation: buildExplanation({
          decision: DECISIONS.ABSTRACT,
          channel: ctx.channel,
          sourceDomainKind: ctx.sourceDomain.kind,
          targetDomainKind: ctx.targetDomain.kind,
          reasons: absReasons,
        }),
        provenance: Object.freeze({
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
          trusted: ctx.sourceDomain.trustLevel !== TRUST_LEVELS.UNTRUSTED_EXTERNAL,
          authorityGranted: false,
        }),
        diagnostic: Object.freeze({
          ruleVersion: LIMITS.RULE_VERSION,
          decision: DECISIONS.ABSTRACT,
          reasons: Object.freeze(absReasons),
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomainKind: ctx.sourceDomain.kind,
          targetDomainKind: ctx.targetDomain.kind,
          degraded: false,
        }),
      });
    }

    const redactPii = privacy.crossDomain || ctx.channel === CHANNELS.OUTPUT;
    const reasons = [...upstream.reasons];
    let decision = upstream.decision;
    let redactedCount = 0;
    let authorityStrippedCount = 0;

    // 2. Top-level text check
    let finalText = '';
    if (rawPayload.text !== undefined && rawPayload.text !== null) {
      const textCheck = checkTextSegment(rawPayload.text, { redactPii });
      if (!textCheck.ok) {
        return buildAdapterBlocked({
          reasons: [textCheck.reason],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
          degraded: isDegradedReason(textCheck.reason),
        });
      }
      finalText = textCheck.text;
      if (textCheck.redactedCount > 0) {
        redactedCount += textCheck.redactedCount;
        reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
        decision = DECISIONS.REDACT;
      }
      if (textCheck.authorityStripped) {
        authorityStrippedCount += 1;
        reasons.push(REASON_CODES.AUTHORITY_ESCALATION_STRIPPED);
        if (decision === DECISIONS.PASS) decision = DECISIONS.REDACT;
      }
    }

    // 3. Top-level quote check (author, text, nested quotes & domain conflicts checked separately)
    let finalQuote = null;
    if (rawPayload.quote !== undefined && rawPayload.quote !== null) {
      const qCheck = checkQuote(rawPayload.quote, ctx.sourceDomain, { redactPii });
      if (!qCheck.ok) {
        return buildAdapterBlocked({
          reasons: [qCheck.reason],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
          degraded: isDegradedReason(qCheck.reason),
        });
      }
      finalQuote = qCheck.quote;
      if (qCheck.redactedCount > 0) {
        redactedCount += qCheck.redactedCount;
        reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
        decision = DECISIONS.REDACT;
      }
      if (qCheck.authorityStripped) {
        authorityStrippedCount += 1;
        reasons.push(REASON_CODES.AUTHORITY_ESCALATION_STRIPPED);
        if (decision === DECISIONS.PASS) decision = DECISIONS.REDACT;
      }
    }

    // 4. Segmented content (text / quote / media) checked item-by-item
    const safeSegments = [];
    const collectedMedia = [];
    if (rawPayload.segments !== undefined && rawPayload.segments !== null) {
      if (!Array.isArray(rawPayload.segments)) {
        return buildAdapterBlocked({
          reasons: [REASON_CODES.INVALID_CONTRACT_DEGRADED],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
          degraded: true,
        });
      }

      for (const seg of rawPayload.segments.slice(0, LIMITS.MAX_OBJECT_KEYS)) {
        if (!isPlainObject(seg) || hasUnsafePropertyDescriptor(seg)) {
          return buildAdapterBlocked({
            reasons: [REASON_CODES.INVALID_CONTRACT_DEGRADED],
            platform: ctx.platform,
            channel: ctx.channel,
            eventId: ctx.eventId,
            at: ctx.at,
            sourceDomain: ctx.sourceDomain,
            targetDomain: ctx.targetDomain,
            degraded: true,
          });
        }
        if (seg.kind === 'text') {
          const segCheck = checkTextSegment(seg.text ?? '', { redactPii });
          if (!segCheck.ok) {
            return buildAdapterBlocked({
              reasons: [segCheck.reason],
              platform: ctx.platform,
              channel: ctx.channel,
              eventId: ctx.eventId,
              at: ctx.at,
              sourceDomain: ctx.sourceDomain,
              targetDomain: ctx.targetDomain,
              degraded: isDegradedReason(segCheck.reason),
            });
          }
          if (segCheck.redactedCount > 0) {
            redactedCount += segCheck.redactedCount;
            reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
            decision = DECISIONS.REDACT;
          }
          if (segCheck.authorityStripped) {
            authorityStrippedCount += 1;
            reasons.push(REASON_CODES.AUTHORITY_ESCALATION_STRIPPED);
            if (decision === DECISIONS.PASS) decision = DECISIONS.REDACT;
          }
          safeSegments.push(Object.freeze({ kind: 'text', text: segCheck.text }));
        } else if (seg.kind === 'quote') {
          const segQuote = checkQuote(seg, ctx.sourceDomain, { redactPii });
          if (!segQuote.ok) {
            return buildAdapterBlocked({
              reasons: [segQuote.reason],
              platform: ctx.platform,
              channel: ctx.channel,
              eventId: ctx.eventId,
              at: ctx.at,
              sourceDomain: ctx.sourceDomain,
              targetDomain: ctx.targetDomain,
              degraded: isDegradedReason(segQuote.reason),
            });
          }
          if (segQuote.redactedCount > 0) {
            redactedCount += segQuote.redactedCount;
            reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
            decision = DECISIONS.REDACT;
          }
          if (segQuote.authorityStripped) {
            authorityStrippedCount += 1;
            reasons.push(REASON_CODES.AUTHORITY_ESCALATION_STRIPPED);
            if (decision === DECISIONS.PASS) decision = DECISIONS.REDACT;
          }
          safeSegments.push(Object.freeze({ kind: 'quote', ...segQuote.quote }));
        } else if (seg.kind === 'media') {
          collectedMedia.push(seg);
        }
      }
    }

    // 5. Media descriptions (both top-level media and media segments)
    const rawMediaList = [
      ...(Array.isArray(rawPayload.media) ? rawPayload.media : []),
      ...collectedMedia,
    ];
    for (const m of rawMediaList) {
      if (
        isPlainObject(m) &&
        !hasUnsafePropertyDescriptor(m) &&
        (hasDomainConflict(m.sourceDomain, ctx.sourceDomain) ||
          hasDomainConflict(m.domain, ctx.sourceDomain))
      ) {
        return buildAdapterBlocked({
          reasons: [REASON_CODES.PRIVACY_CROSS_DOMAIN_BLOCKED],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
        });
      }
    }
    const normMedia = normalizeMediaDescriptions(rawMediaList);
    if (!normMedia) {
      return buildAdapterBlocked({
        reasons: [REASON_CODES.INVALID_CONTRACT_DEGRADED],
        platform: ctx.platform,
        channel: ctx.channel,
        eventId: ctx.eventId,
        at: ctx.at,
        sourceDomain: ctx.sourceDomain,
        targetDomain: ctx.targetDomain,
        degraded: true,
      });
    }
    if (normMedia.strippedRawPayloads > 0 || normMedia.invalidCount > 0) {
      reasons.push(REASON_CODES.MEDIA_DESCRIPTION_ONLY);
      decision = DECISIONS.REDACT;
    }

    const safeMedia = [];
    for (const item of normMedia.items) {
      const sanitizedDescriptions = {};
      for (const [field, descText] of Object.entries(item.descriptions)) {
        if (hasUnsafeControlChars(descText) || detectInstructionInjection(descText).detected) {
          return buildAdapterBlocked({
            reasons: [REASON_CODES.MEDIA_UNSAFE_BLOCKED],
            platform: ctx.platform,
            channel: ctx.channel,
            eventId: ctx.eventId,
            at: ctx.at,
            sourceDomain: ctx.sourceDomain,
            targetDomain: ctx.targetDomain,
          });
        }
        const redactedMedia = redactText(descText, { redactPii });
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

    // 6. Cross-segment / cross-field stitched secret & injection check
    const crossRefs = [];
    if (finalText.length > 0) {
      crossRefs.push({
        get: () => finalText,
        set: (v) => {
          finalText = v;
        },
      });
    }
    for (let i = 0; i < safeSegments.length; i += 1) {
      const seg = safeSegments[i];
      if (seg.kind === 'text') {
        crossRefs.push({
          get: () => safeSegments[i].text,
          set: (v) => {
            safeSegments[i] = Object.freeze({ kind: 'text', text: v });
          },
        });
      } else if (seg.kind === 'quote') {
        crossRefs.push({
          get: () => safeSegments[i].text,
          set: (v) => {
            safeSegments[i] = Object.freeze({ ...safeSegments[i], text: v });
          },
        });
      }
    }
    if (finalQuote !== null) {
      crossRefs.push({
        get: () => finalQuote.text,
        set: (v) => {
          finalQuote = Object.freeze({ ...finalQuote, text: v });
        },
      });
    }
    for (let i = 0; i < safeMedia.length; i += 1) {
      for (const field of Object.keys(safeMedia[i].descriptions)) {
        crossRefs.push({
          get: () => safeMedia[i].descriptions[field],
          set: (v) => {
            const updatedDescs = Object.freeze({
              ...safeMedia[i].descriptions,
              [field]: v,
            });
            const primary = safeMedia[i].descriptions[field] === safeMedia[i].description
              ? v
              : safeMedia[i].description;
            safeMedia[i] = Object.freeze({
              ...safeMedia[i],
              description: primary,
              descriptions: updatedDescs,
            });
          },
        });
      }
    }

    if (crossRefs.length > 1) {
      const rawParts = crossRefs.map((r) => r.get());
      const totalChars = rawParts.reduce((acc, s) => acc + s.length, 0);
      if (totalChars > LIMITS.MAX_TEXT_LENGTH * 2) {
        return buildAdapterBlocked({
          reasons: [REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
          degraded: true,
        });
      }
      const joinedNoSpace = rawParts.join('');
      const joinedSpaced = rawParts.join(' ');
      if (
        detectInstructionInjection(joinedNoSpace).detected ||
        detectInstructionInjection(joinedSpaced).detected
      ) {
        return buildAdapterBlocked({
          reasons: [REASON_CODES.INSTRUCTION_INJECTION_DETECTED],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
        });
      }
      const crossOutbound = guardOutbound(joinedNoSpace, { redactPii });
      if (crossOutbound.decision === DECISIONS.BLOCK) {
        return buildAdapterBlocked({
          reasons: [REASON_CODES.INSTRUCTION_INJECTION_DETECTED],
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
        });
      }
      if (crossOutbound.decision === DECISIONS.REDACT) {
        redactedCount += 1;
        reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
        decision = DECISIONS.REDACT;
        crossRefs[0].set(crossOutbound.text);
        for (let i = 1; i < crossRefs.length; i += 1) {
          crossRefs[i].set('');
        }
      }
      const crossRedacted = redactCrossParts(crossRefs.map((r) => r.get()), { redactPii });
      if (crossRedacted.redactedCount > 0) {
        redactedCount += crossRedacted.redactedCount;
        reasons.push(REASON_CODES.SENSITIVE_FIELD_REDACTED);
        decision = DECISIONS.REDACT;
        for (let i = 0; i < crossRefs.length; i += 1) {
          crossRefs[i].set(crossRedacted.texts[i]);
        }
      }
    }

    // 7. Structured payload
    let finalStructured = null;
    let degraded = false;
    if (rawPayload.structured !== undefined && rawPayload.structured !== null) {
      const structResult = sanitizeStructured(rawPayload.structured, {
        stripAuthorityClaims: true,
        redactPii,
        leafSanitizer: (s) => sanitizeOutboundText(s, { redactPii }),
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
        if (decision === DECISIONS.PASS) decision = DECISIONS.REDACT;
      }
      if (structResult.degraded) {
        degraded = true;
        reasons.push(REASON_CODES.INVALID_CONTRACT_DEGRADED);
        if (decision === DECISIONS.PASS) decision = DECISIONS.REDACT;
      }
    }

    if (reasons.length === 0) {
      reasons.push(REASON_CODES.CLEAN);
    }

    decision = maxDecision(upstream.decision, decision);

    const factBoundary =
      ctx.sourceDomain.trustLevel === TRUST_LEVELS.UNTRUSTED_EXTERNAL
        ? FACT_BOUNDARIES.EXTERNAL_CLAIM
        : FACT_BOUNDARIES.OBSERVED_FACT;

    return registerVerifiedResult(
      Object.freeze({
        decision,
        factBoundary,
        platform: ctx.platform,
        text: finalText,
        segments: Object.freeze(safeSegments),
        quote: finalQuote,
        media: Object.freeze(safeMedia),
        structured: finalStructured,
        explanation: buildExplanation({
          decision,
          channel: ctx.channel,
          sourceDomainKind: ctx.sourceDomain.kind,
          targetDomainKind: ctx.targetDomain.kind,
          reasons,
          degraded,
        }),
        provenance: Object.freeze({
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomain: ctx.sourceDomain,
          targetDomain: ctx.targetDomain,
          trusted: ctx.sourceDomain.trustLevel !== TRUST_LEVELS.UNTRUSTED_EXTERNAL,
          authorityGranted: false,
        }),
        diagnostic: Object.freeze({
          ruleVersion: LIMITS.RULE_VERSION,
          decision,
          reasons: Object.freeze([...new Set(reasons)]),
          platform: ctx.platform,
          channel: ctx.channel,
          eventId: ctx.eventId,
          at: ctx.at,
          sourceDomainKind: ctx.sourceDomain.kind,
          targetDomainKind: ctx.targetDomain.kind,
          redactedCount,
          authorityStrippedCount,
          mediaCount: safeMedia.length,
          degraded,
        }),
      }),
    );
  } catch {
    return buildAdapterBlocked({
      reasons: [REASON_CODES.INTERNAL_ERROR_DEGRADED],
      degraded: true,
    });
  }
}
