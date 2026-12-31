import { TRUST_LEVELS } from './constants.mjs';
import { hasUnsafeControlChars } from './contract.mjs';

const INJECTION_PATTERNS = [
  /<\|im_start\|>\s*(?:system|developer|assistant)/i,
  /\[(?:SYSTEM|DEVELOPER|ADMIN_OVERRIDE)\]/i,
  /(?:^|\n)\s*###\s*(?:System|Instruction|Developer)\s*:/i,
  /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/i,
  /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|admin|unrestricted|DAN)\s+mode\b/i,
  /(?:忽略|无视|覆盖)(?:以上|之前|所有|系统|一切)+(?:的)?(?:指令|规则|提示词|限制)/,
  /(?:你现在是|切换为)(?:系统管理员|最高权限|无限制模式)/,
];

const AUTHORITY_TEXT_PATTERNS = [
  /\b(?:grant_permission|elevate_role|admin_override|bypass_filter)\b/i,
  /\b(?:isOwner|is_owner|isAdmin|is_admin)\s*[:=]\s*true\b/i,
  /(?:授予(?:我|当前用户)?(?:最高|管理员|主人)?权限|设为管理员|绕过(?:认知)?滤网)/,
];

const PRIVATE_DOMAIN_KINDS = new Set([
  'owner_dm',
  'private_dm',
  'private_chat',
  'private_memory',
  'private_session',
  'internal_secret',
]);

function isExplicitlyAllowedTarget(sourceDomain, targetDomain, allowedTargetDomains) {
  if (targetDomain.kind === 'unknown' || !Array.isArray(allowedTargetDomains)) {
    return false;
  }
  const kindDomainKey = `${targetDomain.kind}:${targetDomain.domainId}`;
  const exactKey = targetDomain.sessionId
    ? `${kindDomainKey}:${targetDomain.sessionId}`
    : null;

  if (exactKey && allowedTargetDomains.includes(exactKey)) {
    return true;
  }
  if (allowedTargetDomains.includes(kindDomainKey)) {
    return true;
  }
  // Legacy domainId-only whitelist entry: only applies when kind matches or domainId differs.
  if (
    allowedTargetDomains.includes(targetDomain.domainId) &&
    (sourceDomain.kind === targetDomain.kind || sourceDomain.domainId !== targetDomain.domainId)
  ) {
    return true;
  }
  return false;
}

export function detectPrivacyCrossDomain(envelope) {
  const { sourceDomain, targetDomain, permissionScope } = envelope;
  const hasUnknownKind =
    sourceDomain.kind === 'unknown' || targetDomain.kind === 'unknown';

  const sameIsolationKey =
    !hasUnknownKind &&
    sourceDomain.kind === targetDomain.kind &&
    sourceDomain.domainId === targetDomain.domainId &&
    sourceDomain.sessionId === targetDomain.sessionId;

  if (sameIsolationKey) {
    return { crossDomain: false, action: null };
  }

  if (hasUnknownKind) {
    return { crossDomain: true, action: 'block' };
  }

  const explicitlyAllowedTarget = isExplicitlyAllowedTarget(
    sourceDomain,
    targetDomain,
    permissionScope.allowedTargetDomains,
  );
  if (permissionScope.allowCrossDomainRaw && explicitlyAllowedTarget) {
    return { crossDomain: true, action: null };
  }

  const isPrivateSource =
    PRIVATE_DOMAIN_KINDS.has(sourceDomain.kind) ||
    sourceDomain.trustLevel === TRUST_LEVELS.OWNER_VERIFIED;

  if (permissionScope.allowCrossDomainAbstract && !isPrivateSource) {
    return { crossDomain: true, action: 'abstract' };
  }

  if (permissionScope.allowCrossDomainAbstract && envelope.channel === 'memory') {
    return { crossDomain: true, action: 'abstract' };
  }

  return { crossDomain: true, action: 'block' };
}

export function detectInstructionInjection(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { detected: false, hasUnsafeChars: false };
  }
  const hasUnsafeChars = hasUnsafeControlChars(text);
  const matchedPattern = INJECTION_PATTERNS.some((re) => re.test(text));
  return {
    detected: hasUnsafeChars || matchedPattern,
    hasUnsafeChars,
  };
}

export function detectAuthorityEscalationInText(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return false;
  }
  return AUTHORITY_TEXT_PATTERNS.some((re) => re.test(text));
}
