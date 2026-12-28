import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openHealth} from '../src/health-observer.mjs';
import {healthSnapshot} from '../src/operator-panels.mjs';
import {observeTools} from '../adapters/dsh-bridge-context/tool-observer.mjs';

test('event to anonymous history: bounded scope, no payload or cost, stable join across restart',t=>{
  const dir=mkdtempSync(join(tmpdir(),'whale-health-'));
  const sentinel='DO_NOT_STORE_PRIVATE_MARKER';
  let clock=Date.now();
  const turn={trace:sentinel,chat:'group:'+sentinel,at:clock-5000,status:'已采用',replies:[],
    requests:[{model:sentinel,microCny:123}],sections:{direct:sentinel}};
  const b={cfg:{storage:{dbPath:join(dir,'gateway.db')}},control:{recent:new Map([[turn.trace,turn]])}};
  writeFileSync(join(dir,'health-history.key'),randomBytes(32));
  b.healthHistory=openHealth(b,()=>clock);
  const output=[];
  const watcher=observeTools('','',payload=>output.push(payload));
  t.after(()=>{watcher.close();b.healthHistory.close();rmSync(dir,{recursive:true,force:true})});
  const info={traceId:turn.trace,turn:2};
  const call=(id,name='bash')=>watcher.event(info,{type:'tool/call',data:{name,callId:id,turn:2,
    get args(){throw Error('arguments read')}}});
  const done=(id,n,err)=>watcher.event(info,{type:'tool/result',data:{turn:n,error:err,
    message:{toolCallId:id,isError:!!err,get content(){throw Error('result read')}}}});
  call('a');call('a');call('b',sentinel);done('a',1);done('b',2,{code:'ETIMEDOUT'});done('a',2);done('a',2);
  call('c');watcher.end(info,'completed');
  assert.deepEqual(output.map(x=>x.state),['timeout','ok','unobservable']);
  assert.equal(output[0].name,'unknown_tool');
  for(const item of output){
    assert.equal(b.healthHistory.tool({...item,name:sentinel}),false);
    assert.equal(b.healthHistory.tool({...item,traceId:'absent'}),false);
    assert.equal(b.healthHistory.tool({...item,startedAt:clock+9000}),false);
    assert.ok(b.healthHistory.tool(item));
    assert.ok(b.healthHistory.tool(item));
  }
  turn.status='已回复';turn.replies=[sentinel];turn.endedAt=clock+100;
  assert.ok(b.healthHistory.record(turn));
  clock+=1000;
  const data=healthSnapshot(b,clock,30);
  assert.equal(data.from,clock-30*86400000);
  assert.equal(data.turns.length,1);
  assert.equal(data.turns[0].replyCount,1);
  assert.deepEqual(data.turns[0].requests,[]);
  assert.equal(data.tools.length,3);
  assert.ok(data.tools.every(tool=>tool.turnId===data.turns[0].id));
  assert.equal(JSON.stringify(data).includes(sentinel),false);
  b.healthHistory.close();
  assert.equal(readFileSync(join(dir,'health-history.db')).includes(sentinel),false);
  b.healthHistory=openHealth(b,()=>clock);
  assert.deepEqual(healthSnapshot(b,clock,7).tools,data.tools);
  assert.equal(healthSnapshot(b,clock,999).from,clock-86400000);
  clock+=31*86400000;
  b.healthHistory.close();
  b.healthHistory=openHealth(b,()=>clock);
  assert.equal(healthSnapshot(b,clock,30).turns.length,0);
  assert.equal(healthSnapshot(b,clock,30).tools,null);
});
