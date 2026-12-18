// Server only, detached native session. Never print records or dispatch tools.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import * as history from '../../bridge/adapters/dsh-bridge-context/tool-history.mjs'
import {toolResultBytes} from '../../bridge/adapters/dsh-bridge-context/request-meter.mjs'
const [header,...events]=JSON.parse(readFileSync(0,'utf8'))
const pkg=name=>import(process.argv[2]+'/'+name+'/lib/index.js')
const {Context}=await pkg('cordis')
const {Session}=await pkg('dsh-session')
const {agentEvents}=await pkg('dsh-agent')
const {ToolResultPruner}=await pkg('dsh-compaction-tool-result-pruner')
const ctx=new Context()
ctx.provide('tokenMeter',{estimateMessage:()=>0})
ctx.plugin(ToolResultPruner,{thresholdChars:4096,headChars:2048,tailChars:1024})
ctx.plugin(history)
await new Promise(resolve=>ctx.inject(['toolResultPruner'],()=>{resolve()}))
const user=events.findLast(e=>e.type==='user/message' && e.data.source?.kind==='plugin:dsh-onebot')
const boundary=events.findLast(e=>e.type==='turn/start' && e.seq<user.seq)
const session=Session.create(header.id,events.slice(0,boundary.seq),header)
const agent={session}
const dispatch=agentEvents(ctx,agent)
const size=()=>toolResultBytes(session.deriveMessages())
const old=size()
assert.ok(old>=32768)
const originals=session.surface.nodes.filter(n=>session.eventAt(n).type==='tool/result')
const step=async (step,messages,kind='enter')=>{
  const decision={kind,messages}
  assert.equal(await dispatch.waterfall('agent/pre-step',{step,messages},async()=>decision),decision)
}
await step(2,[user.data])
await step(1,[])
await step(1,[user.data],'reject')
assert.equal(size(),old)
await step(1,[user.data])
const after=size()
assert.ok(after<old)
for (const seq of originals) assert.deepEqual(session.eventAt(seq).data,events[seq].data)
await step(1,[user.data])
assert.equal(size(),after)
console.log('history',old,after,'originals',originals.length)
await ctx.lifecycle?.stop?.()
