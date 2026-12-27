import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { WhaleBridge } from '../src/bridge.mjs';
import { panelProxy, panelRequest, healthSnapshot } from '../src/operator-panels.mjs';

test('panel proxy rejects absent, mismatched and cross-site credentials',()=>{
  const value='a'.repeat(64),read=()=>value;
  const headers={};
  assert.equal(panelProxy({headers},read),false);
  headers['x-whale-panel-key']=value;
  assert.equal(panelProxy({headers},()=>''),false);
  assert.equal(panelProxy({headers},()=>'b'.repeat(64)),false);
  assert.equal(panelProxy({headers},read),true);
  headers['sec-fetch-site']='cross-site';
  assert.equal(panelProxy({headers},read),false);
});

test('operator panels require loopback, bearer, operator header and POST',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE console_turns(at INTEGER,body TEXT)');
  const bridge={cfg:{downstream:{httpAccessToken:'local-test'}},storage:{db}};
  async function run({ip='127.0.0.1',method='POST',auth='Bearer local-test',op='1',view='health'}={}){
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify({view}))]),{
      socket:{remoteAddress:ip},headers:{authorization:auth,'x-whale-operator':op},
      url:'/bridge/operator/panels',method
    });
    const res={setHeader(){},writeHead(code){this.code=code},end(data){this.data=JSON.parse(data)}};
    await WhaleBridge.prototype.handleHttp.call(bridge,req,res,'/bridge');
    return res.code;
  }
  assert.equal(await run({ip:'192.0.2.1'}),403);
  assert.equal(await run({auth:''}),401);
  assert.equal(await run({op:''}),403);
  assert.equal(await run({method:'GET'}),403);
  assert.equal(await run({view:'galaxy'}),400);
  assert.equal(await run(),200);
});

test('health maps only bounded anonymous observations and keeps zero separate from null',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE console_turns(at INTEGER,body TEXT)');
  const now=Date.now();
  const insert=db.prepare('INSERT INTO console_turns VALUES(?,?)');
  for(const at of [now,now-86400001,now+1])insert.run(at,JSON.stringify({
    at,chat:'group:secret',trace:'secret',actor:'secret',replies:['secret'],status:'已回复',
    requests:[{requestId:'secret',input:23,cached:10,output:0,microCny:null,args:'secret'},
      {requestId:'secret',microCny:0}]
  }));
  const data=healthSnapshot({storage:{db}},now);
  assert.equal(data.turns.length,1);
  assert.equal(data.tools,null);
  assert.equal(data.coverage,null);
  const [a,b]=data.turns[0].requests;
  assert.equal(a.id,b.id);
  assert.equal(a.input,23);
  assert.equal(a.microCny,null);
  assert.equal(b.microCny,0);
  assert.ok(!JSON.stringify(data).includes('secret'));
});

test('galaxy maps active records only and never forwards operator input as a mutation',async()=>{
  let calls=0;
  const read=async query=>{
    calls++;
    assert.deepEqual(query,{action:'list',chatId:'group:1',graph:true});
    return {total:2,entries:[{kind:'event',active:true,people:['secret','secret'],stamp:'2026-12-25 00:00:00'},
      {kind:'person',active:true,people:['secret']},{kind:'event',active:false,text:'secret'}]};
  };
  assert.equal(await panelRequest({}, {view:'galaxy',chatId:'private:1'},read),null);
  const data=await panelRequest({}, {view:'galaxy',chatId:'group:1',action:'retire',key:'secret'},read);
  assert.equal(calls,1);
  assert.equal(data.nodes.length,3);
  assert.equal(data.nodes[0].createdAt,Date.UTC(2026,11,25));
  assert.equal(data.edges.length,2);
  assert.equal(data.edges[0].from,data.edges[1].from);
  assert.ok(!JSON.stringify(data).includes('secret'));
});
