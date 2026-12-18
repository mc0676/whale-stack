// Server replay only. stdin is assembled on the server, never persisted.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import {fitDayRow} from '../../bridge/src/conversation-day.mjs'
import {usageOf,toolResultBytes,observeRequests} from '../../bridge/adapters/dsh-bridge-context/request-meter.mjs'
const {system,tools,row,result,use,sid,scope}=JSON.parse(fs.readFileSync(0,'utf8'))
const fields=[new Date((row[0]+28800)*1000).toISOString().slice(11,16),String(row[1]),String(row[2]),row[3]]
const full=fitDayRow(fields,640)
assert.ok(full && JSON.stringify(fields)===full)
const n=Buffer.byteLength(full)
const small=fitDayRow(fields,Math.max(96,n-20))
assert.ok(small && Buffer.byteLength(small)<n && JSON.parse(small).slice(0,3).join()===fields.slice(0,3).join())
assert.equal(fitDayRow(fields,32),null)
const k=toolResultBytes([result])
assert.ok(k>0 && k===Buffer.byteLength(JSON.stringify(result.content)))
if(use[0].cacheReadTokens==null)assert.equal(usageOf(use[0]).cached,null)
console.log('row bytes',n,Buffer.byteLength(small),'tool bytes',k,'input',use.reduce((s,u)=>s+usageOf(u).input,0))
let stream,ran=0
const reports=[]
globalThis.fetch=async (_,opt)=>{reports.push(JSON.parse(opt.body));return {}}
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'whale-control-'))
process.on('exit',()=>{fs.rmSync(path.join(dir,'ledger.db'),{force:true});fs.rmdirSync(dir)})
process.env.WHALE_BUDGET_DB=path.join(dir,'ledger.db')
const cap={input:1e7,output:1e7,total:1e7,micro_cny:2e7}
const policy={prices:{'local/replay':[1,1]},request:{...cap,toolBytes:k},turn:{...cap,requests:1},day:cap,all:cap}
process.env.WHALE_BUDGET_POLICY=JSON.stringify(policy)
const meter=observeRequests({on:(_,fn)=>{stream=fn}},{budgetMode:'enforce'},'')
meter.bind(sid,{chatId:scope,traceId:'replay',mid:String(row[2])})
const invoke=async()=>{for await(const chunk of stream({sessionId:sid,provider:'local',model:'replay',system,tools,messages:[result],maxTokens:500},async function*(){ran++;yield {type:'usage',usage:use[1]};yield {type:'finish',reason:'stop'}})){}}
await invoke()
assert.equal(reports[0].shapes.toolResults,k)
assert.equal(reports[0].budgetState,'settled')
await assert.rejects(invoke)
assert.equal(ran,1)
assert.equal(reports[1].state,'blocked')
policy.request.toolBytes=k-1
policy.turn.requests=3
process.env.WHALE_BUDGET_POLICY=JSON.stringify(policy)
await assert.rejects(invoke)
assert.equal(ran,1)
assert.equal(reports[2].state,'blocked')
meter.dispose()
console.log('guard ok')

