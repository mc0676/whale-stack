import { execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { snapshotProjection } from './history-projection.mjs';
import { classifyStreamErrorTransient } from '../../src/provider-alerts-wiring.mjs';

const budgetScript=fileURLToPath(new URL('../../../memory/tools/model_budget.py',import.meta.url));
const valid=n=>Number.isSafeInteger(n) && n>=0;
const bytes=value=>Buffer.byteLength(JSON.stringify(value ?? null),'utf8');

// Count only tool returns, not assistant tool calls or surrounding user text.
export function toolResultBytes(messages) {
  let total=0;
  for (const m of messages??[]) {
    if (['tool','toolResult','tool-result'].includes(m?.role)) total+=bytes(m.content);
    else if (Array.isArray(m?.content)) for(const block of m.content) {
      if (['tool-result','tool_result','toolResult'].includes(block?.type)) total+=bytes(block);
    }
  }
  return total;
}

function ledger(payload,script) {
  return new Promise((resolve,reject)=>{
    const proc=execFile(process.env.WHALE_PYTHON || 'python3',['-B',script || budgetScript],
      {timeout:6000,maxBuffer:1024},(err,result)=>{
        if (err) reject(new Error('Memory budget unavailable or limit exceeded'));
        else resolve(result.trim());
      });
    proc.stdin.on('error',()=>{});
    proc.stdin.end(JSON.stringify(payload));
  });
}

export function biliChannel(sid) {
  const base=String(sid??'').replace(/-w-[0-9a-f]{32}$/,'')
  if(base===(process.env.WHALE_BILI_CHAT_SESSION || 'bili-whale-chat'))return 'bili-chat'
  if(/^bili-whale-peer-\d+$/.test(base))return 'bili-peer'
  return /^bili-whale-night(?:-\d+-\d+)?$/.test(base)?'bili-public':''
}

export function usageOf(u) {
  if (!u || !valid(u.outputTokens)) return null;
  const cached=u.cacheReadTokens??0,write=u.cacheWriteTokens??0;
  if (![cached,write,u.inputTokens].every(valid)) return null;
  const input=u.inputTokens+cached+write;
  if (!input || !valid(input) || (u.totalTokens!=null && u.totalTokens!==input+u.outputTokens)) return null;
  return {input,output:u.outputTokens,cached:u.cacheReadTokens??null,cacheWrite:u.cacheWriteTokens??null,
    uncached:u.cacheReadTokens!=null && u.cacheWriteTokens!=null?u.inputTokens:null};
}

export function watchResponse({waiting,cancel,signal,clock=globalThis}) {
  let done=false,progress,deadline
  function clear(){
    done=true
    clock.clearTimeout(progress)
    clock.clearTimeout(deadline)
    signal?.removeEventListener('abort',clear)
  }
  if(signal?.aborted)return clear
  signal?.addEventListener('abort',clear,{once:true})
  progress=clock.setTimeout(()=>{if(!done)waiting()},35000)
  progress?.unref?.()
  deadline=clock.setTimeout(()=>{
    if(done)return
    clear()
    cancel()
  },75000)
  deadline?.unref?.()
  return clear
}

export function observeRequests(ctx,cfg,base) {
  const sessions=new Map();
  const projection=snapshotProjection();
  const offProjection=ctx.on('agent/request',async ({agent,signal},next)=>{
    const config=await next();
    const session=agent?.session, bound=sessions.get(session?.id);
    if (bound && Date.now()-bound.at<300000 && /^(group|private):[1-9]\d*$/.test(bound.chatId)
        && process.env.WHALE_TOOL_HISTORY!=='off') {
      try { projection.arm(session,signal,bound.quoted); }
      catch { projection.clear(session?.id); }
    }
    return config;
  });
  const strict=cfg.budgetMode==='enforce';
  const send=async payload=>{
    const headers={'Content-Type':'application/json'};
    if (cfg.accessToken) headers.Authorization='Bearer '+cfg.accessToken;
    try {
      const res=await fetch(base+'/report/turn-stage',{method:'POST',headers,body:JSON.stringify(payload),
        signal:AbortSignal.timeout(1200)});
      await res.body?.cancel();
    } catch { /* Reporting cannot trigger a second generation. */ }
  };
  async function* stream(options,next) {
    const sid=String(options.sessionId??'');
    const context=sessions.get(sid);
    const channel=biliChannel(sid)
    const bound=context && Date.now()-context.at<300000 ? context : null;
    const bili=!!channel && !bound
    const active=bound || (bili ? {chatId:channel,mid:String(Math.floor(Date.now()/3600000)),traceId:null} : null);
    if (!active) {
      if (strict && (/^onebot-(group|private)-/.test(sid) || cfg.enforceUnbound===true))
        throw new Error('Unbound request: cannot assign turn budget');
      yield* next();
      return;
    }
    const {chatId,mid,traceId}=active;
    const requestId=randomUUID();
    const {provider,model,tools,system,messages,maxTokens}=options;
    projection.clear(sid);
    const shapes={system:bytes(system),messages:bytes(messages),tools:bytes(tools),
      toolResults:toolResultBytes(messages),toolCount:Array.isArray(tools)?tools.length:null,
      ...projection.metrics.get(messages),
      toolHistory:options.toolHistory==null?0:bytes(options.toolHistory)};
    const size=bytes({system,messages,tools,toolHistory:options.toolHistory,provider,model})+128;
    const record={chatId,mid,traceId,requestId,stage:'request',provider,model,
      source:'host-stream',shapes,estimatedInput:size,maximum:maxTokens};
    let ticket,usage,finished=false;
    let save;
    if (!bili && chatId.startsWith('group:') && process.env.WHALE_PRIVATE_REPLAY) {
      const module=await import('../../src/private-replay.mjs').catch(()=>null);
      if(module)save=event=>module.archive(chatId,mid,{traceId,requestId,...event});
    }
    if (strict) {
      try {
        const hasMedia=messages?.some(m=>Array.isArray(m.content) && m.content.some(b=>
          /image|audio|video|file/.test(String(b?.type))));
        if (hasMedia || !valid(maxTokens) || maxTokens===0 || !process.env.WHALE_BUDGET_DB)
          throw new Error('Missing measurable text request or output limit');
        const turn=createHash('sha256').update(JSON.stringify([chatId,mid])).digest('hex');
        ticket=await ledger({action:'reserve',origin:bili?channel:'host-stream',model:provider+'/'+model,
          size,maximum:maxTokens,turn,toolBytes:shapes.toolResults},cfg.budgetScript);
        if (!ticket) throw new Error('Missing budget reservation');
      } catch (e) {
        if(!bili)await send({...record,state:'blocked'});
        throw e;
      }
    }
    const startedAt=Date.now();
    let state='interrupted';
    save?.({stage:'request',provider,model,system,messages,tools,maxTokens,toolHistory:options.toolHistory});
    const output=[];
    let recorded=0;
    let firstContentAt=null
    let providerError=null
    const qq=bound && /^(?:group|private):[1-9]\d*$/.test(chatId) && bound.cancel
    const clear=qq ? watchResponse({
      signal:options.signal,
      waiting:()=>{if(sessions.get(sid)===bound && chatId.startsWith('private:'))
        void send({chatId,mid,traceId,stage:'waiting'})},
      cancel:()=>{if(sessions.get(sid)===bound)bound.cancel()}
    }) : null
    try {
      for await (const chunk of next()) {
        if(firstContentAt===null && (['text-delta','thinking-delta','reasoning-delta'].includes(chunk.type)
          && chunk.text?.trim() || chunk.type==='tool-call-delta' && (chunk.argumentsDelta || chunk.name)
          || chunk.type==='block-end')){
          firstContentAt=Date.now()
          clear?.()
        }
        if(save && recorded<2097152 && ['text-delta','tool-call-delta','block-end','finish'].includes(chunk.type)
           && (chunk.type!=='block-end' || ['text','tool-call'].includes(chunk.block?.type))){
          try {
            const copy=chunk.type==='finish'?{type:'finish',reason:chunk.reason}:chunk;
            recorded+=bytes(copy);
            output.push(copy);
          }catch{recorded=2097152}
        }
        if (chunk.type==='usage') usage=usageOf(chunk.usage);
        if (chunk.type==='finish') {
          finished=true;
          const finishKind=chunk.reason?.kind??chunk.reason;
          state=['error','aborted','cancelled'].includes(finishKind)?'failed':'finished';
          if(finishKind==='error' && chunk.reason?.error){
            try{ providerError=classifyStreamErrorTransient(chunk.reason.error); }catch{}
          }
        }
        yield chunk;
      }
    } catch (err) {
      state='failed';
      try{ providerError=classifyStreamErrorTransient(err); }catch{}
      throw err;
    } finally {
      clear?.()
      const finishedAt=Date.now();
      let microCny=null;
      if (ticket && usage && finished && state==='finished') {
        try {
          const billed=await ledger({action:'settle',ticket,
            usage:{prompt_tokens:usage.input,completion_tokens:usage.output}},cfg.budgetScript);
          if (/^\d+$/.test(billed)) microCny=Number(billed);
          else state='accounting-error';
        } catch { state='accounting-error'; }
      }
      if(!bili)await send({...record,state,startedAt,firstContentAt,finishedAt,...(usage??{}),microCny,
        ...(providerError?{providerError}:{}),
        budgetState:!ticket?'observe':microCny===null?'unconfirmed':'settled'});
      save?.({stage:'result',state,usage,output,incomplete:!finished||recorded>=2097152});
    }
  }
  const off=ctx.on('llm/stream',stream);
  return {
    bind(sid,data,cancel) {
      projection.clear(sid);
      sessions.delete(sid);
      if (data?.traceId && data.mid && data.chatId) {
        sessions.set(sid,{at:Date.now(),chatId:data.chatId,mid:data.mid,traceId:data.traceId,cancel,quoted:!!data.sections?.direct});
        if (sessions.size>256) sessions.delete(sessions.keys().next().value);
      }
    },
    dispose(){ projection.dispose(); sessions.clear(); if (typeof offProjection==='function') offProjection(); if (typeof off==='function') off(); }
  };
}
