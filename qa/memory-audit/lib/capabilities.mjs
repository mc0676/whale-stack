/**
 * Repository schema field capability matrix & 6-stage provenance metadata.
 * Derived from current read-only inspection of memory/ and bridge/src/ table definitions.
 */

export const FIELD_CAPABILITY_MATRIX = [
  // Intake & formation (p1-formation.db / memory.db / gateway.db)
  { db: 'formation.db', table: 'formation_queue', field: 'scope,seq,mid,stamp,legacy,state', stage: 'intake', capability: 'raw_count', note: '按匿名域/状态分桶统计 waiting/held/review/committed/excluded/expired/oversize/ignored/rejected' },
  { db: 'formation.db', table: 'formation_start', field: 'scope,first_seq', stage: 'intake', capability: 'raw_count', note: '记录启用整理流的起始游标计数' },
  { db: 'formation.db', table: 'formation_intake', field: 'scope,next_seq', stage: 'intake', capability: 'raw_count', note: '记录整理摄入推进游标计数' },
  { db: 'formation.db', table: 'formation_claim', field: 'batch,started', stage: 'curation', capability: 'raw_count', note: '进行中整理租约计数' },
  { db: 'formation.db', table: 'formation_review', field: 'batch,decision,created', stage: 'curation', capability: 'raw_count', note: '批次审阅结论分布' },
  { db: 'formation.db', table: 'local_job', field: 'name,scope,state,failures,finished', stage: 'curation', capability: 'raw_count', note: '本地定时整理任务状态与失败计数' },
  { db: 'gateway.db', table: 'messages', field: 'COUNT(*),min/max(ts),chat_id+message_id(hashed)', stage: 'intake', capability: 'raw_count', note: '仅读标量与哈希键，绝不读 raw_text/text_summary/nick/user_id' },

  // Curation & versioning (memory.db)
  { db: 'memory.db', table: 'memories', field: 'id,kind,importance,created_at,origin_chat,origin_seq,privacy,retired,is_active,superseded_by', stage: 'curation', capability: 'raw_count', note: '核心结构标量；绝不读 content/context' },
  { db: 'memory.db', table: 'memories', field: 'hits_retrieved,hits_injected,hits_used,weight,last_recalled_at', stage: 'usage', capability: 'raw_count', note: '累计值，不可当作单日增量；缺列时标未知(null)' },
  { db: 'memory.db', table: 'whale_revision', field: 'scope,key(hashed),version,kind,active,recorded_at,payload.evidence(meta)', stage: 'curation', capability: 'raw_count', note: '仅提取 evidence 中域/mid(哈希)/seq/ts/legacy，绝不读正文或 qq/who' },
  { db: 'memory.db', table: 'whale_batch', field: 'COUNT(*)', stage: 'curation', capability: 'raw_count', note: '增量批次数' },
  { db: 'memory.db', table: 'whale_history', field: 'revision,mid,action,recorded_at', stage: 'curation', capability: 'raw_count', note: '仅核查变更审计及隐私记录误入，绝不读 prior/current' },
  { db: 'memory.db', table: 'whale_life', field: 'legacy,stamp,last_seen,phase,strength', stage: 'curation', capability: 'raw_count', note: 'scoped 记忆生命周期阶段（today/pool/retained/retired/hidden）' },
  { db: 'memory.db', table: 'whale_repeat', field: 'COUNT(*)', stage: 'curation', capability: 'raw_count', note: '跨 3 小时真实重复提起计数' },
  { db: 'memory.db', table: 'whale_privacy_terms', field: 'COUNT(*)', stage: 'indexing', capability: 'raw_count', note: '仅计数，绝不读 term 词条正文' },

  // Indexing & authorization (memory.db / gateway.db / legacy_background.db)
  { db: 'memory.db', table: 'edges', field: 'src_kind,src_id,relation,dst_kind,dst_id,confidence', stage: 'indexing', capability: 'raw_count', note: '图检索 about 边覆盖率' },
  { db: 'memory.db', table: 'entities', field: 'COUNT(*)', stage: 'indexing', capability: 'raw_count', note: '图谱实体总数' },
  { db: 'memory.db', table: 'aliases', field: 'COUNT(*)', stage: 'indexing', capability: 'raw_count', note: '图谱别名总数' },
  { db: 'memory.db', table: 'memory_mentions', field: 'chat_id(anon),match_type,COUNT(*)', stage: 'indexing', capability: 'raw_count', note: '提及索引聚合计数，绝不读 user_id' },
  { db: 'memory.db', table: 'whale_scoped', field: 'legacy,scope(anon),seq', stage: 'indexing', capability: 'raw_count', note: '新 scoped 授权绑定关系，核对与 memories.origin_chat/origin_seq 一致性' },
  { db: 'memory.db', table: 'whale_quote', field: 'scope(anon),mid(hashed),seq,stamp,legacy,fingerprint', stage: 'indexing', capability: 'raw_count', note: '原话引用指针与指纹，绝不读 author' },
  { db: 'memory.db', table: 'whale_quote_signal', field: 'reason,COUNT(*)', stage: 'indexing', capability: 'raw_count', note: '引用来源信号分布（source/fish/deepseek/reply），绝不读 occurrence' },
  { db: 'memory.db', table: 'memories(index)', field: 'whale_active_origin', stage: 'indexing', capability: 'raw_count', note: 'scoped_search.py 可选索引存在性探测' },
  { db: 'gateway.db', table: 'whale_evidence', field: 'seq,scope(anon),mid(hashed),stamp,admin,fingerprint', stage: 'indexing', capability: 'raw_count', note: '14 天归档后证据锚点，绝不读 author' },
  { db: 'gateway.db', table: 'whale_revoked', field: 'scope(anon),mid(hashed)', stage: 'indexing', capability: 'raw_count', note: '已撤回消息索引' },
  { db: 'legacy_background.db', table: 'legacy_background', field: 'scope(anon),state,stamp,json_array_length(evidence)', stage: 'indexing', capability: 'raw_count', note: '备选旧话题索引库，仅读状态与证据数，绝不读 result/evidence 内容' },

  // Retrieval / Injection / Usage (memory.db / gateway.db)
  { db: 'memory.db', table: 'whale_read_stats', field: 'ref(hashed),refKind,returned,used,last_read,last_used', stage: 'usage', capability: 'raw_count', note: '主动工具查询累计回执统计（按 m:/v: 分类），无日/域维度' },
  { db: 'memory.db', table: 'whale_read_receipt', field: 'activeCount,expiredCount', stage: 'usage', capability: 'raw_count', note: '仅按 expires 统计待核销/过期数，绝不读 token' },
  { db: 'memory.db', table: 'whale_read_confirmed', field: 'activeCount,expiredCount', stage: 'usage', capability: 'raw_count', note: '已完成核销计数，绝不读 turn_hash' },
  { db: 'memory.db', table: 'whale_tool_usage', field: 'scope(anon),mid(hashed),used,calls,ts', stage: 'retrieval', capability: 'raw_count', note: '单轮工具字节(<=2400)与次数(<=6)预算使用标量' },
  { db: 'gateway.db', table: 'memory_recalls', field: 'ts,chat_id(anon),length(text)>0', stage: 'retrieval', capability: 'raw_count', note: '当前仅落库命中文本，绝不读 text 正文；缺跳过/零命中/hitIds' },
  { db: 'gateway.db', table: 'console_turns', field: 'at,chat(anon),json_extract(recallSkip/sections.recall len)', stage: 'retrieval', capability: 'raw_count', note: '仅近 24h 且经白名单分类；绝不读 body 原文' },
  { db: 'gateway.db', table: 'turn_injections', field: 'COUNT(*),min/max(ts)', stage: 'injection', capability: 'raw_count', note: '轮次注入事件标量计数' },
  { db: 'gateway.db', table: 'turn_annotations', field: 'COUNT(*),unconsumed,expired', stage: 'injection', capability: 'raw_count', note: '轮次标注计数，绝不读 flags_json/meta_json' },

  // Day review & window sync (gateway.db)
  { db: 'gateway.db', table: 'day_digests', field: 'day_key,chat_id(anon),chat_type,msg_count,updated_at,has_summary', stage: 'injection', capability: 'raw_count', note: '当日回顾通道（独立于自动召回与主动工具），绝不读 summary/public_summary/label' },
  { db: 'gateway.db', table: 'day_digest_seen', field: 'COUNT(*)', stage: 'usage', capability: 'raw_count', note: '当日回顾已展示会话去重计数' },
  { db: 'gateway.db', table: 'open_loops', field: 'chat_id(anon),status,created_at,expires_at,updated_at,mentioned_count', stage: 'injection', capability: 'raw_count', note: '未决话题标量状态，绝不读 topic' },
  { db: 'gateway.db', table: 'whale_participation', field: 'COUNT(*),directCount,sentCount', stage: 'injection', capability: 'raw_count', note: '当日参与度计数' },
  { db: 'gateway.db', table: 'whale_seen', field: 'COUNT(*)', stage: 'injection', capability: 'raw_count', note: '当日事件已展示计数' },
  { db: 'gateway.db', table: 'whale_window_turns', field: 'COUNT(*),confirmedCount', stage: 'injection', capability: 'raw_count', note: '跨窗口同步轮次计数' },
  { db: 'gateway.db', table: 'whale_window_state', field: 'COUNT(*),compactedCount', stage: 'injection', capability: 'raw_count', note: '跨窗口状态与压缩计数' },
  { db: 'gateway.db', table: 'whale_window_seen', field: 'COUNT(*)', stage: 'injection', capability: 'raw_count', note: '跨窗口已同步计数' },

  // Derived metrics
  { db: 'computed', table: 'funnel', field: 'edgeCoverageRate,curationYieldRate,autoConversions,toolConversion', stage: 'usage', capability: 'derived', note: '分母为 0 或依赖列缺失时返回 null（未知）' },
  { db: 'computed', table: 'snapshot_diff', field: 'delta,counterReset', stage: 'usage', capability: 'derived', note: '基于两次只读快照差分计算真实增量；若 next<prev 标 counterReset=true' },
  { db: 'computed', table: 'detectors', field: 'scoped_auth_mismatch,post_dec25_omission,revoked_leak,evidenceAliveRate', stage: 'indexing', capability: 'derived', note: '仅在存在结构化关联键时断言，无关联证据不宣称命中/泄漏' },

  // Unobservable items (honest boundaries)
  { db: 'memory.db', table: 'memories', field: 'semantic_relevance_quality', stage: 'retrieval', capability: 'unobservable', note: '严禁读正文，离线审计不评估语义相关性' },
  { db: 'gateway.db', table: 'memory_recalls', field: 'historical_skip_reason,item_id_linkage', stage: 'retrieval', capability: 'unobservable', note: '当前表仅存 text，>24h 无法区分零命中/跳过/降级，无法做逐条冷却与跨域召回判定' },
  { db: 'memory.db', table: 'whale_read_stats', field: 'daily_or_domain_breakdown', stage: 'usage', capability: 'unobservable', note: '仅按 ref 全局累计，无日期与匿名域维度' },
  { db: 'runtime', table: 'memory-view.mjs', field: 'in_process_ephemeral_view', stage: 'retrieval', capability: 'unobservable', note: '进程内临时排序视图，无持久化表' },

  // Pending fields (recommendations only, no production edits in R3-C)
  { db: 'gateway.db', table: 'memory_recalls', field: 'channel,hit_count,hit_ids_json,skipped_reason,degraded', stage: 'retrieval', capability: 'pending_field', note: '建议后续最小增补，落盘脱敏跳过分类与召回记忆 ID 列表' },
  { db: 'memory.db', table: 'whale_read_daily', field: 'day,scope_hash,status,cnt', stage: 'usage', capability: 'pending_field', note: '建议后续新增无原文日/域聚合表，区分 ok/empty/error' },
  { db: 'gateway.db', table: 'day_digests', field: 'injected_count,used_count', stage: 'usage', capability: 'pending_field', note: '建议后续新增当日回顾注入/使用标量计数' },
];

export function evaluateCapabilities(dbCaps = null) {
  if (!dbCaps) {
    return {
      source: 'non_sqlite_dataset',
      databases: {},
      missingTables: [],
      missingColumns: [],
      indexes: {},
      matrixSummary: countByCapability(),
    };
  }
  return {
    source: 'sqlite_probe',
    databases: dbCaps.databases || {},
    tables: dbCaps.tables || {},
    missingTables: Array.isArray(dbCaps.missingTables) ? dbCaps.missingTables : [],
    missingColumns: Array.isArray(dbCaps.missingColumns) ? dbCaps.missingColumns : [],
    indexes: dbCaps.indexes || {},
    matrixSummary: countByCapability(),
  };
}

function countByCapability() {
  const out = { raw_count: 0, derived: 0, unobservable: 0, pending_field: 0 };
  for (const row of FIELD_CAPABILITY_MATRIX) {
    out[row.capability] = (out[row.capability] || 0) + 1;
  }
  return out;
}

export function buildStageProvenance(dataset = {}) {
  const hasCaps = Boolean(dataset.capabilities);
  const missingCols = new Set(dataset.capabilities?.missingColumns || []);
  const autoEvents = Array.isArray(dataset.autoRecallEvents) ? dataset.autoRecallEvents : [];
  const onlyHits = autoEvents.length > 0 && autoEvents.every((e) => e.onlyHitsRecorded === true);
  const hasTurnTel = Array.isArray(dataset.turnRecallTelemetry) && dataset.turnRecallTelemetry.length > 0;
  const memories = Array.isArray(dataset.memories) ? dataset.memories : [];
  const queue = Array.isArray(dataset.formationQueue) ? dataset.formationQueue : [];
  const toolStats = Array.isArray(dataset.toolReadStats) ? dataset.toolReadStats : [];
  const toolEvents = Array.isArray(dataset.toolQueryEvents) ? dataset.toolQueryEvents : [];

  return {
    intake: {
      dataSource: hasCaps ? 'formation_queue + memories + messages(COUNT)' : 'fixture.formationQueue + fixture.memories',
      denominator: queue.length,
      denominatorLabel: 'formation_queue 总记录数（另附 memories 总数）',
      timeWindow: '全量快照（队列按 stamp 可切片）',
      isCumulative: true,
      observability: queue.length > 0 || memories.length > 0 ? 'observed' : 'missing_or_empty',
    },
    curation: {
      dataSource: 'formation_queue(state) + whale_revision(active) + whale_life',
      denominator: queue.filter((q) => ['committed', 'excluded', 'expired'].includes(String(q.state))).length,
      denominatorLabel: 'committed + excluded + expired',
      timeWindow: '全量快照',
      isCumulative: true,
      observability: queue.length > 0 ? 'observed' : 'partial',
    },
    indexing: {
      dataSource: 'memories + edges(about) + whale_scoped + whale_quote + whale_evidence + whale_revoked',
      denominator: memories.filter((m) => Number(m.isActive ?? 1) === 1 && Number(m.retired ?? 0) === 0 && Number(m.privacy ?? 0) === 0 && String(m.kind || 'other') !== 'ephemeral').length,
      denominatorLabel: '活跃公开非 ephemeral 记忆数',
      timeWindow: '全量快照（evidence/messages 为近 14 天保留窗）',
      isCumulative: true,
      observability: missingCols.has('memories.privacy') ? 'partial' : 'observed',
    },
    retrieval: {
      dataSource: onlyHits
        ? `memories.hits_retrieved(累计) + memory_recalls(仅命中)${hasTurnTel ? ' + console_turns(近24h)' : ''} | tool: whale_tool_usage/toolQueryEvents`
        : 'memories.hits_retrieved(累计) + autoRecallEvents | tool: toolQueryEvents/whale_read_stats',
      denominator: onlyHits ? null : autoEvents.filter((e) => !e.intentionalSkip).length,
      denominatorLabel: onlyHits ? '历史库缺零命中/跳过，全局分母未知' : 'autoRecall 合格尝试数（剔除主动跳过）',
      timeWindow: hasTurnTel ? '累计 hits_* + memory_recalls 全量 + console_turns 近 24h' : '累计 hits_* + 事件流全量',
      isCumulative: true,
      observability: onlyHits ? 'partial_hits_only' : (autoEvents.length > 0 || toolEvents.length > 0 ? 'observed' : 'partial'),
    },
    injection: {
      dataSource: 'auto: memories.hits_injected + memory_recalls | tool: whale_read_stats.returned | day_review: day_digests + open_loops',
      denominator: missingCols.has('memories.hits_retrieved') ? null : 'hits_retrieved（自动通道）',
      denominatorLabel: '同通道召回累计（三通道分母不可混用）',
      timeWindow: '累计 hits_* / whale_read_stats；day_digests 保留近 3 日',
      isCumulative: true,
      observability: missingCols.has('memories.hits_injected') ? 'missing_column' : 'observed',
    },
    usage: {
      dataSource: 'auto: memories.hits_used | tool: whale_read_stats.used + whale_read_receipt/confirmed | day_review: day_digest_seen',
      denominator: missingCols.has('memories.hits_injected') ? null : (toolStats.length > 0 ? 'auto: hits_injected / tool: whale_read_stats.returned' : 'auto: hits_injected'),
      denominatorLabel: '同通道交付数（累计值不可当本日增量，需 --prev-snapshot 差分）',
      timeWindow: '累计（需跨快照差分得到周期增量）',
      isCumulative: true,
      observability: missingCols.has('memories.hits_used') ? 'missing_column' : 'observed',
    },
  };
}
