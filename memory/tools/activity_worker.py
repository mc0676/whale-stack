"""Local formation scheduler. No DSH dependency or user-facing sends."""
import argparse
import json
import os
import signal
import time
import uuid

from formation import open_pair, ingest_recent, scopes, tick
from memory_versions import writer
from lifecycle import sweep

INTERVALS={'ingest':60,'sweep':1800,'tick':300}


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS local_job(
      name TEXT, scope TEXT, due INTEGER NOT NULL, lease_until INTEGER DEFAULT 0,
      lease TEXT, failures INTEGER DEFAULT 0, state TEXT, finished INTEGER,
      PRIMARY KEY(name,scope))""")
    with writer(db):
        for scope in scopes():
            if not db.execute('SELECT 1 FROM formation_start WHERE scope=?',(scope,)).fetchone():
                continue
            for name in INTERVALS:
                db.execute("INSERT OR IGNORE INTO local_job(name,scope,due,state) VALUES(?,?,0,'new')",(name,scope))


def take(db,now,paid):
    with writer(db):
        eligible=db.execute("""SELECT name,scope FROM local_job
          WHERE due<=? AND lease_until<=? ORDER BY CASE name WHEN 'ingest' THEN 0
          WHEN 'sweep' THEN 1 ELSE 2 END,due""",(now,now)).fetchall()
        for name,scope in eligible:
            if name not in INTERVALS or scope not in scopes() or (name=='tick' and not paid):
                continue
            lease=uuid.uuid4().hex
            db.execute('UPDATE local_job SET lease=?,lease_until=? WHERE name=? AND scope=?',
                       (lease,now+180,name,scope))
            return name,scope,lease
    return None


def dispatch(src,db,job,now):
    name,scope,lease=job
    status='ok'
    try:
        if name=='ingest':
            status='added' if ingest_recent(src,db,scope) else 'empty'
        elif name=='sweep':
            sweep(src,db,scope,now,int(os.environ.get('WHALE_POOL_DAYS','7')))
        elif name=='tick':
            status=tick(src,db,scope,os.environ.get('DEEPSEEK_API_KEY'),now,
                        os.environ.get('WHALE_FORMATION_MODE')=='auto')
    except Exception as e:
        status='error-'+type(e).__name__
    finished=int(time.time())
    with writer(db):
        row=db.execute('SELECT failures FROM local_job WHERE name=? AND scope=? AND lease=?',
                       (name,scope,lease)).fetchone()
        if not row:
            return 'lease_changed'
        failed=status.startswith('error-') or status in ('held','budget','source_blocked','missing_key')
        failures=min(6,row[0]+1) if failed else 0
        next_due=finished+min(3600,INTERVALS[name]*(2**failures))
        db.execute("""UPDATE local_job SET state=?,failures=?,due=?,lease=NULL,lease_until=0,finished=?
            WHERE name=? AND scope=? AND lease=?""",(status,failures,next_due,finished,name,scope,lease))
    return status


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--loop',action='store_true')
    parser.add_argument('--allow-paid',action='store_true')
    opt=parser.parse_args()
    os.umask(0o077)
    src,db=open_pair(os.environ['WHALE_MEMORY_DB'])
    initialize(db)
    paid=opt.allow_paid and bool(os.environ.get('WHALE_BUDGET_DB')) and bool(os.environ.get('WHALE_BUDGET_POLICY'))
    closing=False
    def stop(*_):
        nonlocal closing
        closing=True
    signal.signal(signal.SIGINT,stop)
    signal.signal(signal.SIGTERM,stop)
    try:
        while not closing:
            now=int(time.time())
            job=take(db,now,paid)
            if job:
                state=dispatch(src,db,job,now)
                print(json.dumps(dict(job=job[0],state=state)),flush=True)
                continue
            if not opt.loop:
                break
            time.sleep(5)
    finally:
        db.close()
        src.close()


if __name__=='__main__':
    main()
