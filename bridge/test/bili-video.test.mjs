import { test } from 'node:test';
import assert from 'node:assert/strict';
import { biliVideo, compactVideo, resolveBiliInput, isValidBiliInput, searchBili } from '../src/bili-video.mjs';
import {createVideoReview,videoOutput} from '../adapters/dsh-bridge-context/video-review.mjs';

const gridSet=n=>({duration:n*600,subtitleCount:1,subtitles:[[0,'x']],
  sheets:Array.from({length:n},(_,i)=>({from:i*600,to:(i+1)*600,
    image:'/tmp/whale-bili-Abc123/overview-0-'+i+'.jpg',times:Array(9).fill(0)}))})
test('review dispatches each grid once with the current agent policy and reports missing results',async()=>{
  for (const n of [1,2,6]){
    const exec={agent:{},toolSet:{},signal:new AbortController().signal}
    const turn={},data=gridSet(n)
    if(n===1){Object.assign(data,data.sheets[0]);delete data.sheets}
    let batches=0
    const review=createVideoReview({async execute({calls,agent,toolSet,signal}){
      batches++
      assert.equal(agent,exec.agent)
      assert.equal(toolSet,exec.toolSet)
      assert.equal(signal,exec.signal)
      assert.equal(calls.length,n)
      assert.equal(new Set(calls.map(c=>JSON.parse(c.arguments).path)).size,n)
      return {results:calls.map((c,i)=>({callId:c.id,result:{isError:i===1,
        content:[{type:'text',text:String(i)+' frame'}]}})).reverse()}
    }})
    const [out,again]=await Promise.all([1,2].map(()=>review(data,exec,turn,()=>true)))
    assert.deepEqual(out,again)
    assert.equal(batches,1)
    assert.equal(out.sheetCount,n)
    assert.equal(out.sheetsRead,n===1?1:n-1)
    assert.equal(out.status,n===1?'ok':'partial')
    assert.equal(out.views[0].description,'0 frame')
    assert.ok(!JSON.stringify(out).includes('/tmp/'))
  }
})

test('stale sessions and unexpected paths never dispatch vision requests',async()=>{
  let calls=0
  const review=createVideoReview({execute(){calls++}})
  const data=gridSet(2)
  assert.equal((await review(data,{}, {},()=>false)).status,'error')
  data.sheets[1].image='/tmp/outside.jpg'
  assert.equal((await review(data,{}, {},()=>true)).status,'error')
  assert.equal(calls,0)
})

test('long transcripts reach the next step exactly once with all timestamps',()=>{
  const data=compactVideo({subtitles:Array.from({length:5010},(_,i)=>[i/2,'x'.repeat(201)])})
  const contexts=[]
  const out=videoOutput(data,{deferContext:c=>contexts.push(c)})
  assert.equal(contexts.length,1)
  assert.equal(JSON.parse(out.text).subtitles,undefined)
  assert.deepEqual(JSON.parse(contexts[0].content[0].text.split('\n')[1]),data.subtitles)
})

test('BV tool rejects invalid identifiers, stale turns, non-owner access and dry runs before launching anything',async()=>{
  for (const bvid of ['https://example.org','../','BV1MpoXBqEWX;id',null,[]]) {
    assert.equal((await biliVideo({}, {bvid})).error,'invalid_video_request');
  }
  const request={bvid:'BV1MpoXBqEWX',chatId:'private:test',sessionId:'s',traceId:'t',mid:'m'};
  const active={sid:'s',chat:request.chatId,mid:'m'};
  const bridge={turnTrace:{find:()=>({traceId:'t',prepared:Date.now()})},
    control:{recent:new Map([['t',active]])},cfg:{behavior:{}},isOwnerAuthorizedTurn:()=>false};
  assert.equal((await biliVideo(bridge,{...request,at:-1})).error,'invalid_video_request');
  assert.equal((await biliVideo(bridge,{...request,sessionId:'x'})).error,'current_turn_required');
  assert.equal((await biliVideo(bridge,request)).error,'owner_only');
  bridge.cfg.behavior.dryRun=true;
  assert.equal((await biliVideo(bridge,request)).error,'dry_run');
  active.ended=true;
  assert.equal((await biliVideo(bridge,request)).error,'current_turn_required');
});
test('overview keeps every available subtitle and follow-up minutes are not clipped',()=>{
  const data={subtitles:Array.from({length:565},(_,i)=>[i+0.25,'x'.repeat(100)]),image:'sheet.jpg'};
  const out=compactVideo(data);
  assert.deepEqual(out.subtitles,data.subtitles);
  assert.equal(out.subtitleCount,565);
  assert.equal(out.subtitleStatus,'all_available');
  assert.equal(compactVideo({}).subtitleStatus,'unavailable');
  const page=compactVideo(data,510);
  assert.equal(page.image,undefined);
  assert.equal(page.excerpt.split('\n').length,55);
  assert.ok(page.excerpt.startsWith('510.25 ') && page.excerpt.endsWith('564.25 '+'x'.repeat(100)));
  assert.equal(compactVideo(data,600).error,'no_subtitles_in_range');
});

import { framePlan } from '../../tools/bili/commands/frame-plan.mjs';
test('overview divides the whole video evenly across one grid per started ten minutes',()=>{
  for (const [duration,count] of [[1,1],[600,1],[601,2],[660,2],[711,2],[1200,2],[1201,3],[1494,3],[3600,6]]) {
    const plan=framePlan(duration);
    assert.equal(plan.length,count);
    assert.equal(plan.at(-1).to,duration);
    assert.equal(plan[0].from,0);
    for (const [i,{from,to,times}] of plan.entries()) {
      if(i) assert.equal(from,plan[i-1].to);
      assert.ok(Math.abs(to-from-duration/count)<1e-9);
      assert.equal(times.length,9);
      assert.ok(times.every(t=>t>=from && t<to));
      times.forEach((t,j)=>assert.ok(Math.abs(t-Math.min(duration-0.08,(9*i+j+0.5)*duration/(9*count)))<0.001));
    }
  }
  assert.deepEqual(framePlan(660).map(s=>[s.from,s.to]),[[0,330],[330,660]]);
  assert.deepEqual(framePlan(711).map(s=>[s.from,s.to]),[[0,355.5],[355.5,711]]);
});
test('detail includes the target, clamps edges, and single frames use only one time',()=>{
  assert.deepEqual(framePlan(1494,'detail',120)[0].times,[90,97.5,105,112.5,120,127.5,135,142.5,150]);
  assert.deepEqual(framePlan(1494,'frame',120)[0].times,[120]);
  for (const at of [0,3,1493]) assert.ok(framePlan(1494,'detail',at)[0].times.includes(at));
  assert.throws(()=>framePlan(1494,'frame',1494));
});

test('resolveBiliInput supports BV, full URL, and b23 short links while rejecting unsafe URLs',async()=>{
  assert.equal(await resolveBiliInput('BV1J8SYzvEia'),'BV1J8SYzvEia');
  assert.equal(await resolveBiliInput('https://www.bilibili.com/video/BV1J8SYzvEia?p=1'),'BV1J8SYzvEia');
  assert.equal(await resolveBiliInput('https://m.bilibili.com/video/BV1J8SYzvEia/'),'BV1J8SYzvEia');
  const resolved=await resolveBiliInput('https://b23.tv/FewZzPz',async()=>({
    headers:new Headers({location:'https://www.bilibili.com/video/BV1J8SYzvEia?from=qq'})
  }));
  assert.equal(resolved,'BV1J8SYzvEia');
  const badRedirect=await resolveBiliInput('https://b23.tv/FewZzPz',async()=>({
    headers:new Headers({location:'https://evil.example/video/BV1J8SYzvEia'})
  }));
  assert.equal(badRedirect,null);
  for(const bad of ['https://example.org','https://b23.tv/../../etc','https://b23.tv/a;id','../BV1J8SYzvEia']){
    assert.equal(isValidBiliInput(bad),false);
  }
  let fetched=false;
  const bridge={turnTrace:{find:()=>({traceId:'t',prepared:Date.now()})},
    control:{recent:new Map([['t',{sid:'s',chat:'private:1',mid:'m'}]])},
    cfg:{behavior:{}},isOwnerAuthorizedTurn:()=>false};
  assert.equal((await biliVideo(bridge,{bvid:'https://b23.tv/FewZzPz',chatId:'private:1',sessionId:'s',traceId:'t',mid:'m'},
    async()=>{fetched=true;return {};})).error,'owner_only');
  assert.equal(fetched,false);
});

test('searchBili validates turn, dryRun, query and executes without shell',async()=>{
  const sessionId='onebot-group-11111-test';
  const base={traceId:'t',chatId:'group:11111',sessionId,mid:'10'};
  const calls=[];
  const bridge={
    turnTrace:{find:()=>({traceId:'t',prepared:Date.now()})},
    control:{recent:new Map([['t',{sid:sessionId,chat:base.chatId,mid:'10'}]])},
    storage:{db:{prepare:()=>({all:()=>[{user_id:'22222'}]})}},
    cfg:{behavior:{}},
    runExec:async(cmd,args,opts)=>{calls.push([cmd,args,opts]);return {stdout:'搜索结果行1\n搜索结果行2'};},
  };
  assert.equal((await searchBili(bridge,{...base,query:''})).error,'invalid_request');
  assert.equal((await searchBili(bridge,{...base,query:'--flag'})).error,'invalid_request');
  assert.equal((await searchBili(bridge,{...base,query:'MC',page:4})).error,'invalid_request');
  const ok=await searchBili(bridge,{...base,query:'MC 圣诞',page:2});
  assert.equal(ok.status,'ok');
  assert.match(ok.text,/搜索结果行1/);
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],'/usr/bin/node');
  assert.equal(calls[0][1][1],'MC 圣诞');
  assert.equal(calls[0][1][2],'2');
  bridge.cfg.behavior.dryRun=true;
  assert.equal((await searchBili(bridge,{...base,query:'MC'})).error,'dry_run');
  assert.equal((await searchBili(bridge,{...base,chatId:'group:99999',query:'MC'})).error,'current_turn_required');
});

test('QQ uses shared interval plan and review, marks missing transcript, never replays calls',async()=>{
  const sheets=framePlan(660).map((s,i)=>({...s,image:'/tmp/whale-video-Qq1234/overview-0-'+i+'.jpg'}))
  const data={duration:660,sheets,source:'qq',subtitleStatus:'unavailable',audio:false}
  let seen=0
  const review=createVideoReview({async execute({calls}){
    seen+=calls.length
    return {results:calls.map(c=>({callId:c.id,result:{content:[{type:'text',text:'ok'}]}}))}
  }})
  const turn={}
  for(let i=0;i<2;i++){
    const out=await review(data,{},turn,()=>true)
    assert.equal(out.status,'partial')
    assert.equal(out.sheetsRead,2)
    assert.equal(out.views[1].from,330)
    assert.equal(out.audio,false)
    assert.ok(!JSON.stringify(out).includes('/tmp/'))
  }
  assert.equal(seen,2)
})
