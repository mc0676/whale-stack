"""Offline checks for the live formation partition. No prompts, network or real ledger."""
import json
import os
from pathlib import Path
import tempfile
from unittest.mock import patch
import model_budget as guard


def check():
    def reserve(key, size=1000, out=250):
        return guard.reserve('deepseek-flash', 'formation', size, out, key)

    def denied(key, **kw):
        try:
            reserve(key, **kw)
        except ValueError as err:
            assert str(err) in ('budget','budget requests')
        else:
            raise AssertionError('expected denial')

    with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {
        'WHALE_BUDGET_DB': str(Path(folder)/'usage.db'),
        'WHALE_BUDGET_POLICY': json.dumps({
            'prices': {'deepseek-flash': [2, 8]},
            'request': dict(input=4500,output=300,total=4800,micro_cny=11400),
            'turn': dict(input=6500,output=500,total=7000,micro_cny=17000)}),
        'WHALE_FORMATION_CALENDAR':'1',
        'WHALE_FORMATION_DAY_MICRO_CNY':'6000',
        'WHALE_FORMATION_MONTH_MICRO_CNY':'10000'
    }), patch.object(guard.time, 'time', return_value=0) as now:
        # Last second before the final local day in December.
        import datetime as dt
        now.return_value=int(dt.datetime(2026,12,30,15,59,59,tzinfo=dt.timezone.utc).timestamp())
        denied('bad',out=301)
        ticket=reserve('a')
        denied('b')
        guard.settle(ticket,{'prompt_tokens':600,'completion_tokens':100})
        denied('a',size=100,out=100)
        reserve('b')
        denied('c')
        now.return_value+=1
        reserve('c')
        denied('d',size=100,out=100)
        now.return_value+=86400
        reserve('d')
        os.environ['WHALE_FORMATION_MONTH_MICRO_CNY']='6000001'
        try:
            reserve('e')
        except ValueError as err:
            assert str(err)=='invalid formation budget'
        else:
            raise AssertionError('disabled hard ceiling')


if __name__=='__main__':
    check()
    print('formation budget OK')
