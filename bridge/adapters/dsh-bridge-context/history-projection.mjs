// Request-local QQ history projection. No second transcript store, tool calls
// or permission changes. The host's current history is the only source.
const followUp = /继续|接着|刚才|刚刚|上次|之前|前面|原文|原始|完整|详情|细节|展开|再看|那[个份条段]|第.{0,6}行|文件|命令|路径|日志|报错|输出|结果|进度|任务|重试|重跑|恢复|工具|脚本|代码|终端|\b(?:bash|read|output|log|retry|continue|previous|details?)\b/i;
const pending = /still running|in progress|waiting for|process running|\b(?:pending|queued|processing|running|timeout|failed|error)\b|运行中|处理中|未完成|进行中|等待|失败|出错|超时|排队中/i;
const textOnly = m => Array.isArray(m?.content) && m.content.length === 1 &&
  m.content[0]?.type === 'text' && typeof m.content[0].text === 'string';

// Conservative local size gate, not a provider token counter.
export function historyExcerpt(text) {
  if (typeof text !== 'string' || text.length < 512 || pending.test(text)) return null;
  const chars=Array.from(text);
  let units=0;
  for (const c of chars) units+=c.codePointAt(0)>127 ? 3 : 1;
  if (units<=2048) return null;
  const head=chars.slice(0,96).join('');
  const tail=chars.slice(-80).join('');
  const status=chars.slice(96,-80).join('').split(/\r?\n/).filter(line=>
    /^(?:exit(?: code)?|status|path|file|saved to|状态|文件|路径|退出码)\s*[:=：]/i.test(line)
    && line.length<=100).slice(0,2).join('\n');
  return [head,'[…历史工具输出节选，追问原文时可查看当前窗口保留的记录…]',status,tail].filter(Boolean).join('\n');
}

export function projectHistory(messages, quoted=false) {
  const keep={messages, trimmed:0, restored:false};
  if (!Array.isArray(messages) || !messages.length) return keep;
  const calls=new Map(), candidates=[], results=new Map();
  // DSH may replace a pruned result later in the event log. Pair by ID,
  // never by adjacency, and leave ambiguous pairs alone.
  for (let i=0;i<messages.length;i++) {
    const m=messages[i];
    if (m?.role==='tool' && m.toolCallId)
      results.set(m.toolCallId,results.has(m.toolCallId)?-1:i);
  }
  let finished=0, user=null, active=false;
  for (let i=0; i<messages.length; i++) {
    const m=messages[i];
    if (m?.role==='user' && m.source?.kind==='plugin:dsh-onebot') {
      // A later turn's final answer cannot complete interrupted tool calls.
      calls.clear();
      user=m;
      active=true;
    } else if (active && m?.role==='assistant' && Array.isArray(m.content)) {
      const batch=m.content.filter(b=>b?.type==='tool-call');
      if (batch.length) {
        for (const b of batch) if (b.id) calls.set(b.id,b.name);
      } else if (m.content.some(b=>b?.type==='text' && b.text?.trim())) {
        for (const [id,name] of calls) {
          const index=results.get(id), result=messages[index];
          if ((name==='bash'||name==='read') && result?.isError===false && textOnly(result) &&
              result.source?.kind==='tool' && result.source.callId===id)
            candidates.push({i:index,age:finished});
        }
        calls.clear();
        finished++;
        active=false;
      }
    }
  }
  if (!active || !candidates.length) return keep;
  if (quoted || !textOnly(user) || followUp.test(user.content[0].text)) return {...keep,restored:true};
  const question=user.content[0].text;
  const terms=question.match(/[A-Za-z0-9_./-]{5,}|[\u4e00-\u9fff]{4,}/g)??[];
  let result=messages,trimmed=0;
  for (const item of candidates) {
    // Require a final assistant response in the originating turn, then
    // another four completed exchanges. Never fold a pending call.
    if (finished-item.age<5) continue;
    const m=messages[item.i], text=m.content[0].text;
    if (terms.some(word=>text.includes(word))) continue;
    const excerpt=historyExcerpt(text);
    if (!excerpt) continue;
    if (result===messages) result=messages.slice();
    result[item.i]={...m,content:[{...m.content[0],text:excerpt}]};
    trimmed++;
  }
  return {messages:result,trimmed,restored:false};
}

// The loop freezes its request before llm/stream. Intercept only the next
// snapshot of this particular session, then remove the instance override.
// Never write to the surface, event log, native pruner or session prototype.
export function snapshotProjection() {
  const pending=new Map(), metrics=new WeakMap();
  const clear=sid=>pending.get(sid)?.();
  function arm(session,signal,quoted) {
    const sid=session?.id;
    clear(sid);
    if (!sid || signal?.aborted || !Object.isExtensible(session) ||
        typeof session.deriveMessages!=='function' || Object.hasOwn(session,'deriveMessages')) return;
    const derive=session.deriveMessages;
    let timer;
    function release() {
      if (session.deriveMessages===once) delete session.deriveMessages;
      clearTimeout(timer);
      signal?.removeEventListener('abort',release);
      if (pending.get(sid)===release) pending.delete(sid);
    }
    function once(...args) {
      release();
      const original=derive.apply(this,args);
      if (this!==session || signal?.aborted || args.length) return original;
      try {
        const {messages,trimmed,restored}=projectHistory(original,quoted);
        if (trimmed || restored) {
          const saved=trimmed?Buffer.byteLength(JSON.stringify(original))-Buffer.byteLength(JSON.stringify(messages)):0;
          metrics.set(messages,{historyTrimmed:trimmed,historySaved:saved,historyRestored:Number(restored)});
        }
        return messages;
      } catch { return original; }
    }
    Object.defineProperty(session,'deriveMessages',{value:once,configurable:true,writable:true});
    pending.set(sid,release);
    signal?.addEventListener('abort',release,{once:true});
    timer=setTimeout(release,10000);
    timer.unref?.();
  }
  return {arm,clear,metrics,dispose(){for(const release of pending.values())release()}};
}
