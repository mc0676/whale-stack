"""Local phase checks. No API calls or SSH. Does not run tests on import."""
from pathlib import Path
import argparse
import ast
import os
import subprocess
import tempfile
import sys
import sys

ROOT=Path(__file__).resolve().parents[2]
JS=['bridge/src/'+name+'.mjs' for name in
    ('bridge','config','attention','turn-context','quoted-media','conversation-index','memory-view','mood-input')]
JS+=['bridge/adapters/dsh-bridge-context/index.js','bridge/adapters/dsh-bridge-context/request-meter.mjs',
     'bridge/adapters/dsh-bridge-context/tool-directory.mjs','tools/ops/pilot-directory-check.mjs',
     'bridge/adapters/dsh-bridge-context/chat-agent.mjs','tools/ops/pilot-chat-agent-check.mjs',
     'bridge/adapters/dsh-bridge-context/tool-history.mjs','tools/ops/pilot-history-check.mjs',
     'tools/bili/plugin/scheduler.js','tools/bili/plugin/poll-runtime.js','memory/llm.mjs',
     'memory/plugin/index.js','memory/plugin/memory-tool.mjs','memory/tools/deepseek-delta.mjs']
JS+=['bridge/src/day-memory.mjs','bridge/src/budget-view.mjs','tools/bili/plugin/dm-channel.js','tools/bili/dm-status.mjs',
     'tools/bili/prepare-dm-cli.mjs','tools/bili/dm-reconcile.mjs']
PY=['memory/memory_graph.py','tools/ops/check-memory.py','memory/tools/activity_worker.py']+['memory/tools/'+name+'.py' for name in
    ('memory_versions','group_delta','quote_index','whale_tool','conversation_batch','formation',
     'lifecycle','model_budget','check_whale_tool','check_quotes','check_versions')]


JS+=['bridge/src/capability-routes.mjs','bridge/src/memory-admin.mjs',
     'bridge/src/private-replay.mjs','tools/ops/forced-map/plugin/index.mjs','tools/bili/plugin/private-windows.js']
PY+=['memory/tools/memory_history.py','packaging/release.py','memory/privacy_guard.py',
     'memory/tools/legacy_compact.py','memory/tools/legacy_background.py','memory/tools/qq_history.py',
     'tools/ops/context-check.py']
JS+=['bridge/src/conversation-day.mjs']

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--contracts',action='store_true',help='Also run local adapter and scheduler test suites')
    args=parser.parse_args()
    env={k:v for k,v in os.environ.items() if k.upper() in
         ('PATH','PATHEXT','SYSTEMROOT','WINDIR','TEMP','TMP','LANG','LC_ALL','COMSPEC')}
    failures=[]
    def node(label,command,data=None):
        try:
            with tempfile.TemporaryDirectory(prefix='whale-home-') as home:
                p=subprocess.run(['node',*command],cwd=ROOT,env=dict(env,HOME=home,USERPROFILE=home),
                                 input=data,capture_output=True,timeout=60)
            if p.returncode:
                failures.append((label,'Node exit '+str(p.returncode)))
        except (OSError,subprocess.TimeoutExpired) as e:
            failures.append((label,type(e).__name__))
    for file in PY:
        try:
            source=(ROOT/file).read_text(encoding='utf-8-sig')
            compile(source,file,'exec')
        except (OSError,SyntaxError,UnicodeError) as e:
            failures.append((file,type(e).__name__+' line '+str(getattr(e,'lineno','?'))))
    for file in JS:
        node(file,['--check',file])
    html=(ROOT/'bridge/src/studio.html').read_text(encoding='utf-8-sig')
    node('studio.html',['--check','-'],html.split('<script>',1)[1].split('</script>',1)[0].encode())
    suites=['bridge/test/adapter.test.mjs','tools/bili/test/scheduler.test.mjs',
            'bridge/test/offline-controls.test.mjs'] if args.contracts else []
    for suite in suites:
        node(suite,['--test',suite])
    if args.contracts:
        suite='tools/ops/offline-check.py'
        suites.append(suite)
        p=subprocess.run([sys.executable,'-B',suite],cwd=ROOT,env=env,capture_output=True,timeout=60)
        if p.returncode:
            failures.append((suite,'Python exit '+str(p.returncode)))
    print('checks',len(PY)+len(JS)+1+len(suites),'failures',len(failures))
    for label,reason in failures:
        print(label,reason)
    return int(bool(failures))


if __name__=='__main__':
    sys.exit(main())
