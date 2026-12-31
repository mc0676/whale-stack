import { check } from '../../platform-core/protocol.mjs';
import {
  DM_CODES,
  DM_TOOL_NAMES,
  codedError,
  sanitizeLabel,
  sanitizeTokenSegment,
} from './constants.mjs';

export { DM_CODES, DM_TOOL_NAMES } from './constants.mjs';
export { createMemoryDmStore, createSqliteDmStore } from './store.mjs';
export { createMockDmService, createDisabledDmService } from './service.mjs';
export {
  parseDmText,
  extractEmbeddedResources,
  normalizeInboundItem,
  normalizeInbound,
  buildDmEvent,
  DmInboundCoalescer,
} from './inbound.mjs';
export { sanitizeDmSegments, createTurnOutputCollector } from './outbound.mjs';
export { createBiliDmEngine, createReplyRouter } from './engine.mjs';

function assertActiveSignal(signal) {
  check(!signal?.aborted, 'closed');
}

function assertDmContext(ctx) {
  check(ctx?.source?.platform === 'bili' && ctx?.scene === 'dm', 'wrong_platform_or_scene');
}

function safeRemember(remember, seenIds, res) {
  if (!res || typeof res !== 'object' || !res.id) return null;
  const safeId = sanitizeTokenSegment(res.id, 96);
  if (seenIds.has(safeId)) return seenIds.get(safeId);
  const rawKind = String(res.kind || 'item').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const safeKind = /^[a-z]/.test(rawKind) ? rawKind.slice(0, 32) : 'item';
  const remembered = remember({
    version: 1,
    platform: 'bili',
    kind: safeKind,
    id: safeId,
    label: sanitizeLabel(res.label || '', 96),
  });
  seenIds.set(remembered.id, remembered);
  return remembered;
}

function formatMessageItems(rows, remember, limit) {
  const seenIds = new Map();
  const list = Array.isArray(rows)
    ? rows
    : Array.isArray(rows?.items)
      ? rows.items
      : Array.isArray(rows?.messages)
        ? rows.messages
        : [];
  return list.slice(0, limit).map((row) => {
    const refIds = [];
    for (const r of Array.isArray(row?.resources) ? row.resources : []) {
      if (r?.platform && r.platform !== 'bili') continue;
      const remembered = safeRemember(remember, seenIds, r);
      if (remembered) refIds.push(remembered.id);
    }
    return {
      seq: Number.isSafeInteger(row?.seq) ? row.seq : 0,
      messageId: sanitizeLabel(row?.messageId || row?.id || '', 96),
      direction: row?.direction === 'out' ? 'out' : 'in',
      senderLabel: sanitizeLabel(row?.senderLabel || row?.sender || '', 96),
      text: String(row?.text ?? row?.content ?? '').slice(0, 2000),
      at: Number.isSafeInteger(row?.at) ? row.at : 0,
      resourceIds: refIds,
    };
  });
}

/**
 * Plugin installer for `modules/bili-adapter/index.mjs`.
 *
 * Registers ONLY read-only (`effect: 'read'`), DM-scoped (`scenes: ['dm']`) tools under
 * the `bili.dm_` prefix with zero routing arguments. Replying to a Bilibili DM is never
 * a manual tool call — normal visible model text is automatically attributed, deduplicated,
 * sanitized, sent, and receipt-tracked by the DM engine, matching QQ behavior.
 */
export function install({ register, service } = {}) {
  check(typeof register === 'function', 'invalid_register');

  register(
    {
      name: DM_TOOL_NAMES.RECENT,
      description: 'Read recent messages in the current Bilibili DM conversation',
      scenes: ['dm'],
      effect: 'read',
      params: {},
    },
    async (ctx) => {
      assertActiveSignal(ctx.signal);
      assertDmContext(ctx);
      if (typeof service?.recent !== 'function') {
        throw codedError(DM_CODES.SERVICE_UNAVAILABLE);
      }

      const raw = await service.recent({
        conversationId: ctx.source.conversation.id,
        senderId: ctx.source.sender.id,
        turnId: ctx.turnId,
        scene: ctx.scene,
        signal: ctx.signal,
      });
      assertActiveSignal(ctx.signal);

      const items = formatMessageItems(raw, ctx.remember, 20);
      return {
        conversationId: ctx.source.conversation.id,
        count: items.length,
        items,
      };
    },
  );

  register(
    {
      name: DM_TOOL_NAMES.HISTORY,
      description: 'Read paginated message history in the current Bilibili DM conversation',
      scenes: ['dm'],
      effect: 'read',
      params: {
        limit: 'int',
        beforeSeq: 'int',
      },
    },
    async (ctx) => {
      assertActiveSignal(ctx.signal);
      assertDmContext(ctx);
      if (typeof service?.fetchHistory !== 'function') {
        throw codedError(DM_CODES.SERVICE_UNAVAILABLE);
      }

      const rawLimit = ctx.request.args.limit;
      const limit = rawLimit === 0 ? 20 : Math.max(1, Math.min(50, rawLimit));
      const beforeSeq = ctx.request.args.beforeSeq;

      const rows = await service.fetchHistory({
        conversationId: ctx.source.conversation.id,
        senderId: ctx.source.sender.id,
        turnId: ctx.turnId,
        limit,
        beforeSeq,
        signal: ctx.signal,
      });
      assertActiveSignal(ctx.signal);

      const items = formatMessageItems(rows, ctx.remember, limit);
      return {
        conversationId: ctx.source.conversation.id,
        count: items.length,
        items,
      };
    },
  );

  register(
    {
      name: DM_TOOL_NAMES.STATUS,
      description: 'Read delivery mode and recent receipt summaries for the current DM',
      scenes: ['dm'],
      effect: 'read',
      params: {},
    },
    async (ctx) => {
      assertActiveSignal(ctx.signal);
      assertDmContext(ctx);
      if (typeof service?.getConversationStatus !== 'function') {
        throw codedError(DM_CODES.SERVICE_UNAVAILABLE);
      }

      const st = await service.getConversationStatus({
        conversationId: ctx.source.conversation.id,
        senderId: ctx.source.sender.id,
        turnId: ctx.turnId,
        signal: ctx.signal,
      });
      assertActiveSignal(ctx.signal);
      if (!st) {
        return {
          conversationId: ctx.source.conversation.id,
          mode: 'stopped',
          autoSendEnabled: false,
          counts: { confirmed: 0, unknown: 0, failed: 0, sending: 0 },
          recentReceipts: [],
        };
      }

      const seenIds = new Map();
      const recentReceipts = (Array.isArray(st.recentReceipts) ? st.recentReceipts : []).slice(0, 10).map((r) => {
        const remembered = safeRemember(ctx.remember, seenIds, {
          kind: 'receipt',
          id: r.receiptId,
          label: r.label || `${r.status || 'unknown'} ${r.receiptId || ''}`,
        });
        return {
          receiptRef: remembered ? remembered.id : '',
          status: String(r.status || 'unknown'),
          errorCode: String(r.errorCode || ''),
          attempts: Number(r.attempts || 0),
          updatedAt: Number(r.updatedAt || 0),
        };
      });

      return {
        conversationId: ctx.source.conversation.id,
        mode: st.mode === 'auto' ? 'auto' : 'stopped',
        autoSendEnabled: Boolean(st.autoSendEnabled),
        counts: {
          confirmed: Number(st.counts?.confirmed || 0),
          unknown: Number(st.counts?.unknown || 0),
          failed: Number(st.counts?.failed || 0),
          sending: Number(st.counts?.sending || 0),
        },
        recentReceipts,
      };
    },
  );

  register(
    {
      name: DM_TOOL_NAMES.RECEIPT,
      description: 'Inspect a receipt reference from the current Bilibili DM conversation',
      scenes: ['dm'],
      effect: 'read',
      params: {
        receipt: 'ref',
      },
    },
    async (ctx) => {
      assertActiveSignal(ctx.signal);
      assertDmContext(ctx);
      if (typeof service?.getReceipt !== 'function') {
        throw codedError(DM_CODES.SERVICE_UNAVAILABLE);
      }

      const ref = ctx.refs.receipt;
      check(ref?.platform === 'bili' && ref?.kind === 'receipt', 'wrong_resource_kind');

      const detail = await service.getReceipt({
        conversationId: ctx.source.conversation.id,
        senderId: ctx.source.sender.id,
        turnId: ctx.turnId,
        receiptId: ref.id,
        signal: ctx.signal,
      });
      assertActiveSignal(ctx.signal);
      if (!detail) {
        return { found: false, receiptRef: ref.id };
      }

      return {
        found: true,
        receiptRef: ref.id,
        status: String(detail.status || 'unknown'),
        messageId: String(detail.messageId || ''),
        msgKey: String(detail.msgKey || ''),
        errorCode: String(detail.errorCode || ''),
        transportKind: String(detail.transportKind || ''),
        attempts: Number(detail.attempts || 0),
        confirmedAt: Number(detail.confirmedAt || 0),
      };
    },
  );
}
