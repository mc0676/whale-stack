"""Install, swap, simulate crashes and reject tampering in a disposable home."""
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
import release


def main():
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='whale-install-') as folder:
        home=Path(folder).resolve()
        releases=home/'releases'
        releases.mkdir()
        (home/'data/memory').mkdir(parents=True)
        first=release.install(home,releases,True)
        config=(home/'config.json').read_bytes()
        assert json.loads(config)['isolatedInstall']
        assert not (releases/first/'tools/groups/memewiki').exists()
        assert (releases/first/'bridge/node_modules/ws/LICENSE').is_file()
        smoke="""import {WhaleBridge} from './src/bridge.mjs'
import {loadConfig} from './src/config.mjs'
import assert from 'node:assert/strict'
const {cfg}=loadConfig({rootDir:process.cwd()})
assert.equal(cfg.upstream.url,'')
assert.equal(cfg.behavior.mood.enabled,false)
assert.equal(cfg.behavior.dryRun,true)
cfg.downstream.listen='127.0.0.1:0'
const bridge=new WhaleBridge(cfg)
await bridge.start()
try {
 const port=bridge.httpServer.address().port
 const res=await fetch('http://127.0.0.1:'+port+'/bridge/status')
 assert.equal(res.status,200)
 assert.equal((await res.json()).upstream.connected,false)
} finally {await bridge.stop()}
"""
        local={k:v for k,v in os.environ.items() if not k.upper().startswith(('WG_','WHALE_','DSH_'))}
        local.update(WHALE_GATEWAY_CONFIG=str(home/'config.json'),DSH_HOME=str(home/'data'))
        release.subprocess.run(['node','--input-type=module','-e',smoke],cwd=releases/first/'bridge',
                               env=local,check=True,timeout=15)
        # Use a disposable source snapshot for a real second install.
        source=releases/first
        with patch.object(release,'ROOT',source):
            with (source/'README.md').open('ab') as f:
                f.write(b'\n')
            try:
                second=release.install(home,releases,True)
            finally:
                (source/'README.md').write_bytes((source/'README.md').read_bytes()[:-1])
        assert first!=second and (home/'config.json').read_bytes()==config
        state=dict(current=second,previous=first)
        release.save(home/'release.json',state)
        attempts=[]
        def child(cmd,cwd,env):
            assert cmd==['node','src/index.mjs']
            assert 'WG_UPSTREAM_URL' not in env and env['DSH_HOME']==str(home/'data')
            attempts.append(cwd.parent.name)
            return SimpleNamespace(returncode=1 if len(attempts)<4 else 0)
        with patch.dict(os.environ,WG_UPSTREAM_URL=''),patch.object(release.subprocess,'run',child),patch.object(release.time,'sleep'):
            assert release.supervise(home,releases,state,True)==0
        assert attempts==[second,second,second,first]
        assert json.loads((home/'release.json').read_text())['current']==first
        (source/'README.md').write_text('')
        try:
            release.select(releases,first)
        except ValueError:
            pass
        else:
            raise AssertionError('changed file accepted')
        print('offline install, config preservation, crash rollback, integrity: ok')


if __name__=='__main__':
    main()
