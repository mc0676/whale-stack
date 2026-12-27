#!/usr/bin/python3
import json, os, re, socket, subprocess, sys, time

def handoff_loop(server, ab, watching=False, observe=None):
    """While a viewer owns the tab, deny all normal page reads and writes."""
    import secrets, re
    from pathlib import Path
    start = time.monotonic()
    limit = start+650
    deadline = start+(900 if watching else 180)
    remaining = 48 if watching else 32
    next_check = start+12
    paused = None
    state = 'idle'
    used = False
    while remaining and time.monotonic() < deadline:
        if watching and time.monotonic() >= next_check:
            observe()
            next_check = time.monotonic()+20
        if paused:
            try:
                state = paused.read_text()
            except FileNotFoundError:
                if time.monotonic() > grace:
                    return
            if state == 'returned':
                paused = None
                deadline = min(limit,time.monotonic()+100)
            elif state == 'ended':
                return
        server.settimeout(min(1 if paused else max(.1,next_check-time.monotonic()) if watching else 75,max(.1,deadline-time.monotonic())))
        try:
            conn,_ = server.accept()
        except TimeoutError:
            if paused or watching:
                continue
            return
        with conn:
            conn.settimeout(5)
            args = json.loads(conn.makefile('rb').readline(8192))
            if paused and paused.exists():
                state = paused.read_text()
                if state == 'returned':
                    paused = None
                    deadline = min(limit,time.monotonic()+100)
                elif state == 'ended':
                    return
            if args==['close'] and not paused:
                conn.sendall(b'{}')
                return
            if args==['handoff_status']:
                result = {'state':state}
            elif paused:
                result = {'error':'human control active'}
            elif args==['pause']:
                if watching or used or limit-time.monotonic()<330:
                    result = {'error':'handoff unavailable'}
                else:
                    output = ab('stream','status')
                    match = re.search(r'127\.0\.0\.1:(\d+)',output)
                    if not match:
                        result = {'error':'stream unavailable'}
                    else:
                        used = True
                        key = secrets.token_hex(16)
                        paused = Path('/run/whale-view')/key
                        grace = time.monotonic()+12
                        deadline = min(limit,time.monotonic()+315)
                        state = 'waiting'
                        result = {'key':key,'port':int(match[1])}
            else:
                remaining -= 1
                yield conn,args
                continue
            conn.sendall(json.dumps(result).encode())

def request(path,args):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(10)
        sock.connect(path)
        sock.sendall(json.dumps(args).encode()+b'\n')
        return sock.makefile('rb').readline(1024)

def start(session,wait=True):
    if not re.fullmatch('[a-f0-9]{24}',session):
        raise ValueError()
    path = '/run/fishweb-'+session+'/control'
    info = json.loads(request(path,['pause']))
    if 'port' not in info:
        raise ValueError()
    try:
        link = request('/run/whale-view/register',info).decode().strip()
        if not re.fullmatch(r'https://[a-zA-Z0-9.-]+/fish/#[\w-]{43}',link):
            raise ValueError()
        result = subprocess.run(['/usr/bin/node','/opt/whale-browser/notify.cjs'],
            input=link.encode(),timeout=16,capture_output=True)
        if result.returncode:
            raise RuntimeError()
        print('owner_notified',flush=True)
        if not wait:
            return
        until=time.monotonic()+310
        while time.monotonic()<until:
            status=json.loads(request(path,['handoff_status'])).get('state')
            if status=='returned':
                print('returned')
                return
            time.sleep(2)
    except Exception:
        try:
            request(path,['close'])
        except OSError:
            pass
        print('ended_or_unavailable')

if __name__=='__main__':
    try:
        args=sys.argv[1:]
        wait=True
        if '--async' in args:
            args=[a for a in args if a!='--async']
            wait=False
        start(*args,wait=wait)
    except Exception:
        print('handoff_unavailable')
        sys.exit(1)
