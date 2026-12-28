import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { persist } from './poll-runtime.js'

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const fail=code=>Object.assign(new Error(code),{code})
const read=(file,missing=null)=>{
  try { return JSON.parse(fs.readFileSync(file,'utf8')) }
  catch(e){ if(e.code==='ENOENT')return missing; throw fail('DM_INVALID_STATE') }
}

// Never combine an untrusted sender's message with an owner instruction.
function normalizeBatchMessages(rawList, fallback) {
  const source = Array.isArray(rawList) && rawList.length ? rawList : (fallback ? [fallback] : [])
  const seen = new Set()
  const out = []
  for (const item of source) {
    if (!item || typeof item !== 'object') continue
    const ts = Number(item.ts ?? item.timestamp ?? 0)
    const seqno = Number(item.seqno ?? item.msg_seqno ?? 0)
    const msgKey = item.msgKey ?? item.msg_key ?? ''
    const text = String(item.text ?? '')
    const dedup = msgKey ? `k:${msgKey}` : seqno > 0 ? `s:${seqno}` : `t:${ts}:${text}`
    if (seen.has(dedup)) continue
    seen.add(dedup)
    out.push({ ts: Number.isFinite(ts) ? ts : 0, seqno: Number.isFinite(seqno) ? seqno : 0, msgKey: String(msgKey || ''), text })
  }
  out.sort((a, b) => (a.ts - b.ts) || (a.seqno - b.seqno))
  return out
}

export function dmEntries(result) {
  if (!result) throw fail('DM_CLI_FAILED')
  if (result.ok===false || (result.exitCode!==undefined && result.exitCode!==0)) {
    // dm-await exits 1 with exactly {"hit":false} on a successful empty poll.
    if (result.exitCode===1 && !String(result.err??'').trim()) {
      let empty
      try { empty=JSON.parse(String(result.out??'')) } catch {}
      if (empty?.hit===false && Object.keys(empty).length===1) return []
    }
    throw fail('DM_CLI_FAILED')
  }
  let data
  for (const line of String(result.out??'').trim().split(/\r?\n/).reverse()) {
    try {
      const value=JSON.parse(line)
      if (typeof value?.hit==='boolean' || Array.isArray(value?.others)) {data=value;break}
    } catch {}
  }
  if (!data || data.ok===false) throw fail('DM_INVALID_OUTPUT')
  const entries=[]
  function add(o,owner,rawList) {
    if (!/^[1-9]\d*$/.test(String(o?.mid??'')))throw fail('DM_INVALID_ACTOR')
    const uid=String(o.mid)
    const batch=normalizeBatchMessages(rawList,{ts:o.ts??data.ts??0,seqno:o.seqno??0,msgKey:o.msgKey??'',text:o.text??''})
    const text=batch.length>1?batch.map(m=>m.text).join('\n'):String(batch[0]?.text??o.text??'')
    const seqnos=batch.map(m=>m.seqno).filter(n=>n>0)
    const msgKeys=batch.map(m=>m.msgKey).filter(Boolean)
    const firstTs=batch[0]?.ts??(o.ts??data.ts??null)
    const lastTs=batch.at(-1)?.ts??(o.ts??data.ts??null)
    const idSeed=msgKeys.length?[owner,uid,msgKeys]:seqnos.length?[owner,uid,seqnos]:[owner,uid,lastTs??null,text]
    const id=hash(idSeed)
    if (!entries.some(e=>e.id===id)) {
      const item={id,uid,owner,text,phase:'ready'}
      if (batch.length>1 || msgKeys.length || seqnos.length) {
        item.msgCount=batch.length||1
        if (seqnos.length) item.seqnos=seqnos
        if (msgKeys.length) item.msgKeys=msgKeys
        if (firstTs) item.firstTs=firstTs
        if (lastTs) item.lastTs=lastTs
      }
      entries.push(item)
    }
  }
  if (data.hit) add(data,true,data.ownerMessages??data.messages)
  for (const o of data.others??[]) add(o,false,o.messages)
  return entries
}

export function dmChannel({root,cli,run,signal,notify}) {
  const dir=path.join(root,'whale-dm')
  const file=path.join(dir,'pending.json')
  const scratch=path.join(dir,'cursor.next')
  const original=path.join(os.homedir(),'.bili-ai','dm-await-state.json')
  const ext=path.join(path.dirname(cli),'commands','dm-await.mjs')
  const capable=()=>{
    try { return fs.readFileSync(ext,'utf8').includes('WHALE_DM_CURSOR') }
    catch { return false }
  }
  function status(state,cursorMode,queue) {
    notify({state,cursorMode,pending:queue?.entries.filter(r=>r.phase!=='accepted').length??0})
  }
  async function poll(deliver) {
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
    let job=read(file)
    if (job===null) {
      const staged=capable()
      const before=staged?read(original,{}):null
      if (staged) persist(scratch,before)
      const result=await run(['dm-await','--once','--json'],staged?{WHALE_DM_CURSOR:scratch}:{})
      const entries=dmEntries(result)
      const after=staged?read(scratch):null
      if(staged && (!after || typeof after!=='object'))throw fail('DM_CURSOR_MISSING')
      const cursorMode=staged?'staged':'legacy'
      if(!entries.length && (!staged || hash(before)===hash(after))){
        status('empty',cursorMode)
        return
      }
      job={cursorMode,entries,previous:hash(before),after,createdAt:Date.now()}
      // The legacy command can omit owner timestamps. Bind the request ID to this persisted poll.
      for (const entry of entries)entry.id=hash([entry.id,job.createdAt])
      persist(file,job)
    }
    if(signal())return
    let deliveryError=null
    for(const entry of job.entries) {
      if(entry.phase==='accepted')continue
      if(entry.phase!=='ready'){
        status('held',job.cursorMode,job)
        continue
      }
      if(signal())return
      const mark=()=>{
        entry.phase='pending'
        entry.submittedAt=Date.now()
        persist(file,job)
      }
      try {
        await deliver(entry,mark)
        entry.phase='accepted'
        entry.text=''
        persist(file,job)
      } catch(e) {
        status(entry.phase==='ready'?'retry':'held',job.cursorMode,job)
        deliveryError=e
      }
    }
    if(job.entries.some(e=>e.phase!=='accepted')){
      status(job.entries.some(e=>e.phase==='pending')?'held':'retry',job.cursorMode,job)
      if(deliveryError)throw deliveryError
      return
    }
    if(job.cursorMode==='staged'){
      const current=hash(read(original,{}))
      if(current!==job.previous && current!==hash(job.after)){
        status('cursor-conflict',job.cursorMode,job)
        return
      }
      if(current!==hash(job.after))persist(original,job.after)
      fs.rmSync(scratch,{force:true})
    }
    fs.rmSync(file,{force:true})
    status(job.entries.length?'submitted':'empty',job.cursorMode)
  }
  return {poll}
}
