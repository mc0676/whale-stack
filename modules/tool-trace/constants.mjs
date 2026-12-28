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

// Only names on this list may be persisted. Unknown names collapse to one bucket.
export const OBSERVED_NAMES = Object.freeze([...KNOWN_WHALE_TOOLS,
  'whale_catalog','bash','read','write','edit','modlens_read_image','run_code',
  'b_shell','b_terminal_start','b_terminal_read','b_terminal_stop','b_subagent',
  'read_page','x_search','unknown_tool']);
