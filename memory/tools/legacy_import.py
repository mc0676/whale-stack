"""Publish only receipt-backed, currently authorized, unique historical evidence."""
import json
import sqlite3
from collections import Counter

import legacy_compact as legacy
from group_delta import authorized, changes_for, prepare, digest
from memory_versions import apply_delta, writer
from quote_index import index_reviewed


def publish(src, ledger, scopes):
    counts = Counter()
    src.row_factory = sqlite3.Row
    work = ledger.execute("""SELECT r.batch,r.refs,r.candidates,s.result
        FROM legacy_review r JOIN spend s USING(batch)
        WHERE r.state='review' AND s.result IS NOT NULL ORDER BY r.stamp""").fetchall()
    with writer(src):
        available = {r['legacy']: r for r in legacy.eligible(src)}
        for batch, refs, saved, receipt in work:
            if src.execute('SELECT 1 FROM whale_batch WHERE batch=?',(batch,)).fetchone():
                counts['existing'] += 1
                continue
            try:
                rows = [available[mid] for mid in json.loads(refs)]
                scope = rows[0]['chat_id']
                if scope not in scopes or not 1 <= len(rows) <= 8 or prepare(rows)[2] != batch:
                    raise ValueError('source drift')
                changes = changes_for(rows,json.loads(receipt))
                if not changes or changes != json.loads(saved):
                    raise ValueError('receipt mismatch')
                for c in changes:
                    if legacy.sensitive({'text':c['text']}) or legacy.EXCLUDE.search(c['text']):
                        raise ValueError('protected')
                    c['key']='legacy:'+c['kind']+':'+digest([c['people'],c['evidence'],c['text']])
                with writer(src):
                    apply_delta(src,scope,batch,0,max(r['seq'] for r in rows),changes,
                                lambda s,e: authorized(src,s,e),historical=True)
                    for c in changes:
                        def allowed(s,qq,mid,legacy_id):
                            return s==scope and any((e['qq'],e['mid'],e['legacy'])==(qq,mid,legacy_id)
                                                    for e in c['evidence'])
                        index_reviewed(src,scope,c['key'],1,allowed)
                counts.update(c['kind'] for c in changes)
                counts['batches'] += 1
            except (KeyError,ValueError,TypeError,PermissionError,IndexError):
                counts['held'] += 1
    return dict(counts)


def cycle():
    """One bounded historical window per hour, sharing the existing cost ledger."""
    import os
    import time
    from pathlib import Path
    import formation
    import legacy_background
    home=Path.home()
    review=home/'whale-memory-review'/'budget.db'
    if not (int(os.environ['WHALE_LEGACY_MAX_ID'])>0 and os.environ['WHALE_BUDGET_DB']
            and os.environ['WHALE_BUDGET_POLICY'] and os.environ['WHALE_FORMATION_MODE']=='auto'):
        raise RuntimeError('missing scope or budget')
    ledger=sqlite3.connect(review.as_uri()+'?mode=rw',uri=True)
    src,queue=formation.open_pair(os.environ['WHALE_MEMORY_DB'])
    with writer(ledger):
        ledger.execute('CREATE TABLE IF NOT EXISTS backfill_slot(hour INTEGER PRIMARY KEY)')
        hour=int(time.time())//3600
        if not ledger.execute('INSERT OR IGNORE INTO backfill_slot VALUES(?)',(hour,)).rowcount:
            return
        day=(int(time.time())+28800)//86400
        spent=ledger.execute('SELECT coalesce(sum(charge),0) FROM spend WHERE day=?',(day,)).fetchone()[0]
    try:
        if spent<legacy.LEGACY_DAILY:
            if hour%4==0:
                legacy_background.run(home,True)
            else:
                legacy.run(home,True,bulk=True)
    finally:
        print('history',publish(src,ledger,formation.scopes()))
        queue.close()
        src.close()
        ledger.close()


if __name__=='__main__':
    cycle()
