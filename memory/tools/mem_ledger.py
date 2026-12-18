#!/usr/bin/env python3
"""记忆账本：给每条记忆记一个 sha256 指纹，证明没丢、没被偷偷改过。

  python3 mem_ledger.py init     第一次建账本（已存在则拒绝，不覆盖）
  python3 mem_ledger.py sync     补新增，标记删除及重新出现的记录，保留活跃项原始哈希
  python3 mem_ledger.py verify   核对活跃记录的存在性及哈希
  python3 mem_ledger.py rebase   确认当前库可信后，按当前内容重建账本

顺序纪律：先 sync 再 verify，反过来会把新记忆误报成「丢了」。
账本只存哈希和长度，不存正文。
注意：flush 的 update 只把旧条目标成失效（is_active=0），不改原文，所以失效条目照样对账。
"""
import hashlib, json, os, sqlite3, sys, time

DSH_HOME = os.environ.get('DSH_HOME', os.path.expanduser('~/.dsh'))
DB = os.environ.get('MEM_DB', os.path.join(DSH_HOME, 'memory', 'memory.db'))
LEDGER = os.environ.get('MEM_LEDGER', os.path.join(DSH_HOME, 'memory', 'ledger.json'))


def sha(text):
    return hashlib.sha256((text or '').encode('utf-8')).hexdigest()


def read_rows():
    con = sqlite3.connect('file:%s?mode=ro' % DB, uri=True)
    try:
        return {str(i): (c or '') for i, c in con.execute('SELECT id, content FROM memories')}
    finally:
        con.close()


def load():
    with open(LEDGER, encoding='utf-8') as f:
        return json.load(f)


def save(data):
    tmp = LEDGER + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=1, sort_keys=True)
    os.chmod(tmp, 0o600)
    os.replace(tmp, LEDGER)


def _write_baseline():
    now = time.strftime('%Y-%m-%dT%H:%M:%S')
    rows = read_rows()
    data = {'version': 2, 'created': now,
            'entries': {i: {'sha256': sha(t), 'len': len(t), 'added': now, 'status': 'active'} for i, t in rows.items()}}
    save(data)
    return len(rows)


def cmd_init():
    if os.path.exists(LEDGER):
        print('账本已存在，拒绝覆盖：%s（要补新记忆用 sync）' % LEDGER)
        return 2
    count = _write_baseline()
    print('账本建好：%d 条 → %s' % (count, LEDGER))
    return 0


def cmd_sync():
    if not os.path.exists(LEDGER):
        print('没有账本，先 init')
        return 2
    data = load()
    now = time.strftime('%Y-%m-%dT%H:%M:%S')
    rows = read_rows()
    added = revived = deleted = 0
    for i, t in rows.items():
        e = data['entries'].get(i)
        if e is None:
            data['entries'][i] = {'sha256': sha(t), 'len': len(t), 'added': now, 'status': 'active'}
            added += 1
        elif e.get('status') == 'deleted':
            # 行 id 被复用（物理删后 SQLite 可能复用）：按新内容重新激活
            e.update({'sha256': sha(t), 'len': len(t), 'added': now, 'status': 'active'})
            e.pop('deleted', None)
            revived += 1
    for i, e in data['entries'].items():
        e.setdefault('status', 'active')
        if i not in rows and e.get('status', 'active') != 'deleted':
            e['status'] = 'deleted'
            e['deleted'] = now
            deleted += 1
    data['version'] = 2
    save(data)
    print('sync：新增 %d，恢复 %d，标记删除 %d，账本共 %d 条' % (added, revived, deleted, len(data['entries'])))
    return 0


def check():
    """返回 (missing, changed, total)；只校验 status=active 的条目。"""
    data = load()
    rows = read_rows()
    missing, changed = [], []
    active = 0
    for i, e in data['entries'].items():
        if e.get('status', 'active') == 'deleted':
            continue
        active += 1
        if i not in rows:
            missing.append(i)
        elif sha(rows[i]) != e['sha256']:
            changed.append(i)
    return sorted(missing, key=int), sorted(changed, key=int), active


def cmd_verify():
    if not os.path.exists(LEDGER):
        print('没有账本，先 init')
        return 2
    missing, changed, total = check()
    if not missing and not changed:
        print('账本核对通过：%d 条 active' % total)
        return 0
    if missing:
        print('❌ 丢失 %d 条: %s' % (len(missing), missing[:20]))
    if changed:
        print('❌ 正文被改 %d 条: %s' % (len(changed), changed[:20]))
    return 1


def cmd_rebase():
    """把当前库内容当作可信基线，整本重新哈希（清掉历史 edited 告警）。
    用于确认「之前的 content 改动都是合法的正常演进」之后重建基线。"""
    count = _write_baseline()
    print('账本重设：%d 条 → %s' % (count, LEDGER))
    return 0


if __name__ == '__main__':
    fn = {'init': cmd_init, 'sync': cmd_sync, 'verify': cmd_verify, 'rebase': cmd_rebase}.get(sys.argv[1] if len(sys.argv) > 1 else '')
    if not fn:
        print(__doc__)
        sys.exit(2)
    sys.exit(fn())
