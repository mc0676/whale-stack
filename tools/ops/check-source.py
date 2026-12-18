"""Read-only runtime source comparison. See --help. No credentials or file contents are logged."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
# Fixed deployment paths only. Never interpolate remote filenames into a command.
MAP = {
    'bridge/src': 'whale-gateway/src',
    'bridge/test': 'whale-gateway/test',
    'bridge/adapters/dsh-bridge-context': 'whale-gateway/adapters/dsh-bridge-context',
    'memory/plugin': '.dsh/plugins/dsh-whale-memory',
    'tools/bili/plugin': '.dsh/plugins/dsh-bili-whale',
    'tools/groups/memewiki/plugin': '.dsh/plugins/dsh-memewiki',
    'tools/groups/whale-groups/plugin': '.dsh/plugins/dsh-whale-groups',
    'tools/groups/whale-qzone/plugin': '.dsh/plugins/dsh-whale-qzone',
    'tools/ops/forced-map/plugin': '.dsh/plugins/dsh-forced-map',
}
FILES = {
    'bridge/package.json': 'whale-gateway/package.json',
    'bridge/package-lock.json': 'whale-gateway/package-lock.json',
    'memory/llm.mjs': '.dsh/llm.mjs',
    'memory/memory_graph.py': '.dsh/memory/memory_graph.py',
    'memory/scan.py': '.dsh/memory/scan.py',
    'memory/tools/starmap-export.py': '.dsh/memory/starmap-export.py',
    'tools/bili/bili-card.mjs': '.dsh/scripts/bili-card.mjs',
    'tools/ops/inventory/inventory.mjs': '.dsh/inventory.mjs',
    'tools/ops/inventory/scan-map.mjs': '.dsh/scan-map.mjs',
}
for name in ('mem_health.py', 'mem_backup.py', 'mem_ledger.py'):
    FILES['memory/tools/' + name] = '.dsh/memory/tools/' + name
for name in ('learn-expressions.mjs', 'run-expressions.sh', 'whale-schedule.mjs'):
    FILES['tools/ops/scripts/' + name] = '.dsh/scripts/' + name

for local, remote in list(MAP.items()):
    if remote.startswith('.dsh/plugins/') and not local.startswith('tools/ops/'):
        MAP[local] = remote + '/lib'
        FILES[local + '/package.json'] = remote + '/package.json'
FILES['tools/groups/memewiki/plugin/client.js'] = '.dsh/plugins/dsh-memewiki/client.js'
PATTERNS = ('*.js', '*.mjs', '*.html', 'package.json')
GLOBS = [p + '/' + g for p in MAP.values() for g in PATTERNS]
COMMAND = ("set -e; cd /root; for f in " + ' '.join([*GLOBS, *FILES.values()]) +
           '; do if [ -f "$f" ]; then sha256sum "$f"; fi; done')


def collect(command):
    data = subprocess.check_output([*command, 'bash', '-s'], input=(COMMAND + '\n').encode(), timeout=90).decode()
    hashes = {}
    for line in data.splitlines():
        digest, path = line.split('  ', 1)
        hashes[path] = digest
    if 'whale-gateway/src/bridge.mjs' not in hashes:
        raise RuntimeError('Gateway not found. Verify deployment paths.')
    return hashes


def snapshot(server, wsl):
    names = FILES.copy()
    for local, remote in MAP.items():
        for pattern in PATTERNS:
            for path in (ROOT / local).glob(pattern):
                names.setdefault(local + '/' + path.name, remote + '/' + path.name)
        for name in server.keys() | wsl.keys():
            if name.startswith(remote + '/'):
                names[local + name[len(remote):]] = name
    result = {}
    for local, remote in sorted(names.items()):
        path = ROOT / local
        digest = hashlib.sha256(path.read_bytes().replace(b'\r\n', b'\n')).hexdigest() if path.is_file() else None
        result[local] = [server.get(remote), digest, wsl.get(remote)]
    return result


def compare(current, baseline=None):
    changed = 0
    for name in sorted(set(current) | set(baseline or {})):
        values = current.get(name, [None] * 3)
        if baseline is None:
            if len(set(values)) == 1:
                continue
        elif baseline.get(name) == values:
            continue
        print(name, *(v[:12] if v else '-' for v in values))
        changed += 1
    print(f'{len(current)} paths, {changed} differences (server local-LF WSL, - = absent)')
    return changed


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Compare mapped runtime source hashes. Exit 1 for differences.')
    parser.add_argument('--host', required=True, help='SSH host or user@host')
    parser.add_argument('--key', help='SSH identity file')
    parser.add_argument('--distro', default='Debian')
    parser.add_argument('--save', type=Path, help='Create a new JSON snapshot of hashes only')
    parser.add_argument('--baseline', type=Path, help='Show changes since a saved snapshot')
    args = parser.parse_args()
    ssh = ['ssh', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oUpdateHostKeys=no', '-oConnectTimeout=8']
    if args.key:
        ssh.extend(['-i', args.key])
    try:
        baseline = json.loads(args.baseline.read_text(encoding='utf8')) if args.baseline else None
        server = collect([*ssh, '--', args.host])
        wsl = collect(['wsl.exe', '-d', args.distro, '-u', 'root', '--'])
        current = snapshot(server, wsl)
        if args.save:
            with args.save.open('x', encoding='utf8') as fp:
                json.dump(current, fp, indent=2, sort_keys=True)
                fp.write('\n')
        sys.exit(int(bool(compare(current, baseline))))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.error(str(exc))
