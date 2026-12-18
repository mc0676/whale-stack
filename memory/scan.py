#!/usr/bin/env python3
"""从桥 /bridge/export 增量拉取洁净消息，喂给 capture。游标按 bridgeSeq 持久化。

不再解压 .zstd 会话文件：桥已把群/私聊流水按 seq 落库、剥离 <user_message> 与
注入块，隐私边界由桥字段硬保障（private 只收可信用户，group 带 nick+userId 作为见闻）。
"""
import json, os, re, urllib.request, importlib.util

# 所有路径与白名单均可通过环境变量覆盖，避免硬编码本机值。
STATE = os.environ.get('WHALE_SCAN_STATE', '/data/memory/scan-state.json')
BRIDGE = os.environ.get('WHALE_BRIDGE_URL', 'http://127.0.0.1:3010/bridge')
MG_PATH = os.environ.get('WHALE_MEMORY_GRAPH', '/data/memory/memory_graph.py')
# 可信私聊 QQ 白名单：环境变量分隔，缺省空集合（严格模式：不接收任何私聊）
TRUSTED_QQS = {q.strip() for q in os.environ.get('WHALE_TRUSTED_QQS', '').split(',') if q.strip()}
DROP_TEXT_RE = re.compile(r'Current runtime context|MNEMON RUNTIME MEMORY SNAPSHOT|<system-reminder>|\[记忆\]|\[model changed:|本轮运行失败|处理失败|上下文已压缩')

spec = importlib.util.spec_from_file_location('mg', MG_PATH)
mg = importlib.util.module_from_spec(spec); spec.loader.exec_module(mg)

def load_state():
    try: return json.load(open(STATE))
    except Exception: return {}

def save_state(s):
    json.dump(s, open(STATE, 'w'), ensure_ascii=False, indent=1)

def fetch_export(since_seq, limit=200):
    url = f'{BRIDGE}/export?sinceSeq={since_seq}&limit={limit}&excludeBot=1'
    req = urllib.request.Request(url)
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode('utf-8', 'replace'))

def main():
    mg.init()  # 首次扫描旧库时补齐来源字段和提起计数表。
    st = load_state()
    since = st.get('bridgeSeq', 0)
    total = 0; queued = 0; mentioned = 0
    while True:
        try:
            data = fetch_export(since)
        except Exception as e:
            print(f'读桥失败（sinceSeq={since}）: {e}')
            break
        items = data.get('items', [])
        if not items:
            break
        for it in items:
            chat_type = it.get('chatType', '')
            user_id = str(it.get('userId', ''))
            text = (it.get('text') or '').strip()
            if not text or DROP_TEXT_RE.search(text):
                continue
            # 隐私边界：私聊只收可信白名单内的用户；群消息桥已做归属（带 nick+userId），全部可作为见闻候选
            if chat_type == 'private' and user_id not in TRUSTED_QQS:
                continue
            chat_id = str(it.get('chatId', ''))
            src = f"chat:{chat_id}"
            meta = {
                'chatType': chat_type,
                'chatId': chat_id,
                'userId': user_id,
                'nick': str(it.get('nick') or ''),
                'seq': it.get('seq') or 0,
            }
            if mg.track_mentions(text, meta):
                mentioned += 1
            r = mg.capture(text, src, meta)
            total += 1
            if r == 'queued':
                queued += 1
        since = data.get('nextSeq', since)
        if len(items) < 200:
            break
    st['bridgeSeq'] = since
    save_state(st)
    print(f'扫描完成：{total} 条消息，{queued} 条进队列，{mentioned} 次真实提起（bridgeSeq={since}）')
    if queued > 0:
        print('（队列里已有东西，记得跑 flush）')

if __name__ == '__main__':
    main()
