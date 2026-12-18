/** Reconcile an uncertain handoff while the scheduler is stopped. Never send a message. */
import fs from 'node:fs'
import path from 'node:path'
import { persist } from './plugin/poll-runtime.js'

const [action='status',key]=process.argv.slice(2)
const home=process.env.DSH_HOME
if (!home)throw Error('DSH_HOME required')
const file=path.join(home,'whale-dm','pending.json')
const lock=path.join(process.env.WHALE_POLL_DIR||path.join(home,'whale-poll'),'dm.lock')
if (!fs.existsSync(file)) {
  console.log('empty')
} else if(action==='status'){
  const state=JSON.parse(fs.readFileSync(file,'utf8'))
  console.log({mode:state.cursorMode,entries:state.entries.map(e=>({key:e.id.slice(0,16),owner:e.owner,phase:e.phase}))})
} else {
  if(!['confirm-received','confirm-not-received'].includes(action)||!/^[0-9a-f]{16}$/.test(key))throw Error('invalid action or receipt')
  fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})
  try {
    const state=JSON.parse(fs.readFileSync(file,'utf8'))
    const matched=state.entries.filter(e=>e.phase==='pending'&&e.id.startsWith(key))
    if(matched.length!==1)throw Error('no unique pending handoff')
    matched[0].phase=action==='confirm-received'?'accepted':'ready'
    if(matched[0].phase==='accepted')matched[0].text=''
    persist(file,state)
    console.log(matched[0].phase)
  }finally{fs.rmSync(lock,{force:true})}
}
