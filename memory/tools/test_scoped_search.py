"""Policy tests use no chat text, identities, network or live databases."""
import sqlite3
import unittest
from unittest.mock import patch
import scoped_search as search


class ScopedTests(unittest.TestCase):
    def test_ranker(self):
        self.assertIsNone(search.ranker('1234567890'))
        self.assertIsNone(search.ranker('之前 今天 群里'))
        rank = search.ranker('ABCD')
        self.assertGreater(rank('abcd'), 0)
        self.assertEqual(rank('abc'), 0)

    def test_fail_closed_before_database(self):
        with patch.dict('os.environ', {}, clear=True):
            self.assertEqual(search.search(None, ('private:', '', 0, ''), 'abcd'), [])
            self.assertEqual(search.automatic(None,'abcd','group'), [])
            self.assertEqual(search.group_history(None, ('group:', '', 0, ''), '', '', '', 0, None), [])

    def test_index_install_and_rollback(self):
        db = sqlite3.connect(':memory:')
        try:
            db.execute('CREATE TABLE memories(id INTEGER PRIMARY KEY,origin_chat,origin_seq,is_active,retired)')
            db.execute('BEGIN')
            db.execute(search.INDEX)
            db.execute(search.INDEX)
            self.assertEqual(len(list(db.execute('pragma index_list(memories)'))),1)
            db.rollback()
            self.assertEqual(len(list(db.execute('pragma index_list(memories)'))),0)
        finally:
            db.close()
