import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import { auditToolSnapshot } from '../../modules/tool-trace/audit.mjs';
import { classifyOutboundRisk, LEAK_CATEGORIES } from './delivery-audit-classifier.mjs';

export { classifyOutboundRisk, LEAK_CATEGORIES, SAFE_FIXED_NOTICES } from './delivery-audit-classifier.mjs';

const VALID_CHANNELS = new Set(['group', 'private', 'bili', 'other']);
const SILENT_DROP_REASONS = new Set(['silent_introspect', 'empty_message', 'tool_placeholder', 'drop_prefix']);
const NON_SILENT_DROP_REASONS = new Set([
  'empty_after_boundary_strip',
  'empty_after_think_strip',
  'monologue_leak',
]);

// 完整消息出口盘点（只读契约，对应当前仓库真实文件与行号）
export const OUTBOUND_PATHS = Object.freeze([
  Object.freeze({
    id: 'qq_normal_outbound',
    label: 'QQ 普通出站（WS 动作拦截）',
    channel: 'qq',
    ref: 'bridge/src/bridge.mjs:1593-1765,2509-2532',
    usesUnifiedSanitizer: true,
    recordsToMessages: true,
    attributesToTurn: true,
    usesSkipRecord: false,
    receiptModel: 'ws_echo_tracked_outbound',
    gaps: Object.freeze([
      'missing_echo_skips_control_result',
      'tracked_outbound_fifo_cap_300',
      'offline_upstream_drop_no_failed_result',
      'silent_introspect_drop_skips_control_setIntrospect',
      'sanitizer_missing_stack_and_tech_log_screen',
    ]),
  }),
  Object.freeze({
    id: 'system_direct_notice_turn',
    label: '系统回合等待/结束提示',
    channel: 'private',
    ref: 'bridge/src/control.mjs:266-288 -> sendDirectReply(skipRecord=true)',
    usesUnifiedSanitizer: false,
    recordsToMessages: false,
    attributesToTurn: false,
    usesSkipRecord: true,
    receiptModel: 'upstream_await_no_message_record',
    gaps: Object.freeze([
      'not_recorded_in_messages_only_noticeWait_noticeEnd_flags',
      'not_audited_by_unified_sanitizer_relies_on_fixed_constants',
    ]),
  }),
  Object.freeze({
    id: 'system_direct_command',
    label: '系统命令与权限/相机回执',
    channel: 'qq',
    ref: 'bridge/src/bridge.mjs:2626,2920,2932 -> sendDirectReply(skipRecord=true)',
    usesUnifiedSanitizer: false,
    recordsToMessages: false,
    attributesToTurn: false,
    usesSkipRecord: true,
    receiptModel: 'upstream_await_no_message_record',
    gaps: Object.freeze([
      'not_recorded_in_messages',
      'no_turn_attribution',
      'bypasses_unified_sanitizer',
    ]),
  }),
  Object.freeze({
    id: 'system_direct_recorded',
    label: 'RepeatEcho / ProbeBait 固定直发',
    channel: 'group',
    ref: 'bridge/src/bridge.mjs:2687,2785 -> sendDirectReply(skipRecord=false)',
    usesUnifiedSanitizer: false,
    recordsToMessages: true,
    attributesToTurn: false,
    usesSkipRecord: false,
    receiptModel: 'upstream_await_recorded_without_turn',
    gaps: Object.freeze([
      'bypasses_unified_sanitizer',
      'creates_is_bot_row_without_turn_attribution',
      'upstream_missing_message_id_still_recorded_confirmed',
    ]),
  }),
  Object.freeze({
    id: 'bili_channel_outbound',
    label: 'B 站 /channel/outbound 回执上报',
    channel: 'bili',
    ref: 'bridge/src/bridge.mjs:1021-1145; tools/bili/lib/bridge-outbound.mjs',
    usesUnifiedSanitizer: false,
    recordsToMessages: true,
    attributesToTurn: 'conditional',
    usesSkipRecord: false,
    receiptModel: 'http_report_with_confirmed_and_status',
    gaps: Object.freeze([
      'raw_text_stored_without_boundary_introspect_think_sanitizer',
      'rejected_attribution_still_writes_unattributed_bot_row',
      'failed_and_unconfirmed_audit_rows_mixed_into_messages_table',
      'model_text_without_tool_or_outbound_untracked_by_bridge',
      'native_bili_sender_owned_by_stream_a',
    ]),
  }),
  Object.freeze({
    id: 'tool_owner_dm',
    label: 'whale_owner_dm 主人私信通知',
    channel: 'private',
    ref: 'bridge/src/bridge.mjs:3230-3295',
    usesUnifiedSanitizer: false,
    recordsToMessages: false,
    attributesToTurn: false,
    usesSkipRecord: true,
    receiptModel: 'direct_callUpstream_or_external_bin',
    gaps: Object.freeze([
      'note_field_not_passed_through_unified_sanitizer',
      'not_recorded_in_messages_or_attributed_to_turn',
      'gui_and_handoff_delegate_to_external_binaries',
    ]),
  }),
  Object.freeze({
    id: 'tool_share_video',
    label: 'whale_share_video 卡片发送',
    channel: 'qq',
    ref: 'bridge/src/qq-actions.mjs:7-36',
    usesUnifiedSanitizer: false,
    recordsToMessages: false,
    attributesToTurn: false,
    usesSkipRecord: true,
    receiptModel: 'direct_callUpstream_returns_message_id_check',
    gaps: Object.freeze([
      'not_recorded_in_messages',
      'no_control_result_attribution_may_leave_turn_unlinked',
      'bypasses_unified_sanitizer',
    ]),
  }),
  Object.freeze({
    id: 'tool_draw_subprocess',
    label: 'whale_draw 独立生图投递',
    channel: 'qq',
    ref: 'bridge/src/qq-actions.mjs:142 -> tools/vision/gen-image.mjs:128',
    usesUnifiedSanitizer: false,
    recordsToMessages: false,
    attributesToTurn: false,
    usesSkipRecord: true,
    receiptModel: 'subprocess_direct_onebot_http_3000',
    gaps: Object.freeze([
      'bypasses_gateway_ws_and_logger',
      'no_message_record_or_turn_attribution',
      'no_unified_receipt_tracking',
    ]),
  }),
  Object.freeze({
    id: 'media_camera_voice',
    label: '相机/语音问答回传 QQ 私聊',
    channel: 'private',
    ref: 'bridge/src/whale-media.mjs:100-206',
    usesUnifiedSanitizer: false,
    recordsToMessages: false,
    attributesToTurn: false,
    usesSkipRecord: true,
    receiptModel: 'direct_callUpstream_no_record',
    gaps: Object.freeze([
      'llm_answer_sent_raw_without_unified_sanitizer',
      'not_recorded_in_messages_or_attributed_to_turn',
    ]),
  }),
  Object.freeze({
    id: 'external_plugin_forward_file',
    label: '外部插件合并转发/文件上传直通',
    channel: 'qq',
    ref: 'bridge/src/bridge.mjs:1593 (passthrough for non-send_*_msg)',
    usesUnifiedSanitizer: false,
    recordsToMessages: false,
    attributesToTurn: false,
    usesSkipRecord: true,
    receiptModel: 'ws_passthrough_untracked',
    gaps: Object.freeze([
      'send_forward_msg_and_upload_file_not_intercepted',
      'no_sanitizer_no_record_no_attribution',
    ]),
  }),
  Object.freeze({
    id: 'ops_inventory_direct',
    label: '运维脚本直连 OneBot HTTP',
    channel: 'private',
    ref: 'tools/ops/inventory/inventory.mjs:579',
    usesUnifiedSanitizer: false,
    recordsToMessages: false,
    attributesToTurn: false,
    usesSkipRecord: true,
    receiptModel: 'direct_onebot_http_3000',
    gaps: Object.freeze([
      'bypasses_gateway_completely',
      'no_sanitizer_no_record_no_attribution',
    ]),
  }),
]);

function normalizeChannel(raw) {
  if (typeof raw !== 'string') return 'other';
  const head = raw.split(':')[0].trim().toLowerCase();
  return VALID_CHANNELS.has(head) ? head : 'other';
}

function emptyChannelMap() {
  return { group: 0, private: 0, bili: 0, other: 0 };
}

function summarizePathGaps() {
  let withUnifiedSanitizer = 0;
  let withoutUnifiedSanitizer = 0;
  let withoutMessageRecord = 0;
  let withoutTurnAttribution = 0;
  for (const p of OUTBOUND_PATHS) {
    if (p.usesUnifiedSanitizer) withUnifiedSanitizer += 1;
    else withoutUnifiedSanitizer += 1;
    if (!p.recordsToMessages) withoutMessageRecord += 1;
    if (p.attributesToTurn !== true) withoutTurnAttribution += 1;
  }
  return {
    totalPaths: OUTBOUND_PATHS.length,
    withUnifiedSanitizer,
    withoutUnifiedSanitizer,
    withoutMessageRecord,
    withoutTurnAttribution,
    paths: OUTBOUND_PATHS.map((p) => ({
      id: p.id,
      label: p.label,
      channel: p.channel,
      usesUnifiedSanitizer: p.usesUnifiedSanitizer,
      recordsToMessages: p.recordsToMessages,
      attributesToTurn: p.attributesToTurn,
      usesSkipRecord: p.usesSkipRecord,
      gapCount: p.gaps.length,
      gaps: p.gaps,
    })),
  };
}

function parseAuditMidState(rawMid) {
  if (typeof rawMid !== 'string' || !rawMid) return { kind: 'normal', baseKey: null };
  const idx = rawMid.indexOf('#');
  if (idx > 0) {
    const suffix = rawMid.slice(idx + 1);
    if (suffix.startsWith('failed-')) return { kind: 'failed', baseKey: rawMid.slice(0, idx) };
    if (suffix.startsWith('unconfirmed-')) return { kind: 'unconfirmed', baseKey: rawMid.slice(0, idx) };
  }
  return { kind: 'normal', baseKey: rawMid };
}

/**
 * Pure read-only in-memory reconciler over turns, bot messages, active turns,
 * audit logs, and optional health snapshot.
 *
 * Strictly emits counts, enums, channel buckets, and opaque per-run aliases only.
 * Raw text, snippets, IDs, args, results, and body hashes are NEVER stored or returned.
 */
export function auditDeliveryRecords({
  turns = [],
  messages = [],
  activeTurns = [],
  auditLogs = [],
  healthSnapshot = null,
  slowMs = 5000,
  now = Date.now(),
} = {}) {
  const toolAudit = healthSnapshot ? auditToolSnapshot(healthSnapshot, { slowMs }) : null;

  const operatorMatrix = {
    toolConfirmedNone: toolAudit ? toolAudit.turns.checkedZeroTools : 0,
    toolRecordingGap: toolAudit
      ? (toolAudit.completeness.missedTotal + toolAudit.completeness.noResult + toolAudit.completeness.resultOnly)
      : 0,
    generatedNotDelivered: 0,
    channelConfirmed: 0,
    systemDirectNotice: 0,
    intentionalSilence: 0,
    cancelledOrSuperseded: 0,
    timeoutOrFailed: 0,
    inProgress: 0,
    uncheckedToolTurns: toolAudit ? toolAudit.turns.unchecked : 0,
  };

  const deliveryAnomalies = {
    generatedNotDelivered: 0,
    biliZeroToolZeroOutbound: 0,
    sentUnattributed: 0,
    unknownReceipts: 0,
    failedDeliveries: 0,
    duplicateConfirmations: 0,
    attributionRejected: 0,
    staleActiveTurns: 0,
    byChannel: emptyChannelMap(),
  };

  const leakCategories = {
    [LEAK_CATEGORIES.INTROSPECT_LEAK]: 0,
    [LEAK_CATEGORIES.THINK_TAG_LEAK]: 0,
    [LEAK_CATEGORIES.BOUNDARY_META_LEAK]: 0,
    [LEAK_CATEGORIES.MONOLOGUE_TOOL_LEAK]: 0,
    [LEAK_CATEGORIES.STACK_TRACE_LEAK]: 0,
    [LEAK_CATEGORIES.TECH_LOG_LEAK]: 0,
  };
  const leakScreening = {
    totalScreened: 0,
    totalFlagged: 0,
    safeFixedNotices: 0,
    techDiscussionExempt: 0,
    byCategory: leakCategories,
    byChannel: emptyChannelMap(),
    outboundDropsByReason: {},
  };

  // 临时内存索引：仅存活于本次调用内，用于归属与重复确认计数，绝不输出原始键
  const confirmedReplyKeys = new Set();
  const replyKey = (channel, row, mid) => JSON.stringify([channel, row.chat ?? row.chatId ?? row.chat_id ?? '', mid]);
  const knownTraceKeys = new Set();
  const biliTurnHasReply = new Set();
  const seenReplyBase = new Map();
  let noticeFlagsCount = 0;

  for (const t of Array.isArray(turns) ? turns : []) {
    if (!t || typeof t !== 'object') continue;
    const channel = normalizeChannel(t.channel);
    const traceKey = typeof t.traceKey === 'string' && t.traceKey ? t.traceKey : null;
    if (traceKey) knownTraceKeys.add(traceKey);

    const status = typeof t.status === 'string' ? t.status : '待核';
    const replyCount = Number.isSafeInteger(t.replyCount) && t.replyCount >= 0 ? t.replyCount : 0;
    const confirmed = Boolean(t.confirmed || replyCount > 0 || status === '已回复');
    const toolCount = Number.isSafeInteger(t.toolCount) && t.toolCount >= 0 ? t.toolCount : null;

    if (t.noticeWait) noticeFlagsCount += 1;
    if (t.noticeEnd) noticeFlagsCount += 1;

    if (Array.isArray(t.replyKeys)) {
      for (const rk of t.replyKeys) {
        if (typeof rk === 'string' && rk) {
          confirmedReplyKeys.add(replyKey(channel,t,rk));
          if (channel === 'bili' && traceKey) biliTurnHasReply.add(traceKey);
        }
      }
    }

    if (confirmed) {
      operatorMatrix.channelConfirmed += 1;
      if (channel === 'bili' && traceKey) biliTurnHasReply.add(traceKey);
    } else if (status === '主动沉默') {
      operatorMatrix.intentionalSilence += 1;
    } else if (status === '结束 · 未关联出站') {
      operatorMatrix.generatedNotDelivered += 1;
      deliveryAnomalies.generatedNotDelivered += 1;
      deliveryAnomalies.byChannel[channel] += 1;
      if (channel === 'bili' && (toolCount === 0 || toolCount === null)) {
        deliveryAnomalies.biliZeroToolZeroOutbound += 1;
      }
    } else if (status === '发送失败') {
      operatorMatrix.generatedNotDelivered += 1;
      deliveryAnomalies.generatedNotDelivered += 1;
      deliveryAnomalies.failedDeliveries += 1;
      deliveryAnomalies.byChannel[channel] += 1;
    } else if (status === '已取消' || status === '已被后续消息接替') {
      operatorMatrix.cancelledOrSuperseded += 1;
    } else if (status === '等待超时' || status === '请求失败' || status === '请求异常' || status === '已拦截') {
      operatorMatrix.timeoutOrFailed += 1;
    } else if (status === '已准备' || status === '已采用') {
      operatorMatrix.inProgress += 1;
    }
  }

  for (const act of Array.isArray(activeTurns) ? activeTurns : []) {
    if (!act || typeof act !== 'object') continue;
    const endedAt = Number(act.endedAt) || 0;
    const startedAt = Number(act.startedAt) || 0;
    if (endedAt === 0 && startedAt > 0 && now - startedAt > 600_000) {
      deliveryAnomalies.staleActiveTurns += 1;
      const ch = normalizeChannel(act.channel);
      deliveryAnomalies.byChannel[ch] += 1;
    }
  }

  let directMessagesObserved = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    const channel = normalizeChannel(m.channel);
    const { kind, baseKey } = parseAuditMidState(m.midKey);

    if (kind === 'failed') {
      deliveryAnomalies.failedDeliveries += 1;
      deliveryAnomalies.byChannel[channel] += 1;
    } else if (kind === 'unconfirmed') {
      deliveryAnomalies.unknownReceipts += 1;
      deliveryAnomalies.byChannel[channel] += 1;
    } else if (baseKey) {
      const dedupKey = replyKey(channel,m,baseKey);
      const count = (seenReplyBase.get(dedupKey) ?? 0) + 1;
      seenReplyBase.set(dedupKey, count);
      if (count > 1) {
        deliveryAnomalies.duplicateConfirmations += 1;
        deliveryAnomalies.byChannel[channel] += 1;
      }
      if (turns.length > 0 && !confirmedReplyKeys.has(dedupKey) && !m.isSystemNotice) {
        deliveryAnomalies.sentUnattributed += 1;
        deliveryAnomalies.byChannel[channel] += 1;
      }
    } else if (turns.length > 0 && !m.isSystemNotice) {
      deliveryAnomalies.sentUnattributed += 1;
      deliveryAnomalies.byChannel[channel] += 1;
    }

    // 仅在内存中临时分类文本风险，绝不保存原文、片段、参数、结果或哈希
    if (typeof m.text === 'string' && m.text.length > 0) {
      const res = classifyOutboundRisk(m.text, { chatType: channel });
      leakScreening.totalScreened += 1;
      if (res.safeNotice) {
        leakScreening.safeFixedNotices += 1;
        directMessagesObserved += 1;
      } else if (m.isSystemNotice) {
        directMessagesObserved += 1;
      }
      if (res.techDiscussionExempt) leakScreening.techDiscussionExempt += 1;
      if (res.categories.length > 0) {
        leakScreening.totalFlagged += 1;
        leakScreening.byChannel[channel] += 1;
        for (const cat of res.categories) {
          leakCategories[cat] = (leakCategories[cat] ?? 0) + 1;
        }
      }
    } else if (m.isSystemNotice) {
      directMessagesObserved += 1;
    }
  }

  let auditNoticeActions = 0;
  for (const row of Array.isArray(auditLogs) ? auditLogs : []) {
    if (!row || typeof row !== 'object') continue;
    const action = typeof row.action === 'string' ? row.action : '';
    const ch = normalizeChannel(row.channel);
    if (action === 'outbound_drop') {
      const reason = typeof row.dropReason === 'string' && row.dropReason ? row.dropReason : 'unknown';
      leakScreening.outboundDropsByReason[reason] = (leakScreening.outboundDropsByReason[reason] ?? 0) + 1;
      if (NON_SILENT_DROP_REASONS.has(reason)) {
        operatorMatrix.generatedNotDelivered += 1;
        deliveryAnomalies.generatedNotDelivered += 1;
        deliveryAnomalies.byChannel[ch] += 1;
      } else if (SILENT_DROP_REASONS.has(reason) && reason === 'silent_introspect') {
        operatorMatrix.intentionalSilence += 1;
      }
    } else if (action === 'repeat_echo' || action === 'probe_bait' || action === 'whale_cmd_denied') {
      auditNoticeActions += 1;
    } else if (action === 'attribution_rejected') {
      deliveryAnomalies.attributionRejected += 1;
      deliveryAnomalies.byChannel[ch] += 1;
    }
  }

  // 合并系统单独通知计数：turnNotice 标志 + 固定提示/命令审计动作 + 显式系统通知消息
  operatorMatrix.systemDirectNotice = noticeFlagsCount + auditNoticeActions + directMessagesObserved;

  // 及时释放临时映射
  confirmedReplyKeys.clear();
  knownTraceKeys.clear();
  biliTurnHasReply.clear();
  seenReplyBase.clear();

  return {
    version: 1,
    privacyMode: 'transient_in_memory_only_no_text_no_hash',
    operatorMatrix,
    deliveryAnomalies,
    leakScreening,
    pathGaps: summarizePathGaps(),
    toolAudit,
  };
}

function tableSet(db) {
  try {
    return new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
    );
  } catch {
    return new Set();
  }
}

function loadHealthSnapshotReadOnly(healthDbPath, sinceMs, untilMs) {
  if (!healthDbPath || !fs.existsSync(healthDbPath)) return null;
  const db = new DatabaseSync(healthDbPath, { readOnly: true });
  try {
    const tables = tableSet(db);
    if (!tables.has('hh_turns')) return null;

    const from = Number.isSafeInteger(sinceMs) ? sinceMs : 0;
    const to = Number.isSafeInteger(untilMs) ? untilMs : Number.MAX_SAFE_INTEGER;

    const turnRows = db.prepare(
      'SELECT id, channel, at, ended_at, status, reply_count FROM hh_turns WHERE at >= ? AND at < ? ORDER BY at DESC, id ASC',
    ).all(from, to);

    const checkMap = new Map();
    if (tables.has('hh_tool_checks') && tables.has('hh_tools')) {
      const rows = db.prepare(`SELECT c.turn_id AS tid,
        sum(c.flags>0) AS expected,
        count(CASE WHEN c.flags>0 AND s.id IS NOT NULL THEN 1 END) AS matched,
        sum(c.flags=1) AS noResult,
        sum(c.flags=2) AS resultOnly,
        sum(c.flags>0 AND c.call_id IS NULL) AS notObserved
        FROM hh_turns t JOIN hh_tool_checks c ON c.turn_id=t.id
        LEFT JOIN hh_tools s ON s.id=c.call_id AND s.turn_id=c.turn_id
        WHERE t.at>=? AND t.at<? GROUP BY c.turn_id`).all(from, to);
      for (const r of rows) {
        checkMap.set(r.tid, {
          expected: Number(r.expected) || 0,
          matched: Number(r.matched) || 0,
          noResult: Number(r.noResult) || 0,
          resultOnly: Number(r.resultOnly) || 0,
          notObserved: Number(r.notObserved) || 0,
        });
      }
    }

    const turns = turnRows.map((r) => ({
      id: r.id,
      channel: r.channel,
      at: r.at,
      endedAt: r.ended_at ?? null,
      status: r.status,
      replyCount: r.reply_count ?? null,
      audit: checkMap.get(r.id) ?? null,
    }));

    let tools = null;
    if (tables.has('hh_tools')) {
      const toolRows = db.prepare(
        'SELECT id, turn_id, name, state, started_at, finished_at, retry_of FROM hh_tools WHERE event_at >= ? AND event_at < ? ORDER BY event_at DESC, id ASC',
      ).all(from, to);
      tools = toolRows.map((r) => ({
        id: r.id,
        turnId: r.turn_id ?? null,
        name: r.name,
        state: r.state,
        startedAt: r.started_at ?? null,
        finishedAt: r.finished_at ?? null,
        retryOf: r.retry_of ?? null,
      }));
    }

    return { version: 1, from, to, turns, tools };
  } finally {
    db.close();
  }
}

function readAuditLogsTransient(auditLogDir, sinceMs, untilMs) {
  const out = [];
  if (!auditLogDir || !fs.existsSync(auditLogDir)) return out;
  const files = fs.readdirSync(auditLogDir)
    .filter((f) => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort();
  for (const file of files) {
    let content = '';
    try { content = fs.readFileSync(path.join(auditLogDir, file), 'utf8'); } catch { continue; }
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const ts = typeof obj.ts === 'string' ? Date.parse(obj.ts) : Number(obj.ts);
      if (Number.isFinite(sinceMs) && Number.isFinite(ts) && ts < sinceMs) continue;
      if (Number.isFinite(untilMs) && Number.isFinite(ts) && ts >= untilMs) continue;
      out.push({
        action: typeof obj.action === 'string' ? obj.action : '',
        dropReason: typeof obj.dropReason === 'string' ? obj.dropReason : '',
        channel: normalizeChannel(obj.chatId),
      });
    }
  }
  return out;
}

/**
 * Strictly read-only SQLite + audit-log runner.
 * Never opens DBs for writing, never modifies WAL, never stores/returns raw text or IDs.
 */
export function auditSqliteReadOnly({
  gatewayDbPath = '',
  healthDbPath = '',
  healthKeyPath = '',
  auditLogDir = '',
  sinceMs = null,
  untilMs = null,
  slowMs = 5000,
  now = Date.now(),
} = {}) {
  const healthSnapshot = loadHealthSnapshotReadOnly(healthDbPath, sinceMs, untilMs);

  let hmacKey = null;
  if (healthKeyPath && fs.existsSync(healthKeyPath)) {
    try {
      const buf = fs.readFileSync(healthKeyPath);
      if (buf.length === 32) hmacKey = buf;
    } catch { hmacKey = null; }
  }
  const mapTurnIdToHealth = (trace) => {
    if (!hmacKey || !trace) return null;
    return 'turn_' + createHmac('sha256', hmacKey).update('turn\0' + trace).digest('hex').slice(0, 32);
  };

  // 建立健康库内每回合已知工具计数映射（仅标量）
  const toolCountByHealthId = new Map();
  if (healthSnapshot && Array.isArray(healthSnapshot.tools)) {
    for (const c of healthSnapshot.tools) {
      if (!c.turnId) continue;
      toolCountByHealthId.set(c.turnId, (toolCountByHealthId.get(c.turnId) ?? 0) + 1);
    }
  }

  const turns = [];
  const messages = [];
  const activeTurns = [];

  if (gatewayDbPath && fs.existsSync(gatewayDbPath)) {
    const db = new DatabaseSync(gatewayDbPath, { readOnly: true });
    try {
      const tables = tableSet(db);
      const from = Number.isSafeInteger(sinceMs) ? sinceMs : 0;
      const to = Number.isSafeInteger(untilMs) ? untilMs : Number.MAX_SAFE_INTEGER;
      const fromSec = Math.ceil(from / 1000);
      const toSec = Math.ceil(to / 1000);

      if (tables.has('console_turns')) {
        const rows = db.prepare(
          'SELECT trace, chat, at, body FROM console_turns WHERE at >= ? AND at < ? ORDER BY at DESC',
        ).all(from, to);
        for (const row of rows) {
          let parsed = null;
          try { parsed = JSON.parse(row.body); } catch { continue; }
          if (!parsed || typeof parsed !== 'object') continue;
          const channel = normalizeChannel(row.chat || parsed.chat);
          const replies = Array.isArray(parsed.replies) ? parsed.replies.map(String) : [];
          const healthId = mapTurnIdToHealth(row.trace);
          const toolCount = healthId && toolCountByHealthId.has(healthId)
            ? toolCountByHealthId.get(healthId)
            : (healthId ? 0 : null);
          turns.push({
            traceKey: String(row.trace || ''),
            chat: row.chat || parsed.chat || '',
            channel,
            at: Number(parsed.at) || Number(row.at) || 0,
            endedAt: Number.isSafeInteger(parsed.endedAt) ? parsed.endedAt : null,
            status: typeof parsed.status === 'string' ? parsed.status : '待核',
            replyCount: replies.length,
            replyKeys: replies,
            confirmed: Boolean(parsed.confirmedAt || replies.length > 0 || parsed.status === '已回复'),
            noticeWait: Boolean(parsed.noticeWait),
            noticeEnd: Boolean(parsed.noticeEnd),
            hasIntrospect: Boolean(parsed.introspect),
            toolCount,
          });
          // 显式丢弃 body / sections / introspect 引用
          parsed = null;
        }
      }

      if (tables.has('whale_active_turns')) {
        const rows = db.prepare('SELECT chat_id, started_at, ended_at FROM whale_active_turns').all();
        for (const row of rows) {
          activeTurns.push({
            channel: normalizeChannel(row.chat_id),
            startedAt: Number(row.started_at) || 0,
            endedAt: Number(row.ended_at) || 0,
          });
        }
      }

      if (tables.has('messages')) {
        const rows = db.prepare(
          'SELECT chat_type, chat_id, message_id, ts, raw_text, text_summary FROM messages WHERE is_bot = 1 AND ts >= ? AND ts < ? ORDER BY seq ASC',
        ).all(fromSec, toSec);
        for (const row of rows) {
          const channel = normalizeChannel(row.chat_type || row.chat_id);
          const text = typeof row.raw_text === 'string' && row.raw_text.length > 0
            ? row.raw_text
            : (typeof row.text_summary === 'string' ? row.text_summary : '');
          messages.push({
            channel,
            midKey: typeof row.message_id === 'string' ? row.message_id : '',
            chat: row.chat_id || '',
            ts: (Number(row.ts) || 0) * 1000,
            text,
          });
        }
      }
    } finally {
      db.close();
    }
  }

  const auditLogs = readAuditLogsTransient(auditLogDir, sinceMs, untilMs);

  // 调用后由调用方与 GC 释放临时 messages 数组
  const report = auditDeliveryRecords({
    turns,
    messages,
    activeTurns,
    auditLogs,
    healthSnapshot,
    slowMs,
    now,
  });

  // 主动清空临时 text 字段引用
  for (const m of messages) m.text = '';

  let oldestTurnAt = null;
  let newestTurnAt = null;
  for (const t of turns) {
    const at = Number(t.at) || 0;
    if (at <= 0) continue;
    if (oldestTurnAt === null || at < oldestTurnAt) oldestTurnAt = at;
    if (newestTurnAt === null || at > newestTurnAt) newestTurnAt = at;
  }
  const messagesBeforeTurnWindow = oldestTurnAt === null
    ? 0
    : messages.filter((m) => (Number(m.ts) || 0) > 0 && Number(m.ts) < oldestTurnAt - 60_000).length;

  return {
    ...report,
    turnWindowCoverage: {
      turnsCount: turns.length,
      oldestTurnAt,
      newestTurnAt,
      messagesBeforeTurnWindow,
    },
    inputs: {
      hasGatewayDb: Boolean(gatewayDbPath && fs.existsSync(gatewayDbPath)),
      hasHealthDb: Boolean(healthDbPath && fs.existsSync(healthDbPath)),
      hasAuditLogDir: Boolean(auditLogDir && fs.existsSync(auditLogDir)),
      readOnly: true,
    },
  };
}
