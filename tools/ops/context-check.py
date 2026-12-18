"""Server-only replay of retained QQ history. No network and no model calls."""
from pathlib import Path
import sqlite3
import sys
import tempfile
import subprocess
import json
import os

root=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(root/'memory/tools'))
from whale_tool import action,anchor

def run(home):
    os.environ.pop('WHALE_QQ_HISTORY_HTTP',None)
    db=sqlite3.connect((home/'.dsh/memory/memory.db').as_uri()+'?mode=ro',uri=True)
    db.execute('ATTACH DATABASE ? AS g',((home/'whale-gateway/data/gateway.db').as_uri()+'?mode=ro',))
    db.execute('PRAGMA query_only=ON')
    checked=pages=0
    for sid,stamp in db.execute("""SELECT session_id,ts FROM g.turn_injections WHERE
      id IN (SELECT max(id) FROM g.turn_injections GROUP BY session_id) AND chat_id LIKE 'group:%'"""):
        ctx=anchor(db,sid,stamp)
        if not ctx:
            continue
        seen=set()
        offset=0
        for _ in range(2):
            args=dict(action='scroll',offset=offset)
            result=action(db,ctx,args,240,lambda *_: True)
            assert len(result.encode())<=240
            assert not action(db,ctx,args,240,lambda *_: False)
            if not result:
                break
            page=json.loads(result)
            for mid,actor,brief in page['rows']:
                assert mid not in seen
                seen.add(mid)
                match=db.execute("""SELECT raw_text FROM g.messages WHERE chat_id=? AND message_id=?
                 AND user_id=? AND seq<? AND is_bot=0 AND is_admin=0""",
                 (ctx[0],mid,actor,offset or ctx[2])).fetchone()
                assert match and match[0].startswith(brief)
            pages+=1
            offset=page['next']
            if not offset:break
        checked+=1
    print('anchors',checked,'pages',pages,flush=True)
    with tempfile.TemporaryDirectory(dir='/dev/shm') as folder:
        gate=Path(folder)/'replay.db'
        dest=sqlite3.connect(gate)
        db.backup(dest,name='g')
        dest.close()
        out=subprocess.run(['node','--input-type=module','-',str(gate)],input=JS,cwd=root,
                           capture_output=True,timeout=30,text=True)
        if out.returncode:
            import re
            print('node_failure',re.findall(r'\[eval1\]:(\d+)',out.stderr)[:3],
                  re.findall(r'\b[A-Za-z]+Error\b',out.stderr)[:1],flush=True)
            raise RuntimeError('replay failed')
        counts=json.loads(out.stdout)
        print('context',*[int(n) for n in counts])

JS="""
import {DatabaseSync} from 'node:sqlite'
import assert from 'node:assert/strict'
import {ConversationDay} from './bridge/src/conversation-day.mjs'
const db=new DatabaseSync(process.argv[2])
const engine=new ConversationDay({db})
const bot=db.prepare("select user_id from messages where is_bot=1 and user_id GLOB '[1-9]*' order by seq desc limit 1").get()?.user_id
assert.ok(bot)
let privateTurns=0,recovered=0,groups=0,empty=0,outbound=0
const chats=db.prepare('select distinct chat_id from messages').all()
for(const {chat_id} of chats){
  const items=db.prepare('select * from messages where chat_id=? order by seq desc limit 40').all(chat_id).reverse()
  const turn=db.prepare('select session_id from turn_injections where chat_id=? and session_id is not null order by id desc limit 1').get(chat_id)
  if(!turn?.session_id)continue
  const sid=turn.session_id
  for(const r of items){
    if(!r.is_bot)engine.note(bot,r)
  }
  const current=items.filter(r=>!r.is_bot&&r.message_id).at(-1)
  if(!current)continue
  const options={current,bot,sid,fresh:true,approved:[],delta:[],now:current.ts*1000}
  const first=engine.prepare(options)
  if(current.chat_type==='group'){
    groups++
    assert.equal(first.today.length,0)
    empty++
    for(const r of items){
      if(r.is_bot && /^-?\d+$/.test(r.message_id) && String(r.user_id)===String(bot))engine.note(bot,r,{},true)
    }
    const sent=engine.prepare(options)
    assert.ok(sent.today.every(x=>items.some(r=>r.seq===x.seq&&r.is_bot)))
    outbound+=sent.today.length
    continue
  }
  privateTurns++
  if(!first.today.length)continue
  recovered++
  assert.ok(first.today.every(r=>r.seq<current.seq))
  assert.ok(first.today.reduce((n,x)=>n+Buffer.byteLength(x.text)+1,0)<=640)
  assert.equal(engine.prepare({...options,now:(current.ts+86400)*1000}).today.length,0)
  engine.stage(sid,bot,current,sid,first.today.map(x=>x.seq))
  assert.deepEqual(engine.prepare(options).today,first.today)
  engine.ack(sid)
  const next=engine.prepare({...options,fresh:false})
  assert.ok(next.today.every(x=>!first.today.some(y=>x.seq===y.seq)))
}
console.log(JSON.stringify([privateTurns,recovered,groups,empty,outbound]))
db.close()
"""
if __name__=='__main__':
    run(Path.home())
