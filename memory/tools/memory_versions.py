"""Transactional versioning for the existing graph and scoped DeepSeek deltas."""
import hashlib
import json
import re
import sqlite3
from contextlib import contextmanager

FIELDS = ('content', 'kind', 'importance', 'privacy', 'retired', 'is_active',
          'superseded_by', 'context', 'source', 'created_at')


@contextmanager
def writer(db):
    if db.in_transaction:
        db.execute('SAVEPOINT whale_write')
        try:
            yield
        except BaseException:
            db.execute('ROLLBACK TO whale_write')
            raise
        finally:
            db.execute('RELEASE whale_write')
        return
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


def install(db):
    columns = {r[1] for r in db.execute('PRAGMA table_info(memories)')}
    if not {'id', 'content', 'privacy', 'is_active', 'retired'} <= columns:
        raise ValueError('Unsupported memories schema')
    with writer(db):
        db.execute("""CREATE TABLE IF NOT EXISTS whale_history(
            revision INTEGER PRIMARY KEY, mid INTEGER NOT NULL, action TEXT NOT NULL,
            prior TEXT, current TEXT, recorded_at TEXT DEFAULT CURRENT_TIMESTAMP)""")
        db.execute('CREATE INDEX IF NOT EXISTS whale_mid ON whale_history(mid,revision)')
        db.execute("""CREATE TABLE IF NOT EXISTS whale_batch(
            scope TEXT, batch TEXT, digest TEXT NOT NULL, through_seq INTEGER,
            PRIMARY KEY(scope,batch))""")
        db.execute("""CREATE TABLE IF NOT EXISTS whale_revision(
            scope TEXT, key TEXT, version INTEGER, batch TEXT NOT NULL,
            kind TEXT NOT NULL, payload TEXT NOT NULL, active INTEGER NOT NULL,
            recorded_at TEXT DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY(scope,key,version))""")
        fields = [f for f in FIELDS if f in columns]
        def snapshot(prefix):
            return 'json_object(' + ','.join(f"'{f}',{prefix}.{f}" for f in fields) + ')'
        old, new = snapshot('OLD'), snapshot('NEW')
        changed = ' OR '.join(f'OLD.{f} IS NOT NEW.{f}' for f in fields)
        # Preserve legacy access controls. Never retain private text in the journal.
        for event, mid, before, after, condition in [
            ('INSERT', 'NEW.id', 'NULL', new, 'NEW.privacy=0'),
            ('UPDATE', 'NEW.id', old, new, f'OLD.privacy=0 AND NEW.privacy=0 AND ({changed})')]:
            db.execute(f"""CREATE TRIGGER IF NOT EXISTS whale_log_{event} AFTER {event} ON memories
                WHEN {condition} BEGIN
                INSERT INTO whale_history(mid,action,prior,current)
                VALUES({mid},'{event}',{before},{after}); END""")
        for event, condition in [('DELETE', '1'), ('UPDATE', 'NEW.privacy IS NOT 0')]:
            db.execute(f"""CREATE TRIGGER IF NOT EXISTS whale_clear_{event} AFTER {event} ON memories
                WHEN {condition} BEGIN DELETE FROM whale_history WHERE mid=OLD.id; END""")
        db.execute("""CREATE TRIGGER IF NOT EXISTS whale_private_insert AFTER INSERT ON memories
            WHEN NEW.privacy IS NOT 0 BEGIN DELETE FROM whale_history WHERE mid=NEW.id; END""")


def undo_legacy(db, revision):
    """Reverse latest public semantic edit. Inserts are retired, never hard deleted."""
    with writer(db):
        row = db.execute("""SELECT mid,prior,current FROM whale_history h WHERE revision=?
            AND NOT EXISTS(SELECT 1 FROM whale_history WHERE mid=h.mid AND revision>h.revision)""",
                         (revision,)).fetchone()
        if not row:
            raise ValueError('Missing or superseded revision')
        mid, prior, current = row
        expected = json.loads(current)
        values = json.loads(prior) if prior else {'is_active': 0, 'retired': 1}
        if not set(values) <= set(FIELDS) or not set(expected) <= set(FIELDS):
            raise ValueError('Unexpected snapshot fields')
        where = ' AND '.join(f'{k} IS ?' for k in expected)
        setters = ','.join(f'{k}=?' for k in values)
        if db.execute(f'UPDATE memories SET {setters} WHERE id=? AND privacy=0 AND {where}',
                      (*values.values(), mid, *expected.values())).rowcount != 1:
            raise ValueError('Snapshot changed')


def latest(db, scope, key):
    return db.execute("""SELECT version,kind,payload,active FROM whale_revision
        WHERE scope=? AND key=? ORDER BY version DESC LIMIT 1""", (scope, key)).fetchone()


def apply_delta(db, scope, batch, after, through, changes, allowed, *, historical=False):
    """Trusted caller supplies scope, expected versions and an evidence authorization callback."""
    if not re.fullmatch(r'group:[1-9]\d*', scope) or not re.fullmatch('[a-f0-9]{64}', batch):
        raise ValueError('Invalid scope or batch')
    if not 0 <= after < through or len(changes) > 12:
        raise ValueError('Invalid delta')
    encode = lambda x: json.dumps(x, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    digest = hashlib.sha256(encode([after, through, changes]).encode()).hexdigest()
    with writer(db):
        prior = db.execute('SELECT digest FROM whale_batch WHERE scope=? AND batch=?',
                           (scope, batch)).fetchone()
        if prior:
            if prior[0] != digest:
                raise ValueError('Batch conflict')
            return False
        cursor = db.execute('SELECT coalesce(max(through_seq),0) FROM whale_batch WHERE scope=?',
                            (scope,)).fetchone()[0]
        if historical and (after or any(c.get('expected')!=0 or not c['key'].startswith('legacy:') for c in changes)):
            raise ValueError('Historical records must be original versions')
        if not historical and cursor != after:
            raise ValueError('Cursor conflict')
        seen = set()
        for change in changes:
            key, kind = change['key'], change['kind']
            if not key or key in seen or kind not in ('person', 'event', 'impression'):
                raise ValueError('Invalid target')
            seen.add(key)
            head = latest(db, scope, key)
            version = head[0] if head else 0
            if version != change['expected'] or (head and head[1] != kind):
                raise ValueError('Version conflict')
            evidence = change['evidence']
            actors = change['people']
            if (change['chatId'] != scope or change['batch'] != batch or not evidence or
                not actors or not set(actors) <= {e['qq'] for e in evidence} or
                not all(after < e['seq'] <= through and allowed(scope, e) is True for e in evidence)
                or not isinstance(change['text'], str) or not 0 < len(change['text'].strip()) <= 240):
                raise ValueError('Invalid evidence')
            if kind == 'impression' and not any(e['who'] == '鱼' for e in evidence):
                raise ValueError('Missing first-person evidence')
            if kind == 'person' and (len(actors) != 1 or (head and actors != json.loads(head[2])['people'])):
                raise ValueError('Person conflict')
            op = change.get('op', 'put')
            if op not in ('put', 'retire') or (op == 'retire' and not head):
                raise ValueError('Invalid operation')
            payload = encode(dict(people=actors, text=change['text'], evidence=evidence,topic=change.get('topic','')))
            db.execute('INSERT INTO whale_revision(scope,key,version,batch,kind,payload,active) VALUES(?,?,?,?,?,?,?)',
                       (scope, key, version + 1, batch, kind, payload, int(op == 'put')))
        db.execute('INSERT INTO whale_batch VALUES(?,?,?,?)', (scope, batch, digest, 0 if historical else through))
        return True


def revert(db, scope, key, expected):
    """Append a compensating revision. The input cursor stays monotonic."""
    with writer(db):
        head = latest(db, scope, key)
        if not head or head[0] != expected:
            raise ValueError('Version conflict')
        previous = db.execute('SELECT payload,active FROM whale_revision WHERE scope=? AND key=? AND version=?',
                              (scope, key, expected - 1)).fetchone()
        body, active = previous if previous else (head[2], 0)
        db.execute('INSERT INTO whale_revision(scope,key,version,batch,kind,payload,active) VALUES(?,?,?,?,?,?,?)',
                   (scope, key, expected + 1, 'undo:' + str(expected), head[1], body, active))
