"""Scoped history and operator actions. Only evidence still visible in the source can be returned."""
import json
import os
import re
import sqlite3
import sys
import time
from pathlib import Path
import memory_versions as versions
import read_stats
from verified_evidence import enable_sources, sources
from group_delta import memory_body, pilot_owner, BLOCK, authorized, compact, digest


def targets(db,scope,changes):
    seen=set()
    for c in changes:
        topic=c.get('topic','')
        if c['kind']=='person':
            suffix=('facet',topic) if topic else ('source',[e['mid'] for e in c['evidence']])
            key='person:'+digest([c['people'][0],suffix])
        else:
            key=c['key']
        if key in seen:
            raise ValueError('conflicting change in same batch')
        seen.add(key)
        head=versions.latest(db,scope,key)
        if head and (not head[3] or not topic or c['kind']!='person'):
            raise ValueError('manual resolution required')
        if head:
            prior=json.loads(head[2])
            if prior.get('manual') or not safe(db,scope,prior):
                raise ValueError('protected profile')
        c['key']=key
        c['expected']=head[0] if head else 0


def resolve_nick(db,scope,qq,cache=None):
    key=(str(scope),str(qq))
    if cache is not None and key in cache:
        return cache[key]
    nick=''
    try:
        row=db.execute(
            f"SELECT nick FROM {sources(db)} WHERE chat_id=? AND CAST(user_id AS TEXT)=? AND nick IS NOT NULL AND trim(nick)<>'' ORDER BY seq DESC LIMIT 1",
            key,
        ).fetchone()
        if row and row[0]:
            cand=str(row[0]).strip().replace('\n',' ').replace('\r',' ')[:24]
            if cand and not BLOCK.search(cand):
                nick=cand
    except sqlite3.Error:
        nick=''
    if cache is not None:
        cache[key]=nick
    return nick


def format_actor_label(db,scope,qq,nick_cache=None):
    q=str(qq or '').strip()
    if not q:
        return ''
    nick=resolve_nick(db,scope,q,nick_cache)
    return f"{nick}({q})" if nick else q


def build_alias_map(evidence):
    mapping={}
    for e in evidence or ():
        if not isinstance(e,dict):
            continue
        who=str(e.get('who') or '').strip()
        qq=str(e.get('qq') or '').strip()
        if re.fullmatch(r'P\d+',who) and qq:
            mapping[who]=qq
    return mapping


def resolve_aliases(db,scope,text,evidence,*,anonymize_map=None,nick_cache=None):
    out=str(text or '')
    mapping=build_alias_map(evidence)
    if not mapping or not out:
        return out
    for alias in sorted(mapping,key=len,reverse=True):
        qq=mapping[alias]
        repl=(str(anonymize_map[qq]) if (anonymize_map is not None and qq in anonymize_map)
              else format_actor_label(db,scope,qq,nick_cache))
        if repl:
            out=re.sub(r'(?<![a-zA-Z0-9])'+re.escape(alias)+r'(?!\d)',repl,out)
    return out


def safe(db,scope,item):
    if not item.get('evidence'):
        return False
    for e in item['evidence']:
        if not authorized(db,scope,e):
            return False
        row=db.execute(f'SELECT is_admin,raw_text,user_id FROM {sources(db)} WHERE chat_id=? AND seq=?',(scope,e['seq'])).fetchone()
        if not row or (row[0]!=0 and not (row[0]==1 and str(row[2])==pilot_owner(scope))) or BLOCK.search(memory_body(db,scope,row[1]) or '@'):
            return False
    return True


def graph_counts(db, evidence, columns):
    """Only called after safe() authorizes every source within this read transaction."""
    ids = sorted({int(e['legacy']) for e in evidence})
    if not ids:
        return {}
    available = {k: col for k, col in [('hitsRetrieved','hits_retrieved'),
                 ('hitsInjected','hits_injected'), ('hitsUsed','hits_used')] if col in columns}
    if not available:
        return {}
    sums = ','.join(f'CASE WHEN count({col})=count(*) THEN sum({col}) END'
                    for col in available.values())
    row = db.execute(f"SELECT count(*),{sums} FROM memories WHERE id IN ({','.join('?' for _ in ids)})",ids).fetchone()
    return dict(zip(available,row[1:])) if row[0] == len(ids) else {}


def timeline(db,scope,person='',topic='',key='',before=0,limit=10,kind='',versions_mode=False,visible=None,graph=False):
    if not re.fullmatch(r'group:[1-9][0-9]*',scope) or not 1<=limit<=(2000 if graph else 30):
        raise ValueError('invalid selection')
    if not key and versions_mode:
        raise ValueError('version selection requires key')
    sql="""SELECT rowid,key,version,kind,payload,active,recorded_at FROM whale_revision r
        WHERE scope=? AND (?='' OR key=?) AND (?='' OR kind=?)
        AND (? OR (active=1 AND NOT EXISTS (SELECT 1 FROM whale_revision n
          WHERE n.scope=r.scope AND n.key=r.key AND n.version>r.version)))
        ORDER BY """
    sql+=("r.version DESC" if versions_mode else
          """(SELECT MAX(CAST(json_extract(e.value,'$.ts') AS INTEGER))
              FROM json_each(r.payload,'$.evidence') e) DESC, r.rowid DESC""")
    seeking=bool(before)
    count=0
    entries=[]
    columns = {r[1] for r in db.execute('PRAGMA table_info(memories)')} if graph else set()
    usage=graph and db.execute("SELECT 1 FROM sqlite_master WHERE name='whale_read_stats'").fetchone()
    more=False
    nick_cache={}
    for ident,k,v,t,payload,active,stamp in db.execute(sql,(scope,key,key,kind,kind,versions_mode)):
        item=json.loads(payload)
        if person and person not in item['people']:
            continue
        label=item.get('topic','')
        if topic and topic.casefold() not in (label+' '+item['text']).casefold():
            continue
        if not safe(db,scope,item) or (visible is not None and not visible(item['evidence'])):
            continue
        count+=1
        if seeking:
            seeking=ident!=before
            continue
        if len(entries)>=limit:
            more=True
            continue
        if graph:
            counts=graph_counts(db,item['evidence'],columns)
            if usage:
                refs=[read_stats.version_ref(scope,k,v)]+['m:'+str(i) for i in {e['legacy'] for e in item['evidence']}]
                reads,used,last=db.execute("SELECT sum(returned),sum(used),max(last_used) FROM whale_read_stats WHERE ref IN ("+','.join('?' for _ in refs)+")",refs).fetchone()
                counts['toolReads']=reads or 0
                counts['toolUsed']=used or 0
                counts['lastUsedAt']=last*1000 if last else None
                counts['hitsUsed']=(counts.get('hitsUsed') or 0)+(used or 0)
            entries.append(dict(kind=t,version=v,active=bool(active),topic=label,
                                text=item['text'],people=item['people'],stamp=stamp,
                                aliases=build_alias_map(item['evidence']),
                                **counts))
            continue
        evidence=item['evidence']
        resolved_text=resolve_aliases(db,scope,item['text'],evidence,nick_cache=nick_cache)
        entries.append(dict(id=ident,key=k,version=v,kind=t,active=bool(active),topic=label,
                            text=resolved_text,people=item['people'],stamp=stamp,manual=item.get('manual',False),
                            occurred=max(e['ts'] for e in evidence),
                            refs=[dict(mid=e['mid'],qq=e['qq'],alias=e['who'],
                                       nick=resolve_nick(db,scope,e['qq'],nick_cache)) for e in evidence]))
    return dict(total=count,entries=entries,next=entries[-1]['id'] if more and not graph else None)


def edit(db,scope,key,expected,op,text=''):
    with versions.writer(db):
        head=versions.latest(db,scope,key)
        if not head or head[0]!=expected or not safe(db,scope,json.loads(head[2])):
            raise ValueError('version or visibility changed')
        if op=='undo':
            previous=db.execute('SELECT payload FROM whale_revision WHERE scope=? AND key=? AND version=?',
                                (scope,key,expected-1)).fetchone()
            if previous and not safe(db,scope,json.loads(previous[0])):
                raise ValueError('previous evidence revoked')
            versions.revert(db,scope,key,expected)
        elif op in ('edit','retire'):
            item=json.loads(head[2])
            if not head[3]:
                raise ValueError('inactive')
            if op=='edit':
                if not isinstance(text,str) or not 1<=len(text.strip())<=240 or BLOCK.search(text):
                    raise ValueError('invalid text')
                item['text']=text.strip()
            item['manual']=True
            db.execute('INSERT INTO whale_revision(scope,key,version,batch,kind,payload,active) VALUES(?,?,?,?,?,?,?)',
                       (scope,key,expected+1,'operator:'+op,head[1],compact(item),op=='edit'))
        else:
            raise ValueError('unknown operation')
    return {'ok':True,'version':expected+1}


if __name__=='__main__':
    args=json.load(sys.stdin)
    scope=args['chatId']
    if not re.fullmatch(r'group:[1-9][0-9]*',scope):
        raise ValueError('group required')
    op=args.get('action','list')
    file=Path(os.environ['WHALE_MEMORY_DB']).resolve()
    mode='ro' if op=='list' else 'rw'
    db=sqlite3.connect(file.as_uri()+'?mode='+mode,uri=True,timeout=2)
    db.execute('ATTACH DATABASE ? AS g',(Path(os.environ['WHALE_GATEWAY_DB']).resolve().as_uri()+'?mode=ro',))
    if op=='list':
        enable_sources(db)
    if op=='list' and args.get('graph') is True:
        db.execute('BEGIN')
        result=timeline(db,scope,limit=2000,graph=True)
    elif op=='list':
        key=args.get('key','')
        result=timeline(db,scope,str(args.get('person','')),str(args.get('topic',''))[:80],
                        key,int(args.get('before',0)),versions_mode=bool(key))
    else:
        result=edit(db,scope,args['key'],int(args['version']),op,args.get('text',''))
    print(compact(result))
