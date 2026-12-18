"""Private SQLite migration. Stop all writers first for a consistent multi-file cut."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
from contextlib import closing

ROOT=Path(__file__).resolve().parents[1]
FILES={'gateway.db':'WHALE_GATEWAY_DB','memory/memory.db':'WHALE_MEMORY_DB',
       'memory/formation.db':'WHALE_FORMATION_LEDGER','memory/background.db':'WHALE_BACKGROUND_LEDGER',
       'budget.db':'WHALE_BUDGET_DB'}


def digest(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda:f.read(262144),b''):
            h.update(chunk)
    return h.hexdigest()


def check(path):
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)) as db:
        if db.execute('pragma quick_check').fetchall()!=[('ok',)]:
            raise ValueError('SQLite integrity check failed')


def verify(folder):
    manifest=folder/'snapshot.json'
    if manifest.is_symlink() or manifest.stat().st_size>8192:
        raise ValueError('invalid manifest')
    meta=json.loads(manifest.read_text(encoding='utf8'))
    records=meta['files']
    if meta.get('version')!=1 or not isinstance(records,dict) or not records or set(records)-FILES.keys():
        raise ValueError('invalid file list')
    for name,expected in records.items():
        p=folder/name
        if p.resolve()!=p or not p.is_file() or digest(p)!=expected:
            raise ValueError('invalid snapshot file: '+name)
        check(p)
    return records


def publish(files,target,restore=False):
    if target.exists() or target.is_symlink() or target.is_relative_to(ROOT) or not files:
        raise ValueError('use a new external directory and a nonempty source')
    target.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    tmp=Path(tempfile.mkdtemp(dir=target.parent,prefix='.whale-'))
    try:
        sums={}
        for name,src in files.items():
            dst=tmp/name
            dst.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
            if restore:
                shutil.copyfile(src,dst)
            else:
                with closing(sqlite3.connect(src.as_uri()+'?mode=ro',uri=True)) as db, closing(sqlite3.connect(dst)) as out:
                    db.backup(out)
                    out.execute('PRAGMA journal_mode=DELETE')
            dst.chmod(0o600)
            check(dst)
            sums[name]=digest(dst)
            if restore and sums[name]!=restore[name]:
                raise ValueError('source changed during restore')
        if not restore:
            (tmp/'snapshot.json').write_text(json.dumps(dict(version=1,files=sums)),encoding='utf8')
            verify(tmp)
        if target.exists() or target.is_symlink():
            raise FileExistsError('destination now exists')
        tmp.rename(target)
    finally:
        if tmp.exists():
            shutil.rmtree(tmp)


def main():
    os.umask(0o077)
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('action',choices=['backup','verify','restore'])
    cli.add_argument('--snapshot',type=Path,required=True)
    mode=cli.add_mutually_exclusive_group()
    mode.add_argument('--data',type=Path,help='installed data directory, new on restore')
    mode.add_argument('--from-env',action='store_true',help='use explicit database variables on legacy hosts')
    a=cli.parse_args()
    folder=a.snapshot.resolve()
    if folder.is_relative_to(ROOT) or a.snapshot.is_symlink():
        cli.error('choose a private location outside the source tree')
    if a.action=='backup':
        if a.from_env:
            files={n:Path(os.environ[k]).absolute() for n,k in FILES.items() if os.getenv(k)}
        elif a.data:
            root=a.data.resolve()
            if root.is_relative_to(ROOT) or folder.is_relative_to(root):
                cli.error('keep snapshots separate from runtime data and source')
            files={n:root/n for n in FILES if (root/n).is_file()}
        else:
            cli.error('provide --data or --from-env')
        if not files or len(set(files.values()))!=len(files) or any(p.resolve()!=p or not p.is_file() for p in files.values()):
            cli.error('missing, duplicate or linked database')
        publish(files,folder)
    else:
        files=verify(folder)
        if a.action=='restore':
            if not a.data or a.data.is_symlink() or a.data.resolve().is_relative_to(folder):
                cli.error('provide a new --data directory outside the snapshot')
            publish({n:folder/n for n in files},a.data.resolve(),files)
    print(a.action,'ok',sorted(files))


if __name__=='__main__':
    main()
