import { createHash } from 'node:crypto';
import { extractSegments } from './filters.mjs';
import { trustedQQs } from './day-memory.mjs';

const qq = value => /^[1-9]\d*$/.test(String(value ?? '')) ? String(value) : '';
const bytes = s => Buffer.byteLength(s,'utf8');
const atom = value => String(value ?? '').replace(/[\r\n\u0000-\u001f]+/g,' ').trim();

export function formatSpeaker({ title = '', nick = '', qq: uid = '', isBot = false } = {}) {
  const t = atom(title).slice(0, 24);
  const n = atom(nick).slice(0, 24);
  const q = qq(uid);
  if (isBot) return q ? `${q}(我)` : '我';
  const base = n && q && n !== q ? `${n}(${q})` : (q || n || '未知');
  return t ? `[${t}]${base}` : base;
}

export function relations(event) {
  const targets = new Set();
  let reply = '';
  for (const seg of extractSegments(event)) {
    if (seg?.type === 'at') {
      const id = seg.data?.qq === 'all' ? 'all' : qq(seg.data?.qq);
      if (id) targets.add(id);
    }
    if (seg?.type === 'reply' && !reply && /^-?\d+$/.test(String(seg.data?.id))) reply=String(seg.data.id);
  }
  return {targets:[...targets],reply};
}

// OneBot owner roles are display hints only, never an authorization source.
export class SceneFacts {
  constructor(){this.groups=new Map()}
  observe(chatId,msg,now) {
    if(!qq(msg.group_id)||chatId!=='group:'+msg.group_id)return;
    const g=this.groups.get(chatId)??{};
    const name=atom(msg.group_name).slice(0,48);
    if(name){g.name=name;g.nameAt=now}
    const actor=qq(msg.user_id);
    if(actor && actor===qq(msg.sender?.user_id)){
      if(msg.sender.role==='owner'){g.ownerQQ=actor;g.ownerAt=now}
      else if(actor===g.ownerQQ && ['admin','member'].includes(msg.sender.role))delete g.ownerQQ;
    }
    this.groups.set(chatId,g);
  }
  setGroupMeta(chatId, meta = {}, now = Date.now()) {
    if (!chatId || !chatId.startsWith('group:')) return;
    const g = this.groups.get(chatId) ?? {};
    const name = atom(meta.name).slice(0, 48);
    if (name) { g.name = name; g.nameAt = now; }
    const ownerQQ = qq(meta.ownerQQ);
    if (ownerQQ) { g.ownerQQ = ownerQQ; g.ownerAt = now; }
    if (Array.isArray(meta.adminQQs)) {
      g.adminQQs = [...new Set(meta.adminQQs.map(qq).filter(x => x && x !== g.ownerQQ))];
      g.adminAt = now;
    }
    if (typeof meta.ownerRole === 'string' && meta.ownerRole) {
      g.ownerRole = atom(meta.ownerRole).slice(0, 16);
      g.roleAt = now;
    }
    this.groups.set(chatId, g);
  }
  profiles(chatId,manual,now){
    const g=this.groups.get(chatId);
    if(!g)return manual;
    const learned={};
    if(now-g.nameAt<7200000)learned.name=g.name;
    if(now-g.ownerAt<7200000 && g.ownerQQ)learned.ownerQQ=g.ownerQQ;
    if(now-g.adminAt<7200000 && Array.isArray(g.adminQQs))learned.adminQQs=g.adminQQs;
    if(now-g.roleAt<7200000 && g.ownerRole)learned.ownerRole=g.ownerRole;
    return {...manual,[chatId]:{...learned,...manual[chatId]}};
  }
}

const optionalGroupTriggers = new Set(['attention','random_poke','wake_gate']);

// Derive from final outcomes, including late receipts and restored turns.
export function groupSilenceStreak(turns, chat, reason, now) {
  if (!chat?.startsWith('group:') || !optionalGroupTriggers.has(reason)) return 0;
  const recent = [];
  let lastReply = 0;
  for (const t of turns) {
    if (t.chat !== chat || !(t.at > now - 86400000 && t.at <= now)) continue;
    if (t.confirmedAt || t.status === '已回复') {
      lastReply = Math.max(lastReply, t.confirmedAt || t.sentAt || t.at);
    } else if (optionalGroupTriggers.has(t.reason) && t.status === '主动沉默' && t.ended && !t.replies?.length) {
      recent.push(t.at);
    }
  }
  return recent.filter(at => at > lastReply).length;
}

function participationHint(reason, streak) {
  const level = streak >= 7 ? 3 : streak >= 5 ? 2 : streak >= 3 ? 1 : 0;
  const opening = reason === 'random_poke' ? '有趣就接个梗或随口聊一句' : '话题感兴趣就说说自己的看法';
  const cue = ['','没人点名也可以自然接话。','先看看有没有你感兴趣的切入点。','遇到想聊的话题，可以主动加入，不用等人邀请。'][level];
  return {level,text:cue+opening+'。争吵、刷屏、敏感或私人对话别打扰。想不想说由你决定。'};
}

export function groupReplyHint(reason, kind) {
  if (reason==='reply_bot' || (reason==='at' && kind==='群聊·直接提及我'))
    return '明确点名，请给一条可见回复，连发合并答；明确要求不回复时尊重';
  if (reason?.startsWith('keyword:'))
    return '若在叫你或向你提问，请直接回应，连发合并答；只是谈到你可沉默';
  if (reason==='attention'||reason==='random_poke'||reason==='wake_gate') return '可沉默';
  return '';
}

export function sceneOf({chatId,actor,botQQ,relation,quote,reason,profile={}}) {
  const group = chatId.startsWith('group:');
  const trusted = new Set(trustedQQs());
  const peerQQ = !group && chatId.startsWith('private:') ? qq(chatId.slice(8)) : qq(actor);
  const privKind = trusted.has(peerQQ) ? '私聊·开发者' : (chatId.startsWith('private:') ? '私聊·好友' : '私聊');
  const kind = !group ? privKind : relation.targets.includes(String(botQQ)) ? '群聊·直接提及我'
    : quote && qq(botQQ) && quote.author === String(botQQ) ? '群聊·回复我'
    : relation.reply ? '群聊·引用' : relation.targets.includes('all') ? '群聊·全体通知'
    : relation.targets.length ? '群聊·提及他人'
    : ['random_poke','attention'].includes(reason) ? '群聊·旁听' : '群聊';
  const parts=[kind];
  if (group && profile.name) parts.push(atom(profile.name));
  if (group && qq(profile.ownerQQ)) parts.push('群主 '+qq(profile.ownerQQ));
  if (group && Array.isArray(profile.adminQQs) && profile.adminQQs.length) {
    const admins = [...new Set(profile.adminQQs.map(qq).filter(x => x && x !== qq(profile.ownerQQ)))];
    if (admins.length) parts.push('管理 '+admins.slice(0,8).join('/')+(admins.length>8?`等${admins.length}人`:''));
  }
  if (group) {
    const masterRole = profile.ownerRole || (trusted.has(qq(profile.ownerQQ)) ? '群主'
      : (profile.adminQQs || []).some(q => trusted.has(qq(q))) ? '管理员' : '');
    if (masterRole) parts.push('开发者身份 '+atom(masterRole));
  }
  if (profile.note) parts.push(atom(profile.note));
  if (qq(actor)) parts.push('发言 '+qq(actor)+(trusted.has(qq(actor))?'(开发者)':''));
  if (relation.targets.length) parts.push('@ '+relation.targets.join('、'));
  const hint=group && groupReplyHint(reason,kind);
  if(hint)parts.push(hint);
  return parts.join(' · ');
}

export function sceneProfileOf({ chatId, profile = {} } = {}) {
  const id = String(chatId || '');
  if (id.startsWith('bili:')) {
    if (id === 'bili:owner' || id === 'bili:chat') return 'B站档案：开发者私信';
    if (id.startsWith('bili:peer:')) return `B站档案：访客私信 ${id.slice(10)}`;
    if (id === 'bili:live') return 'B站档案：直播间';
    if (id === 'bili:public' || id === 'bili:comment') return 'B站档案：评论区与公开互动';
    return `B站档案：${id.slice(5)}`;
  }
  const group = id.startsWith('group:');
  const trusted = new Set(trustedQQs());
  if (!group) {
    if (!id.startsWith('private:')) return '';
    return trusted.has(qq(id.slice(8))) ? '私聊档案：开发者私聊' : '私聊档案：好友私聊';
  }
  const parts = [];
  if (profile.name) parts.push(atom(profile.name));
  if (qq(profile.ownerQQ)) parts.push('群主 ' + qq(profile.ownerQQ));
  if (Array.isArray(profile.adminQQs) && profile.adminQQs.length) {
    const admins = [...new Set(profile.adminQQs.map(qq).filter((x) => x && x !== qq(profile.ownerQQ)))];
    if (admins.length) parts.push('管理 ' + admins.slice(0, 8).join('/') + (admins.length > 8 ? `等${admins.length}人` : ''));
  }
  const masterRole = profile.ownerRole || (trusted.has(qq(profile.ownerQQ)) ? '群主'
    : (profile.adminQQs || []).some((q) => trusted.has(qq(q))) ? '管理员' : '');
  if (masterRole) parts.push('开发者身份 ' + atom(masterRole));
  if (profile.note) parts.push(atom(profile.note));
  return parts.length ? '本群档案：' + parts.join(' · ') : '';
}

export function sceneDynamicOf({ chatId, actor, botQQ, relation, quote, reason } = {}) {
  const id = String(chatId || '');
  const group = id.startsWith('group:');
  const trusted = new Set(trustedQQs());
  const biliKind = id === 'bili:owner' || id === 'bili:chat' ? 'B站私信·开发者'
    : id.startsWith('bili:peer:') ? 'B站私信·访客'
    : id === 'bili:live' ? 'B站直播'
    : id.startsWith('bili:') ? 'B站公开' : '';
  const kind = biliKind || (!group ? '私聊'
    : relation?.targets?.includes(String(botQQ)) ? '群聊·直接提及我'
    : quote && qq(botQQ) && quote.author === String(botQQ) ? '群聊·回复我'
    : relation?.reply ? '群聊·引用'
    : relation?.targets?.includes('all') ? '群聊·全体通知'
    : relation?.targets?.length ? '群聊·提及他人'
    : ['random_poke', 'attention'].includes(reason) ? '群聊·旁听' : '群聊');
  const parts = [kind];
  if (qq(actor)) parts.push((id.startsWith('bili:') ? 'UID ' : '发言 ') + qq(actor) + (!id.startsWith('bili:') && trusted.has(qq(actor)) ? '(开发者)' : ''));
  if (relation?.targets?.length) parts.push('@ ' + relation.targets.join('、'));
  const hint=group && groupReplyHint(reason,kind);
  if(hint)parts.push(hint);
  return parts.join(' · ');
}

function clip(text,cap) {
  if (bytes(text)<=cap) return text;
  const suffix='…[原文超限]';
  let n=bytes(suffix),result='';
  for (const c of text) {
    n+=bytes(c);
    if (n>cap) break;
    result+=c;
  }
  return result+suffix;
}

export function composeTurn(data,{current,quote,today=[],digestText='',todayHeader='',botQQ,profiles={},maxBytes=4800}={}) {
  const metadata=data.annotations?.meta ?? {};
  const relation=metadata.relation ?? {targets:[],reply:''};
  const own=data.chatId.startsWith('group:');
  const profile=profiles[data.chatId] ?? {};
  const sceneProfile=sceneProfileOf({chatId:data.chatId,profile});
  const scene=sceneProfile
    ? sceneDynamicOf({chatId:data.chatId,actor:current.user_id,botQQ,relation,quote,reason:data.annotations?.triggerReason})
    : sceneOf({chatId:data.chatId,actor:current.user_id,botQQ,relation,quote,reason:data.annotations?.triggerReason,profile});
  const cap=Number.isSafeInteger(maxBytes) && maxBytes>=256 ? maxBytes : 4800;
  const label=relation.reply ? '引用 '+(qq(quote?.author)||'作者未知')+' mid='+relation.reply+'：' : '';
  const original=label ? String(quote?.text || '[原文不可用]') : '';
  const required=sceneProfile
    ? sceneDynamicOf({chatId:data.chatId,actor:current.user_id,botQQ,relation,quote,reason:data.annotations?.triggerReason})
    : sceneOf({chatId:data.chatId,actor:current.user_id,botQQ,relation,quote,
      reason:data.annotations?.triggerReason,profile:{ownerQQ:profile.ownerQQ,ownerRole:profile.ownerRole}});
  const direct=label ? label+clip(original,Math.max(64,cap-bytes(required)-bytes(label)-2)) : '';
  const flags=data.annotations?.flags ?? [];
  const notices=[];
  if (flags.includes('merged_batch') && metadata.mergedCount>1) notices.push('合并 '+metadata.mergedCount+' 条');
  if (flags.includes('probe_bait_rewrite')) notices.push('探测消息已改写');
  if (flags.includes('admin_id_wake')) notices.push('管理员账号触发');
  const reason=data.annotations?.triggerReason;
  const optional=own && optionalGroupTriggers.has(reason);
  const eligible=optional && !relation.reply && !relation.targets?.length;
  const hint=eligible ? participationHint(reason,data.groupSilenceStreak ?? 0) : null;
  const fullScene=[scene,...notices].join('\n');
  let annotationText=bytes(fullScene)+bytes(direct)+2<=cap ? fullScene :
    bytes(scene)+bytes(direct)+2<=cap ? scene : required;
  const sceneReduced=annotationText!==fullScene;
  // Keep direct quotes and existing notices ahead of the optional participation cue.
  const showHint=Boolean(hint && bytes(annotationText)+bytes(hint.text)+bytes(direct)+bytes('[群聊背景]\n')+4+128<=cap);
  if (showHint) annotationText+='\n'+hint.text;
  const lines=[];
  const history=own ? data.deltaMessages ?? [] : [];
  const title='[群聊背景]\n';
  let left=cap-bytes(direct)-bytes(annotationText)-(own?bytes(title):0)-2;
  const labelToday='[今日回顾]';
  const syncLabel=todayHeader||labelToday;
  const syncItems=today.filter(item=>item.sync===true);
  const regularItems=today.filter(item=>item.sync!==true);
  const digestPrefix=String(digestText||'').trim();
  const digestBytes=digestPrefix?bytes(digestPrefix)+1:0;
  const headerReserve=(syncItems.length?bytes(syncLabel)+1:0)+(regularItems.length?bytes(labelToday)+1:0)||bytes(labelToday)+2;
  const dayCapacity=Math.max(0,left-(syncItems.length?bytes(syncLabel)+2:bytes(labelToday)+2));
  const wantTodayBytes=today.length?today.reduce((sum,item)=>sum+bytes(item.text)+1,headerReserve):0;
  const wantDayTotal=digestBytes+wantTodayBytes;
  const detailed=today.filter(item=>item.detail);
  const priorityBytes=detailed.length?digestBytes+headerReserve+
    detailed.reduce((sum,item)=>sum+bytes(item.text)+1,0):0;
  const dayReserve=Math.max(0,Math.min(left,wantDayTotal,Math.max(priorityBytes,Math.floor(left*0.55))));
  left-=dayReserve;
  const seen=new Set();
  for (let i=history.length-1;i>=0;i--) {
    const r=history[i];
    const mid=String(r.messageId ?? '');
    if (mid && (seen.has(mid) || mid===String(data.mid) || (mid===relation.reply && quote?.text))) continue;
    if (mid) seen.add(mid);
    const speaker=qq(r.userId) || (r.isBot ? qq(botQQ) : '');
    const who=formatSpeaker({title:r.title,nick:r.nick,qq:speaker,isBot:Boolean(r.isBot)});
    const line=who+'：'+atom(r.text);
    if (bytes(line)+1>left) break;
    left-=bytes(line)+1;
    lines.push({seq:r.seq,line});
  }
  lines.reverse();
  const background=lines.length ? title+lines.map(x=>x.line).join('\n') : '';
  const usedDaySeqs=[];
  left+=dayReserve;
  const syncSaved=[];
  if (syncItems.length && left>bytes(syncLabel)+1) {
    const syncHeaderCost=bytes(syncLabel)+1;
    const syncAvail=left-syncHeaderCost;
    const chosenSync=new Set();
    let syncUsed=0;
    // Group items sharing an exchangeId so a Q&A pair is kept or dropped atomically.
    const groups=[];
    const byEx=new Map();
    for (const item of syncItems) {
      if (item.exchangeId) {
        let g=byEx.get(item.exchangeId);
        if (!g) { g={id:item.exchangeId,items:[],bytes:0,ackable:true,order:groups.length}; byEx.set(item.exchangeId,g); groups.push(g); }
        g.items.push(item);
        g.bytes+=bytes(item.text)+1;
        if (item.ackable===false) g.ackable=false;
      } else {
        groups.push({id:null,items:[item],bytes:bytes(item.text)+1,ackable:item.ackable!==false,order:groups.length});
      }
    }
    const orderedGroups=groups.slice().sort((a,b)=>Number(Boolean(b.id))-Number(Boolean(a.id))||b.order-a.order);
    for (const g of orderedGroups) {
      if (syncUsed+g.bytes<=syncAvail) {
        syncUsed+=g.bytes;
        for (const it of g.items) {
          chosenSync.add(it);
          if (g.ackable && it.ackable!==false && it.seq!==null && it.seq!==undefined) usedDaySeqs.push(it.seq);
        }
      }
    }
    for (const it of syncItems) if (chosenSync.has(it)) syncSaved.push(it.text);
    if (syncSaved.length) left-=syncHeaderCost+syncUsed;
  }
  const regularSaved=[];
  if (regularItems.length && left>bytes(labelToday)+1) {
    const regHeaderCost=bytes(labelToday)+1;
    let regLeft=left-regHeaderCost;
    const ordered=regularItems.slice().reverse().sort((a,b)=>Number(!!b.detail)-Number(!!a.detail));
    const chosenReg=new Set();
    for(const item of ordered){
      const n=bytes(item.text)+1;
      if(n<=regLeft){
        chosenReg.add(item);
        if(item.ackable!==false && item.seq!==null && item.seq!==undefined) usedDaySeqs.push(item.seq);
        regLeft-=n;
      }
    }
    for(const item of regularItems) if(chosenReg.has(item)) regularSaved.push(item.text);
    if (regularSaved.length) left=regLeft;
  }
  let keptDigest='';
  if (digestPrefix && bytes(digestPrefix)<=left) {
    keptDigest=digestPrefix;
    left-=bytes(digestPrefix)+1;
  }
  const syncBlock=syncSaved.length?[syncLabel,...syncSaved].join('\n'):'';
  const todayBlock=regularSaved.length?[labelToday,...regularSaved].join('\n'):'';
  const dayText=[keptDigest,syncBlock,todayBlock].filter(Boolean).join('\n');
  const deltaText=[dayText,background,direct].filter(Boolean).join('\n');
  const videoHint='本轮涉及视频时，可直接用看视频工具查看当前消息或上下文中的相关视频，无需等人点名。已看过的复用结果。';
  if (/\bBV[0-9A-Za-z]{10}\b|b23\.tv\/|bilibili\.com\/video\/|\[CQ:video[，,\]]/.test(
    [current.raw_text,current.text_summary,deltaText].join('\n')
  ) && bytes(annotationText)+bytes(deltaText)+bytes(videoHint)+2<=cap) {
    annotationText+='\n'+videoHint;
  }
  return {version:2,sceneProfile,annotationText,deltaText,background,direct,dayText,usedDaySeqs,
    dayCapacity,
    diagnostics:{omitted:history.length-lines.length,firstSeq:lines[0]?.seq??null,
      sceneReduced,media:metadata.media??{},quoteMedia:quote?.media??{},
      ...(optional?{participation:{streak:data.groupSilenceStreak??0,level:showHint?hint.level:0,
        shown:showHint,skip:showHint?'':eligible?'budget':'directed'}}:{}),
      quoteMissing:Boolean(label && !quote?.text),quoteClipped:Boolean(label && direct!==label+original),
      overBudget:bytes(annotationText)+bytes(deltaText)>cap}};
}

// The panel receives measurements and fingerprints, never stored chat or prompts.
export class TurnTrace {
  constructor(limit=128) { this.limit=limit; this.turns=new Map(); }
  start(chatId,mid,traceId,sections,attention) {
    const key=JSON.stringify([chatId,String(mid)]);
    const existing=this.turns.get(key);
    if (existing?.traceId===traceId && existing.adopted) return;
    const previous=[...this.turns.values()].reverse().find(t=>t.chatId===chatId && t.key!==key);
    const layers={};
    for (const layer of ['annotationText','background','direct','dayText']) {
      const text=sections[layer];
      const hash=createHash('sha256').update(text).digest('hex').slice(0,16);
      layers[layer]={hash,bytes:bytes(text),changed:previous ? previous.layers[layer].hash!==hash : null};
    }
    const record={key,chatId,traceId,layers,attention,prepared:Date.now(),adopted:null,
      mid:String(mid),
      diagnostics:sections.diagnostics,requests:[]};
    this.turns.delete(key);
    this.turns.set(key,record);
    if (this.turns.size>this.limit) this.turns.delete(this.turns.keys().next().value);
  }
  find(chatId,mid) { return this.turns.get(JSON.stringify([chatId,String(mid)])); }
  report(body) {
    const t=this.find(body.chatId,body.mid);
    if (!t || !body.traceId || body.traceId!==t.traceId) return false;
    if (body.stage==='adopted') {
      t.adopted=Date.now();
      t.moodChars=Number(body.moodChars)||0;
    } else if (body.stage==='request' && typeof body.requestId==='string' && body.requestId) {
      const metric=v=>Number.isSafeInteger(v) && v>=0 ? v : null;
      const requestId=atom(body.requestId).slice(0,96);
      const found=t.requests.find(r=>r.requestId===requestId);
      const req={requestId,model:atom(body.model).slice(0,96),provider:atom(body.provider).slice(0,96),
        source:body.source==='host-stream'?'host-stream':'reported',
        state:atom(body.state).slice(0,32),input:metric(body.input),cached:metric(body.cached),
        cacheWrite:metric(body.cacheWrite),uncached:metric(body.uncached),
        estimatedInput:metric(body.estimatedInput),maximum:metric(body.maximum),
        budgetState:['observe','unconfirmed','settled'].includes(body.budgetState)?body.budgetState:null,
        shapes:Object.fromEntries(['system','messages','tools','toolResults','toolHistory','toolCount',
          'historyTrimmed','historySaved','historyRestored']
          .map(k=>[k,metric(body.shapes?.[k])])),
        startedAt:metric(body.startedAt),firstContentAt:metric(body.firstContentAt),finishedAt:metric(body.finishedAt),
        output:metric(body.output),microCny:metric(body.microCny),ts:Date.now()};
      if (found) {
        for (const [field,value] of Object.entries(req)) {
          if (value!==null && value!=='') found[field]=value;
        }
      }
      else if (t.requests.length<32) t.requests.push(req);
      else return false;
    } else return false;
    return true;
  }
  list(chatId) {
    return [...this.turns.values()].reverse().filter(r=>r.chatId===chatId).slice(0,20)
      .map(({key,...record})=>record);
  }
}
