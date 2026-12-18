export function judgeInput({chatId,reply,introspect,cfg={},storage}) {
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
  return {reply:cap(text,360),introspection:cap(reflection,400),context};
}
