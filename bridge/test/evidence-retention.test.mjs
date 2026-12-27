import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {GatewayStorage} from '../src/storage.mjs';
import {panelRequest} from '../src/operator-panels.mjs';

test('expiry without a valid proof database fails before deleting chat rows',()=>{
  const storage=new GatewayStorage(':memory:',{evidenceDb:':memory:'});
  try{
    assert.throws(()=>storage.prune(),/no such table/);
    assert.equal(storage.db.isTransaction,false);
  }finally{storage.close()}
});

test('a revoked pointer cannot survive a group recall or cross scopes',()=>{
  const s=new GatewayStorage(':memory:');
  try{
    for(const n of [1,2])s.db.prepare('INSERT INTO whale_evidence VALUES(?,?,?,?,?,?,?)').run(n,'group:'+n,'10','1',0,0,'');
    s.revokeEvidence('group:1',10);
    s.revokeEvidence('group:1',10);
    assert.equal(s.db.prepare('SELECT count(*) n FROM whale_revoked').get().n,1);
    assert.equal(s.db.prepare('SELECT scope FROM whale_evidence').get().scope,'group:2');
  }finally{s.close()}
});

test('daily panels never mix private, expired or other groups into a group snapshot',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const day=Math.floor((Date.now()/1000+14400)/86400);
    db.exec('CREATE TABLE day_digests(chat_id,chat_type,day_key,summary,updated_at); CREATE TABLE open_loops(chat_id,topic,status,expires_at,created_at,updated_at)');
    for(const id of ['group:1','group:2','private:1']){
      db.prepare('INSERT INTO day_digests VALUES(?,?,?,?,?)').run(id,id.split(':')[0],day,id,1);
      for(const until of [0,Date.now()+60000])
        db.prepare("INSERT INTO open_loops VALUES(?,?,'open',?,1,1)").run(id,id,until);
    }
    const data=await panelRequest({storage:{db}},{view:'galaxy',chatId:'group:1'},async()=>({entries:[],total:0}));
    assert.deepEqual(data.nodes.map(n=>n.summary),['group:1','group:1']);
  }finally{db.close()}
});
