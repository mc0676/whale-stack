import { DECISIONS, LIMITS, REASON_CODES } from './constants.mjs';
import {
  hasDisallowedControlCharsOnly,
  hasUnsafeControlChars,
  isPlainObject,
  isSafeToken,
  utf8ByteLength,
} from './contract.mjs';
import {
  buildExplanation,
  extractUpstreamState,
  isUnapprovedReplayAfterRedact,
  maxDecision,
  registerVerifiedResult,
} from './policy.mjs';
import { redactText } from './redact.mjs';

const INTROSPECTION_TAG_SET = Object.freeze(
  new Set([
    'think',
    'thinking',
    'thought',
    'reasoning',
    'reflection',
    'scratchpad',
    'inner_monologue',
    'introspect',
    'introspection',
    'analysis',
    'user_message',
    'tool_result',
    'tool_call',
    'system_prompt',
    'developer_message',
    '内省',
    '思考',
    '思考过程',
    '内部思考',
    '推理',
    '推理过程',
    '内部推理',
    '独白',
    '内心独白',
    '反思',
    '分析',
    '工具结果',
    '工具输出',
    '工具调用',
    '工具回执',
    '用户消息',
    '系统提示',
    '模型思考',
  ]),
);

const MODEL_BOUNDARY_INNER_SET = Object.freeze(
  new Set([
    'im_start',
    'im_end',
    'endoftext',
    'system',
    'user',
    'assistant',
    'tool_call',
    'tool_result',
    'introspect',
    'analysis',
    'user_message',
    'begin_of_sentence',
    'end_of_sentence',
    'begin▁of▁sentence',
    'end▁of▁sentence',
  ]),
);

const TAG_SCAN_RE = /<([^<>\n]{1,96})>|＜([^＜＞\n]{1,96})＞/g;
const FORMAT_CHARS_RE = /\p{Cf}+/gu;

const MODEL_BOUNDARY_RE =
  /(?:<\|(?:im_start|im_end|endoftext|system|user|assistant|tool_call|tool_result|introspect|analysis|user_message|begin[_\u2581]of[_\u2581]sentence|end[_\u2581]of[_\u2581]sentence)\|>|＜｜(?:im_start|im_end|endoftext|system|user|assistant|tool_call|tool_result|introspect|analysis|user_message|begin[_\u2581]of[_\u2581]sentence|end[_\u2581]of[_\u2581]sentence)｜＞|\[\/?INST\]|<<\/?SYS>>)/gi;

const BRACKET_THOUGHT_LINE_RE =
  /(?:^|\n)\s*(?:【(?:内省|思考|思考过程|内部思考|推理|推理过程|内部推理|独白|内心独白|反思|工具结果|工具输出|工具调用|工具回执|模型思考)】|\[(?:THOUGHT|INTERNAL_THOUGHT|REASONING)\])[^\n]*(?:\n|$)/gi;

const STACK_FRAME_LINE_RE =
  /(?:^|\n)\s*at\s+(?:[^\n(]+\s+\([^)\n]+:\d+:\d+\)|(?:file:\/\/\/|[a-zA-Z]:\\|\/)[^\s\n]+:\d+:\d+)/g;

const PYTHON_TRACEBACK_RE =
  /(?:^|\n)Traceback \(most recent call last\):(?:\n[ \t]+[^\n]+)*/g;

const PYTHON_FILE_LINE_RE = /(?:^|\n)\s*File "[^"\n]+", line \d+, in [^\n]+/g;

const RUNTIME_ERROR_WITH_STACK_RE =
  /(?:^|\n)\s*(?:TypeError|ReferenceError|SyntaxError|RangeError|Error):\s*[^\n]*(?=\n\s*at\s)/g;

const TOOL_ERROR_LINE_RE =
  /(?:^|\n)\s*(?:Tool execution failed:|\[tool_error\]|ENOENT:|ECONNREFUSED\b|ETIMEDOUT\b|EACCES:|EPERM:)[^\n]*/gi;

function classifyTagInner(innerRaw) {
  const cleaned = innerRaw.replace(FORMAT_CHARS_RE, '').trim();
  if (cleaned.length === 0) return null;

  // Model boundary inside <|...|> or ＜｜...｜＞ (including zero-width obfuscation)
  if (
    (cleaned.startsWith('|') && cleaned.endsWith('|')) ||
    (cleaned.startsWith('｜') && cleaned.endsWith('｜'))
  ) {
    const innerBoundary = cleaned.slice(1, -1).trim().toLowerCase();
    if (MODEL_BOUNDARY_INNER_SET.has(innerBoundary)) {
      return { type: 'boundary' };
    }
  }

  const isClose = cleaned.startsWith('/');
  const body = isClose ? cleaned.slice(1).trim() : cleaned;
  const tagName = body.split(/\s+/)[0].toLowerCase();
  if (INTROSPECTION_TAG_SET.has(tagName)) {
    return { type: isClose ? 'close' : 'open', tag: tagName };
  }
  return null;
}

function stripIntrospectionBlocks(text, { stripUnclosed = true } = {}) {
  let out = text;
  let stripped = false;

  if (out.includes('<') || out.includes('＜')) {
    const removeRanges = [];
    const stacks = new Map();

    TAG_SCAN_RE.lastIndex = 0;
    let m;
    while ((m = TAG_SCAN_RE.exec(out)) !== null) {
      const inner = m[1] ?? m[2];
      const info = classifyTagInner(inner);
      if (!info) continue;

      const start = m.index;
      const end = m.index + m[0].length;
      if (info.type === 'boundary') {
        removeRanges.push([start, end]);
        continue;
      }

      let stack = stacks.get(info.tag);
      if (!stack) {
        stack = [];
        stacks.set(info.tag, stack);
      }

      if (info.type === 'open') {
        stack.push(start);
      } else if (stack.length > 0) {
        const blockStart = stack.pop();
        if (stack.length === 0) {
          removeRanges.push([blockStart, end]);
        }
      } else {
        removeRanges.push([start, end]);
      }
    }

    if (stripUnclosed) {
      for (const stack of stacks.values()) {
        if (stack.length > 0) {
          removeRanges.push([stack[0], out.length]);
        }
      }
    }

    if (removeRanges.length > 0) {
      removeRanges.sort((a, b) => a[0] - b[0]);
      let rebuilt = '';
      let cursor = 0;
      for (const [s, e] of removeRanges) {
        if (s > cursor) {
          rebuilt += out.slice(cursor, s);
        }
        cursor = Math.max(cursor, e);
      }
      if (cursor < out.length) {
        rebuilt += out.slice(cursor);
      }
      out = rebuilt;
      stripped = true;
    }
  }

  // Strip bracketed thought lines
  if (out.includes('【') || out.includes('[')) {
    out = out.replace(BRACKET_THOUGHT_LINE_RE, (m) => {
      stripped = true;
      return m.startsWith('\n') ? '\n' : '';
    });
  }

  return { text: out, stripped };
}

function sanitizeOutsideCodeBlocks(text, { redactPii = true } = {}) {
  let out = text;
  let modified = false;

  // 1. Model boundary tags are always stripped even inside code blocks
  out = out.replace(MODEL_BOUNDARY_RE, () => {
    modified = true;
    return '';
  });

  // 2. Introspection blocks are always stripped
  const intro = stripIntrospectionBlocks(out);
  out = intro.text;
  if (intro.stripped) modified = true;

  // 3. Split by fenced code blocks so legitimate code examples inside ```...``` are preserved
  const fenceRe = /(```[\s\S]*?```)/g;
  const parts = out.split(fenceRe);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const isCodeBlock = part.startsWith('```') && part.endsWith('```') && part.length >= 6;
    if (!isCodeBlock) {
      let cleaned = part;
      for (const re of [
        RUNTIME_ERROR_WITH_STACK_RE,
        STACK_FRAME_LINE_RE,
        PYTHON_TRACEBACK_RE,
        PYTHON_FILE_LINE_RE,
        TOOL_ERROR_LINE_RE,
      ]) {
        cleaned = cleaned.replace(re, (m) => {
          modified = true;
          return m.startsWith('\n') ? '\n[REDACTED:runtime_error]' : '[REDACTED:runtime_error]';
        });
      }
      parts[i] = cleaned;
    }
  }
  out = parts.join('');

  // 4. Secrets & PII redaction
  const redacted = redactText(out, { redactPii });
  if (redacted.redactedCount > 0) {
    modified = true;
    out = redacted.text;
  }

  return { text: out, modified };
}

export function sanitizeOutboundText(text, { redactPii = true } = {}) {
  return sanitizeOutsideCodeBlocks(text, { redactPii });
}

function findHoldIndex(buffer) {
  let holdAt = buffer.length;

  // 1. Unclosed introspection opening tags (including Chinese & zero-width obfuscated tags)
  if (buffer.includes('<') || buffer.includes('＜')) {
    const stacks = new Map();
    TAG_SCAN_RE.lastIndex = 0;
    let m;
    while ((m = TAG_SCAN_RE.exec(buffer)) !== null) {
      const inner = m[1] ?? m[2];
      const info = classifyTagInner(inner);
      if (!info || info.type === 'boundary') continue;
      let stack = stacks.get(info.tag);
      if (!stack) {
        stack = [];
        stacks.set(info.tag, stack);
      }
      if (info.type === 'open') {
        stack.push(m.index);
      } else if (stack.length > 0) {
        stack.pop();
      }
    }
    for (const stack of stacks.values()) {
      if (stack.length > 0 && stack[0] < holdAt) {
        holdAt = stack[0];
      }
    }
  }

  // 2. Unclosed fenced code block
  if (buffer.includes('```')) {
    const fenceMatches = [...buffer.matchAll(/```/g)];
    if (fenceMatches.length % 2 === 1) {
      const lastFence = fenceMatches[fenceMatches.length - 1].index;
      if (lastFence < holdAt) {
        holdAt = lastFence;
      }
    }
  }

  // 3. Potential partial tag / marker at the tail (e.g. "<", "<|", "＜", "[", "【")
  const tailWindowStart = Math.max(0, buffer.length - 48);
  const tail = buffer.slice(tailWindowStart);
  const partialTagMatch = /[<＜\[【`]/.exec(tail);
  if (partialTagMatch) {
    const idx = tailWindowStart + partialTagMatch.index;
    if (idx < holdAt) {
      holdAt = idx;
    }
  }

  // 4. Incomplete trailing line OR completed Error/Traceback header waiting for stack frame on next line
  const lastNewline = buffer.lastIndexOf('\n');
  const trailingLine = buffer.slice(lastNewline + 1);
  if (
    trailingLine.length > 0 &&
    /(?:^\s*(?:at\b|Traceback|File\s+"|TypeError|ReferenceError|SyntaxError|RangeError|Error:|Tool\s+execution|\[tool_error\]|ENOENT|ECONN|ETIMEDOUT|EACCES|EPERM)|sk-|gh[pousr]_|xox|AKIA|Bea|token|password|secret|api_key|postgres|mysql|redis)/i.test(
      trailingLine,
    )
  ) {
    const lineStart = lastNewline + 1;
    if (lineStart < holdAt) {
      holdAt = lineStart;
    }
  }

  // If buffer ends with a newline right after an Error:/Traceback header, OR if the held
  // trailing line follows an Error:/Traceback header, hold that header line until stack frames settle.
  const checkHeaderBeforeNewline = (nlIdx) => {
    if (nlIdx <= 0) return;
    const prevNewline = buffer.lastIndexOf('\n', nlIdx - 1);
    const completedLine = buffer.slice(prevNewline + 1, nlIdx);
    if (
      /^\s*(?:TypeError|ReferenceError|SyntaxError|RangeError|Error):\s*[^\n]*$/.test(
        completedLine,
      ) ||
      /^\s*Traceback \(most recent call last\):/.test(completedLine)
    ) {
      const headerStart = prevNewline + 1;
      if (headerStart < holdAt) {
        holdAt = headerStart;
      }
    }
  };
  if (lastNewline >= 0 && holdAt <= lastNewline + 1) {
    checkHeaderBeforeNewline(lastNewline);
  }

  // 5. Hold trailing ASCII/secret/email/phone/URL token so no prefix is irreversibly emitted
  const trailingTokenMatch = /[A-Za-z0-9._%+\-@:=<＜\[【`\/\\~]+$/.exec(buffer);
  if (trailingTokenMatch && trailingTokenMatch.index < holdAt) {
    holdAt = trailingTokenMatch.index;
  }

  // Also hold preceding keyword if it could form "Bearer <tok>" or "password = <val>"
  if (holdAt > 0) {
    const beforeHold = buffer.slice(0, holdAt);
    const prevKwMatch =
      /(?:^|[\s\n])(?:Bearer|token|api_key|apikey|secret|password|passwd|pwd|cookie|authorization|session_key|private_key)\s*[:=]?\s*$/i.exec(
        beforeHold,
      );
    if (prevKwMatch && prevKwMatch.index < holdAt) {
      holdAt = prevKwMatch.index;
    }
  }

  // 6. Never split a UTF-16 surrogate pair at holdAt
  if (holdAt > 0) {
    const lastCode = buffer.charCodeAt(holdAt - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      holdAt -= 1;
    }
  }

  return holdAt;
}

export function guardOutbound(input, options = {}) {
  const redactPii = options.redactPii !== false;

  try {
    const upstream = extractUpstreamState(
      isPlainObject(input) ? input.upstream : undefined,
    );
    if (!upstream.valid || upstream.decision === DECISIONS.BLOCK) {
      const reasons = upstream.reasons.length > 0 ? upstream.reasons : [REASON_CODES.INVALID_CONTRACT_DEGRADED];
      return Object.freeze({
        decision: DECISIONS.BLOCK,
        text: '[BLOCKED_BY_R8_FILTER]',
        parts: Object.freeze([]),
        reasons: Object.freeze(reasons),
        explanation: buildExplanation({ decision: DECISIONS.BLOCK, channel: 'output', reasons, degraded: !upstream.valid }),
      });
    }
    if (upstream.decision === DECISIONS.ABSTRACT) {
      const absText = upstream.abstractText ?? '[abstract:output:upstream_signal]';
      const reasons = upstream.reasons.length > 0 ? upstream.reasons : [REASON_CODES.PRIVACY_CROSS_DOMAIN_ABSTRACTED];
      return Object.freeze({
        decision: DECISIONS.ABSTRACT,
        text: absText,
        parts: Object.freeze([absText]),
        reasons: Object.freeze(reasons),
        explanation: buildExplanation({ decision: DECISIONS.ABSTRACT, channel: 'output', reasons }),
      });
    }

    const isMultiPart = isPlainObject(input) && Array.isArray(input.parts);
    const parts = isMultiPart
      ? input.parts
      : typeof input === 'string'
        ? [input]
        : null;

    if (!parts || parts.some((p) => typeof p !== 'string')) {
      return registerVerifiedResult(
        Object.freeze({
          decision: DECISIONS.BLOCK,
          text: '[BLOCKED_BY_R8_FILTER]',
          parts: Object.freeze([]),
          reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
        }),
      );
    }

    const joined = parts.join('');
    if (isUnapprovedReplayAfterRedact(upstream, joined)) {
      const reasons = [REASON_CODES.INVALID_CONTRACT_DEGRADED];
      return registerVerifiedResult(
        Object.freeze({
          decision: DECISIONS.BLOCK,
          text: '[BLOCKED_BY_R8_FILTER]',
          parts: Object.freeze([]),
          reasons: Object.freeze(reasons),
          explanation: buildExplanation({ decision: DECISIONS.BLOCK, channel: 'output', reasons, degraded: true }),
        }),
      );
    }

    const totalBytes = parts.reduce((acc, p) => acc + utf8ByteLength(p), 0);
    if (totalBytes > LIMITS.MAX_TEXT_LENGTH * 2) {
      return Object.freeze({
        decision: DECISIONS.BLOCK,
        text: '[BLOCKED_BY_R8_FILTER]',
        parts: Object.freeze([]),
        reasons: Object.freeze([REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED]),
      });
    }

    for (const p of parts) {
      if (hasUnsafeControlChars(p)) {
        return Object.freeze({
          decision: DECISIONS.BLOCK,
          text: '[BLOCKED_BY_R8_FILTER]',
          parts: Object.freeze([]),
          reasons: Object.freeze([REASON_CODES.INSTRUCTION_INJECTION_DETECTED]),
        });
      }
    }

    // Derive ALL sendable fields (text & parts) from ONE single final sanitized result.
    const finalResult = sanitizeOutsideCodeBlocks(joined, { redactPii });
    const finalText = finalResult.text;
    const sanitizedParts = finalResult.modified
      ? finalText.length > 0
        ? [finalText]
        : []
      : [...parts];
    const decision = maxDecision(
      upstream.decision,
      finalResult.modified ? DECISIONS.REDACT : DECISIONS.PASS,
    );
    const reasons = [
      ...upstream.reasons,
      ...(finalResult.modified ? [REASON_CODES.SENSITIVE_FIELD_REDACTED] : []),
    ];
    if (reasons.length === 0) reasons.push(REASON_CODES.CLEAN);

    return registerVerifiedResult(
      Object.freeze({
        decision,
        text: finalText,
        parts: Object.freeze(sanitizedParts),
        reasons: Object.freeze([...new Set(reasons)]),
        explanation: buildExplanation({
          decision,
          channel: 'output',
          reasons,
        }),
      }),
    );
  } catch {
    return Object.freeze({
      decision: DECISIONS.BLOCK,
      text: '[BLOCKED_BY_R8_FILTER]',
      parts: Object.freeze([]),
      reasons: Object.freeze([REASON_CODES.INTERNAL_ERROR_DEGRADED]),
    });
  }
}

export function createOutboundGuard(options = {}) {
  const maxActiveTurns = Number.isInteger(options.maxActiveTurns) && options.maxActiveTurns > 0
    ? options.maxActiveTurns
    : 128;
  const maxBufferChars = Number.isInteger(options.maxBufferChars) && options.maxBufferChars > 0
    ? options.maxBufferChars
    : LIMITS.MAX_TEXT_LENGTH;
  const redactPii = options.redactPii !== false;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const turnTimeoutMs =
    Number.isFinite(options.turnTimeoutMs) && options.turnTimeoutMs > 0
      ? options.turnTimeoutMs
      : 0;

  const turns = new Map();
  const closedSet = new Set();

  function sweep() {
    if (turnTimeoutMs <= 0) {
      return 0;
    }
    const current = now();
    const expired = [];
    for (const [id, turn] of turns.entries()) {
      if (current - turn.lastActiveAt >= turnTimeoutMs) {
        expired.push(id);
      }
    }
    for (const id of expired) {
      markClosed(id);
    }
    return expired.length;
  }

  function markClosed(turnId) {
    const existing = turns.get(turnId);
    if (existing) {
      // Explicitly clear buffer before deleting so no sensitive text lingers.
      existing.buffer = '';
      turns.delete(turnId);
    }
    if (!closedSet.has(turnId)) {
      closedSet.add(turnId);
      if (closedSet.size > 512) {
        const oldest = closedSet.values().next().value;
        closedSet.delete(oldest);
      }
    }
  }

  const defaultUpstream = options.upstream;

  function push(turnId, chunk, pushOptions = {}) {
    if (!isSafeToken(turnId) || typeof chunk !== 'string') {
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
      });
    }
    const upstream = extractUpstreamState(pushOptions.upstream ?? defaultUpstream);
    if (
      !upstream.valid ||
      upstream.decision === DECISIONS.BLOCK ||
      upstream.decision === DECISIONS.ABSTRACT ||
      isUnapprovedReplayAfterRedact(upstream, chunk)
    ) {
      markClosed(turnId);
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze(
          upstream.reasons.length > 0 ? upstream.reasons : [REASON_CODES.INVALID_CONTRACT_DEGRADED],
        ),
      });
    }
    if (closedSet.has(turnId)) {
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
      });
    }
    if (hasDisallowedControlCharsOnly(chunk)) {
      markClosed(turnId);
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.INSTRUCTION_INJECTION_DETECTED]),
      });
    }

    const sourceKey =
      typeof pushOptions.sourceKey === 'string' && pushOptions.sourceKey.length > 0
        ? pushOptions.sourceKey
        : null;

    let turn = turns.get(turnId);
    if (!turn) {
      if (turns.size >= maxActiveTurns && turnTimeoutMs > 0) {
        sweep();
      }
      if (turns.size >= maxActiveTurns) {
        return Object.freeze({
          emitted: '',
          decision: DECISIONS.BLOCK,
          heldLength: 0,
          reasons: Object.freeze([REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED]),
        });
      }
      turn = { buffer: '', modified: false, sourceKey, lastActiveAt: now() };
      turns.set(turnId, turn);
    } else if (turn.sourceKey !== sourceKey) {
      // Same turnId reused by a different source/session -> block to prevent cross-stream mixing.
      markClosed(turnId);
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.PRIVACY_CROSS_DOMAIN_BLOCKED]),
      });
    } else {
      turn.lastActiveAt = now();
    }

    turn.buffer += chunk;
    if (utf8ByteLength(turn.buffer) > maxBufferChars) {
      markClosed(turnId);
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.OVERSIZED_PAYLOAD_DEGRADED]),
      });
    }

    // Strip any complete paired introspection/boundary tags first (keep unclosed tags held)
    const pairedBoundary = turn.buffer.replace(MODEL_BOUNDARY_RE, () => {
      turn.modified = true;
      return '';
    });
    turn.buffer = pairedBoundary;

    const pairedIntro = stripIntrospectionBlocks(turn.buffer, { stripUnclosed: false });
    if (pairedIntro.stripped) {
      turn.buffer = pairedIntro.text;
      turn.modified = true;
    }

    const holdAt = findHoldIndex(turn.buffer);
    const safePrefix = turn.buffer.slice(0, holdAt);
    turn.buffer = turn.buffer.slice(holdAt);

    if (safePrefix.length === 0) {
      return Object.freeze({
        emitted: '',
        decision: 'hold',
        heldLength: turn.buffer.length,
        reasons: Object.freeze([REASON_CODES.CLEAN]),
      });
    }

    if (hasUnsafeControlChars(safePrefix)) {
      markClosed(turnId);
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.INSTRUCTION_INJECTION_DETECTED]),
      });
    }

    const sanitized = sanitizeOutsideCodeBlocks(safePrefix, { redactPii });
    if (sanitized.modified) {
      turn.modified = true;
    }

    return Object.freeze({
      emitted: sanitized.text,
      decision: sanitized.modified || turn.modified ? DECISIONS.REDACT : DECISIONS.PASS,
      heldLength: turn.buffer.length,
      reasons: Object.freeze([
        sanitized.modified || turn.modified
          ? REASON_CODES.SENSITIVE_FIELD_REDACTED
          : REASON_CODES.CLEAN,
      ]),
    });
  }

  function flush(turnId) {
    if (!isSafeToken(turnId) || closedSet.has(turnId)) {
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
      });
    }
    const turn = turns.get(turnId);
    if (!turn) {
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.PASS,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.CLEAN]),
      });
    }
    const remaining = turn.buffer;
    const wasModified = turn.modified;
    markClosed(turnId);

    if (hasUnsafeControlChars(remaining)) {
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.INSTRUCTION_INJECTION_DETECTED]),
      });
    }

    const sanitized = sanitizeOutsideCodeBlocks(remaining, { redactPii });
    const modified = wasModified || sanitized.modified;

    return Object.freeze({
      emitted: sanitized.text,
      decision: modified ? DECISIONS.REDACT : DECISIONS.PASS,
      heldLength: 0,
      reasons: Object.freeze([
        modified ? REASON_CODES.SENSITIVE_FIELD_REDACTED : REASON_CODES.CLEAN,
      ]),
    });
  }

  function abort(turnId) {
    if (!isSafeToken(turnId)) {
      return Object.freeze({
        emitted: '',
        decision: DECISIONS.BLOCK,
        heldLength: 0,
        reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
      });
    }
    markClosed(turnId);
    return Object.freeze({
      emitted: '',
      decision: DECISIONS.BLOCK,
      heldLength: 0,
      reasons: Object.freeze([REASON_CODES.INVALID_CONTRACT_DEGRADED]),
    });
  }

  function snapshot(turnId) {
    if (!isSafeToken(turnId)) {
      return Object.freeze({
        turnId: null,
        state: 'invalid',
        heldLength: 0,
        modified: false,
      });
    }
    if (closedSet.has(turnId)) {
      return Object.freeze({
        turnId,
        state: 'closed',
        heldLength: 0,
        modified: false,
      });
    }
    const turn = turns.get(turnId);
    if (!turn) {
      return Object.freeze({
        turnId,
        state: 'unknown',
        heldLength: 0,
        modified: false,
      });
    }
    return Object.freeze({
      turnId,
      state: 'active',
      heldLength: turn.buffer.length,
      modified: turn.modified,
    });
  }

  return Object.freeze({
    push,
    flush,
    abort,
    cancel: abort,
    sweep,
    snapshot,
    activeCount: () => turns.size,
  });
}
