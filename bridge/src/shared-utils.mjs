import { DEFAULT_VERBS } from './filters.mjs';

// 04:00 CST logical day boundary for conversation continuity & digests.
export function logicalDayKey(tsSec) {
  return Math.floor((Number(tsSec) + 14400) / 86400);
}

export function logicalDayStart(dayKey) {
  return Number(dayKey) * 86400 - 14400;
}

// 00:00 CST natural calendar day boundary for billing/ledgers/calendar views.
export function calendarDayKey(tsSec) {
  return Math.floor((Number(tsSec) + 28800) / 86400);
}

const SLASH_CMD_RE = /^\/(?:new|clear|reset|help|compact|status|[a-z][a-z0-9_-]{1,20})(?:\s|$)/i;

// Legacy and default Chinese/English command tokens recognized in conversation history filtering.
const LEGACY_CMD_TOKENS = [
  '潜水', '下潜', '巡游', '上浮', '漂流', '洄游', '换气', '声呐', '命令',
  '下线', '静默', '上线', '启用', '免打扰', '插话', '随机', '重置', '状态', '帮助', '用法',
  '全权', '放权', '解锁', '完全权限', '收权', '沙箱', '锁回', '限权', '关权', '关闭全权', '全权关闭', '全权关',
];

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildCommandMatcher(cmdCfg = {}) {
  const prefix = String(cmdCfg.prefix || '鲸').trim();
  const verbs = Array.isArray(cmdCfg.verbs) && cmdCfg.verbs.length > 0 ? cmdCfg.verbs : DEFAULT_VERBS;
  const aliasKeys = Object.keys(cmdCfg.aliases ?? {});
  const tokens = [...new Set([...LEGACY_CMD_TOKENS, ...verbs, ...aliasKeys].map((t) => String(t).trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const pattern = tokens.map(escapeRegExp).join('|');
  const prefixes = [...new Set([prefix, '鲸'].filter(Boolean))].map(escapeRegExp).join('|');
  const whaleRe = new RegExp(`^(?:${prefixes})\\s*(?:${pattern})(?:\\s|$)`, 'i');
  return (text) => {
    const t = String(text ?? '').trim();
    return Boolean(t && (SLASH_CMD_RE.test(t) || whaleRe.test(t)));
  };
}

const defaultCommandMatcher = buildCommandMatcher();

export function isCommandText(text, cmdCfg = null) {
  if (!cmdCfg) return defaultCommandMatcher(text);
  return buildCommandMatcher(cmdCfg)(text);
}
