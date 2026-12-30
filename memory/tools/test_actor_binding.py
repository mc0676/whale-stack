import sqlite3
import sys
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
if str(TOOLS) not in sys.path:
    sys.path.insert(0, str(TOOLS))

import memory_history as mh


class ActorBindingTest(unittest.TestCase):
    def test_resolve_aliases_maps_to_nick_qq_and_anonymize_map(self):
        db = sqlite3.connect(':memory:')
        db.execute('CREATE TABLE messages(chat_id TEXT, seq INTEGER, user_id TEXT, nick TEXT)')
        db.execute("INSERT INTO messages VALUES('group:123', 1, '10001', '小明')")
        db.execute("INSERT INTO messages VALUES('group:123', 2, '10002', '')")
        ev = [{'who': 'P1', 'qq': '10001'}, {'who': 'P2', 'qq': '10002'}]
        # Point mh.sources to main.messages for this isolated test
        orig_sources = mh.sources
        mh.sources = lambda _db: 'messages'
        try:
            out = mh.resolve_aliases(db, 'group:123', 'P1提到P2昨天没上线', ev)
            self.assertEqual(out, '小明(10001)提到10002昨天没上线')
            anon = mh.resolve_aliases(
                db, 'group:123', 'P1提到P2', ev,
                anonymize_map={'10001': '成员 1', '10002': '成员 2'},
            )
            self.assertEqual(anon, '成员 1提到成员 2')
        finally:
            mh.sources = orig_sources
            db.close()


if __name__ == '__main__':
    unittest.main()
