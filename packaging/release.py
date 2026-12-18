"""Build an isolated versioned install. Never touches the source checkout or starts services on install."""
from pathlib import Path
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid

ROOT=Path(__file__).resolve().parents[1]
PATTERNS=('LICENSE','README.md','THIRD_PARTY.md','bridge/LICENSE','bridge/package*.json',
          'bridge/src/*.mjs','bridge/src/studio.html','bridge/adapters/*/*.js','bridge/adapters/*/*.mjs',
          'memory/*.py','memory/llm.mjs','memory/tools/*.py','memory/tools/*.mjs','memory/plugin/*.js',
          'memory/plugin/*.mjs','memory/plugin/package.json','tools/bili/plugin/*.js','tools/bili/plugin/*.html',
          'tools/bili/plugin/package.json','tools/bili/*.mjs','tools/ops/forced-map/plugin/*.mjs',
          'tools/ops/forced-map/plugin/package.json','tools/groups/*/plugin/*.js','tools/groups/*/plugin/package.json',
          'packaging/*.example.json','packaging/README.md','packaging/release.py','packaging/snapshot.py')


def save(p,data):
    temp=p.with_name('.'+uuid.uuid4().hex)
    with temp.open('x',encoding='utf8') as f:
        json.dump(data,f,ensure_ascii=False,indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp,p)


def select(releases,identity):
    if not re.fullmatch('[0-9a-f]{20}',identity or ''):
        raise ValueError('invalid release')
    folder=releases/identity
    if folder.resolve()!=folder or (folder/'manifest.json').is_symlink():
        raise ValueError('linked release')
    manifest=json.loads((folder/'manifest.json').read_text(encoding='utf8'))
    if fingerprint(manifest)!=identity:
        raise ValueError('invalid manifest')
    for rel,expected in manifest.items():
        file=(folder/rel).resolve()
        if not file.is_relative_to(folder) or hashlib.sha256(file.read_bytes()).hexdigest()!=expected:
            raise ValueError('release files changed')
    return folder


def fingerprint(manifest):
    return hashlib.sha256(json.dumps(manifest,sort_keys=True).encode()).hexdigest()[:20]


def install(home,releases,offline):
    manifest={}
    for pattern in PATTERNS:
        for source in ROOT.glob(pattern):
            if not source.is_file() or source.is_symlink() or not source.resolve().is_relative_to(ROOT):
                continue
            if source.name.startswith('check_') or source.is_relative_to(ROOT/'tools/groups/memewiki'):
                continue  # upstream attribution incomplete
            manifest[source.relative_to(ROOT).as_posix()]=hashlib.sha256(source.read_bytes()).hexdigest()
    for required in ('LICENSE','THIRD_PARTY.md','bridge/package-lock.json','bridge/src/index.mjs','packaging/snapshot.py'):
        if required not in manifest:
            raise ValueError('missing release file: '+required)
    identity=fingerprint(manifest)
    target=releases/identity
    if not target.exists():
        staging=releases/('.build-'+uuid.uuid4().hex)
        staging.mkdir()
        try:
            for rel in manifest:
                dest=staging/rel
                dest.parent.mkdir(exist_ok=True,parents=True)
                shutil.copyfile(ROOT/rel,dest)
            save(staging/'manifest.json',manifest)
            npm=shutil.which('npm.cmd' if os.name=='nt' else 'npm')
            if not npm:
                raise RuntimeError('npm missing')
            subprocess.run([npm,'ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund']+
                           (['--offline'] if offline else []),cwd=staging/'bridge',check=True)
            staging.rename(target)
        finally:
            if staging.exists():
                shutil.rmtree(staging)
    select(releases,identity)
    config=home/'config.json'
    if not config.exists():
        cfg=json.loads((target/'packaging/gateway.example.json').read_text())
        cfg['storage']['dbPath']=str(home/'data/gateway.db')
        cfg['isolatedInstall']=True
        cfg['logging']={'dir':str(home/'data/logs')}
        cfg['memoryDbPath']=str(home/'data/memory/memory.db')
        cfg['personaPath']=str(home/'data/persona-card.md')
        cfg['groupsPath']=str(home/'data/whale-groups.md')
        cfg['pollDir']=str(home/'data/whale-poll')
        cfg['behavior']['mood']['llmPath']=str(target/'memory/llm.mjs')
        cfg['memoryDir']=str(home/'data/memory')
        save(config,cfg)
    return identity


def supervise(home,releases,state,rollback):
    crashes=[]
    while True:
        release=select(releases,state['current'])
        env=dict(os.environ,WHALE_GATEWAY_CONFIG=str(home/'config.json'),
                 WHALE_LLM_SCRIPT=str(release/'memory/llm.mjs'),
                 WHALE_HISTORY_SCRIPT=str(release/'memory/tools/memory_history.py'),
                 WHALE_PYTHON=sys.executable)
        config=json.loads((home/'config.json').read_text(encoding='utf8'))
        if config.get('isolatedInstall') is True:
            # Explicit opt-in to a real host is done in the private install config.
            if config.get('upstream',{}).get('url')!='' or config['behavior'].get('dryRun') is not True:
                raise ValueError('isolated install must stay disconnected and dry')
            env={k:v for k,v in env.items() if not k.upper().startswith(('WG_','WHALE_','DSH_'))
                 or k in ('WHALE_PYTHON','WHALE_GATEWAY_CONFIG','WHALE_LLM_SCRIPT','WHALE_HISTORY_SCRIPT')}
            env['DSH_HOME']=str(home/'data')
        from snapshot import FILES
        for rel,key in FILES.items():
            location=home/'data'/rel
            if rel=='gateway.db':
                location=Path(config['storage']['dbPath'])
            elif rel=='memory/memory.db' and config.get('memoryDbPath'):
                location=Path(config['memoryDbPath'])
            if location.is_file() or rel=='gateway.db':
                env.setdefault(key,str(location))
        start=time.monotonic()
        result=subprocess.run(['node','src/index.mjs'],cwd=release/'bridge',env=env)
        if result.returncode in (0,130,143,-2,-15):
            return result.returncode
        now=time.monotonic()
        crashes=[t for t in crashes if now-t<300]
        crashes.append(now)
        save(home/'health.json',dict(at=int(time.time()),duration=int(now-start),
                                      failures=len(crashes),exit=result.returncode,release=state['current']))
        if len(crashes)>=3:
            if not rollback or not state.get('previous'):
                return 1
            select(releases,state['previous'])
            state={'current':state['previous'],'previous':state['current']}
            save(home/'release.json',state)
            rollback=False
            crashes.clear()
        time.sleep(min(30,2**len(crashes)))


def main():
    p=argparse.ArgumentParser()
    p.add_argument('action',choices=['install','rollback','status','run'])
    p.add_argument('--home',type=Path,required=True)
    p.add_argument('--offline',action='store_true')
    p.add_argument('--rollback-on-crash',action='store_true')
    args=p.parse_args()
    os.umask(0o077)
    home=args.home.resolve()
    if home.is_relative_to(ROOT) or home in (Path.home(),Path(home.anchor)):
        raise ValueError('choose a dedicated external directory')
    releases=home/'releases'
    if releases.is_symlink() or (home/'data').is_symlink():
        raise ValueError('linked installation directory')
    meta=home/'release.json'
    state=json.loads(meta.read_text()) if meta.exists() else {}
    if args.action=='install':
        home.mkdir(mode=0o700,parents=True,exist_ok=True)
        releases.mkdir(mode=0o700,parents=True,exist_ok=True)
        (home/'data/memory').mkdir(exist_ok=True,parents=True)
        name=install(home,releases,args.offline)
        if state.get('current')!=name:
            state={'current':name,'previous':state.get('current')}
            save(meta,state)
    elif args.action=='rollback':
        select(releases,state.get('previous'))
        state={'current':state['previous'],'previous':state['current']}
        save(meta,state)
    elif args.action=='run':
        return supervise(home,releases,state,args.rollback_on_crash)
    elif state:
        select(releases,state['current'])
    print(json.dumps(state))
    return 0


if __name__=='__main__':
    sys.exit(main())
