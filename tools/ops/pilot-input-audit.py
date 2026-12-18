"""Read-only P1 audit. Emit counts only, never session IDs, paths or message text."""
import difflib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess


def overlap(card, instructions):
    shared = difflib.SequenceMatcher(None, card, instructions, autojunk=False)
    blocks = [m.size for m in shared.get_matching_blocks() if m.size >= 10]
    lines = lambda x: {s.strip() for s in x.splitlines() if len(s.strip()) >= 7}
    return dict(card_chars=len(card), workspace_chars=len(instructions),
                same_lines=len(lines(card) & lines(instructions)), shared_runs=blocks)


def read_tail(path):
    magic = bytes.fromhex('28b52ffd')
    with path.open('rb') as f:
        f.seek(-min(os.fstat(f.fileno()).st_size, 512 * 1024), 2)
        frames = f.read(512 * 1024).split(magic)[1:][-96:]
    if not frames:
        return []
    result = subprocess.run(['zstd', '-dcq'], input=magic + magic.join(frames),
                            capture_output=True, timeout=5, check=True)
    return [json.loads(line) for line in result.stdout.splitlines() if line]


def summarize(events, stamp):
    starts = [i for i, e in enumerate(events) if e['type']=='turn/start' and e['time']<=stamp]
    if not starts:
        return {'status':'no_matching_start'}
    start = starts[-1]
    end = next((i for i in range(start+1,len(events))
                if events[i]['type'] in ('turn/start','turn/end')), None)
    if end is None or events[end]['type']!='turn/end':
        return {'status':'incomplete'}
    turn = events[start]['data']['turn']
    if events[end]['time'] < stamp or events[end]['data']['turn']!=turn:
        return {'status':'time_mismatch'}
    text_lengths = {}
    steps = []
    seen_calls = set()
    for e in events[start:end]:
        kind, data = e['type'], e['data']
        if kind=='step/start':
            steps.append(dict(headers=[], requests=0, usage=[]))
        elif kind in ('system/message','user/message'):
            m=data.get('message',data)
            key=(m.get('source') or {}).get('kind')
            if key not in ('system-prompt','runtime-context','agent-instructions','time-context',
                           'model-selection','plugin:dsh-onebot','plugin:dsh-bridge-context'):
                key='other'
            size=sum(len(v.get('text','')) for v in m['content'] if isinstance(v,dict))
            text_lengths.setdefault(key,[]).append(size)
        elif kind=='request/header':
            tools=data['header'].get('tools')
            if isinstance(tools,list):
                steps[-1]['headers'].append(dict(count=len(tools),
                    directory=any(t.get('name')=='whale_open' for t in tools),
                    bytes=len(json.dumps(tools, ensure_ascii=False, separators=(',',':')).encode())))
        elif kind=='tool/call' and steps:
            name=data.get('name')
            key=(name,json.dumps(data.get('arguments'),sort_keys=True))
            steps[-1].setdefault('calls',[]).append(dict(
                group=name if name in ('whale_open','bash','read','edit','qq_group_history',
                    'read_page','x_search') else 'other', repeated=key in seen_calls))
            seen_calls.add(key)
        elif kind=='tool/result' and steps:
            content=(data.get('message') or {}).get('content')
            if content is not None:
                steps[-1].setdefault('result_bytes',[]).append(
                    len(json.dumps(content,ensure_ascii=False,separators=(',',':')).encode()))
        elif kind=='request/context':
            steps[-1]['requests']+=1
        elif kind=='assistant/message':
            usage=data.get('usage') or {}
            keys=('inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens')
            steps[-1]['usage'].append({k:usage[k] for k in keys if type(usage.get(k)) is int})
    # Headers and prompts may be projected from earlier turns. Missing events
    # mean unknown, never zero. Do not infer a billed cost from a session log.
    report=dict(status='matched', new_text_chars=text_lengths, steps=steps)
    if steps and all(s['requests']==len(s['usage'])==1 for s in steps):
        for key in ('inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens'):
            if all(key in s['usage'][0] for s in steps):
                report[key]=sum(s['usage'][0][key] for s in steps)
    return report


def audit():
    pilot=os.environ['WHALE_PILOT_CHAT']
    if not re.fullmatch(r'group:[1-9][0-9]*', pilot):
        return {'status':'invalid_scope'}
    path=Path(os.environ['WHALE_GATEWAY_DB']).resolve()
    db=sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=2)
    try:
        row=db.execute('SELECT session_id,ts FROM turn_injections WHERE chat_id=? ORDER BY id DESC LIMIT 1',
                       (pilot,)).fetchone()
    finally:
        db.close()
    if not row:
        return {'status':'no_sample'}
    sid,stamp=row
    if not re.fullmatch('onebot-group-'+pilot[6:]+r'(?:-[\w-]+)?',sid):
        return {'status':'session_mismatch'}
    root=Path.home()/'.dsh'
    folder=(root/'sessions/--root--').resolve()
    path=(folder/sid/'session.v4.jsonl.zstd').resolve()
    if not path.is_relative_to(folder) or not path.is_file():
        return {'status':'unavailable'}
    result=summarize(read_tail(path),stamp)
    if 'WHALE_AUDIT_SINCE_MS' in os.environ:
        result['after_release']=stamp>=int(os.environ['WHALE_AUDIT_SINCE_MS'])
    card,workspace=root/'persona-card.md',Path.home()/'AGENTS.md'
    if card.is_file() and workspace.is_file():
        result['current_files']=overlap(card.read_text().strip(),workspace.read_text().strip())
    return result


if __name__=='__main__':
    try:
        print(json.dumps(audit()))
    except Exception as error:
        print(json.dumps({'status':'unavailable','error':type(error).__name__}))
        raise SystemExit(1) from None
