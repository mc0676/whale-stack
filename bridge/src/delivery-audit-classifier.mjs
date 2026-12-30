import { stripBoundaryLeakage } from './filters.mjs';

export const LEAK_CATEGORIES = Object.freeze({
  INTROSPECT_LEAK: 'introspect_leak',
  THINK_TAG_LEAK: 'think_tag_leak',
  BOUNDARY_META_LEAK: 'boundary_meta_leak',
  MONOLOGUE_TOOL_LEAK: 'monologue_tool_leak',
  STACK_TRACE_LEAK: 'stack_trace_leak',
  TECH_LOG_LEAK: 'tech_log_leak',
});

// 已知安全固定提示语（来源于 control.mjs、bridge.mjs、whale-media.mjs）
export const SAFE_FIXED_NOTICES = Object.freeze([
  '这次等得有点久，还在等结果。',
  '这次处理已经停止。',
  '这次处理出错了，没能继续。',
  '相机服务未配置。',
  '？有事直接叫我。',
  '咕？没听懂这句。',
  '已下线，静默待机。',
  '已上线，正常运行。',
  '已关闭完全权限，恢复默认工作区沙箱。',
  '已撤销音视频链接，取消未发送的回复。',
  '相机服务暂不可用，请稍后重试。',
  '这句没能回答，请再试一次。',
  '已达问答次数上限。',
  '本次问答未完成，不会自动重试。',
  '相机与语音问答次数已达上限。',
]);

const SAFE_FIXED_SET = new Set(SAFE_FIXED_NOTICES);
const SAFE_PREFIX_RES = [
  /^已为当前对话开启完全权限(?:（[^）]{0,60}）)?。?$/,
  /^已全局下发到所有群：(?:已下线，静默待机。|已上线，正常运行。)/,
  /^状态回传：\n作用域：/,
];

// 内省块：半角/全角、闭合/未闭合/残余
const INTROSPECT_PAIRED_RE = /[<＜]\s*[/／]?\s*内\s*省\s*[>＞]/u;
const INTROSPECT_BROKEN_RE = /[<＜]\s*[/／]?\s*内\s*省(?![\s\S]{0,0})/u;

// 思维标签：闭合/未闭合/残余
const THINK_PAIRED_RE = /<(?:think|thinking|thought)(?:\s[^>]*?)?>[\s\S]*?<\/(?:think|thinking|thought)\s*>/i;
const THINK_TAG_RE = /<\/?(?:think|thinking|thought)(?=$|[\s/>])/i;

// 边界元数据：与 filters.mjs 保持一致，避免仅提及概念时误报
const BOUNDARY_BLOCK_RE = /<user_message(?:\s[^>]*?)?>[\s\S]*?<\/user_message\s*>/i;
const BOUNDARY_META_LINE_RE = /^[ \t]*(?:Time sampled while preparing turn|Browser time zone for this request:|Elapsed since the preceding model-visible message:)/m;

// 自言自语查工具独白与伪工具调用标记
const MONOLOGUE_LEAK_RES = [
  /^(?:我)?(?:不太|有点)?(?:不确定|不知道|不清楚|搞不清|记不清)\s*(?:@?\d{5,}|这[位个人]|TA|他|她)?\s*(?:是谁|是哪位|的QQ|是什么)[\s\S]{0,60}(?:查一下|查一查|查查看|查询|确认一下|先查|翻一下|看看记录|翻翻)/,
  /^需要先?(?:查一下|查一查|查询|确认一下|调一下|调用工具)\s*(?:\d{5,}|是谁|记忆|记录|历史)/,
];
const TOOL_MARKUP_RE = /(?:<\/?tool_call\s*>|<function_calls\s*>|<invoke\s+name\s*=|"tool_name"\s*:|"toolCallId"\s*:)/i;

// 真实堆栈特征（要求多帧或 Error 头 + 路径:行:列，避免误报普通技术讨论）
const JS_STACK_FRAME_RE = /\n[ \t]+at[ \t]+(?:async[ \t]+)?[^\n]+\((?:file:\/\/|\/|[A-Za-z]:\\|node:)[^)\n]+:\d+:\d+\)/g;
const JS_ERROR_HEAD_RE = /\b[A-Za-z]*Error:\s+[^\n]+/;
const PY_TRACEBACK_RE = /Traceback \(most recent call last\):[\s\S]{0,400}\n[ \t]+File "[^"]+", line \d+/;

// 运行时日志与故障信封特征
const TECH_LOG_RES = [
  /^\d{2}:\d{2}:\d{2}\.\d{3}\s+\[(?:DEBUG|INFO|WARN|ERROR)\]\s+/m,
  /^\[(?:whale|health|camera|dry|dsh|onebot|bridge)\](?:\[[^\]]+\])?\s+/m,
  /"status"\s*:\s*"failed"\s*,\s*"retcode"\s*:\s*\d+/,
  /"ok"\s*:\s*false\s*,\s*"error"\s*:\s*"[^"]+"\s*,\s*"stack"\s*:/,
  /(?:SqliteError|ERR_SQLITE_ERROR|UnhandledPromiseRejection)\b[\s\S]{0,120}(?:\n|SELECT |INSERT |UPDATE |PRAGMA |code=)/,
  /(?:ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT|EPERM)\b[^\n]{0,120}(?:\/(?:root|etc|run|srv|var)\/|127\.0\.0\.1:\d+)/,
];

// 技术讨论词汇（仅用于标记 exempt，不作为拦截条件）
const TECH_DISCUSSION_TERM_RE = /\b(?:HTTP\s*[45]\d\d|ETIMEDOUT|ECONNREFUSED|SQLite|TypeError|SyntaxError|ReferenceError|console\.log|retcode|stack\s*trace|traceback)\b|<\/?(?:think|thinking|user_message)>/i;

const INLINE_CODE_TAG_RE = /`([^`\n]{1,64})`/g;

function maskInlineTagMentions(text) {
  let masked = false;
  const out = text.replace(INLINE_CODE_TAG_RE, (full, inner) => {
    // 仅屏蔽行内代码中的单个标签名/简短概念提及；成对块或含内容仍会被检测
    if (/^\s*<\/?(?:think|thinking|thought|user_message|内省)(?:\s*\/?>)?\s*$/i.test(inner)) {
      masked = true;
      return ' ';
    }
    return full;
  });
  return { out, masked };
}

/**
 * In-memory transient risk classifier for outbound text.
 *
 * Strictly returns only category enums and boolean flags — NEVER returns
 * text, snippets, offsets, matches, or hashes.
 */
export function classifyOutboundRisk(text, { chatType = 'other' } = {}) {
  const empty = {
    categories: [],
    safeNotice: false,
    techDiscussionExempt: false,
    riskLevel: 'none',
  };
  if (typeof text !== 'string') return empty;
  const trimmed = text.trim();
  if (!trimmed) return empty;

  if (SAFE_FIXED_SET.has(trimmed) || SAFE_PREFIX_RES.some((re) => re.test(trimmed))) {
    return {
      categories: [],
      safeNotice: true,
      techDiscussionExempt: false,
      riskLevel: 'none',
    };
  }

  const categories = new Set();
  const { out: maskedText, masked: hadInlineTagMention } = maskInlineTagMentions(trimmed);

  // 1. 内省块检测（先查真实标签，行内单个标签反引号提及豁免）
  if (INTROSPECT_PAIRED_RE.test(maskedText) || INTROSPECT_BROKEN_RE.test(maskedText)) {
    categories.add(LEAK_CATEGORIES.INTROSPECT_LEAK);
  }

  // 2. 思维标签检测（成对块无论是否带反引号都检；孤立标签按屏蔽行内概念后检）
  if (THINK_PAIRED_RE.test(trimmed) || THINK_TAG_RE.test(maskedText)) {
    categories.add(LEAK_CATEGORIES.THINK_TAG_LEAK);
  }

  // 3. 边界元数据泄漏（复用 filters.mjs 检测器）
  const hasBoundaryBlock = BOUNDARY_BLOCK_RE.test(trimmed) || BOUNDARY_META_LINE_RE.test(trimmed);
  const boundaryTarget = hasBoundaryBlock ? trimmed : maskedText;
  const boundaryRanges = stripBoundaryLeakage.findHiddenRanges(boundaryTarget);
  if (boundaryRanges.length > 0 || stripBoundaryLeakage.hasResidual(boundaryTarget)) {
    categories.add(LEAK_CATEGORIES.BOUNDARY_META_LEAK);
  }

  // 4. 自言自语查工具独白与伪工具调用标记
  if (
    TOOL_MARKUP_RE.test(trimmed)
    || ((chatType === 'group' || chatType === 'bili' || chatType === 'other')
      && MONOLOGUE_LEAK_RES.some((re) => re.test(trimmed)))
  ) {
    categories.add(LEAK_CATEGORIES.MONOLOGUE_TOOL_LEAK);
  }

  // 5. 堆栈泄漏检测（多帧 JS 堆栈 / Error 头 + 帧 / Python Traceback）
  const jsFrames = trimmed.match(JS_STACK_FRAME_RE);
  const hasJsStack = Array.isArray(jsFrames) && (jsFrames.length >= 2 || (jsFrames.length === 1 && JS_ERROR_HEAD_RE.test(trimmed)));
  if (hasJsStack || PY_TRACEBACK_RE.test(trimmed)) {
    categories.add(LEAK_CATEGORIES.STACK_TRACE_LEAK);
  }

  // 6. 运行时技术日志与内部故障信封检测
  if (TECH_LOG_RES.some((re) => re.test(trimmed))) {
    categories.add(LEAK_CATEGORIES.TECH_LOG_LEAK);
  }

  const list = [...categories];
  const techDiscussionExempt = list.length === 0 && (hadInlineTagMention || TECH_DISCUSSION_TERM_RE.test(trimmed));

  return {
    categories: list,
    safeNotice: false,
    techDiscussionExempt,
    riskLevel: list.length > 0 ? 'high' : 'none',
  };
}
