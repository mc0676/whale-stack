import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { persist } from './poll-runtime.js'

// One conversation per correspondent. A scheduled task never extends a human idle timer.
export function privateWindows({root,owner,archived=()=>false,now=Date.now,idleMs=12*3600000}) {
  if (!Number.isSafeInteger(idleMs) || idleMs<=0 || !/^[\w.-]+$/.test(owner)
      || /^bili-whale-(night|peer)(-|$)/.test(owner)) throw Error('invalid private window settings')
  function resolve(peer, inbound) {
    if (peer!==null && !/^[1-9]\d*$/.test(String(peer))) throw Error('invalid private correspondent')
    const prefix=peer===null?owner:'bili-whale-peer-'+peer
    const key=createHash('sha256').update(prefix).digest('hex')
    const file=path.join(root,'whale-dm','windows',key+'.json')
    let current
    try {current=JSON.parse(fs.readFileSync(file,'utf8'))}
    catch(e){if(e.code!=='ENOENT')throw e}
    const at=now()
    if(current && (!current.sid?.startsWith(prefix+'-w-') ||
        !/^[a-f0-9]{32}$/.test(current.sid.slice(prefix.length+3)) ||
        (current.last!==null && !Number.isSafeInteger(current.last))))throw Error('invalid private window state')
    if(!current || archived(current.sid) || (inbound && current.last!==null && at-current.last>=idleMs)){
      current={sid:prefix+'-w-'+randomUUID().replaceAll('-',''),last:null}
    }
    if(inbound)current.last=at
    persist(file,current)
    return current.sid
  }
  return {message:entry=>resolve(entry.owner?null:entry.uid,true),daily:()=>resolve(null,false)}
}
