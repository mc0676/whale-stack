import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import { readFileSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHealthHistory } from '../../modules/health-history/index.mjs';
import { OBSERVED_NAMES, TOOL_STATES } from '../../modules/tool-trace/constants.mjs';

const day=86400000;
export function openHealth(bridge, now=Date.now) {
  const file=bridge.cfg.storage.dbPath;
  if(!file || file===':memory:')return;
  const dir=dirname(file);
  const secret=readFileSync(join(dir,'health-history.key'));
  if(secret.length!==32)throw Error('health key unavailable');
  const id=(type,value)=>type+'_'+createHmac('sha256',secret).update(type+'\0'+value).digest('hex').slice(0,32);
  const path=join(dir,'health-history.db');
  closeSync(openSync(path,'a',0o600));
  const db=new DatabaseSync(path);
  let history,timer,errors=0;
  function track(result){
    if(result?.ok)return true;
    if(++errors===1)bridge.logger?.warn?.('[health] metadata write failed');
    return false;
  }
  function record(t){
    if(!t?.trace || !Number.isSafeInteger(t.at) || t.at<now()-30*day)return;
    const channel=String(t.chat).split(':')[0];
    return track(history.recordTurn({id:id('turn',t.trace),
      channel:['group','private','bili'].includes(channel)?channel:'other',
      at:t.at,endedAt:t.endedAt??null,status:t.status,
      replyCount:Array.isArray(t.replies)?t.replies.length:null}));
  }
  function tool(b){
    const t=bridge.control.recent.get(b?.traceId);
    if(!t || !b.traceId || typeof b.call!=='string' || !/^[a-f0-9-]{36}$/.test(b.call) ||
        !OBSERVED_NAMES.includes(b.name) || !Object.values(TOOL_STATES).includes(b.state) ||
        !Number.isSafeInteger(b.startedAt) || b.startedAt<t.at-2000 ||
        b.startedAt>now()+1000 || b.startedAt<now()-3600000 ||
        (t.endedAt && b.startedAt>t.endedAt+1000) ||
        !(b.finishedAt===null && ['timeout','unobservable'].includes(b.state)) &&
        (!Number.isSafeInteger(b.finishedAt)||b.finishedAt<b.startedAt||b.finishedAt>now()+1000))return false;
    return track(history.recordTool({id:id('call',b.call),turnId:id('turn',t.trace),
      name:b.name,state:b.state,startedAt:b.startedAt,finishedAt:b.finishedAt,retryOf:null}));
  }
  try{
    db.exec('PRAGMA busy_timeout=25; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
    history=createHealthHistory({db,now});
    if(!track(history.prune())||!track(history.heartbeat(now())))throw Error('health unavailable');
    // Import only the scalar status of retained turns. Never backfill tool observations or coverage.
    for(const t of bridge.control.recent.values())record(t);
    let ticks=0;
    timer=setInterval(()=>{
      track(history.heartbeat(now()));
      if(++ticks%60===0)track(history.prune());
    },60000);
    timer.unref();
    return {record,tool,snapshot(from,to){
      const data=history.snapshot({from,to});
      return {...data,history:true,writeErrors:errors};
    },close(){clearInterval(timer);history.close();db.close()}};
  }catch(e){clearInterval(timer);db.close();throw e}
}
