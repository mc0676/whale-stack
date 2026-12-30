export const TOOL_STATES = Object.freeze({
  OK: 'ok',
  ERROR: 'error',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
  BLOCKED: 'blocked',
  UNOBSERVABLE: 'unobservable',
});

export const ERROR_KINDS = Object.freeze({
  ERROR: 'error',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
  BLOCKED: 'blocked',
});

export const UNOBSERVABLE_KINDS = Object.freeze({
  ASYNC_ITERABLE: 'async_iterable',
  SYNC_GENERATOR: 'sync_generator',
  STREAM: 'stream',
});

export const UNKNOWN_TOOL_NAME = 'unknown_tool';
export const ANONYMOUS_ID_PREFIX = 'anon-call-';

export const DEFAULT_MAX_PENDING = 256;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_COMPLETED_IDS = 1024;

// 显式可选白名单（来源于当前仓库公开 tools.register 入口），默认不自动启用。
export const KNOWN_WHALE_TOOLS = Object.freeze([
  'whale_recent_chat',
  'whale_owner_dm',
  'whale_browser',
  'whale_share_video',
  'whale_qq',
  'whale_bili_search',
  'whale_draw',
  'whale_video',
  'whale_open',
  'whale_memory',
  'whale_leave',
  'search_meme_wiki',
]);

// 外部 OneBot QQ 插件暴露的工具目录（来源：tool-directory.mjs conditional 列表）。
export const KNOWN_QQ_TOOLS = Object.freeze([
  'qq_group_history',
  'qq_napcat_api',
  'qq_send_file',
  'qq_send_forward',
  'qq_send_image',
  'qq_send_segments',
  'qq_send_text',
  'qq_send_video',
  'qq_send_voice',
]);

// DSH 宿主内置或桥目录可见的工具名称（来源：tool-directory.mjs pathFor / conditional）。
export const KNOWN_HOST_TOOLS = Object.freeze([
  'bash',
  'read',
  'write',
  'edit',
  'modlens_read_image',
  'read_image',
  'run_code',
  'b_shell',
  'b_terminal_start',
  'b_terminal_read',
  'b_terminal_stop',
  'b_subagent',
  'b_copy',
  'b_delete',
  'b_glob',
  'b_grep',
  'b_list',
  'b_mkdir',
  'b_move',
  'b_read',
  'b_write',
  'read_page',
  'x_search',
  'ask_user_question',
  'mini_remote_status',
  'working_directory',
]);

// Only names on this list may be persisted. Unknown names collapse to one bucket.
export const OBSERVED_NAMES = Object.freeze([
  ...new Set([
    ...KNOWN_WHALE_TOOLS,
    'whale_catalog',
    ...KNOWN_QQ_TOOLS,
    ...KNOWN_HOST_TOOLS,
    UNKNOWN_TOOL_NAME,
  ]),
]);

// 已知无法观测或易漏记的工具来源清单（仅静态元数据，绝不包含调用数量推断）。
export const UNOBSERVABLE_TOOL_SOURCES = Object.freeze([
  Object.freeze({
    id: 'host_internal_hooks',
    category: 'host_builtin',
    summary: 'DSH 宿主未公开内部工具执行钩子，仅在 session/event 发出 tool/call 与 tool/result 时间接可见',
  }),
  Object.freeze({
    id: 'nested_subcalls',
    category: 'nested',
    summary: '如 whale_video 内部调用 createVideoReview 读图等嵌套子调用，若未单独埋点则只观测到外层调用',
  }),
  Object.freeze({
    id: 'subagent_child_session',
    category: 'delegated',
    summary: 'b_subagent 派生子会话内的工具调用不在当前会话 surface.nodes 中',
  }),
  Object.freeze({
    id: 'bridge_direct_upstream',
    category: 'bypass',
    summary: 'sendDirectReply、whale-media、handleOwnerDm、shareVideo 直接调用 upstream，不产生工具事件',
  }),
  Object.freeze({
    id: 'external_subprocess',
    category: 'bypass',
    summary: 'whale_draw 调用 gen-image.mjs 以及 ops/inventory 脚本直连 OneBot HTTP :3000，绕过网关观测',
  }),
  Object.freeze({
    id: 'adapter_async_import_race',
    category: 'lifecycle',
    summary: 'dsh-bridge-context/index.js 异步 import tool-observer.mjs，启动早期事件可能早于 observer 就绪',
  }),
  Object.freeze({
    id: 'surface_scan_cap_20000',
    category: 'cap',
    summary: 'tool-observer check() 扫描 surface.nodes 上限为 20000 节点、每回合 1024 调用，超限静默跳过核对',
  }),
  Object.freeze({
    id: 'recent_ring_eviction_256',
    category: 'cap',
    summary: 'bridge.control.recent 内存上限 256 回合，淘汰后若无 hh_turns 回查会丢弃迟到工具事件',
  }),
]);
