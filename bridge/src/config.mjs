import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { normalizePrivateWindowConfig } from './private-window.mjs';
import { normalizeBiliRuntimeConfig } from './bili-runtime.mjs';
import { normalizeProviderAlertsConfig } from './provider-alerts-wiring.mjs';
import { normalizeReceiptAttributionConfig } from './receipt-attribution-wiring.mjs';
import { normalizeR8Config } from './r8-wiring.mjs';

const DSH_HOME = process.env.DSH_HOME
  || path.join(process.env.HOME || process.env.USERPROFILE || homedir(), '.dsh');
const dshPath = (...parts) => path.join(DSH_HOME, ...parts);

export const DEFAULT_CONFIG = {
  capabilityRoutes: { enabled: false, complexChars: 320 },
  models: [],
  bili: {
    ownerMid: '',
    runtime: 'legacy',
    v1DbPath: '',
    v1: { dm: true, browse: true, social: true, allowWrite: false, pollerOwned: false },
  },
  providerAlerts: {
    enabled: false,
    thresholds: { quota: 1, rate_limit: 3, network: 3 },
    recoverySuccessThreshold: 1,
    maxRecentEvents: 32,
  },
  r8: {
    enabled: true,
    filterOutbound: true,
    introspectToLongTermMemory: true,
    life: true,
    requireFreshInterests: true,
    snapshotPath: '',
  },
  // 人格卡文件路径（注入检视器直读展示）
  personaPath: dshPath('persona-card.md'),
  // 群名/昵称映射文件路径（对象层级树显示名称用）
  groupsPath: dshPath('whale-groups.md'),
  upstream: {
    url: 'ws://127.0.0.1:3001',
    accessToken: '',
    heartbeatTimeoutMs: 45_000,
    reconnectMinMs: 2_000,
    reconnectMaxMs: 30_000,
  },
  downstream: {
    listen: '127.0.0.1:3010',
    path: '/onebot/v11/ws',
    httpPrefix: '/bridge',
    accessToken: '',
    offlineBufferMaxPerChat: 3,
    offlineBufferTtlMs: 60_000,
    offlineReplyNotice: '',
  },
  storage: {
    dbPath: 'data/gateway.db',
    maxMessagesPerChat: 1000,
    maxMessageAgeDays: 14,
    contextDefaultLimit: 15,
    // Bridge-injected context byte limits (NOT full LLM model input token limits)
    contextMaxBytes: 4800,
    todayMaxBytes: 2000,
    windowSync: {
      // Default false: keep existing 2000/4800 bridge ceiling unless explicitly opted in
      enabled: false,
      baseBudgetBytes: 2000,
      maxBudgetBytes: 8192,
      maxContextBytes: 12288,
      digestReserveBytes: 1200,
      clockSkewGraceSec: 5,
    },
    participationContext: false,
    sharedEvents: [],
    contextBootstrapLimit: 12,
    annotationTtlMs: 300_000,
    receiptAttribution: {
      mode: 'off',
      fallbackGraceMs: 3000,
      sessionPostEndMaxMs: 60000,
      snapshotIntervalMs: 30000,
    },
  },
  logging: {
    dir: 'logs',
    level: 'info',
    console: true,
    audit: true,
    retainDays: 14,
  },
  behavior: {
    dryRun: false,
    botQQ: '',
    botNick: 'Bot',
    adminUsers: [],
    groups: [],
    privatePolicy: 'all',
    allowPrivateUsers: [],
    dedupWindowSeconds: 300,
    dedupMaxEntries: 4096,
    expandQuotedForward: false,
    scenes: {},
    trigger: {
      at: true,
      atAll: false,
      reply: true,
      replyVerifyBotAuthor: false,
      keywords: [],
      keywordMatch: 'includes',
      wakeSkipUserIds: [],
      wakeSkipNickPatterns: [],
      adminMentionIds: [],
      attention: {
        enabled: false, shadow: true, replaceRandom: false, moodObserve: true,
        anchorQQs: [], topics: [],
        idleMs: 90000, maxWindowMs: 300000, cooldownMs: 180000, anchorWindowMs: 180000, anchorMinOthers: 3, hourlyLimit: 2,
      },
      wakeGate: {
        enabled: false,
        shadow: true,
        observeKeywords: true,
        model: '',
        minMessages: 6,
        minMessagesOnWindow: 2,
        windowMs: 20_000,
        cooldownMs: 180_000,
        hourlyLimit: 6,
        contextLimit: 12,
        maxContextChars: 1200,
        maxTokens: 100,
        timeoutSec: 8,
        minConfidence: 0.6,
      },
      randomPoke: {
        enabled: true,
        rate: 0.03,
        cooldownMs: 300_000,
      },
    },
    commands: {
      prefix: '!',
      // verbs 是「语义 action」的默认触发词；aliases 把任意触发词映射到 action。
      // 改这里即可自定义命令词，无需改 bridge.mjs 的 switch。
      verbs: ['dive', 'cruise', 'drift', 'toggle', 'reset', 'sonar', 'help', 'full', 'sandbox'],
      aliases: {
        下线: 'dive',
        静默: 'dive',
        上线: 'cruise',
        启用: 'cruise',
        免打扰: 'drift',
        插话: 'toggle',
        随机: 'toggle',
        重置: 'reset',
        状态: 'sonar',
        帮助: 'help',
        用法: 'help',
        全权: 'full',
        放权: 'full',
        解锁: 'full',
        完全权限: 'full',
        收权: 'sandbox',
        沙箱: 'sandbox',
        锁回: 'sandbox',
        限权: 'sandbox',
        关权: 'sandbox',
        关闭全权: 'sandbox',
        全权关闭: 'sandbox',
        全权关: 'sandbox',
      },
      allowPrivateGlobal: true,
      nonAdminReply: '咕？没听懂这句。',
      replies: {
        globalNote: '已全局下发到所有群：',
        dive: '已下线，静默待机。',
        cruise: '已上线，正常运行。',
        drift: '已免打扰，有事再叫。',
        toggleOn: '已开启随机插话。',
        toggleOff: '已关闭随机插话。',
        reset: '已重置会话。',
        full: '已为当前对话开启完全权限（新对话或「{prefix} 收权」自动恢复默认沙箱）。',
        sandbox: '已关闭完全权限，恢复默认工作区沙箱。',
        permLabel: '权限',
        permFull: '完全权限（仅本轮对话）',
        permSandbox: '默认沙箱',
        helpTitle: '{prefix} 命令 {scope}',
        helpScopeGlobal: '【全局所有群】',
        helpScopeGroup: '【本群】',
        modeDive: '下线',
        modeCruise: '上线',
        modeDrift: '免打扰',
        sonarTitle: '状态回传：',
        toggleLabel: '插话',
        helpLines: [
          '下线 —— 全关，群里不理人',
          '上线 —— 全开，跟平时一样',
          '免打扰 —— 只关关键词这一路',
          '插话 —— 随机插话，点一次开点一次关',
          '重置 —— 清掉这个会话的上下文',
          '状态 —— 报上下游状态、平台、运行时长',
          '全权 —— 当前对话开启完全权限（新对话自动恢复）',
          '收权 —— 关闭完全权限，恢复默认沙箱',
        ],
        helpGlobalHint: '\n💡 提示：在私聊发口令直接控制所有群',
      },
      passthroughSlashCmds: true,
      sonar: {
        tokenUsageDir: '',
      },
    },
    repeatEcho: {
      enabled: true,
      minSenders: 3,
      maxLen: 40,
      windowMs: 30_000,
      cooldownMs: 15_000,
      muteTtlMs: 600_000,
    },
    probeBait: {
      mode: 'gateway_reply',
      cooldownMs: 60_000,
      ignoreCommands: ['help'],
      replyText: '？有事直接叫我，别拿斜杠戳来戳去。',
      rewritePrompt: '（群里有人发了条 / 或 # 开头的命令，没 @ 我，像在拿命令探机器人。别执行它，也别复述命令本身，就用一句反问回去，问他想干什么。）',
    },
    inboundQueue: {
      enabled: true,
      initialDelayMs: 8_000,
      extendMs: 3_000,
      capMs: 15_000,
      maxWaitMs: 30_000,
      maxPending: 50,
    },
    pokeMerge: {
      enabled: true,
      windowMs: 8_000,
    },
    outbound: {
      stripBoundaryLeakage: true,
      dropExactPrefixes: ['✅ 已开启新会话'],
    },
    privateWindow: {
      enabled: true,
      mode: 'observe',
      mediumTokens: 25_000,
      mediumIdleMs: 30 * 60_000,
      highTokens: 40_000,
      highIdleMs: 10 * 60_000,
      hardTokens: 60_000,
      postTurnSettleMs: 1_500,
      checkIntervalMs: 30_000,
      preInboundWaitMs: 600,
      cooldownMs: 60_000,
    },
    mood: {
      enabled: true,
      llmPath: dshPath('llm.mjs'),
      judgeMaxHistory: 15,
      inboxPath: dshPath('memory', 'inbox.jsonl'),
      groupThrottle: true,
      couplingFloorRatio: 0.5,
      reasonMaxAgeMs: 2 * 3600_000,
      residualThresholds: { afterglow: 5, knot: 8, burnout: 12 },
      emotionOverflowThreshold: 82,
      bondOverflowThreshold: 95,
      bondReboundTo: 80,
      bondOverflowCooldownMs: 24 * 3600_000,
      bondOverflowDisplayMs: 2 * 3600_000,
    },
  },
};

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function deepMerge(base, override) {
  if (!isPlainObject(override)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (isPlainObject(v) && isPlainObject(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function normalizeConfig(raw = {}, rootDir = process.cwd(), opts = {}) {
  const cfg = deepMerge(DEFAULT_CONFIG, raw);
  const b = cfg.behavior;

  // Backward compatibility with legacy v0.1 config keys
  const admins = new Set((b.adminUsers ?? []).map(String).filter(Boolean));
  if (b.adminQQ) admins.add(String(b.adminQQ));
  if (process.env.WG_ADMIN_USERS) {
    for (const id of process.env.WG_ADMIN_USERS.split(',')) {
      if (id.trim()) admins.add(id.trim());
    }
  }
  b.adminUsers = [...admins];

  b.botQQ = String(process.env.WG_BOT_QQ ?? b.botQQ ?? '').trim();
  b.groups = (b.groups ?? []).map(String).filter(Boolean);
  b.allowPrivateUsers = (b.allowPrivateUsers ?? []).map(String).filter(Boolean);
  b.trigger.wakeSkipUserIds = (b.trigger.wakeSkipUserIds ?? []).map(String).filter(Boolean);
  b.trigger.adminMentionIds = (b.trigger.adminMentionIds ?? []).map(String).filter(Boolean);

  if (typeof b.repeatEcho === 'boolean') {
    b.repeatEcho = { ...DEFAULT_CONFIG.behavior.repeatEcho, enabled: b.repeatEcho };
  }
  if (b.historyCount !== undefined && raw.storage?.contextDefaultLimit === undefined) {
    cfg.storage.contextDefaultLimit = Number(b.historyCount) || DEFAULT_CONFIG.storage.contextDefaultLimit;
  }

  if (process.env.WG_UPSTREAM_URL) cfg.upstream.url = process.env.WG_UPSTREAM_URL;
  if (process.env.WG_UPSTREAM_TOKEN) cfg.upstream.accessToken = process.env.WG_UPSTREAM_TOKEN;
  if (process.env.WG_DOWNSTREAM_LISTEN) cfg.downstream.listen = process.env.WG_DOWNSTREAM_LISTEN;
  if (process.env.WG_DOWNSTREAM_TOKEN) cfg.downstream.accessToken = process.env.WG_DOWNSTREAM_TOKEN;
  if (process.env.WHALE_BILI_OWNER_MID) cfg.bili.ownerMid = process.env.WHALE_BILI_OWNER_MID;
  cfg.bili.ownerMid = String(cfg.bili?.ownerMid ?? '').trim();
  if (opts.dry) b.dryRun = true;

  const runtime=resolveRuntimePaths(cfg,rootDir);
  cfg.personaPath=runtime.personaPath;
  cfg.groupsPath=runtime.groupsPath;
  cfg.behavior.mood={...cfg.behavior.mood,llmPath:runtime.llmPath,inboxPath:runtime.inboxPath};
  b.privateWindow = normalizePrivateWindowConfig(b.privateWindow);
  cfg.storage.dbPath = path.resolve(rootDir, cfg.storage.dbPath);
  cfg.logging.dir = path.resolve(rootDir, cfg.logging.dir);
  const biliRt = normalizeBiliRuntimeConfig(cfg);
  cfg.bili.runtime = biliRt.runtime;
  cfg.bili.v1DbPath = biliRt.v1DbPath;
  cfg.bili.v1 = { ...biliRt.v1 };
  cfg.providerAlerts = normalizeProviderAlertsConfig(cfg);
  cfg.r8 = normalizeR8Config(cfg);
  cfg.storage.receiptAttribution = normalizeReceiptAttributionConfig(cfg);
  if (Array.isArray(b.commands?.verbs) && b.commands.verbs.includes('reset')) {
    b.commands.verbs = [...new Set([...b.commands.verbs, 'full', 'sandbox'])];
  }
  if (b.commands?.sonar?.tokenUsageDir) {
    b.commands.sonar.tokenUsageDir = b.commands.sonar.tokenUsageDir.replace(/^~(?=$|[/\\])/, process.env.HOME || process.env.USERPROFILE || homedir());
  }
  return cfg;
}

export function loadConfig({ rootDir, argv = process.argv.slice(2), env = process.env } = {}) {
  const dry = argv.includes('--dry');
  const cfgIdx = argv.indexOf('--config');
  const cliCfg = cfgIdx >= 0 ? argv[cfgIdx + 1] : undefined;
  const cfgPath = path.resolve(rootDir, cliCfg || env.WHALE_GATEWAY_CONFIG || 'config.json');
  let raw = {};
  if (fs.existsSync(cfgPath)) {
    raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }
  return { cfg: normalizeConfig(raw, rootDir, { dry }), cfgPath, exists: fs.existsSync(cfgPath) };
}


export function resolveRuntimePaths(cfg={},rootDir=process.cwd()) {
  const mood=cfg.behavior?.mood??{};
  const memory=process.env.WHALE_MEMORY_DIR || cfg.memoryDir;
  const resolve=(value,legacy)=>path.resolve(rootDir,value || legacy);
  return {
    personaPath:resolve(process.env.WHALE_PERSONA_PATH || cfg.personaPath,dshPath('persona-card.md')),
    groupsPath:resolve(process.env.WHALE_GROUPS_PATH || cfg.groupsPath,dshPath('whale-groups.md')),
    pollDir:resolve(process.env.WHALE_POLL_DIR || cfg.pollDir,dshPath('whale-poll')),
    llmPath:resolve(process.env.WHALE_LLM_SCRIPT || mood.llmPath,dshPath('llm.mjs')),
    inboxPath:resolve(process.env.WHALE_INBOX_PATH || (memory ? path.join(memory,'inbox.jsonl') : mood.inboxPath),dshPath('memory','inbox.jsonl')),
  };
}
