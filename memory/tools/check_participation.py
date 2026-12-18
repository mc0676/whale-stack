"""Server only. Roll back projections against a detached copy of P1 intake."""
import json
import os
from pathlib import Path
from formation import open_pair
from group_delta import project_row, BLOCK
from whale_tool import action
from conversation_batch import request
from lifecycle import sweep


def check():
    home=Path(os.environ['HOME']).resolve()
    for name in ('WHALE_MEMORY_DB','WHALE_GATEWAY_DB','WHALE_FORMATION_LEDGER'):
        if not Path(os.environ[name]).resolve().is_relative_to(home) or not str(home).startswith('/dev/shm/'):
            raise PermissionError('detached copy required')
    scope=os.environ['WHALE_PILOT_CHAT']
    db,ledger=open_pair(os.environ['WHALE_MEMORY_DB'])
    rows=db.execute("""SELECT r.*,s.legacy FROM whale_scoped s JOIN g.messages r
        ON r.chat_id=s.scope AND r.seq=s.seq JOIN memories m ON m.id=s.legacy
        WHERE s.scope=? AND m.privacy=0 AND m.is_active=1 AND m.retired=0
        AND m.content=r.raw_text AND r.is_bot=0 ORDER BY r.seq DESC LIMIT 16""",(scope,)).fetchall()
    if not rows:
        print('no eligible records')
        return
    try:
        db.execute('BEGIN')
        for row in rows:
            r=project_row(db,dict(row))
            _,lines,_=request([r],short=True)
            body=lines[0][-1]
            assert body and not BLOCK.search(body) and r['raw_text'].endswith(body)
            actor=str(r['user_id'])
            mid=str(r['message_id'])
            ref=dict(seq=r['seq'],mid=mid,legacy=r['legacy'],qq=actor,ts=r['ts'],who='P1')
            payload=json.dumps(dict(text=body,people=[actor],evidence=[ref]))
            for kind in ('person','event'):
                db.execute("""INSERT INTO whale_revision(scope,key,version,batch,kind,payload,active)
                    VALUES(?,?,1,'replay',?,?,1)""",(scope,'replay-'+kind+mid,kind,payload))
        last=rows[0]
        ctx=(scope,str(last['message_id']),last['seq'],str(last['user_id']))
        for op in ('profile','timeline'):
            args=dict(action=op)
            assert not action(db,ctx,args,240,lambda *a:False)
            result=action(db,ctx,args,240,lambda *a:True)
            assert 0<len(result.encode())<=240
            page=json.loads(result)
            assert page['total']>=len(page['rows'])>0
            if page['next']:
                other=json.loads(action(db,ctx,dict(args,offset=page['next']),240,lambda *a:True))
                assert not {x[2] for x in page['rows']} & {x[2] for x in other['rows']}
        db.execute('UPDATE memories SET privacy=1 WHERE id=?',(last['legacy'],))
        assert str(last['message_id']) not in action(db,ctx,dict(action='profile'),240,lambda *a:True)
    finally:
        db.rollback()
    future=max(r['ts'] for r in rows)+86400*10
    counts=sweep(db,ledger,scope,future,allow_retire=False)
    assert counts['retired']==0
    print('verified projections',len(rows),'retired',counts['retired'])


if __name__=='__main__':
    check()
