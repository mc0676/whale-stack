import { pilotOwner, trustedQQs } from './day-memory.mjs'
import { formatSpeaker } from './turn-context.mjs'
// The gateway keeps references only. Never copy a transcript into a second prompt store.
const day=ts=>Math.floor((ts+14400)/86400)
const number=x=>/^[1-9]\d*$/.test(String(x))
const bytes=s=>Buffer.byteLength(s,'utf8')

// Only shorten verified raw rows, never a summary, a direct quote or a QQ id.
// Keep natural compact line format: [HH:MM 昵称(QQ)] 原话.
export function fitDayRow(fields,limit){
  if(!Array.isArray(fields)||fields.length<3)return null
  const time=String(fields[0]??''),speaker=String(fields[1]??''),raw=String((fields.length>=4?fields[3]:fields[2])??'').replace(/\s+/g,' ').trim()
  if(!raw||limit<64)return null
  const head=`[${time} ${speaker}] `
  const full=head+raw
  if(bytes(full)<=limit)return full
  const suffix='…[节选]'
  let remaining=limit-bytes(head+suffix)
  if(remaining<24)return null
  let prefix=''
  for(const ch of raw){
    remaining-=bytes(ch)
    if(remaining<0)break
    prefix+=ch
  }
  return bytes(prefix.trim())>=24 ? head+prefix+suffix : null
}
const terms=s=>new Set(String(s).toLowerCase().match(/[a-z0-9]{3,}|[\u4e00-\u9fff]{2,4}/gu)??[])

export class ConversationDay {
  constructor(store,{memory,grants=[]}={}){
    this.db=store.db
    this.memory=memory
    this.grants=Array.isArray(grants)?grants.slice(0,32):[]
    this.pending=new Map()
    this.db.exec(`CREATE TABLE IF NOT EXISTS whale_participation(
      bot TEXT,chat TEXT,seq INTEGER,stamp INTEGER,reply TEXT,direct INTEGER,sent INTEGER,
      PRIMARY KEY(bot,chat,seq));
      CREATE TABLE IF NOT EXISTS whale_seen(
      bot TEXT,chat TEXT,session TEXT,seq INTEGER,stamp INTEGER,
      PRIMARY KEY(bot,chat,session,seq));`)
  }
  note(bot,row,relation={},sent=false){
    if(!row || !number(bot) || !row.message_id || !row.seq)return
    const direct=row.chat_type==='private'||row.chat_type==='bili'||relation.targets?.includes(String(bot))
    const parent=relation.reply?this.db.prepare('SELECT sent FROM whale_participation p JOIN messages m ON p.seq=m.seq WHERE p.bot=? AND p.chat=? AND m.message_id=?').get(String(bot),row.chat_id,String(relation.reply)):null
    this.db.prepare('INSERT OR IGNORE INTO whale_participation VALUES(?,?,?,?,?,?,?)')
      .run(String(bot),row.chat_id,row.seq,row.ts,String(relation.reply||''),Number(!!(direct||parent?.sent)),Number(sent))
    if(this.lastDay!==day(row.ts)){
      const start=day(row.ts)*86400-14400
      this.db.prepare('DELETE FROM whale_seen WHERE stamp<?').run(start)
      this.db.prepare('DELETE FROM whale_participation WHERE stamp<?').run(start)
      this.lastDay=day(row.ts)
    }
  }
  summaries(current,bot,sid,fresh){
    if(current.chat_type!=='group')return []
    const results=[]
    try{
      const m=this.memory?.getStore()
      if(!m)return []
      const local=m.prepare(`SELECT key,version FROM whale_revision r WHERE scope=? AND kind='event'
        AND active=1 AND NOT EXISTS (SELECT 1 FROM whale_revision n WHERE n.scope=r.scope
        AND n.key=r.key AND n.version>r.version) ORDER BY rowid DESC LIMIT 12`).all(current.chat_id)
      const refs=local.map(r=>({...r,from:current.chat_id,to:current.chat_id}))
      for(const grant of [...refs,...this.grants]){
        const {from,to,key,version,topic}=grant
        const same=from===to
        if(to!==current.chat_id||!/^group:[1-9]\d*$/.test(from)||!Number.isSafeInteger(version))continue
        if(!same && (
          !['红石','插件','模型','群聊机器人','视频','游戏','服务器','音乐','编程'].includes(topic)
          ||!current.raw_text.includes(topic)))continue
        const rev=m.prepare(`SELECT rowid,version,kind,active,payload FROM whale_revision
          WHERE scope=? AND key=? ORDER BY version DESC LIMIT 1`).get(from,key)
        if(!rev?.active||rev.kind!=='event'||rev.version!==version)continue
        const seq=-Number(rev.rowid)
        if(this.db.prepare('SELECT 1 FROM whale_seen WHERE bot=? AND chat=? AND session=? AND seq=?')
          .get(String(bot),to,sid,seq))continue
        const item=JSON.parse(rev.payload)
        if(typeof item.text!=='string'||!item.evidence?.length||item.evidence.length>16)continue
        if(!same&&!item.text.includes(topic))continue
        if(same&&!fresh&&![...terms(current.raw_text)].some(t=>item.text.includes(t)))continue
        if(same&&!item.evidence.some(e=>this.db.prepare(`SELECT 1 FROM whale_participation
            WHERE bot=? AND chat=? AND seq=? AND direct=1`).get(String(bot),from,e.seq)))continue
        const valid=item.evidence.every(e=>{
          if(!Number.isSafeInteger(e.seq)||!Number.isSafeInteger(e.legacy)||day(e.ts)!==day(current.ts)
            || e.ts>current.ts||e.seq>=current.seq)return false
          const r=this.db.prepare(`SELECT raw_text FROM messages WHERE seq=? AND chat_id=? AND user_id=?
            AND message_id=? AND ts=? AND (is_admin=0 OR (is_admin=1 AND CAST(user_id AS TEXT)=?))
            AND is_bot=0 AND chat_type='group'`)
            .get(e.seq,from,String(e.qq),String(e.mid),e.ts,same?pilotOwner(from):null)
          return r?.raw_text && m.prepare(`SELECT 1 FROM memories WHERE id=? AND source=? AND content=?
            AND privacy=0 AND retired=0 AND is_active=1`).get(e.legacy,'chat:'+from,r.raw_text)
        })
        if(valid){
          let text='[授权印象] 今天聊过'+topic+'，不代表本群经历。'
          if(same){
            const aliases=new Map(item.evidence.map(e=>[e.who,String(e.qq)]))
            const summary=item.text.replace(/\bP\d+\b/g,s=>aliases.get(s)||'未知')
            text='[今日事件] '+JSON.stringify(summary)
          }
          results.push({seq,text,rank:same?3:1,refs:same?item.evidence.map(e=>e.seq):[]})
        }
        if(results.length===3)break
      }
    }catch{return []}
    return results
  }
  prepare({current,bot,sid,fresh,reply,approved,now,maxBytes=1000,delta=[],ownerQQs=trustedQQs()}){
    const chat=current.chat_id
    const empty={today:[],delta:[],skipped:delta.length}
    if(!sid||!number(bot)||day(current.ts)!==day(Math.floor(now/1000)))return empty
    const group=current.chat_type==='group'
    const isBili=chat.startsWith('bili:')
    if(!group && !isBili && chat!=='private:'+current.user_id)return empty
    const ownerSet=new Set((ownerQQs||[]).map(String).filter(Boolean))
    const isOwnerPriv=(current.chat_type==='private'&&ownerSet.has(String(current.user_id)))||chat==='bili:owner'
    const start=day(current.ts)*86400-14400
    let data
    if(isOwnerPriv){
      const privChats=[...new Set(['bili:owner',...[...ownerSet].map(q=>`private:${q}`)])]
      const ph=privChats.map(()=>'?').join(',')
      data=this.db.prepare(`SELECT m.seq,m.chat_id,m.chat_type,m.user_id,m.nick,m.title,m.message_id,m.ts,m.raw_text,m.text_summary,
        m.is_admin,m.is_bot,p.sent,p.direct,p.reply,v.seq AS seen
        FROM whale_participation p JOIN messages m ON p.seq=m.seq AND p.chat=m.chat_id
        LEFT JOIN whale_seen v ON v.bot=p.bot AND v.chat=? AND v.session=? AND v.seq=p.seq
        WHERE p.bot=? AND (p.chat IN (${ph}) OR m.chat_type='group') AND m.seq<? AND m.ts BETWEEN ? AND ?
        ORDER BY m.seq DESC LIMIT 200`).all(chat,sid,String(bot),...privChats,current.seq,start,current.ts)
    }else{
      data=this.db.prepare(`SELECT m.seq,m.chat_id,m.chat_type,m.user_id,m.nick,m.title,m.message_id,m.ts,m.raw_text,m.text_summary,
        m.is_admin,m.is_bot,p.sent,p.direct,p.reply,v.seq AS seen
        FROM whale_participation p JOIN messages m ON p.seq=m.seq AND p.chat=m.chat_id
        LEFT JOIN whale_seen v ON v.bot=p.bot AND v.chat=p.chat AND v.session=? AND v.seq=p.seq
        WHERE p.bot=? AND p.chat=? AND m.seq<? AND m.ts BETWEEN ? AND ?
        ORDER BY m.seq DESC LIMIT 160`).all(sid,String(bot),chat,current.seq,start,current.ts)
    }
    const accepted=new Set(approved.map(x=>x.seq))
    const latest=delta.length?delta[0].seq:current.seq
    const candidates=this.summaries(current,bot,sid,fresh)
    const query=terms(current.raw_text)
    let follow=null
    for(const r of data){
      const cross=r.chat_id!==chat
      if(r.is_bot && (!r.sent||(String(r.user_id)!==String(bot)&&r.chat_type!=='bili')))continue
      if(!r.is_bot && !group && !cross && !isBili && String(r.user_id)!==String(current.user_id))continue
      const responded=follow && (follow.reply?follow.reply===String(r.message_id):
        follow.ts>=r.ts && follow.ts-r.ts<=90 && this.db.prepare(
          'SELECT 1 FROM turn_injections WHERE chat_id=? AND mid=? LIMIT 1').get(r.chat_id,String(r.message_id)))
      if(r.sent)follow=r
      else if(responded)follow=null
      if(String(r.message_id)===String(reply)||!r.raw_text||(!fresh&&r.seen))continue
      if(group && !r.sent && (!accepted.has(r.seq)||(r.is_admin!==0 && !(r.is_admin===1 && String(r.user_id)===pilotOwner(chat)))||(!responded&&!r.direct)))continue
      if(cross && r.chat_type==='group' && !r.sent && !r.direct)continue
      if(cross && r.chat_type==='group' && !r.sent && r.is_admin!==0 && !ownerSet.has(String(r.user_id)) && String(r.user_id)!==pilotOwner(r.chat_id))continue
      const overlap=[...terms(r.raw_text)].some(t=>query.has(t))
      const crossPriv=cross && (r.chat_id==='bili:owner'||r.chat_id.startsWith('private:'))
      const recent=crossPriv ? current.ts-r.ts<=7200 : ((delta.length?r.seq>=latest:true) && current.ts-r.ts<=300)
      if(!fresh&&!recent&&!overlap)continue
      const hhmm=new Date((r.ts+28800)*1000).toISOString().slice(11,16)
      const baseSpeaker=formatSpeaker({title:r.title,nick:r.nick,qq:r.chat_type==='bili'?'':r.user_id,isBot:Boolean(r.sent)})
      const chTag=cross ? (r.chat_id==='bili:owner'?'[B站私信] ':r.chat_id.startsWith('private:')?'[QQ私聊] ':r.chat_id.startsWith('group:')?'[群] ':'') : ''
      const speaker=chTag+baseSpeaker
      const fields=[hhmm,speaker,r.raw_text]
      candidates.push({seq:r.seq,fields,rank:4*Number(overlap)+2*Number(recent)+Number(r.sent===1)+Number(crossPriv)})
    }
    let left=Math.max(0,Math.min(1600,Number(maxBytes)||0))
    const cap=left
    const today=[]
    const selected=new Set()
    for(const r of candidates.sort((a,b)=>b.rank-a.rank||b.seq-a.seq)){
      if(selected.has(r.seq)||r.refs?.some(n=>selected.has(n)))continue
      // Reserve room for a second candidate when one long row would take it all.
      const allowance=today.length===0 && candidates.length>1 && cap>=384 && r.fields &&
        bytes(String(r.fields[2]??''))+64>left ? Math.floor(cap*0.65) : left
      const text=r.fields ? fitDayRow(r.fields,allowance-1) : r.text
      if(!text)continue
      const n=bytes(text)+1
      if(n>left)continue
      today.push({seq:r.seq,text,refs:r.refs,excerpt:!!r.fields && text!==`[${r.fields[0]} ${r.fields[1]}] ${String(r.fields[2]??'').replace(/\s+/g,' ').trim()}`})
      selected.add(r.seq)
      for(const n of r.refs??[])selected.add(n)
      left-=n
    }
    // Keep recent non-today group messages as live [群聊背景]; private chats still suppress normal delta.
    const todaySeqs=new Set(today.map(t=>t.seq))
    const keptDelta=group ? delta.filter(r=>!todaySeqs.has(r.seq) && (!r.ts || current.ts-r.ts<=600)).slice(-15) : []
    const keptSeqs=new Set(keptDelta.map(r=>r.seq))
    return {today:today.sort((a,b)=>a.seq-b.seq),delta:keptDelta,skipped:delta.filter(r=>!todaySeqs.has(r.seq) && !keptSeqs.has(r.seq)).length,
      stats:{cap,used:cap-left,candidates:candidates.length,selected:today.length,
        excerpts:today.filter(r=>r.excerpt).length}}
  }
  stage(trace,bot,current,sid,seqs,today=[]){
    if(!trace||!sid||!number(bot))return
    const seen=new Set([...seqs,current.seq])
    for(const item of today)if(seen.has(item.seq))for(const ref of item.refs??[])seen.add(ref)
    this.pending.set(trace,{bot:String(bot),chat:current.chat_id,sid,seqs:[...seen],stamp:current.ts})
    if(this.pending.size>128)this.pending.delete(this.pending.keys().next().value)
  }
  ack(trace){
    const p=this.pending.get(trace)
    if(!p)return
    for(const seq of p.seqs)this.db.prepare('INSERT OR IGNORE INTO whale_seen VALUES(?,?,?,?,?)')
      .run(p.bot,p.chat,p.sid,seq,p.stamp)
    this.pending.delete(trace)
  }
}
