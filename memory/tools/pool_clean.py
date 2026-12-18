"""Dry-run / pilot cleaner for public memories (privacy=0) using local llm.mjs (DeepSeek)."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

SYSTEM_PROMPT = """你是记忆库质量审核员。你会收到一批公有聊天记忆（JSON 数组，含 id/date/kind/content）。
任务：逐条判断保留(keep)、清洗重写(rewrite)或淘汰(drop)，帮助对话系统去掉配置垃圾与无头无尾的碎片。

规则：
1. action="drop" 适用：
   - 系统配置/路径/代码/日志/systemd/端口/API报错/工具调试等技术杂讯；
   - 少于15字且缺少「谁/做什么/背景」的无头无尾水话、单纯感叹、孤立数字或无意义复读；
   - 含明显残缺引用、无法看懂在说什么的片段。
2. action="rewrite" 适用：
   - 确有价值（人物偏好、约定规矩、重要事件、明确事实），但表述啰嗦、含杂讯或格式零散；
   - 将其整理成 1 句自然清晰的中文陈述（20~60字），保留原文已有的时间/地点(或群)/人物三要素；
   - 严禁脑补、杜撰原文没有的时间、地点、人名或细节！
3. action="keep" 适用：
   - 本身已经完整、自然、有信息量且可直接融入对话。

只输出 JSON 对象：
{"decisions":[{"id":123,"action":"keep|rewrite|drop","reason":"10字内原因","clean":"仅rewrite时填重写后句子"}]}"""


def call_llm(llm_script, items):
    payload = {
        'system': SYSTEM_PROMPT,
        'prompt': json.dumps(items, ensure_ascii=False),
        'model': os.environ.get('WHALE_CLEAN_MODEL', 'deepseek-flash'),
        'jsonMode': True,
        'maxTokens': 2200,
        'temperature': 0.1,
        'timeout': 80,
    }
    proc = subprocess.run(
        ['node', str(llm_script)],
        input=json.dumps(payload, ensure_ascii=False),
        text=True,
        capture_output=True,
        timeout=90,
    )
    if proc.returncode != 0:
        raise RuntimeError(f'llm.mjs failed ({proc.returncode}): {proc.stderr[:200]}')
    data = json.loads(proc.stdout)
    if not data.get('ok'):
        raise RuntimeError(f'llm.mjs error: {data.get("error")}')
    return data


def select_pilot_batches(db):
    # Batch 1: suspected config/tech noise & short fragments (public only, privacy=0)
    b1 = db.execute("""
        SELECT id, substr(coalesce(created_at,''),1,10) AS date, kind, content
        FROM memories
        WHERE privacy=0 AND is_active=1 AND retired=0
          AND id NOT IN (SELECT legacy FROM whale_scoped)
          AND (
            content LIKE '%/root/%' OR content LIKE '%.mjs%' OR content LIKE '%.json%'
            OR content LIKE '%cordis%' OR content LIKE '%systemd%' OR content LIKE '%127.0.0.1%'
            OR content LIKE '%whale-gateway%' OR content LIKE '%dsh-web%'
            OR (kind='ephemeral' AND length(trim(content)) < 18)
          )
        ORDER BY id DESC LIMIT 20
    """).fetchall()
    seen = {r[0] for r in b1}
    # Batch 2: mixed note/fact/rule/ephemeral sample
    b2 = db.execute("""
        SELECT id, substr(coalesce(created_at,''),1,10) AS date, kind, content
        FROM memories
        WHERE privacy=0 AND is_active=1 AND retired=0
          AND id NOT IN (SELECT legacy FROM whale_scoped)
          AND id NOT IN ({})
        ORDER BY (id * 2654435761) % 100003 LIMIT 20
    """.format(','.join(str(x) for x in seen) or '-1')).fetchall()
    to_dicts = lambda rows: [dict(id=r[0], date=r[1], kind=r[2], content=r[3][:220]) for r in rows]
    return [('noise_and_short', to_dicts(b1)), ('mixed_sample', to_dicts(b2))]


def select_apply_rows(db, limit=0):
    sql = """
        SELECT id, substr(coalesce(created_at,''),1,10) AS date, kind, content
        FROM memories
        WHERE privacy=0 AND is_active=1 AND retired=0
          AND id NOT IN (SELECT legacy FROM whale_scoped)
        ORDER BY id ASC
    """
    if limit > 0:
        sql += f' LIMIT {int(limit)}'
    return [dict(id=r[0], date=r[1], kind=r[2], content=r[3][:220]) for r in db.execute(sql).fetchall()]


def call_llm_with_retry(llm_script, items):
    try:
        return call_llm(llm_script, items)
    except Exception:
        return call_llm(llm_script, items)


def run_apply(args):
    audit_path = Path(args.audit)
    audit_path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(str(Path(args.db).resolve()), timeout=10.0)
    db.execute('PRAGMA busy_timeout=10000')
    rows = select_apply_rows(db, limit=args.limit)
    bs = max(1, int(args.batch_size))
    batches = [rows[i:i + bs] for i in range(0, len(rows), bs)]
    summary = {
        'total_rows': len(rows),
        'batches': len(batches),
        'keep': 0,
        'rewrite': 0,
        'drop': 0,
        'skipped': 0,
        'failed_batches': 0,
        'input_tokens': 0,
        'output_tokens': 0,
    }
    with audit_path.open('w', encoding='utf-8') as audit_f, ThreadPoolExecutor(max_workers=max(1, int(args.workers))) as pool:
        future_map = {pool.submit(call_llm_with_retry, args.llm, b): (idx, b) for idx, b in enumerate(batches)}
        for fut in as_completed(future_map):
            idx, items = future_map[fut]
            by_id = {x['id']: x for x in items}
            try:
                res = fut.result()
            except Exception as err:
                summary['failed_batches'] += 1
                summary['skipped'] += len(items)
                audit_f.write(json.dumps({'batch': idx, 'error': str(err), 'ids': [x['id'] for x in items]}, ensure_ascii=False) + '\n')
                audit_f.flush()
                continue
            usage = res.get('usage') or {}
            summary['input_tokens'] += int(usage.get('prompt_tokens') or usage.get('input_tokens') or 0)
            summary['output_tokens'] += int(usage.get('completion_tokens') or usage.get('output_tokens') or 0)
            decisions = res.get('json', {}).get('decisions', [])
            seen_ids = set()
            with db:
                for d in decisions:
                    mid = d.get('id')
                    if mid not in by_id or mid in seen_ids:
                        continue
                    seen_ids.add(mid)
                    orig = by_id[mid]
                    act = d.get('action')
                    clean = (d.get('clean') or '').strip() if isinstance(d.get('clean'), str) else ''
                    applied = False
                    if act == 'drop':
                        db.execute('UPDATE memories SET retired=1, is_active=0 WHERE id=? AND privacy=0', (mid,))
                        summary['drop'] += 1
                        applied = True
                    elif act == 'rewrite' and len(clean) >= 8:
                        db.execute('UPDATE memories SET content=? WHERE id=? AND privacy=0', (clean, mid))
                        summary['rewrite'] += 1
                        applied = True
                    elif act == 'keep':
                        summary['keep'] += 1
                        applied = True
                    else:
                        summary['skipped'] += 1
                    audit_f.write(json.dumps({
                        'id': mid,
                        'kind': orig['kind'],
                        'date': orig['date'],
                        'action': act,
                        'reason': d.get('reason', ''),
                        'before': orig['content'],
                        'after': clean if act == 'rewrite' else '',
                        'applied': applied,
                    }, ensure_ascii=False) + '\n')
                missing = set(by_id) - seen_ids
                for mid in sorted(missing):
                    summary['skipped'] += 1
                    audit_f.write(json.dumps({'id': mid, 'action': 'missing', 'before': by_id[mid]['content'], 'applied': False}, ensure_ascii=False) + '\n')
            audit_f.flush()
    db.close()
    print(json.dumps(summary, ensure_ascii=False, indent=2))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--pilot', action='store_true', help='Run 2 read-only pilot batches (40 rows) and write report')
    ap.add_argument('--apply', action='store_true', help='Batch clean public non-scoped active memories in place')
    ap.add_argument('--db', default=os.environ.get('WHALE_MEMORY_DB', '/root/.dsh/memory/memory.db'))
    ap.add_argument('--llm', default=os.environ.get('WHALE_LLM_SCRIPT', '/root/.dsh/memory/p1/llm.mjs'))
    ap.add_argument('--out', default='/root/whale-memory-review/pool-clean-pilot.json')
    ap.add_argument('--audit', default='/root/whale-memory-review/pool-clean-applied.jsonl')
    ap.add_argument('--batch-size', type=int, default=30)
    ap.add_argument('--workers', type=int, default=4)
    ap.add_argument('--limit', type=int, default=0)
    args = ap.parse_args()

    if args.apply:
        run_apply(args)
        return
    if not args.pilot:
        print('Specify --pilot or --apply.', file=sys.stderr)
        sys.exit(2)

    db = sqlite3.connect(f'file:{Path(args.db).resolve()}?mode=ro', uri=True)
    batches = select_pilot_batches(db)
    report = {'batches': [], 'summary': {'keep': 0, 'rewrite': 0, 'drop': 0, 'input_tokens': 0, 'output_tokens': 0}}
    for label, items in batches:
        if not items:
            continue
        res = call_llm(args.llm, items)
        by_id = {x['id']: x for x in items}
        decisions = res.get('json', {}).get('decisions', [])
        usage = res.get('usage') or {}
        report['summary']['input_tokens'] += int(usage.get('prompt_tokens') or usage.get('input_tokens') or 0)
        report['summary']['output_tokens'] += int(usage.get('completion_tokens') or usage.get('output_tokens') or 0)
        cleaned = []
        for d in decisions:
            act = d.get('action')
            if act in ('keep', 'rewrite', 'drop'):
                report['summary'][act] += 1
            orig = by_id.get(d.get('id'), {})
            cleaned.append({
                'id': d.get('id'),
                'kind': orig.get('kind'),
                'date': orig.get('date'),
                'action': act,
                'reason': d.get('reason', ''),
                'before': orig.get('content', ''),
                'after': d.get('clean', '') if act == 'rewrite' else '',
            })
        report['batches'].append({'label': label, 'count': len(items), 'usage': usage, 'decisions': cleaned})

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
