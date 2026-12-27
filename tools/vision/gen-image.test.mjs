import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parse,queue,transport,reference} from './gen-image.mjs';

const cfg={base:'https://example.invalid',key:'mock'};
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const args=parse(['--private','12345','test','--quiet']);
function setup(t,call) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'whale-test-'));
  let now=1_000_000;
  const api=transport(cfg,()=> 'mock',call);
  const open=()=>queue(path.join(dir,'test.db'),api,()=>now,dir);
  let q=open();
  q.beat();
  t.after(()=>{q.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {get q(){return q;},advance:ms=>{now+=ms;},restart:()=>{q.close();q=open();}};
}
test('CLI parsing and missing references fail before submission',async t=>{
  assert.equal(args.prompt,'test');
  assert.throws(()=>parse(['--group','12345','--private','23456','test']));
  assert.throws(()=>parse(['--group','12345']));
  let calls=0;
  const a=setup(t,()=>{calls++;});
  const j=await a.q.submit(args,()=>reference('does-not-exist.png'));
  assert.equal(j.reason,'reference');
  assert.equal(calls,0);
  a.advance(31000);
  await assert.rejects(a.q.submit(args,()=>({})),/offline/);
});
test('persist, deduplicate, survive temporary poll/download failures and verify receipt',async t=>{
  let creates=0,polls=0,gets=0,sends=0;
  const a=setup(t,async(url,o)=>{
    if(url.includes('/image_gpt')){creates++;return {code:200,data:{id:'task'}};}
    if(url.includes('/detail')){
      if(++polls===1) throw Error('timeout');
      return {data:{status:'2',result:[{url:'https://example.invalid/result'}]}};
    }
    if(url.endsWith('result')) return ++gets===1?Buffer.from('error'):png;
    assert.ok(url.endsWith('/send_private_msg'));
    assert.equal(JSON.parse(o.body).message[0].type,'image');
    sends++;return {retcode:0,data:{message_id:1}};
  });
  const j=await a.q.submit(args,()=>({}));
  a.restart();
  assert.equal((await a.q.submit(args,()=>({}))).reused,true);
  for(let i=0;i<4;i++)await a.q.tick();
  assert.equal(a.q.read(j.id).state,'sent');
  assert.deepEqual([creates,gets,sends],[1,2,1]);
});
for(const failure of ['rejected','uncertain','timeout','generation','submit']){
  test(failure+' never reports sent or duplicates a paid request',async t=>{
    let images=0,text=0,creates=0;
    const a=setup(t,async(url,o)=>{
      if(url.includes('/image_gpt')){
        creates++;
        if(failure==='submit')throw Error('timeout');
        return {code:200,data:{id:'task'}};
      }
      if(url.includes('/detail'))return {data:{status:failure==='generation'?3:2,result:'https://example.invalid/result'}};
      if(url.endsWith('result'))return png;
      assert.ok(url.endsWith('send_group_msg'));
      if(JSON.parse(o.body).message[0].type==='image'){
        images++;
        if(failure==='uncertain')throw Error('timeout');
        return {retcode:1,status:'failed'};
      }
      text++;
      return {retcode:0,data:{message_id:1}};
    });
    const j=await a.q.submit(parse(['test','--group','12345']),()=>({}));
    if(failure==='timeout')a.advance(901000);
    await a.q.tick();await a.q.tick();
    const end=a.q.read(j.id);
    assert.equal(end.state,({rejected:'delivery_failed',generation:'failed'})[failure]||'unknown');
    assert.equal(creates,1);
    assert.equal(images,['rejected','uncertain'].includes(failure)?1:0);
    assert.equal(text,failure==='submit'?0:1);
    if(text)assert.equal(end.notify,'sent');
  });
}
