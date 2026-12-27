"""Read-only, scoped evidence. A pointer never grants access on its own."""
import hashlib
import sqlite3


def enable_sources(db):
    if not db.execute("SELECT 1 FROM g.sqlite_master WHERE name='whale_evidence'").fetchone():
        return False
    db.create_function('whale_digest', 1, lambda s: hashlib.sha256(s.encode()).hexdigest()
                       if isinstance(s, str) else None, deterministic=True)
    db.execute("""CREATE TEMP VIEW IF NOT EXISTS verified_messages AS
        SELECT chat_type,chat_id,seq,message_id,user_id,ts,is_admin,is_bot,raw_text
        FROM g.messages r WHERE NOT EXISTS (
          SELECT 1 FROM g.whale_revoked WHERE scope=r.chat_id AND mid=r.message_id)
        UNION ALL
        SELECT 'group',a.scope,a.seq,a.mid,a.author,a.stamp,a.admin,0,m.content
        FROM g.whale_evidence a
        JOIN main.whale_quote q ON q.scope=a.scope AND q.mid=a.mid AND q.author=a.author
          AND q.seq=a.seq AND q.stamp=a.stamp AND q.fingerprint=a.fingerprint
        JOIN main.whale_scoped s ON s.scope=a.scope AND s.seq=a.seq AND s.legacy=q.legacy
        JOIN main.memories m ON m.id=s.legacy AND m.source='chat:'||a.scope
          AND m.privacy=0 AND m.retired=0 AND m.is_active=1
        WHERE a.scope LIKE 'group:%' AND whale_digest(m.content)=q.fingerprint
          AND NOT EXISTS (SELECT 1 FROM g.messages r WHERE r.seq=a.seq)
          AND NOT EXISTS (SELECT 1 FROM g.messages r WHERE r.chat_id=a.scope AND r.message_id=a.mid)
          AND NOT EXISTS (SELECT 1 FROM g.whale_revoked WHERE scope=a.scope AND mid=a.mid)""")
    return True


def sources(db):
    if db.execute("SELECT 1 FROM sqlite_temp_master WHERE type='view' AND name='verified_messages'").fetchone():
        return 'temp.verified_messages'
    return 'g.messages'


def recover(gateway, memory, scope, admin_ids, first, last, apply=False):
    """Explicit one-off recovery. No transcript insertion, no synthesized messages."""
    if not scope.startswith('group:') or not scope[6:].isdigit() or first > last:
        raise ValueError('invalid scope or range')
    db = sqlite3.connect(gateway.resolve().as_uri() + ('?mode=rw' if apply else '?mode=ro'), uri=True)
    try:
        db.execute('ATTACH DATABASE ? AS mem',(memory.resolve().as_uri()+'?mode=ro',))
        db.execute('BEGIN IMMEDIATE' if apply else 'BEGIN')
        candidates = {}
        for seq,mid,author,stamp,fp,content in db.execute("""
            SELECT DISTINCT q.seq,q.mid,q.author,q.stamp,q.fingerprint,m.content
            FROM mem.whale_revision r JOIN json_each(r.payload,'$.evidence') e
            JOIN mem.whale_quote q ON q.scope=r.scope AND q.seq=json_extract(e.value,'$.seq')
              AND q.legacy=json_extract(e.value,'$.legacy') AND q.stamp=json_extract(e.value,'$.ts')
              AND q.mid=CAST(json_extract(e.value,'$.mid') AS TEXT)
              AND q.author=CAST(json_extract(e.value,'$.qq') AS TEXT)
            JOIN mem.whale_scoped s ON s.scope=q.scope AND s.seq=q.seq AND s.legacy=q.legacy
            JOIN mem.memories m ON m.id=s.legacy AND m.source='chat:'||s.scope AND m.origin_seq=s.seq
              AND m.origin_chat=s.scope AND m.retired=0 AND m.is_active=1 AND m.privacy=0
            WHERE r.scope=? AND r.active=1 AND q.seq BETWEEN ? AND ?
              AND NOT EXISTS(SELECT 1 FROM mem.whale_revision n WHERE n.scope=r.scope AND n.key=r.key AND n.version>r.version)
              AND NOT EXISTS(SELECT 1 FROM messages x WHERE x.seq=q.seq OR (x.chat_id=q.scope AND x.message_id=q.mid))
              AND NOT EXISTS(SELECT 1 FROM whale_revoked x WHERE x.scope=q.scope AND x.mid=q.mid)
              AND NOT EXISTS(SELECT 1 FROM whale_evidence x WHERE x.seq=q.seq OR (x.scope=q.scope AND x.mid=q.mid))
            """,(scope,first,last)):
            if not content or hashlib.sha256(content.encode()).hexdigest()!=fp:
                continue
            if seq in candidates:
                raise ValueError('ambiguous source')
            candidates[seq]=(seq,scope,mid,author,stamp,int(str(author) in admin_ids),fp)
        if apply:
            db.executemany("INSERT INTO whale_evidence VALUES(?,?,?,?,?,?,?)",candidates.values())
            db.commit()
        return len(candidates)
    finally:
        db.close()
