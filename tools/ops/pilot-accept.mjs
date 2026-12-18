// Only run against detached server snapshots. No live transports or model calls.
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync,writeFileSync,realpathSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {startScheduler} from '../bili/plugin/scheduler.js'

export async function accept(x,base,scope) {
  const home=realpathSync(process.env.HOME)
  assert.ok(home.startsWith('/dev/shm/'))
  for(const f of [x.storage.db.location(),process.env.WHALE_MEMORY_DB])assert.ok(realpathSync(f).startsWith(home+'/'))
  const db=x.storage.db
  const sessions=db.prepare('SELECT DISTINCT session_id FROM turn_injections WHERE chat_id=?').all(scope)
  const current=db.prepare('SELECT * FROM messages WHERE chat_id=? AND is_bot=0 ORDER BY seq DESC LIMIT 1').get(scope)
  const bot=db.prepare('SELECT bot FROM whale_participation WHERE chat=? LIMIT 1').get(scope)?.bot
  assert.ok(sessions.length>=2)
  const sid=sessions[0].session_id
  const now=current.ts*1000
  const options={current,bot,sid,fresh:true,now,delta:[],maxBytes:640}
  const day=x.conversationDay
  const prepare=(extra={})=>day.prepare({...options,approved:x.dayMemory.select(x.storage,current,{now,candidatesOnly:true}),...extra})
  const first=prepare()
  assert.ok(first.today.length>0)
  assert.deepEqual(prepare({now:now+86400000}).today,[])
  const rows=first.today.map(r=>r.seq)
  assert.equal(new Set(rows).size,rows.length)
  const wrong=db.prepare("select * from messages where chat_type='private' and is_bot=0 order by seq desc limit 1").get()
  if(wrong){
    assert.deepEqual(x.dayMemory.select(x.storage,wrong,{now:wrong.ts*1000}),[])
    assert.deepEqual(day.prepare({...options,current:wrong,now:wrong.ts*1000,approved:[]}).today,[])
  }
  const m=new DatabaseSync(process.env.WHALE_MEMORY_DB)
  const source=db.prepare('SELECT * FROM messages WHERE chat_id=? AND seq<? AND seq IN (SELECT seq FROM whale_participation WHERE direct=1 AND chat=?) ORDER BY seq DESC').all(scope,current.seq,scope)
  const approved=x.dayMemory.select(x.storage,current,{now,candidatesOnly:true})
  const r=source.find(r=>approved.some(a=>a.seq===r.seq))
  assert.ok(r)
  const legacy=m.prepare('SELECT legacy FROM whale_scoped WHERE scope=? AND seq=?').get(scope,r.seq).legacy
  const key=randomUUID()
  const payload=JSON.stringify({text:r.raw_text,evidence:[{seq:r.seq,legacy,mid:r.message_id,ts:r.ts,qq:r.user_id,who:'P1'}]})
  const rev=m.prepare("INSERT INTO whale_revision(scope,key,version,batch,kind,payload,active) VALUES(?,?,1,?,'event',?,1)").run(scope,key,key,payload)
  const id=-Number(rev.lastInsertRowid)
  const item=prepare().today.find(i=>i.seq===id)
  assert.ok(item)
  assert.equal(prepare().today.some(i=>i.seq===r.seq),false)
  const trace=randomUUID()
  day.stage(trace,bot,current,sid,[id],[item])
  day.ack(trace)
  assert.ok(db.prepare('SELECT 1 FROM whale_seen WHERE bot=? AND chat=? AND session=? AND seq=?').get(bot,scope,sid,r.seq))
  assert.ok(!day.pending.has(trace))
  assert.equal(prepare({fresh:false}).today.some(i=>i.seq===id||i.seq===r.seq),false)
  const next={sid:sessions[1].session_id}
  assert.ok(prepare(next).today.some(i=>i.seq===id))
  m.prepare('UPDATE memories SET privacy=1 WHERE id=?').run(legacy)
  assert.equal(prepare(next).today.some(i=>i.seq===id||i.seq===r.seq),false)
  m.close()
  console.log('pass day, rollover cutoff, evidence dedup, revocation, private exclusion',!!wrong)
  const models=(await (await fetch(base+'/models')).json()).models
  assert.ok(models.length>=2)
  const route=(chatId,method='GET',model={})=>fetch(base+'/model-route?chatId='+encodeURIComponent(chatId),{method,
    ...(method==='POST'?{body:JSON.stringify({chatId,...model}),headers:{'Content-Type':'application/json'}}:{})})
  const token=randomUUID()
  x.cfg.downstream.httpAccessToken=token
  assert.equal((await route(scope,'POST',models[0])).status,401)
  x.cfg.downstream.httpAccessToken=''
  assert.equal((await route('global','POST',models[0])).status,200)
  assert.equal((await route(scope,'POST',models[1])).status,200)
  assert.equal((await (await route(scope)).json()).model,models[1].model)
  assert.equal((await route(scope,'DELETE')).status,200)
  const inherited=await (await route(scope)).json()
  assert.ok(inherited.inherited && inherited.model===models[0].model)
  assert.equal((await route('global','DELETE')).status,200)
  assert.equal((await (await route(scope)).json()).model,null)
  console.log('pass isolated route write, inherit, clear and 401')
  const file=home+'/whale-night.json'
  const raw=readFileSync(file,'utf8'),plan=JSON.parse(raw)
  if(!['wake','skip'].includes(plan.action)||plan.fired||plan.done||!Number.isInteger(plan.at))return
  const Real=Date
  const at=new Real(plan.date+'T00:00:00').getTime()+plan.at*60000
  let clock=at,calls=0,plans=0
  globalThis.Date=class extends Real{constructor(...args){super(...(args.length?args:[clock]))}static now(){return clock}}
  const start=()=>startScheduler({sessionController:{create:async()=>{},prompt:async()=>{calls++;return {ok:true}}}},
    {dshHome:home,cwd:home,biliMjs:home+'/unused',execute:async()=>{plans++;return {ok:true}}})
  let scheduler
  try{
    scheduler=start()
    await Promise.all([scheduler.tick(),scheduler.tick()])
    assert.equal(calls,1)
    scheduler.stop()
    writeFileSync(file,raw)
    scheduler=start()
    await scheduler.tick()
    assert.equal(calls,1)
    clock+=86400000
    await scheduler.tick()
    assert.equal(plans,1)
    console.log('pass actual plan overlap, restart dedup and next day',plan.action)
  }finally{scheduler?.stop();globalThis.Date=Real}
}
