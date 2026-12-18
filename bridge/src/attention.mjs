// One local decision per inbound group message. No network, chat text or user names retained.
export class Attention {
  constructor(db) {
    this.groups = new Map();
    this.db=db;
    db?.exec?.(`CREATE TABLE IF NOT EXISTS whale_interest(
      chat TEXT, topic TEXT, score REAL, updated INTEGER,PRIMARY KEY(chat,topic))`);
  }

  weight(chat,topic,now) {
    if(!topic||!this.db?.prepare)return 0;
    const r=this.db.prepare('SELECT score,updated FROM whale_interest WHERE chat=? AND topic=?').get(chat,topic);
    return r?r.score * 2 ** (-Math.max(0,now-r.updated)/604800000):0;
  }

  adjust(chat,topic,now,delta) {
    if(!topic || topic==='anchor' || !this.db?.prepare)return;
    const score=Math.min(3,Math.max(-3,this.weight(chat,topic,now)+delta));
    this.db.prepare('INSERT OR REPLACE INTO whale_interest VALUES(?,?,?,?)').run(chat,topic,score,now);
  }

  feedback(chat,now,mid) {
    const f=this.groups.get(chat)?.focus;
    if(!f || !mid || f.candidate!==mid || f.rewarded || now-f.last>90000)return;
    this.adjust(chat,f.topic,now,0.5);
    f.rewarded=true;
  }

  lastOtherTs(chatId, anchorQQs = [], skipUserIds = [], now = Date.now(), excludeMid = '') {
    if (!this.db?.prepare) return 0;
    try {
      const exclude = [...new Set([...(anchorQQs || []), ...(skipUserIds || [])].map(String).filter(Boolean))];
      const notIn = exclude.length ? `AND CAST(user_id AS TEXT) NOT IN (${exclude.map(() => '?').join(',')})` : '';
      const row = this.db.prepare(
        `SELECT ts FROM messages WHERE chat_id=? AND is_bot=0 ${notIn} AND CAST(message_id AS TEXT)!=? AND ts<=? ORDER BY seq DESC LIMIT 1`
      ).get(chatId, ...exclude, String(excludeMid ?? ''), Math.floor(now / 1000) + 1);
      const raw = Number(row?.ts || 0);
      if (!(raw > 0)) return 0;
      return raw > 1e12 ? raw : raw * 1000;
    } catch {
      return 0;
    }
  }

  observe({ chatId, userId, mid, replyId, text, now, trigger, canJoin, cfg }) {
    if (!cfg?.enabled || !canJoin || trigger.wakeSkipped) {
      if (!canJoin) this.groups.delete(chatId);
      return trigger;
    }
    const idle = Math.max(1000, cfg.idleMs ?? 90000);
    const cooldown = Math.max(1000, cfg.cooldownMs ?? 180000);
    const maxWindow = Math.max(idle, cfg.maxWindowMs ?? 300000);
    const anchorWindowMs = Math.max(1000, cfg.anchorWindowMs ?? 180000);
    const limit = Math.max(0, cfg.hourlyLimit ?? 2);
    const key = String(userId);
    const state = this.groups.get(chatId) ?? {
      focus:null, recent:[], muted:new Map(), seen:new Set(), lastOtherAt:undefined
    };
    this.groups.set(chatId,state);
    if (this.groups.size>256) this.groups.delete(this.groups.keys().next().value);
    if (!mid || state.seen.has(String(mid))) return trigger;
    state.seen.add(String(mid));
    if (state.seen.size>64) state.seen.delete(state.seen.values().next().value);
    state.recent=state.recent.filter(t=>now-t<3600000);
    for (const [topic,until] of state.muted) if (now>=until) state.muted.delete(topic);
    if (state.lastOtherAt === undefined) {
      state.lastOtherAt = this.lastOtherTs(chatId, cfg.anchorQQs, cfg.skipUserIds, now, mid);
    }
    if (state.focus) {
      const focusIdle = (state.focus.topic === 'anchor' && !state.focus.joined) ? anchorWindowMs : idle;
      const expiry = Math.min(state.focus.last + focusIdle, state.focus.start + Math.max(maxWindow, focusIdle));
      if (now >= expiry) this.release(state, state.focus.joined ? expiry + cooldown : 0, now);
    }
    const anchor=(cfg.anchorQQs ?? []).some(id=>String(id)===key);
    const hasRecentOther = state.lastOtherAt > 0 && (now - state.lastOtherAt) <= anchorWindowMs;
    const waitingAnchor = !anchor && state.focus?.topic === 'anchor' && !state.focus.joined;
    if (!anchor) state.lastOtherAt = now;
    const words=String(text ?? '').toLowerCase();
    for (const [id,until] of state.mutedIds ?? []) if (now>=until) state.mutedIds.delete(id);
    const matches=(cfg.topics ?? []).filter(t=>typeof t==='string' && t.trim() && words.includes(t.toLowerCase()));
    const topic=matches.sort((a,b)=>this.weight(chatId,b,now)-this.weight(chatId,a,now))[0];
    const thread=replyId!=null && state.focus?.ids.has(String(replyId));
    const direct=trigger.triggered && !trigger.randomPoke;
    const target = waitingAnchor
      ? 'anchor'
      : (anchor && !hasRecentOther)
        ? 'anchor'
        : (topic || (thread ? state.focus.topic : (anchor ? 'anchor' : '')));
    const muted=state.muted.has(target) || state.mutedIds?.has(String(replyId))===true;
    const eligible=target && !muted;
    let propose=false;
    let anchorReady=false;
    if (eligible) {
      if (!state.focus || state.focus.topic!==target) {
        state.focus={topic:target,start:now,last:now,ids:new Set(),authors:new Set(),count:0,joined:false};
      }
      const f=state.focus;
      f.last=now;
      f.count++;
      f.ids.add(String(mid));
      if (f.ids.size>32) f.ids.delete(f.ids.values().next().value);
      if (f.authors.size<32) f.authors.add(key);
      const weight=this.weight(chatId,target,now);
      const sustained=f.count>=(weight>=1?1:weight<=-1?4:2) && (f.authors.size>=2 || thread || weight>=1);
      anchorReady = (anchor && hasRecentOther) || waitingAnchor;
      const soloAnchorBlocked = anchor && !hasRecentOther && f.authors.size < 2;
      propose=!direct && !f.joined && (anchorReady || (sustained && !soloAnchorBlocked))
        && state.recent.length<limit && (!state.recent.length || now-state.recent.at(-1)>=cooldown);
      if (direct || propose) f.joined=true;
      if (propose) state.recent.push(now);
      if (propose && cfg.shadow===false) f.candidate=String(mid);
    }
    state.lastDecision={at:now,anchor,thread:Boolean(thread),focused:Boolean(state.focus),muted,
      anchorReady:Boolean(anchorReady),waitingAnchor:Boolean(waitingAnchor),
      proposed:propose,shadow:cfg.shadow!==false};
    if (cfg.shadow!==false || direct) return trigger;
    if (propose) return {...trigger,triggered:true,randomPoke:false,reason:'attention',flags:['attention']};
    if (trigger.randomPoke && (muted || cfg.replaceRandom===true))
      return {triggered:false,explicitMention:false,randomPoke:false,flags:[]};
    return trigger;
  }

  release(state,until,now) {
    if(until>now){
      state.muted.set(state.focus.topic,until);
      state.mutedIds ??= new Map();
      for (const id of state.focus.ids) state.mutedIds.set(id,until);
      while (state.mutedIds.size>128) state.mutedIds.delete(state.mutedIds.keys().next().value);
    }
    state.focus=null;
  }

  leave(chatId,now,cooldownMs=180000) {
    const state=this.groups.get(chatId);
    if (!state?.focus) return false;
    const until=now+Math.max(1000,Number(cooldownMs)||180000);
    this.adjust(chatId,state.focus.topic,now,-1);
    this.release(state,until,now);
    return true;
  }
}
