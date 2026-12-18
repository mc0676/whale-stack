"""Run on host with read-only sources. Real records never leave the process."""
import hashlib
import sqlite3


def check(v, graph, connect):
    src = connect()
    sample = src.execute("""SELECT * FROM memories WHERE privacy=0 AND is_active=1 AND retired=0
                          AND source LIKE 'chat:%' ORDER BY id DESC LIMIT 3""").fetchall()
    assert len(sample) == 3
    db = sqlite3.connect(':memory:')
    db.execute(src.execute("SELECT sql FROM sqlite_master WHERE name='memories'").fetchone()[0])
    v.install(db)
    v.install(db)
    row = sample[0]
    mid = row['id']
    db.execute('INSERT INTO memories VALUES(' + ','.join('?' for _ in row) + ')', tuple(row))
    db.execute('UPDATE memories SET hits_retrieved=hits_retrieved+1')
    assert db.execute('SELECT count(*) FROM whale_history').fetchone()[0] == 1
    db.execute('UPDATE memories SET retired=1')
    db.commit()
    v.undo_legacy(db, 2)
    assert db.execute('SELECT retired FROM memories').fetchone()[0] == 0
    try:
        v.undo_legacy(db, 2)
        raise AssertionError('stale undo accepted')
    except ValueError:
        pass
    db.execute('UPDATE memories SET privacy=1')
    assert not db.execute('SELECT 1 FROM whale_history').fetchone()
    db.commit()

    qq = sqlite3.connect('file:/root/whale-gateway/data/gateway.db?mode=ro', uri=True)
    qq.row_factory = sqlite3.Row
    rows = qq.execute("""SELECT chat_id,user_id,message_id,seq,ts,raw_text FROM messages
        WHERE chat_type='group' AND is_bot=0 AND message_id IS NOT NULL AND length(trim(raw_text)) BETWEEN 1 AND 200
        AND chat_id=(SELECT chat_id FROM messages WHERE chat_type='group' AND is_bot=0 ORDER BY seq DESC LIMIT 1)
        ORDER BY seq DESC LIMIT 3""").fetchall()[::-1]
    assert len(rows) == 3
    scope = rows[0]['chat_id']
    def fixture(r, version):
        evidence = dict(qq=str(r['user_id']), mid=str(r['message_id']), ts=r['ts'], seq=r['seq'], who='p1')
        return dict(key=str(rows[0]['message_id']), expected=version, kind='event', chatId=scope,
                    text=r['raw_text'], evidence=[evidence], people=[evidence['qq']],
                    batch=hashlib.sha256(str(r['seq']).encode()).hexdigest())
    def write(i, expected, deny=False, duplicate=False):
        r = rows[i]
        change = fixture(r, expected)
        return v.apply_delta(db, scope, change['batch'], rows[i-1]['seq'] if i else 0,
                             r['seq'], [change]*(2 if duplicate else 1),
                             lambda s, e: not deny and s == scope and e == change['evidence'][0])
    assert write(0, 0) and not write(0, 0)
    for args in [(1, 0), (1, 1, True), (1, 1, False, True)]:
        try:
            write(*args)
            raise AssertionError('unsafe write')
        except ValueError:
            pass
    key = fixture(rows[0], 0)['key']
    first = v.latest(db, scope, key)
    assert first[0] == 1 and write(1, 1)
    v.revert(db, scope, key, 2)
    head = v.latest(db, scope, key)
    assert head[0] == 3 and head[2] == first[2] and write(2, 3)
    print('isolated: legacy=ok privacy=ok undo=ok batch=ok stale=blocked denied=blocked atomic=ok')
    graph.conn = connect
    def blocked(*args, **kwargs):
        raise AssertionError('paid call')
    graph.call_api = blocked
    hits = 0
    for r in rows:
        for score, (_, ident) in graph.recall(r['raw_text'], topk=5, quiet=True, touch=False, scope='group'):
            assert score > 0
            assert src.execute('SELECT 1 FROM memories WHERE id=? AND privacy=0 AND retired=0 AND is_active=1',
                               (ident,)).fetchone()
            hits += 1
    print('readonly queries', len(rows), 'visible hits', hits)
