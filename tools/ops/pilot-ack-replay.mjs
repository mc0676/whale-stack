// Server-only isolated harness. Requires a dry-run config and SQLite copies in a private tmpfs.
import {loadConfig} from '../../bridge/src/config.mjs'
import * as bridge from '../../bridge/src/bridge.mjs'
import http from 'node:http'
import assert from 'node:assert/strict'
import {realpathSync} from 'node:fs'
const home=realpathSync(process.env.HOME)
assert.ok(home.startsWith('/dev/shm/'))
const {cfg}=loadConfig({rootDir:home})
assert.ok(realpathSync(cfg.storage.dbPath).startsWith(home+'/'))
assert.ok(realpathSync(process.env.WHALE_MEMORY_DB).startsWith(home+'/'))
assert.equal(cfg.behavior.dryRun,true)
const C=Object.values(bridge).find(v=>v?.prototype?.handleUpstreamEvent)
const x=new C(cfg)
const scope=process.env.WHALE_PILOT_CHAT
assert.equal(x.storage.db.location(),process.env.WHALE_GATEWAY_DB)
const h=http.createServer((req,res)=>x.handleHttp(req,res,'/bridge'))
await new Promise(r=>h.listen(0,'127.0.0.1',r))
const base='http://127.0.0.1:'+h.address().port+'/bridge'
const db=x.storage.db
const rows=db.prepare("select a.chat_id,a.message_id,t.session_id from messages a join turn_injections t on t.chat_id=a.chat_id and t.mid=a.message_id where a.chat_id=? and a.is_bot=0 order by a.seq desc limit 3").all(scope)
console.log('available',rows.length)
assert.ok(rows.length)
for(const r of rows){
 const query=new URLSearchParams({chatId:r.chat_id,mid:String(r.message_id),sessionId:r.session_id,format:'2',consume:'1'})
 const res=await fetch(base+'/turn-context?'+query)
 assert.equal(res.status,200)
 const data=await res.json()
 assert.equal(data.sections.version,2)
 assert.equal(data.sections.diagnostics.overBudget,false)
 const cursor=()=>Number(db.prepare("select last_injected_seq as n from group_state where chat_id=?").get(scope)?.n||0)
 const prior=cursor()
 const ack=async seq=>await fetch(base+'/turn-ack',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chatId:scope,mid:String(r.message_id),seq,traceId:data.traceId})})
 assert.equal((await ack(data.nextSeq+1)).status,409)
 assert.equal(cursor(),prior)
 assert.equal((await ack(data.nextSeq)).status,200)
 assert.equal((await ack(data.nextSeq)).status,200)
 assert.equal(cursor(),Math.max(prior,data.nextSeq))
 console.log('context',res.status,'ack ok duplicate ok invalid refused monotonic ok')
}
assert.equal(false,db.prepare("select distinct chat_id from messages where chat_type='group' and chat_id<>?").all(scope).some(r=>x.inPilot(r.chat_id)))
h.close()
process.exit(0)
