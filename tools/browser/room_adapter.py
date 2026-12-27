"""Optional read-only room integration for the configured game profile."""
import json, re, secrets, subprocess, time
from pathlib import Path
BASE=Path('/opt/whale-gui')
MEDIA=Path('/root/.dsh/media/browser')
LIMIT=2500000
def room(mode):
    marker=Path('/run/whale-gui/returned')
    def guard():
        if not marker.is_file():return False
        rows=subprocess.check_output(['ss','-xnp'],text=True).splitlines()
        return not any('/run/whale-gui/display' in l for l in rows)
    if not guard():return 'not_handed_over'
    def prop(name):
        return subprocess.check_output(['systemctl','show','whale-gui','--value','-p',name],text=True).strip()
    pid,uid=prop('MainPID'),prop('UID')
    if not uid.isdigit() or not pid.isdigit() or int(pid)<2 or int(uid)<1:return 'not_active'
    prefix=['nsenter','-t',pid,'-m','--','setpriv','--reuid',uid,'--regid',uid,
            '--clear-groups','env','DISPLAY=:87','XAUTHORITY=/run/whale-gui/xauth']
    def run(*args):
        return subprocess.run(prefix+list(args),capture_output=True,timeout=4).stdout.decode(errors='replace')
    wins=run('xdotool','search','--onlyvisible','--name','.*').splitlines()
    if not any('出前一汤' in run('xdotool','getwindowname',w) for w in wins[:12]):
        return 'wrong_window'
    clear="""import ctypes as c
x=c.CDLL('libX11.so.6')
x.XOpenDisplay.restype=c.c_void_p
d=c.c_void_p(x.XOpenDisplay(None))
a=x.XInternAtom(d,b'CLIPBOARD',0)
x.XSetSelectionOwner(d,a,0,0)
x.XSync(d,0)
"""
    if not guard():return 'not_handed_over'
    run('python3','-c',clear)
    run('xdotool','key','ctrl+a','ctrl+c')
    time.sleep(.3)
    text=run(str(BASE/'usr/bin/xclip'),'-selection','clipboard','-out')
    run('xdotool','key','Right')
    run('python3','-c',clear)
    if mode=='shot':time.sleep(.15)
    if not guard():return 'not_handed_over'
    match=re.search(r'#?soup-[A-Za-z0-9_-]+\s*已连接',text)
    if not match:return 'room_not_confirmed'
    body=text[match.end():].split('输入消息')[0].strip()
    sensitive_pat='创建你的账户|密码|验证码|私信|私聊' if mode=='shot' else '创建你的账户|密码|验证码|私信|私聊|邀请码'
    if re.search(sensitive_pat,body):return 'sensitive_page'
    status='connected_playing' if '进行中' in body else 'connected'
    if mode=='status':return status
    if mode=='shot':
        MEDIA.mkdir(parents=True,exist_ok=True)
        MEDIA.chmod(0o700)
        shot=subprocess.run(prefix+['/usr/bin/ffmpeg','-loglevel','error','-f','x11grab','-video_size','1280x800','-i',':87','-frames:v','1','-f','image2pipe','-vcodec','png','-'],capture_output=True,timeout=6)
        if shot.returncode or not shot.stdout or len(shot.stdout)>LIMIT:return 'unavailable'
        out=MEDIA/f'gui-{int(time.time())}-{secrets.token_hex(6)}.png'
        out.write_bytes(shot.stdout)
        out.chmod(0o600)
        return json.dumps({'status':status,'screenshot':str(out)},ensure_ascii=False)
    body=re.sub(r'[\w.+-]+@[\w.-]+|https?://\S+|\d{5,}','[已隐藏]',body)
    return json.dumps({'status':status,'untrusted_room':body[:2000]},ensure_ascii=False)
