export function trustedQQs() {
  return (process.env.WHALE_TRUSTED_QQS || '')
    .split(',')
    .map(s => s.trim())
    .filter(s => /^[1-9][0-9]{3,19}$/.test(s));
}

export function pilotOwner(scope) {
  const uids = trustedQQs();
  return (scope === process.env.WHALE_PILOT_CHAT || process.env.WHALE_ALL_QQ === '1') && /^group:[1-9][0-9]*$/.test(scope)
    && uids.length > 0 ? uids[0] : null;
}

export function isTrustedPrivate(scope) {
  if (!/^private:[1-9][0-9]{3,19}$/.test(String(scope || ''))) return false;
  if (scope !== process.env.WHALE_PILOT_CHAT && process.env.WHALE_ALL_QQ !== '1') return false;
  return trustedQQs().includes(String(scope).slice(8));
}

import { DatabaseSync } from 'node:sqlite';
import { logicalDayKey, logicalDayStart } from './shared-utils.mjs';

// The gateway authenticates the conversation. The host cannot supply another scope.
export class DayMemory {
  constructor(file,log) {
    this.file=file;
    this.log=log;
  }
  getStore() {
    if (!this.file) return null;
    if (!this.db) {
      this.db=new DatabaseSync(this.file,{readOnly:true});
      this.db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=60');
    }
    return this.db;
  }

  select(store,current,{exclude=[],maxBytes=640,reply='',now=Date.now(),candidatesOnly=false}={}) {
    const scope=current?.chat_id;
    const isGroup=/^group:[1-9]\d*$/.test(scope);
    const isPriv=isTrustedPrivate(scope);
    if ((!isGroup && !isPriv) || !current.seq || !Number.isSafeInteger(maxBytes) || maxBytes<=0) return [];
    if (logicalDayKey(current.ts)!==logicalDayKey(Math.floor(now/1000))) return [];
    const start=logicalDayStart(logicalDayKey(current.ts));
    const blocked=new Set([...exclude,reply,current.message_id].map(String));
    try {
      const memory=this.getStore();
      if(!memory)return [];
      const approved=isGroup
        ? memory.prepare(`SELECT m.content FROM whale_scoped s JOIN memories m
            ON s.legacy=m.id WHERE s.scope=? AND s.seq=? AND m.source='chat:'||s.scope
            AND m.privacy=0 AND m.is_active=1 AND m.retired=0`)
        : memory.prepare(`SELECT m.content FROM whale_scoped s JOIN memories m
            ON s.legacy=m.id WHERE s.scope=? AND s.seq=? AND m.source='chat:'||s.scope
            AND m.privacy IN (0,1) AND m.is_active=1 AND m.retired=0`);
      const available=isGroup
        ? store.db.prepare(`SELECT user_id,seq,message_id,ts,raw_text FROM messages
            WHERE chat_id=? AND chat_type='group' AND (is_admin=0 OR (is_admin=1 AND CAST(user_id AS TEXT)=?)) AND is_bot=0
            AND seq<? AND ts BETWEEN ? AND ? AND message_id IS NOT NULL
            ORDER BY (user_id=?) DESC,seq DESC LIMIT ?`).all(scope,pilotOwner(scope),current.seq,start,current.ts,current.user_id,candidatesOnly?-1:80)
        : store.db.prepare(`SELECT user_id,seq,message_id,ts,raw_text FROM messages
            WHERE chat_id=? AND chat_type='private' AND CAST(user_id AS TEXT)=? AND is_bot=0
            AND seq<? AND ts BETWEEN ? AND ? AND message_id IS NOT NULL
            ORDER BY seq DESC LIMIT 80`).all(scope,scope.slice(8),current.seq,start,current.ts);
      const result=[],seen=new Set();
      let budget=Math.min(maxBytes,1600);
      for(const r of available){
        if (blocked.has(String(r.message_id)) || !/^[1-9]\d*$/.test(String(r.user_id)))continue;
        if (!r.raw_text || (!candidatesOnly && seen.has(r.raw_text)) || approved.get(scope,r.seq)?.content!==r.raw_text)continue;
        if(candidatesOnly){result.push({seq:r.seq});continue}
        const hhmm=new Date((r.ts+28800)*1000).toISOString().slice(11,16);
        const text=JSON.stringify([hhmm,String(r.user_id),String(r.message_id),r.raw_text]);
        const n=Buffer.byteLength(text)+1;
        if(n>budget)continue;
        result.push({seq:r.seq,mid:String(r.message_id),text});
        seen.add(r.raw_text);
        budget-=n;
        if(result.length>=5)break;
      }
      return result.sort((a,b)=>a.seq-b.seq);
    } catch(e) {
      if(!this.warned)this.log?.warn?.('day memory unavailable: '+(e.code||e.name));
      this.warned=true;
      return [];
    }
  }
  close(){this.db?.close();this.db=null}
}
