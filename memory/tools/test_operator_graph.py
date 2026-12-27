"""Isolated database contracts. No native messages, network or production paths."""
import json
import sqlite3
import unittest
from unittest.mock import patch
import memory_history as history


class GraphTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.executescript("""
          CREATE TABLE memories(id INTEGER PRIMARY KEY,hits_used INTEGER,hits_retrieved INTEGER);
          INSERT INTO memories VALUES(1, 0, 2), (2, 3, 4), (3, NULL, 7);
          CREATE TABLE whale_revision(scope,key,version,kind,payload,active,recorded_at);
        """)

    def test_aggregate(self):
        counted = history.graph_counts(self.db,[{'legacy':1},{'legacy':'1'},{'legacy':2}],
                                       {'hits_used','hits_retrieved'})
        self.assertEqual(counted,{'hitsUsed':3,'hitsRetrieved':6})
        self.assertIsNone(history.graph_counts(self.db,[{'legacy':3}],{'hits_used'})['hitsUsed'])
        self.assertEqual(history.graph_counts(self.db,[{'legacy':4}],{'hits_used'}),{})

    def test_graph_reads_only_latest_active_authorized_scope(self):
        for scope,key,version,active,legacy in [('group:1','a',1,1,2),('group:1','a',2,1,1),
                 ('group:1','b',1,1,3),('group:2','c',1,1,2),('group:1','d',1,0,2)]:
            record=dict(people=[],topic='',text='',evidence=[{'legacy':legacy}])
            self.db.execute("INSERT INTO whale_revision VALUES(?,?,?,'event',?,?,NULL)",
                            (scope,key,version,json.dumps(record),active))
        self.db.execute('PRAGMA query_only=ON')
        with patch.object(history,'safe',side_effect=lambda db,scope,item:item['evidence'][0]['legacy']!=3):
            result=history.timeline(self.db,'group:1',graph=True,limit=500)
        self.assertEqual(result['total'],1)
        entry=result['entries'][0]
        self.assertEqual(entry['hitsUsed'],0)
        self.assertNotIn('refs',entry)
        self.assertNotIn('hitsInjected',entry)
        with self.assertRaises(ValueError):
            history.timeline(self.db,'private:1',graph=True)
        with self.assertRaises(ValueError):
            history.timeline(self.db,'group:1',limit=500)


if __name__=='__main__':
    unittest.main()
