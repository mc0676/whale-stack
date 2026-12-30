import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { WindowSync } from '../src/window-sync.mjs';
import { ConversationDay } from '../src/conversation-day.mjs';

function fixture(t, flags={}, generation=1, hostGeneration=null) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sync=new WindowSync(db);
  db.exec('CREATE TABLE whale_seen(bot,chat,sid,seq,stamp)');
  const day=Object.assign(Object.create(ConversationDay.prototype),{db,windowSync:sync,pending:new Map()});
  day.stage('trace','11111',{seq:8,chat_id:'scope',ts:1},'s',[],[],{
    windowInfo:{identity:'i',generation,hostGeneration,directQuoteSeq:6},...flags
  });
  return {db,day,ack:windowGen=>day.ack('trace',{windowGen}),
    seen:()=>db.prepare('SELECT seq FROM whale_seen ORDER BY seq').all().map(x=>x.seq)};
}

test('stale and future confirmations cannot advance window or daily seen, valid retry remains possible',t=>{
  const {ack,seen,db}=fixture(t);
  for(const gen of [0,2,2,'invalid']){
    assert.equal(ack(gen).staleGeneration,true);
    assert.deepEqual(seen(),[]);
    assert.equal(db.prepare('SELECT count(*) n FROM whale_window_state').get().n,0);
  }
  assert.equal(ack(1).ok,true);
  assert.equal(ack(1).idempotent,true);
  assert.deepEqual(seen(),[6,8]);
});

test('after host restart compare host generation separately from durable generation',t=>{
  const {ack,db,seen}=fixture(t,{},4,1);
  assert.equal(ack(4).staleGeneration,true);
  assert.equal(ack().staleGeneration,true);
  assert.deepEqual(seen(),[]);
  assert.equal(ack(1).ok,true);
  assert.equal(db.prepare('SELECT generation FROM whale_window_state').get().generation,4);
});

test('route forwards both direct quote diagnostics; incomplete quotes remain unread',t=>{
  const src=readFileSync(new URL('../src/bridge.mjs',import.meta.url),'utf8');
  const stage=src.slice(src.indexOf('adaptive.stage(')).split(');')[0];
  for(const key of ['quoteClipped','quoteMissing']){
    assert.ok(stage.includes(key+':sections.diagnostics.'+key));
    const {ack,seen,day}=fixture(t,{[key]:true});
    assert.deepEqual(day.windowSync.pending.get('trace').commitSeqs,[8]);
    assert.equal(ack(1).ok,true);
    assert.deepEqual(seen(),[8]);
  }
});
