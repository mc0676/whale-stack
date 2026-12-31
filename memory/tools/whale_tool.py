"""Memory tool backend. Host passes a verified session, never model-selected scope."""
import json
import os
from contextlib import closing
import re
import sqlite3
import sys
import time
from pathlib import Path
from group_delta import pilot_owner, trusted_qqs, read_group
from quote_index import QuoteIndex
from verified_evidence import enable_sources, sources
from memory_history import resolve_aliases, format_actor_label
import read_stats

TURN_BYTES = 2400
PAGE_BYTES = 1200
MAX_CALLS = 6


def _is_trusted_private(scope):
    return bool(re.fullmatch(r'private:[1-9][0-9]{3,19}', scope or '') and scope.split(':', 1)[1] in trusted_qqs())


def anchor(src, session, now):
    match = re.fullmatch(r'onebot-group-([1-9][0-9]*)-.+',session)
    if match:
        scope = 'group:'+match[1]
        turn = src.execute("""SELECT chat_id,mid,ts FROM g.turn_injections
            WHERE session_id=? ORDER BY id DESC LIMIT 1""",(session,)).fetchone()
        if not turn or turn[0]!=scope or not 0 <= now-turn[2] <= 300000:
            return None
        hits = src.execute("""SELECT seq,user_id FROM g.messages WHERE chat_id=? AND
            chat_type='group' AND message_id=? AND is_bot=0 LIMIT 2""",(scope,turn[1])).fetchall()
        if len(hits)!=1:
            return None
        return scope,str(turn[1]),hits[0][0],str(hits[0][1])
    pmatch = re.fullmatch(r'onebot-private-([1-9][0-9]*)-.+',session)
    if pmatch and pmatch[1] in trusted_qqs():
        scope = 'private:'+pmatch[1]
        turn = src.execute("""SELECT chat_id,mid,ts FROM g.turn_injections
            WHERE session_id=? ORDER BY id DESC LIMIT 1""",(session,)).fetchone()
        if not turn or turn[0]!=scope or not 0 <= now-turn[2] <= 300000:
            return None
        hits = src.execute("""SELECT seq,user_id FROM g.messages WHERE chat_id=? AND
            chat_type='private' AND message_id=? AND is_bot=0 LIMIT 2""",(scope,turn[1])).fetchall()
        if len(hits)!=1:
            return None
        return scope,str(turn[1]),hits[0][0],str(hits[0][1])
    if re.fullmatch(r'bili-whale-(?:chat|night)(?:-.+)?', session) and trusted_qqs():
        owner = trusted_qqs()[0]
        row = src.execute("SELECT coalesce(max(seq),0) FROM g.messages WHERE chat_id=?", ('private:'+owner,)).fetchone()
        return 'bili:owner', 'bili', int(row[0] or 0) + 1, owner
    return None


def size(value):
    return len(value.encode('utf8'))


def encode(obj):
    return json.dumps(obj,ensure_ascii=False,separators=(',',':'))


def current_day(db,scope,seq,qq,allowed,phrase='',mid=None):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='whale_scoped'").fetchone():
        return []
    anchor_row=db.execute('SELECT ts FROM g.messages WHERE chat_id=? AND seq=?',(scope,seq)).fetchone()
    if not anchor_row:
        return []
    start=(anchor_row[0]+14400)//86400*86400-14400
    if mid is not None:
        start=0
    if _is_trusted_private(scope):
        rows=db.execute("""SELECT r.message_id,r.ts,r.raw_text,r.user_id,m.id
             FROM whale_scoped s JOIN memories m ON m.id=s.legacy
             JOIN g.messages r ON r.chat_id=s.scope AND r.seq=s.seq AND r.raw_text=m.content
             WHERE s.scope=? AND s.seq<? AND r.ts BETWEEN ? AND ? AND m.privacy IN (0,1)
             AND m.is_active=1 AND m.retired=0 AND r.is_bot=0 AND CAST(r.user_id AS TEXT)=?
             AND m.source='chat:'||s.scope AND r.chat_type='private'
             AND ((? IS NULL AND CAST(r.user_id AS TEXT)=?) OR CAST(r.message_id AS TEXT)=?)
             ORDER BY s.seq DESC LIMIT 32""",(scope,seq,start,anchor_row[0],scope.split(':',1)[1],mid,qq,mid))
    else:
        rows=db.execute("""SELECT r.message_id,r.ts,r.raw_text,r.user_id,m.id
             FROM whale_scoped s JOIN memories m ON m.id=s.legacy
             JOIN g.messages r ON r.chat_id=s.scope AND r.seq=s.seq AND r.raw_text=m.content
             WHERE s.scope=? AND s.seq<? AND r.ts BETWEEN ? AND ? AND m.privacy=0
             AND m.is_active=1 AND m.retired=0 AND r.is_bot=0 AND (r.is_admin=0 OR (r.is_admin=1 AND CAST(r.user_id AS TEXT)=?))
             AND m.source='chat:'||s.scope AND r.chat_type='group'
             AND ((? IS NULL AND CAST(r.user_id AS TEXT)=?) OR CAST(r.message_id AS TEXT)=?)
             ORDER BY s.seq DESC LIMIT 32""",(scope,seq,start,anchor_row[0],pilot_owner(scope),mid,qq,mid))
    return [(str(m),ts,legacy) for m,ts,text,author,legacy in rows
            if phrase.casefold() in text.casefold() and allowed(scope,str(author),str(m),legacy) is True]


def _unscoped_filter(db, actor=''):
    """Raw fallbacks may only read unscoped facts. Identity is never inferred from text."""
    cols={r[1] for r in db.execute('PRAGMA table_info(memories)')}
    sql=''
    params=[]
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='whale_scoped'").fetchone():
        sql+=" AND NOT EXISTS(SELECT 1 FROM whale_scoped WHERE legacy=memories.id)"
    if 'source' in cols:
        sql+=" AND lower(coalesce(source,'')) NOT LIKE 'chat:%'"
    if actor:
        if 'actor_qq' not in cols:
            sql+=" AND 0"
        else:
            sql+=" AND CAST(actor_qq AS TEXT)=?"
            params.append(actor)
    return sql,params,cols


def action(db, context, args, budget, allowed, rehearsal=None,refs=None):
    if refs is None:
        refs={}
    scope,_,seq,sender = context
    src = db if rehearsal is None else rehearsal
    mid = str(args.get('mid',''))
    if args.keys()-{'action','mid','qq','offset','phrase','groupId'}:
        return ''
    op = args.get('action')
    target = args.get('groupId')
    if 'groupId' in args and not target:
        return ''
    if target is not None and (not isinstance(target,str) or not re.fullmatch(r'[1-9][0-9]{3,18}',target)
                               or op not in ('history','scroll','timeline','event','background')):
        return ''
    # Explicit owner history never falls back to another conversation.
    if rehearsal is None and (target or op in ('timeline','event','background','scroll','person','profile')):
        from scoped_search import search,owner,group_history
        primary=owner(context)
        if target and not primary:
            return ''
        phrase=args.get('phrase','')
        actor=str(args.get('qq',''))
        offset=args.get('offset',0)
        if not isinstance(phrase,str) or len(phrase)>40 or type(offset)!=int or offset<0:
            return ''
        if primary and (target or phrase.strip() or actor):
            if target and op in ('history','scroll'):
                matches=group_history(db,context,'group:'+target,phrase,actor,offset,allowed)
            else:
                matches=search(db,context,phrase,actor,'group:'+target if target else '',
                               offset,limit=20,allowed=allowed)
            items=[]
            answer=''
            for row in matches:
                text=row['content'].replace('\n',' ')[:160]
                item=dict(time=row['date'],source=row['scope'],qq=row['author'],text=text,id=row['id'])
                candidate=encode(dict(rows=items+[item],next=row['seq']))
                if size(candidate)>budget:
                    break
                items.append(item)
                if row['id'] is not None:
                    refs['m:'+str(row['id'])]=text
                answer=candidate
            if answer or target or op in ('background','scroll'):
                return answer
    elif target:
        return ''
    if op=='scroll':
        if not re.fullmatch(r'group:[1-9][0-9]*', scope):
            return ''
        from qq_history import fetch
        return fetch(db,context,args,budget,allowed)
    if op=='background':
        if not re.fullmatch(r'group:[1-9][0-9]*', scope):
            return ''
        path=os.environ.get('WHALE_BACKGROUND_LEDGER')
        if not path or set(args)!={'action','phrase'} or not Path(path).is_absolute():
            return ''
        current=src.execute("""SELECT ts FROM g.messages WHERE chat_type='group' AND chat_id=?
            AND seq=? AND message_id=? AND is_bot=0""",(scope,seq,context[1])).fetchone()
        if not current:
            return ''
        from legacy_background import background
        with closing(sqlite3.connect(Path(path).resolve().as_uri()+'?mode=ro',uri=True,timeout=.15)) as ledger:
            ledger.execute('PRAGMA query_only=ON')
            return background(db,ledger,scope,args['phrase'],current[0],budget)
    if op in ('remember','quote') and not re.fullmatch('-?[0-9]{1,24}',mid):
        return ''
    if op=='remember':
        if not re.fullmatch(r'group:[1-9][0-9]*', scope):
            return ''
        idx = QuoteIndex(db,scope,allowed,rehearsal=rehearsal)
        records = src.execute("""SELECT m.id FROM g.messages r JOIN memories m
          ON m.source='chat:'||r.chat_id AND m.content=r.raw_text
          WHERE r.chat_id=? AND r.message_id=? AND r.seq<=? AND r.is_bot=0
          AND m.privacy=0 AND m.retired=0 AND m.is_active=1 LIMIT 2""",
          (scope,mid,seq)).fetchall()
        if len(records)!=1 or budget<8:
            return ''
        idx.remember(records[0][0],mid,'fish')
        return 'ok'
    if op=='quote':
        if not re.fullmatch(r'group:[1-9][0-9]*', scope):
            return ''
        idx = QuoteIndex(db,scope,allowed,rehearsal=rehearsal)
        if not db.execute('SELECT 1 FROM whale_quote WHERE scope=? AND mid=?',(scope,mid)).fetchone():
            matches=current_day(db,scope,seq,sender,allowed,mid=mid)
            if len(matches)==1:
                idx.remember(matches[0][2],mid)
        answer=idx.page(mid,seq+1,budget,size,args.get('offset',0)) or ''
        if answer:
            key=db.execute('SELECT legacy FROM whale_quote WHERE scope=? AND mid=?',(scope,mid)).fetchone()
            if key:refs['m:'+str(key[0])]=json.loads(answer)['text']
        return answer
    if op in ('today','history'):
        offset=args.get('offset',0)
        phrase=args.get('phrase','')
        owner=str(args.get('qq',''))
        is_priv=_is_trusted_private(scope)
        is_bili=(scope=='bili:owner')
        if (type(offset) is not int or offset<0 or (not is_bili and offset>=seq) or
            (owner and not re.fullmatch('[1-9][0-9]*',owner)) or
            not isinstance(phrase,str) or len(phrase)>40):
            return ''
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='whale_scoped'").fetchone():
            return ''
        if is_bili:
            now_ts=int(time.time())
            target_scope='private:'+sender
            max_seq=db.execute('SELECT coalesce(max(seq),0)+1 FROM g.messages WHERE chat_id=?',(target_scope,)).fetchone()[0]
            stamp=(now_ts,)
            chat_seq=max_seq
        else:
            target_scope=scope
            stamp=db.execute('SELECT ts FROM g.messages WHERE chat_id=? AND seq=?',(scope,seq)).fetchone()
            chat_seq=seq
        if not stamp:
            return ''
        start=(stamp[0]+14400)//86400*86400-14400 if op=='today' else 0
        page=[]
        cursor=None
        if is_priv or is_bili:
            priv_uid=sender if is_bili else scope.split(':',1)[1]
            revoked=''
            if db.execute("SELECT 1 FROM g.sqlite_master WHERE name='whale_revoked'").fetchone():
                revoked=" AND NOT EXISTS(SELECT 1 FROM g.whale_revoked x WHERE x.scope=r.chat_id AND x.mid=r.message_id)"
            rows_iter=db.execute("""SELECT r.seq,r.message_id,r.user_id,r.ts,r.raw_text,m.id
                FROM whale_scoped s JOIN memories m ON s.legacy=m.id JOIN g.messages r
                ON r.chat_id=s.scope AND r.seq=s.seq AND r.raw_text=m.content
                WHERE s.scope=? AND r.chat_type='private' AND r.seq<? AND r.ts BETWEEN ? AND ?
                AND m.source='chat:'||s.scope AND m.privacy IN (0,1) AND m.retired=0 AND m.is_active=1
                AND r.is_bot=0 AND CAST(r.user_id AS TEXT)=? AND (?='' OR CAST(r.user_id AS TEXT)=?)
                """+revoked+" ORDER BY r.seq DESC",(target_scope,offset or chat_seq,start,stamp[0],priv_uid,owner,owner))
            for item in rows_iter:
                n,m,author,at,raw,legacy=item
                if not isinstance(raw,str) or not m or phrase.casefold() not in raw.casefold():
                    continue
                if allowed(target_scope,str(author),str(m),legacy) is not True:
                    continue
                brief=[str(m),str(author),at,raw[:90]]
                if size(encode({'rows':page+[brief],'next':n}))>budget:
                    break
                page.append(brief)
                refs['m:'+str(legacy)]=brief[-1]
                cursor=n
            else:
                cursor=None
            # Also surface today/recent Bilibili privacy-pool memories in owner private & Bilibili sessions
            if (not offset or is_bili) and not owner:
                exclusion,_,_=_unscoped_filter(db)
                bili_rows=db.execute("""SELECT id, content, CAST(strftime('%s', created_at) AS INTEGER) ts
                    FROM memories WHERE lower(coalesce(source,'')) LIKE 'bili:%'
                    AND privacy=1 AND is_active=1 AND retired=0
                    AND CAST(strftime('%s', created_at) AS INTEGER) BETWEEN ? AND ?
                    """+exclusion+" ORDER BY id DESC",(start,stamp[0]))
                for bid,btxt,bts in bili_rows:
                    if not btxt or phrase.casefold() not in btxt.casefold():
                        continue
                    brief=['bili:'+str(bid),'bili',int(bts or stamp[0]),btxt[:90]]
                    if size(encode({'rows':page+[brief],'next':cursor}))>budget:
                        break
                    page.append(brief)
                    refs['m:'+str(bid)]=brief[-1]
                    if len(page)>=20:
                        break
        else:
            for item in db.execute(f"""SELECT r.seq,r.message_id,r.user_id,r.ts,r.raw_text,m.id
                FROM whale_scoped s JOIN memories m ON s.legacy=m.id JOIN {sources(db)} r
                ON r.chat_id=s.scope AND r.seq=s.seq AND r.raw_text=m.content
                WHERE s.scope=? AND r.chat_type='group' AND r.seq<? AND r.ts BETWEEN ? AND ?
                AND m.source='chat:'||s.scope AND m.privacy=0 AND m.retired=0 AND m.is_active=1
                AND r.is_bot=0 AND (r.is_admin=0 OR (r.is_admin=1 AND CAST(r.user_id AS TEXT)=?)) AND (?='' OR CAST(r.user_id AS TEXT)=?)
                ORDER BY r.seq DESC""",(scope,offset or seq,start,stamp[0],pilot_owner(scope),owner,owner)):
                n,m,author,at,raw,legacy=item
                if not isinstance(raw,str) or not m or phrase.casefold() not in raw.casefold() or allowed(scope,str(author),str(m),legacy) is not True:
                    continue
                brief=[str(m),str(author),at,raw[:90]]
                if size(encode({'rows':page+[brief],'next':n}))>budget:
                    break
                page.append(brief)
                refs['m:'+str(legacy)]=brief[-1]
                cursor=n
            else:
                cursor=None
        answer=encode({'rows':page,'next':cursor})
        return answer if page and size(answer)<=budget else ''
    if op in ('timeline','profile'):
        topic=args.get('phrase','')
        actor=str(args.get('qq',''))
        offset=args.get('offset',0)
        if not isinstance(topic,str) or len(topic)>40 or type(offset)!=int or offset<0:
            return ''
        if _is_trusted_private(scope) or scope=='bili:owner':
            if actor and not re.fullmatch('[1-9][0-9]{3,19}',actor):
                return ''
            sql="""SELECT id, substr(coalesce(created_at,''),1,10), content, coalesce(context,'')
                FROM memories
                WHERE privacy IN (0,1) AND is_active=1 AND retired=0
                  AND kind IN ('fact','preference','rule','note')"""
            exclusion,params,_=_unscoped_filter(db,actor)
            sql+=exclusion
            if offset>0:
                sql+=" AND id<?"
                params.append(offset)
            # Apply user filters before the result cap, including Unicode casefold.
            sql+=" ORDER BY id DESC"
            matched=[]
            for mid,dt,cnt,cxt in db.execute(sql,params):
                hay=(cnt or '')+' '+(cxt or '')
                if topic and topic.casefold() not in hay.casefold():
                    continue
                matched.append((mid,dt,cnt))
                if len(matched)>=60:
                    break
            entries=[]
            answer=''
            last_id=None
            for mid,dt,cnt in matched:
                label=(cnt or '').replace('\n',' ').strip()
                if size(label)>120:
                    label=label.encode('utf8')[:117].decode('utf8','ignore')+'…'
                entry=[dt,label,'mem:'+str(mid)]
                candidate=encode(dict(rows=entries+[entry],next=mid,total=len(matched)))
                if size(candidate)>budget:
                    break
                answer=candidate
                entries.append(entry)
                refs['m:'+str(mid)]=label
                last_id=mid
            return answer if entries else ''
        if not re.fullmatch(r'group:[1-9][0-9]*', scope):
            return ''
        from memory_history import timeline
        if not actor and (not topic or op=='profile'):
            actor=sender
        if actor and not re.fullmatch('[1-9][0-9]{3,19}',actor):
            return ''
        def visible(refs):
            return all(e['seq']<=seq and allowed(scope,e['qq'],e['mid'],e['legacy']) is True for e in refs)
        page=timeline(db,scope,actor,topic,before=offset,limit=5,
                      kind='person' if op=='profile' else 'event',visible=visible)
        entries=[]
        for e in page['entries']:
            # timeline() 已按 evidence 还原昵称(QQ)；若仍含残留 P\d+ 兜底再处理
            label=e['text'] if op=='profile' else (e['topic'] or e['text'][:16])
            if size(label)>120:
                label=label.encode('utf8')[:117].decode('utf8','ignore')+'…'
            entry=[e['occurred'],label,e['refs'][0]['mid']]
            candidate=encode(dict(rows=entries+[entry],next=e['id'],total=page['total']))
            if size(candidate)>budget:
                break
            answer=candidate
            entries.append(entry)
            refs[read_stats.version_ref(scope,e['key'],e['version'])]=label
        else:
            if entries:
                final=encode(dict(rows=entries,next=page['next'],total=page['total']))
                if size(final)<=budget:
                    answer=final
        return answer if entries else ''
    if op not in ('person','event'):
        return ''
    if _is_trusted_private(scope) or scope=='bili:owner':
        phrase=args.get('phrase','')
        actor=str(args.get('qq',''))
        if not isinstance(phrase,str) or len(phrase)>40:
            return ''
        if actor and not re.fullmatch('[1-9][0-9]{3,19}',actor):
            return ''
        out=[]
        exclusion,params,mem_cols=_unscoped_filter(db,actor)
        has_actor_qq='actor_qq' in mem_cols
        has_actor_nick='actor_nick' in mem_cols
        extra_cols=(", coalesce(actor_qq,'')" if has_actor_qq else ", ''")+(", coalesce(actor_nick,'')" if has_actor_nick else ", ''")
        for mid,dt,cnt,cxt,aqq,anick in db.execute("""SELECT id, substr(coalesce(created_at,''),1,10), content, coalesce(context,'')"""+extra_cols+"""
            FROM memories
            WHERE privacy IN (0,1) AND is_active=1 AND retired=0
              AND kind IN ('fact','preference','rule','note')
            """+exclusion+" ORDER BY id DESC",params):
            hay=(cnt or '')+' '+(cxt or '')+' '+str(aqq or '')+' '+str(anick or '')
            if phrase and phrase.casefold() not in hay.casefold():
                continue
            txt=(cnt or '').replace('\n',' ').strip()
            if size(txt)>120:
                txt=txt.encode('utf8')[:117].decode('utf8','ignore')+'…'
            entry={'summary':txt,'date':dt,'id':mid}
            if aqq:
                entry['qq']=str(aqq)
                entry['who']=f"{anick}({aqq})" if anick else str(aqq)
            if size(encode(out+[entry]))>budget:
                break
            out.append(entry)
            refs['m:'+str(mid)]=txt
            if len(out)>=40:
                break
        return encode(out) if out else ''
    if not re.fullmatch(r'group:[1-9][0-9]*', scope):
        return ''
    idx = QuoteIndex(db,scope,allowed,rehearsal=rehearsal)
    qq = str(args.get('qq',sender))
    if not re.fullmatch('[1-9][0-9]{3,19}',qq):
        return ''
    phrase = args.get('phrase','')
    if not isinstance(phrase,str) or len(phrase)>40:
        return ''
    out = []
    for record in read_group(db,scope,qq,10):
        if record['kind']!=op or phrase.casefold() not in record['text'].casefold():
            continue
        evidence = record['evidence']
        if any(e['seq']>seq or allowed(scope,e['qq'],e['mid'],e['legacy']) is not True for e in evidence):
            continue
        text = resolve_aliases(db,scope,record['text'],evidence)
        entry = {'summary':text,'refs':[e['mid'] for e in evidence]}
        if size(encode(out+[entry]))<=budget:
            out.append(entry)
            refs[read_stats.version_ref(scope,record['key'],record['version'])]=text
    for hit in idx.related(qq,seq+1,phrase=phrase) if op=='person' or not out else ():
        entry = {'mid':hit['mid'],'ts':hit['ts']}
        if size(encode(out+[entry]))<=budget:
            out.append(entry)
    seen={entry.get('mid') for entry in out}
    for m,ts,_ in current_day(db,scope,seq,qq,allowed,phrase):
        if m in seen:
            continue
        entry={'mid':m,'ts':ts}
        if size(encode(out+[entry]))>budget:
            break
        out.append(entry)
        seen.add(m)
    return encode(out) if out else ''


def invoke(db, session, expected, args, allowed, now=None, rehearsal=None, *, diagnostic=False, turn_stamp=None):
    src = db if rehearsal is None else rehearsal
    db.execute('BEGIN IMMEDIATE')
    try:
        ctx = anchor(src,session,now if now is not None else int(time.time()*1000))
        if not ctx or ctx[1]!=expected:
            return {'status':'anchor_missing'} if diagnostic else ''
        scope,mid,_,_ = ctx
        db.execute("""CREATE TABLE IF NOT EXISTS whale_tool_usage(
            scope TEXT, mid TEXT, used INTEGER, calls INTEGER, ts INTEGER,
            PRIMARY KEY(scope,mid))""")
        used,calls = db.execute('SELECT used,calls FROM whale_tool_usage WHERE scope=? AND mid=?',
                                (scope,mid)).fetchone() or (0,0)
        remaining = min(PAGE_BYTES,TURN_BYTES-used)
        if remaining<=0 or calls>=MAX_CALLS:
            return {'status':'limit_reached'} if diagnostic else ''
        refs={}
        result = action(db,ctx,args,remaining,allowed,rehearsal,refs)
        if size(result)>remaining:
            raise ValueError('over budget')
        db.execute('INSERT OR REPLACE INTO whale_tool_usage VALUES(?,?,?,?,?)',
                   (scope,mid,used+size(result),calls+1,int(time.time())))
        receipt=[]
        if diagnostic and result and refs and rehearsal is None:
            db.execute('SAVEPOINT stats')
            try:
                stamp=turn_stamp if scope=='bili:owner' and type(turn_stamp) is int else mid
                receipt=read_stats.record(db,session,scope,stamp,refs)
            except sqlite3.Error:
                db.execute('ROLLBACK TO stats')
            finally:
                db.execute('RELEASE stats')
        db.commit()
        if diagnostic:
            return {'status':'ok','text':result,**({'evidence':receipt} if receipt else {})} if result else {'status':'empty'}
        return result
    finally:
        if db.in_transaction:
            db.rollback()


def run():
    req = json.load(sys.stdin)
    path=Path(os.environ.get('WHALE_MEMORY_DB') or Path(__file__).with_name('memory.db'))
    db = sqlite3.connect(path.resolve().as_uri()+'?mode=rw',uri=True,timeout=2)
    db.execute('ATTACH DATABASE ? AS g',(Path(req['gateway']).resolve().as_uri()+'?mode=ro',))
    if req.get('v')==2 and req.get('op')=='usage':
        return json.dumps({'used':read_stats.feedback(db,req['session'],req.get('receipts'))})
    if req.get('op')=='run':
        enable_sources(db)
    if req.get('v')==2 and req['op']=='anchor':
        now=int(time.time()*1000)
        if not 0 <= now-req['started'] <= 300000:
            return json.dumps({'status':'anchor_missing'})
        # A native message ID permits resolving a just-inserted turn. Without
        # one, keep the original timestamp boundary so a later turn cannot bind.
        ctx=anchor(db,req['session'],now if req.get('expected') else req['started'])
        if not ctx or (req.get('expected') and req['expected']!=ctx[1]):
            return json.dumps({'status':'anchor_missing'})
        return json.dumps({'status':'ok','mid':ctx[1]})
    if req['op']=='anchor':
        ctx = anchor(db,req['session'],req['started'])
        return ctx[1] if ctx else ''
    def allowed(scope,author,mid,legacy):
        if _is_trusted_private(scope):
            return not db.execute("""SELECT 1 FROM g.messages WHERE chat_id=? AND message_id=?
                AND (is_bot IS NOT 0 OR CAST(user_id AS TEXT) IS NOT ?)""",(scope,mid,scope.split(':',1)[1])).fetchone()
        if scope == 'bili:owner':
            return bool(trusted_qqs())
        return not db.execute("""SELECT 1 FROM g.messages WHERE chat_id=? AND message_id=?
            AND (is_bot IS NOT 0 OR (is_admin IS NOT 0 AND (is_admin IS NOT 1 OR CAST(user_id AS TEXT) IS NOT ? OR user_id IS NULL)))""",(scope,mid,pilot_owner(scope))).fetchone()
    if req.get('v')==2:
        return json.dumps(invoke(db,req['session'],req['mid'],req['args'],allowed,diagnostic=True,turn_stamp=req.get('turnStamp')),ensure_ascii=False)
    return invoke(db,req['session'],req['mid'],req['args'],allowed)


if __name__=='__main__':
    try:
        print(run(),end='')
    except (ValueError,TypeError,PermissionError,KeyError,sqlite3.Error):
        sys.exit(1)
