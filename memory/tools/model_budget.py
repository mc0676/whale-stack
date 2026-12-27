"""Shared optional model spend guard. Never stores prompts, outputs or API keys."""
import json
import os
import sqlite3
import sys
import time
import uuid

FIELDS=('input','output','total','micro_cny')


def natural(n):
    if type(n) is not int or n<0:
        raise ValueError('budget integer required')
    return n


def connect():
    db=sqlite3.connect(os.environ['WHALE_BUDGET_DB'],timeout=4)
    db.execute("""CREATE TABLE IF NOT EXISTS model_usage(
        ticket TEXT PRIMARY KEY,turn TEXT,day INTEGER,model TEXT,origin TEXT,
        input INTEGER,output INTEGER,total INTEGER,micro_cny INTEGER,
        in_rate INTEGER,out_rate INTEGER,settled INTEGER DEFAULT 0,stamp INTEGER)""")
    db.execute('CREATE INDEX IF NOT EXISTS model_day ON model_usage(day)')
    db.execute('CREATE INDEX IF NOT EXISTS model_turn ON model_usage(turn)')
    db.execute('CREATE TABLE IF NOT EXISTS model_tool_bytes(ticket TEXT PRIMARY KEY, amount INTEGER NOT NULL)')
    return db


def formation_limits(day, ir, out_rate):
    """A dedicated calendar budget for the live worker, using the existing usage ledger."""
    import datetime
    start = datetime.date(1970, 1, 1)
    month = ((start + datetime.timedelta(days=day)).replace(day=1) - start).days
    limits = []
    for name, minimum, ceiling in [('day', day, 300_000), ('month', month, 6_000_000)]:
        cost = int(os.environ['WHALE_FORMATION_' + name.upper() + '_MICRO_CNY'])
        if not 0 < cost <= ceiling:
            raise ValueError('invalid formation budget')
        # Token ceilings implied by the monetary limit at the configured rates.
        rule = dict(input=cost//ir, output=cost//out_rate, total=cost//min(ir,out_rate), micro_cny=cost)
        limits.append((name, rule, "origin='formation' AND day>=?", (minimum,)))
    return limits


def reserve(model,origin,size,maximum,turn=None,*,tool_bytes=0):
    if not os.environ.get('WHALE_BUDGET_DB'):
        return None
    policy=json.loads(os.environ['WHALE_BUDGET_POLICY'])
    natural(tool_bytes)
    turn=turn or os.environ.get('WHALE_TURN_ID')
    if not turn or not model or not natural(size) or not natural(maximum):
        raise ValueError('missing budget context')
    ir,orr=map(natural,policy['prices'][model])
    if not ir or not orr:
        raise ValueError('unknown price')
    cost=ir*size+orr*maximum
    amount=(size,maximum,size+maximum,cost)
    stamp=int(time.time())
    day=(stamp+28800)//86400
    ticket=uuid.uuid4().hex
    db=connect()
    try:
        db.execute('BEGIN IMMEDIATE')
        limits=[('request','0',()),('turn','turn=?',(turn,)),
                ('day','day=?',(day,)),('all','1',())]
        # The legacy spend ledger includes earlier charges. Mirror its daily
        # ceiling here without draining the live formation budget.
        if origin=='formation' and os.getenv('WHALE_FORMATION_CALENDAR')=='1':
            # Only the formation partition changes. Keep per-request and turn guards.
            for name in ('request','turn'):
                policy[name]['micro_cny']=min(natural(policy[name]['micro_cny']),6000)
            policy['turn']['requests']=min(natural(policy['turn'].get('requests',1)),1)
            limits=limits[:2]
            for name, rule, where, params in formation_limits(day,ir,orr):
                policy[name]=rule
                limits.append((name,where,params))
        elif origin=='legacy':
            from group_delta import LEGACY_DAILY
            policy['day']={field:LEGACY_DAILY for field in FIELDS}
            limits=limits[:2]+[('day',"day=? AND origin='legacy'",(day,))]
        else:
            limits=[(name,"("+where+") AND origin!='legacy'",params)
                    for name,where,params in limits]
        if origin.startswith('bili-') or origin in ('formation','autonomous'):
            if origin.startswith('bili-') or 'autonomous' in policy:
                limits.append(('autonomous',"""day=? AND
                    (origin LIKE 'bili-%' OR origin IN ('formation','autonomous'))""",(day,)))
            if 'chatReserve' in policy:
                for field,amount_reserved in policy['chatReserve'].items():
                    if field not in FIELDS:
                        raise ValueError('invalid reserve')
                    policy['day'][field]=max(0,natural(policy['day'][field])-natural(amount_reserved))
        for name,where,params in limits:
            spent=db.execute("""SELECT sum(input),sum(output),sum(total),sum(micro_cny),
                count(*),sum(amount) FROM model_usage LEFT JOIN model_tool_bytes USING(ticket)
                WHERE """+where,params).fetchone()
            for field,used,new in zip(FIELDS,spent,amount):
                if (used or 0)+new>natural(policy[name][field]):
                    raise ValueError('budget')
            # Repeated transmission of an earlier result consumes input again.
            for field,used,new in zip(('requests','toolBytes'),spent[4:],(1,tool_bytes)):
                if field in policy[name] and (used or 0)+new>natural(policy[name][field]):
                    raise ValueError('budget '+field)
        db.execute('INSERT INTO model_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?)',
                   (ticket,turn,day,model,origin,*amount,ir,orr,stamp))
        if tool_bytes:
            db.execute('INSERT INTO model_tool_bytes VALUES(?,?)',(ticket,tool_bytes))
        db.commit()
        return ticket
    finally:
        db.close()


def settle(ticket,usage):
    if not ticket or not isinstance(usage,dict):
        return
    p,o=usage.get('prompt_tokens'),usage.get('completion_tokens')
    if type(p) is not int or type(o) is not int or p<=0 or o<0:
        return
    db=connect()
    try:
        db.execute('BEGIN IMMEDIATE')
        row=db.execute('SELECT in_rate,out_rate,input,output FROM model_usage WHERE ticket=? AND settled=0',
                       (ticket,)).fetchone()
        if row:
            db.execute('UPDATE model_usage SET input=?,output=?,total=?,micro_cny=?,settled=1 WHERE ticket=?',
                       (p,o,p+o,p*row[0]+o*row[1],ticket))
            db.commit()
            if p>row[2] or o>row[3]:
                raise ValueError('usage exceeds reservation')
            return p*row[0]+o*row[1]
    finally:
        db.close()


if __name__=='__main__':
    args=json.load(sys.stdin)
    if args['action']=='reserve':
        origin=args.get('origin','memory-js')
        if origin not in ('host-stream','memory-js','bili-chat','bili-public','bili-peer','bili-other'):
            raise ValueError('unknown origin')
        print(reserve(args['model'],origin,args['size'],args['maximum'],args['turn'],
                      tool_bytes=args.get('toolBytes',0)) or '')
    elif args['action']=='settle':
        charge=settle(args['ticket'],args['usage'])
        if charge is not None:
            print(charge)
    else:
        raise ValueError('unknown action')
