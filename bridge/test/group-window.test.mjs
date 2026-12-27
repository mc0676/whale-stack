import test from 'node:test';
import assert from 'node:assert/strict';
import { groupWindowPolicy, groupWindowDecision } from '../src/group-window.mjs';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('group window thresholds use real input, not output or temporary tool peaks', () => {
  const decide = (input, gap) => groupWindowPolicy({
    sid: 'window', at: 1000, requests: [{input, output: 9000}, {input: 79000}]
  }, 1000 + gap);
  assert.equal(decide(29999, 900000).factor, 1);
  assert.equal(decide(30000, 899999).factor, 1);
  assert.equal(decide(30000, 900000).factor, 0.5);
  assert.equal(decide(39999, 900001).rotate, false);
  assert.equal(decide(40000, 1).rotate, true);
  assert.equal(decide(40000, 1).factor, 1);
});

test('missing meter or clock regression keeps normal behavior', () => {
  for (const state of [null, {}, {sid:'window',at:10,requests:[]},
    {sid:'window',at:11,requests:[{input:50000}]}]) {
    assert.deepEqual(groupWindowPolicy(state, 10), {factor:1, rotate:false, input:0});
  }
});

test('rotation requires a completed turn and the current group mapping', () => {
  const t={ chat:'group:1',sid:'s',at:1,requests:[{input:40000}] };
  const prior=new Map([['turn',t]]);
  assert.equal(groupWindowDecision(prior,t.chat,'s',5),false);
  t.ended=true;
  assert.equal(groupWindowDecision(prior,t.chat,'s',5),true);
  for(const chat of ['group:2','private:1','bili:owner'])assert.equal(groupWindowDecision(prior,chat,'s',5),false);
  assert.equal(groupWindowDecision(prior,t.chat,'fresh',5),false);
});

test('QQ host check coalesces concurrent resets, preserves active sessions and fails open', async () => {
  const patch=readFileSync(new URL('../../packaging/patches/dsh-onebot-qq@0.11.3.patch',import.meta.url),'utf8');
  const method=patch.slice(patch.indexOf('+    async rotateGroupIfDue'),patch.indexOf('     async processInbound(inbound)')).replace(/^\+/gm,'');
  let count=0, calls=0, mode='rotate', sid='s';
  const host=vm.runInNewContext('({'+method+'})',{
    AbortSignal,process:{env:{}},console:{info(){},warn(){}},
    fetch:async()=>{calls++;if(mode==='error')throw Error();if(mode==='changed')sid='new';
      if(mode==='busy')host.chats.set('group:1',{busy:true});
      return {ok:true,json:async()=>({rotate:mode!=='keep'})};}
  });
  host.chats=new Map();
  host.registry={resetChat:async()=>{count++}};
  host.sessionIdFromMapping=async()=>sid;
  const run=()=>host.rotateGroupIfDue({kind:'group',chatId:'group:1'});
  await host.rotateGroupIfDue({kind:'private',chatId:'private:1'});
  await Promise.all([run(),run()]);
  assert.equal(count,1);assert.equal(calls,1);
  for(mode of ['error','keep','changed','busy'])await run();
  assert.equal(calls,5);
  for(const state of [{busy:true},{agent:{status:'running'}},{pendingTurnRoles:['member']}]){
    host.chats.set('group:1',state);await run();
  }
  assert.equal(count,1);assert.equal(calls,5);
});
