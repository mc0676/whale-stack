import { pilotOwner, trustedQQs } from './day-memory.mjs'
import { formatSpeaker } from './turn-context.mjs'
import { logicalDayKey as day, logicalDayStart, isCommandText } from './shared-utils.mjs'
import { WindowSync, SYNC_HEADER, DEFAULT_WINDOW_SYNC_MAX_BYTES, primaryOwnerQQ } from './window-sync.mjs'
export { isCommandText, SYNC_HEADER }
// The gateway keeps references only. Never copy a transcript into a second prompt store.
const number=x=>/^[1-9]\d*$/.test(String(x))
const bytes=s=>Buffer.byteLength(s,'utf8')

// Only native segment targets qualify. Names and literal @ strings are untrusted.
export function groupDayLine(row,bot,owners){
  const targets=JSON.parse(row.targets||'[]').map(String).filter(id=>number(id)||id==='all')
  const author=number(row.author)?String(row.author):''
  const important=id=>id===String(bot)||owners.has(id)
  const detail=!!row.direct||owners.has(String(row.user_id))||targets.some(important)||!!(author&&important(author))
  const context=[...targets.map(id=>'@'+id),...(row.reply?['引用'+(author||'作者未知')]:[])].join(' ')
  return {detail,context}
}

export function briefDayText(text){
  const raw=String(text||'').replace(/\s+/g,' ').trim()
  const chars=Array.from(raw)
  return chars.length<=18?raw:chars.slice(0,18).join('')+'…[略]'
}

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

export function extractTerms(s) {
  const str = String(s || '').toLowerCase()
  const out = new Set(str.match(/[a-z0-9]{2,}/g) ?? [])
  for (const run of str.match(/[\u4e00-\u9fff]+/gu) ?? []) {
    if (run.length <= 4 && run.length >= 2) out.add(run)
    for (let i = 0; i <= run.length - 2; i++) out.add(run.slice(i, i + 2))
  }
  return out
}
const terms = extractTerms

export class ConversationDay {
  constructor(store,{memory,grants=[],windowSync={}}={}){
    this.db=store.db
    this.memory=memory
    this.grants=Array.isArray(grants)?grants.slice(0,32):[]
    this.pending=new Map()
    this.db.exec(`CREATE TABLE IF NOT EXISTS whale_participation(
      bot TEXT,chat TEXT,seq INTEGER,stamp INTEGER,reply TEXT,direct INTEGER,sent INTEGER,
      PRIMARY KEY(bot,chat,seq));
      CREATE TABLE IF NOT EXISTS whale_day_targets(
      bot TEXT,chat TEXT,seq INTEGER,stamp INTEGER,targets TEXT NOT NULL,
      PRIMARY KEY(bot,chat,seq));
      CREATE TABLE IF NOT EXISTS whale_seen(
      bot TEXT,chat TEXT,session TEXT,seq INTEGER,stamp INTEGER,
      PRIMARY KEY(bot,chat,session,seq));
      CREATE TABLE IF NOT EXISTS whale_revoked(
      scope TEXT NOT NULL,mid TEXT NOT NULL,PRIMARY KEY(scope,mid));`)
    this.windowSync=new WindowSync(this.db,{
      ...windowSync,
      maxBytes:windowSync.maxBytes??windowSync.maxBudgetBytes??DEFAULT_WINDOW_SYNC_MAX_BYTES,
    })
  }
  classifyWindow(args){return this.windowSync.classifyWindow(args)}
  markCompacted(args){return this.windowSync.markCompacted(args)}
  revokeMessage(scope,mid){return this.windowSync.revokeMessage(scope,mid)}
  note(bot,row,relation={},sent=false,meta={}){
    if(!row || !number(bot) || !row.message_id || !row.seq)return
    const direct=row.chat_type==='private'||row.chat_type==='bili'||relation.targets?.includes(String(bot))
    const parent=relation.reply?this.db.prepare('SELECT sent FROM whale_participation p JOIN messages m ON p.seq=m.seq WHERE p.bot=? AND p.chat=? AND m.message_id=?').get(String(bot),row.chat_id,String(relation.reply)):null
    this.db.prepare('INSERT OR IGNORE INTO whale_participation VALUES(?,?,?,?,?,?,?)')
      .run(String(bot),row.chat_id,row.seq,row.ts,String(relation.reply||''),Number(!!(direct||parent?.sent)),Number(sent))
    if(row.chat_type==='group' && relation.targets?.length){
      const ids=[...new Set(relation.targets.map(String).filter(id=>number(id)||id==='all'))]
      if(ids.length)this.db.prepare('INSERT OR IGNORE INTO whale_day_targets VALUES(?,?,?,?,?)')
        .run(String(bot),row.chat_id,row.seq,row.ts,JSON.stringify(ids))
    }
    this.windowSync.noteMessage({
      bot,
      row,
      ownerQQs:meta.ownerQQs??trustedQQs(),
      confirmed:Boolean(sent||!row.is_bot),
      sourceSid:meta.sid||'',
      turnId:meta.traceId||'',
    })
    if(this.lastDay!==day(row.ts)){
      const start=logicalDayStart(day(row.ts))
      this.db.prepare('DELETE FROM whale_seen WHERE stamp<?').run(start)
      this.db.prepare('DELETE FROM whale_day_targets WHERE stamp<?').run(start)
      this.db.prepare('DELETE FROM whale_participation WHERE stamp<?').run(start)
      this.lastDay=day(row.ts)
    }
  }
  markSeen(bot,chat,sid,seq,stamp,meta={}){
    const n=Number(seq)
    if(!number(bot)||!chat||!sid||!Number.isSafeInteger(n))return
    this.db.prepare('INSERT OR IGNORE INTO whale_seen VALUES(?,?,?,?,?)')
      .run(String(bot),String(chat),String(sid),n,Number(stamp)||Math.floor(Date.now()/1000))
    this.windowSync.markSeen({bot,chatId:chat,sid,seq:n,stamp,ownerQQs:meta.ownerQQs??trustedQQs()})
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
  prepare({current,bot,sid,fresh,reply,approved=[],now,maxBytes=1000,delta=[],ownerQQs=trustedQQs(),
    windowGen=null,compacted=false,mergedSeqs=[],digestAvailable=false,syntheticAnchor=false}){
    const chat=current.chat_id
    const empty={today:[],delta:[],skipped:delta.length}
    const nowSec=Math.floor(now/1000)
    if(!sid||!number(bot))return empty
    const group=current.chat_type==='group'
    const isBili=chat.startsWith('bili:')
    if(!group && !isBili && chat!=='private:'+current.user_id)return empty
    const ownerSet=new Set((ownerQQs||[]).map(String).filter(Boolean))
    const isOwnerPriv=(current.chat_type==='private'&&ownerSet.has(String(current.user_id)))||chat==='bili:owner'
    if(isOwnerPriv ? Math.abs(nowSec-Number(current.ts))>86400 : day(current.ts)!==day(nowSec))return empty
    const cap=Math.max(0,Math.min(16384,Number(maxBytes)||0))
    const query=terms(current.raw_text)
    const mentionsGroup=/群里|群聊|刚才群|那边群|群友|刚刚在群/.test(String(current.raw_text||''))
    const start=logicalDayStart(day(current.ts))

    if(isOwnerPriv){
      const ws=this.windowSync.prepare({
        current,bot,sid,ownerQQs,reply,now,
        maxBytes:Math.min(this.windowSync.maxBytes||DEFAULT_WINDOW_SYNC_MAX_BYTES,cap),
        windowGen,compacted,mergedSeqs,digestAvailable,
        callerFresh:typeof fresh==='boolean'?fresh:null,
        syntheticAnchor,
      })
      if(ws){
        const today=[...ws.items]
        let left=Math.max(0,cap-ws.stats.usedBytes)
        const groupRows=this.db.prepare(`SELECT m.seq,m.chat_id,m.chat_type,m.user_id,m.nick,m.title,m.message_id,m.ts,m.raw_text,
          m.is_admin,m.is_bot,p.sent,p.direct,p.reply,v.seq AS seen
          FROM whale_participation p JOIN messages m ON p.seq=m.seq AND p.chat=m.chat_id
          LEFT JOIN whale_seen v ON v.bot=p.bot AND v.chat=? AND v.session=? AND v.seq=p.seq
          WHERE p.bot=? AND m.chat_type='group' AND (p.sent=1 OR p.direct=1) AND m.seq<? AND m.ts BETWEEN ? AND ?
            AND NOT EXISTS(SELECT 1 FROM whale_revoked rv WHERE rv.scope=m.chat_id AND rv.mid=m.message_id)
          ORDER BY m.seq DESC`).all(chat,sid,String(bot),current.seq,start,current.ts)
        const groupCandidates=[]
        for(const r of groupRows){
          if(r.is_bot && !r.sent)continue
          if(String(r.message_id)===String(reply)||!r.raw_text||isCommandText(r.raw_text)||(!fresh&&r.seen))continue
          if(!r.sent && !r.direct)continue
          if(!r.sent && r.is_admin!==0 && !ownerSet.has(String(r.user_id)) && String(r.user_id)!==pilotOwner(r.chat_id))continue
          const rNick=String(r.nick||'').trim()
          const nickHit=Boolean(rNick && rNick.length<=4 && !/^\d+$/.test(rNick) && String(current.raw_text||'').includes(rNick))
          const overlapCount=[...terms(r.raw_text)].filter(t=>query.has(t)).length+(nickHit?1:0)
          const overlap=overlapCount>0
          if(!fresh && !(overlapCount>=2||(overlapCount>=1&&(mentionsGroup||nickHit))))continue
          const recent=current.ts-r.ts<=300
          if(!fresh&&!recent&&!overlap)continue
          const hhmm=new Date((r.ts+28800)*1000).toISOString().slice(11,16)
          const baseSpeaker=formatSpeaker({title:r.title,nick:r.nick,qq:r.user_id,isBot:Boolean(r.sent)})
          const fields=[hhmm,'[群] '+baseSpeaker,r.raw_text]
          const rank=4*Number(overlap)+2*Number(recent)+Number(r.sent===1)
          groupCandidates.push({seq:r.seq,fields,rank})
        }
        const selected=new Set(today.filter(t=>t.seq!==null).map(t=>t.seq))
        const crossGroupMax=fresh?3:2
        let crossGroupCount=0
        for(const r of groupCandidates.sort((a,b)=>b.rank-a.rank||b.seq-a.seq)){
          if(selected.has(r.seq)||crossGroupCount>=crossGroupMax)continue
          const full=`[${r.fields[0]} ${r.fields[1]}] ${r.fields[2]}`
          const allowance=Math.min(left,260)
          const text=bytes(full)+1>allowance?fitDayRow(r.fields,allowance-1):full
          if(!text)continue
          const n=bytes(text)+1
          if(n>left)continue
          today.push({seq:r.seq,text,refs:undefined,detail:false,brief:false,excerpt:text!==full,sync:false,ackable:true})
          selected.add(r.seq)
          crossGroupCount++
          left-=n
        }
        return {
          today,
          delta:[],
          skipped:delta.length,
          stats:{
            cap,
            used:cap-left,
            candidates:ws.stats.candidateExchanges+groupCandidates.length,
            selected:today.length,
            detailCandidates:ws.items.filter(r=>r.detail).length,
            excerpts:today.filter(r=>r.excerpt).length,
          },
          windowSync:ws.stats,
          windowInfo:ws.windowInfo,
          syncHeader:ws.header,
        }
      }
    }

    let data
    if(isOwnerPriv){
      const primary=primaryOwnerQQ(ownerQQs)
      const isPrimaryDomain=chat==='bili:owner'||(Boolean(primary)&&chat===`private:${primary}`)
      const privChats=isPrimaryDomain?['bili:owner',...(primary?[`private:${primary}`]:[])]:[chat]
      const ph=privChats.map(()=>'?').join(',')
      data=this.db.prepare(`SELECT m.seq,m.chat_id,m.chat_type,m.user_id,m.nick,m.title,m.message_id,m.ts,m.raw_text,m.text_summary,
        m.is_admin,m.is_bot,p.sent,p.direct,p.reply,v.seq AS seen
        FROM whale_participation p JOIN messages m ON p.seq=m.seq AND p.chat=m.chat_id
        LEFT JOIN whale_seen v ON v.bot=p.bot AND v.chat=? AND v.session=? AND v.seq=p.seq
        WHERE p.bot=? AND (p.chat IN (${ph}) OR (m.chat_type='group' AND (p.sent=1 OR p.direct=1))) AND m.seq<? AND m.ts BETWEEN ? AND ?
          AND NOT EXISTS(SELECT 1 FROM whale_revoked rv WHERE rv.scope=m.chat_id AND rv.mid=m.message_id)
        ORDER BY m.seq DESC`).all(chat,sid,String(bot),...privChats,current.seq,start,current.ts)
    }else{
      data=this.db.prepare(`SELECT m.seq,m.chat_id,m.chat_type,m.user_id,m.nick,m.title,m.message_id,m.ts,m.raw_text,m.text_summary,
        m.is_admin,m.is_bot,p.sent,p.direct,p.reply,v.seq AS seen,t.targets,
        (SELECT a.user_id FROM messages a WHERE p.reply<>'' AND a.chat_id=p.chat AND a.message_id=p.reply AND a.seq<p.seq ORDER BY a.seq DESC LIMIT 1) AS author
        FROM whale_participation p JOIN messages m ON p.seq=m.seq AND p.chat=m.chat_id
        LEFT JOIN whale_day_targets t ON t.bot=p.bot AND t.chat=p.chat AND t.seq=p.seq
        LEFT JOIN whale_seen v ON v.bot=p.bot AND v.chat=p.chat AND v.session=? AND v.seq=p.seq
        WHERE p.bot=? AND p.chat=? AND m.seq<? AND m.ts BETWEEN ? AND ?
          AND NOT EXISTS(SELECT 1 FROM whale_revoked rv WHERE rv.scope=m.chat_id AND rv.mid=m.message_id)
        ORDER BY m.seq DESC`).all(sid,String(bot),chat,current.seq,start,current.ts)
    }
    const accepted=new Set(approved.map(x=>x.seq))
    const latest=delta.length?delta[0].seq:current.seq
    const candidates=this.summaries(current,bot,sid,fresh)
    const groupMeta=new Map()
    for(const r of data){
      const cross=r.chat_id!==chat
      if(r.is_bot && (!r.sent||(String(r.user_id)!==String(bot)&&r.chat_type!=='bili')))continue
      if(!r.is_bot && !group && !cross && !isBili && String(r.user_id)!==String(current.user_id))continue
      const meta=group?groupDayLine(r,bot,ownerSet):null
      if(group)groupMeta.set(r.seq,meta)
      if(!fresh && !group && !cross && (r.sent||r.is_bot))continue
      if(String(r.message_id)===String(reply)||!r.raw_text||isCommandText(r.raw_text)||(!fresh&&r.seen))continue
      if(group && !r.sent && (!accepted.has(r.seq)||(r.is_admin!==0 && !(r.is_admin===1 && String(r.user_id)===pilotOwner(chat)))))continue
      if(cross && r.chat_type==='group' && !r.sent && !r.direct)continue
      if(cross && r.chat_type==='group' && !r.sent && r.is_admin!==0 && !ownerSet.has(String(r.user_id)) && String(r.user_id)!==pilotOwner(r.chat_id))continue
      const rNick=String(r.nick||'').trim()
      const nickHit=Boolean(rNick && rNick.length<=4 && !/^\d+$/.test(rNick) && String(current.raw_text||'').includes(rNick))
      const overlapCount=[...terms(r.raw_text)].filter(t=>query.has(t)).length+(nickHit?1:0)
      const overlap=overlapCount>0
      if(cross && r.chat_type==='group' && !fresh && !(overlapCount>=2||(overlapCount>=1&&(mentionsGroup||nickHit))))continue
      const crossPriv=cross && (r.chat_id==='bili:owner'||r.chat_id.startsWith('private:'))
      const recent=crossPriv ? current.ts-r.ts<=7200 : ((delta.length?r.seq>=latest:true) && current.ts-r.ts<=300)
      const ownerDialog=isOwnerPriv && r.chat_type!=='group'
      if(!fresh&&!recent&&!overlap&&!ownerDialog&&!group)continue
      const hhmm=new Date((r.ts+28800)*1000).toISOString().slice(11,16)
      const baseSpeaker=formatSpeaker({title:r.title,nick:r.nick,qq:r.chat_type==='bili'?'':r.user_id,isBot:Boolean(r.sent)})
      const chTag=cross ? (r.chat_id==='bili:owner'?'[B站私信] ':r.chat_id.startsWith('private:')?'[QQ私聊] ':r.chat_id.startsWith('group:')?'[群] ':'') : ''
      const speaker=chTag+baseSpeaker+(meta?.context?' '+meta.context:'')
      const detail=ownerDialog||!!meta?.detail
      const brief=group&&!detail
      const fields=[hhmm,speaker,brief?briefDayText(r.raw_text):r.raw_text]
      // A long reply must not evict the owner's words. Restore chronological order after fitting.
      const rank=detail?(r.sent?19:20):brief?Number(overlap)+Number(recent):4*Number(overlap)+2*Number(recent)+Number(r.sent===1)+Number(crossPriv)
      candidates.push({seq:r.seq,fields,detail,brief,crossGroup:cross&&r.chat_type==='group',rank})
    }
    let left=cap
    const today=[]
    const selected=new Set()
    const crossGroupMax=fresh?3:2
    let crossGroupCount=0
    for(const r of candidates.sort((a,b)=>b.rank-a.rank||b.seq-a.seq)){
      if(selected.has(r.seq)||r.refs?.some(n=>selected.has(n)))continue
      if(r.crossGroup && crossGroupCount>=crossGroupMax)continue
      const full=r.fields?`[${r.fields[0]} ${r.fields[1]}] ${r.fields[2]}`:r.text
      const allowance=r.detail?left:Math.min(left,260)
      const text=r.fields && bytes(full)+1>allowance
        ? (r.brief?null:fitDayRow(r.fields,allowance-1)) : full
      if(!text)continue
      const n=bytes(text)+1
      if(n>left)continue
      today.push({seq:r.seq,text,refs:r.refs,detail:r.detail,brief:r.brief,excerpt:text!==full})
      selected.add(r.seq)
      if(r.crossGroup)crossGroupCount++
      for(const n of r.refs??[])selected.add(n)
      left-=n
    }
    // Keep recent non-today group messages as live [群聊背景]; private chats still suppress normal delta.
    const todaySeqs=new Set(today.map(t=>t.seq))
    const keptDelta=group ? delta.filter(r=>!selected.has(r.seq) && (!r.ts || current.ts-r.ts<=600)).slice(-15).map(r=>{
      const meta=groupMeta.get(r.seq)
      if(!meta)return r
      return {...r,text:(meta.context?meta.context+' ':'')+(meta.detail?r.text:briefDayText(r.text))}
    }) : []
    const keptSeqs=new Set(keptDelta.map(r=>r.seq))
    return {today:today.sort((a,b)=>a.seq-b.seq),delta:keptDelta,skipped:delta.filter(r=>!todaySeqs.has(r.seq) && !keptSeqs.has(r.seq)).length,
      stats:{cap,used:cap-left,candidates:candidates.length,selected:today.length,
        detailCandidates:candidates.filter(r=>r.detail).length,excerpts:today.filter(r=>r.excerpt).length}}
  }
  stage(trace,bot,current,sid,seqs,today=[],meta={}){
    if(!trace||!sid||!number(bot))return
    const seqSet=new Set((seqs||[]).filter(s=>s!==null&&s!==undefined).map(Number))
    const nonAckable=new Set(today.filter(t=>t.ackable===false||(t.sync&&t.excerpt===true)||t.seq===null||t.seq===undefined).map(t=>t.seq))
    // Enforce atomic exchange delivery: if any ackable seq in an exchangeId was omitted/truncated, do not mark the rest seen.
    const exchangeGroups=new Map()
    for(const t of today){
      if(!t.sync||!t.exchangeId||t.ackable===false||t.excerpt===true||t.seq===null||t.seq===undefined)continue
      let arr=exchangeGroups.get(t.exchangeId)
      if(!arr){arr=[];exchangeGroups.set(t.exchangeId,arr)}
      arr.push(Number(t.seq))
    }
    for(const groupSeqs of exchangeGroups.values()){
      if(groupSeqs.some(s=>!seqSet.has(s))){
        for(const s of groupSeqs)nonAckable.add(s)
      }
    }
    const ackableSeqs=(seqs||[]).filter(s=>s!==null&&s!==undefined&&!nonAckable.has(s))
    let q=Number(meta.windowInfo?.directQuoteSeq)
    if((!Number.isSafeInteger(q)||q<=0)&&meta.windowInfo){
      q=this.windowSync.peekPreparedQuoteSeq({bot,windowInfo:meta.windowInfo,sid,currentSeq:current?.seq})
    }
    const ackDirectQuote=Number.isSafeInteger(q)&&q>0&&meta.quoteClipped!==true&&meta.quoteMissing!==true
    const seen=new Set(meta.syntheticAnchor?ackableSeqs:[...ackableSeqs,current.seq])
    if(ackDirectQuote)seen.add(q)
    for(const item of today)if(seen.has(item.seq))for(const ref of item.refs??[])seen.add(ref)
    this.pending.set(trace,{bot:String(bot),chat:current.chat_id,sid,seqs:[...seen],stamp:current.ts})
    if(this.pending.size>128)this.pending.delete(this.pending.keys().next().value)
    if(meta.windowInfo){
      const ackSet=new Set(ackableSeqs)
      const ackableSyncSeqs=today.filter(t=>t.sync&&t.ackable!==false&&t.excerpt!==true&&t.seq!==null&&ackSet.has(t.seq)).map(t=>t.seq)
      const earliestSelectedSeq=ackableSyncSeqs.length?Math.min(...ackableSyncSeqs):0
      this.windowSync.stage({
        traceId:trace,
        bot,
        current,
        sid,
        windowInfo:meta.windowInfo,
        ackSeqs:ackDirectQuote?[...ackableSyncSeqs,q]:ackableSyncSeqs,
        mergedSeqs:meta.mergedSeqs||[],
        stamp:current.ts,
        omittedExchanges:meta.windowSync?.omittedExchanges||0,
        earliestSelectedSeq,
        syntheticAnchor:Boolean(meta.syntheticAnchor),
      })
    }
  }
  ack(trace,verify={}){
    let wsRes=null
    if(this.windowSync.hasPending(trace)||this.windowSync.isAcked(trace)){
      wsRes=this.windowSync.ack(trace,verify)
      if(wsRes.mismatch||wsRes.staleGeneration)return wsRes
    }
    const p=this.pending.get(trace)
    if(p){
      for(const seq of p.seqs)this.db.prepare('INSERT OR IGNORE INTO whale_seen VALUES(?,?,?,?,?)')
        .run(p.bot,p.chat,p.sid,seq,p.stamp)
      this.pending.delete(trace)
    }
    return {ok:true,idempotent:Boolean(wsRes?.idempotent),staleGeneration:Boolean(wsRes?.staleGeneration)}
  }
}
