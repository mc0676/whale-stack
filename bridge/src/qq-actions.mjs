import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { buildVideoCard } from './bili-card.mjs';

const shares=new WeakMap();
export async function shareVideo(bridge,body,closed=()=>false,build=buildVideoCard) {
  if(!body || Object.keys(body).some(k=>!['traceId','mid','chatId','sessionId','video'].includes(k)) ||
     typeof body.video!=='string' || !body.video.trim() || body.video.length>1024)return fail('invalid_request');
  const ctx=context(bridge,body);
  if(!ctx || !Number.isSafeInteger(Number(ctx.id)))return fail('current_turn_required');
  if(bridge.cfg.behavior.dryRun)return fail('dry_run');
  const active=bridge.control.recent.get(body.traceId);
  const seen=shares.get(active) || new Set();
  const video=body.video.trim();
  if(seen.has(video))return fail('already_submitted');
  seen.add(video);
  shares.set(active,seen);
  let message;
  try {
    message=await build(video,(action,params)=>bridge.callUpstream(action,params));
  } catch {
    seen.delete(video);
    return fail('card_unavailable');
  }
  if(closed() || bridge.cfg.behavior.dryRun || bridge.control.recent.get(body.traceId)!==active ||
     context(bridge,body)?.actor!==ctx.actor)return fail('current_turn_required');
  const group=ctx.type==='group';
  try {
    const result=await bridge.callUpstream(group?'send_group_msg':'send_private_msg',
      {[group?'group_id':'user_id']:Number(ctx.id),message});
    if(result?.message_id!=null){
      bridge.control?.result?.(
        {trace:body.traceId,chatId:body.chatId,ts:typeof bridge.now==='function'?bridge.now():Date.now()},
        String(result.message_id),
        true,
      );
      return {status:'sent'};
    }
  } catch {}
  return fail('submission_unconfirmed');
}

const jobs=new WeakMap();
const fail=error=>({status:'error',error});
const home=()=>process.env.DSH_HOME || path.join(os.homedir(),'.dsh');
const clean=v=>String(v??'').replace(/[\x00-\x1f]/g,' ').slice(0,100);
const isQQ=x=>typeof x==='string' && /^[1-9]\d{3,11}$/.test(x);

function localImage(base,file) {
  if (!base || !file) return null;
  try {
    const real=fs.realpathSync(file);
    if (!real.startsWith(fs.realpathSync(base)+path.sep) || !fs.statSync(real).isFile()) return null;
    return real;
  } catch { return null; }
}

function pictures(bridge,chat,mid) {
  return bridge.storage.db.prepare(`SELECT local_path FROM media_refs WHERE chat_id=?
    AND message_id=? AND kind='image' ORDER BY id LIMIT 9`).all(chat,String(mid))
    .map(row=>localImage(bridge.mediaDir,row.local_path)).filter(Boolean);
}

async function attachments(bridge,chat,mid) {
  const [type,id]=chat.split(':');
  const get=async key=>{
    if (!/^-?\d+$/.test(String(key))) throw Error();
    const m=await bridge.callUpstream('get_msg',{message_id:Number(key)},5000);
    const same=type==='group'?String(m.group_id)===id:!m.group_id && String(m.sender?.user_id)===id;
    if (!same || String(m.message_id)!==String(key) || !Array.isArray(m.message)) throw Error();
    return m.message;
  };
  const result=[];
  const add=(segments,key,source)=>{
    const files=segments.filter(x=>['video','file','record'].includes(x.type)).slice(0,10);
    const images=pictures(bridge,chat,key);
    for(const file of files)result.push({source,type:file.type,name:clean(file.data?.name||file.data?.file_name),
      size:Number(file.data?.file_size||file.data?.size)||undefined});
    for(const image of images)result.push({source,type:'image',path:image});
    if(!images.length && segments.some(x=>x.type==='image'))result.push({source,type:'image',error:'cache_missing'});
  };
  const current=await get(mid);
  add(current,mid,'current');
  const reply=current.find(x=>x.type==='reply')?.data?.id;
  if(reply!=null) add(await get(reply),reply,'reply');
  return result;
}

export function context(bridge,body) {
  const {chatId,sessionId,mid,traceId}=body;
  const match=/^onebot-(group|private)-([1-9]\d*)(?:-|$)/.exec(sessionId);
  if(!match || chatId!==match[1]+':'+match[2] || !traceId || !mid)return null;
  const turn=bridge.turnTrace.find(chatId,mid);
  const active=bridge.control.recent.get(traceId);
  if(!turn || turn.traceId!==traceId || active?.sid!==sessionId || active.chat!==chatId ||
     active.mid!==String(mid) || active.ended || !(Date.now()-turn.prepared<=900000))return null;
  const rows=bridge.storage.db.prepare('SELECT user_id FROM messages WHERE chat_id=? AND message_id=? AND is_bot=0 LIMIT 2')
    .all(chatId,String(mid));
  if(rows.length!==1)return null;
  const actor=String(rows[0].user_id);
  if(match[1]==='private' && actor!==match[2])return null;
  return {turn,actor,type:match[1],id:match[2]};
}

async function draw(bridge,ctx,body) {
  const {prompt,refs=[],job}=body;
  const {turn,type,id}=ctx;
  if(job!==undefined){
    if(typeof job!=='string'|| !/^[a-f0-9-]{36}$/.test(job) || prompt || refs.length)return fail('invalid_job');
  } else {
    if(typeof prompt!=='string'|| !prompt.trim() || prompt.length>6000 || prompt.startsWith('--') ||
       !Array.isArray(refs)||refs.length>3)return fail('invalid_request');
    if(jobs.has(turn))return {...jobs.get(turn),reused:true};
  }
  const resolved=[];
  const refHint = '仅支持 current/reply（本条或直接引用含图）、avatar:QQ号，或 ~/.dsh/appearance/ 与 ~/.dsh/chars/ 下的设定图；不可用时请如实告知用户，勿悄悄放弃参考图直接生图';
  if(!job) for (const ref of refs) {
    if(typeof ref!=='string'||ref.length>1024)return fail('invalid_reference');
    if(ref.startsWith('avatar:') && isQQ(ref.slice(7))) {
      const qq=ref.slice(7);
      if(qq!==ctx.actor && (type!=='group' || !bridge.storage.db.prepare(
        'SELECT 1 FROM messages WHERE chat_id=? AND user_id=? LIMIT 1').get(body.chatId,qq)))return fail('unknown_member');
      resolved.push('https://q1.qlogo.cn/g?b=qq&nk='+qq+'&s=640');
    } else if(ref==='current'||ref==='reply'){
      const parts=await attachments(bridge,body.chatId,body.mid);
      const pic=parts.find(x=>x.type==='image'&&x.source===ref&&x.path);
      if(!pic)return {status:'error',error:'reference_unavailable',hint:refHint};
      resolved.push(pic.path);
    } else {
      const rawRef=ref.replace(/^~\//,os.homedir()+'/');
      const candidates=path.isAbsolute(rawRef)
        ? [rawRef]
        : [path.resolve(home(),rawRef),path.resolve(home(),'appearance',rawRef),path.resolve(home(),'chars',rawRef)];
      const appDir=path.join(home(),'appearance');
      const charDir=path.join(home(),'chars');
      let pic=null;
      for(const c of candidates){
        pic=localImage(appDir,c)||localImage(charDir,c);
        if(pic)break;
      }
      if(!pic)return {status:'error',error:'reference_unavailable',hint:refHint};
      resolved.push(pic);
    }
  }
  if(context(bridge,body)?.actor!==ctx.actor)return fail('current_turn_required');
  if(!job && jobs.has(turn))return {...jobs.get(turn),reused:true};
  if(!job)jobs.set(turn,{status:'processing'});
  const argv=job?['--status',job,'--'+type,id]:[prompt,'--'+type,id,...resolved.flatMap(r=>['--ref',r])];
  let result=fail(job?'job_unavailable':'submission_unconfirmed');
  try {
    const run=await bridge.runExec('/usr/bin/node',[process.env.WHALE_DRAW_SCRIPT || '/opt/whale-image/gen-image.mjs','--bound'],{
      input:JSON.stringify(argv),timeoutMs:110000});
    const row=JSON.parse(run.stdout.trim().split('\n').at(-1));
    if(row.id && row.state)result={status:row.state,job:row.id,reason:row.reason||undefined,reused:!!row.reused};
    else if(row.error)result=fail(row.error);
  } catch { /* Never resubmit an uncertain charge. */ }
  if(!job)jobs.set(turn,result);
  return result;
}

export async function qqAction(bridge,body={},drawing=false) {
  const ctx=context(bridge,body);
  if(!ctx)return fail('current_turn_required');
  if(bridge.cfg.behavior.dryRun)return fail('dry_run');
  if(![bridge.resolvePrimaryOwnerQQ(),...(bridge.cfg.behavior.adminUsers||[])].map(String).includes(ctx.actor))
    return fail('forbidden');
  const {op,offset=0,qq,chatId,mid}=body;
  if (drawing && !Object.keys(body).every(k=>['sessionId','chatId','mid','traceId','prompt','refs','job'].includes(k)))
    return fail('invalid_request');
  try {
    if(drawing)return await draw(bridge,ctx,body);
    if(op==='attachments'){
      const items=await attachments(bridge,chatId,mid);
      return {status:items.length?'ok':'empty',items};
    }
    if(ctx.type!=='group')return fail('group_required');
    if(!Number.isSafeInteger(offset)||offset<0)return fail('invalid_offset');
    const group_id=Number(ctx.id);
    let items;
    if(op==='members'||op==='member'){
      if(op==='member'&&!isQQ(qq))return fail('invalid_qq');
      const list=await bridge.callUpstream('get_group_member_list',{group_id},6000);
      if(!Array.isArray(list))return fail('invalid_response');
      items=list.filter(x=>op==='members'||String(x.user_id)===qq).map(x=>({
        qq:String(x.user_id),name:clean(x.card||x.nickname),role:clean(x.role)}));
    } else if(op==='files'){
      const root=await bridge.callUpstream('get_group_root_files',{group_id},8000);
      if(!Array.isArray(root?.files))return fail('invalid_response');
      items=root.files.map(x=>({name:clean(x.file_name||x.name),size:Number(x.file_size)||0}));
    } else return fail('invalid_operation');
    return {status:items.length>offset?'ok':'empty',total:items.length,items:items.slice(offset,offset+20),
      next:items.length>offset+20?offset+20:undefined};
  } catch {return fail(drawing?'reference_unavailable':'upstream_unavailable');}
}
