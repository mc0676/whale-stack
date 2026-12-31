import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createToolTrace} from '../../../modules/tool-trace/trace.mjs';
import {classifyError} from '../../../modules/tool-trace/sanitize.mjs';
import {OBSERVED_NAMES} from '../../../modules/tool-trace/constants.mjs';

// Only the opaque routing trace crosses loopback. Raw tool IDs remain in this turn.
export function observeTools(base,token,send=async body=>{
  if(!/^http:\/\/127\.0\.0\.1:\d+\/bridge$/.test(base))return;
  const key=(await readFile('/etc/whale-browser-tool.key','utf8')).trim();
  const headers={'Content-Type':'application/json','X-Whale-Browser':key};
  if(token)headers.Authorization='Bearer '+token;
  const res=await fetch(base+'/report/tool',{method:'POST',headers,body:JSON.stringify(body),
    redirect:'error',signal:AbortSignal.timeout(2000)});
  if(!res.ok)throw Error('report unavailable');
  await res.body?.cancel();
}){
  const routing=new Map(),turns=new WeakMap(),ended=new WeakSet();
  let warned=false;
  const warn=()=>{if(!warned){warned=true;console.warn('[whale] tool observation unavailable')}};
  const trace=createToolTrace({allowedNames:OBSERVED_NAMES,timeoutMs:15*60000,onEmitError:warn,
    emit({id,name,state,startedAt,finishedAt}){
      const link=routing.get(id);
      if(!link)return;
      routing.delete(id);
      link.pending.delete(link.raw);
      return send({traceId:link.traceId,call:id,name,state,startedAt,finishedAt,...(link.retryOf?{retryOf:link.retryOf}:{})});
    }});
  const timer=setInterval(()=>trace.sweep(),60000);
  timer.unref();
  function event(info,e){
    if(!info?.traceId || ended.has(info) || !e?.data || info.turn!==e.data.turn)return;
    if(e.type!=='tool/call' && e.type!=='tool/result')return;
    const d=e.data;
    const raw=e.type==='tool/call'?d.callId:d.message?.toolCallId;
    if(typeof raw!=='string'||!raw||raw.length>512)return;
    let turn=turns.get(info);
    if(!turn){turn={id:randomUUID(),seen:new Map(),pending:new Map(),early:new Map()};turns.set(info,turn)}
    if(e.type==='tool/call'){
      if(turn.seen.has(raw)||turn.seen.size>=1024)return;
      const id=randomUUID();
      const rawRetry=typeof d.retryOf==='string'&&d.retryOf.trim()?d.retryOf.trim():'';
      const retryOf=rawRetry&&turn.seen.has(rawRetry)?turn.seen.get(rawRetry):null;
      if(!trace.start({id,turnId:turn.id,name:d.name}).accepted){warn();return}
      turn.seen.set(raw,id);
      turn.pending.set(raw,id);
      routing.set(id,{traceId:info.traceId,pending:turn.pending,raw,retryOf});
      if(turn.early.has(raw)){
        const state=turn.early.get(raw);
        turn.early.delete(raw);
        trace.finish({id,state});
      }
    }else if(e.type==='tool/result'){
      const id=turn?.pending.get(raw);
      if(!id && (turn.seen.has(raw)||turn.early.has(raw)||turn.early.size>=1024))return;
      const state=d.error?classifyError(d.error):d.message.isError?'error':'ok';
      // Out-of-order results retain only their terminal enum, never the tool payload.
      if(!id){turn.early.set(raw,state);return}
      trace.finish({id,state});
    }
  }
  // Re-read the host's visible event index independently of the live listener.
  // Only local random aliases and evidence flags leave the adapter.
  function check(info,session,turn){
    if(!session || session.id!==info.sid || !session.surface?.nodes ||
       typeof session.eventAt!=='function'||!info.traceId||info.turn==null)return;
    const flags=new Map();
    let found=false, scanned=0;
    for(const seq of session.surface.nodes){
      if(++scanned>20000)return;
      const e=session.eventAt(seq);
      if(e?.data?.turn!==info.turn)continue;
      found=true;
      if(e.type!=='tool/call' && e.type!=='tool/result')continue;
      const isCall=e.type==='tool/call';
      const raw=isCall?e.data.callId:e.data.message?.toolCallId;
      if(typeof raw!=='string'||!raw||raw.length>512)return;
      flags.set(raw,(flags.get(raw)||0)|(isCall?1:2));
      if(flags.size>1024)return;
    }
    if(!found)return;
    const checks=Array.from(flags,([raw,mask])=>[turn?.seen.get(raw)??null,mask]);
    Promise.resolve(send({traceId:info.traceId,checks})).catch(warn);
  }
  return {event,end(info,outcome,session){
    if(!info || ended.has(info))return;
    ended.add(info);
    const turn=turns.get(info);
    try{check(info,session,turn)}catch{warn()}
    if(!turn)return;
    const state=({cancelled:'cancelled',superseded:'cancelled',timeout:'timeout',blocked:'blocked'})[outcome]||'unobservable';
    for(const id of turn.pending.values())trace.finish({id,state});
    turns.delete(info);
  },close(){clearInterval(timer);trace.close();routing.clear()}};
}
