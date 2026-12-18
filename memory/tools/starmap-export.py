#!/usr/bin/env python3
"""导出记忆星图数据到博客目录，供页面 fetch。

所有路径均可通过环境变量覆盖：
  WHALE_MEMORY_DB  — memory.db 路径（缺省 $DSH_HOME/memory/memory.db）
  WHALE_STARMAP_OUT — 输出 JSON 路径（缺省 stdout）
"""
import json, math, os, sys

DSH_HOME = os.environ.get('DSH_HOME', os.path.expanduser('~/.dsh'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from memory_graph import conn, decay_factor, ensure_decay_column  # noqa: E402

OUT = os.environ.get('WHALE_STARMAP_OUT', '')
DB = os.environ.get('WHALE_MEMORY_DB', os.path.join(DSH_HOME, 'memory', 'memory.db'))
os.environ.setdefault('WHALE_MEMORY_DB', DB)


def build():
    c = conn(); ensure_decay_column(c)
    mem = {r['id']: r for r in c.execute('select id, content, kind, last_recalled_at, created_at, is_active, context from memories where is_active=1 and privacy=0')}
    deg = {}
    for e in c.execute('select src_kind,src_id,dst_kind,dst_id from edges'):
        for k, i in ((e['src_kind'], e['src_id']), (e['dst_kind'], e['dst_id'])):
            deg[(k, i)] = deg.get((k, i), 0) + 1
    nodes = [{'id': 'self', 'label': 'BOT', 'kind': 'self', 'x': 0, 'y': 0, 'z': 0, 'bright': 1.0, 'w': 1.0}]
    idx = {}
    items = []
    for r in c.execute("select id,name from entities where kind='concept'"):
        items.append(('entity', r['id'], r['name'], 'concept', 0.5 + 0.5 * min(1.0, deg.get(('entity', r['id']), 0) / 10), 0.9))
    for mid, r in mem.items():
        d = decay_factor(r['kind'], r['last_recalled_at'], r['created_at'])
        w = min(1.0, 0.45 * d + 0.55 * min(1.0, deg.get(('memory', mid), 0) / 12))
        items.append(('memory', mid, r['content'], r['kind'], w, 0.35 + 0.65 * d, r['context']))
    N = len(items); golden = math.pi * (3 - math.sqrt(5))
    for i, it in enumerate(items):
        k, eid, label, kind, w, bright = it[:6]
        ctx = it[6] if len(it) > 6 else None
        y = 1 - (i / max(1, N - 1)) * 2
        rad = math.sqrt(max(0.0, 1 - y * y)); th = golden * i
        x = math.cos(th) * rad; z = math.sin(th) * rad
        rr = 0.52 + 0.44 * (1.0 - w)
        nid = f'{k}:{eid}'
        nodes.append({'id': nid, 'label': label[:26], 'full': label, 'ctx': ctx or '', 'kind': kind,
                      'x': round(x * rr, 4), 'y': round(y * rr, 4), 'z': round(z * rr, 4),
                      'bright': round(bright, 3), 'w': round(w, 3)})
        idx[(k, eid)] = nid
    links = []; seen = set()
    for e in c.execute('select src_kind,src_id,dst_kind,dst_id,confidence from edges'):
        a = idx.get((e['src_kind'], e['src_id'])); b = idx.get((e['dst_kind'], e['dst_id']))
        if not a or not b or a == b: continue
        k = tuple(sorted((a, b)))
        if k in seen: continue
        seen.add(k); links.append([a, b, round(float(e['confidence'] or 0.5), 2)])
    return {'nodes': nodes, 'links': links, 'generated': __import__('time').strftime('%Y-%m-%d %H:%M:%S')}


if __name__ == '__main__':
    data = build()
    if OUT:
        os.makedirs(os.path.dirname(OUT) or '.', exist_ok=True)
        json.dump(data, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False)
        print('written', OUT)
    else:
        json.dump(data, sys.stdout, ensure_ascii=False)
        print()
