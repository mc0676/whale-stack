"""Run only on the server in an ephemeral source tree. Print counters only."""
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

root=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(root/'memory/tools'))
import formation

def idle_samples(gw):
    gaps=gw.execute("""WITH a AS (SELECT seq,chat_id,ts,message_id,is_bot,
           lag(ts) OVER(PARTITION BY chat_id ORDER BY seq) prev
           FROM messages WHERE chat_type='group')
        SELECT a.seq,a.chat_id,a.ts,a.prev,t.session_id,t.ts
        FROM a LEFT JOIN turn_injections t ON t.chat_id=a.chat_id AND t.mid=a.message_id
        WHERE a.ts-a.prev>=10800 AND (a.ts+28800)/86400=(a.prev+28800)/86400
          AND a.is_bot=0 AND a.message_id IS NOT NULL
        ORDER BY t.session_id IS NOT NULL DESC,a.ts DESC""").fetchall()
    for seq,scope,ts,prev,session,started in gaps:
        if session:
            earlier=gw.execute("""SELECT session_id FROM turn_injections WHERE chat_id=? AND ts<?
                AND ts>=? AND session_id IS NOT NULL ORDER BY ts DESC LIMIT 1""",
                (scope,started,((ts+28800)//86400*86400-28800)*1000)).fetchone()
            print('session_comparable',int(bool(earlier)),'changed',int(bool(earlier and earlier[0]!=session)),flush=True)
        rows=gw.execute("""SELECT seq,chat_id,chat_type,user_id,message_id,ts,raw_text,is_admin,is_bot
            FROM messages WHERE chat_id=? AND chat_type='group' AND seq<=?
              AND (ts+28800)/86400=(?+28800)/86400 AND message_id IS NOT NULL
              AND (seq=? OR (is_bot=0 AND is_admin=0)) ORDER BY seq DESC LIMIT 64""",
              (scope,seq,ts,seq)).fetchall()
        if len(rows)>1 and rows[0][0]==seq:
            print('idle_minutes',(ts-prev)//60,'turn',int(bool(session)),flush=True)
            yield rows

def run(work,sample=None):
    def readonly(name):
        c=sqlite3.connect(Path(name).resolve().as_uri()+'?mode=ro',uri=True,timeout=1)
        c.execute('pragma query_only=on')
        return c
    src=readonly(sys.argv[1])
    gw=readonly(sys.argv[2])
    mem=work/'memory.db'
    gate=work/'gateway.db'
    ledger=work/'queue.db'
    ledger.touch()
    dest=sqlite3.connect(mem)
    src.backup(dest)
    src.close()
    dest.close()
    rows=sample if sample is not None else gw.execute("""SELECT seq,chat_id,chat_type,user_id,message_id,ts,raw_text,is_admin,is_bot
        FROM messages WHERE chat_type='group' AND is_admin=0 AND is_bot=0 AND message_id IS NOT NULL
        AND chat_id=(SELECT chat_id FROM messages WHERE chat_type='group' AND chat_id LIKE 'group:%'
        AND is_admin=0 AND is_bot=0 GROUP BY chat_id,cast((ts+28800)/86400 AS INTEGER)
        ORDER BY count(*) DESC,max(seq) DESC LIMIT 1) ORDER BY seq DESC LIMIT 64""").fetchall()
    gw.close()
    assert len(rows)>1
    scope=rows[0][1]
    os.environ.update(WHALE_MEMORY_DB=str(mem),WHALE_GATEWAY_DB=str(gate),
                      WHALE_FORMATION_LEDGER=str(ledger),WHALE_FORMATION_GROUPS=scope,HOME=str(work))
    local=sqlite3.connect(gate)
    local.execute('CREATE TABLE messages(seq INTEGER PRIMARY KEY,chat_id,chat_type,user_id,message_id,ts,raw_text,is_admin,is_bot)')
    local.commit()
    db,q=formation.open_pair(mem)
    formation.enable(db,q,scope)
    local.executemany('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?)',rows)
    local.commit()
    local.close()
    n=formation.ingest_recent(db,q,scope)
    again=formation.ingest_recent(db,q,scope)
    protected=db.execute("""SELECT origin_seq FROM memories WHERE origin_chat=? AND privacy!=0""",
                         (scope,)).fetchall()
    for (seq,) in protected:
        assert not db.execute('SELECT 1 FROM whale_scoped WHERE scope=? AND seq=?',(scope,seq)).fetchone()
        assert not q.execute("SELECT 1 FROM formation_queue WHERE scope=? AND seq=? AND state!='excluded'",
                             (scope,seq)).fetchone()
    print('protected',len(protected),flush=True)
    print('sample',len(rows),'intake',n,'second',again,flush=True)
    if sample and not n and not again:
        db.close()
        q.close()
        return False
    assert n>0 and again==0
    def check(hidden=0):
        p=subprocess.run(['node','--input-type=module','-'],cwd=root,input=JS,text=True,
                         env=dict(os.environ,HIDDEN_SEQ=str(hidden)),capture_output=True,timeout=10)
        if p.returncode:
            raise RuntimeError('day check failed')
        return tuple(map(int,p.stdout.split()))
    count,seq=check()
    print('day',count,flush=True)
    if sample and not count:
        db.close()
        q.close()
        return False
    assert count>0
    if count>1:
        for col,val in [('privacy',1),('retired',1),('is_active',0)]:
            db.execute(f'UPDATE memories SET {col}=? WHERE id IN (SELECT legacy FROM whale_scoped WHERE scope=? AND seq=?)',(val,scope,seq))
            db.commit()
            assert check(seq)[0]>=count-1
            db.execute(f'UPDATE memories SET {col}=? WHERE id IN (SELECT legacy FROM whale_scoped WHERE scope=? AND seq=?)',(1-val,scope,seq))
            db.commit()
        assert check()==(count,seq)
        print('single_ok')
    db.execute('UPDATE memories SET privacy=1 WHERE id IN (SELECT legacy FROM whale_scoped WHERE scope=?)',(scope,))
    db.commit()
    assert check()[0]==0
    print('privacy_ok')
    db.close()
    q.close()
    return True

JS="""
import {DayMemory} from './bridge/src/day-memory.mjs'
import {DatabaseSync} from 'node:sqlite'
import assert from 'node:assert/strict'
const db=new DatabaseSync(process.env.WHALE_GATEWAY_DB,{readOnly:true})
const c=db.prepare('select * from messages order by seq desc limit 1').get()
const read=(extra={})=>{
  const d=new DayMemory(process.env.WHALE_MEMORY_DB)
  const result=d.select({db},c,{now:c.ts*1000,...extra})
  assert.ok(!d.warned)
  d.close()
  return result
}
const first=read()
assert.deepEqual(first,read())
assert.ok(first.reduce((n,x)=>n+Buffer.byteLength(x.text)+1,0)<=640)
assert.ok(first.every(r=>r.seq<c.seq))
assert.equal(read({now:(c.ts+86400)*1000}).length,0)
assert.equal(read({maxBytes:1}).length,0)
assert.ok(read({exclude:first.map(r=>r.mid)}).every(r=>!first.some(x=>x.mid===r.mid)))
assert.ok(first.every(x=>x.seq!==Number(process.env.HIDDEN_SEQ)))
console.log(first.length,first[0]?.seq??0)
db.close()
"""

if __name__=='__main__':
    if '--idle' in sys.argv:
        gateway=sqlite3.connect(Path(sys.argv[2]).resolve().as_uri()+'?mode=ro',uri=True)
        samples=list(idle_samples(gateway))
        gateway.close()
    else:
        samples=[None]
    passed=0
    for sample in samples:
        with tempfile.TemporaryDirectory(dir='/dev/shm',prefix='whale-smoke-') as folder:
            passed+=int(run(Path(folder),sample))
    print('tested',len(samples),'positive',passed,flush=True)
