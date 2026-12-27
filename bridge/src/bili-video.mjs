import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { context } from './qq-actions.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function extractDirectBvid(input) {
  const s = String(input || '').trim();
  if (/^BV[a-zA-Z0-9]{10}$/.test(s)) return s;
  const m = s.match(/^https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/(BV[a-zA-Z0-9]{10})(?:[/?#]|$)/);
  return m ? m[1] : null;
}

export function isB23ShortUrl(input) {
  return /^https?:\/\/b23\.tv\/[0-9A-Za-z]{4,32}(?:[?#].*)?$/.test(String(input || '').trim());
}

export function isValidBiliInput(input) {
  if (typeof input !== 'string' || input.length > 512) return false;
  const s = input.trim();
  return Boolean(extractDirectBvid(s)) || isB23ShortUrl(s);
}

export async function resolveBiliInput(input, fetchImpl = fetch) {
  const direct = extractDirectBvid(input);
  if (direct) return direct;
  const s = String(input || '').trim();
  if (!isB23ShortUrl(s)) return null;
  try {
    const res = await fetchImpl(s, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      headers: { 'user-agent': UA },
    });
    const loc = res?.headers?.get?.('location') || '';
    if (!loc) return null;
    const u = new URL(loc, s);
    if (!/(^|\.)bilibili\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/\/video\/(BV[a-zA-Z0-9]{10})(?:\/|$)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export async function searchBili(bridge, body) {
  const ctx = context(bridge, body);
  if (!ctx) return { status: 'error', error: 'current_turn_required' };
  if (bridge.cfg.behavior.dryRun) return { status: 'error', error: 'dry_run' };
  const query = String(body?.query ?? '').replace(/[\x00-\x1f]/g, ' ').trim();
  const page = body?.page === undefined ? 1 : body.page;
  if (!query || query.length > 80 || query.startsWith('-') ||
      !Number.isInteger(page) || page < 1 || page > 3) {
    return { status: 'error', error: 'invalid_request' };
  }
  const script = process.env.WHALE_BILI_SEARCH_SCRIPT || '/root/.dsh/plugins/dsh-bili-whale/tools/commands/search.mjs';
  try {
    const run = await bridge.runExec('/usr/bin/node', [script, query, String(page)], { timeoutMs: 12000 });
    const raw = String(run?.stdout || '').trim();
    if (!raw) return { status: 'error', error: 'search_unavailable' };
    const lines = raw.split('\n');
    const kept = [];
    let len = 0;
    for (const ln of lines) {
      const add = ln.length + (kept.length ? 1 : 0);
      if (len + add > 3500) break;
      kept.push(ln);
      len += add;
    }
    return { status: 'ok', text: kept.join('\n') || raw.slice(0, 3500) };
  } catch {
    return { status: 'error', error: 'search_unavailable' };
  }
}

const jobs = new Map();
const limits = [
  "DynamicUser=yes",
  "PrivateTmp=yes",
  "PrivateDevices=yes",
  "ProtectHome=yes",
  "ProtectSystem=strict",
  "NoNewPrivileges=yes",
  "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
  "MemoryMax=640M",
  "TasksMax=48",
  "RuntimeMaxSec=970",
  "LimitFSIZE=251658240",
  "UMask=0077",
  "WorkingDirectory=/tmp",
  "LoadCredential=bili:/root/.bili-ai/credentials.json"
];
function startWorker(bvid,key) {
  const child=spawn('/usr/bin/systemd-run',[
    '--quiet','--wait','--pipe','--collect',...limits.map(x=>'-p'+x),
    '--setenv=DSH_HOME=/tmp','/usr/bin/node','/opt/whale-bili/local-watch.mjs',bvid
  ],{stdio:['pipe','pipe','ignore']});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const job={views:new Map(),busy:true};
  jobs.set(key,job);
  const close=()=>{
    clearTimeout(job.expiry);
    if (jobs.get(key)===job) jobs.delete(key);
    child.stdin.destroy();
    child.kill();
    if (job.dir) fs.rm(job.dir,{recursive:true,force:true}).catch(()=>{});
  };
  job.close=close;
  child.on('error',close);
  child.stdin.on('error',close);
  async function read(ms) {
    const timer=setTimeout(close,ms);
    try {
      const {value,done}=await lines.next();
      if (done || value.length>8*1024*1024) throw Error();
      return JSON.parse(value);
    } finally { clearTimeout(timer); }
  }
  job.ready=read(360000).then(data=>{
    job.expiry=setTimeout(close,data.error?30000:600000).unref();
    return data;
  }).catch(()=>{close();return {error:'worker_failed'};});
  job.render=async(mode,at)=>{
    child.stdin.write(JSON.stringify({mode,at})+'\n');
    const response=await read(120000);
    if (response.error) return response;
    job.dir ??= await fs.mkdtemp('/tmp/whale-bili-');
    const sheets=[];
    for (const {jpeg,...part} of response.sheets) {
      const buf=Buffer.from(jpeg,'base64');
      if (buf.length<100 || buf.readUInt16BE(0)!==0xffd8) throw Error();
      part.image=job.dir+'/'+mode+'-'+(at??0)+'-'+sheets.length+'.jpg';
      await fs.writeFile(part.image,buf,{mode:0o600,flag:'wx'});
      sheets.push(part);
    }
    return sheets.length===1?sheets[0]:{sheets};
  };
  return job;
}

export function compactVideo({subtitles=[],...data}, at) {
  if (at!=null) {
    const lines = subtitles.filter(([s])=>s>=at && s<at+60);
    return {from:at,excerpt:lines.map(([s,t])=>s+' '+t).join('\n'),
      ...(lines.length?{}:{error:'no_subtitles_in_range'})};
  }
  return {...data,subtitleCount:subtitles.length,subtitles,
    subtitleStatus:subtitles.length?'all_available':'unavailable'};
}

export async function biliVideo(bridge, body, fetchImpl = fetch) {
  const {chatId,sessionId,bvid,at,mid,traceId} = body;
  const mode=body.mode ?? (at==null?'overview':'subtitles');
  if (!['overview','detail','frame','subtitles'].includes(mode) || (mode==='overview')!==(at==null))
    return {error:'invalid_video_request'};
  if (!isValidBiliInput(bvid) ||
      (at!=null && (!Number.isInteger(at) || at<0 || at>3600))) return {error:'invalid_video_request'};
  const turn=bridge.turnTrace.find(chatId,mid);
  const active=bridge.control.recent.get(traceId);
  if (!turn || !traceId || turn.traceId!==traceId || !sessionId || active?.sid!==sessionId ||
      active.chat!==chatId || active.mid!==String(mid) || active.ended ||
      Date.now()-turn.prepared>900000) return {error:'current_turn_required'};
  if (bridge.cfg.behavior.dryRun) return {error:'dry_run'};
  if (!bridge.isOwnerAuthorizedTurn(chatId)) return {error:'owner_only'};
  if (chatId.startsWith('group:')) {
    const row=bridge.storage.db.prepare('SELECT user_id FROM messages WHERE chat_id=? AND message_id=? AND is_bot=0').get(chatId,String(mid));
    if (String(row?.user_id)!==String(bridge.resolvePrimaryOwnerQQ())) return {error:'owner_only'};
  }
  const resolvedBvid = await resolveBiliInput(bvid, fetchImpl);
  if (!resolvedBvid) return {error:'invalid_video_request'};
  const key=JSON.stringify([chatId,sessionId,resolvedBvid]);
  let job=jobs.get(key);
  if (job) { jobs.delete(key); jobs.set(key,job); }
  const id=JSON.stringify([mode,at]);
  let result=job?.views.get(id);
  if (!result) {
    if ([...jobs.values()].some(j=>j.busy)) return {error:'video_busy'};
    if (!job) {
      if (jobs.size>=3) jobs.values().next().value.close();
      job=startWorker(resolvedBvid,key);
    }
    if (job.views.size>=32) return {error:'view_limit'};
    job.busy=true;
    result=job.ready.then(async data=>{
      if (mode==='subtitles') return compactVideo(data,at);
      const overview=mode==='overview'?compactVideo(data):{};
      if (data.error) return {...overview,error:data.error};
      if (at!=null && at>=data.duration) return {error:'invalid_timestamp',duration:data.duration};
      const view=await job.render(mode,at);
      return {...overview,...view};
    }).catch(()=>({error:'worker_failed'})).finally(()=>{job.busy=false;});
    job.views.set(id,result);
  }
  return await Promise.race([result,delay(42000,null,{ref:false})]) ??
    {status:'processing',next:'同一参数继续查询，不重新下载'};
}
