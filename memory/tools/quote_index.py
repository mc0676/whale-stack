"""Group-only quote pointers. No duplicate transcript, embedding or paid calls."""
import hashlib
import json
import re
import sqlite3

from group_delta import memory_body, BLOCK
from verified_evidence import sources


def install_quotes(db):
    db.execute("""CREATE TABLE IF NOT EXISTS whale_quote(
        scope TEXT, mid TEXT, author TEXT NOT NULL, seq INTEGER NOT NULL,
        stamp INTEGER NOT NULL, legacy INTEGER NOT NULL, fingerprint TEXT NOT NULL,
        PRIMARY KEY(scope,mid))""")
    db.execute('CREATE INDEX IF NOT EXISTS whale_quote_author ON whale_quote(scope,author,seq)')
    db.execute("""CREATE TABLE IF NOT EXISTS whale_quote_signal(
        scope TEXT, mid TEXT, reason TEXT, occurrence TEXT,
        PRIMARY KEY(scope,mid,reason,occurrence))""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS whale_quote_clear AFTER DELETE ON whale_quote
        BEGIN DELETE FROM whale_quote_signal WHERE scope=OLD.scope AND mid=OLD.mid; END""")


def fingerprint(text):
    return hashlib.sha256(text.encode()).hexdigest()


class QuoteIndex:
    """One authenticated recipient and group per instance. Never pass model-provided scope."""
    def __init__(self, db, scope, allowed, *, rehearsal=None):
        if not re.fullmatch('group:[1-9][0-9]*', scope) or not callable(allowed):
            raise ValueError('scope')
        if rehearsal is not None and db.execute('PRAGMA database_list').fetchone()[2]:
            raise ValueError('isolated rehearsal required')
        self.db, self.scope, self.allowed = db, scope, allowed
        self.src = rehearsal if rehearsal is not None else db

    def _source(self, legacy, mid):
        rows = self.src.execute(f"""SELECT CAST(r.user_id AS TEXT),r.seq,r.ts,r.raw_text
            FROM {sources(self.src)} r JOIN memories m ON m.id=? AND m.source='chat:'||r.chat_id
            AND m.content=r.raw_text WHERE r.chat_type='group' AND r.chat_id=?
            AND CAST(r.message_id AS TEXT)=? AND r.is_bot=0 AND m.privacy=0
            AND m.retired=0 AND m.is_active=1 LIMIT 2""",(legacy,self.scope,str(mid))).fetchall()
        if len(rows)!=1:
            return None
        author,seq,stamp,text = rows[0]
        if (not re.fullmatch('[1-9][0-9]*',author) or not text or BLOCK.search(memory_body(self.src,self.scope,text) or '@')
                or self.allowed(self.scope,author,str(mid),legacy) is not True):
            return None
        return author,seq,stamp,text

    def remember(self, legacy, mid, reason='source', *, reply=None):
        """Caller commits. Repetition requires a separate verified native reply event."""
        mid = str(mid)
        if reason not in ('source','fish','deepseek','reply'):
            raise ValueError('reason')
        row = self._source(legacy,mid)
        if not row:
            raise PermissionError('source')
        author,seq,stamp,text = row
        occurrence = mid
        if reason == 'reply':
            if not reply or str(reply.get('reply_id')) != mid or reply.get('chat_id') != self.scope:
                raise ValueError('reply metadata')
            occurrence = str(reply['message_id'])
            if occurrence == mid or not self.src.execute("""SELECT 1 FROM g.messages
                    WHERE chat_id=? AND chat_type='group' AND CAST(message_id AS TEXT)=?
                    AND seq>? AND is_bot=0 AND CAST(user_id AS TEXT)=?""",
                    (self.scope,occurrence,seq,str(reply['user_id']))).fetchone():
                raise ValueError('reply source')
        pointer = (self.scope,mid,author,seq,stamp,legacy,fingerprint(text))
        self.db.execute('INSERT OR IGNORE INTO whale_quote VALUES(?,?,?,?,?,?,?)',pointer)
        existing = self.db.execute('SELECT * FROM whale_quote WHERE scope=? AND mid=?',pointer[:2]).fetchone()
        if tuple(existing) != pointer:
            raise ValueError('source changed')
        return self.db.execute('INSERT OR IGNORE INTO whale_quote_signal VALUES(?,?,?,?)',
                               (self.scope,mid,reason,occurrence)).rowcount

    def _lookup(self, mid):
        row = self.db.execute("""SELECT author,seq,stamp,legacy,fingerprint FROM whale_quote
            WHERE scope=? AND mid=?""",(self.scope,str(mid))).fetchone()
        if not row:
            return None
        author,seq,stamp,legacy,signature = row
        source = self._source(legacy,mid)
        if not source or source[:3] != (author,seq,stamp) or fingerprint(source[3]) != signature:
            return None
        return dict(mid=str(mid),qq=author,seq=seq,ts=stamp,text=source[3])

    def related(self, author, before, *, phrase='', limit=3):
        """Only pointers are returned. No inferred change of opinion."""
        if not 1 <= limit <= 10 or not isinstance(before,int):
            raise ValueError('limits')
        if phrase and len(phrase.strip()) < 2:
            return []
        matches = []
        for mid, in self.db.execute("""SELECT mid FROM whale_quote WHERE scope=? AND author=?
                AND seq<? ORDER BY seq DESC LIMIT 64""",(self.scope,str(author),before)):
            item = self._lookup(mid)
            if not item or phrase.strip().casefold() not in item['text'].casefold():
                continue
            signals = dict(self.db.execute("""SELECT reason,count(*) FROM whale_quote_signal
                WHERE scope=? AND mid=? GROUP BY reason""",(self.scope,mid)).fetchall())
            item.pop('text')
            matches.append(dict(**item,priority=int('fish' in signals)+int('deepseek' in signals)
                                +min(3,signals.get('reply',0))))
        return sorted(matches,key=lambda r:(r['priority'],r['seq']),reverse=True)[:limit]

    def fetch(self, mid, before, budget, counter):
        """Return exact stored text or nothing. Charge entire serialized tool result."""
        if not callable(counter) or type(budget) is not int or budget<=0:
            return None
        item = self._lookup(mid)
        if not item or item['seq'] >= before:
            return None
        result = json.dumps(item,ensure_ascii=False,separators=(',',':'))
        cost = counter(result)
        return result if type(cost) is int and 0 < cost <= min(240,budget) else None

    def page(self, mid, before, budget, counter, offset=0):
        """Unicode character offsets. Each page rechecks the original source."""
        if (not callable(counter) or type(budget) is not int or budget<=0
                or type(offset) is not int or offset<0):
            return None
        item = self._lookup(mid)
        if not item or item['seq'] >= before or offset >= len(item['text']):
            return None
        text = item.pop('text')
        cap = min(budget,240)
        low,high = offset+1,min(len(text),offset+cap*8)
        best = None
        while low<=high:
            end = (low+high)//2
            result = json.dumps(dict(**item,text=text[offset:end],offset=offset,
                                     next=end if end<len(text) else None),
                                ensure_ascii=False,separators=(',',':'))
            cost = counter(result)
            if type(cost) is not int or cost<=0:
                return None
            if cost<=cap:
                best=result
                low=end+1
            else:
                high=end-1
        return best


def index_reviewed(db, scope, key, version, allowed):
    """Index a current, approved revision's evidence in the caller's transaction."""
    row = db.execute("""SELECT payload FROM whale_revision WHERE scope=? AND key=? AND version=?
        AND active=1 AND version=(SELECT max(version) FROM whale_revision WHERE scope=? AND key=?)""",
        (scope,key,version,scope,key)).fetchone()
    if not row:
        raise ValueError('inactive revision')
    index = QuoteIndex(db,scope,allowed)
    evidence = json.loads(row[0])['evidence']
    db.execute('SAVEPOINT quote_evidence')
    try:
        added = sum(index.remember(e['legacy'],e['mid']) for e in evidence)
    except BaseException:
        db.execute('ROLLBACK TO quote_evidence')
        raise
    finally:
        db.execute('RELEASE quote_evidence')
    return added
