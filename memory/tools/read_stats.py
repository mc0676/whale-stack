"""No text in the ledger. Return a one-shot receipt only to the host adapter."""
import hashlib
import secrets
import time


def install(db):
    db.execute("""CREATE TABLE IF NOT EXISTS whale_read_stats(
        ref TEXT PRIMARY KEY, returned INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0,
        last_read INTEGER, last_used INTEGER)""")
    db.execute("""CREATE TABLE IF NOT EXISTS whale_read_receipt(
        token TEXT PRIMARY KEY, ref TEXT NOT NULL, session_hash TEXT NOT NULL,
        turn_hash TEXT NOT NULL, expires INTEGER NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS receipt_expiry ON whale_read_receipt(expires)")
    db.execute("""CREATE TABLE IF NOT EXISTS whale_read_confirmed(
        turn_hash TEXT,ref TEXT,expires INTEGER,PRIMARY KEY(turn_hash,ref))""")


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def version_ref(scope,key,version):
    return 'v:'+digest(scope+'|'+key+'|'+str(version))


def record(db,session,scope,mid,refs):
    if not refs:
        return []
    install(db)
    now=int(time.time())
    db.execute("DELETE FROM whale_read_receipt WHERE expires<=?",(now,))
    db.execute("DELETE FROM whale_read_confirmed WHERE expires<=?",(now,))
    out=[]
    for ref,excerpt in refs.items():
        token=secrets.token_hex(16)
        db.execute("""INSERT INTO whale_read_stats(ref,returned,last_read) VALUES (?,1,?)
                      ON CONFLICT(ref) DO UPDATE SET returned=returned+1,last_read=excluded.last_read""",(ref,now))
        turn=digest(session+'|'+scope+'|'+str(mid))
        db.execute("INSERT INTO whale_read_receipt VALUES(?,?,?,?,?)",
                   (token,ref,digest(session),turn,now+600))
        out.append({'id':token,'content':excerpt})
    return out


def feedback(db,session,tokens):
    if not isinstance(tokens,list) or len(tokens)>128:
        return 0
    now=int(time.time())
    count=0
    with db:
        db.execute('BEGIN IMMEDIATE')
        for token in tokens:
            if not isinstance(token,str) or len(token)!=32:
                continue
            row=db.execute("""SELECT ref,turn_hash FROM whale_read_receipt
                WHERE token=? AND session_hash=? AND expires>?""",(token,digest(session),now)).fetchone()
            if not row:
                continue
            db.execute("DELETE FROM whale_read_receipt WHERE ref=? AND turn_hash=?",row)
            if not db.execute("INSERT OR IGNORE INTO whale_read_confirmed VALUES(?,?,?)",
                              (row[1],row[0],now+600)).rowcount:
                continue
            db.execute("UPDATE whale_read_stats SET used=used+1,last_used=? WHERE ref=?",(now,row[0]))
            count+=1
    return count

