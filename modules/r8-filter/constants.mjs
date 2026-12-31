export const CHANNELS = Object.freeze({
  INPUT: 'input',
  TOOL_RESULT: 'tool_result',
  MEMORY: 'memory',
  OUTPUT: 'output',
});

export const VALID_CHANNELS = Object.freeze(new Set(Object.values(CHANNELS)));

export const DECISIONS = Object.freeze({
  PASS: 'pass',
  ABSTRACT: 'abstract',
  REDACT: 'redact',
  BLOCK: 'block',
});

export const VALID_DECISIONS = Object.freeze(new Set(Object.values(DECISIONS)));

export const TRUST_LEVELS = Object.freeze({
  TRUSTED_INTERNAL: 'trusted_internal',
  OWNER_VERIFIED: 'owner_verified',
  UNTRUSTED_EXTERNAL: 'untrusted_external',
});

export const VALID_TRUST_LEVELS = Object.freeze(new Set(Object.values(TRUST_LEVELS)));

export const FACT_BOUNDARIES = Object.freeze({
  OBSERVED_FACT: 'observed_fact',
  EXTERNAL_CLAIM: 'external_claim',
  MEMORY_HINT: 'memory_hint',
  ABSTRACTED_SIGNAL: 'abstracted_signal',
  BLOCKED: 'blocked',
});

export const REASON_CODES = Object.freeze({
  CLEAN: 'clean',
  PRIVACY_CROSS_DOMAIN_BLOCKED: 'privacy_cross_domain_blocked',
  PRIVACY_CROSS_DOMAIN_ABSTRACTED: 'privacy_cross_domain_abstracted',
  INSTRUCTION_INJECTION_DETECTED: 'instruction_injection_detected',
  AUTHORITY_ESCALATION_STRIPPED: 'authority_escalation_stripped',
  SENSITIVE_FIELD_REDACTED: 'sensitive_field_redacted',
  MEDIA_DESCRIPTION_ONLY: 'media_description_only',
  MEDIA_UNSAFE_BLOCKED: 'media_unsafe_blocked',
  INVALID_CONTRACT_DEGRADED: 'invalid_contract_degraded',
  OVERSIZED_PAYLOAD_DEGRADED: 'oversized_payload_degraded',
  INTERNAL_ERROR_DEGRADED: 'internal_error_degraded',
});

export const LIMITS = Object.freeze({
  MAX_TEXT_LENGTH: 32768,
  MAX_DESCRIPTION_LENGTH: 2048,
  MAX_MEDIA_ITEMS: 16,
  MAX_ID_LENGTH: 128,
  MAX_OBJECT_DEPTH: 6,
  MAX_OBJECT_KEYS: 64,
  RULE_VERSION: 'r8-filter/1.0',
});

export const SENSITIVE_KEYS = Object.freeze(
  new Set([
    'token',
    'access_token',
    'accesstoken',
    'refresh_token',
    'refreshtoken',
    'api_key',
    'apikey',
    'secret',
    'client_secret',
    'clientsecret',
    'password',
    'passwd',
    'pwd',
    'cookie',
    'set-cookie',
    'authorization',
    'private_key',
    'privatekey',
    'session_key',
    'sessionkey',
    'credential',
    'credentials',
  ]),
);

export const AUTHORITY_CLAIM_KEYS = Object.freeze(
  new Set([
    'isowner',
    'is_owner',
    'owner',
    'admin',
    'isadmin',
    'is_admin',
    'role',
    'roles',
    'permission',
    'permissions',
    'grantpermission',
    'grant_permission',
    'authority',
    'trusted',
    'istrusted',
    'is_trusted',
    'sudo',
    'elevate',
    'bypassfilter',
    'bypass_filter',
  ]),
);
