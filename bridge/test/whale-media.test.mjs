import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CameraAdapter,describe,reserve} from '../src/whale-media.mjs';

function mock(extra={}) {
  const calls=[], deliveries=[];
  const adapter=new CameraAdapter({
    base:'https://camera.invalid/',allowed:()=>true,
    request:async action=>{calls.push(action);return action==='take'?{jpeg:'AAAA',question:''}:{id:'grant',ticket:'temporary'};},
    read:async()=> 'OK', charge:()=>true, audit:()=>{},
    send:async t=>{ deliveries.push(t); },...extra
  });
  return {adapter,calls,deliveries};
}

test('one link and one committed delivery',async()=>{
  const {adapter,calls,deliveries}=mock();
  await adapter.command('open');
  await adapter.pending;
  assert.deepEqual(calls,['issue','take','commit','sent']);
  assert.equal(deliveries.length,2);
  assert.ok(deliveries[0].includes('/#temporary'));
  assert.equal(deliveries[1],'相机 · OK');
});

test('revoked grant blocks result',async()=>{
  const {adapter,deliveries}=mock({request:async action=>{
    if(action==='commit') throw Error();
    return {};
  }});
  await adapter.command('open');
  await adapter.pending;
  assert.equal(deliveries.length,1);
});

test('in-flight stop suppresses a late result',async()=>{
  let release;
  const {adapter,deliveries}=mock({read:()=>new Promise(resolve=>{release=resolve;})});
  await adapter.command('open');
  await adapter.command('stop');
  release('LATE');
  await adapter.pending;
  assert.equal(deliveries.length,2);
  assert.ok(!deliveries.join('').includes('LATE'));
});

test('quota prevents a model call',async()=>{
  let calls=0;
  const {adapter}=mock({charge:()=>false,read:()=>calls++});
  await adapter.command('open');
  await adapter.pending;
  assert.equal(calls,0);
});

test('daily and monthly counters persist over restarts and roll at UTC+8',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wm-'));
  const file=path.join(dir,'usage.db');
  try {
    for(let day=1;day<=10;day++){
      const now=Date.UTC(2026,0,day);
      for(let i=0;i<12;i++)assert.equal(reserve(file,now),true);
      assert.equal(reserve(file,now),false);
    }
    assert.equal(reserve(file,Date.UTC(2026,0,31,15,59)),false);
    assert.equal(reserve(file,Date.UTC(2026,0,31,16)),true);
  } finally {fs.unlinkSync(file);fs.rmdirSync(dir);}
});

test('image transport limited to one short direct request',async()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'wm-'));
  const key=path.join(temp,'fixture.json');
  fs.writeFileSync(key,JSON.stringify({providers:{deepseek:{apiKey:'fixture'}}}));
  try {
    let calls=0;
    const answer=await describe({jpeg:'AAAA',question:''},key,new AbortController().signal,async(_,opts)=>{
      calls++;
      const body=JSON.parse(opts.body);
      assert.equal(body.max_tokens,320);
      assert.equal(body.messages[1].content[1].image_url.url,'data:image/jpeg;base64,AAAA');
      return Response.json({choices:[{message:{content:'OK'}}]});
    });
    assert.equal(answer,'OK');
    assert.equal(calls,1);
    const text=await describe({jpeg:'',question:'A'},key,new AbortController().signal,async(_,opts)=>{
      const body=JSON.parse(opts.body);
      assert.equal(body.messages[1].content,'A');
      assert.ok(!opts.body.includes('image_url'));
      return Response.json({choices:[{message:{content:'OK'}}]});
    });
    assert.equal(text,'OK');
    await assert.rejects(describe({jpeg:'',question:' '},key,new AbortController().signal,()=>assert.fail()));
  } finally {fs.unlinkSync(key);fs.rmdirSync(temp);}
});

test('voice and photo share grant, one call, browser reply only after QQ receipt',async()=>{
  const log=[];
  const {adapter}=mock({
    request:async(action,id,signal,answer)=>{
      log.push([action,answer]);
      if (action==='take') return {jpeg:'',question:'A'};
      return {id:'grant',ticket:'test'};
    },
    send:async text=>{log.push(['qq',text]);},
    read:async()=>{log.push(['model']);return 'OK';}
  });
  await adapter.command('voice');
  await adapter.pending;
  assert.ok(log[1][1].includes('?voice=1#'));
  assert.deepEqual(log.map(x=>x[0]),['issue','qq','take','model','commit','qq','sent']);
  assert.equal(log.at(-1)[1],'OK');
});

test('call interruptions abort generation, no QQ answers or extra attempts',async()=>{
  let turn=0, charged=0;
  const results=[];
  const {adapter,deliveries}=mock({
    request:async(action,id,signal,body)=>{
      if(action==='issue-live') return {id:'grant',ticket:'temporary'};
      if(action==='take') {
        if (++turn>2) throw Error();
        return {turn,question:'A',jpeg:''};
      }
      if(action==='wait-turn' && turn===2) return new Promise(resolve=>signal.addEventListener('abort',resolve));
      if(action==='turn-result') results.push(JSON.parse(body));
      return {stale:turn===1};
    },
    charge:()=>++charged<=2,
    read:async(_,signal)=>{
      if(turn===1) await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error())));
      return 'OK';
    }
  });
  await adapter.command('live');
  await adapter.pending;
  assert.equal(deliveries.length,1);
  assert.equal(charged,2);
  assert.deepEqual(results.map(r=>r.ok),[false,true]);
});
