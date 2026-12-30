"""Search existing evidence without projecting private text into a shared graph."""
import os
import re
import time
from pathlib import Path

from group_delta import pilot_owner, trusted_qqs
from verified_evidence import enable_sources, sources

INDEX = """CREATE INDEX IF NOT EXISTS whale_active_origin
ON memories(origin_chat,origin_seq DESC,id)
WHERE is_active=1 AND retired=0 AND origin_seq IS NOT NULL"""
GROUP = re.compile(r'group:[1-9]\d{0,18}')
NOISE = re.compile(r'你还记得|还记得|记不记得|记得吗|之前说|什么意思|什么情况|怎么回事|你知道|有没有|为什么|帮我查|查一下|刚刚|刚才|之前|今天|昨天|群里|说过|这个|那个|我们|你们|是不是|可以吗|怎么样|记忆|一下')
SECRET = re.compile(r'[<＜]/?(?:内省|think|system|user_message)|密码|验证码|私钥|密钥|保密|不要外传|token|secret|api.key|https?://|[a-z0-9_-]{24}|1[3-9]\d{9}', re.I)


def owner(ctx):
    ids = trusted_qqs()
    return bool(ids and ctx[0] == 'private:'+ids[0] and ctx[3] == ids[0])


def ranker(query):
    parts = re.findall(r'[a-z0-9_\u3400-\u9fff]+', NOISE.sub(' ',query[:100].casefold()))
    keys = {p[i:i+n] for p in parts for n in range(4,min(8,len(p))+1)
            for i in range(len(p)-n+1) if not p[i:i+n].isdigit()}
    if len(parts)==1 and len(parts[0])==3 and not parts[0].isdigit():
        keys.add(parts[0])
    keys = sorted(keys, key=lambda k:(-len(k),k))
    def score(text):
        for k in keys:
            if k in text:
                return len(k) + (2 if k == text else 0)
        return 0
    return score if keys else None


def search(db, ctx, phrase='', actor='', group='', before=0, auto=False, limit=10, allowed=None):
    """Return only verified, earlier evidence, newest first on equal relevance."""
    home, _, ceiling, _ = ctx
    primary = owner(ctx)
    if not primary and not (GROUP.fullmatch(home) and pilot_owner(home)):
        return []
    if group and (not primary or not GROUP.fullmatch(group) or not pilot_owner(group)):
        return []
    if actor and not re.fullmatch(r'[1-9]\d{3,19}',actor):
        return []
    if not isinstance(phrase,str) or len(phrase)>100 or type(before)!=int or before<0:
        return []
    if not group and not actor and len(phrase.strip())<2:
        return []
    score = ranker(phrase) if auto else lambda text: int(phrase.casefold() in text)
    if score is None or not enable_sources(db):
        return []
    target = group or (None if primary else home)
    sql = """SELECT m.id,m.content,m.origin_chat,m.origin_seq,m.privacy
      FROM memories m JOIN whale_scoped s ON s.legacy=m.id
      AND s.scope=m.origin_chat AND s.seq=m.origin_seq
      WHERE m.is_active=1 AND m.retired=0 AND m.origin_seq IS NOT NULL
      AND m.source='chat:'||s.scope AND s.seq<? AND m.kind IN ('ephemeral','note')"""
    params=[ceiling]
    if target:
        sql+=' AND m.origin_chat=?'
        params.append(target)
    if before:
        sql+=' AND m.origin_seq<?'
        params.append(before)
    candidates=[]
    for mid,body,scope,seq,privacy in db.execute(sql,params):
        if not body or SECRET.search(body) or (auto and len(body)>500):
            continue
        if scope==home and primary:
            if privacy not in (0,1):
                continue
        elif privacy!=0 or not GROUP.fullmatch(scope) or not pilot_owner(scope):
            continue
        strength=score(body.casefold())
        if strength and (not auto or body.strip()!=phrase.strip()):
            candidates.append((strength,seq,mid,body,scope))
    result=[]
    for strength,seq,mid,body,scope in sorted(candidates,reverse=True):
        rows=db.execute(f"""SELECT message_id,CAST(user_id AS TEXT),is_admin,
            datetime(ts,'unixepoch','+8 hours'),chat_type FROM {sources(db)}
            WHERE seq=? AND chat_id=? AND raw_text=? AND is_bot=0 LIMIT 2""",(seq,scope,body)).fetchall()
        if len(rows)!=1:
            continue
        native,author,admin,stamp,kind=rows[0]
        if not native or not author or not stamp or (actor and actor!=author):
            continue
        if scope.startswith('private:'):
            if kind!='private' or scope!='private:'+author or not primary:
                continue
        elif kind!='group' or (admin!=0 and not (admin==1 and author==pilot_owner(scope))):
            continue
        if allowed and allowed(scope,author,str(native),mid) is not True:
            continue
        result.append(dict(id=mid,content=body,scope=scope,author=author,date=stamp,
                           strength=strength,seq=seq))
        if len(result)>=limit:
            break
    return result


def group_history(db,ctx,group,phrase,actor,before,allowed):
    # Owner-only local history. No upstream action, no reuse of the model's chat identity.
    from group_delta import BLOCK
    if (not owner(ctx) or not GROUP.fullmatch(group) or not pilot_owner(group)
            or (actor and not re.fullmatch(r'[1-9]\d{3,19}',actor)) or not enable_sources(db)):
        return []
    cursor=min(ctx[2],before or ctx[2])
    result=[]
    rows=db.execute(f"""SELECT r.seq,r.message_id,CAST(r.user_id AS TEXT),r.raw_text,
        datetime(r.ts,'unixepoch','+8 hours'),r.is_admin,m.id,m.privacy,m.retired,m.is_active,m.content
        FROM {sources(db)} r LEFT JOIN memories m
          ON m.origin_seq=r.seq AND m.origin_chat=r.chat_id
        WHERE r.chat_type='group' AND r.chat_id=? AND r.is_bot=0 AND r.seq<?
        ORDER BY r.seq DESC""",(group,cursor))
    for seq,native,author,text,stamp,admin,mid,privacy,retired,active,content in rows:
        if not native or not author or not text or not stamp or (actor and actor!=author):
            continue
        if admin!=0 and not (admin==1 and author==pilot_owner(group)):
            continue
        if mid is not None and (privacy!=0 or retired!=0 or active!=1 or content!=text):
            continue
        if SECRET.search(text) or (mid is None and BLOCK.search(text)):
            continue
        if phrase.casefold() not in text.casefold() or allowed(group,author,str(native),mid) is not True:
            continue
        result.append(dict(id=mid,content=text,scope=group,author=author,date=stamp,seq=seq))
        if len(result)>=20:
            break
    return result


def dispatch_anchor(db,session,mid,now):
    binding=re.fullmatch(r'onebot-(group|private)-([1-9][0-9]*)-.+',session)
    if not binding or not re.fullmatch(r'-?[0-9]{1,24}',mid):
        return None
    kind,account=binding.groups()
    chat=kind+':'+account
    rows=db.execute("""SELECT r.seq,CAST(r.user_id AS TEXT) FROM g.turn_annotations a
        JOIN g.messages r ON r.chat_id=a.chat_id AND r.message_id=a.message_id
        WHERE a.chat_id=? AND a.message_id=? AND r.chat_type=? AND r.is_bot=0
          AND a.trace_id IS NOT NULL AND a.trace_id!='' AND a.consumed_at IS NULL
          AND a.created_at BETWEEN ? AND ? AND a.expires_at>?
          AND NOT EXISTS (SELECT 1 FROM g.whale_revoked v WHERE v.scope=a.chat_id AND v.mid=a.message_id)
          AND NOT EXISTS (SELECT 1 FROM g.turn_annotations newer
             WHERE newer.chat_id=a.chat_id AND newer.created_at>=a.created_at
             AND newer.message_id<>a.message_id)
        LIMIT 2""",(chat,mid,kind,now-300000,now,now)).fetchall()
    if len(rows)!=1 or not rows[0][1]:
        return None
    context=(chat,mid,rows[0][0],rows[0][1])
    if kind=='private' and not owner(context):
        return None
    return context


def automatic(db, query, scope):
    from whale_tool import anchor
    session=os.getenv('WHALE_RECALL_SESSION','')
    mid=os.getenv('WHALE_RECALL_MID','')
    gateway=os.getenv('WHALE_GATEWAY_DB','')
    if not session.startswith('onebot-'):
        return []
    if not mid or not gateway:
        raise ValueError('missing verified anchor')
    db.execute('ATTACH DATABASE ? AS g',(Path(gateway).resolve().as_uri()+'?mode=ro',))
    now=int(time.time()*1000)
    ctx=anchor(db,session,now)
    if not ctx or ctx[1]!=mid:
        # Some hosts run memory BEFORE reporting the injection. Waiting here
        # blocks that report. Use only a live, unconsumed gateway dispatch.
        ctx=dispatch_anchor(db,session,mid,now)
        if not ctx:
            raise ValueError('missing verified anchor')
    if (ctx[0] if owner(ctx) else 'group')!=scope:
        raise ValueError('scope mismatch')
    return search(db,ctx,query,auto=True,limit=2)
