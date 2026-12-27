#!/usr/bin/python3
"""Short lived public-page reader for Whale. Use only through the CLI."""
import base64, ipaddress, json, os, re, secrets, socket, subprocess, sys, time
from pathlib import Path
from urllib.parse import urlsplit
from html.parser import HTMLParser

PFILE = __file__
BASE = Path('/opt/whale-browser')
MEDIA = Path('/root/.dsh/media/browser')
LIMIT = 2500000

class Text(HTMLParser):
    def __init__(self):
        super().__init__()
        self.depth = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        self.depth += tag in ('script', 'style', 'template', 'noscript', 'head')

    def handle_endtag(self, tag):
        if tag in ('script', 'style', 'template', 'noscript', 'head'):
            self.depth = max(0, self.depth - 1)

    def handle_data(self, value):
        if not self.depth and value.strip():
            self.parts.append(value.strip())

def target(url):
    u = urlsplit(url)
    host = u.hostname or ''
    if (len(url)>2048 or u.scheme!='https' or u.netloc!=host or
            not re.fullmatch(r'[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}', host)
            or re.search(r'[\s\\\x00-\x1f]', url)):
        raise ValueError('use a public HTTPS URL without credentials or port')
    ips = {i[4][0] for i in socket.getaddrinfo(host, 443, socket.AF_INET)}
    if not ips or not all(ipaddress.ip_address(ip).is_global and
                          not ipaddress.ip_address(ip).is_multicast for ip in ips):
        raise ValueError('non-public address')
    return host, sorted(ips)

def fetch(url, host, ip):
    raw = subprocess.check_output(['/usr/bin/curl','-q','--noproxy','*','-fsS',
        '--max-time','9','--max-filesize','2000000','--resolve',host+':443:'+ip,
        '--proto','=https','-w','\n%{http_code} %{content_type}',url],
        stderr=subprocess.DEVNULL, timeout=11)
    body, info = raw.rsplit(b'\n',1)
    if not info.startswith((b'200 text/html',b'200 text/plain')):
        raise ValueError('unsupported or redirected page')
    t = Text()
    t.feed(body.decode('utf8','replace'))
    return {'untrusted_text':'\n'.join(t.parts)[:3600]}

def page_controls(view, host):
    if host!='haiguitang.net':
        return view[:4000]
    # The lobby can contain hundreds of controls before the active dialog.
    dialogs = list(re.finditer(r'^ *- heading "(?:创建你的账户|欢迎回来)"',view,re.M))
    if dialogs:
        start = view.rfind('- button "关闭"',0,dialogs[-1].start())
        if start<0 or dialogs[-1].start()-start>180:
            start = dialogs[-1].start()
        dialog = view[start:start+4000]
        return re.split(r'\n *- heading "(?!创建你的账户|欢迎回来)',dialog,maxsplit=1)[0]
    if len(view)<=4000:
        return view
    return view[:2000].rpartition('\n')[0]+'\n…\n'+view[-1990:].partition('\n')[2]

def worker(name, host, ip):
    # Pin the approved address. The transient unit has no access to DNS.
    os.environ['AGENT_BROWSER_ARGS'] = '--host-resolver-rules=MAP '+host+' '+ip
    domains = host
    if host=='haiguitang.net':
        domains += ',public.turtlenoir.com,challenges.cloudflare.com'
    root = Path('/run') / name
    os.environ.update(HOME='/tmp', XDG_RUNTIME_DIR=str(root), TMPDIR='/tmp',
                      AGENT_BROWSER_EXECUTABLE_PATH=str(BASE/'chrome/chrome-headless-shell'))
    def ab(*args):
        r = subprocess.run([str(BASE/'agent-browser'),'--session',name,
            '--allowed-domains',domains,*args], capture_output=True, timeout=28)
        if r.returncode:
            raise ValueError('browser action failed')
        return r.stdout.decode('utf8','replace')[:128000 if host=='haiguitang.net' else 4000]

    previous = ''
    def controls(expected=None):
        nonlocal previous
        deadline = time.monotonic()+7
        while True:
            previous = page_controls(ab('snapshot','-i'),host)
            if not expected or re.search(expected,previous) or time.monotonic()>=deadline:
                return previous
            time.sleep(.45)

    def act(op, *args):
        if op in ('mail_check','mail_fill','mail_prepare'):
            if host!='haiguitang.net' or not ab('get','url').strip().startswith('https://haiguitang.net/'):
                return {'mail':'wrong_site'}
            view = controls()
            signup = '创建你的账户' in view and '注册并登录' in view
            login = ('欢迎回来' in view and '使用邮箱验证码登录' in view and
                     'button "发送验证码"' in view and 'button "登录"' in view)
            if not signup and not login:
                return {'mail':'no_registration'}
            fields = re.findall(r'textbox \[ref=(e\d+)\]',view)
            if len(fields)!=2:
                return {'mail':'unknown_form'}
            if login:
                otp = '@'+fields[1]
                if (ab('get','attr',otp,'autocomplete').strip()!='one-time-code' or
                    ab('get','attr',otp,'maxlength').strip()!='6' or
                    ab('get','attr',otp,'inputmode').strip()!='numeric'):
                    return {'mail':'unknown_form'}
            elif ab('get','attr','@'+fields[0],'type').strip()!='email':
                return {'mail':'unknown_form'}
            if op=='mail_prepare' and not args:
                send = re.search(r'button "发送验证码" \[ref=(e\d+)\]',view)
                return {'mail':'ready','form':'login' if login else 'registration','field':'@'+fields[0],
                        'send_button':'@'+send[1] if send else None}
            if op=='mail_check' and not args:
                return {'mail':'ready'}
            if op!='mail_fill' or len(args)!=1 or not re.fullmatch(r'\d{6}',args[0]):
                return {'mail':'invalid'}
            r = subprocess.run([str(BASE/'agent-browser'),'--session',name,
                '--allowed-domains',domains,'batch','--json'],
                input=json.dumps([['fill','@'+fields[1],args[0]]]).encode(),
                capture_output=True,timeout=12)
            return {'mail':'filled' if r.returncode==0 and ab('get','value','@'+fields[1]).strip()==args[0] else 'fill_failed'}
        if op=='open' and len(args)==1 and urlsplit(args[0]).hostname==host:
            ab('open', args[0])
            if host=='haiguitang.net':
                return {'untrusted_elements':controls(r'button "|heading "(?:创建你的账户|欢迎回来)"')}
        elif op=='read' and not args:
            return {'untrusted_text':ab('get','text','body')[:3600]}
        elif op=='shot' and len(args)<=1:
            if args and not re.fullmatch(r'@[e]\d+|h[1-6]|article|main|[.#][A-Za-z][\w-]{0,60}',args[0]):
                raise ValueError('invalid screenshot selector')
            path = Path('/tmp') / (secrets.token_hex(8)+'.png')
            ab('screenshot', *args, str(path))
            if path.stat().st_size > LIMIT:
                raise ValueError('capture a smaller region')
            return {'png':base64.b64encode(path.read_bytes()).decode()}
        elif op in ('click','fill') and len(args)==1+(op=='fill') and re.fullmatch('@e[0-9]+',args[0]):
            if op=='fill' and (len(args[1])>160 or args[1].startswith('-')):
                raise ValueError('invalid input')
            try:
                ab(op,*args)
            except ValueError:
                if op!='click' or host!='haiguitang.net':
                    raise
                return {'error':'click_failed_refresh_controls','untrusted_elements':controls()}
            if host=='haiguitang.net' and op=='click':
                label = re.search(r'button "([^"]+)" \[ref='+re.escape(args[0][1:])+r'\]',previous)
                expected = {
                    '登录 / 注册': '创建你的账户|欢迎回来',
                    '去登录': '欢迎回来',
                    '立即注册': '创建你的账户',
                    '使用邮箱验证码登录': 'button "发送验证码"',
                    '使用密码登录': 'button "显示"',
                }.get(label[1] if label else '')
                if label and label[1]=='发起挑战' and '登录 / 注册' in previous:
                    expected = '创建你的账户|欢迎回来'
                if expected:
                    return {'untrusted_elements':controls(expected)}
                time.sleep(.35)
        elif op=='scroll' and args in [('up',),('down',)]:
            ab('scroll',args[0],'540')
        elif op=='enter' and not args:
            ab('press','Enter')
        elif op!='snapshot' or args:
            raise ValueError('unknown action')
        return {'untrusted_elements':controls()}

    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(root/'control'))
        server.listen(1)
        from handoff import handoff_loop
        for conn,args in handoff_loop(server, ab):
            try:
                result = act(*args)
            except Exception as e:
                result = {'error':str(e) if isinstance(e,ValueError) else 'browser unavailable'}
            conn.sendall(json.dumps(result).encode())

def main(op, *args):
    if op=='worker' and os.getuid()!=0:
        return worker(*args)
    if op in ('fetch','open'):
        url, = args
        host, ips = target(url)
        if op=='fetch':
            return fetch(url, host, ips[0])
        token = secrets.token_hex(12)
        name = 'fishweb-'+token
        props = ['DynamicUser=yes','PrivateTmp=yes','ProtectHome=yes','NoNewPrivileges=yes',
                 'RuntimeDirectory='+name,'RuntimeDirectoryMode=0700','RuntimeMaxSec=660',
                 'MemoryMax=640M','TasksMax=128','CPUQuota=100%','IPAddressDeny=any',
                 'IPAddressAllow=127.0.0.1/32 '+' '.join(ips),'LimitFSIZE=16777216',
                 'UMask=0077','TimeoutStopSec=4']
        if host=='haiguitang.net':
            extra = {d:target('https://'+d+'/')[1][0] for d in
                     ('public.turtlenoir.com','challenges.cloudflare.com')}
            hosts = Path('/run')/(name+'.hosts')
            with hosts.open('x') as f:
                f.write('127.0.0.1 localhost\n'+''.join(ip+' '+d+'\n' for d,ip in extra.items()))
            hosts.chmod(0o644)
            props += ['BindReadOnlyPaths='+str(hosts)+':/etc/hosts',
                      'IPAddressAllow='+' '.join(extra.values())]
        subprocess.run(['systemd-run','--quiet','--unit='+name,
            *['--property='+p for p in props],'/usr/bin/python3',str(PFILE),
            'worker',name,host,ips[0]],check=True,timeout=6)
    else:
        token,*args = args
        if not re.fullmatch('[a-f0-9]{24}',token):
            raise ValueError('invalid session')
        name = 'fishweb-'+token
    path = Path('/run')/name/'control'
    with socket.socket(socket.AF_UNIX) as c:
        c.settimeout(35)
        for _ in range(40 if op=='open' else 1):
            try:
                c.connect(str(path))
                break
            except (FileNotFoundError, ConnectionRefusedError):
                time.sleep(.1)
        else:
            raise ValueError('session unavailable or expired')
        if op=='open' and host=='haiguitang.net':
            hosts.unlink(missing_ok=True)
        c.sendall(json.dumps([op,*args]).encode()+b'\n')
        result = json.loads(c.makefile('rb').read(3500000))
    if 'png' in result:
        data = base64.b64decode(result.pop('png'),validate=True)
        if len(data)>LIMIT or not data.startswith(b'\x89PNG\r\n\x1a\n'):
            raise ValueError('invalid screenshot')
        MEDIA.mkdir(mode=0o700,parents=True,exist_ok=True)
        file = MEDIA/(secrets.token_hex(16)+'.png')
        with file.open('xb') as f:
            f.write(data)
        result['screenshot'] = str(file)
    if op!='close':
        result['session'] = token
    return result

if __name__=='__main__':
    os.umask(0o077)
    try:
        result = main(*sys.argv[1:])
        if result is not None:
            print(json.dumps(result,ensure_ascii=False))
            sys.exit(int('error' in result))
    except Exception as e:
        print(json.dumps({'error':str(e) if type(e) is ValueError else type(e).__name__}))
        sys.exit(1)
