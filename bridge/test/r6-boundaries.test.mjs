import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeOutboundLeak } from '../src/bridge.mjs';
import { WindowSync } from '../src/window-sync.mjs';
import { SmallLlmClient } from '../src/small-llm.mjs';
import { runQzoneTick } from '../../tools/qzone/plugin/index.js';

test('reject standalone recall marker, preserve discussion', () => {
  const msg = '[The message was recalled by the sender]';
  for (const x of [msg, '[CQ:reply,id=1]'+msg, [{type:'reply'}, {type:'at'},
    ...[msg.slice(0,10), msg.slice(10)].map(text=>({type:'text',data:{text}}))]]) {
    assert.equal(sanitizeOutboundLeak(x).reason, 'recall_placeholder');
  }
  assert.equal(sanitizeOutboundLeak('ref '+msg).drop,false);
});

test('compaction protects marker from in-flight ack',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sync=new WindowSync(db);
  const stage=(seq,generation)=>sync.stage({traceId:String(seq),bot:'11111',current:{seq,chat_id:'private:22222'},sid:'s',
    windowInfo:{identity:'owner:22222',generation,hostGeneration:generation}});
  stage(1,0);
  sync.ack('1',{windowGen:0});
  stage(2,0);
  assert.ok(sync.markCompacted({bot:'11111',chatId:'private:22222',ownerQQs:['22222']}));
  assert.ok(sync.ack('2',{windowGen:0}).staleGeneration);
  const row=()=>db.prepare('SELECT * FROM whale_window_state').get();
  assert.equal(row().last_ack_seq,1);
  assert.equal(row().pending_compact,1);
  stage(3,1);
  sync.ack('3',{windowGen:1});
  assert.equal(row().last_ack_seq,3);
  assert.equal(row().pending_compact,0);
});

test('unconfigured origins share cap and stats roll daily', async()=>{
  const client=new SmallLlmClient({now:()=>1700000000000, limits:{unknown:{maxDailyCalls:1}},
    runner:async p=>{assert.equal(p.maxTokens,1);return {ok:true};}});
  assert.ok((await client.run({maxTokens:-2},{origin:'constructor'})).ok);
  assert.ok((await client.run({},{origin:'not-configured'})).skipped);
  assert.equal(client.stats(1700086400000).origins.unknown.dailyCalls,0);
});

test('Qzone retries only definite rejection, bounded per logical day',async()=>{
  let plan={},result=false;
  const run=async m=>(await runQzoneTick({sessionController:{prompt:async()=>result}},{
    cfg:{enabled:true},plan,savePlan:p=>{plan=p;},logger:{},readToken:()=>'',
    nowMs:Date.parse('2026-12-31T03:00:00+08:00')+60000*m,
    fetchImpl:async()=>({ok:true,json:async()=>({hasActivity:true,streamText:''})})
  })).status;
  for(const m of [0,2,7]) assert.equal(await run(m),'rejected');
  assert.equal(await run(15),'not-due');
  for(const [r,status] of [[{ok:false},'prompt-unknown'],[{blocked:true,accepted:false},'blocked']]){
    plan={}; result=r;
    assert.equal(await run(0),status);
    assert.equal(await run(10),'not-due');
  }
});
