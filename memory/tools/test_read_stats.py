"""Scalar fixtures only. Full authorization and expiry replay runs on a server copy."""
import sqlite3
import unittest
import read_stats


class ReadStatsTest(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.ref=read_stats.version_ref('scope','key',1)

    def result(self,mid):
        with self.db:
            return read_stats.record(self.db,'session','scope',mid,{self.ref:'private-sentinel'})[0]['id']

    def test_receipts_are_bounded_by_session_and_turn(self):
        receipts=[self.result('a'),self.result('a')]
        self.assertEqual(read_stats.feedback(self.db,'other',receipts),0)
        self.assertEqual(read_stats.feedback(self.db,'session',receipts),1)
        self.assertEqual(read_stats.feedback(self.db,'session',receipts),0)
        self.assertEqual(read_stats.feedback(self.db,'session',[self.result('a')]),0)
        self.assertEqual(read_stats.feedback(self.db,'session',[self.result('b')]),1)
        self.assertEqual(self.db.execute('SELECT returned,used FROM whale_read_stats').fetchone(),(4,2))
        self.assertNotIn('private-sentinel',''.join(self.db.iterdump()))

    def test_expired_receipt_is_not_a_hit(self):
        receipt=self.result('c')
        with self.db:self.db.execute("UPDATE whale_read_receipt SET expires=0")
        self.assertEqual(read_stats.feedback(self.db,'session',[receipt]),0)
        self.assertNotEqual(self.ref,read_stats.version_ref('scope','key',2))
        self.assertNotEqual(self.ref,read_stats.version_ref('other','key',1))


if __name__=='__main__':
    unittest.main()
