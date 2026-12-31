import test from 'node:test'
import assert from 'node:assert/strict'
import {event,resource,createRegistry,capability} from '../index.mjs'
import {createHost} from '../../../bridge/adapters/platform-v1/host.mjs'
import {createBiliAdapter} from '../../bili-adapter/index.mjs'

const video={version:1,platform:'bili',kind:'video',id:'res-1'}
const item={version:1,platform:'bili',id:'evt1',at:1234567890000,type:'content.available',
  conversation:{id:'domain-a',kind:'feed'},sender:{id:'actor-a'},content:[{type:'resource',resource:video}]}
const spec={name:'bili.browse_inspect',effect:'read',description:'Inspect',scenes:['watch'],params:{video:'ref'}}
const cmd={version:1,name:spec.name,id:'act1',args:{video:video.id}}
const opts={turnId:'turn1',scene:'watch',authorize:()=>true}
const setup=(fn=ctx=>ctx.refs.video.kind)=>{
  const registry=createRegistry()
  registry.register(spec,fn)
  return registry
}
test('event copies and freezes payloads, preserves resource provider and rejects authority',()=>{
  const e=event({...item,platform:'embedded',replyTo:'parent'})
  assert.equal(e.content[0].resource.platform,'bili')
  assert.equal(e.replyTo,'parent')
  assert.throws(()=>{e.sender.id='other'})
  for(const bad of [{version:2},{sender:{id:'a',owner:true}},{token:'x'},{at:0},{content:[{type:'raw'}]},
    {content:[{type:'text',text:'字'.repeat(23000)}]}])assert.throws(()=>event({...item,...bad}))
  assert.throws(()=>resource({...video,url:'x'}))
  assert.throws(()=>capability({...spec,params:{target:'text'}}))
})
test('scene, turn and resource isolation, registry seals on use',async()=>{
  const r=setup()
  assert.throws(()=>r.register(spec,()=>{}))
  const one=r.begin(item,opts)
  const two=r.begin({...item,content:[]},{...opts,turnId:'t2'})
  assert.throws(()=>r.register({...spec,name:'x.y'},()=>{}))
  assert.deepEqual(r.begin(item,{...opts,scene:'dm'}).list(),[])
  one.open([spec.name])
  await assert.rejects(two.execute(cmd),{code:'not_open'})
  two.open([spec.name])
  await assert.rejects(two.execute(cmd),{code:'unknown_resource'})
  assert.equal(await one.execute(cmd),'video')
  await assert.rejects(one.execute(cmd),{code:'duplicate_action'})
  one.close()
  one.close()
  await assert.rejects(one.execute(cmd),{code:'closed'})
})
test('opening is atomic, routing fields forbidden and policy rechecked on execution',async()=>{
  let granted=true
  const t=setup().begin(item,{...opts,authorize:()=>granted})
  assert.throws(()=>t.open([spec.name,'x.y']))
  await assert.rejects(t.execute(cmd),{code:'not_open'})
  assert.throws(()=>t.open(Array(4).fill(spec.name)))
  t.open([spec.name])
  await assert.rejects(t.execute({...cmd,args:{...cmd.args,chatId:'other'}}))
  granted=false
  await assert.rejects(t.execute(cmd),{code:'forbidden'})
  for(const authorize of [()=>{throw Error()},async()=>true,()=>1]){
    assert.deepEqual(setup().begin(item,{...opts,authorize}).list(),[])
  }
})
test('host only exposes names until opened and closes inflight work',async()=>{
  let unblock,signal
  const host=createHost(setup(ctx=>new Promise(resolve=>{unblock=resolve;signal=ctx.signal})))
  const t=host.start(item,opts)
  assert.throws(()=>host.start(item,opts))
  assert.deepEqual(t.snapshot().directory,[spec.name])
  assert.deepEqual(t.snapshot().tools,[])
  t.whale_open([spec.name])
  assert.equal(t.snapshot().tools.length,1)
  const p=t.call(cmd)
  await assert.rejects(t.call(cmd),{code:'duplicate_action'})
  host.dispose()
  assert.ok(signal.aborted)
  unblock(null)
  await assert.rejects(p,{code:'closed'})
  assert.throws(()=>t.snapshot())
})
test('Bili read-only boundary and per-plugin namespaces',async()=>{
  const plugins={browse:({register,service})=>{
    register(spec,ctx=>service.inspect(ctx.refs.video))
    register({...spec,name:'bili.browse_save',effect:'save'},()=>assert.fail())
  }}
  const a=createBiliAdapter({plugins,services:{browse:{inspect:v=>v.id}},policy:()=>true})
  assert.throws(()=>a.start({...item,platform:'qq'},opts))
  const t=a.start(item,opts)
  assert.deepEqual(t.snapshot().directory,[spec.name])
  assert.throws(()=>t.whale_open(['bili.browse_save']))
  t.whale_open([spec.name])
  assert.equal(await t.call(cmd),video.id)
  a.dispose()
  assert.throws(()=>createBiliAdapter({plugins:{dm:plugins.browse},policy:()=>true}))
})
test('only handler-created references can be reused in a turn',async()=>{
  const r=setup(ctx=>ctx.refs.video.id)
  const search={name:'bili.browse_search',description:'Search',effect:'read',scenes:['watch'],params:{}}
  r.register(search,ctx=>ctx.remember(video))
  const t=r.begin({...item,content:[]},opts)
  t.open([spec.name,search.name])
  await t.execute({version:1,id:'a2',name:search.name,args:{}})
  assert.equal(await t.execute(cmd),'res-1')
})
