/** Read-only aggregate status. Does not import the Bili plugin, run CLI or access the network. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'

const home=process.env.DSH_HOME||path.join(os.homedir(),'.dsh')
const dir=process.env.WHALE_POLL_DIR||path.join(home,'whale-poll')
const cliHome=path.join(os.homedir(),'.bili-ai')
const now=Date.now()
function data(file) {
  try{
    if(fs.statSync(file).size>1024*1024)return null
    return JSON.parse(fs.readFileSync(file,'utf8'))
  }catch{return null}
}
function age(file) {
  try{return Math.floor(Math.max(0,now-fs.statSync(file).mtimeMs)/1000)}catch{return null}
}
const cfg=data(path.join(home,'bili-whale.config.json'))
const plugin=path.join(home,'plugins','dsh-bili-whale')
const cmd=cfg?.toolsPath||path.join(plugin,'tools','bili.mjs')
const dm=path.join(path.dirname(cmd),'commands','dm-await.mjs')
const readCode=file=>{
  try{return fs.readFileSync(file,'utf8')}catch{return ''}
}
const code=readCode(dm)
const scheduler=readCode(path.join(plugin,'lib','scheduler.js'))
// This is an on-disk diagnostic only. Do not alter the host's archive or replay queued work.
const archived=data(path.join(home,'storages','workspace.json'))?.global?.archivedSessionIds
const isArchived=id=>Array.isArray(archived)?archived.includes(id):null
const proposed=process.env.WHALE_BILI_CHAT_SESSION||'bili-whale-chat'
const windowKey=createHash('sha256').update(proposed).digest('hex')
const current=data(path.join(home,'whale-dm','windows',windowKey+'.json'))
const queue=data(path.join(home,'whale-dm','pending.json'))
const stats=data(path.join(dir,'dm.json'))
const lastSubmit=Number.isFinite(stats?.lastSubmit)?Math.round((now-stats.lastSubmit)/1000):null
const entries=Array.isArray(queue?.entries)?queue.entries:[]
const states=['running','idle','held','error','locked','retry','cursor-conflict','disabled','empty','submitted','scheduled','stopped']
const summary={
  windows:{legacyNightArchived:isArchived('bili-whale-night'),
    ownerChatArchived:current?.sid?isArchived(current.sid):null,
    rotating:scheduler.includes('privateWindows('),ownerWindowCreated:!!current?.sid,
    lastInboundAgeSeconds:Number.isFinite(current?.last)?Math.max(0,Math.floor((now-current.last)/1000)):null},
  configured:typeof cfg?.listen?.dm==='boolean'?cfg.listen.dm:null,
  files:{cli:fs.existsSync(cmd),directMessageCommand:Boolean(code),
         scheduler:scheduler?createHash('sha256').update(scheduler).digest('hex').slice(0,12):null,
         installedCursorAdapter:code.includes('process.env.WHALE_DM_CURSOR'),
         stableOwnerWindow:scheduler.includes('ownerSession')},
  poll:{state:states.includes(stats?.state)?stats.state:null,ageSeconds:age(path.join(dir,'dm.json')),
        cursorAgeSeconds:age(path.join(cliHome,'dm-await-state.json')),
        errorLogAgeSeconds:age(path.join(cliHome,'dm-tick-err.log')),
        lockAgeSeconds:age(path.join(dir,'dm.lock'))},
  handoff:{ready:entries.filter(e=>e.phase==='ready').length,uncertain:entries.filter(e=>e.phase==='pending').length,
           lastSubmissionAgeSeconds:lastSubmit,receivedByAgent:null,replyOnSite:null}
}
console.log(JSON.stringify(summary))
