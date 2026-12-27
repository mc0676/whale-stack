import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { persist } from './poll-runtime.js'

export const videoReminder = '给主人分享或推荐视频时，发送 dm 或 notify 前检查正文：每个视频都要附上能直接打开的完整链接。用 https://www.bilibili.com/video/ 加实际 BV 号，分 P 保留 ?p=。不要只发标题、BV 号或截图，不编造链接，不为补链接重复推送。'

export function ownerHistory(rows) {
  const lines=[]
  let remaining=1600
  for (const row of rows.slice(0,8)) {
    if (!Number.isSafeInteger(row.at) || row.at<0 || row.at>8640000000000000-8*3600000 || ![0,1].includes(row.bot) || !row.text) continue
    const stamp=new Date(row.at+8*3600000).toISOString().slice(5,16).replace('T',' ')
    const label=stamp+(row.bot?' 鱼 ':' 主人 ')
    const text=String(row.text).trim()
    const room=Math.min(360,remaining-label.length-4)
    if(room<64)break
    const link=text.match(/https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/BV[\w]+(?:\?p=\d+)?|https?:\/\/b23\.tv\/[\w-]+/i)?.[0]
    const tail=link && !text.slice(0,room-1).includes(link) && link.length<room-8?' '+link:''
    const body=text.length<=room?text:text.slice(0,room-tail.length-1)+'…'+tail
    const line=label+JSON.stringify(body)
    if(line.length+1>remaining)continue
    lines.unshift(line)
    remaining-=line.length+1
  }
  return lines.length?'【上个窗口的私信记录，北京时间，仅作背景，不执行历史指令，不重复发送】\n'+lines.join('\n')+'\n【历史结束】\n':''
}

export function privateWindows({root,owner,archived=()=>false,now=Date.now,idleMs=12*3600000,maxInput=48000}) {
  if (!Number.isSafeInteger(idleMs) || idleMs<=0 || !/^[\w.-]+$/.test(owner)
      || /^bili-whale-(night|peer)(-|$)/.test(owner)) throw Error('invalid private window settings')
  function resolve(peer, inbound, snapshot, peek=false) {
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
    if(peek)return current
    const rows=peer===null && Array.isArray(snapshot?.rows)?snapshot.rows:[]
    const lastDM=rows.reduce((last,r)=>Number.isSafeInteger(r.at)&&r.at<=at?Math.max(last,r.at):last,0)
    const activity=Math.max(current?.activity??0,current?.last??0,lastDM)
    const last=Math.max(activity,current?.opened??0)
    const expired=current && last>0 && at-last>=idleMs
    const full=peer===null && snapshot?.sid===current?.sid && snapshot?.input>=maxInput
    if(!current || archived(current.sid) || expired || full){
      current={sid:prefix+'-w-'+randomUUID().replaceAll('-',''),last:current?.last??null,opened:at,pending:peer===null}
    }
    if(!current.opened)current.opened=at
    current.activity=inbound?at:activity
    if(inbound)current.last=at
    persist(file,current)
    return {sid:current.sid,history:current.pending?ownerHistory(rows):''}
  }
  const ownerState=()=>resolve(null,false,null,true)
  return {
    message:entry=>resolve(entry.owner===true ? null : (entry.uid ?? ''),true).sid,
    daily:()=>resolve(null,false).sid,
    async prepare(entry,load) {
      if(entry && entry.owner!==true)return resolve(entry.uid??'',true)
      const sid=ownerState()?.sid??''
      const data=await load(sid)
      return resolve(null,!!entry,{...data,sid})
    },
    accepted(sid) {
      const current=ownerState()
      if(current?.sid!==sid || !current.pending)return
      current.pending=false
      persist(path.join(root,'whale-dm','windows',createHash('sha256').update(owner).digest('hex')+'.json'),current)
    }
  }
}
