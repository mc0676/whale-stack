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
  const routing=new Map(),turns=new WeakMap();
  let warned=false;
  const warn=()=>{if(!warned){warned=true;console.warn('[whale] tool observation unavailable')}};
  const trace=createToolTrace({allowedNames:OBSERVED_NAMES,timeoutMs:15*60000,onEmitError:warn,
    emit({id,name,state,startedAt,finishedAt}){
      const link=routing.get(id);
      if(!link)return;
      routing.delete(id);
      link.pending.delete(link.raw);
      return send({traceId:link.traceId,call:id,name,state,startedAt,finishedAt});
    }});
  const timer=setInterval(()=>trace.sweep(),60000);
  timer.unref();
  function event(info,e){
    if(!info?.traceId || !e?.data || info.turn!==e.data.turn)return;
    const d=e.data;
    const raw=e.type==='tool/call'?d.callId:d.message?.toolCallId;
    if(typeof raw!=='string'||!raw||raw.length>512)return;
    let turn=turns.get(info);
    if(e.type==='tool/call'){
      if(!turn){turn={id:randomUUID(),seen:new Set(),pending:new Map()};turns.set(info,turn)}
      if(turn.seen.has(raw)||turn.seen.size>=1024)return;
      const id=randomUUID();
      if(!trace.start({id,turnId:turn.id,name:d.name}).accepted){warn();return}
      turn.seen.add(raw);
      turn.pending.set(raw,id);
      routing.set(id,{traceId:info.traceId,pending:turn.pending,raw});
    }else if(e.type==='tool/result'){
      const id=turn?.pending.get(raw);
      if(!id)return;
      const state=d.error?classifyError(d.error):d.message.isError?'error':'ok';
      trace.finish({id,state});
    }
  }
  return {event,end(info,outcome){
    const turn=turns.get(info);
    if(!turn)return;
    const state=({cancelled:'cancelled',superseded:'cancelled',timeout:'timeout',blocked:'blocked'})[outcome]||'unobservable';
    for(const id of turn.pending.values())trace.finish({id,state});
    turns.delete(info);
  },close(){clearInterval(timer);trace.close();routing.clear()}};
}
