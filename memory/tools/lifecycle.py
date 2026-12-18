"""Scoped lifecycle. No model calls. Timestamps are Unix seconds."""
import re
from memory_versions import writer

DAY=86400


def install(src):
    with writer(src):
        src.execute("""CREATE TABLE IF NOT EXISTS whale_life(
            legacy INTEGER PRIMARY KEY, stamp INTEGER NOT NULL, last_seen INTEGER NOT NULL,
            phase TEXT NOT NULL DEFAULT 'today', strength INTEGER NOT NULL DEFAULT 0)""")
        src.execute("""CREATE TABLE IF NOT EXISTS whale_repeat(
            legacy INTEGER, seq INTEGER, stamp INTEGER, PRIMARY KEY(legacy,seq))""")
        src.execute("""CREATE TRIGGER IF NOT EXISTS whale_life_delete AFTER DELETE ON whale_scoped
           BEGIN DELETE FROM whale_repeat WHERE legacy=OLD.legacy;
           DELETE FROM whale_life WHERE legacy=OLD.legacy; END""")
        src.execute("""CREATE TRIGGER IF NOT EXISTS whale_life_private AFTER UPDATE OF privacy ON memories
            WHEN NEW.privacy IS NOT 0 BEGIN DELETE FROM whale_quote WHERE legacy=NEW.id;
            DELETE FROM whale_repeat WHERE legacy=NEW.id;
            UPDATE whale_life SET phase='hidden' WHERE legacy=NEW.id; END""")


def terms(text):
    out=set()
    for part in re.findall(r'[a-z][a-z0-9_+-]{2,}|[一-鿿]{3,}',text.casefold()):
        if part.isascii():
            out.add(part)
        else:
            out.update(part[i:i+3] for i in range(len(part)-2))
    return out


def observe(src,r,legacy):
    """Only the verified group intake calls this. At most one reinforcement per 3h gap."""
    scope,seq,ts=r['chat_id'],r['seq'],r['ts']
    if not src.execute('INSERT OR IGNORE INTO whale_life(legacy,stamp,last_seen) VALUES(?,?,?)',
                       (legacy,ts,ts)).rowcount:
        return
    incoming=terms(r['raw_text'])
    if len(incoming)<2:
        return
    candidates=src.execute("""SELECT l.legacy,l.last_seen,m.content FROM whale_scoped s
       JOIN whale_life l ON l.legacy=s.legacy JOIN memories m ON m.id=s.legacy
       WHERE s.scope=? AND s.seq<? AND l.phase IN ('today','pool') AND l.last_seen<=?
       AND m.privacy=0 AND m.is_active=1 AND m.retired=0
       ORDER BY s.seq DESC LIMIT 64""",(scope,seq,ts-10800)).fetchall()
    for old,seen,text in candidates:
        original=terms(text)
        common=incoming & original
        if len(common)<2 or len(common)/len(original)<0.65:
            continue
        if not src.execute('INSERT OR IGNORE INTO whale_repeat VALUES(?,?,?)',(old,seq,ts)).rowcount:
            continue
        src.execute("""UPDATE whale_life SET strength=strength+1,last_seen=?,
             phase=CASE WHEN strength>=1 THEN 'retained' ELSE 'today' END WHERE legacy=?""",(ts,old))
        src.execute("""UPDATE memories SET kind='note' WHERE id=? AND kind='ephemeral'
             AND EXISTS(SELECT 1 FROM whale_life WHERE legacy=? AND phase='retained')""",(old,old))


def sweep(src,queue,scope,now,days=7,*,allow_retire=True):
    """Use the queue as a retention guard. Never purge unreviewed or unresolved sources."""
    counts={'pool':0,'retained':0,'retired':0}
    if not 1<=days<=365:
        raise ValueError('retention days')
    with writer(src):
        rows=src.execute("""SELECT l.legacy,l.last_seen,m.kind,s.seq,m.content FROM whale_life l
          JOIN whale_scoped s ON s.legacy=l.legacy JOIN memories m ON m.id=l.legacy
          WHERE s.scope=? AND l.phase IN ('today','pool') AND m.privacy=0 AND m.retired=0
          AND m.is_active=1 AND ((l.phase='today' AND l.last_seen<?) OR (? AND l.phase='pool' AND l.last_seen<?))
          ORDER BY l.last_seen""",(scope,(now+14400)//DAY*DAY-14400 if not allow_retire else now+1,allow_retire,now-days*DAY)).fetchall()
        for legacy,seen,kind,seq,text in rows:
            state=queue.execute('SELECT state FROM formation_queue WHERE scope=? AND seq=?',
                                (scope,seq)).fetchone()
            if not state or state[0] not in ('ignored','rejected','committed'):
                continue
            pin=src.execute("""SELECT 1 FROM whale_quote q JOIN whale_quote_signal f
                ON f.scope=q.scope AND f.mid=q.mid WHERE q.legacy=? AND f.reason IN ('fish','deepseek')""",
                (legacy,)).fetchone()
            if pin or kind!='ephemeral':
                phase='retained'
            elif allow_retire and now-seen>=days*DAY:
                phase='retired'
                src.execute('UPDATE memories SET retired=1,is_active=0 WHERE id=?',(legacy,))
            elif (now+14400)//DAY>(seen+14400)//DAY:
                phase='pool'
            else:
                continue
            src.execute('UPDATE whale_life SET phase=? WHERE legacy=?',(phase,legacy))
            counts[phase]+=1
    return counts
