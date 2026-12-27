const EMOTION_HINT_RE = /(开心|高兴|委屈|生气|火大|烦|怒|笑|可爱|暖|感动|讨厌|嫌弃|心疼|担心|紧张|害羞|得意|憋屈|难受|尴尬|无语|惊|好奇|想|哭|气|爽|乐|崩|甜|酸|戳|护短|偏心|别扭|失落|低落|累|困)/;

export function shouldSkipGroupJudge({
  chatId,
  reply = '',
  introspect = '',
  trigger = null,
  isSilent = false,
  hasMedia = false,
  hasQuote = false,
  isOwner = false,
  cfg = {},
} = {}) {
  if (cfg?.groupThrottle === false || !String(chatId || '').startsWith('group:')) return null;
  if (isOwner || hasMedia || hasQuote) return null;
  const refl = String(introspect || '').trim();
  const text = String(reply || '').trim();
  const trigText = String(trigger?.text || '').trim();
  if (isSilent && !EMOTION_HINT_RE.test(refl)) return 'group_silent';
  if (text.length <= 24 && !EMOTION_HINT_RE.test(refl) && !EMOTION_HINT_RE.test(text) && !EMOTION_HINT_RE.test(trigText)) {
    return 'group_low_signal';
  }
  return null;
}

export function judgeInput({chatId,reply,introspect,trigger=null,channel='',cfg={},storage}) {
  const clean=x=>String(x??'').trim();
  const reflection=clean(introspect);
  const text=clean(reply);
  const mode=cfg.judgeMode??'bounded';
  if (mode==='off'||(!text&&!reflection)||(!reflection&&mode==='introspection')) return null;
  const cap=(s,n)=>Array.from(s).slice(0,n).join('');
  const context=[];
  if (!reflection && mode!=='reply') {
    const limit=Math.max(0,Math.min(15,Number(cfg.judgeMaxHistory??15)||0));
    let left=mode==='history'?1600:360;
    if (limit) {
      const rows=storage.getHistory({chatId,limit}).slice().sort((a,b)=>b.seq-a.seq);
      for (const r of rows) {
        const line=clean(r.text);
        if (!line || line===text || r.isBot || r.is_bot) continue;
        const part=cap(line,Math.min(left,160));
        context.unshift(part);
        left-=Array.from(part).length;
        if (left<=0 || (mode!=='history' && context.length>=3)) break;
      }
    }
  }
  const out={reply:cap(text,360),introspection:cap(reflection,400),context};
  if (channel) out.channel=String(channel).slice(0,32);
  if (trigger && (trigger.uid || trigger.userId || trigger.text)) {
    out.trigger={
      uid:String(trigger.uid??trigger.userId??'').slice(0,32),
      nick:cap(clean(trigger.nick),32),
      role:trigger.isAdmin?'owner':clean(trigger.role)||'peer',
      text:cap(clean(trigger.text),160),
    };
  }
  return out;
}
