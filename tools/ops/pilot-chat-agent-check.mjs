// Server-only. Keep the original system message in memory and print counts only.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {mountChatAgent} from '../../bridge/adapters/dsh-bridge-context/chat-agent.mjs'
import {mountDirectory} from '../../bridge/adapters/dsh-bridge-context/tool-directory.mjs'
import {parseChatIdFromSessionId as parse} from '../../bridge/adapters/dsh-bridge-context/index.js'
const {sid,system,persona,tools,other}=JSON.parse(readFileSync(0,'utf8'))
const pkg=name=>import(process.argv[2]+'/'+name+'/lib/index.js')
const {Context}=await pkg('cordis')
const {SystemPrompt,renderPrompt}=await pkg('dsh-system-prompt')
const {assembleContextFor,agentEvents}=await pkg('dsh-agent')
const {createScope}=await pkg('dsh-scope')
const ctx=new Context()
ctx.plugin(SystemPrompt,{includeHarnessIdentity:false})
ctx.plugin((await pkg('dsh-tools')).ToolsService)
const host=await new Promise(resolve=>ctx.inject(['systemPrompt','tools'],c=>{resolve(c)}))
const {NativeToolExecutor}=await pkg('dsh-tool-executor-native')
host.tools.setExecutor(new NativeToolExecutor(host))
for (const t of tools) host.tools.register({...t,output:{schema:{type:'object'},render:()=>[]},
  execute(){throw Error('must never dispatch')}})
const agent={session:{id:sid}}
agent.ctx=createScope(host,agent).ctx
const names=['tool:bash','tool:read','tool:write','tool:edit']
const args=assembleContextFor(agent)
const input=system.split('\n\n')
const blocks=input.filter(b=>b.includes('implementation checkout') || b.includes('Web GUI'))
assert.equal(blocks.length,2)
assert.ok(persona && system.includes(persona))
const toolText=names.map(name=>{
  const mod=name==='tool:bash'?'dsh-tool-bash':'dsh-tool-fs'
  const src=readFileSync(process.argv[2]+'/'+mod+'/lib/index.js','utf8')
  return input.find(b=>b.length>50 && src.includes(b.slice(0,48)) &&
    src.slice(Math.max(0,src.indexOf(b.slice(0,48))-420),src.indexOf(b.slice(0,48))).includes(name))
})
assert.ok(toolText.every(Boolean) && new Set(toolText).size===4)
const chosen=[persona,...blocks,...toolText]
const labels=['whale:persona-card','harness:source','app:web-surface',...names]
const pieces=system.replace(persona,'\0').split('\n\n').map(s=>s==='\0'?persona:s)
pieces.forEach((text,order)=>host.systemPrompt.section({
  name:labels[chosen.indexOf(text)] || 'retained-'+order,order,text,interpolate:false}))
const before=await host.systemPrompt.assemble(args)
assert.ok(renderPrompt(before)===system)
mountChatAgent(ctx,parse)
const after=await host.systemPrompt.assemble(args)
const unchanged=await host.systemPrompt.assemble()
assert.ok(renderPrompt(unchanged)===system)
assert.ok(renderPrompt(after)===pieces.filter(s=>!blocks.includes(s)).join('\n\n'))
assert.equal(after.sections.length,before.sections.length-2)
assert.ok(tools.some(t=>t.name==='bash'))
mountDirectory(ctx,parse)
const outside={session:{id:other}}
outside.ctx=createScope(host,outside).ctx
assert.ok(parse(other) && parse(other)!==parse(sid))
agentEvents(host,outside).emit('agent/inbox/claimed',{turn:1})
const control=await host.systemPrompt.assemble(assembleContextFor(outside))
assert.ok(renderPrompt(control)===system && control.tools.length===tools.length)
agentEvents(host,agent).emit('agent/inbox/claimed',{turn:1})
async function assemble(){
  const toolSet=await host.tools.resolve({agent,signal:new AbortController().signal})
  try {return await host.systemPrompt.assemble({...args,toolSet})}
  finally {toolSet.dispose()}
}
const compact=await assemble()
assert.deepEqual(compact.tools.map(t=>t.name),['whale_open'])
const open=host.tools.definitions(agent).find(t=>t.name==='whale_open')
assert.equal((await open.execute({paths:['shell/bash']},{agent})).text,'ok')
const bash=await assemble()
assert.deepEqual(bash.tools.map(t=>t.name).sort(),['bash','whale_open'])
assert.equal(compact.sections.length,after.sections.length-4)
assert.ok(renderPrompt(bash).includes(toolText[0]))
assert.equal(bash.sections.length,compact.sections.length+1)
assert.ok(renderPrompt(compact)===pieces.filter(s=>!blocks.includes(s)&&!toolText.includes(s)).join('\n\n'))
console.log('system chars',system.length,'without desktop',renderPrompt(after).length,'directory',renderPrompt(compact).length)
