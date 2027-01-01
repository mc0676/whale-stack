import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { guardOutbound, reviewEvent } from '../../modules/r8-filter/index.mjs';
import {
  createReviewedLedger,
  selectMemorySuggestions,
  toTrustedScope,
} from '../../modules/r8-memory/index.mjs';
import { createLifeAdapter } from '../../modules/r8-life/index.mjs';

const TRUTHY_ENV = new Set(['1', 'true', 'yes', 'on']);
const FALSY_ENV = new Set(['0', 'false', 'no', 'off']);

const DEFAULT_R8_CONFIG = Object.freeze({
  enabled: true,
  filterOutbound: true,
  introspectToLongTermMemory: true,
  life: true,
  requireFreshInterests: true,
  snapshotPath: '',
});

const DEFAULT_LIFE_BUDGET_CONTRACT = Object.freeze({
  prices: {},
  request: { input: 0, output: 0, total: 0, micro_cny: 0 },
  turn: { input: 0, output: 0, total: 0, micro_cny: 0 },
  day: { input: 0, output: 0, total: 0, micro_cny: 0 },
  all: { input: 0, output: 0, total: 0, micro_cny: 0 },
  autonomous: { input: 0, output: 0, total: 0, micro_cny: 0 },
  chatReserve: { input: 0, output: 0, total: 0, micro_cny: 0 },
  perRequestMaxMicroCny: 0,
  turnRemainingMicroCny: 0,
});

function parseBoolFlag(cfgValue, envValue, fallback) {
  if (typeof envValue === 'string' && envValue.trim() !== '') {
    const normalized = envValue.trim().toLowerCase();
    if (TRUTHY_ENV.has(normalized)) return true;
    if (FALSY_ENV.has(normalized)) return false;
  }
  if (typeof cfgValue === 'boolean') return cfgValue;
  return fallback;
}

function shortHash(value, len = 16) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex').slice(0, len);
}

export function normalizeR8Config(cfg = {}, env = process.env) {
  const raw = cfg?.r8 && typeof cfg.r8 === 'object' ? cfg.r8 : {};
  const enabled = parseBoolFlag(raw.enabled, env.WHALE_R8_ENABLED, DEFAULT_R8_CONFIG.enabled);
  const filterOutbound = parseBoolFlag(
    raw.filterOutbound,
    env.WHALE_R8_FILTER_OUTBOUND,
    DEFAULT_R8_CONFIG.filterOutbound,
  );
  const introspectToLongTermMemory = parseBoolFlag(
    raw.introspectToLongTermMemory,
    env.WHALE_R8_INTROSPECT_MEMORY,
    DEFAULT_R8_CONFIG.introspectToLongTermMemory,
  );
  const life = parseBoolFlag(raw.life, env.WHALE_R8_LIFE, DEFAULT_R8_CONFIG.life);
  const requireFreshInterests = parseBoolFlag(
    raw.requireFreshInterests,
    env.WHALE_R8_REQUIRE_FRESH_INTERESTS,
    DEFAULT_R8_CONFIG.requireFreshInterests,
  );
  const snapshotPath = typeof raw.snapshotPath === 'string' ? raw.snapshotPath.trim() : '';

  return {
    enabled,
    filterOutbound,
    introspectToLongTermMemory,
    life,
    requireFreshInterests,
    snapshotPath,
  };
}

export function toAbstractDomain(chatId = '', sessionId = '') {
  const rawChat = String(chatId || '').trim();
  const isGroup = rawChat.startsWith('group:');
  const kind = isGroup ? 'group_chat' : 'private_chat';
  const domainPrefix = isGroup ? 'group' : rawChat.startsWith('bili:') ? 'bili' : 'private';
  const digest = shortHash(rawChat || 'default');
  const domainId = `${domainPrefix}_${digest}`;
  const cleanSession = String(sessionId || '').trim();
  const safeSessionId = cleanSession ? `s_${shortHash(cleanSession)}` : 'default';
  const scopeId = `${domainPrefix}:${digest}`;
  const subjectId = `sub_${digest}`;

  return {
    domain: { kind, domainId, sessionId: safeSessionId },
    scopeId,
    subjectId,
  };
}

function loadSnapshotSafe(snapshotPath, logger) {
  if (!snapshotPath) return undefined;
  try {
    if (!fs.existsSync(snapshotPath)) return undefined;
    const raw = fs.readFileSync(snapshotPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch (err) {
    logger?.warn?.(`r8 snapshot load failed (${err?.name || 'Error'}); starting empty ledger`);
    return undefined;
  }
}

function persistSnapshotAtomic(snapshotPath, snapshot, logger) {
  if (!snapshotPath) return false;
  try {
    const dir = path.dirname(snapshotPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(snapshot), 'utf8');
    fs.renameSync(tmpPath, snapshotPath);
    return true;
  } catch (err) {
    logger?.warn?.(`r8 snapshot persist failed (${err?.name || 'Error'})`);
    return false;
  }
}

function getOutboundSegmentText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  if (seg.type !== 'text') return '';
  return typeof seg.data?.text === 'string' ? seg.data.text : '';
}

function hasContentNonTextSegment(segments) {
  return Array.isArray(segments) && segments.some((seg) => seg && !['text', 'reply'].includes(seg.type));
}

export function createBridgeR8({
  cfg = {},
  env = process.env,
  logger = null,
  now = () => Date.now(),
  budgetContract = null,
  context = null,
} = {}) {
  const r8Cfg = normalizeR8Config(cfg, env);
  let enabled = r8Cfg.enabled;
  let eventSeq = 0;

  const initialSnapshot = loadSnapshotSafe(r8Cfg.snapshotPath, logger);
  const ledger = createReviewedLedger(initialSnapshot ? { snapshot: initialSnapshot } : undefined);
  let latestInterests = [];
  if (initialSnapshot) {
    try {
      const syncTs = Math.max(1, Number(now()) || Date.now());
      latestInterests = ledger.ingest([], syncTs).interests || [];
    } catch {
      latestInterests = [];
    }
  }

  const defaultDom = toAbstractDomain('private:default', 'default');
  const lifeAdapter = createLifeAdapter({
    enabled: enabled && r8Cfg.life,
    requireFreshInterests: r8Cfg.requireFreshInterests,
    reconcilePending: true,
    timezoneOffsetMinutes: 480,
    dnd: cfg?.r8?.dnd ?? { enabled: false, startHour: 23, endHour: 7 },
    context: context ?? {
      domain: defaultDom.domain,
      scopeId: defaultDom.scopeId,
      subjectId: defaultDom.subjectId,
      allowStudy: true,
      allowPrivateShare: false,
      trustedSubject: false,
      studyCostMicroCny: 0,
    },
    budgetContract: budgetContract ?? DEFAULT_LIFE_BUDGET_CONTRACT,
  });

  const counters = {
    outboundChecked: 0,
    outboundRedacted: 0,
    outboundDropped: 0,
    introspectIngested: 0,
    introspectSkipped: 0,
    introspectBlocked: 0,
    retractions: 0,
  };

  function guardOutboundMessage(message, { chatType = 'group' } = {}) {
    if (!enabled || !r8Cfg.filterOutbound) {
      return { message, changed: false, drop: false, reason: '', decision: 'bypass' };
    }
    counters.outboundChecked += 1;

    if (typeof message === 'string') {
      if (message.length === 0) {
        return { message, changed: false, drop: false, reason: '', decision: 'pass' };
      }
      const res = guardOutbound({ parts: [message] });
      if (res.decision === 'block') {
        counters.outboundDropped += 1;
        return {
          message: '',
          changed: true,
          drop: true,
          reason: 'r8_outbound_block',
          decision: res.decision,
        };
      }
      const nextText = typeof res.text === 'string' ? res.text : '';
      const changed = nextText !== message;
      if (changed) counters.outboundRedacted += 1;
      if (!nextText.trim() && message.trim()) {
        counters.outboundDropped += 1;
        return {
          message: nextText,
          changed: true,
          drop: true,
          reason: 'r8_outbound_empty_after_redact',
          decision: res.decision,
        };
      }
      return { message: nextText, changed, drop: false, reason: '', decision: res.decision };
    }

    if (!Array.isArray(message)) {
      return { message, changed: false, drop: false, reason: '', decision: 'pass' };
    }

    const textIndices = [];
    const parts = [];
    for (let i = 0; i < message.length; i += 1) {
      const seg = message[i];
      if (seg && seg.type === 'text') {
        textIndices.push(i);
        parts.push(getOutboundSegmentText(seg));
      }
    }
    if (parts.length === 0) {
      return { message, changed: false, drop: false, reason: '', decision: 'pass' };
    }

    const res = guardOutbound({ parts });
    if (res.decision === 'block') {
      counters.outboundDropped += 1;
      return {
        message: [],
        changed: true,
        drop: true,
        reason: 'r8_outbound_block',
        decision: res.decision,
      };
    }

    const origJoined = parts.join('');
    const nextParts = Array.isArray(res.parts) ? res.parts : [];
    const nextText = typeof res.text === 'string' ? res.text : '';
    const changed = nextText !== origJoined || (res.decision !== 'pass' && nextParts.join('') !== origJoined);

    let nextMessage = message;
    if (changed) {
      counters.outboundRedacted += 1;
      if (nextParts.length === textIndices.length) {
        nextMessage = message.map((seg) => (seg && typeof seg === 'object' ? { ...seg, data: seg.data ? { ...seg.data } : seg.data } : seg));
        for (let k = 0; k < textIndices.length; k += 1) {
          const idx = textIndices[k];
          nextMessage[idx] = {
            ...nextMessage[idx],
            data: { ...(nextMessage[idx].data || {}), text: String(nextParts[k] ?? '') },
          };
        }
      } else {
        let placed = false;
        nextMessage = [];
        for (let i = 0; i < message.length; i += 1) {
          const seg = message[i];
          if (seg && seg.type === 'text') {
            if (!placed && nextText.length > 0) {
              nextMessage.push({
                ...seg,
                data: { ...(seg.data || {}), text: nextText },
              });
              placed = true;
            }
          } else {
            nextMessage.push(seg);
          }
        }
      }
    }

    const hasNonText = hasContentNonTextSegment(nextMessage);
    if (!hasNonText && !nextText.trim() && origJoined.trim()) {
      counters.outboundDropped += 1;
      return {
        message: nextMessage,
        changed: true,
        drop: true,
        reason: 'r8_outbound_empty_after_redact',
        decision: res.decision,
      };
    }

    return { message: nextMessage, changed, drop: false, reason: '', decision: res.decision, chatType };
  }

  function recordIntrospectMemory({ ts, chatId, sessionId = '', text = '', eventId = '' } = {}) {
    if (!enabled || !r8Cfg.introspectToLongTermMemory) {
      counters.introspectSkipped += 1;
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    const cleanText = String(text ?? '').trim();
    const cleanChatId = String(chatId ?? '').trim();
    if (!cleanChatId || !cleanText) {
      counters.introspectSkipped += 1;
      return { ok: false, skipped: true, reason: 'empty' };
    }

    const eventTs = Number.isInteger(ts) && ts > 0 ? ts : Math.max(1, Number(now()) || Date.now());
    const { domain, scopeId, subjectId } = toAbstractDomain(cleanChatId, sessionId);
    eventSeq += 1;
    const cleanEventId = eventId
      ? String(eventId).trim()
      : `intro_${eventTs}_${eventSeq}`;

    const reviewed = reviewEvent(
      {
        version: 1,
        eventId: cleanEventId,
        timestamp: eventTs,
        domain,
        scopeId,
        subjectId,
        topicKey: 'introspect:mood',
        value: cleanText,
      },
      domain,
      { ttlClass: 'long_term' },
    );

    if (reviewed.decision !== 'pass' || !reviewed.event) {
      counters.introspectBlocked += 1;
      return {
        ok: false,
        skipped: false,
        decision: reviewed.decision,
        eventId: cleanEventId,
        interestsCount: latestInterests.length,
      };
    }

    const ingestRes = ledger.ingest([reviewed], eventTs);
    latestInterests = Array.isArray(ingestRes?.interests) ? ingestRes.interests : [];
    counters.introspectIngested += 1;
    if (r8Cfg.snapshotPath) {
      persistSnapshotAtomic(r8Cfg.snapshotPath, ledger.snapshot(), logger);
    }

    return {
      ok: true,
      decision: reviewed.decision,
      ttlClass: reviewed.event.ttlClass || 'long_term',
      eventId: cleanEventId,
      interestsCount: latestInterests.length,
    };
  }

  function retractMemoryEvent({ chatId, sessionId = '', eventId, ts } = {}) {
    const cleanChatId = String(chatId ?? '').trim();
    const cleanEventId = String(eventId ?? '').trim();
    const retractTs = Number.isInteger(ts) && ts > 0 ? ts : Math.max(1, Number(now()) || Date.now());
    if (!cleanChatId || !cleanEventId) {
      return { ok: false, skipped: true, retractedCount: 0, reservedMicroCny: lifeAdapter.getReservedMicroCny() };
    }
    const { domain, scopeId, subjectId } = toAbstractDomain(cleanChatId, sessionId);
    const res = ledger.retract(
      [{ domain, scopeId, subjectId, retractsEventId: cleanEventId, timestamp: retractTs }],
      retractTs,
    );
    latestInterests = Array.isArray(res?.interests) ? res.interests : [];
    counters.retractions += Number(res?.diagnostics?.retractedCount || 0);
    if (r8Cfg.snapshotPath) {
      persistSnapshotAtomic(r8Cfg.snapshotPath, ledger.snapshot(), logger);
    }
    // Sync life adapter immediately so stale pending proposals cancel and release reserved budget
    lifeAdapter.evaluate({ now: retractTs, interests: latestInterests });

    return {
      ok: true,
      retractedCount: Number(res?.diagnostics?.retractedCount || 0),
      interestsCount: latestInterests.length,
      reservedMicroCny: lifeAdapter.getReservedMicroCny(),
    };
  }

  function evaluateLife({ now: evalNow, activeChannels, budgetContract: nextBudget, context: nextContext, interests } = {}) {
    const ts = Number.isInteger(evalNow) && evalNow > 0 ? evalNow : Math.max(1, Number(now()) || Date.now());
    if (nextBudget) lifeAdapter.setBudgetContract(nextBudget);
    if (nextContext) lifeAdapter.setContext(nextContext);
    const activeInts = interests !== undefined ? interests : latestInterests;
    return lifeAdapter.evaluate({ now: ts, interests: activeInts, activeChannels });
  }

  function selectSuggestions({ chatId, sessionId = '', candidates = [], query = {}, byteBudget = 0, asOf } = {}) {
    const ts = Number.isInteger(asOf) && asOf > 0 ? asOf : Math.max(1, Number(now()) || Date.now());
    const { domain, scopeId, subjectId } = toAbstractDomain(chatId, sessionId);
    return selectMemorySuggestions({
      asOf: ts,
      trustedScope: toTrustedScope({ domain, scopeId, subjectId }),
      query,
      byteBudget,
      candidates,
    });
  }

  function setEnabled(flag) {
    enabled = Boolean(flag);
    lifeAdapter.setEnabled(enabled && r8Cfg.life);
    if (!enabled) {
      const ts = Math.max(1, Number(now()) || Date.now());
      lifeAdapter.setManualPaused(true, { now: ts });
      lifeAdapter.setManualPaused(false, { now: ts });
    }
    return enabled;
  }

  function getStatus() {
    return {
      enabled,
      filterOutbound: enabled && r8Cfg.filterOutbound,
      introspectToLongTermMemory: enabled && r8Cfg.introspectToLongTermMemory,
      life: enabled && r8Cfg.life,
      requireFreshInterests: r8Cfg.requireFreshInterests,
      hasSnapshotPath: Boolean(r8Cfg.snapshotPath),
      interestsCount: latestInterests.length,
      reservedMicroCny: lifeAdapter.getReservedMicroCny(),
      counters: { ...counters },
    };
  }

  return {
    config: r8Cfg,
    ledger,
    lifeAdapter,
    guardOutboundMessage,
    recordIntrospectMemory,
    retractMemoryEvent,
    evaluateLife,
    selectSuggestions,
    getInterests: () => latestInterests.map((item) => ({ ...item, domain: { ...item.domain }, eventIds: [...item.eventIds] })),
    setEnabled,
    getStatus,
  };
}
