import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {observeTools} from '../adapters/dsh-bridge-context/tool-observer.mjs';
import {auditDeliveryRecords,auditSqliteReadOnly} from '../src/delivery-audit.mjs';

const call={type:'tool/call',data:{turn:1,callId:'opaque',name:'bash'}};
const result=(failed=false)=>({type:'tool/result',data:{turn:1,message:{toolCallId:'opaque',isError:failed}}});

test('early result pairs once, isolated by turn and unrecoverable after end', t=>{
  const rows=[],obs=observeTools('','',x=>rows.push(x));
  t.after(()=>obs.close());
  const a={traceId:'a',turn:1,sid:'a'},b={traceId:'b',turn:1,sid:'b'};
  obs.event(a,result(true));
  obs.event(a,result(false));
  obs.event(b,call);
  obs.event(b,result());
  obs.event(a,call);
  obs.event(a,result());
  obs.end(a,'ok',{id:'a',surface:{nodes:[0,1]},eventAt:n=>[result(true),call][n]});
  obs.event(a,call);
  obs.event(a,result());
  obs.end(b,'ok');
  assert.deepEqual(rows.map(r=>r.state),['ok','error',undefined]);
  assert.deepEqual(rows[2].checks,[[rows[1].call,3]]);
  assert.ok(!JSON.stringify(rows).includes('opaque'));
});

test('unpaired result does not manufacture a tool, late result cannot change cancellation', t=>{
  const rows=[],obs=observeTools('','',x=>rows.push(x));
  t.after(()=>obs.close());
  const a={traceId:'a',turn:1},b={traceId:'b',turn:1};
  obs.event(a,result());
  obs.end(a,'ok');
  obs.event(a,call);
  obs.event(b,call);
  obs.end(b,'cancelled');
  obs.event(b,result());
  assert.deepEqual(rows.map(r=>r.state),['cancelled']);
});

test('legacy scoped and unscoped audit keys remain distinct; group data never returned',()=>{
  const turns=[{chat:'group:secret-a',channel:'group',replyKeys:['same']}];
  const messages=['group:secret-a','group:secret-b'].map(chat=>({channel:'group',chat,midKey:'same'}));
  const report=auditDeliveryRecords({turns,messages});
  assert.equal(report.deliveryAnomalies.sentUnattributed,1);
  assert.equal(report.deliveryAnomalies.duplicateConfirmations,0);
  assert.ok(!JSON.stringify(report).includes('secret-'));
  const old=auditDeliveryRecords({turns:[{channel:'group',replyKeys:['x']}],messages:[{channel:'group',midKey:'x'}]});
  assert.equal(old.deliveryAnomalies.sentUnattributed,0);
});

test('read-only adapter binds chat and respects millisecond half-open boundaries',t=>{
  const dir=mkdtempSync(join(tmpdir(),'audit-r6-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const gatewayDbPath=join(dir,'fixture.sqlite');
  const db=new DatabaseSync(gatewayDbPath);
  try{
    db.exec(`CREATE TABLE console_turns(trace TEXT,chat TEXT,at INTEGER,body TEXT);
      CREATE TABLE messages(seq INTEGER PRIMARY KEY,chat_type TEXT,chat_id TEXT,message_id TEXT,ts INTEGER,raw_text TEXT,text_summary TEXT,is_bot INTEGER);`);
    db.prepare('INSERT INTO console_turns VALUES(?,?,?,?)').run('t','group:a',2000,JSON.stringify({replies:['x']}));
    const insert=db.prepare("INSERT INTO messages(chat_type,chat_id,message_id,ts,is_bot) VALUES('group',?,'x',?,1)");
    for(const [scope,ts] of [['a',1],['a',2],['b',2],['a',3]])insert.run('group:'+scope,ts);
  }finally{db.close()}
  for(const untilMs of [2501,3000]){
    const {deliveryAnomalies:a}=auditSqliteReadOnly({gatewayDbPath,sinceMs:1001,untilMs});
    assert.equal(a.duplicateConfirmations,0);
    assert.equal(a.sentUnattributed,1);
  }
});
