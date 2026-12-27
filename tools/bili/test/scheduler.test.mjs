import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startScheduler } from '../plugin/scheduler.js'
import { pollRuntime, persist } from '../plugin/poll-runtime.js'
import { dmChannel, dmEntries } from '../plugin/dm-channel.js'
import { privateWindows } from '../plugin/private-windows.js'
import { biliChannel } from '../../../bridge/adapters/dsh-bridge-context/request-meter.mjs'

test('private windows rotate after idle or archive and keep peers isolated',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'whale-windows-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const archived=new Set()
  let now=1000
  const open=()=>privateWindows({root,owner:'bili-whale-chat',now:()=>now,archived:id=>archived.has(id)})
  const windows=open()
  const first=windows.message({owner:true})
  const peer=windows.message({owner:false,uid:1})
  assert.equal(biliChannel(first),'bili-chat')
  assert.equal(biliChannel(peer),'bili-peer')
  assert.equal(biliChannel('bili-whale-night'),'bili-public')
  assert.throws(()=>windows.message({owner:false,uid:null}),/invalid private correspondent/)
  assert.throws(()=>windows.message({owner:'false',uid:null}),/invalid private correspondent/)
  assert.notEqual(windows.message({owner:false,uid:2}),peer)
  now+=12*3600000-1
  assert.equal(open().daily(),first)
  assert.equal(windows.message({owner:false,uid:1}),peer)
  now++
  const second=open().message({owner:true})
  assert.notEqual(second,first)
  assert.equal(windows.daily(),second)
  assert.equal(windows.message({owner:false,uid:1}),peer)
  archived.add(second)
  const third=windows.daily()
  assert.notEqual(third,second)
  assert.equal(open().message({owner:true}),third)
  assert.equal(biliChannel(third),'bili-chat')
})

test('owner activity uses both directions, not timer ticks; input cap rotates once',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'whale-owner-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const hour=3600000
  let now=100*hour
  const open=()=>privateWindows({root,owner:'bili-whale-chat',now:()=>now})
  const first=open().message({owner:true})
  now+=16*hour
  const load=async()=>({rows:[{at:now-5*hour,bot:1}],input:47999})
  const reply=await open().prepare({owner:true},load)
  assert.equal(reply.sid,first)
  now+=11*hour
  assert.equal(open().daily(),first)
  now+=hour
  const second=open().daily()
  assert.notEqual(second,first)
  assert.equal(open().message({owner:true}),second)
  const next=await open().prepare(null,async()=>({input:48000}))
  assert.notEqual(next.sid,second)
  open().accepted(next.sid)
  assert.equal((await open().prepare(null,async()=>null)).sid,next.sid)
  const peer=await open().prepare({owner:false,uid:1},()=>assert.fail('peer requested owner data'))
  assert.equal(peer.history,'')
  assert.notEqual(peer.sid,next.sid)
})

test('dm-await empty exit is distinct from command errors and ambiguous output',()=>{
  // Exit contract observed in the installed CLI. No message content.
  const empty={ok:false,exitCode:1,out:'{"hit":false}\n',err:''}
  assert.deepEqual(dmEntries(empty),[])
  for (const change of [{exitCode:2},{exitCode:3},{exitCode:null},{err:'timeout'},
                        {out:''},{out:'{"hit":false,"others":[]}'},{out:empty.out+empty.out}]) {
    assert.throws(()=>dmEntries({...empty,...change}),{code:'DM_CLI_FAILED'})
  }
})

// Observe timer handles only. No messages, credentials, CLI responses or DSH sessions are fabricated.
function isolated(t, controller, cli) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bili-test-'))
  const timers = new Set()
  for (const kind of ['Interval', 'Timeout']) {
    t.mock.method(globalThis, 'set' + kind, (callback, ms) => {
      const handle = {callback, ms}
      timers.add(handle)
      return handle
    })
    t.mock.method(globalThis, 'clear' + kind, handle => timers.delete(handle))
  }
  const scheduler = startScheduler({sessionController: controller}, {
    dshHome: dir, cwd: dir, biliMjs: path.join(dir, 'bili.mjs'), execute: cli,
  })
  t.after(() => {
    scheduler.stop()
    fs.rmSync(dir, {recursive: true, force: true})
  })
  return {scheduler, timers}
}

test('stop releases all four startup timers without parallel intervals', t => {
  const {scheduler, timers} = isolated(t)
  assert.deepEqual([...timers].map(t => t.ms).sort((a,b) => a-b),
    [8000, 15000, 20000, 25000])
  scheduler.stop()
  scheduler.stop()
  assert.equal(timers.size, 0)
})

test('poll re-arms after completion and coalesces pending ticks', async t => {
  const {scheduler,timers}=isolated(t)
  scheduler.stop()
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'whale-poll-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const runtime=pollRuntime(root,()=>{})
  let finish, calls=0
  const task=runtime.schedule('dm',async()=>{
    calls++
    if(calls===1)await new Promise(resolve=>{finish=resolve})
  },25000,20000)
  const first=task.run()
  await task.run()
  await task.run()
  assert.equal(calls,1)
  assert.equal(timers.size,0)
  finish()
  await first
  assert.deepEqual([...timers].map(h=>h.ms),[0])
  await [...timers][0].callback()
  assert.equal(calls,2)
  assert.deepEqual([...timers].map(h=>h.ms),[20000])
  runtime.close()
  task.stop()
  assert.equal(timers.size,0)
})

test('DM pending receipt survives restart and accepted transport is never resubmitted',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'whale-dm-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  t.mock.method(os,'homedir',()=>root)
  const file=path.join(root,'whale-dm','pending.json')
  persist(file,{cursorMode:'legacy',entries:[{phase:'accepted'},{phase:'ready'}]})
  let calls=0, polls=0
  const open=()=>dmChannel({root,cli:path.join(root,'cli'),signal:()=>false,
    run:()=>{polls++},notify:()=>{}})
  const send=async(entry,mark)=>{calls++;mark();throw Error('transport interrupted')}
  await assert.rejects(open().poll(send),/transport interrupted/)
  await open().poll(send)
  assert.equal(calls,1)
  assert.equal(polls,0)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).entries.map(e=>e.phase),['accepted','pending'])
})

test('DM cursor conflict preserves external progress and the acknowledged queue',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'whale-cursor-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  t.mock.method(os,'homedir',()=>root)
  const file=path.join(root,'whale-dm','pending.json')
  const cursor=path.join(root,'.bili-ai','dm-await-state.json')
  const after={offset:2}
  persist(cursor,{offset:3})
  persist(file,{cursorMode:'staged',previous:'stale',after,entries:[{phase:'accepted'}]})
  const states=[]
  const channel=dmChannel({root,cli:path.join(root,'cli'),signal:()=>false,
    run:assert.fail,notify:info=>states.push(info.state)})
  await channel.poll(assert.fail)
  assert.deepEqual(states,['cursor-conflict'])
  assert.equal(JSON.parse(fs.readFileSync(cursor)).offset,3)
  assert.ok(fs.existsSync(file))
  persist(cursor,after)
  await channel.poll(assert.fail)
  assert.equal(states.at(-1),'submitted')
  assert.ok(!fs.existsSync(file))
})

test('overlapping ticks share one planning attempt, stopped scheduler cannot restart it', async t => {
  let attempts = 0
  let finish
  const {scheduler} = isolated(t, {}, () => {
    attempts++
    return new Promise((_, reject) => { finish = reject })
  })
  const first = scheduler.tick()
  const second = scheduler.tick()
  assert.equal(attempts, 1)
  finish(new Error('cancelled by test'))
  await Promise.allSettled([first, second])
  const retry = scheduler.tick()
  assert.equal(attempts, 2)
  finish(new Error('cancelled by test'))
  await assert.rejects(retry, /cancelled by test/)
  scheduler.stop()
  scheduler.invalidate()
  await scheduler.tick()
  assert.equal(attempts, 2)
})

test('negative prompt receipts never count as delivery or advance a night receipt',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'whale-reject-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const runtime=pollRuntime(root,()=>{})
  for(const [name,result] of [['night',false],['comment',{ok:false}],['live',{reason:{kind:'blocked'}}],['dm',{error:true}]]){
    let calls=0
    const task=runtime.schedule(name,()=>runtime.submit(name,name==='night'?name:null,async()=>{
      calls++;return result
    }),60000,60000)
    try {
      const read=()=>JSON.parse(fs.readFileSync(path.join(root,'whale-poll',name+'.json'),'utf8'))
      await task.run()
      assert.equal(read().submissions,0)
      assert.equal(read().errors,1)
      assert.equal(read().state,name==='night'?'held':'error')
      if(name==='night'){
        await task.run()
        assert.equal(calls,1)
        assert.equal(read().lastError,'CHECK_DELIVERY')
      }
    } finally {task.stop()}
  }
  runtime.close()
})

test('scheduler no longer injects personaLine or voice tags', () => {
  const src = fs.readFileSync(new URL('../plugin/scheduler.js', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /personaLine/)
  assert.doesNotMatch(src, /［身份］|［说话］/)
})
