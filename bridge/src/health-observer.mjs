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
  let putCheck, readChecks, getTurnById;
  function resolveTurn(traceId){
    const mem=bridge.control?.recent?.get?.(traceId);
    if(mem)return mem;
    if(typeof traceId!=='string'||!traceId||traceId.length>256||!getTurnById)return null;
    try{
      const row=getTurnById.get(id('turn',traceId));
      return row?{trace:traceId,at:row.at,endedAt:row.ended_at??null}:null;
    }catch{
      return null;
    }
  }
  function reconcile(t,rows){
    if(!Array.isArray(rows)||rows.length>1024)return false;
    const ids=new Set();
    for(const row of rows){
      if(!Array.isArray(row)||row.length!==2||![1,2,3].includes(row[1]))return false;
      if(row[0]===null)continue;
      if(typeof row[0]!=='string'||!/^[a-f0-9-]{36}$/.test(row[0])||ids.has(row[0]))return false;
      ids.add(row[0]);
    }
    const tid=id('turn',t.trace);
    try{
      db.exec('SAVEPOINT tool_check');
      // One immutable reference per turn. An empty list is distinct from no report.
      if(!db.prepare('SELECT 1 FROM hh_tool_checks WHERE turn_id=? LIMIT 1').get(tid)){
        if(!db.prepare('SELECT 1 FROM hh_turns WHERE id=?').get(tid))throw Error('no turn');
        if(!rows.length)putCheck.run(tid,0,null,0);
        rows.forEach(([call,mask],i)=>putCheck.run(tid,i,call?id('call',call):null,mask));
      }
      db.exec('RELEASE tool_check');
      return true;
    }catch{
      try{db.exec('ROLLBACK TO tool_check; RELEASE tool_check')}catch{}
      return track(null);
    }
  }
  function tool(b){
    const t=resolveTurn(b?.traceId);
    if(t && b.traceId && Object.hasOwn(b,'checks'))return reconcile(t,b.checks);
    const hasRetry=b?.retryOf!==undefined && b?.retryOf!==null;
    if(hasRetry && (typeof b.retryOf!=='string'||!/^[a-f0-9-]{36}$/.test(b.retryOf)||b.retryOf===b.call))return false;
    if(!t || !b.traceId || typeof b.call!=='string' || !/^[a-f0-9-]{36}$/.test(b.call) ||
        !OBSERVED_NAMES.includes(b.name) || !Object.values(TOOL_STATES).includes(b.state) ||
        !Number.isSafeInteger(b.startedAt) || b.startedAt<t.at-2000 ||
        b.startedAt>now()+1000 || b.startedAt<now()-3600000 ||
        (t.endedAt && b.startedAt>t.endedAt+1000) ||
        !(b.finishedAt===null && ['timeout','unobservable','cancelled'].includes(b.state)) &&
        (!Number.isSafeInteger(b.finishedAt)||b.finishedAt<b.startedAt||b.finishedAt>now()+1000))return false;
    return track(history.recordTool({id:id('call',b.call),turnId:id('turn',t.trace),
      name:b.name,state:b.state,startedAt:b.startedAt,finishedAt:b.finishedAt,
      retryOf:hasRetry?id('call',b.retryOf):null}));
  }
  try{
    db.exec('PRAGMA busy_timeout=25; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
    history=createHealthHistory({db,now});
    db.exec(`CREATE TABLE IF NOT EXISTS hh_tool_checks(
      turn_id TEXT NOT NULL, ordinal INTEGER NOT NULL, call_id TEXT, flags INTEGER NOT NULL,
      PRIMARY KEY(turn_id,ordinal)) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS hh_checks_expire AFTER DELETE ON hh_turns BEGIN
        DELETE FROM hh_tool_checks WHERE turn_id=OLD.id;
      END;`);
    putCheck=db.prepare('INSERT INTO hh_tool_checks VALUES(?,?,?,?)');
    getTurnById=db.prepare('SELECT at,ended_at FROM hh_turns WHERE id=? LIMIT 1');
    // Join on both IDs at read time: a result may have arrived after its audit.
    readChecks=db.prepare(`SELECT c.turn_id AS tid,
      sum(c.flags>0) AS expected, count(CASE WHEN c.flags>0 AND s.id IS NOT NULL THEN 1 END) AS matched,
      sum(c.flags=1) AS noResult, sum(c.flags=2) AS resultOnly,
      sum(c.flags>0 AND c.call_id IS NULL) AS notObserved
      FROM hh_turns t JOIN hh_tool_checks c ON c.turn_id=t.id
      LEFT JOIN hh_tools s ON s.id=c.call_id AND s.turn_id=c.turn_id
      WHERE t.at>=? AND t.at<? GROUP BY c.turn_id`);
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
      try{
        const checks=new Map(readChecks.all(from,to).map(({tid,...counts})=>[tid,counts]));
        for(const turn of data.turns)turn.audit=checks.get(turn.id)??null;
      }catch{track(null)}
      return {...data,history:true,writeErrors:errors};
    },close(){clearInterval(timer);history.close();db.close()}};
  }catch(e){clearInterval(timer);db.close();throw e}
}
