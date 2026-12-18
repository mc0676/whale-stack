"""Offline state checks. No dialogue, external services, or production databases."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'memory/tools'))
sys.path.insert(0,str(ROOT/'memory'))
import privacy_guard
import memory_versions as versions
import memory_history as history
import model_budget as budget


class Offline(unittest.TestCase):
    def test_privacy_defaults(self):
        db=sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.execute('CREATE TABLE memories(id INTEGER PRIMARY KEY,content,context,source,privacy)')
        self.assertEqual(privacy_guard.install(db),0)
        self.assertEqual(privacy_guard.install(db),0)
        self.assertEqual(db.execute("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name LIKE 'whale_protect_%'").fetchone()[0],2)
        with patch.dict(os.environ,WHALE_VERIFIED_PRIVATE_QQ=''):
            self.assertEqual(privacy_guard.visible('group'),privacy_guard.visible('private'))
        with patch.dict(os.environ,WHALE_VERIFIED_PRIVATE_QQ='12345'):
            self.assertEqual(privacy_guard.visible('group'),privacy_guard.visible('private:123456'))
            self.assertNotEqual(privacy_guard.visible('group'),privacy_guard.visible('private:12345'))

    def test_versions(self):
        db=sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.execute('CREATE TABLE memories(id INTEGER PRIMARY KEY,'+','.join(versions.FIELDS)+')')
        versions.install(db)
        versions.install(db)
        scope='group:1'
        def advance(batch,start,end):
            return versions.apply_delta(db,scope,batch*64,start,end,[],lambda *_:False)
        self.assertTrue(advance('a',0,1))
        self.assertFalse(advance('a',0,1))
        with self.assertRaises(ValueError):
            advance('a',0,2)
        with self.assertRaises(ValueError):
            advance('b',0,2)
        self.assertTrue(advance('b',1,2))
        self.assertEqual(history.timeline(db,scope)['total'],0)
        with self.assertRaises(ValueError):
            history.timeline(db,'private:1')

    def setUp(self):
        root=tempfile.TemporaryDirectory(prefix='whale-budget-')
        self.addCleanup(root.cleanup)
        env=patch.dict(os.environ,WHALE_BUDGET_DB=str(Path(root.name)/'usage.db'))
        env.start()
        self.addCleanup(env.stop)

    def policy(self,**limits):
        result={'prices':{'local':[1,1]}}
        for name in ('request','turn','day','all','autonomous'):
            result[name]={field:limits.get(name,100) for field in budget.FIELDS}
        result['chatReserve']={'total':limits.get('reserve',0)}
        os.environ['WHALE_BUDGET_POLICY']=json.dumps(result)

    def test_request_count_and_tool_bytes(self):
        self.policy()
        policy=json.loads(os.environ['WHALE_BUDGET_POLICY'])
        policy['request']['toolBytes']=8
        policy['turn'].update(requests=2,toolBytes=10)
        policy['day']['requests']=3
        os.environ['WHALE_BUDGET_POLICY']=json.dumps(policy)
        with self.assertRaisesRegex(ValueError,'toolBytes'):
            budget.reserve('local','chat',10,1,'a',tool_bytes=9)
        t=budget.reserve('local','chat',10,1,'a',tool_bytes=8)
        budget.settle(t,dict(prompt_tokens=3,completion_tokens=1))
        with self.assertRaisesRegex(ValueError,'toolBytes'):
            budget.reserve('local','chat',10,1,'a',tool_bytes=3)
        budget.reserve('local','chat',10,1,'a',tool_bytes=2)
        with self.assertRaisesRegex(ValueError,'requests'):
            budget.reserve('local','chat',1,1,'a')
        budget.reserve('local','chat',1,1,'b')
        with self.assertRaisesRegex(ValueError,'requests'):
            budget.reserve('local','chat',1,1,'c')

    def test_reservation(self):
        self.policy(request=10,turn=12)
        with self.assertRaisesRegex(ValueError,'budget'):
            budget.reserve('local','chat',8,3,'first')
        ticket=budget.reserve('local','chat',7,3,'first')
        with self.assertRaisesRegex(ValueError,'budget'):
            budget.reserve('local','chat',2,2,'first')
        budget.settle(ticket,dict(prompt_tokens=4,completion_tokens=1))
        budget.settle(ticket,dict(prompt_tokens=1,completion_tokens=0))
        self.assertTrue(budget.reserve('local','chat',4,3,'first'))
        with self.assertRaisesRegex(ValueError,'budget'):
            budget.reserve('local','chat',1,1,'first')

    def test_background(self):
        self.policy(day=20,autonomous=10,all=20)
        budget.reserve('local','bili-dm',5,4,'a')
        with self.assertRaisesRegex(ValueError,'budget'):
            budget.reserve('local','formation',1,1,'b')
        self.policy(day=20,autonomous=20,reserve=10,all=20)
        with self.assertRaisesRegex(ValueError,'budget'):
            budget.reserve('local','formation',1,1,'b')
        self.assertTrue(budget.reserve('local','chat',6,5,'c'))
        self.policy(day=100,all=20)
        with self.assertRaisesRegex(ValueError,'budget'):
            budget.reserve('local','chat',1,1,'d')


if __name__=='__main__':
    unittest.main()
