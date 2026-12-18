"""Server-only legacy event review. Never infer a speaker or send raw fragments."""
import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import time
from legacy_compact import EXCLUDE, sensitive
from group_delta import BLOCK, MODEL, call, compact, digest

# Only these labels can leave the server or appear in a generated background.
TOPICS='服务器 插件 模型 机器人 记忆 提示词 上下文 接口 消息 引用 转发 私有化 语音 图片 视频 直播 弹幕 游戏 模组 红石 整合包 地图 材质 光影 显卡 显存 内存 硬盘 系统 网络 端口 代理 数据库 代码 脚本 版本 配置 费用 缓存 路由 识别 生成 音乐 动画'.split()
ALIASES={'MC':r'(?i)(?<![a-z])mc(?![a-z])|我的世界|minecraft','AI':r'(?i)\bai\b|人工智能',
         'B站':r'[bB]站|哔哩哔哩','Token':r'(?i)tokens?','QQ':r'(?i)\bqq\b'}
ACTIONS='部署 安装 配置 更新 升级 回退 报错 故障 修复 测试 调试 运行 重启 延迟 断开 连接 超时 失败 下载 上传 兼容 优化 开发 维护 使用 制作 讨论 比较 购买 价格 性能 消耗 训练 推理 搭建 联机 体验'.split()
SYSTEM=('按编号聚合同一议题，输入为旧记录关键词，不推测人物、结果或因果。'
        '仅输出JSON {"events":[[主题词,动作词,[编号]]]}，最多3项。'
        '每项至少两条，每条须含该主题，动作取自所选记录，不重复使用编号。无关则留空。')

def rows(db,ids=None,scope=None):
    # Any existing QQ match stays out of the unverified pipeline, including ambiguous matches.
    params=()
    extra=''
    if ids is not None:
        if not ids or len(ids)>320 or any(type(i)!=int for i in ids):
            return
        params=('chat:'+scope,*ids)
        extra=" AND source=? AND id IN ("+','.join('?' for _ in ids)+")"
    query="""SELECT id,source,content,CAST(strftime('%s',created_at) AS INTEGER)
        FROM memories WHERE kind='ephemeral' AND importance='normal' AND privacy=0
        AND is_active=1 AND retired=0 AND superseded_by IS NULL AND coalesce(context,'')=''
        AND source LIKE 'chat:group:%' AND length(content) BETWEEN 10 AND 160
        """+extra
    known={(c,digest(x)) for c,x in db.execute("""SELECT DISTINCT g.chat_id,g.raw_text
        FROM g.messages g JOIN ("""+query+""") m ON m.source='chat:'||g.chat_id AND m.content=g.raw_text
        WHERE g.chat_type='group'""",params)}
    for mid,source,text,stamp in db.execute(query+' ORDER BY source,created_at,id',params):
        scope=source[5:]
        if (not re.fullmatch(r'group:[1-9]\d*',scope) or not stamp or (scope,digest(text)) in known
            or sensitive({'text':text}) or EXCLUDE.search(text) or BLOCK.search(text)):
            continue
        topics=[k for k in TOPICS if k in text]+[k for k,p in ALIASES.items() if re.search(p,text)]
        actions=[k for k in ACTIONS if k in text]
        if topics:
            yield mid,scope,stamp,digest([mid,source,text,stamp]),topics[:4],actions[:3],digest(text)

def groups(records):
    buckets={}
    for r in records:
        for topic in r[4]:
            buckets.setdefault((r[1],r[2]//1800,topic),{}).setdefault(r[6],r)
    used=set()
    for bucket in sorted(buckets.values(),key=len,reverse=True):
        b=[r for r in bucket.values() if r[0] not in used][:10]
        if len(b)<2 or not any(r[5] for r in b):
            continue
        used.update(r[0] for r in b)
        yield b

def request(b):
    lines=[[i,r[4],r[5]] for i,r in enumerate(b,1)]
    return [dict(role='system',content=SYSTEM),dict(role='user',content=compact(lines))]

def validate(b,response):
    if not isinstance(response,dict) or set(response)!={'events'}:
        raise ValueError('schema')
    events=response['events']
    if not isinstance(events,list) or len(events)>3:
        raise ValueError('count')
    result=[]
    used=set()
    for topic,action,refs in events:
        if (not isinstance(refs,list) or len(refs)<2 or
            any(type(i)!=int or not 1<=i<=len(b) for i in refs) or
            len(set(refs))!=len(refs) or used.intersection(refs)):
            raise ValueError('refs')
        ev=[b[i-1] for i in refs]
        if not all(topic in r[4] for r in ev) or not any(action in r[5] for r in ev):
            raise ValueError('unsupported')
        used.update(refs)
        result.append(dict(kind='background',text=f'群聊曾提及{topic}相关的{action}话题。',refs=[r[0] for r in ev]))
    return result

def verified(db,ledger,scope,batch,live=None):
    """Review only. Re-check every original and group on each read."""
    entry=ledger.execute("SELECT evidence,result,state FROM legacy_background WHERE batch=? AND scope=? AND state IN ('review','empty','index_only')",
                         (batch,scope)).fetchone()
    if not entry:
        return []
    evidence=json.loads(entry[0])
    if live is None:
        live={r[0]:r for r in rows(db,[i for i,_ in evidence],scope)}
    if not evidence or any(mid not in live or live[mid][3]!=stamp for mid,stamp in evidence):
        return []
    b=[live[mid] for mid,_ in evidence]
    if digest(['background-v1',MODEL,evidence,request(b)])!=batch:
        return []
    if entry[2]=='review':
        return validate(b,json.loads(entry[1]))
    # Empty model results allow a literal shared-topic index, never a factual summary.
    topics=sorted(set.intersection(*(set(r[4]) for r in b)))
    if len(b)<2 or not topics:
        return []
    return [dict(kind='topic_index',topics=topics,refs=[r[0] for r in b])]

def background(db,ledger,scope,phrase,cutoff,budget):
    """Expose only unattributed topic indexes, never review text or source identifiers."""
    if (not re.fullmatch(r'group:[1-9][0-9]*',scope) or not isinstance(phrase,str)
        or not phrase.strip() or len(phrase)>32 or not cutoff or budget<=0):
        return ''
    phrase=phrase.strip().casefold()
    terms={t for t in TOPICS+list(ALIASES) if t.casefold()==phrase}
    terms.update(t for t,p in ALIASES.items() if re.fullmatch(p,phrase))
    if not terms:
        return ''
    batches=ledger.execute("""SELECT batch,evidence FROM legacy_background
        WHERE scope=? AND state IN ('empty','index_only') ORDER BY stamp DESC,batch LIMIT 32""",(scope,)).fetchall()
    ids={i for _,ev in batches for i,_ in json.loads(ev)}
    live={r[0]:r for r in rows(db,ids,scope) if r[2]<cutoff}
    hits={}
    for batch,_ in batches:
        for item in verified(db,ledger,scope,batch,live):
            if item['kind']!='topic_index' or not terms.intersection(item['topics']):
                continue
            label='、'.join(item['topics'])
            hits.setdefault(label,set()).update(item['refs'])
    result=[]
    for label,refs in hits.items():
        line=f'{label}（{len(refs)}条）'
        text='本群旧记录仅提及话题，发言人和结论未知。'+'，'.join(result+[line])
        if len(text.encode())<=min(240,budget):
            result.append(line)
    return '本群旧记录仅提及话题，发言人和结论未知。'+'，'.join(result) if result else ''

def lookup(db,ledger,scope,topic,limit=3):
    """Internal review lookup; caller supplies authenticated group, never a model argument."""
    if not re.fullmatch(r'group:[1-9]\d*',scope) or topic not in TOPICS+list(ALIASES) or not 1<=limit<=5:
        return []
    hits=[]
    for batch, in ledger.execute("""SELECT batch FROM legacy_background WHERE scope=?
          AND state IN ('empty','review','index_only') ORDER BY stamp DESC,batch LIMIT 32""",(scope,)):
        for item in verified(db,ledger,scope,batch):
            if topic in item.get('topics',[]) or topic in item.get('text',''):
                hits.append(item)
                if len(hits)==limit:
                    return hits
    return hits

def audit_turns(db,ledger):
    from whale_tool import anchor,invoke,MAX_CALLS,PAGE_BYTES,TURN_BYTES
    # Use recorded session IDs and the clock of each last real injection.
    mem=sqlite3.connect(':memory:')
    db.backup(mem)
    path=next(r[2] for r in db.execute('PRAGMA database_list') if r[1]=='g')
    mem.execute('ATTACH DATABASE ? AS g',(Path(path).as_uri()+'?mode=ro',))
    mem.execute('DROP TABLE IF EXISTS whale_tool_usage')
    turns=mem.execute("""SELECT session_id,ts,mid FROM g.turn_injections WHERE
        id IN (SELECT max(id) FROM g.turn_injections GROUP BY session_id)
        AND chat_id LIKE 'group:%'""").fetchall()
    topics={}
    for scope,batch in ledger.execute("SELECT scope,batch FROM legacy_background WHERE state IN ('empty','index_only')"):
        for item in verified(mem,ledger,scope,batch):
            topics.setdefault(scope,set()).update(item['topics'])
    valid=expired=positive=bounded=0
    for session,stamp,mid in turns:
        ctx=anchor(mem,session,stamp)
        if not ctx:
            continue
        valid+=1
        assert anchor(mem,session,stamp+300001) is None
        expired+=1
        scope=ctx[0]
        for topic in sorted(topics.get(scope,())):
            args=dict(action='background',phrase=topic)
            def call_at(t):
                return invoke(mem,session,str(mid),args,None,now=t)
            assert not call_at(stamp+300001)
            result=call_at(stamp)
            if not result:
                mem.execute('DELETE FROM whale_tool_usage')
                mem.commit()
                continue
            positive+=1
            sizes=[len(result.encode())]
            for _ in range(MAX_CALLS):
                sizes.append(len(call_at(stamp).encode()))
            used,calls=mem.execute('SELECT used,calls FROM whale_tool_usage WHERE scope=? AND mid=?',
                                   (scope,str(mid))).fetchone()
            assert max(sizes)<=PAGE_BYTES and sum(sizes)==used<=TURN_BYTES
            assert sizes[-1]==0 and (calls==MAX_CALLS or used==TURN_BYTES)
            bounded+=1
            break
    mem.close()
    print('turns',len(turns),'valid',valid,'expired',expired,'positive',positive,'bounded',bounded,flush=True)

def audit(db,ledger):
    from whale_tool import action
    os.environ['WHALE_BACKGROUND_LEDGER']=ledger.execute('PRAGMA database_list').fetchone()[2]
    audit_turns(db,ledger)
    counts={'index':0,'refs':0,'events':0,'revoked':0,'isolated':0}
    counts.update(tool=0,bounded=0,cutoff=0,hidden=0)
    copy=sqlite3.connect(':memory:')
    db.backup(copy)
    copy.execute("ATTACH DATABASE ':memory:' AS g")
    copy.execute('CREATE TABLE g.messages(chat_id,raw_text,chat_type,seq,message_id,user_id,ts,is_bot)')
    copy.executemany("INSERT INTO g.messages VALUES(?,?,?,?,?,?,?,?)",
                     db.execute("SELECT chat_id,raw_text,chat_type,seq,message_id,user_id,ts,is_bot FROM g.messages WHERE chat_type='group'"))
    copy.commit()
    for scope,batch in ledger.execute('SELECT scope,batch FROM legacy_background ORDER BY stamp DESC,batch LIMIT 5'):
        result=verified(db,ledger,scope,batch)
        if not result:
            continue
        if verified(db,ledger,'private:'+scope[6:],batch):
            raise ValueError('scope')
        counts['isolated']+=1
        probes=[]
        for item in result:
            if item['kind']=='topic_index':
                if item not in lookup(db,ledger,scope,item['topics'][0],5):
                    raise ValueError('index')
                counts['index']+=1
                topic=item['topics'][0]
                anchor=db.execute("""SELECT message_id,seq,user_id,ts FROM g.messages
                    WHERE chat_id=? AND chat_type='group' AND is_bot=0 AND message_id IS NOT NULL
                    ORDER BY seq DESC LIMIT 1""",(scope,)).fetchone()
                if not anchor:
                    continue
                args=dict(action='background',phrase=topic)
                ctx=(scope,anchor[0],anchor[1],anchor[2])
                text=action(copy,ctx,args,240,None)
                if background(copy,ledger,scope,topic,1,240):
                    raise ValueError('future')
                counts['cutoff']+=1
                if not text:
                    continue
                if (len(text.encode())>240 or action(copy,ctx,args,1,None)
                    or action(copy,ctx,dict(args,qq=anchor[2]),240,None)):
                    raise ValueError('bounds')
                counts['bounded']+=1
                counts['tool']+=1
                probes.append((ctx,args,text))
            else:
                counts['events']+=1
            counts['refs']+=len(item['refs'])
        if verified(copy,ledger,scope,batch)!=result:
            raise ValueError('snapshot')
        copy.execute('UPDATE memories SET privacy=1 WHERE id=?',(result[0]['refs'][0],))
        if verified(copy,ledger,scope,batch):
            raise ValueError('revoked')
        for ctx,args,text in probes:
            if action(copy,ctx,args,240,None)==text:
                raise ValueError('stale result')
            counts['hidden']+=1
        copy.rollback()
        counts['revoked']+=1
    copy.close()
    print('audit',counts)

def run(home,paid,check=False):
    os.umask(0o077)
    d=home/'whale-memory-review'
    if d.is_symlink() or d.stat().st_mode & 0o077:
        raise PermissionError('private review directory required')
    db=sqlite3.connect((home/'.dsh/memory/memory.db').as_uri()+'?mode=ro',uri=True)
    db.execute('ATTACH DATABASE ? AS g',((home/'whale-gateway/data/gateway.db').as_uri()+'?mode=ro',))
    db.execute('PRAGMA query_only=ON')
    ledger=sqlite3.connect((d/'budget.db').as_uri()+'?mode=rw',uri=True)
    ledger.execute("""CREATE TABLE IF NOT EXISTS legacy_background(
        batch TEXT PRIMARY KEY,scope TEXT,evidence TEXT,state TEXT,result TEXT,stamp INTEGER)""")
    if check:
        audit(db,ledger)
        return
    done={mid for e, in ledger.execute('SELECT evidence FROM legacy_background') for mid,_ in json.loads(e)}
    done.update(mid for refs, in ledger.execute('SELECT refs FROM legacy_review') for mid in json.loads(refs))
    ceiling=int(os.environ.get('WHALE_LEGACY_MAX_ID','0'))
    data=[r for r in rows(db) if r[0] not in done and (not ceiling or r[0]<=ceiling)]
    todo=list(groups(data))
    print('eligible',len(data),'batches',len(todo),'grouped',sum(map(len,todo)),flush=True)
    if not paid or not todo:
        return
    key=next((s.partition('=')[2].strip().strip('"\'') for s in (home/'.dsh/dsh.env').read_text().splitlines()
              if s.partition('=')[0].strip()=='DEEPSEEK_API_KEY'),None)
    turn='legacy-background-'+str(time.time_ns())
    for b in todo:
        evidence=[[r[0],r[3]] for r in b]
        messages=request(b)
        batch=digest(['background-v1',MODEL,evidence,messages])
        if len(compact(messages).encode())+96>1500:
            continue
        live={r[0]:r for r in rows(db)}
        if any(live.get(r[0])!=r for r in b):
            continue
        # A shared topic alone is sufficient for indexing, but not a paid event request.
        if not any(sum(action in r[5] for r in b)>=2 for action in ACTIONS):
            with ledger:
                ledger.execute('INSERT OR IGNORE INTO legacy_background VALUES(?,?,?,?,?,?)',
                    (batch,b[0][1],compact(evidence),'index_only',None,int(time.time())))
            continue
        try:
            response=call(ledger,messages,batch,turn,key,output_limit=120,legacy=True)
        except ValueError as e:
            if str(e)=='budget':
                print('budget_stop')
                break
            raise
        try:
            state='review' if validate(b,response) else 'empty'
        except (ValueError,TypeError):
            state='held'
        with ledger:
            ledger.execute('INSERT OR IGNORE INTO legacy_background VALUES(?,?,?,?,?,?)',
                (batch,b[0][1],compact(evidence),state,compact(response) if state=='review' else None,int(time.time())))
        events=verified(db,ledger,b[0][1],batch)
        print('batch',len(b),state,'events',len(events),'refs',sum(len(x['refs']) for x in events),flush=True)
    print('calls input output micro_cny',*ledger.execute('SELECT count(*),sum(prompt),sum(completion),sum(charge) FROM spend WHERE turn=?',(turn,)).fetchone())

if __name__=='__main__':
    p=argparse.ArgumentParser()
    flags=p.add_mutually_exclusive_group()
    flags.add_argument('--paid',action='store_true')
    flags.add_argument('--audit',action='store_true')
    args=p.parse_args()
    run(Path.home(),args.paid,args.audit)
