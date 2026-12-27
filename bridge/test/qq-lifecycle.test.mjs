import test from 'node:test'
import assert from 'node:assert/strict'
import { watchResponse, observeRequests } from '../adapters/dsh-bridge-context/request-meter.mjs'
import { Control } from '../src/control.mjs'

test('late failure persists once and cannot replace confirmed delivery',()=>{
  const turn={trace:'a',chat:'group:1',replies:[],ended:true,status:'结束 · 未关联出站'}
  const saved=[]
  const control=Object.assign(Object.create(Control.prototype),{
    recent:new Map([[turn.trace,turn]]),saveTurn:t=>saved.push(t.status)
  })
  const info={trace:turn.trace,chatId:turn.chat,ts:Date.now()}
  control.result({...info,chatId:'group:2'},null,false)
  assert.deepEqual(saved,[])
  control.result(info,null,false)
  control.result(info,null,false)
  assert.deepEqual(saved,['发送失败'])
  control.result(info,null,true)
  control.result(info,null,false)
  assert.equal(turn.status,'已回复')
  assert.deepEqual(saved,['发送失败','已回复'])
})

test('normal stop preserves successful delivery without a message id',()=>{
  const turn={trace:'b',chat:'group:1',mid:'1',replies:[]}
  const control=Object.assign(Object.create(Control.prototype),{
    recent:new Map([[turn.trace,turn]]),running:new Map(),saveTurn:()=>{}
  })
  control.result({trace:turn.trace,chatId:turn.chat,ts:Date.now()},null,true)
  control.stop({traceId:turn.trace,chatId:turn.chat,mid:turn.mid})
  assert.equal(turn.ended,true)
  assert.equal(turn.status,'已回复')
})

test('watchdog reports once then cancels only the waiting request',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const calls=[]
  const start=signal=>watchResponse({signal,waiting:()=>calls.push(35),cancel:()=>calls.push(75)})
  const clear=start()
  t.mock.timers.tick(35000)
  assert.deepEqual(calls,[35])
  t.mock.timers.tick(40000)
  clear()
  assert.deepEqual(calls,[35,75])
  const abort=new AbortController()
  start(abort.signal)
  abort.abort()
  start()()
  t.mock.timers.tick(80000)
  assert.deepEqual(calls,[35,75])
})

test('visible content disarms deadline; structured error finish is not a success',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const reports=[]
  t.mock.method(globalThis,'fetch',async(_,init)=>{reports.push(JSON.parse(init.body));return {}})
  let stream
  const meter=observeRequests({on(_,fn){stream=fn}}, {},'http://localhost')
  meter.bind('sid',{chatId:'private:1',traceId:'trace',mid:'1'},()=>assert.fail('late cancellation'))
  const chunks=async function*(){
    yield {type:'text-delta',text:'x'}
    t.mock.timers.tick(80000)
    yield {type:'finish',reason:{kind:'error'}}
  }
  for await(const _ of stream({sessionId:'sid'},chunks)){}
  assert.equal(reports.length,1)
  assert.equal(reports[0].state,'failed')
  assert.ok(reports[0].firstContentAt)
  meter.dispose()
})

test('late, automatic, replaced and already delivered turns do not send notices',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const chat='private:1',trace='trace',mid='1'
  const notices=[]
  const b={sendDirectReply:()=>notices.push(1),lastInboundByChat:new Map()}
  const c=Object.create(Control.prototype)
  const body={chatId:chat,traceId:trace,mid}
  const start=(extra={})=>{
    const r={trace,chat,mid,adopted:true,at:Date.now()-40000,replies:[],...extra}
    Object.assign(c,{b,running:new Map([[chat,trace]]),recent:new Map([[trace,r]])})
    return r
  }
  for(const props of [{auto:true},{replies:['ok']},{ended:true},{adopted:false}]){
    start(props)
    c.turnNotice(body,'waiting')
    c.stop({...body,outcome:'timeout'})
  }
  start()
  c.stop({...body,outcome:'superseded'})
  start()
  c.stop({...body,outcome:'cancelled'})
  start()
  c.stop({...body,outcome:'failed'})
  b.lastInboundByChat.set(chat,{ts:Date.now()})
  t.mock.timers.tick(16000)
  assert.equal(notices.length,0)
  b.lastInboundByChat.clear()
  const turn=start()
  c.turnNotice(body,'waiting')
  c.turnNotice(body,'waiting')
  c.stop({...body,outcome:'timeout'})
  c.stop({...body,outcome:'failed'})
  t.mock.timers.tick(2600)
  assert.equal(notices.length,1)
  assert.equal(turn.status,'等待超时')
  assert.equal(c.running.size,0)
})

test('timeouts end silently and group chats never receive processing notices',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const c=Object.create(Control.prototype)
  const sent=[]
  c.b={sendDirectReply:()=>sent.push(1)}
  for(const [chat,outcome] of [['group:1','timeout'],['group:2','failed'],['private:1','timeout']]){
    const turn={trace:chat,chat,mid:'1',adopted:true,at:Date.now()-40000,replies:[]}
    c.recent=new Map([[chat,turn]])
    c.running=new Map([[chat,chat]])
    const body={chatId:chat,traceId:chat,mid:'1',outcome}
    if(chat.startsWith('group:'))c.turnNotice(body,'waiting')
    c.stop(body)
    t.mock.timers.tick(30000)
    assert.equal(sent.length,0)
    assert.equal(turn.ended,true)
    assert.equal(c.running.size,0)
    if(outcome==='timeout')assert.equal(turn.status,'等待超时')
  }
})
