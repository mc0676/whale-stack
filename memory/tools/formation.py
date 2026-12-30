"""Opt-in formation worker. Only explicit group scopes enter the new queue."""
import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import time

import conversation_batch as batches
from group_delta import memory_body, project_row, pilot_owner, trusted_qqs, BLOCK, authorized, compact, digest
import memory_versions as versions
import lifecycle
from memory_history import targets
from quote_index import install_quotes, index_reviewed, QuoteIndex
import bili_sync


def scopes():
    return {x for x in os.getenv('WHALE_FORMATION_GROUPS','').split(',')
            if re.fullmatch(r'group:[1-9][0-9]*',x)}


def private_scopes():
    if os.getenv('WHALE_ALL_QQ') != '1' and not os.getenv('WHALE_PILOT_CHAT'):
        return set()
    return {f'private:{q}' for q in trusted_qqs()}


def open_pair(memory_path):
    # The same private ledger is used for manual reviews and scheduled calls.
    src=sqlite3.connect(Path(memory_path).resolve().as_uri()+'?mode=rw',uri=True,timeout=8)
    src.row_factory=sqlite3.Row
    gateway=Path(os.environ['WHALE_GATEWAY_DB']).resolve()
    src.execute('ATTACH DATABASE ? AS g',(gateway.as_uri()+'?mode=ro',))
    path=Path(os.environ['WHALE_FORMATION_LEDGER']).resolve()
    if path in (gateway,Path(memory_path).resolve()):
        raise ValueError('ledger must be separate')
    db=sqlite3.connect(path.as_uri()+'?mode=rw',uri=True,timeout=8)
    batches.init_queue(db)
    db.execute('CREATE INDEX IF NOT EXISTS formation_pending ON formation_queue(scope,state,seq)')
    db.execute("""CREATE TABLE IF NOT EXISTS formation_start(scope TEXT PRIMARY KEY, first_seq INTEGER)""")
    db.execute("""CREATE TABLE IF NOT EXISTS formation_intake(scope TEXT PRIMARY KEY, next_seq INTEGER)""")
    return src,db


def enable(src,db,scope):
    """Start at the next real message. No implicit import of an existing inbox."""
    if scope not in scopes():
        raise PermissionError('scope')
    versions.install(src)
    install_quotes(src)
    with versions.writer(src):
        columns={r[1] for r in src.execute('PRAGMA table_info(memories)')}
        for col,datatype in [('origin_chat','TEXT'),('origin_seq','INTEGER'),('actor_qq','TEXT'),('actor_nick','TEXT')]:
            if col not in columns:
                src.execute(f'ALTER TABLE memories ADD COLUMN {col} {datatype}')
        src.execute("""CREATE TABLE IF NOT EXISTS whale_scoped(
            legacy INTEGER PRIMARY KEY,scope TEXT,seq INTEGER,UNIQUE(scope,seq))""")
        src.execute("""CREATE TRIGGER IF NOT EXISTS whale_scope_delete AFTER DELETE ON memories
            BEGIN DELETE FROM whale_scoped WHERE legacy=OLD.id;
            DELETE FROM whale_quote WHERE legacy=OLD.id; END""")
    lifecycle.install(src)
    with versions.writer(db):
        last=src.execute('SELECT coalesce(max(seq),0) FROM g.messages WHERE chat_id=?',(scope,)).fetchone()[0]
        db.execute('INSERT OR IGNORE INTO formation_start VALUES(?,?)',(scope,last+1))


def split_inbox(memory_path, items, meta):
    """Route only acknowledged inputs. Unresolved protected data never reaches the model."""
    selected=scopes()
    if not selected:
        return items,0
    src,db=open_pair(memory_path)
    keep=[]
    routed=0
    try:
        starts=dict(db.execute('SELECT scope,first_seq FROM formation_start'))
        for it in items:
            source=it.get('source','')
            scope=source[5:] if source.startswith('chat:') else ''
            if scope not in selected or scope not in starts:
                keep.append(it)
                continue
            info=meta(it)
            seq=int(info['seq'] or 0)
            if seq and seq<starts[scope]:
                keep.append(it)
                continue
            if not seq or info['chat_id']!=scope:
                raise ValueError('missing authenticated source')
            row=src.execute("""SELECT seq,ts,message_id,user_id,nick,chat_id,raw_text,is_admin,is_bot
                FROM g.messages WHERE chat_id=? AND seq=? AND chat_type='group'""",(scope,seq)).fetchone()
            if not row or str(row['user_id'])!=str(info['user_id']) or not row['message_id']:
                raise ValueError('unresolved sender')
            text=row['raw_text']
            if not text or text.strip()!=(it.get('text') or '').strip():
                raise ValueError('message projection mismatch')
            if db.execute('SELECT 1 FROM formation_queue WHERE scope=? AND seq=?',(scope,seq)).fetchone():
                continue
            # Explicitly keep protected and unrepresentable messages on the local-only path.
            body=memory_body(src,scope,text)
            protected=(not body or row['is_bot']!=0 or (row['is_admin']!=0 and not (row['is_admin']==1 and str(row['user_id'])==pilot_owner(scope))) or BLOCK.search(body)
                       or it.get('privacy') or (it.get('meta') or {}).get('privacy'))
            if protected:
                with versions.writer(db):
                    db.execute("INSERT OR IGNORE INTO formation_queue VALUES(?,?,?,?,0,'excluded',NULL)",
                               (scope,seq,str(row['message_id']),row['ts']))
                continue
            with versions.writer(src):
                previous=src.execute("""SELECT id,privacy,is_active,retired,content FROM memories
                    WHERE origin_chat=? AND origin_seq=? LIMIT 1""",(scope,seq)).fetchone()
                if previous:
                    if previous['content']!=text:
                        raise PermissionError('source changed')
                    legacy=previous['id']
                else:
                    mcols={r[1] for r in src.execute('PRAGMA table_info(memories)')}
                    actor_qq=str(row['user_id'])
                    actor_nick=str(row['nick'] or '').strip()[:24] if 'nick' in row.keys() else ''
                    if 'actor_qq' in mcols and 'actor_nick' in mcols:
                        legacy=src.execute("""INSERT INTO memories(content,kind,importance,created_at,source,
                            is_active,privacy,origin_seq,origin_chat,actor_qq,actor_nick) VALUES(?,'ephemeral','normal',
                            datetime(?,'unixepoch'),?,1,0,?,?,?,?)""",(text,row['ts'],source,seq,scope,actor_qq,actor_nick)).lastrowid
                    else:
                        legacy=src.execute("""INSERT INTO memories(content,kind,importance,created_at,source,
                            is_active,privacy,origin_seq,origin_chat) VALUES(?,'ephemeral','normal',
                            datetime(?,'unixepoch'),?,1,0,?,?)""",(text,row['ts'],source,seq,scope)).lastrowid
                # AFTER INSERT guards may have classified this row as private.
                public=src.execute("""SELECT 1 FROM memories WHERE id=? AND privacy=0
                    AND is_active=1 AND retired=0 AND source=?""",(legacy,source)).fetchone()
                if public:
                    src.execute('INSERT OR IGNORE INTO whale_scoped VALUES(?,?,?)',(legacy,scope,seq))
                    lifecycle.observe(src,row,legacy)
            if not public:
                with versions.writer(db):
                    db.execute("INSERT OR IGNORE INTO formation_queue VALUES(?,?,?,?,0,'excluded',NULL)",
                               (scope,seq,str(row['message_id']),row['ts']))
                continue
            candidate=project_row(src,dict(row,legacy=legacy))
            size=len(compact(batches.request([candidate],short=True)[0]).encode())+96
            if size>1500:
                with versions.writer(db):
                    db.execute("INSERT OR IGNORE INTO formation_queue VALUES(?,?,?,?,?,'oversize',NULL)",
                               (scope,seq,str(row['message_id']),row['ts'],legacy))
                continue
            routed+=batches.enqueue(db,src,[candidate])
    finally:
        src.close()
        db.close()
    return keep,routed


def ingest_recent(src,db,scope):
    """Local-only incremental intake. Start at explicit enablement, never scan older history."""
    enabled=db.execute('SELECT first_seq FROM formation_start WHERE scope=?',(scope,)).fetchone()
    if not enabled or scope not in scopes():
        raise PermissionError('scope disabled')
    marker=db.execute('SELECT next_seq FROM formation_intake WHERE scope=?',(scope,)).fetchone()
    first=marker[0] if marker else enabled[0]
    rows=src.execute("""SELECT seq,ts,message_id,user_id,raw_text FROM g.messages
        WHERE chat_id=? AND chat_type='group' AND seq>=? AND is_bot=0 AND (is_admin=0 OR (is_admin=1 AND CAST(user_id AS TEXT)=?))
        AND message_id IS NOT NULL ORDER BY seq LIMIT 64""",(scope,first,pilot_owner(scope))).fetchall()
    if not rows:
        return 0
    # Reuse the same exact-match, source and queue checks as the inbox path.
    import sys
    module_dir=str(Path(__file__).resolve().parents[1])
    if module_dir not in sys.path:
        sys.path.insert(0,module_dir)
    import memory_graph as graph
    items=[]
    for r in rows:
        text=r['raw_text']
        body=memory_body(src,scope,text)
        if (not body or not body.strip() or graph.is_noise(body) or graph.PRIVATE_RE.search(body)
            or BLOCK.search(body) or not str(r['user_id']).isdigit() or not r['message_id']):
            continue
        items.append(dict(source='chat:'+scope,text=text,meta=dict(
            chatId=scope,userId=str(r['user_id']),seq=r['seq'])))
    _,added=split_inbox(os.environ['WHALE_MEMORY_DB'],items,graph._meta_of)
    with versions.writer(db):
        db.execute("""INSERT INTO formation_intake VALUES(?,?) ON CONFLICT(scope)
           DO UPDATE SET next_seq=max(next_seq,excluded.next_seq)""",(scope,rows[-1]['seq']+1))
    return added


def ingest_private(src,db,scope):
    """Local-only incremental intake for trusted owner private chats (privacy=1, zero LLM)."""
    if scope not in private_scopes():
        raise PermissionError('private scope disabled')
    versions.install(src)
    install_quotes(src)
    with versions.writer(src):
        columns={r[1] for r in src.execute('PRAGMA table_info(memories)')}
        for col,datatype in [('origin_chat','TEXT'),('origin_seq','INTEGER'),('actor_qq','TEXT'),('actor_nick','TEXT')]:
            if col not in columns:
                src.execute(f'ALTER TABLE memories ADD COLUMN {col} {datatype}')
        src.execute("""CREATE TABLE IF NOT EXISTS whale_scoped(
            legacy INTEGER PRIMARY KEY,scope TEXT,seq INTEGER,UNIQUE(scope,seq))""")
    if not db.execute('SELECT 1 FROM formation_start WHERE scope=?',(scope,)).fetchone():
        today_start=(int(time.time())+14400)//86400*86400-14400
        first_today=src.execute(
            "SELECT min(seq) FROM g.messages WHERE chat_id=? AND chat_type='private' AND ts>=?",
            (scope,today_start)).fetchone()[0]
        if first_today is None:
            last=src.execute('SELECT coalesce(max(seq),0) FROM g.messages WHERE chat_id=?',(scope,)).fetchone()[0]
            first_today=last+1
        with versions.writer(db):
            db.execute('INSERT OR IGNORE INTO formation_start VALUES(?,?)',(scope,first_today))
    enabled=db.execute('SELECT first_seq FROM formation_start WHERE scope=?',(scope,)).fetchone()[0]
    marker=db.execute('SELECT next_seq FROM formation_intake WHERE scope=?',(scope,)).fetchone()
    first=marker[0] if marker else enabled
    owner=scope.split(':',1)[1]
    rows=src.execute("""SELECT seq,ts,message_id,user_id,raw_text FROM g.messages
        WHERE chat_id=? AND chat_type='private' AND seq>=? AND is_bot=0
        AND CAST(user_id AS TEXT)=? AND message_id IS NOT NULL ORDER BY seq LIMIT 128""",
        (scope,first,owner)).fetchall()
    if not rows:
        return 0
    import sys
    module_dir=str(Path(__file__).resolve().parents[1])
    if module_dir not in sys.path:
        sys.path.insert(0,module_dir)
    import memory_graph as graph
    added=0
    source='chat:'+scope
    with versions.writer(src):
        for r in rows:
            text=(r['raw_text'] or '').strip()
            if not text or graph.is_noise(text):
                continue
            previous=src.execute("""SELECT id FROM memories
                WHERE origin_chat=? AND origin_seq=? LIMIT 1""",(scope,r['seq'])).fetchone()
            if previous:
                legacy=previous['id']
            else:
                legacy=src.execute("""INSERT INTO memories(content,kind,importance,created_at,source,
                    is_active,privacy,origin_seq,origin_chat) VALUES(?,'ephemeral','normal',
                    datetime(?,'unixepoch'),?,1,1,?,?)""",
                    (r['raw_text'],r['ts'],source,r['seq'],scope)).lastrowid
                added+=1
            src.execute('INSERT OR IGNORE INTO whale_scoped VALUES(?,?,?)',(legacy,scope,r['seq']))
    with versions.writer(db):
        db.execute("""INSERT INTO formation_intake VALUES(?,?) ON CONFLICT(scope)
           DO UPDATE SET next_seq=max(next_seq,excluded.next_seq)""",(scope,rows[-1]['seq']+1))
    return added


def restore(src,db,batch):
    rows=[]
    for scope,seq,mid,ts,legacy in db.execute("""SELECT scope,seq,mid,stamp,legacy
            FROM formation_queue WHERE batch=? ORDER BY seq""",(batch,)):
        if scope not in scopes():
            raise PermissionError('scope')
        r=src.execute("""SELECT seq,ts,message_id,user_id,chat_id,raw_text,is_admin,is_bot
          FROM g.messages WHERE chat_id=? AND seq=? AND message_id=? AND ts=?""",(scope,seq,mid,ts)).fetchone()
        if not r:
            raise ValueError('source gone')
        rows.append(project_row(src,dict(r,legacy=legacy)))
    if not rows or len({r['chat_id'] for r in rows})!=1:
        raise ValueError('missing batch')
    batches.verify(src,rows)
    short=next((v for v in ('topics',True,False) if batches.request(rows,short=v)[2]==batch),None)
    if short is None:
        raise ValueError('evidence changed')
    receipt=db.execute('SELECT prompt,completion,charge,result FROM spend WHERE batch=?',(batch,)).fetchone()
    if not receipt or not receipt[3]:
        raise ValueError('unsettled')
    return rows,short,receipt


def commit(src,db,batch):
    """One source transaction; the receipt also recovers a crash before queue acknowledgement."""
    with versions.writer(db):
        state=db.execute('SELECT decision FROM formation_review WHERE batch=?',(batch,)).fetchone()
        if not state or state[0] not in ('review','committed'):
            raise ValueError('not ready')
        if state[0]=='committed':
            return 'committed'
        rows,short,receipt=restore(src,db,batch)
        scope=rows[0]['chat_id']
        changes,quotes=batches.validate(rows,json.loads(receipt[3]),short=short)
        if db.execute("""SELECT 1 FROM formation_queue WHERE scope=? AND seq<?
              AND state IN ('waiting','held','review')""",(scope,rows[0]['seq'])).fetchone():
            raise ValueError('earlier batch pending')
        with versions.writer(src):
            batches.verify(src,rows)
            if not src.execute('SELECT 1 FROM whale_batch WHERE scope=? AND batch=?',(scope,batch)).fetchone():
                after=src.execute('SELECT coalesce(max(through_seq),0) FROM whale_batch WHERE scope=?',
                                  (scope,)).fetchone()[0]
                if rows[0]['seq']<=after:
                    raise ValueError('stale batch')
                targets(src,scope,changes)
                versions.apply_delta(src,scope,batch,after,rows[-1]['seq'],changes,
                                     lambda s,e: authorized(src,s,e))
                def allowed(s,qq,mid,legacy):
                    return s==scope and any(str(r['user_id'])==qq and str(r['message_id'])==mid
                                            and r['legacy']==legacy for r in rows)
                for c in changes:
                    index_reviewed(src,scope,c['key'],c['expected']+1,allowed)
                idx=QuoteIndex(src,scope,allowed)
                for i in quotes:
                    r=rows[i-1]
                    idx.remember(r['legacy'],r['message_id'],'deepseek')
                ids={e['legacy'] for c in changes for e in c['evidence']} | {rows[i-1]['legacy'] for i in quotes}
                for legacy in ids:
                    src.execute("""UPDATE memories SET kind='note' WHERE id=? AND kind='ephemeral'
                                AND privacy=0 AND is_active=1 AND retired=0""",(legacy,))
        db.execute("UPDATE formation_review SET decision='committed' WHERE batch=?",(batch,))
        db.execute("UPDATE formation_queue SET state='committed' WHERE batch=?",(batch,))
    return 'committed'


def recover_cached(src,db,scope,now):
    """Recover a crash between preflight/settlement and review without repeating an uncertain call."""
    with versions.writer(db):
        pending=db.execute("SELECT DISTINCT batch FROM formation_queue WHERE scope=? AND state='held'",
                           (scope,)).fetchall()
        if not pending:
            return None
        recovered=False
        for (batch,) in pending:
            claim=db.execute('SELECT started FROM formation_claim WHERE batch=?',(batch,)).fetchone()
            if claim and now-claim[0]<300:
                return 'held'
            has_spend=db.execute("SELECT 1 FROM sqlite_master WHERE name='spend'").fetchone()
            receipt=db.execute('SELECT result FROM spend WHERE batch=?',(batch,)).fetchone() if has_spend else None
            if not receipt or not receipt[0]:
                if has_spend:
                    db.execute('DELETE FROM spend WHERE batch=? AND (result IS NULL OR result="")',(batch,))
                db.execute("UPDATE formation_queue SET state='waiting',batch=NULL WHERE batch=? AND state='held'",(batch,))
                db.execute('DELETE FROM formation_claim WHERE batch=?',(batch,))
                recovered=True
                continue
            try:
                rows,short,record=restore(src,db,batch)
            except ValueError:
                db.execute("UPDATE formation_queue SET state='expired' WHERE batch=? AND state='held'",(batch,))
                db.execute('DELETE FROM formation_claim WHERE batch=?',(batch,))
                recovered=True
                continue
            try:
                changes,quotes=batches.validate(rows,json.loads(record[3]),short=short)
            except (ValueError,KeyError,TypeError,IndexError,PermissionError):
                db.execute('INSERT OR IGNORE INTO formation_review VALUES(?,?,?)',(batch,'ignored',now))
                db.execute("UPDATE formation_queue SET state='ignored' WHERE batch=? AND state='held'",(batch,))
                db.execute('DELETE FROM formation_claim WHERE batch=?',(batch,))
                recovered=True
                continue
            state='review' if changes or quotes else 'ignored'
            db.execute('INSERT OR IGNORE INTO formation_review VALUES(?,?,?)',(batch,state,now))
            db.execute("UPDATE formation_queue SET state=? WHERE batch=? AND state='held'",(state,batch))
            db.execute('DELETE FROM formation_claim WHERE batch=?',(batch,))
            recovered=True
        return 'recovered' if recovered else None


def tick(src,db,scope,key,now,auto=False):
    if scope not in scopes() or not db.execute('SELECT 1 FROM formation_start WHERE scope=?',(scope,)).fetchone():
        raise PermissionError('not enabled')
    lifecycle.sweep(src,db,scope,now,int(os.environ.get('WHALE_POOL_DAYS','7')),allow_retire=os.getenv('WHALE_AUTO_RETIRE')=='1')
    recovered=recover_cached(src,db,scope,now)
    if recovered:
        return recovered
    pending=db.execute("""SELECT batch FROM formation_queue WHERE scope=? AND state='review'
                          ORDER BY seq LIMIT 1""",(scope,)).fetchone()
    if pending:
        return commit(src,db,pending[0]) if auto else 'review'
    if not key:
        return 'missing_key'
    try:
        turn=('formation-cycle-'+str(now//600) if os.getenv('WHALE_FORMATION_CALENDAR')=='1'
              else 'formation-'+str(now//3600))
        result=batches.advance(db,src,scope,now,turn,key,short='topics',production=True)
    except (ValueError,KeyError,TypeError,PermissionError,RuntimeError,OSError) as error:
        held=db.execute("SELECT batch FROM formation_queue WHERE scope=? AND state='held' LIMIT 1",(scope,)).fetchone()
        if not held:
            return 'source_blocked'
        if str(error) in ('budget','budget requests'):
            with versions.writer(db):
                db.execute("UPDATE formation_queue SET state='waiting',batch=NULL WHERE batch=? AND state='held'",(held[0],))
                db.execute('DELETE FROM formation_claim WHERE batch=?',(held[0],))
            return 'budget'
        return 'held'
    if result=='review' and auto:
        first=db.execute("SELECT batch FROM formation_queue WHERE scope=? AND state='review' ORDER BY seq LIMIT 1",
                         (scope,)).fetchone()
        return commit(src,db,first[0])
    return result


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('action',choices=['enable','ingest','cycle','tick','status','approve','reject','export'])
    parser.add_argument('--batch')
    parser.add_argument('--output')
    args=parser.parse_args()
    os.umask(0o077)
    if args.action=='enable':
        ledger=Path(os.environ['WHALE_FORMATION_LEDGER'])
        if not ledger.exists():
            ledger.touch(mode=0o600,exist_ok=False)
    src,db=open_pair(os.environ['WHALE_MEMORY_DB'])
    if args.action=='status':
        print(dict(db.execute('SELECT state,count(*) FROM formation_queue GROUP BY state')))
        print([r[0] for r in db.execute("SELECT batch FROM formation_review WHERE decision='review' LIMIT 10")])
        print([r[0] for r in db.execute("SELECT DISTINCT batch FROM formation_queue WHERE state='held' LIMIT 10")])
    elif args.action=='enable':
        for scope in scopes():
            enable(src,db,scope)
    elif args.action in ('ingest','cycle'):
        if args.action=='cycle':
            if not (os.getenv('WHALE_BUDGET_DB') and os.getenv('WHALE_BUDGET_POLICY')):
                raise RuntimeError('A cumulative budget is required')
            for scope in sorted(scopes()):
                if not db.execute('SELECT 1 FROM formation_start WHERE scope=?',(scope,)).fetchone():
                    enable(src,db,scope)
        for scope in sorted(scopes()):
            print('new',ingest_recent(src,db,scope))
            # The minute timer only moves resolved records. No model calls or retirement.
            now=int(time.time())
            db.execute('CREATE TABLE IF NOT EXISTS formation_rollover(scope TEXT PRIMARY KEY, hour INTEGER)')
            if not db.execute('SELECT 1 FROM formation_rollover WHERE scope=? AND hour>=?',
                              (scope,now//3600)).fetchone():
                print('rollover',lifecycle.sweep(src,db,scope,now,allow_retire=False))
                with versions.writer(db):
                    db.execute('INSERT OR REPLACE INTO formation_rollover VALUES(?,?)',(scope,now//3600))
        for pscope in sorted(private_scopes()):
            print('private',pscope,ingest_private(src,db,pscope))
        print('bili',bili_sync.sync_bili(src))
        if args.action=='cycle':
            key=next((l.split('=',1)[1].strip().strip(chr(34)+chr(39))
                      for l in (Path.home()/'.dsh/dsh.env').read_text().splitlines()
                      if l.startswith('DEEPSEEK_API_KEY=')),None)
            if not key:
                raise RuntimeError('No DeepSeek credential configured')
            # Bind every group in this activation to one turn, including across a clock boundary.
            cycle_at=int(time.time())
            groups=sorted(scopes())
            offset=(cycle_at//600)%max(1,len(groups))
            for scope in groups[offset:]+groups[:offset]:
                try:
                    outcome=tick(src,db,scope,key,cycle_at,os.getenv('WHALE_FORMATION_MODE')=='auto')
                except Exception as exc:
                    print('formation error',type(exc).__name__)
                    break
                print('formation',outcome)
                if outcome not in ('empty','waiting','held','review'):
                    break
    elif args.action=='tick':
        now=int(time.time())
        for scope in sorted(scopes()):
            print(tick(src,db,scope,os.environ.get('DEEPSEEK_API_KEY'),now,
                       os.environ.get('WHALE_FORMATION_MODE')=='auto'))
    elif args.action=='approve':
        print(commit(src,db,args.batch))
    elif args.action=='reject':
        with versions.writer(db):
            db.execute("UPDATE formation_queue SET state='rejected' WHERE batch=? AND state IN ('review','held')",(args.batch,))
            db.execute("UPDATE formation_review SET decision='rejected' WHERE batch=? AND decision='review'",(args.batch,))
    elif args.action=='export':
        rows,short,receipt=restore(src,db,args.batch)
        with Path(args.output).open('x',encoding='utf8') as f:
            f.write(batches.comparison(rows,receipt,short=short))
