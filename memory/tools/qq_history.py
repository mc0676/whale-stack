"""Read older group context. Caller owns session binding and per-turn accounting."""
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request,build_opener,HTTPRedirectHandler,ProxyHandler
from group_delta import pilot_owner, BLOCK,compact
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*_):
        return None

def upstream(scope,cursor):
    # Optional trusted OneBot HTTP action endpoint, never taken from model input.
    base=os.environ.get('WHALE_QQ_HISTORY_HTTP','')
    token=os.environ.get('WHALE_QQ_HISTORY_TOKEN','')
    url=urlsplit(base)
    if (not token or url.scheme!='http' or url.hostname not in ('127.0.0.1','::1')
        or url.username or url.password or url.query or url.fragment):
        return []
    params=dict(group_id=int(scope[6:]),count=16,reverseOrder=True)
    if cursor:
        params['message_seq']=cursor
    req=Request(base.rstrip('/')+'/get_group_msg_history',compact(params).encode(),
                headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'})
    try:
        with build_opener(ProxyHandler({}),NoRedirect()).open(req,timeout=1.2) as response:
            raw=response.read(65537)
        if len(raw)>65536:
            return []
        packet=json.loads(raw)
        if packet.get('status')!='ok' or packet.get('retcode')!=0:
            return []
        messages=packet['data']['messages']
        return messages if isinstance(messages,list) and len(messages)<=16 else []
    except (OSError,ValueError,TypeError,KeyError,AttributeError):
        return []

def fetch(db,context,args,budget,allowed):
    from privacy_guard import sensitive
    scope,_,seq,_=context
    phrase=args.get('phrase','')
    qq=str(args.get('qq',''))
    before=args.get('offset',0)
    if (not re.fullmatch('group:[1-9][0-9]*',scope) or 'mid' in args or type(before)!=int
        or not 0<=before<seq or not isinstance(phrase,str) or len(phrase)>40
        or (qq and not re.fullmatch('[1-9][0-9]*',qq))):
        return ''
    anchor=db.execute('SELECT ts FROM g.messages WHERE chat_id=? AND seq=?',(scope,seq)).fetchone()
    if not anchor:
        return ''
    blocked=set(os.environ.get('WHALE_TRUSTED_QQS','').split(','))
    def visible(author,mid,text,legacy=None):
        if ((author in blocked and author!=pilot_owner(scope)) or not re.fullmatch('[1-9][0-9]*',author)
            or not re.fullmatch('-?[0-9]{1,24}',mid) or not isinstance(text,str)
            or not text.strip() or BLOCK.search(text) or sensitive({'text':text})
            or (qq and qq!=author) or phrase.casefold() not in text.casefold()
            or allowed(scope,author,mid,legacy) is not True):
            return False
        return not db.execute("""SELECT 1 FROM memories WHERE content=? AND
            (privacy IS NOT 0 OR retired IS NOT 0 OR is_active IS NOT 1 OR source LIKE '%private%') LIMIT 1""",
            (text,)).fetchone()
    out=[]
    def add(author,mid,text,n):
        brief=[mid,author,text[:48]]
        if len(compact(dict(rows=out+[brief],next=n)).encode())>budget:
            brief[2]=text[:12]
        if len(compact(dict(rows=out+[brief],next=n)).encode())>budget:
            return False
        out.append(brief)
        return True
    cursor=None
    for n,author,mid,text in db.execute("""SELECT seq,user_id,message_id,raw_text FROM g.messages
        WHERE chat_id=? AND chat_type='group' AND seq<? AND ts<=? AND (is_admin=0 OR (is_admin=1 AND CAST(user_id AS TEXT)=?)) AND is_bot=0
        AND message_id IS NOT NULL ORDER BY seq DESC LIMIT 80""",(scope,before or seq,anchor[0],pilot_owner(scope))):
        if not visible(str(author),str(mid),text):
            cursor=n
            continue
        if not add(str(author),str(mid),text,n):
            break
        cursor=n
    if out:
        return compact(dict(rows=out,next=cursor))
    # No remote cursor is inferred from a local SQLite sequence. Only recover
    # exact public scoped originals whose gateway row has aged out.
    if before or not db.execute("SELECT 1 FROM sqlite_master WHERE name='whale_scoped'").fetchone():
        return ''
    for msg in upstream(scope,None):
        if not isinstance(msg,dict) or str(msg.get('group_id'))!=scope[6:]:
            continue
        author,mid=str(msg.get('user_id')),str(msg.get('message_id'))
        sender=msg.get('sender')
        if not isinstance(sender,dict) or sender.get('role')!='member' or str(sender.get('user_id'))!=author:
            continue
        stamp=msg.get('time')
        text=msg.get('raw_message')
        if type(stamp)!=int or not 0<stamp<anchor[0] or not visible(author,mid,text):
            continue
        if db.execute('SELECT 1 FROM g.messages WHERE chat_id=? AND message_id=?',(scope,mid)).fetchone():
            continue
        evidence=db.execute("""SELECT m.id FROM whale_scoped s JOIN memories m ON s.legacy=m.id
          WHERE s.scope=? AND s.seq<? AND m.source=? AND m.content=? AND m.privacy=0
          AND m.retired=0 AND m.is_active=1 LIMIT 2""",(scope,seq,'chat:'+scope,text)).fetchall()
        if len(evidence)!=1 or not db.execute("""SELECT 1 FROM whale_quote
            WHERE scope=? AND legacy=? AND mid=? AND author=? AND stamp=?""",
            (scope,evidence[0][0],mid,author,stamp)).fetchone():
            continue
        if not add(author,mid,text,None):
            break
    return compact(dict(rows=out,next=None)) if out else ''
