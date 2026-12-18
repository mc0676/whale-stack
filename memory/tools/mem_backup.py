#!/usr/bin/env python3
"""记忆库每日备份：用 sqlite 在线备份接口（库正在被写也安全），备份后做完整性检查，只留最近 N 份。

  python3 mem_backup.py            备份 memory.db 和 ledger.json 到 $MEM_BAK_DIR
只清理本脚本自己生成的 memory-YYYYMMDD-HHMM.db / ledger-YYYYMMDD-HHMM.json，不碰别的文件。
"""
import glob, os, shutil, sqlite3, sys, time

# 所有路径均可通过环境变量覆盖，缺省与 DSH_HOME 对齐。
DSH_HOME = os.environ.get('DSH_HOME', os.path.expanduser('~/.dsh'))
DB = os.environ.get('MEM_DB', os.path.join(DSH_HOME, 'memory', 'memory.db'))
LEDGER = os.environ.get('MEM_LEDGER', os.path.join(DSH_HOME, 'memory', 'ledger.json'))
BAKDIR = os.environ.get('MEM_BAK_DIR', os.path.join(DSH_HOME, 'memory', 'bak'))
KEEP = int(os.environ.get('MEM_BAK_KEEP', '14'))


def main():
    os.makedirs(BAKDIR, exist_ok=True)
    os.chmod(BAKDIR, 0o700)
    stamp = time.strftime('%Y%m%d-%H%M')
    dst = os.path.join(BAKDIR, 'memory-%s.db' % stamp)
    src = sqlite3.connect('file:%s?mode=ro' % DB, uri=True)
    out = sqlite3.connect(dst)
    src.backup(out)
    out.close()
    src.close()
    chk = sqlite3.connect('file:%s?mode=ro' % dst, uri=True)
    ok = chk.execute('PRAGMA integrity_check').fetchone()[0]
    n = chk.execute('SELECT count(*) FROM memories').fetchone()[0]
    chk.close()
    if ok != 'ok':
        print('❌ 备份完整性检查失败: %s（%s）' % (ok, dst))
        return 1
    os.chmod(dst, 0o600)
    if os.path.exists(LEDGER):
        shutil.copy2(LEDGER, os.path.join(BAKDIR, 'ledger-%s.json' % stamp))
        os.chmod(os.path.join(BAKDIR, 'ledger-%s.json' % stamp), 0o600)
    for pat in ('memory-????????-????.db', 'ledger-????????-????.json'):
        files = sorted(glob.glob(os.path.join(BAKDIR, pat)))
        for old in files[:-KEEP]:
            os.remove(old)
    print('备份 OK：%s（%d 条，完整性 ok），保留最近 %d 份' % (dst, n, KEEP))
    vacuum_main()
    return 0


def vacuum_main():
    """备份成功后回收碎片：物理删会留下空闲页，auto_vacuum=0 时只有整库 VACUUM 能缩小文件。"""
    if os.environ.get('MEM_VACUUM', '1') == '0':
        print('跳过 VACUUM（MEM_VACUUM=0）')
        return
    con = sqlite3.connect(DB)
    try:
        before = os.path.getsize(DB)
        free_before = con.execute('PRAGMA freelist_count').fetchone()[0]
        con.execute('PRAGMA optimize')
        con.execute('VACUUM')
        after = os.path.getsize(DB)
        print('VACUUM OK：空闲页 %d → %d，文件 %.2f → %.2f MB'
              % (free_before, con.execute('PRAGMA freelist_count').fetchone()[0],
                 before / 1048576.0, after / 1048576.0))
    finally:
        con.close()


if __name__ == '__main__':
    sys.exit(main())
