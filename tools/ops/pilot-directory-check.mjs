// Server only. stdin contains the actual header declarations, no chat body.
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {mountDirectory} from '../../bridge/adapters/dsh-bridge-context/tool-directory.mjs'
import {parseChatIdFromSessionId as parse} from '../../bridge/adapters/dsh-bridge-context/index.js'
const {sid,tools}=JSON.parse(readFileSync(0,'utf8'))
const pkg=name=>import(process.argv[2]+'/'+name+'/lib/index.js')
const {Context}=await pkg('cordis')
const {createScope}=await pkg('dsh-scope')
const {agentEvents}=await pkg('dsh-agent')
const {ToolsService}=await pkg('dsh-tools')
const ctx=new Context()
ctx.provide('systemPrompt',{tools(){},section(){return ()=>{}}})
ctx.plugin(ToolsService)
await ctx.lifecycle?.flush?.()
let historyAllowed=false
for (const t of tools) ctx.tools.register({...t,output:{schema:{type:'object'},render:()=>[]},
  execute(){throw Error('must never dispatch')}},t.name==='qq_group_history'?{when:()=>historyAllowed}:{})
const scoped=await new Promise(resolve=>ctx.inject(['tools'],child=>{ resolve(child) }))
const agent={session:{id:sid}}
agent.ctx=createScope(scoped,agent).ctx
const dispatch=agentEvents(scoped,agent)
mountDirectory(ctx,parse)
const defs=()=>agent.ctx.tools.definitions(agent)
async function admitted() {
  const set=await agent.ctx.tools.resolve({agent,signal:new AbortController().signal})
  try { return agent.ctx.tools.definitions(agent,set).map(t=>t.name).sort() }
  finally { set.dispose() }
}
const claim=turn=>dispatch.emit('agent/inbox/claimed',{turn})
claim(1)
assert.equal(defs().length,1)
const open=defs()[0]
assert.equal(open.name,'whale_open')
assert.deepEqual(await admitted(),['whale_open'])
const call=(...paths)=>open.execute({paths},{agent}).then(r=>r.text)
assert.equal(await call('../bash'),'unavailable')
assert.equal(await call('shell/bash'),'ok')
claim(1)
assert.deepEqual(defs().map(t=>t.name).sort(),['bash','whale_open'])
assert.deepEqual(await admitted(),['bash','whale_open'])
assert.equal(await call('whale/whale_memory','qq/qq_group_history'),'ok')
assert.equal(await call('file/read','shell/bash','whale/whale_memory','qq/qq_group_history'),'unavailable')
assert.equal(await call('file/read','../bash'),'unavailable')
assert.equal(defs().length,4)
assert.equal(await call('file/read'),'ok')
assert.equal(await call('file/read'),'ok')
assert.deepEqual(await admitted(),['bash','read','whale_memory','whale_open'])
historyAllowed=true
assert.deepEqual(await admitted(),['bash','qq_group_history','read','whale_memory','whale_open'])
assert.equal(ctx.tools.definitions().length,tools.length)
claim(2)
assert.equal(defs().length,1)
assert.equal(await call('shell/bash'),'unavailable')
await dispatch.serial('agent/turn-stopping',{turn:2})
assert.equal(defs().length,tools.length)
console.log('schemas',tools.length,1,'bytes',Buffer.byteLength(JSON.stringify(tools)),
  Buffer.byteLength(JSON.stringify([{name:open.name,description:open.description,parameters:open.parameters}])))
await ctx.lifecycle?.stop?.()
