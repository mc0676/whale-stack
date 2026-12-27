#!/usr/bin/python3
"""Private graphical session for the configured owner. Target is on stdin."""
import os,re,subprocess,socket,time,sys,fcntl,json,secrets,base64
from pathlib import Path
from gui_target import public_host, use_saved_profile
BASE=Path('/opt/whale-gui')
def room(mode):
    if not Path('/run/whale-gui/saved-profile').is_file():
        return 'manual_only'
    from room_adapter import room as read_room
    return read_room(mode)
def automate(request):
    op,*args=request
    if op=='open':
        url,=args
        host=public_host(url)
        if host!='haiguitang.net' or not use_saved_profile(host):
            return {'error':'invalid_site'}
        token=secrets.token_hex(12)
        result=launch(url,token)
        if result!='ready':return {'error':result}
    else:
        token,*args=args
        if not re.fullmatch('[a-f0-9]{24}',token):return {'error':'invalid_session'}
    path=Path('/run/whale-gui')/('tab-'+token)
    if not path.is_socket():return {'error':'session unavailable or expired'}
    if op=='handoff':return {'status':notify()}
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(29)
        s.connect(str(path))
        s.sendall(json.dumps([op,*args],ensure_ascii=False).encode()+b'\n')
        result=json.loads(s.makefile('rb').readline(3500000))
    if 'png' in result:
        raw=base64.b64decode(result.pop('png'),validate=True)
        if len(raw)>2500000 or not raw.startswith(b'\x89PNG\r\n\x1a\n'):return {'error':'invalid_screenshot'}
        media=Path('/root/.dsh/media/browser')
        media.mkdir(parents=True,exist_ok=True,mode=0o700)
        out=media/(secrets.token_hex(16)+'.png')
        with out.open('xb') as f:f.write(raw)
        result['screenshot']=str(out)
    if op!='close':result['session']=token
    return result

def launch(url,token=''):
    if subprocess.run(['systemctl','is-active','--quiet','whale-gui']).returncode==0:
        return 'already_open'
    try:public_host(url)
    except (ValueError,OSError):return 'invalid_site'
    f=Path('/run/whale-gui-url')
    with f.open('x') as start:start.write((token+'\n' if token else '')+url)
    try:
        subprocess.run(['systemctl','start','whale-gui'],check=True,timeout=16)
        for _ in range(80):
            if Path('/run/whale-gui/issue').is_socket():return 'ready'
            time.sleep(.2)
        return 'startup_failed'
    finally:f.unlink(missing_ok=True)

def main():
    os.umask(0o077)
    with open('/run/whale-gui.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if sys.argv[1:]==['automate']:
            return json.dumps(automate(json.loads(sys.stdin.read(8192))),ensure_ascii=False)
        active=subprocess.run(['systemctl','is-active','--quiet','whale-gui']).returncode==0
        if sys.argv[1:] in (['room'],['status'],['shot']):
            return room(sys.argv[1]) if active else 'not_active'
        if sys.argv[1:]==['open']:
            url=sys.stdin.readline(2050).rstrip('\n')
            result=launch(url)
            if result!='ready':return result
        elif sys.argv[1:]!=['reconnect'] or not active:
            return 'not_active'
        return notify()

def notify():
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(5)
            s.connect('/run/whale-gui/issue')
            link=s.recv(512).strip()
        if link==b'busy':return 'already_connected'
        if not link.startswith((BASE/'settings').read_bytes().split()[0]+b'/fish/gui/#'):
            return 'unavailable'
        r=subprocess.run(['node',str(BASE/'notify-gui.cjs')],input=link,capture_output=True,timeout=16)
        return 'owner_notified' if not r.returncode else 'send_failed'

if __name__=='__main__':
    try:print(main())
    except Exception:print('unavailable')
