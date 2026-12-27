import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {qqAction,shareVideo} from '../src/qq-actions.mjs';
import {registerMemory} from '../../memory/plugin/memory-tool.mjs';

function transport(){
  const sessionId='onebot-group-11111-test';
  const b={traceId:'t',chatId:'group:11111',sessionId,mid:'10'};
  const turn={traceId:'t',prepared:Date.now()};
  const active={sid:sessionId,chat:b.chatId,mid:'10'};
  const calls=[];
  const bridge={turnTrace:{find:()=>turn},control:{recent:new Map([['t',active]])},
    storage:{db:{prepare:()=>({all:()=>[{user_id:'22222'}]})}},
    cfg:{behavior:{adminUsers:['22222']}},resolvePrimaryOwnerQQ:()=>'22222',
    callUpstream:async(name,args)=>{calls.push([name,args]);return [];},
    runExec:async(cmd,args,opts)=>{calls.push([cmd,args,JSON.parse(opts.input)]);return {stdout:JSON.stringify({id:'job',state:'queued'})};}};
  return {bridge,b,calls,active};
}
test('QQ returns only authorized current-turn data, even with extraneous group and file identifiers',async()=>{
  const {bridge,b,calls,active}=transport();
  const res=await qqAction(bridge,{...b,op:'members',group_id:99999,file_id:'other'});
  assert.equal(res.status,'empty');
  assert.deepEqual(calls,[['get_group_member_list',{group_id:11111}]]);
  assert.equal((await qqAction(bridge,{...b,chatId:'group:99999'})).error,'current_turn_required');
  assert.equal((await qqAction(bridge,{...b,op:'member'})).error,'invalid_qq');
  active.ended=true;
  assert.equal((await qqAction(bridge,b,true)).error,'current_turn_required');
  assert.equal(calls.length,1);
});
test('draw binds destination, deduplicates requests and blocks arbitrary references',async()=>{
  const {bridge,b,calls}=transport();
  const opts={...b,prompt:'test'};
  assert.equal((await qqAction(bridge,{...opts,private:'12345'},true)).error,'invalid_request');
  for(const ref of ['https://example.com/ref','/etc/test','../secret'])
    assert.equal((await qqAction(bridge,{...opts,refs:[ref]},true)).error,'reference_unavailable');
  assert.equal(calls.length,0);
  const res=await Promise.all([qqAction(bridge,opts,true),qqAction(bridge,opts,true)]);
  assert.equal(calls.length,1);
  assert.equal(res[0].status,'queued');
  assert.equal(res[1].reused,true);
  assert.deepEqual(calls[0][2],['test','--group','11111']);
  assert.equal((await qqAction(bridge,opts,true)).reused,true);
});
test('draw resolves relative appearance/chars refs and returns hint on missing ref',async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'whale-draw-ref-'));
  const prevHome=process.env.DSH_HOME;
  process.env.DSH_HOME=tmp;
  try{
    fs.mkdirSync(path.join(tmp,'appearance'),{recursive:true});
    const refFile=path.join(tmp,'appearance','q.png');
    fs.writeFileSync(refFile,Buffer.from('img'));
    const {bridge,b,calls}=transport();
    const bad=await qqAction(bridge,{...b,prompt:'test',refs:['../secret']},true);
    assert.equal(bad.error,'reference_unavailable');
    assert.match(bad.hint,/如实告知/);
    const ok=await qqAction(bridge,{...b,prompt:'test',refs:['appearance/q.png']},true);
    assert.equal(ok.status,'queued');
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0][2],['test','--group','11111','--ref',fs.realpathSync(refFile)]);
  }finally{
    if(prevHome===undefined)delete process.env.DSH_HOME;
    else process.env.DSH_HOME=prevHome;
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('draw and member tools enforce dry run and permissions',async()=>{
  const {bridge,b,calls}=transport();
  bridge.cfg.behavior.dryRun=true;
  assert.equal((await qqAction(bridge,b,true)).error,'dry_run');
  bridge.cfg.behavior={adminUsers:[]};bridge.resolvePrimaryOwnerQQ=()=>'33333';
  for(const draw of [true,false])assert.equal((await qqAction(bridge,b,draw)).error,'forbidden');
  assert.equal(calls.length,0);
});
test('memory distinguishes permission, anchor, timeout and empty results',async()=>{
  let tool;
  const mock={on(){},tools:{register(x){if(x.name==='whale_memory')tool=x;}}};
  let state='anchor_missing';
  const bind=registerMemory(mock,'','',async req=>req.op==='anchor'?
    (state==='anchor_missing'?{status:state}:{status:'ok',mid:'10'}):{status:state});
  const agent={session:{id:'onebot-group-11111-current'}};
  const query=async()=>JSON.parse((await tool.execute({action:'today'},{agent})).text).status;
  assert.equal(await query(),'forbidden');
  bind(agent,'10');
  assert.equal(await query(),'anchor_missing');
  for(state of ['timeout','backend_error','limit_reached','empty'])assert.equal(await query(),state);
});

test('video recipient comes only from the live group or private turn',async()=>{
  for(const group of [true,false]){
    const {bridge,b,calls,active}=transport();
    if(!group){
      active.sid=b.sessionId='onebot-private-22222-test';
      active.chat=b.chatId='private:22222';
    }
    bridge.callUpstream=async(action,args)=>{calls.push([action,args]);return {message_id:1}};
    const req={...b,video:'BV1bUSHzXECa'};
    const build=async()=>[];
    for(const extra of [{group_id:33333},{user_id:33333},{target:'group:33333'},{chatId:'group:33333'},{sessionId:'onebot-group-33333-test'},{traceId:'stale'}])
      assert.equal((await shareVideo(bridge,{...req,...extra},()=>false,build)).status,'error');
    assert.equal(calls.length,0);
    assert.equal((await shareVideo(bridge,req,()=>false,build)).status,'sent');
    assert.equal((await shareVideo(bridge,req,()=>false,build)).error,'already_submitted');
    assert.deepEqual(calls,[[group?'send_group_msg':'send_private_msg',group?{group_id:11111,message:[]}:{user_id:22222,message:[]}]]);
  }
});
test('video refuses expired, disconnected or dry-run turns, including changes during preparation',async()=>{
  for(const mode of ['expired','closed','dry','replaced']){
    const {bridge,b,calls,active}=transport();
    const result=await shareVideo(bridge,{...b,video:'BV1bUSHzXECa'},()=>mode==='closed',async()=>{
      if(mode==='expired')active.ended=true;
      if(mode==='dry')bridge.cfg.behavior.dryRun=true;
      if(mode==='replaced')bridge.control.recent.set(b.traceId,{...active});
      return [];
    });
    assert.equal(result.status,'error');
    assert.equal(calls.length,0);
  }
});
test('card fallback keeps the group and never retries an uncertain send',async t=>{
  const {bridge,b,calls}=transport();
  t.mock.method(globalThis,'fetch',async url=>({json:async()=>String(url).includes('/view?')?
    {code:0,data:{bvid:'BV1bUSHzXECa',aid:1,duration:1}}:{code:-1}}));
  const req={...b,video:'BV1bUSHzXECa'};
  assert.equal((await shareVideo(bridge,req)).error,'submission_unconfirmed');
  assert.equal((await shareVideo(bridge,req)).error,'already_submitted');
  assert.deepEqual(calls.map(c=>c[0]),['send_packet','send_group_msg']);
  assert.equal(calls[1][1].group_id,11111);
  assert.match(calls[1][1].message.at(-1).data.text,/BV1bUSHzXECa/);
});
