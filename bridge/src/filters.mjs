export const DEFAULT_VERBS = ['dive', 'cruise', 'drift', 'toggle', 'reset', 'sonar', 'help', 'full', 'sandbox'];

export function sanitizeNick(nickname) {
  const raw = String(nickname ?? '');
  const printable = raw.replace(/[\u0000-\u001f\u007f-\u009f<>&"']/g, '');
  const collapsed = printable.replace(/\s+/g, ' ').trim();
  const chars = [...collapsed];
  return chars.length <= 32 ? collapsed : chars.slice(0, 32).join('');
}

export function extractSegments(msg) {
  if (Array.isArray(msg?.message)) return msg.message;
  const raw = typeof msg?.raw_message === 'string'
    ? msg.raw_message
    : typeof msg?.message === 'string'
      ? msg.message
      : '';
  if (!raw) return [];
  const segs = [];
  const re = /\[CQ:([a-z]+),([^\]]*)\]/g;
  let last = 0;
  for (const m of raw.matchAll(re)) {
    if (m.index > last) segs.push({ type: 'text', data: { text: raw.slice(last, m.index) } });
    const data = {};
    for (const pair of m[2].split(',')) {
      const eq = pair.indexOf('=');
      if (eq > 0) data[pair.slice(0, eq)] = cqUnescape(pair.slice(eq + 1));
    }
    segs.push({ type: m[1], data });
    last = m.index + m[0].length;
  }
  if (last < raw.length) segs.push({ type: 'text', data: { text: raw.slice(last) } });
  return segs;
}

export function cqUnescape(v) {
  return String(v ?? '')
    .replaceAll('&#91;', '[')
    .replaceAll('&#93;', ']')
    .replaceAll('&#44;', ',')
    .replaceAll('&amp;', '&');
}

// Only render a short allowlisted label. Never pass card payloads, URLs or sender fields through.
export function cardLabel(value) {
  if(typeof value!=='string')return ''
  return value.replace(/[\u0000-\u001f]/g,' ').replace(/https?:\/\/\S+/gi,'').replace(/[<>]/g,'').trim().slice(0,96)
}
export function cardTitle(d) {
  if(typeof d.data!=='string'||d.data.length>32768)return ''
  try {
    const card=JSON.parse(d.data)
    const title=cardLabel(card?.meta?.detail_1?.title)||cardLabel(card?.meta?.news?.title)||
      cardLabel(card?.meta?.music?.title)||cardLabel(card?.prompt)
    const desc=cardLabel(card?.meta?.detail_1?.desc)||cardLabel(card?.meta?.news?.desc)||
      cardLabel(card?.meta?.music?.desc)
    if(title && desc && !title.includes(desc) && !desc.includes(title)) return `${title} · ${desc}`.slice(0,96).trim()
    return title || desc || ''
  } catch {return ''}
}
export function summarizeSegments(msg, { maxLen = 180, richMedia = false } = {}) {
  const segs = extractSegments(msg);
  const parts = [];
  for (const s of segs) {
    if (!s || !s.type) continue;
    switch (s.type) {
      case 'text':
        if (s.data?.text) parts.push(s.data.text);
        break;
      case 'image':
        parts.push(String(s.data?.sub_type ?? '') === '1' ? '[表情包]' : '[图片]');
        break;
      case 'record':
        parts.push('[语音]');
        break;
      case 'video':
        parts.push('[视频]');
        break;
      case 'file':
        parts.push(s.data?.name || s.data?.file ? `[文件:${s.data.name || s.data.file}]` : '[文件]');
        break;
      case 'face':
        parts.push('[表情]');
        break;
      case 'at':
        if (/https?:\/\/\S+$/i.test(parts.at(-1) ?? '')) parts.push(' ');
        parts.push(String(s.data?.qq) === 'all' ? '@全体成员' : `@${s.data?.qq ?? ''}`);
        break;
      case 'reply':
        parts.push('[引用]');
        break;
      case 'forward':
        parts.push('[合并转发]');
        break;
      case 'node':
        if(!richMedia){parts.push('[node]');break}
        parts.push('[合并转发]');
        break;
      case 'mface':
      case 'marketface':
        if(!richMedia){parts.push('['+s.type+']');break}
        parts.push('[表情包]');
        break;
      case 'json':
      case 'xml':
      case 'share':
      case 'music':
      case 'location':
      case 'contact': {
        if(!richMedia){parts.push(['json','xml'].includes(s.type)?'[卡片]':'['+s.type+']');break}
        const title=s.type==='json'?cardTitle(s.data??{}):cardLabel(s.data?.title);
        parts.push('[卡片]'+(title?' '+title:''));
        break;
      }
      default:
        parts.push(`[${s.type}]`);
        break;
    }
  }
  const full = parts.join('').replace(/\s+/g, ' ').trim();
  if (!maxLen || full.length <= maxLen) return { full, summary: full };
  return { full, summary: full.slice(0, maxLen).trimEnd() + '…' };
}

export function plainTextOnly(msg) {
  const segs = extractSegments(msg);
  return segs
    .filter((s) => s?.type === 'text')
    .map((s) => String(s.data?.text ?? ''))
    .join('')
    .trim();
}

export function isPlainShortMessage(msg) {
  const segs = extractSegments(msg);
  if (segs.length === 0) return false;
  return segs.every((s) => s?.type === 'text');
}

/**
 * Parse both prefix-style commands (`! 下线`, `! 下线 附加内容`) and slash commands (`/new`, `/compact`).
 */
export function parseCommand(text, cmdCfg = {}, botQQ = '') {
  const prefix = cmdCfg.prefix ?? '!';
  const verbs = Array.isArray(cmdCfg.verbs) && cmdCfg.verbs.length > 0 ? cmdCfg.verbs : DEFAULT_VERBS;
  const aliases = cmdCfg.aliases ?? {};
  const raw = String(text ?? '')
    .replace(botQQ ? new RegExp(`^@${botQQ}\\s*`) : /^@\d+\s*/, '')
    .trim();
  if (!raw) return undefined;

  const lines = raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  for (const line of lines) {
    if (prefix && line.startsWith(prefix)) {
      const afterPrefix = line.slice(prefix.length);
      // Require whitespace or punctuation separator after prefix; bare prefix wakes AI instead
      if (/^[\s:：,，　]+/.test(afterPrefix)) {
        const rest = afterPrefix.replace(/^[\s:：,，　]+/, '');
        if (!rest) continue;
        const allKeys = [...verbs, ...Object.keys(aliases)].sort((a, b) => b.length - a.length);
        const hit = allKeys.find((v) => rest.toLowerCase().startsWith(v.toLowerCase()));
        if (hit !== undefined) {
          const canonical = aliases[hit] ?? aliases[hit.toLowerCase()] ?? hit;
          return {
            kind: 'whale',
            verb: canonical,
            rawVerb: hit,
            arg: rest.slice(hit.length).trim(),
          };
        }
        // Only treat an exact 2-char token after "prefix + space" as an unknown command attempt;
        // longer phrases like "! 早上好" fall through as normal wake-word speech.
        if (/^\S{2}$/.test(rest)) {
          return { kind: 'whale', verb: '__unknown__', rawVerb: rest, arg: rest };
        }
      } else if (afterPrefix) {
        const allKeys = [...verbs, ...Object.keys(aliases)].sort((a, b) => b.length - a.length);
        const hit = allKeys.find((v) => {
          if (!afterPrefix.toLowerCase().startsWith(v.toLowerCase())) return false;
          const rem = afterPrefix.slice(v.length);
          return /^(?:$|[\s:：,，　]+)/.test(rem);
        });
        if (hit !== undefined) {
          const canonical = aliases[hit] ?? aliases[hit.toLowerCase()] ?? hit;
          const rem = afterPrefix.slice(hit.length);
          return {
            kind: 'whale',
            verb: canonical,
            rawVerb: hit,
            arg: rem.replace(/^[\s:：,，　]+/, '').trim(),
          };
        }
      }
    }
    if (prefix && (line === `/${prefix}` || line.startsWith(`/${prefix} `))) {
      const rest = line.slice(prefix.length + 1).trim();
      if (!rest) return { kind: 'whale', verb: 'sonar', rawVerb: '', arg: '' };
      const allKeys = [...verbs, ...Object.keys(aliases)].sort((a, b) => b.length - a.length);
      const hit = allKeys.find((v) => rest.toLowerCase().startsWith(v.toLowerCase()));
      if (hit !== undefined) {
        const canonical = aliases[hit] ?? aliases[hit.toLowerCase()] ?? hit;
        return { kind: 'whale', verb: canonical, rawVerb: hit, arg: rest.slice(hit.length).trim() };
      }
      return { kind: 'whale', verb: '__unknown__', rawVerb: rest.split(/\s+/, 1)[0], arg: rest };
    }
  }

  for (const line of lines) {
    const m = line.match(/^(\/[A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/);
    if (m) {
      return {
        kind: 'slash',
        name: m[1].slice(1).toLowerCase(),
        rawCmd: m[1],
        arg: (m[2] ?? '').trim(),
      };
    }
  }
  return undefined;
}

export function detectAt(msg, botQQ, atAllCounts = false) {
  const segs = extractSegments(msg);
  const bot = String(botQQ ?? '');
  if (!bot) return false;
  return segs.some(
    (s) => s?.type === 'at' && (String(s.data?.qq) === bot || (atAllCounts && String(s.data?.qq) === 'all'))
  );
}

export function extractReplyId(msg) {
  const segs = extractSegments(msg);
  const r = segs.find((s) => s?.type === 'reply' && s.data?.id !== undefined);
  return r ? String(r.data.id) : undefined;
}

export function evaluateTrigger(msg, ctx) {
  const {
    botQQ = '',
    groupMode = { at: true, keyword: true, random: true },
    triggerCfg = {},
    isAdmin = false,
    replyAuthorId = undefined,
    canRandomPoke = false,
    random = Math.random,
  } = ctx;

  const segs = extractSegments(msg);
  const userId = String(msg?.user_id ?? '');
  const nick = String(msg?.sender?.card || msg?.sender?.nickname || '');
  const text = plainTextOnly(msg);
  const raw = String(msg?.raw_message ?? '');

  // 1. Explicit @
  const explicitAt =
    groupMode.at !== false &&
    triggerCfg.at !== false &&
    detectAt(msg, botQQ, triggerCfg.atAll === true);
  if (explicitAt) {
    return { triggered: true, explicitMention: true, reason: 'at', flags: [] };
  }

  // 2. Reply trigger
  const replyId = extractReplyId(msg);
  if (replyId && groupMode.at !== false && triggerCfg.reply !== false) {
    if (triggerCfg.replyVerifyBotAuthor === true) {
      if (replyAuthorId !== undefined && String(replyAuthorId) === String(botQQ)) {
        return { triggered: true, explicitMention: true, reason: 'reply_bot', flags: [] };
      }
    } else {
      return { triggered: true, explicitMention: true, reason: 'reply', flags: [] };
    }
  }

  // 3. Only configured IDs suppress keyword wake. A display name is not identity.
  const skipIds = triggerCfg.wakeSkipUserIds ?? [];
  const skipPatterns = triggerCfg.wakeSkipNickPatterns ?? [];
  const nickHint = skipPatterns.some(p => p && nick.includes(p));
  const wakeSkipped = skipIds.some(id => String(id) === userId);

  // 4. Keyword wake (only when groupMode.keyword !== false and not skipped)
  if (!wakeSkipped && groupMode.keyword !== false) {
    const kws = triggerCfg.keywords ?? [];
    const mode = triggerCfg.keywordMatch === 'startsWith' ? 'startsWith' : 'includes';
    const needle = text.trim().toLowerCase();
    for (const k of kws) {
      const kw = String(k ?? '').trim().toLowerCase();
      if (!kw) continue;
      const matched = mode === 'startsWith' ? needle.startsWith(kw) : needle.includes(kw);
      if (matched) {
        return { triggered: true, explicitMention: false, reason: `keyword:${k}`, flags: ['keyword_wake'] };
      }
    }

    // 5. Admin ID mention wake (e.g., admin writing target QQ ID in message, digit-boundary matched)
    if (isAdmin) {
      for (const id of triggerCfg.adminMentionIds ?? []) {
        if (!id) continue;
        const re = new RegExp(`(?:^|\\D)${escapeRegExp(id)}(?:\\D|$)`);
        const rawNoJson = raw.replace(/\[CQ:json,[^\]]*\]/g, '');
        if (re.test(text) || re.test(rawNoJson)) {
          return { triggered: true, explicitMention: false, reason: 'admin_id_wake', flags: ['admin_id_wake'] };
        }
      }
    }
  }

  // 6. Random poke (only when groupMode.random !== false and caller passes cooldown/roll)
  // Apply a soft 1/2 factor only to an already eligible unsolicited poke.
  if (!wakeSkipped && groupMode.random !== false && canRandomPoke && (!nickHint || random() < 0.5)) {
    return { triggered: true, explicitMention: false, reason: 'random_poke', flags: ['random_poke'], randomPoke: true };
  }

  return { triggered: false, explicitMention: false, reason: undefined, flags: [], wakeSkipped };
}

export function deriveSceneTag(chatType, isAdmin, reason = '') {
  if (chatType === 'private') {
    return isAdmin ? 'private-owner' : 'private-stranger';
  }
  if (reason === 'at' || reason === 'reply' || reason === 'reply_bot') return 'group-at';
  if (reason === 'random_poke' || reason === 'wake_gate') return 'group-random';
  if (reason === 'admin_slash_cmd') return 'admin-command';
  return 'group-keyword'; // keyword:*, admin_id_wake, probe_bait_rewrite
}

export function checkProbeBait(text, { isAdmin = false, triggered = false, cfg = {} } = {}) {
  if (isAdmin || triggered) return false;
  const trimmed = String(text ?? '').trim();
  const first = trimmed.split(/\s+/, 1)[0] ?? '';
  if (!/^[/#][A-Za-z][A-Za-z0-9_-]{0,20}$/.test(first)) return false;
  const cmdName = first.slice(1).toLowerCase();
  const ignore = new Set((cfg.ignoreCommands ?? ['help']).map((s) => String(s).toLowerCase()));
  return !ignore.has(cmdName);
}

export class RepeatDetector {
  constructor(opts = {}) {
    this.maxLen = opts.maxLen ?? 40;
    this.windowMs = opts.windowMs ?? 30_000;
    this.cooldownMs = opts.cooldownMs ?? 15_000;
    this.muteTtlMs = opts.muteTtlMs ?? 600_000;
    this.minSenders = Math.max(2, Number(opts.minSenders) || 3);
    this.watch = new Map();
    this.echoAt = new Map();
    this.muted = new Map();
  }

  check(gid, uid, msg, isDiving, now = Date.now()) {
    if (isDiving) return { hit: false, reason: 'diving' };
    if (!isPlainShortMessage(msg)) return { hit: false, reason: 'not_plain' };
    const text = plainTextOnly(msg);
    if (text.length < 1 || text.length > this.maxLen || /[\[\]<>]/.test(text)) {
      return { hit: false, reason: 'length_or_bracket' };
    }

    const muted = this.muted.get(gid);
    if (muted) {
      if (muted.text === text && now - muted.at <= this.muteTtlMs) {
        return { hit: false, mutedDrop: true, text };
      }
      this.muted.delete(gid);
    }

    const list = this.watch.get(gid) ?? [];
    list.push({ text, uid: String(uid), at: now });
    while (list.length > 10) list.shift();
    this.watch.set(gid, list);
    if (this.watch.size > 300) this.watch.delete(this.watch.keys().next().value);

    const distinctSenders = new Set(
      list.filter((x) => x.text === text && now - x.at < this.windowMs).map((x) => x.uid)
    );
    const lastEcho = this.echoAt.get(gid);
    const cooldownOk = lastEcho === undefined || now - lastEcho > this.cooldownMs;
    if (distinctSenders.size >= this.minSenders && cooldownOk) {
      this.echoAt.set(gid, now);
      this.watch.set(gid, []);
      this.muted.set(gid, { text, at: now });
      if (this.muted.size > 300) this.muted.delete(this.muted.keys().next().value);
      return { hit: true, text };
    }

    return { hit: false };
  }
}

export function stripBoundaryLeakage(text) {
  if (typeof text !== 'string' || !text) return text;
  let base = text
    .replace(/^[ \t]*(?:user|assistant|system)\[\d{1,2}:\d{2}(?::\d{2})?\][^\n]*?<user_message\s[^>]*>[\s\S]*?<\/user_message\s*>[ \t]*\r?\n?/gmi, '')
    .replace(/\s+(?:user|assistant|system)\[\d{1,2}:\d{2}(?::\d{2})?\][^\n]*?<user_message\s[^>]*>[\s\S]*?<\/user_message\s*>/gi, '')
    .replace(/^[ \t]*(?:Time sampled while preparing turn|Browser time zone for this request:|Elapsed since the preceding model-visible message:).*\r?\n?/gm, '')
    .replace(/(\S)<\/user>[ \t]*$/gm, '$1')
    .replace(/^[ \t]*<\/?user>[ \t]*\r?\n?/gm, '');
  if (base !== text) base = base.replace(/\n{3,}/g, '\n\n').trim();
  if (!/<\/?user_message[\s/>]/i.test(base)) return base;

  let cleaned = base;
  let prev;
  do {
    prev = cleaned;
    cleaned = prev.replace(/^([\s\S]*\S)\s*<user_message\s[^>]*>[\s\S]*<\/user_message\s*>\s*$/i, '$1');
  } while (cleaned !== prev);

  return cleaned
    .replace(/<user_message\s[^>]*?>([\s\S]*?)<\/user_message\s*>/gi, (_m, inner) => inner.trim())
    .replace(/<\/?user_message(?:\s[^>]*?)?\/?>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
