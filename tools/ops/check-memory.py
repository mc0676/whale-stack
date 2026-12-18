"""One read-only SSH run. Only aggregate metrics leave the server."""
import argparse
import base64
import inspect
import json
from pathlib import Path
import subprocess


def check(source):
    import sqlite3
    import sys
    import time
    import urllib.request

    def offline(*args, **kwargs):
        raise RuntimeError('offline')

    urllib.request.urlopen = offline
    namespace = {}
    exec(compile(source, 'local-batch', 'exec'), namespace)
    request = namespace['request']
    compact = namespace['compact']
    folder = Path('/root/whale-memory-review')
    rows = json.loads((folder / 'conversation-1.json').read_text())
    src = sqlite3.connect('file:memory.db?mode=ro', uri=True)
    src.execute("ATTACH 'file:/root/whale-gateway/data/gateway.db?mode=ro' AS g")
    src.execute('PRAGMA query_only=ON')
    ledger = sqlite3.connect((folder/'budget.db').as_uri()+'?mode=ro', uri=True)
    original, before, batch = request(rows)
    shorter, after, _ = request(rows,short=True)
    assert before == after and original[1] == shorter[1]
    record = ledger.execute('SELECT * FROM spend WHERE batch=?',(batch,)).fetchone()
    if not record or not record[-1]:
        raise RuntimeError('fixture unavailable')
    db = sqlite3.connect(':memory:')
    db.execute(ledger.execute("SELECT sql FROM sqlite_master WHERE name='spend'").fetchone()[0])
    db.execute('INSERT INTO spend VALUES(?,?,?,?,?,?,?)',record)
    db.commit()
    namespace['init_queue'](db)
    enqueue = namespace['enqueue']
    assert enqueue(db,src,rows)==len(rows) and enqueue(db,src,rows)==0
    scope=rows[0]['chat_id']
    last=src.execute('SELECT max(ts) FROM g.messages WHERE chat_id=? AND is_bot=0',(scope,)).fetchone()[0]
    states=[namespace['advance'](db,src,scope,last+d,'offline',True,short=True)
            for d in (10799,10800,10801)]
    assert states==['waiting','review','empty']
    assert db.execute('SELECT count(*) FROM spend').fetchone()[0]==1
    day=(int(time.time())+28800)//86400
    today,total=ledger.execute('SELECT coalesce(sum(CASE WHEN day=? THEN charge END),0),sum(charge) FROM spend',(day,)).fetchone()
    from group_delta import DAILY,TOTAL
    used=src.execute("SELECT count(*) FROM sqlite_master WHERE name='whale_tool_usage'").fetchone()[0]
    calls=src.execute('SELECT coalesce(sum(calls),0) FROM whale_tool_usage').fetchone()[0] if used else 0
    return dict(rows=len(rows),bytes=[len(compact(m).encode()) for m in (original,shorter)],
                cached=True,remaining_micro_cny=[DAILY-today,TOTAL-total],calls=calls,
                services=[subprocess.run(['systemctl','is-active','--quiet',name]).returncode==0
                          for name in ('dsh-web','whale-gateway')])


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host',required=True)
    parser.add_argument('--key',required=True)
    args=parser.parse_args()
    source=(Path(__file__).resolve().parents[2]/'memory/tools/conversation_batch.py').read_bytes()
    remote=('import base64,json,subprocess,sys,inspect\nfrom pathlib import Path\n'+inspect.getsource(check)
            +'\ntry:\n print(json.dumps(check(base64.b64decode("'+base64.b64encode(source).decode()
            +'").decode("utf-8-sig"))))\nexcept Exception as e:\n print(json.dumps(dict(error=type(e).__name__,line=inspect.trace()[-1].lineno)))')
    result=subprocess.run(['ssh','-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oUpdateHostKeys=no',
        '-oConnectTimeout=6','-i',args.key,'--',args.host,'cd /root/.dsh/memory && python3 -B -'],
        input=remote.encode(),capture_output=True,timeout=25)
    if result.returncode:
        raise SystemExit('SSH or remote interpreter failed')
    metrics=json.loads(result.stdout)
    if 'error' in metrics:
        raise SystemExit('Check failed: %s line %d'%(metrics['error'],metrics['line']))
    print(json.dumps(metrics,separators=(',',':')))
