import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export function persist(file, data) {
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
  const tmp=file+'.'+randomUUID()+'.tmp'
  try {
    fs.writeFileSync(tmp,JSON.stringify(data)+'\n',{mode:0o600,flag:'wx'})
    fs.renameSync(tmp,file)
  } finally { fs.rmSync(tmp,{force:true}) }
}

export function pollRuntime(root,log) {
  const dir=process.env.WHALE_POLL_DIR || path.join(root,'whale-poll')
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const tasks=new Map()
  let closed=false
  function save(t) {
    try { persist(path.join(dir,t.name+'.json'),t) }
    catch {log('[bili-whale] 状态写入失败 '+t.name)}
  }
  function lock(name) {
    const file=path.join(dir,name+'.lock')
    try { fs.writeFileSync(file,String(process.pid),{flag:'wx',mode:0o600}) }
    catch(e) {
      if(e.code!=='EEXIST') throw e
      const pid=Number(fs.readFileSync(file,'utf8'))
      if(!Number.isSafeInteger(pid)||pid<1)return null
      try {process.kill(pid,0);return null}
      catch(error){if(error.code!=='ESRCH')return null}
      // Never remove another instance's lock. Stale locks are surfaced for maintenance.
      log('[bili-whale] 发现已退出进程的锁 '+name)
      return null
    }
    return ()=>fs.rmSync(file,{force:true})
  }
  function schedule(name,task,delay,period) {
    let pending=false, timer, running=false
    const t={name,period,state:'scheduled',last:null,next:Date.now()+delay,checks:0,
      submissions:0,errors:0,lastError:null,dependencies:['sessionController','node',({night:'bili CLI',comment:'msgfeed',dm:'dm-await',live:'danmaku-await'})[name]||'bili CLI']}
    tasks.set(name,t)
    const later=ms=>{
      if(closed)return
      clearTimeout(timer)
      t.next=Date.now()+ms
      timer=setTimeout(run,ms)
      save(t)
    }
    async function run(){
      if(closed)return
      if(running){pending=true;return}
      running=true
      clearTimeout(timer)
      let unlock
      const beforeErrors=t.errors
      try {
        unlock=lock(name)
        if(!unlock){t.state='locked';return}
        Object.assign(t,{state:'running',last:Date.now(),next:null,runId:randomUUID(),lastError:null})
        t.checks++
        save(t)
        await task()
        if(t.state==='running')t.state='idle'
      } catch(e) {
        if (!['held','error','retry','cursor-conflict'].includes(t.state)) {
          t.state='error'
          t.lastError=/^[A-Z0-9_]{1,48}$/.test(e?.code)?e.code:'CHECK_FAILED'
        }
        if(t.errors===beforeErrors && t.lastError!=='CHECK_DELIVERY')t.errors++
        log('[bili-whale] '+name+' '+t.lastError)
      } finally {
        try {unlock?.()} catch {t.state='lock-error'}
        running=false
        if(closed){t.state='stopped';t.next=null;save(t)}
        else later(pending?0:period)
        pending=false
      }
    }
    later(delay)
    return {run,stop(){clearTimeout(timer);t.state='stopped';t.next=null;save(t)}}
  }
  async function submit(name,key,send,session){
    if(closed)throw Object.assign(Error(),{code:'STOPPED'})
    const t=tasks.get(name)
    if(t && session)t.sessionRef=createHash('sha256').update(String(session)).digest('hex').slice(0,12)
    const receipt=key?path.join(dir,'receipt-'+createHash('sha256').update(key).digest('hex')):null
    if(receipt){
      try {fs.writeFileSync(receipt,'pending',{flag:'wx',mode:0o600})}
      catch(e){
        if(e.code!=='EEXIST')throw e
        if(fs.readFileSync(receipt,'utf8')==='sent')return
        if(t){t.state='held';t.lastError='CHECK_DELIVERY';save(t)}
        throw Object.assign(Error(),{code:'CHECK_DELIVERY'})
      }
    }
    try {
      const result=await send()
      if(result===false||result?.ok===false||result?.error||result?.reason?.kind==='blocked')
        throw Object.assign(Error(),{code:'PROMPT_REJECTED'})
      if(receipt)fs.writeFileSync(receipt,'sent',{mode:0o600})
      if(t){t.submissions++;t.lastSubmit=Date.now();t.state='submitted';save(t)}
      return result
    } catch(e) {
      if(t){t.state=receipt?'held':'error';t.errors++;t.lastError=receipt?'CHECK_DELIVERY':e?.code==='PROMPT_REJECTED'?'PROMPT_REJECTED':'PROMPT_FAILED';save(t)}
      throw e
    }
  }
  function failed(name,code) {
    const t=tasks.get(name)
    if(!t||closed||['error','held','retry','cursor-conflict'].includes(t.state))return
    t.errors++
    t.lastError=code
    t.state='error'
    save(t)
  }
  function note(name,fields) {
    const task=tasks.get(name)
    if (!task)return
    Object.assign(task,fields)
    save(task)
  }
  return {schedule,submit,note,failed,close(){closed=true}}
}
