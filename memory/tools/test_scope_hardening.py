"""Offline scope checks, scalar sentinels only."""
import sqlite3
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import whale_tool

OPS = ('profile', 'timeline', 'event', 'person')
SCOPES = ('bili:owner', 'private:123456')


class ScopeHardening(unittest.TestCase):
    def setUp(self):
        for module in ('whale_tool', 'scoped_search'):
            mock = patch(module+'.trusted_qqs', return_value=['123456'])
            mock.start()
            self.addCleanup(mock.stop)
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE memories(id,created_at,content,context,privacy,is_active,retired,
                                  kind,actor_qq,actor_nick,source);
            INSERT INTO memories VALUES(1,datetime('now'),'M1','12345',1,1,0,
                                        'fact',123456,'12345','local');
            CREATE TABLE whale_scoped(legacy,scope,seq);
            ATTACH ':memory:' AS g;
            CREATE TABLE g.messages(chat_id,chat_type,message_id,seq,user_id,is_bot,raw_text,ts);
        """)

    def query(self, op, scope, allow=False, **args):
        refs = {}
        with patch('scoped_search.search', return_value=[]):
            result = whale_tool.action(self.db, (scope,'2',2,'123456'),
                dict(action=op, **args), 1200, lambda *a: allow, refs=refs)
        self.assertEqual(bool(result), bool(refs))
        return result

    def check_fallback(self, expected, **args):
        for op in OPS:
            for scope in SCOPES:
                with self.subTest(op=op,scope=scope,args=args):
                    self.assertEqual(bool(self.query(op,scope,**args)), expected)

    def test_exact_identity(self):
        self.check_fallback(True, qq='123456')
        self.check_fallback(False, qq='12345')
        self.db.execute('ALTER TABLE memories RENAME COLUMN actor_qq TO old_qq')
        self.check_fallback(False, qq='12345')
        self.check_fallback(True)

    def test_scoped_never_falls_back(self):
        self.db.execute("INSERT INTO whale_scoped VALUES(1,'group:1234',1)")
        self.check_fallback(False)
        self.check_fallback(False, qq='123456')

    def test_missing_index(self):
        self.db.execute('DROP TABLE whale_scoped')
        self.check_fallback(True)
        self.db.execute("UPDATE memories SET source='chat:group:1234'")
        self.check_fallback(False)

    def test_history_callback_and_revocation(self):
        self.db.executescript("""
            INSERT INTO whale_scoped VALUES(1,'private:123456',1);
            UPDATE memories SET source='chat:private:123456';
        """)
        self.db.executemany("INSERT INTO g.messages VALUES('private:123456','private',?,?,123456,0,?,?)",
                            [(str(n),n,'M'+str(n),int(time.time())) for n in (1,2)])
        for op in ('today','history'):
            for scope in SCOPES:
                self.assertFalse(self.query(op,scope))
                self.assertTrue(self.query(op,scope,True))
        self.db.executescript("""
            CREATE TABLE g.whale_revoked(scope,mid);
            INSERT INTO g.whale_revoked VALUES('private:123456','1');
        """)
        for op in ('today','history'):
            for scope in SCOPES:
                self.assertFalse(self.query(op,scope,True))

    def test_bili_pool_excludes_scoped(self):
        self.db.execute("UPDATE memories SET source='bili:owner'")
        self.assertTrue(self.query('history','bili:owner'))
        self.db.execute("INSERT INTO whale_scoped VALUES(1,'group:1234',1)")
        self.assertFalse(self.query('history','bili:owner'))


if __name__ == '__main__':
    unittest.main()
