#!/usr/bin/env python3
"""记忆每日健康一行。

  python3 mem_health.py            只打印
  python3 mem_health.py --append   同时追加到 $MEM_BASE/health.log

行内字段：
  total 总条数 / active 在用 / superseded 已被取代 / pinned 重要度 critical
  cold 从没被召回 / noedge 没有 about 边（图检索够不着）
  ledger OK|FAIL / pending 采集队列条数 / scan_h flush_h bak_h 各任务距今小时 / recall_mb 召回日志大小
告警（行尾 WARN=...）：ledger!=OK、pending>50、scan 超 13h、备份超 30h、recall 日志超 20MB、noedge>15
"""
import os, sqlite3, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mem_ledger  # noqa: E402

DSH_HOME = os.environ.get('DSH_HOME', os.path.expanduser('~/.dsh'))
BASE = os.environ.get('MEM_BASE', os.path.join(DSH_HOME, 'memory'))
DB = os.environ.get('MEM_DB', os.path.join(BASE, 'memory.db'))
BAKDIR = os.environ.get('MEM_BAK_DIR', os.path.join(BASE, 'bak'))


def age_h(path):
    try:
        return round((time.time() - os.path.getmtime(path)) / 3600, 1)
    except OSError:
        return None


def newest(pattern_dir, prefix):
    try:
        names = sorted(n for n in os.listdir(pattern_dir) if n.startswith(prefix))
    except OSError:
        return None
    return os.path.join(pattern_dir, names[-1]) if names else None


def main():
    con = sqlite3.connect('file:%s?mode=ro' % DB, uri=True)
    q = lambda s: con.execute(s).fetchone()[0]
    total = q('SELECT count(*) FROM memories')
    active = q('SELECT count(*) FROM memories WHERE is_active=1')
    superseded = q('SELECT count(*) FROM memories WHERE is_active=0')
    pinned = q("SELECT count(*) FROM memories WHERE importance='critical'")
    cold = q('SELECT count(*) FROM memories WHERE is_active=1 AND last_recalled_at IS NULL')
    noedge = q("SELECT count(*) FROM memories m WHERE is_active=1 AND privacy=0 AND kind != 'ephemeral' AND NOT EXISTS "
               "(SELECT 1 FROM edges e WHERE e.src_kind='memory' AND e.src_id=m.id AND e.relation='about')")
    con.close()

    ledger = 'MISSING'
    try:
        missing, changed, _n = mem_ledger.check()
        ledger = 'OK' if not missing and not changed else 'FAIL(lost=%d,edited=%d)' % (len(missing), len(changed))
    except Exception as e:  # 账本不存在 / 损坏
        ledger = 'ERR(%s)' % type(e).__name__

    pending = 0
    inbox = os.path.join(BASE, 'inbox.jsonl')
    if os.path.exists(inbox):
        with open(inbox, encoding='utf-8') as f:
            pending = sum(1 for _ in f)

    scan_h = age_h(os.path.join(BASE, 'scan.log'))
    flush_h = age_h(os.path.join(BASE, 'flush.log'))
    bak = newest(BAKDIR, 'memory-')
    bak_h = age_h(bak) if bak else None
    rlog = os.path.join(BASE, 'recall-debug.log')
    recall_mb = round(os.path.getsize(rlog) / 1048576, 1) if os.path.exists(rlog) else 0

    warn = []
    if ledger != 'OK':
        warn.append('ledger')
    if pending > 50:
        warn.append('pending>50')
    if scan_h is None or scan_h > 13:
        warn.append('scan_stale')
    if bak_h is None or bak_h > 30:
        warn.append('backup_stale')
    if recall_mb > 20:
        warn.append('recall_log_big')
    if noedge > 15:
        warn.append('noedge>15')

    line = ('[memory] %s total=%d active=%d superseded=%d pinned=%d cold=%d noedge=%d ledger=%s pending=%d '
            'scan_h=%s flush_h=%s bak_h=%s recall_mb=%s%s') % (
        time.strftime('%Y-%m-%d %H:%M'), total, active, superseded, pinned, cold, noedge, ledger, pending,
        scan_h, flush_h, bak_h, recall_mb, (' WARN=' + ','.join(warn)) if warn else '')
    print(line)
    if '--append' in sys.argv:
        with open(os.path.join(BASE, 'health.log'), 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    return 1 if warn else 0


if __name__ == '__main__':
    sys.exit(main())
