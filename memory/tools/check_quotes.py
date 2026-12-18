"""Read-only smoke test on the private review fixture; never print messages."""
import json
import sqlite3
import sys
from pathlib import Path
from quote_index import QuoteIndex, install_quotes

if not __debug__:
    raise RuntimeError('Assertions required')
src=sqlite3.connect('file:memory.db?mode=ro',uri=True)
src.execute("attach 'file:/root/whale-gateway/data/gateway.db?mode=ro' as g")
src.execute('pragma query_only=on')
directory=Path(sys.argv[1])
rows=[x for name in ('trial','focused','events') for x in json.loads((directory/(name+'.json')).read_text())]
db=sqlite3.connect(':memory:')
install_quotes(db)
install_quotes(db)
count=lambda text:len(text.encode())
ok=0
for r in rows:
 scope=r['chat_id']
 mid=str(r['message_id'])
 q=QuoteIndex(db,scope,lambda *args:True,rehearsal=src)
 assert q.remember(r['legacy'],mid)==1
 assert q.remember(r['legacy'],mid)==0
 assert not q.fetch(mid,r['seq'],240,count)
 v=q.fetch(mid,r['seq']+1,240,count)
 if v:
  assert json.loads(v)['text']==r['raw_text']
  assert q.fetch(mid,r['seq']+1,count(v)-1,count) is None
  ok+=1
 assert not QuoteIndex(db,scope,lambda *args:False,rehearsal=src).fetch(mid,r['seq']+1,240,count)
 hits=q.related(r['user_id'],r['seq']+1,phrase=r['raw_text'])
 assert all('text' not in x for x in hits) and any(x['mid']==mid for x in hits)
print('verified',len(rows),'exact',ok,'long',len(rows)-ok)
pages=0
for r in rows:
 scope=r['chat_id']
 mid=str(r['message_id'])
 q=QuoteIndex(db,scope,lambda *args:True,rehearsal=src)
 offset=0
 parts=[]
 while offset is not None:
  v=q.page(mid,r['seq']+1,136,count,offset)
  assert v and count(v)<=136
  data=json.loads(v)
  assert data['offset']==offset
  offset=data['next']
  parts.append(data['text'])
  pages+=1
 assert ''.join(parts)==r['raw_text']
 assert not q.page(mid,r['seq']+1,1,count)
 assert not q.page(mid,r['seq']+1,240,None)
 db.execute("update whale_quote set fingerprint='' where scope=? and mid=?",(scope,mid))
 assert not q.page(mid,r['seq']+1,240,count)
print('pages',pages,'exact reconstruction',len(rows))
