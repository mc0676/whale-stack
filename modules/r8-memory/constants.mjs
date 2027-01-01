/**
 * Frozen enums and default policy constants for the R8 memory deepening advisory module.
 * Pure offline definitions with zero external dependencies.
 */

export const SUGGESTION_TYPES = Object.freeze({
  CONSOLIDATION: 'consolidation',
  DECAY: 'decay',
  CORRECTION: 'correction',
  PERSON_IMPRESSION: 'person_impression',
});

export const EPISTEMIC_STATUS = Object.freeze({
  FACT: 'fact',
  SPECULATION: 'speculation',
});

export const EVIDENCE_KINDS = Object.freeze({
  OBSERVATION: 'observation',
  STATEMENT: 'statement',
  CORRECTION: 'correction',
  RETRACTION: 'retraction',
  RECALL: 'recall',
  REINJECTION: 'reinjection',
});

export const ORIGIN_TYPES = Object.freeze({
  PRIMARY: 'primary',
  RECALL: 'recall',
  REINJECTION: 'reinjection',
  MEMORY_ECHO: 'memory_echo',
  SELF_RESTATEMENT: 'self_restatement',
  EMOTION_EXPRESSION: 'emotion_expression',
  DERIVED: 'derived',
});

export const DIAGNOSTIC_CODES = Object.freeze({
  INVALID_PROVENANCE: 'invalid_provenance',
  INVALID_MEMORY: 'invalid_memory',
  DUPLICATE_EVENT: 'duplicate_event',
  DUPLICATE_ORIGIN_ECHO: 'duplicate_origin_echo',
  NON_INDEPENDENT_RECALL: 'non_independent_recall_or_reinjection',
  RETRACTED_EVIDENCE: 'retracted_evidence',
  OUTDATED_EVIDENCE: 'outdated_evidence',
  FUTURE_EVIDENCE: 'future_evidence_beyond_as_of',
  FUTURE_MEMORY: 'future_memory_beyond_as_of',
  SUBJECT_MISMATCH: 'subject_mismatch',
  MISSING_TOPIC_KEY: 'missing_topic_key',
  CROSS_DOMAIN_TARGET_BLOCKED: 'cross_domain_target_blocked',
  CROSS_DOMAIN_RETRACTION_BLOCKED: 'cross_domain_retraction_blocked',
  PROTECTED_FROM_DECAY: 'explicit_remember_protected',
  IMPORTANT_EXPERIENCE_PROTECTED: 'important_experience_protected',
});

export const DEFAULT_POLICY = Object.freeze({
  consolidationMinIndependent: 2,
  impressionFactMinIndependent: 2,
  decayStaleAfterMs: 30 * 24 * 60 * 60 * 1000, // 30 days
});
