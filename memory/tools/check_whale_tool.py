"""Replay only real private review fixtures against an isolated database."""
from pathlib import Path
import sqlite3
import json

if not __debug__:
    raise RuntimeError('Assertions required')
src=sqlite3.connect('file:memory.db?mode=ro',uri=True)
src.execute("attach 'file:/root/whale-gateway/data/gateway.db?mode=ro' as g")
src.execute('pragma query_only=on')
from whale_tool import anchor, invoke, action, size
from quote_index import install_quotes
import memory_versions as v
directory=Path('/root/whale-memory-review')
rows=[x for name in ('trial','focused','events') for x in json.loads((directory/(name+'.json')).read_text())]
for r in rows:
 turn=src.execute("""select t.session_id,t.ts,t.mid from g.turn_injections t join g.messages m on m.chat_id=t.chat_id and m.message_id=t.mid where t.chat_id=? and m.seq>=? and m.is_bot=0 order by t.id desc limit 1""",(r['chat_id'],r['seq'])).fetchone()
 if turn and anchor(src,turn[0],turn[1]):break
else:raise ValueError('missing')
sid,now,expected=turn
print('anchor',bool(anchor(src,sid,now)),'matching samples',len(rows))
print('match',src.execute("select count(*) from memories where content=? and source=? and privacy=0 and is_active=1 and retired=0",(r['raw_text'],'chat:'+r['chat_id'])).fetchone()[0])

import tempfile
with tempfile.TemporaryDirectory() as temp:
 file=Path(temp)/'memory.db'
 db=sqlite3.connect(file.as_uri()+'?mode=rwc',uri=True)
 db.execute("attach 'file:/root/whale-gateway/data/gateway.db?mode=ro' as g")
 db.execute(src.execute("select sql from sqlite_master where name='memories'").fetchone()[0])
 rec=src.execute("select * from memories where id=?",(r['legacy'],)).fetchone()
 db.execute('insert into memories values('+','.join('?' for x in rec)+')',rec)
 db.commit()
 v.install(db)
 install_quotes(db)
 db.commit()
 mid=str(r['message_id'])
 def go(op,**kwargs):
  return invoke(db,sid,expected,dict(action=op,**kwargs),lambda *x:True,now)
 assert go('remember',mid=mid)=='ok'
 assert json.loads(go('quote',mid=mid))['text']==r['raw_text']
 for op in ('person','event'):
  assert json.loads(go(op,qq=str(r['user_id'])))[0]['mid']==mid
 assert not go('person',scope=r['chat_id'])
 assert not invoke(db,sid,expected,dict(action='quote',mid=mid),lambda *x:False,now)
 db.close()
 db=sqlite3.connect(file.as_uri()+'?mode=rw',uri=True)
 db.execute("attach 'file:/root/whale-gateway/data/gateway.db?mode=ro' as g")
 assert not go('quote',mid=mid)
 print('budget',db.execute('select used,calls from whale_tool_usage').fetchone())
 assert not anchor(src,sid,now+300001)
 print('reopen,scope,expiry: ok')
import group_delta as gd
ledger=sqlite3.connect((directory/'budget.db').as_uri()+'?mode=ro',uri=True)
for name,special in [('focused',False),('events',True)]:
 batchrows=json.loads((directory/(name+'.json')).read_text())
 key=gd.prepare(batchrows,special)[2]
 result=json.loads(ledger.execute("select result from spend where batch=?",(key,)).fetchone()[0])
 subset=dict(changes=[result['changes'][-1]])
 entry=gd.changes_for(batchrows,subset,special)[0]
 db=sqlite3.connect('file::memory:?mode=memory',uri=True)
 db.execute("attach 'file:/root/whale-gateway/data/gateway.db?mode=ro' as g")
 db.execute(src.execute("select sql from sqlite_master where name='memories'").fetchone()[0])
 for rr in batchrows:
  rec=src.execute("select * from memories where id=?",(rr['legacy'],)).fetchone()
  db.execute('insert into memories values('+','.join('?' for x in rec)+')',rec)
 db.commit()
 v.install(db)
 install_quotes(db)
 gd.commit_review(db,batchrows,subset,gd.digest([batchrows,subset,special,0]),0,special)
 ctx=(entry['chatId'],str(batchrows[-1]['message_id']),batchrows[-1]['seq'],entry['people'][0])
 reply=action(db,ctx,dict(action=entry['kind']),240,lambda *x:True)
 print(entry['kind'],'summary',bool(reply and 'summary' in json.loads(reply)[0]),'bytes',size(reply))
 db.close()
