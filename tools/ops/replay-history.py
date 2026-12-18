"""Run locally on server-exported QQ history. No credentials or chat content on stdout."""
import argparse
import contextlib
import inspect
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

# Run this query only on the deployment host. Only group messages enter the pipe.
def export_history(with_replies=False):
    import sqlite3
    db = sqlite3.connect("file:/root/whale-gateway/data/gateway.db?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    for end in db.execute("""SELECT chat_id,seq FROM messages
        WHERE chat_type='group' AND triggered=1 AND is_bot=0 AND message_id IS NOT NULL
        ORDER BY seq DESC LIMIT 30"""):
        rows = list(db.execute("""SELECT seq,chat_type,chat_id,user_id,nick,is_admin,is_bot,
             triggered,message_id,ts,text_summary,raw_text FROM messages
             WHERE chat_id=? AND chat_type='group' AND seq<=? ORDER BY seq DESC LIMIT 32""",
             (end['chat_id'], end['seq'])))
        if any(r['triggered'] and not r['is_bot'] and r['message_id'] for r in rows[2:-1]):
            batch = [dict(r) for r in reversed(rows)]
            if with_replies:
                import subprocess
                lookup = """
import { WebSocket } from 'ws';
import { readFileSync } from 'node:fs';
const rows = JSON.parse(readFileSync(0, 'utf8'));
const {url='ws://127.0.0.1:3001', accessToken} = JSON.parse(readFileSync('config.json','utf8')).upstream ?? {};
if (!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname)) process.exit(2);
const ws = new WebSocket(url, {headers: accessToken ? {Authorization: 'Bearer '+accessToken} : {}});
const pending = new Set();
function finish() { console.log(JSON.stringify(rows)); ws.terminate(); clearTimeout(timer); }
const timer = setTimeout(finish, 12000);
ws.on('error', () => process.exit(3));
ws.on('open', () => {
  for (const [echo,r] of rows.entries()) {
    if (!r.message_id || r.is_bot) continue;
    pending.add(echo);
    ws.send(JSON.stringify({action:'get_msg', params:{message_id:Number(r.message_id)}, echo}));
  }
});
ws.on('message', raw => {
  const {echo,data:d} = JSON.parse(raw);
  if (echo == null || !pending.delete(Number(echo))) return;
  const r = rows[Number(echo)];
  if (d && String(d.message_id) === String(r.message_id) && 'group:'+d.group_id === r.chat_id &&
      String(d.user_id ?? d.sender?.user_id) === String(r.user_id) && Array.isArray(d.message))
    r.reply_id = d.message.find(s => s.type === 'reply')?.data?.id ?? null;
  if (!pending.size) finish();
});
"""
                batch = json.loads(subprocess.check_output(
                    ['node', '--input-type=module', '-e', lookup], cwd='/root/whale-gateway',
                    input=json.dumps(batch).encode(), stderr=subprocess.DEVNULL, timeout=18))
            print(json.dumps(batch, ensure_ascii=True))
            return
    raise RuntimeError('No suitable pair of group events')


def memory_check(rows, temp):
    root = Path(__file__).resolve().parents[2] / 'memory'
    sys.path[:0] = [str(root), str(root / 'tools')]
    path = str(Path(temp) / 'memory.db')
    os.environ.update(DSH_HOME=temp, WHALE_MEMORY_DB=path, MEM_DB=path,
                      MEM_LEDGER=str(Path(temp) / 'ledger.json'))
    import memory_graph as graph
    import mem_ledger as ledger
    def offline(*args, **kwargs):
        raise RuntimeError('Model calls disabled')
    graph.call_api = offline
    graph.init()
    graph.init()
    items = [dict(text=r['raw_text'], source='chat:' + r['chat_id'],
                  meta=dict(chatId=r['chat_id'], seq=r['seq'], userId=r['user_id'], nick=r['nick']))
             for r in rows if not r['is_bot'] and r['raw_text'] and 4 <= len(r['raw_text']) <= 200
             and not graph.is_noise(r['raw_text']) and not graph.PRIVATE_RE.search(r['raw_text'])]
    if not items:
        return {'skipped': 'no eligible messages'}
    graph._bulk_ephemeral(items)
    assert ledger.cmd_init() == 0
    v1 = ledger.load()
    v1['version'] = 1
    for entry in v1['entries'].values():
        entry.pop('status')
    ledger.save(v1)
    assert ledger.cmd_sync() == 0 and ledger.load()['version'] == 2
    assert ledger.check() == ([], [], len(items))
    assert ledger.cmd_rebase() == 0 and ledger.load()['version'] == 2
    assert ledger.check() == ([], [], len(items))
    for item in items:
        for _ in range(2):
            graph.recall(item['text'], quiet=True)
    with graph.conn() as db:
        repeated = db.execute('SELECT count(*) FROM memories WHERE hits_retrieved>=2').fetchone()[0]
        assert db.execute("SELECT count(*) FROM memories WHERE kind!='ephemeral'").fetchone()[0] == 0
    n = sum(graph.track_mentions(x['text'], x['meta']) for x in items)
    assert not any(graph.track_mentions(x['text'], x['meta']) for x in items)
    return dict(ledger_rows=len(items), repeated_retrievals=repeated, distinct_mentions=n)


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Assertions required')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', help='Read-only SSH source. Without this, read history JSON from stdin.')
    parser.add_argument('--key', help='SSH identity file')
    parser.add_argument('--replies', action='store_true', help='Verify reply segments via local OneBot get_msg')
    args = parser.parse_args()
    if args.host:
        ssh = ['ssh', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oUpdateHostKeys=no',
               '-oConnectTimeout=8']
        if args.key:
            ssh.extend(['-i', args.key])
        script = 'import json\n' + inspect.getsource(export_history) + f'\nexport_history({args.replies})\n'
        rows = json.loads(subprocess.check_output(
            [*ssh, '--', args.host, 'python3', '-'], input=script.encode(), timeout=30))
    else:
        rows = json.load(sys.stdin)
    assert rows and all(r['chat_type']=='group' and r['chat_id']==rows[0]['chat_id'] for r in rows)
    with tempfile.TemporaryDirectory() as temp, contextlib.redirect_stdout(io.StringIO()):
        result = memory_check(rows, temp)
    print('memory', result, flush=True)
    script = Path(__file__).with_name('replay-context.mjs')
    subprocess.run(['node', str(script)], input=json.dumps(rows).encode(), check=True)
