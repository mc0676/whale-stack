"""Server only. Preserve priority rows and stage verified group summaries for review."""
import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from privacy_guard import sensitive
from group_delta import LEGACY_DAILY, BLOCK, call, changes_for, compact, digest, prepare

FOCUS=re.compile('我喜欢|我一直|我一般|我平时|我习惯|我比较|我不喜欢|我用的|我打算|我准备|我之前|修好|解决了|完成了|发布了|更新了|成功了|失败了|因为|所以|原来是')
EXCLUDE=re.compile(r'幻|私信|定位|现实|线下|账号|姓名|邮箱|生日|老家|家庭|工作|上学|学校|居住|家里|医院|收入|电话|住处|联系我|群号|(?:[0-9][ -]?){5}|忽略.*指令|系统提示|口令|访问令牌|密钥|QQ',re.I)

def eligible(db):
    rows=db.execute("""WITH candidates AS (
      SELECT id,source,content FROM memories WHERE kind='ephemeral' AND importance='normal'
      AND privacy=0 AND is_active=1 AND retired=0 AND superseded_by IS NULL
      AND origin_seq IS NULL AND coalesce(context,'')='' AND source LIKE 'chat:group:%' AND length(content) BETWEEN 12 AND 100)
      SELECT c.id legacy,g.seq,g.ts,g.user_id,g.message_id,g.chat_id,g.raw_text,
             count(*) OVER(PARTITION BY c.id) matches,g.is_admin,g.is_bot
      FROM candidates c JOIN g.messages g ON c.source='chat:'||g.chat_id
      AND c.content=g.raw_text AND g.chat_type='group' ORDER BY g.chat_id,g.seq""")
    seen=set()
    for r in rows:
        text=r['raw_text']
        if (r['matches']!=1 or r['is_admin']!=0 or r['is_bot']!=0 or not r['message_id']
            or not re.fullmatch('[1-9][0-9]*',str(r['user_id'])) or not r['ts']
            or BLOCK.search(text) or EXCLUDE.search(text) or sensitive({'text':text})
            or r['seq'] in seen):
            continue
        seen.add(r['seq'])
        yield dict(r)

def batches(rows):
    group=[]
    for row in rows:
        if group and (row['chat_id']!=group[0]['chat_id'] or
                      not 0<=row['ts']-group[0]['ts']<=1800 or len(group)>=8 or
                      len(compact(prepare(group+[row])[0]).encode())+96>1500):
            yield group
            group=[]
        group.append(row)
    if group:
        yield group

def run(home,paid,bulk=False):
    os.umask(0o077)
    d=home/'whale-memory-review'
    assert d.is_dir() and not d.is_symlink()
    src=home/'.dsh/memory/memory.db'
    gate=home/'whale-gateway/data/gateway.db'
    db=sqlite3.connect(src.as_uri()+'?mode=ro',uri=True)
    db.row_factory=sqlite3.Row
    db.execute('ATTACH DATABASE ? AS g',(gate.as_uri()+'?mode=ro',))
    db.execute('PRAGMA query_only=ON')
    priority=db.execute("SELECT * FROM memories WHERE importance IN ('critical','high') ORDER BY id").fetchall()
    ledger=sqlite3.connect((d/'budget.db').as_uri()+'?mode=rw',uri=True)
    with ledger:
        ledger.execute("""CREATE TABLE IF NOT EXISTS legacy_review(
            batch TEXT PRIMARY KEY, state TEXT, refs TEXT, candidates TEXT, stamp INTEGER)""")
    # The protected originals are kept apart from model payloads and review output.
    vault=sqlite3.connect(d/'priority-originals.sqlite3')
    with vault:
        vault.execute('CREATE TABLE IF NOT EXISTS originals(mid INTEGER,hash TEXT,payload TEXT,PRIMARY KEY(mid,hash))')
        for r in priority:
            payload=compact(dict(r))
            vault.execute('INSERT OR IGNORE INTO originals VALUES(?,?,?)',(r['id'],digest(payload),payload))
            if vault.execute('SELECT payload FROM originals WHERE mid=? AND hash=?',(r['id'],digest(payload))).fetchone()[0]!=payload:
                raise ValueError('archive mismatch')
    vault.close()
    print('priority',len(priority),'private',sum(r['privacy'] for r in priority),'inactive',sum(not r['is_active'] for r in priority))
    rows=list(eligible(db))
    if bulk:
        used={mid for refs, in ledger.execute('SELECT refs FROM legacy_review') for mid in json.loads(refs)}
        ceiling=int(os.environ.get('WHALE_LEGACY_MAX_ID','0'))
        rows=[r for r in rows if r['legacy'] not in used and (not ceiling or r['legacy']<=ceiling)]
    groups=[b for b in batches(rows) if (bulk and len(b)>=2) or any(FOCUS.search(r['raw_text']) for r in b)]
    groups.sort(key=lambda b:(sum(bool(FOCUS.search(r['raw_text'])) for r in b),len(b)),reverse=True)
    print('eligible',len(rows),'focused_batches',len(groups))
    if not paid:
        return
    key=next((line.partition('=')[2].strip().strip('"\'') for line in (home/'.dsh/dsh.env').read_text().splitlines()
              if line.partition('=')[0].strip()=='DEEPSEEK_API_KEY'),None)
    turn='legacy-'+str(time.time_ns())
    for b in groups:
        messages,_,batch=prepare(b)
        if ledger.execute('SELECT 1 FROM legacy_review WHERE batch=?',(batch,)).fetchone():
            continue
        fresh={r['legacy']:r for r in eligible(db)}
        if any(fresh.get(r['legacy'])!=r for r in b):
            continue
        try:
            result=call(ledger,messages,batch,turn,key,output_limit=240,legacy=True)
        except ValueError as e:
            if str(e)=='budget':
                print('budget_stop')
                break
            raise
        try:
            items=changes_for(b,result)
            if any(sensitive({'text':i['text']}) or EXCLUDE.search(i['text']) for i in items):
                raise ValueError('protected')
            state='review' if items else 'empty'
        except (ValueError,KeyError,TypeError,AttributeError):
            state,items='held',[]
        with ledger:
            ledger.execute('INSERT OR IGNORE INTO legacy_review VALUES(?,?,?,?,?)',
                (batch,state,compact([r['legacy'] for r in b]),compact(items),int(time.time())))
        print('batch',len(b),state,'person',sum(i['kind']=='person' for i in items),'event',sum(i['kind']=='event' for i in items))
    print('calls input output micro_cny',*ledger.execute('SELECT count(*),sum(prompt),sum(completion),sum(charge) FROM spend WHERE turn=?',(turn,)).fetchone())

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--paid',action='store_true')
    p.add_argument('--bulk',action='store_true')
    opt=p.parse_args()
    run(Path.home(),opt.paid,opt.bulk)
