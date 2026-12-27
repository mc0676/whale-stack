// One submission per request. Only the persistent worker polls and delivers QQ jobs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const root=process.env.DSH_HOME || path.join(os.homedir(),'.dsh');
const out=path.join(root,'media/onebot/gen');
const model='gpt-image-2.6-sunburst';
const MAX=20*1024*1024;
const fail=code=>{throw new Error(code)};
const log=(id,state)=>console.log(JSON.stringify({id,state}));
const supported=new Set(['group','private','ref','model','size','format','quality','resolution']);
export function parse(args) {
  const opts={ref:[]};
  for(let i=0;i<args.length;i++){
    const a=args[i];
    if(!a.startsWith('--')){
      if(opts.prompt) fail('prompt');
      opts.prompt=a.trim();
      continue;
    }
    const k=a.slice(2);
    if(['worker','quiet','sync'].includes(k)){opts[k]=true;continue;}
    if(!supported.has(k) || !args[i+1] || args[i+1].startsWith('--')) fail('arguments');
    if(k==='ref') opts.ref.push(args[++i]);
    else if(Object.hasOwn(opts,k)) fail('arguments');
    else opts[k]=args[++i];
  }
  if(!opts.prompt || opts.prompt.length>12000 || opts.ref.length>8) fail('prompt');
  if(opts.group && opts.private) fail('destination');
  if((opts.group || opts.private) && !/^[1-9]\d{3,11}$/.test(opts.group||opts.private)) fail('destination');
  return opts;
}

function endpoint(url) {
  const u=new URL(url);
  if(u.protocol!=='https:' || u.username || u.password) fail('url');
  return u.href;
}
function fileType(b) {
  if(b?.length>=24 && b.subarray(0,8).toString('hex')==='89504e470d0a1a0a') return 'png';
  if(b?.length>=12 && b.subarray(0,3).toString('hex')==='ffd8ff') return 'jpg';
  if(b?.length>=16 && b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WEBP') return 'webp';
  fail('invalid_image');
}
export function reference(r) {
  if(/^https?:\/\//i.test(r)) return endpoint(r);
  const file=path.resolve(r.replace(/^~\//,os.homedir()+'/'));
  const stat=fs.statSync(file,{throwIfNoEntry:false});
  if(!stat?.isFile() || stat.size>MAX) fail('reference');
  const fd=fs.openSync(file,'r');
  try {
    const head=Buffer.alloc(32);
    fs.readSync(fd,head);
    fileType(head);
  } finally { fs.closeSync(fd); }
  return file;
}
function publish(r) {
  if(r.startsWith('https://')) return r;
  const key='dsh/ref-'+randomUUID()+'.'+fileType(fs.readFileSync(r));
  function invoke(name,args) {
    const x=spawnSync(process.execPath,[path.join(root,name),...args],{encoding:'utf8',timeout:15000,killSignal:'SIGKILL'});
    if(x.status!==0) fail('upload');
    return x.stdout.trim();
  }
  invoke('oss-put.mjs',[r,key]);
  return endpoint(invoke('oss-url.mjs',[key,'3600']));
}
async function request(url,options={},timeout=15000,limit=1024*1024,asImage=false) {
  const signal=AbortSignal.timeout(timeout);
  for(let hops=0;hops<4;hops++){
    const r=await fetch(url,{...options,signal,redirect:'manual'});
    if(asImage && [301,302,303,307,308].includes(r.status) && r.headers.has('location')){
      await r.body?.cancel();
      url=endpoint(new URL(r.headers.get('location'),url));
      continue;
    }
    if(!r.ok || !r.body || Number(r.headers.get('content-length'))>limit){
      await r.body?.cancel();
      fail('http_'+r.status);
    }
    const chunks=[];
    let n=0;
    for await(const part of r.body){
      n+=part.length;
      if(n>limit) fail('size');
      chunks.push(part);
    }
    const data=Buffer.concat(chunks);
    return asImage?data:JSON.parse(data.toString('utf8'));
  }
  fail('redirect');
}
const body=(payload,headers={})=>({method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(payload)});
export function transport(config,getToken,call=request){
  if(!config.key || !config.base) fail('config');
  const base=endpoint(config.base).replace(/\/$/,'');
  return {
    async submit(payload) {
      const j=await call(base+'/api/async/image_gpt_2.6_sunburst',body(payload,{authorization:config.key}),30000);
      if(Number(j.code)!==200) fail('rejected');
      if(!j.data?.id) fail('unconfirmed');
      return String(j.data.id);
    },
    async poll(task) {
      const j=await call(base+'/api/async/detail?'+new URLSearchParams({key:config.key,id:task}));
      if(j.code!=null && Number(j.code)!==200) fail('poll');
      const status=Number(j.data?.status);
      if(status===3 || status===-1) return {error:'generation'};
      if(status!==2) return null;
      const result=j.data.result;
      const first=Array.isArray(result)?result[0]:result;
      const url=typeof first==='string'?first:first?.url;
      if(!url) fail('missing_image');
      const b=await call(endpoint(url),{},35000,MAX,true);
      return {bytes:b,ext:fileType(b)};
    },
    async send(job,segment) {
      const token=getToken();
      if(!token) fail('qq_config');
      const group=job.kind==='group';
      const url='http://127.0.0.1:3000/'+(group?'send_group_msg':'send_private_msg');
      const data={[group?'group_id':'user_id']:Number(job.target),message:[segment]};
      const j=await call(url,body(data,{Authorization:'Bearer '+token}),25000);
      if(j.retcode==null || Number(j.retcode)!==0 || j.status==='failed') fail('qq_rejected');
      if(!j.data?.message_id) fail('qq_unconfirmed');
    }
  };
}
export function queue(file,api,now=Date.now,folder=out) {
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS worker (k INTEGER PRIMARY KEY, stamp INTEGER);
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, fingerprint TEXT, kind TEXT, target TEXT,
      task TEXT, state TEXT, created INTEGER, updated INTEGER, reason TEXT DEFAULT '', notify TEXT DEFAULT '');
    CREATE INDEX IF NOT EXISTS job_status ON jobs(state,updated);`);
  const read=id=>db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  const update=(id,state,reason='')=>{
    db.prepare('UPDATE jobs SET state=?,reason=?,updated=? WHERE id=?').run(state,reason,now(),id);
    log(id,state+(reason?'/'+reason:''));
  };
  const beat=()=>db.prepare('INSERT OR REPLACE INTO worker VALUES(1,?)').run(now());
  function reserve(o) {
    const fingerprint=createHash('sha256').update(JSON.stringify([o.prompt,o.ref,o.size,o.resolution,o.format,o.quality,o.model,o.group,o.private])).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      const old=db.prepare("SELECT id FROM jobs WHERE fingerprint=? AND state!='failed' AND created>? ORDER BY created DESC LIMIT 1").get(fingerprint,now()-600000);
      if(old) return {id:old.id,reused:true};
      if(!(db.prepare('SELECT stamp FROM worker WHERE k=1').get()?.stamp>now()-30000)) fail('offline');
      const id=randomUUID();
      db.prepare("INSERT INTO jobs(id,fingerprint,kind,target,state,created,updated) VALUES(?,?,?,?,'preparing',?,?)")
        .run(id,fingerprint,o.group?'group':'private',o.group||o.private,now(),now());
      return {id};
    } finally {db.exec('COMMIT');}
  }
  async function submit(o,build) {
    const {id,reused}=reserve(o);
    if(reused) return {...read(id),reused};
    let submitted=false;
    try {
      const payload=build();
      update(id,'submitting');
      submitted=true;
      const task=await api.submit(payload);
      db.prepare("UPDATE jobs SET task=?,state='queued',updated=? WHERE id=?").run(task,now(),id);
      log(id,'queued');
    } catch(e) {
      if(!submitted || e.message==='rejected') update(id,'failed',submitted?'rejected':'reference');
      else update(id,'unknown','submission_unconfirmed');
    }
    return read(id);
  }
  async function notify(j,state,reason,msg) {
    update(j.id,state,reason);
    try {
      await api.send(j,{type:'text',data:{text:msg}});
      db.prepare("UPDATE jobs SET notify='sent' WHERE id=?").run(j.id);
    } catch {
      db.prepare("UPDATE jobs SET notify='failed' WHERE id=?").run(j.id);
      log(j.id,'notice_failed');
    }
  }
  async function processJob(j) {
    if(j.state==='sending') return notify(j,'unknown','qq_unconfirmed','图片已生成，但上次发送回执中断，请检查是否收到。');
    if(j.state==='preparing' || j.state==='submitting')
      return notify(j,'unknown','interrupted','绘图提交中断，未确认结果，没有自动重试。');
    if(now()-j.created>=900000)
      return notify(j,'unknown','timeout','绘图等待超时，未确认结果，没有自动重新生成。');
    let image;
    try { image=await api.poll(j.task); }
    catch(e){
      const reason=['missing_image','invalid_image','size','url'].includes(e.message)?e.message:
        /^http_\d{3}$/.test(e.message)?e.message:'network';
      if(j.reason!==reason) update(j.id,'queued',reason);
      else db.prepare('UPDATE jobs SET updated=? WHERE id=?').run(now(),j.id);
      return;
    }
    if(!image){
      db.prepare('UPDATE jobs SET updated=? WHERE id=?').run(now(),j.id);
      return;
    }
    if(image.error) return notify(j,'failed','generation','生图平台返回任务失败，没有自动重新提交。');
    if(!/^[0-9a-f-]{36}$/.test(j.id)) fail('invalid_id');
    try { save(folder,j.id,image); } catch { log(j.id,'save_failed'); }
    update(j.id,'sending');
    try {
      await api.send(j,{type:'image',data:{file:'base64://'+image.bytes.toString('base64')}});
    } catch(e) {
      const rejected=e.message==='qq_rejected';
      return notify(j,rejected?'delivery_failed':'unknown',rejected?'qq_rejected':'qq_unconfirmed',
        rejected?'图片已生成，但 QQ 拒绝了发图请求。':'图片已生成，QQ 发送结果未确认，请检查是否收到。');
    }
    update(j.id,'sent');
  }
  async function tick() {
    beat();
    const jobs=db.prepare(`SELECT * FROM jobs WHERE state IN ('queued','sending')
      OR (state IN ('preparing','submitting') AND updated<?) ORDER BY updated LIMIT 4`).all(now()-180000);
    await Promise.allSettled(jobs.map(j=>processJob(j).catch(()=>log(j.id,'worker_error'))));
    db.prepare('DELETE FROM jobs WHERE created<?').run(now()-7*86400000);
  }
  return {tick,submit,read,beat,close:()=>db.close()};
}
function save(folder,id,image) {
  fs.mkdirSync(folder,{recursive:true,mode:0o700});
  const file=path.join(folder,'gen-'+id+'.'+image.ext);
  fs.writeFileSync(file,image.bytes,{mode:0o600,flag:'wx'});
  return file;
}
export async function main(args) {
  process.umask(0o077);
  const bound=args[0]==='--bound';
  if(bound){
    args=JSON.parse(fs.readFileSync(0,'utf8'));
    if(!Array.isArray(args)||!args.every(a=>typeof a==='string')||args[0]==='--daemon')fail('arguments');
  }
  const config=JSON.parse(fs.readFileSync(path.join(root,'scapi.json'),'utf8'));
  const token=()=>fs.readFileSync(path.join(root,'profiles/web/cordis.patch.yml'),'utf8')
    .match(/^\s*accessToken:\s*['"]?([^\s'"]+)/m)?.[1];
  const api=transport(config,token);
  const dir=path.join(root,'image-jobs');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if(args[0]==='--daemon'){
    const q=queue(path.join(dir,'queue.db'),api);
    setInterval(q.beat,5000).unref();
    const interval=Math.min(15000,Math.max(2500,Number(config.poll_ms)||4000));
    while(true){ await q.tick(); await sleep(interval); }
  }
  const status=args[0]==='--status';
  const o=status?{}:parse(args);
  if(bound && !status && !(o.group||o.private))fail('destination');
  if(!status && (o.model||config.default_model||model)!==model) fail('model');
  const build=()=>({
    prompt:o.prompt, size:o.size||'1:1',output_format:o.format||'png',
    quality:o.quality||'medium',resolution:o.resolution||'1K',
    ...(o.ref.length?{urls:o.ref.map(reference).map(publish)}:{})
  });
  if(!status && !o.group && !o.private){
    const task=await api.submit(build());
    const deadline=Date.now()+900000;
    while(Date.now()<deadline){
      await sleep(4000);
      const image=await api.poll(task);
      if(image?.error) fail('generation');
      if(image){ console.log(save(out,randomUUID(),image)); return; }
    }
    fail('timeout');
  }
  const q=queue(path.join(dir,'queue.db'),api);
  try {
    let job=status?q.read(args[1]||''):await q.submit(o,build);
    if(!job || (bound && status && (args[2]!=='--'+job.kind || args[3]!==job.target))) fail('unknown_id');
    if(o.sync){
      const until=Date.now()+60000;
      while(['queued','sending'].includes(job.state) && Date.now()<until){
        await sleep(2000);
        job=q.read(job.id);
      }
    }
    const pending=['preparing','submitting','queued','sending'].includes(job.state);
    console.log(JSON.stringify({id:job.id,state:job.state,reason:job.reason,notice:job.notify,
      reused:!!job.reused,info:pending?'任务处理中，由服务发图，勿重复提交。用 --status 加编号查结果。':
        job.state==='sent'?'QQ 已确认发图。':'未确认送达，按原因告知用户，勿自动重新生成。'}));
    if(!pending && job.state!=='sent') process.exitCode=1;
  } finally {q.close();}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  main(process.argv.slice(2)).catch(e=>{
    const errors={prompt:'提示词或参考图数量不正确',destination:'目标会话不正确',arguments:'参数无效',
      model:'不支持的模型',offline:'后台服务不在线，未提交',unknown_id:'任务编号无效',reference:'参考图不存在或过大',
      upload:'参考图上传失败',rejected:'平台拒绝任务',generation:'生成失败',timeout:'等待超时',invalid_image:'无效图片'};
    if(process.argv[2]==='--bound')console.log(JSON.stringify({error:Object.hasOwn(errors,e.message)?e.message:'submission_unconfirmed'}));
    console.error(errors[e.message]||'操作失败或结果未确认，请检查配置和任务状态，不要重复提交。');
    process.exitCode=1;
  });
}
