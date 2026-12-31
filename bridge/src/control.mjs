import fs from 'node:fs'
import path from 'node:path'
import {DEFAULT_VERBS} from './filters.mjs'
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto'
import {EMOTIONS,DRIVES,BONDS,RESIDUALS,DIM_CN,BASELINES,AFTERMATH,circadianFatigueBaseline,fatigueTickNext} from './mood.mjs'

const groups={A:EMOTIONS,B:DRIVES,C:BONDS,D:RESIDUALS}
const templates={A1:'即时 · 随回合回落',A2:'即时 · 阈值放大',B1:'驱力 · 随时间积累',B2:'驱力 · 活动与恢复',C1:'关系 · 按人维持',C2:'关系 · 缓慢回落',D1:'残余 · 长效衰减',D2:'残余 · 保持至解除'}
const desc={desire:'亲近的欲望',fatigue:'疲劳程度',guard:'戒备程度',curiosity:'对新信息的兴趣',intimacy:'关系亲密程度',attachment:'对特定对象的依恋',companionship:'陪伴的满足程度',knot:'未解的负面经历',burnout:'持续耗竭',afterglow:'愉快经历的余韵'}
const defaults=Object.entries(groups).flatMap(([g,list])=>list.map((id,i)=>({id,name:DIM_CN[id],description:AFTERMATH[id]||desc[id]||DIM_CN[id],template:g+(g==='B'?'2':'1'),baseline:BASELINES[id]??0,threshold:90,speed:1,show:g==='A'&&i<5,enabled:true})))
const string=(v,n)=>typeof v==='string'&&v.length<=n
const check=ok=>{if(!ok) throw Error('invalid')}
const validGroup=s=>/^group:[1-9]\d{0,19}$/.test(s)
const sha=s=>createHash('sha256').update(s).digest('hex')
const day=86400000
const unique=(a,k)=>new Set(a.map(x=>x[k])).size===a.length
function validate(c,prior){
  check(c && string(c.persona,8000) && c.persona.trim() && Array.isArray(c.dims)&&c.dims.length<=64)
  check(c.scenes&&c.rules&&c.aliases&&!Array.isArray(c.scenes)&&!Array.isArray(c.rules)&&!Array.isArray(c.aliases))
  const dims=c.dims
  check(unique(dims,'id')&&unique(dims.filter(x=>x.enabled),'name'))
  for(const d of dims){
    check(/^[a-z][a-z0-9_]{0,29}$/.test(d.id)&&!(d.id in Object.prototype)&&Object.hasOwn(templates,d.template))
    check(string(d.name,16)&&d.name.trim()&&string(d.description,100)&&typeof d.show==='boolean'&&typeof d.enabled==='boolean')
    check([d.baseline,d.threshold].every(n=>Number.isInteger(n)&&n>=0&&n<=100)&&Number.isFinite(d.speed)&&d.speed>=0&&d.speed<=5)
  }
  for(const d of prior.dims)check(dims.some(x=>x.id===d.id&&x.template[0]===d.template[0]))
  check(dims.some(d=>d.enabled&&d.template[0]==='A')&&dims.filter(d=>d.enabled).length<=32)
  for(const [id,p] of Object.entries(c.scenes)){
    check(validGroup(id)&&string(p.name??'',64)&&string(p.note??'',360)&&/^(?:[1-9]\d{0,19})?$/.test(p.ownerQQ??''))
  }
  check(c.rules.global)
  for(const [id,r] of Object.entries(c.rules)){
    check(id==='global'||validGroup(id))
    for(const k of ['enabled','at','reply','keyword'])check(typeof r[k]==='boolean')
    for(const [k,max] of Object.entries({rate:1,cooldownMs:86400000,hourly:500,consecutive:30,pauseMs:86400000})){
      check(Number.isFinite(r[k])&&r[k]>=0&&r[k]<=max&&(k==='rate'||Number.isInteger(r[k])))
    }
  }
  check(string(c.prefix,8)&&c.prefix.trim()&&Object.keys(c.aliases).length<=64)
  for(const [k,v] of Object.entries(c.aliases))check(/^[\p{L}\d_-]{1,24}$/u.test(k)&&!(k in Object.prototype)&&DEFAULT_VERBS.includes(v))
  check(Buffer.byteLength(JSON.stringify(c))<96000)
}
export class Control {
  constructor(bridge){
    this.b=bridge
    this.db=bridge.storage.db
    this.recent=new Map()
    this.recalls=new Map()
    this.running=new Map()
    this.decisions=new Map()
    this.names=new Map()
    this.limits=new Map()
    this.file=bridge.runtimePaths.personaPath
    this.keyFile=bridge.cfg.storage.dbPath+'.operator.sha256'
    if(!this.db?.exec){this.version=0;this.config={dims:defaults,rules:{global:{}}};this.dims=defaults;return}
    this.db.exec('CREATE TABLE IF NOT EXISTS console_versions(id INTEGER PRIMARY KEY,at INTEGER,body TEXT);CREATE TABLE IF NOT EXISTS console_drafts(id TEXT PRIMARY KEY,base INTEGER,at INTEGER,body TEXT);CREATE TABLE IF NOT EXISTS console_balance(id INTEGER PRIMARY KEY,provider TEXT,currency TEXT,amount REAL,at INTEGER,source TEXT);CREATE TABLE IF NOT EXISTS console_turns(trace TEXT PRIMARY KEY,chat TEXT,at INTEGER,body TEXT);CREATE TABLE IF NOT EXISTS whale_active_turns(chat_id TEXT PRIMARY KEY,sid TEXT NOT NULL DEFAULT \'\',trace_id TEXT NOT NULL DEFAULT \'\',mid TEXT NOT NULL DEFAULT \'\',started_at INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL DEFAULT 0,ended_at INTEGER NOT NULL DEFAULT 0)')
    this.loadTurns()
    const current=this.db.prepare('SELECT * FROM console_versions ORDER BY id DESC LIMIT 1').get()
    const {behavior:b}=bridge.cfg,t=b.trigger??{},p=t.randomPoke??{},cmd=b.commands??{}
    this.version=current?.id||0
    this.config=current?JSON.parse(current.body):{dims:structuredClone(defaults),scenes:b.scenes??{},prefix:cmd.prefix||'!',aliases:cmd.aliases||{},
      rules:{global:{enabled:p.enabled!==false,at:t.at!==false,reply:t.reply!==false,keyword:true,rate:p.rate??0.03,cooldownMs:p.cooldownMs??300000,hourly:0,consecutive:0,pauseMs:0}}}
    this.sync()
  }
  now(){return typeof this.b?.now==='function'?this.b.now():Date.now()}
  sync(){
    const c=this.config
    this.dims=c.dims.filter(d=>d.enabled)
    this.b.mood.defs=Object.fromEntries(this.dims.map(d=>[d.id,d]))
    if(this.version){
      this.b.cfg.behavior.scenes=c.scenes
      Object.assign(this.b.cfg.behavior.commands,{prefix:c.prefix,aliases:c.aliases})
    }
  }
  ids(g){return this.dims.filter(d=>d.template[0]===g).map(d=>d.id)}
  readCard(){try{return fs.readFileSync(this.file,'utf8')}catch{return ''}}
  authorize(){
    return true
  }
  current(){return {...this.config,persona:this.readCard()}}
  edit(action,data){
    if(action==='config'){
      const row=data.id?this.db.prepare('SELECT body FROM console_versions WHERE id=?').get(data.id):null
      return {version:this.version,original:sha(JSON.stringify(this.current())),templates,config:row?JSON.parse(row.body):this.current(),
        versions:this.db.prepare('SELECT id,at FROM console_versions ORDER BY id DESC LIMIT 40').all(),
        drafts:this.db.prepare('SELECT id,at,base FROM console_drafts ORDER BY at DESC LIMIT 8').all()}
    }
    const live=this.current()
    if(action==='draft'){
      check(data.base===this.version && data.original===sha(JSON.stringify(live)))
      validate(data.config,this.config)
      const id=randomUUID()
      this.db.prepare('DELETE FROM console_drafts WHERE at<?').run(this.now()-day*7)
      this.db.prepare('INSERT INTO console_drafts VALUES(?,?,?,?)').run(id,this.version,this.now(),JSON.stringify({config:data.config,original:data.original}))
      return {id}
    }
    const row=this.db.prepare('SELECT * FROM console_drafts WHERE id=?').get(data.id)
    check(row&&row.base===this.version)
    const {config,original}=JSON.parse(row.body)
    check(original===sha(JSON.stringify(live)))
    if(action==='preview')return {config,live}
    check(action==='publish'&&data.confirm===true)
    validate(config,this.config)
    const changed=live.persona!==config.persona
    const saveCard=value=>{
      const target=fs.realpathSync(this.file)
      const tmp=target+'.'+randomUUID()
      const stat=fs.statSync(target)
      try{
        fs.writeFileSync(tmp,value,{flag:'wx',mode:0o600})
        if(process.getuid?.()===0)fs.chownSync(tmp,stat.uid,stat.gid)
        fs.chmodSync(tmp,stat.mode&0o777)
        fs.renameSync(tmp,target)
      }finally{fs.rmSync(tmp,{force:true})}
    }
    this.db.exec('BEGIN IMMEDIATE')
    let saved=false
    try{
      const add=this.db.prepare('INSERT INTO console_versions(at,body) VALUES(?,?)')
      if(!this.version)add.run(this.now(),JSON.stringify(live))
      const result=add.run(this.now(),JSON.stringify(config))
      if(changed){saveCard(config.persona);saved=true}
      this.db.prepare('DELETE FROM console_drafts WHERE id=?').run(row.id)
      this.db.exec('COMMIT')
      this.config=config;this.version=Number(result.lastInsertRowid)
    }catch(e){
      this.db.exec('ROLLBACK')
      if(saved)saveCard(live.persona)
      throw e
    }
    this.sync()
    return {version:this.version}
  }

  rules(chat){return this.config.rules[chat]??this.config.rules.global}
  eligible(chat,now){
    const r=this.rules(chat)
    const history=(this.limits.get(chat)??[]).filter(t=>now-t<3600000)
    if(r.hourly&&history.length>=r.hourly)return false
    if(r.consecutive&&r.pauseMs&&history.length>=r.consecutive&&now-history.at(-1)<r.pauseMs){
      const tail=history.slice(-r.consecutive)
      if(tail.every((v,i)=>!i||v-tail[i-1]<r.pauseMs))return false
    }
    return true
  }
  decide(chat,mid,trig){
    if(!mid)return
    this.decisions.set(chat+'/'+mid,{reason:trig.reason||'未唤醒',triggered:!!trig.triggered,auto:!!trig.randomPoke||trig.reason==='attention'||trig.reason==='wake_gate'})
    if(this.decisions.size>1500)this.decisions.delete(this.decisions.keys().next().value)
  }
  values(actor){
    return Object.fromEntries(this.dims.map(d=>[d.id,d.template[0]==='C'?
      (actor?this.b.mood.getScope('bond:'+actor)[d.id]?.value??d.baseline:null):
      this.b.mood.get('global',d.id).value]))
  }
  peerValues(actor){
    if(!actor)return null
    return Object.fromEntries(this.ids('A').map(id=>[id,Number(this.b.mood.get('peer:'+actor,id).value)]))
  }
  recall(chat,sid,mid,text){
    if(!mid||!sid||!chat||!text)return
    const key=JSON.stringify([chat,sid,String(mid)])
    const t=[...this.recent.values()].reverse().find(r=>r.chat===chat&&r.sid===sid&&r.mid===String(mid))
    if(t){t.sections.recall=text.slice(0,6000);t.recallSkip='';this.saveTurn(t)}
    else this.recalls.set(key,{text:text.slice(0,6000),at:this.now()})
    if(this.recalls.size>64)this.recalls.delete(this.recalls.keys().next().value)
  }
  recallSkip(chat,sid,mid,reason){
    if(!chat||!reason)return
    const skip=String(reason).slice(0,120)
    const t=[...this.recent.values()].reverse().find(r=>r.chat===chat&&(!sid||r.sid===sid)&&(!mid||r.mid===String(mid)))
    if(t){t.recallSkip=skip;this.saveTurn(t)}
    else if(sid&&mid){
      const key=JSON.stringify([chat,sid,String(mid)])
      this.recalls.set(key,{skip,at:this.now()})
      if(this.recalls.size>64)this.recalls.delete(this.recalls.keys().next().value)
    }
  }
  recordRequest(traceId,raw){
    const t=this.recent.get(traceId)
    if(!t||!raw)return
    if(Array.isArray(raw.requests))t.requests=raw.requests
    if(raw.diagnostics)t.diagnostics=raw.diagnostics
    if(raw.layers)t.layers=raw.layers
    if(raw.moodChars!=null)t.moodChars=raw.moodChars
    if(raw.attention!==undefined)t.attention=raw.attention
    this.saveTurn(t)
  }
  loadTurns(){
    if(!this.db?.prepare)return
    try{
      const cutoff=this.now()-day
      this.db.prepare('DELETE FROM console_turns WHERE at<?').run(cutoff)
      const rows=this.db.prepare('SELECT body FROM console_turns WHERE at>=? ORDER BY at ASC LIMIT 256').all(cutoff)
      for(const r of rows){
        const t=JSON.parse(r.body)
        if(t?.trace){t.ended=true;this.recent.set(t.trace,t)}
      }
    }catch{}
  }
  saveTurn(t){
    if(!t?.trace||!this.db?.prepare)return
    this.b.healthHistory?.record(t)
    try{
      this.db.prepare('INSERT INTO console_turns(trace,chat,at,body) VALUES(?,?,?,?) ON CONFLICT(trace) DO UPDATE SET chat=excluded.chat,at=excluded.at,body=excluded.body')
        .run(t.trace,String(t.chat||''),Number(t.at)||this.now(),JSON.stringify(t))
      this.db.prepare('DELETE FROM console_turns WHERE at<? OR trace NOT IN (SELECT trace FROM console_turns ORDER BY at DESC LIMIT 256)').run(this.now()-day)
    }catch{}
  }
  saveActiveTurn({ chatId, sid = '', traceId = '', mid = '', startedAt = 0, endedAt = 0 } = {}) {
    if (!chatId || !this.db?.prepare) return
    try {
      const now = this.now()
      this.db.prepare(`
        INSERT INTO whale_active_turns (chat_id, sid, trace_id, mid, started_at, updated_at, ended_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET
          sid = CASE WHEN excluded.sid != '' THEN excluded.sid ELSE whale_active_turns.sid END,
          trace_id = CASE WHEN excluded.trace_id != '' THEN excluded.trace_id ELSE whale_active_turns.trace_id END,
          mid = CASE WHEN excluded.mid != '' THEN excluded.mid ELSE whale_active_turns.mid END,
          started_at = CASE WHEN excluded.started_at > 0 THEN excluded.started_at ELSE whale_active_turns.started_at END,
          updated_at = excluded.updated_at,
          ended_at = excluded.ended_at
      `).run(String(chatId), String(sid || ''), String(traceId || ''), String(mid || ''), Number(startedAt) || now, now, Number(endedAt) || 0)
    } catch {}
  }
  getActiveTurn(chatId) {
    if (!chatId || !this.db?.prepare) return null
    try {
      return this.db.prepare('SELECT * FROM whale_active_turns WHERE chat_id=?').get(String(chatId)) || null
    } catch { return null }
  }
  start(chat,mid,trace,sections,sid,reason,actor){
    for(const [id,t] of this.recent)if(this.now()-t.at>=day)this.recent.delete(id)
    if(!trace||this.recent.has(trace))return
    const d=this.decisions.get(chat+'/'+mid)
    const now=this.now()
    const t={trace,chat,mid:String(mid),sid,at:now,version:this.version,reason:reason||d?.reason,actor,
      auto:d?.auto||['random_poke','attention','wake_gate'].includes(reason),status:'已准备',replies:[],changes:{},
      introspect:'',
      values:this.values(actor),peerValues:this.peerValues(actor),labels:Object.fromEntries(this.dims.map(d=>[d.id,d.name])),
      sections:Object.fromEntries(['sceneProfile','annotationText','direct','background','dayText'].map(k=>[k,sections[k]]))}
    const key=JSON.stringify([chat,sid,String(mid)])
    const pending=this.recalls.get(key)
    if(pending&&now-pending.at<30000){
      if(pending.text)t.sections.recall=pending.text
      if(pending.skip)t.recallSkip=pending.skip
    }
    this.recalls.delete(key)
    this.recent.set(trace,t)
    if(this.recent.size>256)this.recent.delete(this.recent.keys().next().value)
    this.saveTurn(t)
    if(sid)this.saveActiveTurn({chatId:chat,sid,traceId:trace,mid:String(mid),startedAt:now,endedAt:0})
    try{this.b?.receiptAttribution?.onTurnStart?.({trace,chat,sid,mid:String(mid),at:now})}catch{}
  }
  adopt(body){
    const t=this.recent.get(body.traceId)
    if(!t||t.chat!==body.chatId||t.mid!==String(body.mid)||t.adopted)return
    t.adopted=true;t.adoptedAt=this.now();if(!t.ended&&!t.replies.length)t.status='已采用'
    t.mood=string(body.moodText,3000)?body.moodText:''
    if(!t.ended){
      this.running.set(t.chat,t.trace)
      this.saveActiveTurn({chatId:t.chat,sid:t.sid||body.sessionId||'',traceId:t.trace,mid:t.mid,startedAt:t.at,endedAt:0})
    }
    this.saveTurn(t)
    try{this.b?.receiptAttribution?.onTurnAdopt?.({trace:t.trace,sid:t.sid||body.sessionId||'',adoptedAt:t.adoptedAt})}catch{}
  }
  turnNotice(body,kind){
    const t=this.recent.get(body.traceId)
    if(!t || t.chat!==body.chatId || t.mid!==String(body.mid) || t.auto ||
       !/^private:[1-9]\d*$/.test(t.chat) || !t.adopted || t.ended ||
       this.running.get(t.chat)!==t.trace || t.replies.length || t.noticeEnd)return
    const waiting=kind==='waiting'
    if(waiting && (t.noticeWait || this.now()-t.at<30000))return
    const cancelled=kind==='cancelled' && t.noticeWait
    if(!waiting && !cancelled && kind!=='failed')return
    if(waiting)t.noticeWait=true
    else t.noticeEnd=true
    const send=()=>{
      if(t.replies.length || (waiting && t.ended) || this.recent.get(t.trace)!==t)return
      const running=this.running.get(t.chat)
      if(running && running!==t.trace)return
      const newer=[...this.recent.values()].some(x=>x.chat===t.chat && x.at>t.at)
      if(newer || this.b.lastInboundByChat?.get(t.chat)?.ts>t.at)return
      const text=waiting?'这次等得有点久，还在等结果。':cancelled?'这次处理已经停止。':'这次处理出错了，没能继续。'
      void this.b.sendDirectReply(t.chat.split(':')[0],t.chat,text,{skipRecord:true})
    }
    if(waiting)send()
    else setTimeout(send,cancelled?15000:2500).unref()
  }
  stop(body){
    const t=this.recent.get(body.traceId)
    if(!t||t.chat!==body.chatId||t.mid!==String(body.mid)||t.ended)return
    this.turnNotice(body,body.outcome)
    if(this.running.get(t.chat)===t.trace)this.running.delete(t.chat)
    t.ended=true;t.endedAt=this.now()
    const outcome={failed:'请求失败',timeout:'等待超时',cancelled:'已取消',blocked:'已拦截',superseded:'已被后续消息接替'}
    if(Object.hasOwn(outcome,body.outcome))t.status=outcome[body.outcome]
    else if(!t.replies.length&&!t.confirmedAt&&t.status!=='发送失败')t.status=body.silent?'主动沉默':'结束 · 未关联出站'
    this.saveTurn(t)
    this.saveActiveTurn({chatId:t.chat,sid:t.sid||'',traceId:t.trace,mid:t.mid,startedAt:t.at,endedAt:t.endedAt})
    try{this.b?.receiptAttribution?.onTurnEnd?.({trace:t.trace,endedAt:t.endedAt,outcome:body.outcome,silent:body.silent})}catch{}
    this.b?.wakePipeline?.recordCoreOutcome(t.chat,t.mid,t.replies.length>0||Boolean(t.confirmedAt))
  }
  hasActiveTurn(chat, now = this.now?.() ?? this.b?.now?.() ?? Date.now()) {
    const run = this.recent.get(this.running.get(chat));
    if (run && !run.ended && now - run.at < 180_000) return true;
    for (const t of this.recent.values()) {
      if (t.chat === chat && !t.ended && !t.endedAt && now - t.at < 180_000) return true;
    }
    return false;
  }
  findKnownTrace(traceId){
    const tid=String(traceId||'').trim()
    if(!tid)return null
    const mem=this.recent.get(tid)
    if(mem)return {trace:String(mem.trace||tid),chat:String(mem.chat||''),sid:String(mem.sid||'')}
    if(!this.db?.prepare)return null
    try{
      const active=this.db.prepare('SELECT chat_id,sid,trace_id FROM whale_active_turns WHERE trace_id=? LIMIT 1').get(tid)
      if(active)return {trace:String(active.trace_id||tid),chat:String(active.chat_id||''),sid:String(active.sid||'')}
    }catch{}
    try{
      const hist=this.db.prepare('SELECT chat,body FROM console_turns WHERE trace=? LIMIT 1').get(tid)
      if(hist){
        let sid=''
        try{sid=String(JSON.parse(hist.body||'{}')?.sid||'')}catch{}
        return {trace:tid,chat:String(hist.chat||''),sid}
      }
    }catch{}
    return null
  }
  resolveOutboundAttribution(chat,{reply='',sid='',traceId='',now=this.now?.()??this.b?.now?.()??Date.now()}={}){
    const chatId=String(chat||'')
    const reqSid=String(sid||'').trim()
    const reqTrace=String(traceId||'').trim()
    const isBili=chatId.startsWith('bili:')
    // 1. Explicit traceId: reject ANY conflict with known trace metadata or chat prefix
    if(reqTrace){
      const known=this.findKnownTrace(reqTrace)
      if(known){
        if(known.chat && known.chat!==chatId){
          return {trace:null,sid:'',conflict:true,reason:'trace_chat_mismatch'}
        }
        if(reqSid && known.sid && known.sid!==reqSid){
          return {trace:null,sid:'',conflict:true,reason:'trace_sid_mismatch'}
        }
        return {trace:known.trace,sid:known.sid||reqSid,conflict:false,reason:''}
      }
      // Unknown trace: still reject mismatched channel/chat prefix
      if(/^(?:group|private|bili):/.test(reqTrace) && !reqTrace.startsWith(`${chatId}/`)){
        return {trace:null,sid:'',conflict:true,reason:'trace_prefix_mismatch'}
      }
      // Allow genuinely unknown external/proactive B站 turn with matching valid sid
      if(isBili && reqSid){
        return {trace:reqTrace,sid:reqSid,conflict:false,reason:''}
      }
      // Never guess onto another running/recent turn when caller named an unknown trace
      return {trace:null,sid:'',conflict:false,reason:'unknown_trace'}
    }
    // 2. Currently running turn (supports unlimited segmented replies; keep 300s TTL for non-bili)
    const activeTtl=isBili?600000:300000
    const run=this.recent.get(this.running.get(chatId))
    if(run&&!run.ended){
      const runAge=now-run.at
      if(runAge>=-5000&&(isBili?runAge<=activeTtl:runAge<activeTtl)&&(!reqSid||!run.sid||run.sid===reqSid)){
        return {trace:run.trace,sid:run.sid||reqSid,conflict:false,reason:''}
      }
    }
    // 3. Exact reply mid match
    if(reply){
      const exact=this.b?.turnTrace?.find?.(chatId,String(reply))
      const matched=exact&&this.recent.get(exact.traceId)
      if(matched&&matched.chat===chatId&&(!reqSid||!matched.sid||matched.sid===reqSid)){
        return {trace:matched.trace,sid:matched.sid||reqSid,conflict:false,reason:''}
      }
    }
    // 4. Recent turn fallback (for bili:, allow segmented replies & short post-end window)
    if(isBili){
      const candidate=[...this.recent.values()].reverse().find(r=>
        r.chat===chatId&&(!reqSid||!r.sid||r.sid===reqSid)&&(
          (!r.ended&&now-r.at>=-5000&&now-r.at<=600000)||
          (r.endedAt&&now-r.endedAt>=-5000&&now-r.endedAt<=60000)
        )
      )
      if(candidate){
        return {trace:candidate.trace,sid:candidate.sid||reqSid,conflict:false,reason:''}
      }
      // 5. Restart recovery via persisted whale_active_turns (strictly bounded, no guessing)
      const persisted=this.getActiveTurn(chatId)
      if(persisted&&persisted.chat_id===chatId&&persisted.sid&&persisted.trace_id&&(!reqSid||persisted.sid===reqSid)){
        const startAge=now-Number(persisted.started_at)
        const endAge=now-Number(persisted.ended_at)
        const activeOk=Number(persisted.ended_at)===0&&startAge>=-5000&&startAge<=600000
        const endedOk=Number(persisted.ended_at)>0&&endAge>=-5000&&endAge<=60000
        if(activeOk||endedOk){
          return {trace:String(persisted.trace_id),sid:String(persisted.sid),conflict:false,reason:''}
        }
      }
      return {trace:null,sid:'',conflict:false,reason:''}
    }
    if(!reply){
      const recentEnded=[...this.recent.values()].reverse().find(
        (r)=>r.chat===chatId&&r.ended&&r.endedAt&&now-r.endedAt>=-5000&&now-r.endedAt<=3000&&
          (r.status==='已回复'||r.status==='结束 · 未关联出站')
      )
      if(recentEnded)return {trace:recentEnded.trace,sid:recentEnded.sid||reqSid,conflict:false,reason:''}
    }
    return {trace:null,sid:'',conflict:false,reason:''}
  }
  outgoing(chat,reply,opts={}){
    return this.resolveOutboundAttribution(chat,{...opts,reply}).trace
  }
  result(info,mid,success){
    const t=this.recent.get(info.trace)
    if(!t||t.chat!==info.chatId)return
    if(!success){
      // Receipts may arrive after stop(), with no later turn updates to persist them.
      if(!t.replies.length && !t.confirmedAt && t.status!=='发送失败'){
        t.status='发送失败'
        this.saveTurn(t)
      }
      return
    }
    if(t.auto&&!t.replies.length){
      const now=this.now()
      this.limits.set(t.chat,[...(this.limits.get(t.chat)||[]).filter(x=>now-x<3600000),now].slice(-500))
    }
    t.sentAt??=info.ts;t.confirmedAt=this.now()
    t.status='已回复'
    if(mid&&!t.replies.includes(String(mid)))t.replies.push(String(mid))
    this.saveTurn(t)
    this.b?.wakePipeline?.recordCoreOutcome(t.chat,t.mid,true)
  }
  setIntrospect(trace,text){
    const t=this.recent.get(trace)
    const clean=String(text||'').trim()
    if(!t||!clean)return
    if(t.introspect===clean||(t.introspect&&t.introspect.split('\n').includes(clean)))return
    t.introspect=t.introspect?`${t.introspect}\n${clean.slice(0,600)}`:clean.slice(0,1000)
    this.saveTurn(t)
  }
  change(trace,dim,before,after,reason,scope='global'){
    const t=this.recent.get(trace)
    if(!t||before===after)return
    const key=String(scope||'').startsWith('peer:')?'peer:'+dim:dim
    const from=t.changes[key]?.before??before
    t.changes[key]={before:from,after,delta:after-from,reason,scope:scope||'global'}
    this.saveTurn(t)
  }
  tick(now = this.now?.() ?? this.b?.now?.() ?? Date.now()){
    const peerScopesByDim=new Map()
    let lastActiveAt=0
    if(this.b.lastBotReplyAt?.values){
      for(const ts of this.b.lastBotReplyAt.values())if(Number(ts)>lastActiveAt)lastActiveAt=Number(ts)
    }
    try{
      const row=this.db?.prepare?.('SELECT MAX(ts) AS t FROM messages').get()
      const dbMs=Number(row?.t||0)*1000
      if(dbMs>lastActiveAt)lastActiveAt=dbMs
    }catch{}
    for(const d of this.dims){
      if(d.template==='C1'||d.template==='D2')continue
      let scopes=['global']
      if(d.template==='C2'){
        scopes=this.b.mood.db.prepare("SELECT scope FROM mood_state WHERE dim=? AND scope LIKE 'bond:%'").all(d.id).map(x=>x.scope)
      }else if(d.template[0]==='A'){
        if(!peerScopesByDim.has(d.id)){
          peerScopesByDim.set(d.id,this.b.mood.db.prepare("SELECT DISTINCT scope FROM mood_state WHERE dim=? AND scope LIKE 'peer:%'").all(d.id).map(x=>x.scope))
        }
        scopes=['global',...peerScopesByDim.get(d.id)]
      }
      for(const scope of scopes){
        const m=this.b.mood,v=Number(m.get(scope,d.id).value)
        const effBase=d.id==='fatigue'&&scope==='global'?circadianFatigueBaseline(now,d.baseline):d.baseline
        let next=v
        let reason='定时变化'
        if(d.template==='B1')next=Math.min(100,v+d.speed)
        else if(d.id==='fatigue'&&scope==='global'){
          const f=fatigueTickNext({value:v,baseline:d.baseline,speed:d.speed,now,lastActiveAt})
          next=f.next
          reason=f.reason
        }
        else if(d.speed&&v>effBase){
          const scale=d.template==='D1'||d.template==='C2'?0.01:0.05
          next=Math.max(effBase,v-Math.ceil(v*scale*d.speed))
        }else if(d.speed&&v<effBase){
          next=Math.min(effBase,v+Math.max(1,Math.ceil((effBase-v)*0.15*d.speed)))
        }
        if(Math.abs(next-v)>=0.01){
          m.setValue(scope,d.id,next,{now})
          m.stmts.insertEvent.run(now,scope,d.id,v,next,next-v,reason,null,null,'decay')
        }
      }
    }
  }
  async namesFromQQ(){
    const requests=[['get_group_list','group','group_id'],['get_friend_list','private','user_id']]
    await Promise.all(requests.map(async ([method,type,key])=>{
      const result=await this.b.callUpstream(method,{},2800).catch(()=>null)
      if(Array.isArray(result))for(const row of result){
        const label=type==='group'?row.group_name:(row.nickname||row.remark)
        if(label&&row[key])this.names.set(type+':'+row[key],String(label).slice(0,64))
      }
    }))
    return {count:this.names.size}
  }
  async strangerName(qq){
    const uid=String(qq||'').trim()
    if(!/^[1-9]\d*$/.test(uid))return ''
    const key='private:'+uid
    if(this.names.has(key))return this.names.get(key)||''
    if(!this.b.upstreamConnected||this.b.cfg?.behavior?.dryRun)return ''
    try{
      const res=await this.b.callUpstream('get_stranger_info',{user_id:Number(uid)},2000)
      const obj=res?.data&&typeof res.data==='object'?res.data:res
      const nick=String(obj?.nickname||'').trim().slice(0,64)
      this.names.set(key,nick)
      return nick
    }catch{return ''}
  }
  label(t){
    const key=String(t.id).includes(':')?t.id:t.type+':'+t.id
    return this.config.scenes[key]?.name||this.names.get(key)||
      (key.startsWith('group:')?this.b.sceneFacts.groups.get(key)?.name:'')||
      (key.startsWith('private:')?this.db.prepare("SELECT nick FROM messages WHERE chat_id=? AND is_bot=0 AND nick IS NOT NULL AND nick!='' AND nick!=user_id ORDER BY seq DESC LIMIT 1").get(key)?.nick:'')||''
  }
  adjust(data){
    const d=this.dims.find(d=>d.id===data.dim)
    check(d&&data.version===this.version&&Number.isFinite(data.value)&&data.value>=0&&data.value<=100)
    const bond=d.template[0]==='C'
    if(bond)check(/^[1-9]\d{3,19}$/.test(data.actor)&&this.db.prepare('SELECT 1 FROM messages WHERE user_id=? AND is_bot=0 LIMIT 1').get(data.actor))
    const scope=bond?'bond:'+data.actor:'global'
    const old=this.b.mood.get(scope,d.id).value
    this.b.mood.setValue(scope,d.id,data.value)
    this.b.mood.stmts.insertEvent.run(this.now(),scope,d.id,old,data.value,data.value-old,'面板手动调整',null,null,'manual')
    return {ok:true}
  }
  async balance(data){
    let {provider,currency,amount}=data
    check(['deepseek','aihubmix','a6api'].includes(provider)&&['CNY','USD'].includes(currency))
    let source='manual'
    if(data.fetch){
      check(provider==='deepseek')
      let key=process.env.DEEPSEEK_API_KEY
      if(!key&&process.env.WHALE_BALANCE_ENV){
        const line=fs.readFileSync(process.env.WHALE_BALANCE_ENV,'utf8').split(/\r?\n/).find(s=>s.startsWith('DEEPSEEK_API_KEY='))
        key=line?.slice('DEEPSEEK_API_KEY='.length).trim().replace(/^(['"])(.*)\1$/,'$2')
      }
      check(key&&/^[a-zA-Z0-9_.-]+$/.test(key))
      const res=await fetch('https://api.deepseek.com/user/balance',{headers:{Authorization:'Bearer '+key},signal:AbortSignal.timeout(6000),redirect:'error'})
      check(res.ok)
      amount=Number((await res.json()).balance_infos.find(x=>x.currency===currency)?.total_balance)
      source='provider'
    }
    check(Number.isFinite(amount)&&amount>=0&&amount<1e10)
    this.db.prepare('INSERT INTO console_balance(provider,currency,amount,at,source) VALUES(?,?,?,?,?)').run(provider,currency,amount,this.now(),source)
    return {ok:true}
  }
  snapshot(chat,windowId){
    const turns=[...this.recent.values()].filter(t=>t.chat===chat&&this.now()-t.at<day)
    const windows=this.db.prepare("SELECT session_id AS sid,MAX(ts) AS stamp FROM turn_injections WHERE chat_id=? AND session_id<>'' GROUP BY session_id ORDER BY stamp DESC LIMIT 30").all(chat)
    const window=windows.find(w=>w.sid===windowId)
    const rows=this.db.prepare('SELECT seq,message_id AS mid,ts,user_id AS uid,nick,is_bot AS bot,triggered,text_summary AS text FROM messages WHERE chat_id=? AND ts<=? ORDER BY seq DESC LIMIT 180').all(chat,window?Math.floor(window.stamp/1000)+300:2147483647).reverse()
    const valid=window?new Set(this.db.prepare('SELECT mid FROM turn_injections WHERE chat_id=? AND session_id=? ORDER BY ts DESC LIMIT 180').all(chat,window.sid).map(r=>String(r.mid))):null
    const trace=this.b.turnTrace
    const items=turns.filter(t=>!window||t.sid===window.sid).map(t=>{
      const raw=trace.find(chat,t.mid)
      const requests=(raw?.traceId===t.trace&&raw.requests?.length)?raw.requests:(t.requests||[])
      const {sections,mood,judge,recallSkip,introspect,...info}=t
      return {...info,hasIntrospect:Boolean(introspect),recallSkip:recallSkip||'',
        judge:judge?{error:!!judge.error,code:judge.code||'',event:judge.event||'',applied:Array.isArray(judge.applied)?judge.applied:[]}:null,
        requests,
        diagnostics:raw?.diagnostics||t.diagnostics,layers:raw?.layers||t.layers,
        status:!t.replies.length&&requests.some(r=>['error','failed','blocked'].includes(r.state))?'请求异常':t.status}
    })
    const known=new Set(items.map(t=>t.mid))
    const older=trace.list(chat).filter(t=>!known.has(String(t.mid))&&(!valid||valid.has(String(t.mid))))
    for(const t of older)items.push({trace:t.traceId,mid:String(t.mid),at:t.prepared,changes:{},replies:Array.isArray(t.replies)?t.replies.map(String):[],status:t.replies?.length?'已回复 · 历史':t.adopted?'已采用 · 历史':'已准备',requests:t.requests||[],diagnostics:t.diagnostics,layers:t.layers})
    items.sort((a,b)=>a.at-b.at)
    const selected=new Set(items.flatMap(t=>t.replies))
    const messages=rows.filter(m=>!window||valid.has(String(m.mid))||selected.has(String(m.mid))).map(m=>({...m,reason:this.decisions.get(chat+'/'+m.mid)?.reason}))
    const actor=chat.startsWith('private:')?chat.slice(8):messages.findLast(r=>!r.bot)?.uid
    const series=this.b.mood.getLedger('global',500).map(({ts,dim,before,after,source})=>({ts,dim,before,after,source}))
    if(actor)for(const e of this.b.mood.getLedger('bond:'+actor,100))series.push({ts:e.ts,dim:e.dim,before:e.before,after:e.after,source:e.source})
    return {series,windows,items,messages,version:this.version,dims:this.dims,values:this.values(actor),peerValues:this.peerValues(actor),actor,
      rules:this.rules(chat),inherit:!this.config.rules[chat],prefix:this.config.prefix,aliases:this.config.aliases,
      mode:validGroup(chat)?this.b.storage.getGroupMode(chat):null,
      cooldown:Math.max(0,(this.b.lastRandomPokeAt.get(chat)||0)+this.rules(chat).cooldownMs-this.now()),
      balance:this.db.prepare('SELECT * FROM console_balance ORDER BY id DESC LIMIT 64').all(),
      canFetch:!!(process.env.DEEPSEEK_API_KEY||process.env.WHALE_BALANCE_ENV)}
  }
}

