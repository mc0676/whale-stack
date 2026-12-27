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
const keep=tools.map(t=>t.name).filter(n=>['whale_recent_chat','whale_memory','whale_draw','whale_qq',
  'whale_video','whale_browser','whale_owner_dm','modlens_read_image','qq_send_image'].includes(n))
const expected=(...extra)=>[...keep,'whale_open',...extra].sort()
assert(keep.includes('whale_memory') && keep.includes('whale_recent_chat'))
const open=defs().find(t=>t.name==='whale_open')
assert(open)
assert.deepEqual(await admitted(),expected())
const call=(...paths)=>open.execute({paths},{agent}).then(r=>r.text)
const rejected=async(...paths)=>assert.equal(JSON.parse(await call(...paths)).status,'unavailable')
await rejected('../bash')
assert.equal(await call('shell/bash'),'ok')
claim(1)
assert.deepEqual(await admitted(),expected('bash'))
await rejected('whale/whale_memory')
assert.equal(await call('qq/qq_group_history'),'ok')
await rejected('file/read','shell/bash','whale/whale_memory','qq/qq_group_history')
await rejected('file/read','../bash')
assert.deepEqual(await admitted(),expected('bash'))
assert.equal(await call('file/read'),'ok')
assert.equal(await call('file/read'),'ok')
assert.deepEqual(await admitted(),expected('bash','read'))
historyAllowed=true
assert.deepEqual(await admitted(),expected('bash','qq_group_history','read'))
assert.equal(ctx.tools.definitions().length,tools.length)
claim(2)
assert.deepEqual(await admitted(),expected())
await rejected('shell/bash')
await dispatch.serial('agent/turn-stopping',{turn:2})
assert.equal(defs().length,tools.length)
console.log('schemas',tools.length,'resident',keep.length,'lifecycle OK')
await ctx.lifecycle?.stop?.()
