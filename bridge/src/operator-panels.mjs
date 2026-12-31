import {readFileSync} from 'node:fs';
import {memoryAdmin} from './memory-admin.mjs';
import {timingSafeEqual} from 'node:crypto';

// Only the authenticated, exact-match proxy location can supply this server-only key.
export function panelProxy(req,read=readFileSync){
  const value=req.headers['x-whale-panel-key'];
  if(typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value))return false;
  if(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')return false;
  try{
    const key=read(new URL('../data/operator-panel.key',import.meta.url),'utf8').trim();
    return /^[a-f0-9]{64}$/.test(key)&&timingSafeEqual(Buffer.from(value),Buffer.from(key));
  }catch{return false}
}

export function studioPage(galaxy=false) {
  const html=readFileSync(new URL(galaxy?'./galaxy.html':'./studio.html',import.meta.url),'utf8');
  try {
    const script=readFileSync(new URL('./operator-panels.bundle.js',import.meta.url),'utf8');
    if (/<\/script/i.test(script)) throw Error('invalid inline asset');
    return html.replace('<!--operator-panels-->',()=>'<script>'+script+'</script>');
  } catch (e) {
    if (e.code!=='ENOENT') throw e;
    return html;
  }
}

const metric=n=>Number.isSafeInteger(n)&&n>=0?n:null;
const states=new Set(['已准备','已采用','已回复','主动沉默','等待超时','已被后续消息接替','已取消',
  '请求失败','发送失败','已拦截','结束 · 未关联出站']);
function aliases(prefix){
  const map=new Map();
  return key=>{
    if(typeof key!=='string'||!key)return null;
    if(!map.has(key))map.set(key,prefix+(map.size+1));
    return map.get(key);
  };
}
export function healthSnapshot(bridge,now=Date.now(),days=1){
  if(bridge.healthHistory && days!==0){
    const from=now-86400000*([1,7,30].includes(days)?days:1);
    const data=bridge.healthHistory.snapshot(from,now);
    if(data.coverage!==null)return {...data,services:servicePoints(bridge,now),providerAlerts:bridge.providerAlerts?.snapshot?.()??null};
  }
  const from=now-86400000;
  const rows=bridge.storage.db.prepare(
    'SELECT body FROM console_turns WHERE at BETWEEN ? AND ? ORDER BY at DESC LIMIT 256'
  ).all(from,now);
  const requestId=aliases('r'),turns=[];
  for(const row of rows){
    let t;
    try{ t=JSON.parse(row.body); }catch{continue}
    if(!t||metric(t.at)===null)continue;
    const channel=String(t.chat).split(':')[0];
    const requests=(Array.isArray(t.requests)?t.requests:[]).filter(Boolean).map(r=>({
      id:requestId(r.requestId),model:typeof r.model==='string'&&/^[\w./:-]{1,96}$/.test(r.model)?r.model:null,
      state:['started','finished','interrupted','failed','blocked'].includes(r.state)?r.state:null,
      input:metric(r.input),cached:metric(r.cached),output:metric(r.output),
      microCny:metric(r.microCny),startedAt:metric(r.startedAt),finishedAt:metric(r.finishedAt)
    }));
    turns.push({id:'t'+(turns.length+1),channel:['private','group','bili'].includes(channel)?channel:'other',
      at:t.at,endedAt:metric(t.endedAt),status:states.has(t.status)?t.status:'待核',
      replyCount:Array.isArray(t.replies)?t.replies.length:null,requests});
  }
  const services=servicePoints(bridge,now);
  // Point observations do not establish continuous coverage.
  return {version:1,from,to:now,services,coverage:null,turns,tools:null,providerAlerts:bridge.providerAlerts?.snapshot?.()??null};
}
function servicePoints(bridge,now){
  return [['网关',true],['QQ 上游',bridge.upstreamConnected],['主宿主',bridge.primary?.readyState===1]]
    .map(([name,up])=>({name,state:up?'up':'down',checkedAt:now}));
}

export function galaxySnapshot(page,now=Date.now()){
  const nodes=[],edges=[],actors=new Map(),actorLabels=new Map();
  for(const x of page.entries){
    if(!x.active||!['person','event','impression'].includes(x.kind))continue;
    const id='m'+(nodes.length+1);
    const stamp=Date.parse(String(x.stamp).replace(' ','T')+'Z');
    const title={person:'人物记录',event:'事件',impression:'印象'}[x.kind];
    const newPersonNodes=[];
    for(const key of new Set((x.people||[]).map(String))){
      if(!key)continue;
      if(!actors.has(key)){
        const num=actors.size+1;
        const person='p'+num;
        const label='成员 '+num;
        actors.set(key,person);
        actorLabels.set(key,label);
        newPersonNodes.push({id:person,kind:'person',scope:'长期记忆',label,
          sourceLabel:'当前快照内匿名编号',createdAt:null});
      }
      edges.push({from:actors.get(key),to:id,kind:'关联人物',strength:null});
    }
    let summary=String(x.text??'');
    if(x.aliases && typeof x.aliases==='object'){
      const keys=Object.keys(x.aliases).sort((a,b)=>b.length-a.length);
      for(const alias of keys){
        const qq=String(x.aliases[alias]??'');
        const label=actorLabels.get(qq);
        if(!label || !/^P\d+$/.test(alias))continue;
        summary=summary.replace(new RegExp('(?<![A-Za-z0-9])'+alias+'(?!\\d)','g'),label);
      }
    }
    nodes.push({id,kind:x.kind==='event'?'event':'person',scope:'长期记忆',
      label:x.topic||title+' '+(nodes.length+1),summary,
      sourceLabel:title+' v'+x.version+' · 查询返回 '+(metric(x.toolReads)??'未知')+' · 回答匹配 '+(metric(x.toolUsed)??'未知'),
      createdAt:metric(stamp),lastUsedAt:metric(x.lastUsedAt),hitsRetrieved:metric(x.hitsRetrieved),
      hitsInjected:metric(x.hitsInjected),hitsUsed:metric(x.hitsUsed)});
    nodes.push(...newPersonNodes);
  }
  return {version:1,asOf:now,nodes,edges,total:page.total,count:page.entries.length};
}

import { logicalDayKey } from './shared-utils.mjs';

export async function panelRequest(bridge,body,read=memoryAdmin){
  if(body?.view==='health')return healthSnapshot(bridge,Date.now(),body.days);
  if(body?.view!=='galaxy'||typeof body.chatId!=='string'||!/^group:[1-9]\d*$/.test(body.chatId))return null;
  const snapshot=galaxySnapshot(await read({action:'list',chatId:body.chatId,graph:true}));
  const db=bridge.storage?.db;
  if(!db)return snapshot;
  const day=logicalDayKey(snapshot.asOf/1000);
  const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name));
  if(tables.has('day_digests')){
    for(const r of db.prepare("SELECT day_key,summary,updated_at FROM day_digests WHERE chat_id=? AND chat_type='group' AND day_key BETWEEN ? AND ? AND length(summary)>0 ORDER BY day_key DESC").all(body.chatId,day-2,day)){
      const label=['今日回顾','昨日回顾','前日回顾'][day-r.day_key];
      snapshot.nodes.push({id:'day'+r.day_key,kind:'event',scope:'当天记忆',label,summary:r.summary,sourceLabel:'当前群便签',createdAt:r.updated_at});
    }
  }
  if(tables.has('open_loops')){
    const open=db.prepare("SELECT topic,created_at FROM open_loops WHERE chat_id=? AND status='open' AND expires_at>? ORDER BY updated_at DESC LIMIT 3").all(body.chatId,snapshot.asOf);
    open.forEach((r,i)=>snapshot.nodes.push({id:'loop'+i,kind:'event',scope:'未完事项',label:'未完事项 '+(i+1),summary:r.topic,sourceLabel:'当前群',createdAt:r.created_at}));
  }
  return snapshot;
}
