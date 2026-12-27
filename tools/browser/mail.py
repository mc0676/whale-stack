#!/usr/bin/python3
"""Read-only QQ IMAP. No general mailbox, address or message arguments."""
import email, email.policy, email.utils, imaplib, json, os, re, socket, ssl
import subprocess, sys, time, fcntl
from pathlib import Path

ROOT = Path('/etc/whale-mail')
STATE = Path('/run/whale-mail')
DOMAINS = ('haiguitang.net', 'turtlenoir.com')

def account():
    uid = str(json.loads(Path('/root/whale-gateway/config.json').read_text())['behavior']['botQQ'])
    if not re.fullmatch('[1-9][0-9]{4,11}',uid):
        raise ValueError()
    return uid+'@qq.com'

def fetch(c, uid, parts):
    result, rows = c.uid('fetch', uid, parts)
    return next((x[1] for x in rows if isinstance(x,tuple)), b'') if result=='OK' else b''

def find(c, floor, addr):
    result, rows = c.uid('search', None, 'UID', str(floor)+':*')
    if result!='OK':
        raise ValueError()
    for uid in reversed(rows[0].split()[-8:]):
        if int(uid)<floor:
            continue
        hdr = fetch(c,uid,'(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT)])')
        msg = email.message_from_bytes(hdr,policy=email.policy.default)
        domain = email.utils.parseaddr(str(msg['From']))[1].lower().split('@')[-1]
        if not any(domain==d or domain.endswith('.'+d) for d in DOMAINS):
            continue
        if addr not in [v.lower() for _,v in email.utils.getaddresses(msg.get_all('To',[]))]:
            continue
        subject = str(msg['Subject'])
        if not re.search('验证码|verification|登录码',subject,re.I):
            continue
        raw = fetch(c,uid,'(BODY.PEEK[]<0.65536>)')
        message = email.message_from_bytes(raw,policy=email.policy.default)
        part = message.get_body(preferencelist=('plain','html'))
        text = re.sub('<[^>]*>', ' ', part.get_content()) if part else ''
        candidates = set(re.findall(r'(?<!\d)\d{6}(?!\d)',subject+'\n'+text))
        if len(candidates)==1:
            return candidates.pop()
    return None

def browser(session, *args):
    with socket.socket(socket.AF_UNIX) as c:
        c.settimeout(32)
        tab=Path('/run/whale-gui')/('tab-'+session)
        c.connect(str(tab) if tab.is_socket() else '/run/fishweb-'+session+'/control')
        c.sendall(json.dumps(args).encode()+b'\n')
        return json.loads(c.makefile('rb').read(4096)).get('mail','unavailable')

def run(op, session=''):
    if op!='status':
        if op not in ('arm','wait') or not re.fullmatch('[a-f0-9]{24}',session):
            return 'invalid_request'
        state = STATE/session
        if op=='wait':
            if not state.exists():
                return 'not_armed'
            until,validity,floor = json.loads(state.read_text())
            if time.time()>until:
                state.unlink()
                return 'expired'
        if browser(session,'mail_check')!='ready':
            return 'registration_form_required'
    addr = account()
    secret = subprocess.check_output(['systemd-creds','decrypt','--name=imap',
        str(ROOT/'imap.cred'),'-'],stderr=subprocess.DEVNULL)
    with imaplib.IMAP4_SSL('imap.qq.com',993,ssl_context=ssl.create_default_context(),timeout=9) as c:
        c.login(addr,secret.decode())
        if c.select('INBOX',readonly=True)[0]!='OK':
            return 'mail_unavailable'
        current = int(c.response('UIDVALIDITY')[1][0])
        nxt = int(c.response('UIDNEXT')[1][0])
        if op=='status':
            return 'imap_readonly_ready'
        if op=='arm':
            state.write_text(json.dumps([int(time.time())+120,current,nxt]))
            return 'armed'
        if validity!=current:
            return 'mailbox_changed'
        for i in range(5):
            if time.time()>until:
                return 'expired'
            code = find(c,floor,addr)
            if code:
                state.unlink()
                return browser(session,'mail_fill',code)
            if i<4:
                time.sleep(3)
        return 'no_matching_mail'

if __name__=='__main__':
    os.umask(0o077)
    STATE.mkdir(mode=0o700,exist_ok=True)
    try:
        with (STATE/'lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            print(run(*sys.argv[1:]))
    except Exception:
        print('unavailable')
        sys.exit(1)
