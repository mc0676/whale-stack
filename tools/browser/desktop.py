"""Single interactive browser. Only root may issue a ticket. No TCP listener."""
import asyncio, os, signal, socket, struct, secrets, time, subprocess, json, re, sys
from pathlib import Path
from aiohttp import web, WSMsgType

RUN=Path('/run/whale-gui')
HOME=Path('/var/lib/whale-gui')
BASE=Path('/opt/whale-gui')
sys.path.insert(0,str(BASE))  # systemd launches Python with -I
from gui_target import public_host, use_saved_profile
ORIGIN,WWW=(BASE/'settings').read_text().split()
stop=asyncio.Event()
owner=client=ticket=None
expires=0
access=asyncio.Lock()
manual=False

def uid(s):
    return struct.unpack('3i',s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))[1]

async def issue(reader,writer):
    async with access:
        await issue_locked(reader,writer)

async def issue_locked(reader, writer):
    global ticket,expires,owner,manual
    try:
        if uid(writer.get_extra_info('socket'))!=0:
            return
        if client is not None:
            writer.write(b'busy\n')
        else:
            manual=True
            (RUN/'returned').unlink(missing_ok=True)
            ticket=secrets.token_urlsafe(32)
            expires=time.monotonic()+300
            owner=None
            writer.write((ORIGIN+'/fish/gui/#'+ticket+'\n').encode())
        await writer.drain()
    finally:
        writer.close()

async def action(reader,writer,chrome):
    try:
        if uid(writer.get_extra_info('socket'))!=0:return
        line=await asyncio.wait_for(reader.readline(),3)
        op,*args=json.loads(line)
        async with access:
            returned=(RUN/'returned').is_file() and client is None
            if op=='handoff_status':
                result={'state':'returned' if returned else 'waiting' if manual else 'idle'}
            elif manual and not returned:
                result={'error':'human control active'}
            elif op=='close':
                result={}
            else:
                chrome.stdin.write(line)
                await chrome.stdin.drain()
                result=json.loads(await asyncio.wait_for(chrome.stdout.readline(),25))
            writer.write(json.dumps(result,ensure_ascii=False).encode()+b'\n')
            await writer.drain()
            if op=='close' and not result:stop.set()
    except (TimeoutError,ValueError,ConnectionError):
        stop.set()
    finally:writer.close()

@web.middleware
async def local(req,handler):
    if uid(req.transport.get_extra_info('socket')) not in (0,int(WWW)):
        raise web.HTTPForbidden()
    return await handler(req)

async def live(req):
    global owner,client,ticket
    if req.headers.get('Origin')!=ORIGIN:
        raise web.HTTPForbidden()
    ws=web.WebSocketResponse(protocols=('binary',),heartbeat=16,max_msg_size=65536,compress=False)
    await ws.prepare(req)
    out=None
    try:
        hello=await ws.receive_json(timeout=6)
        ident=hello.get('id','')
        if (time.monotonic()>=expires or client is not None or not re.fullmatch('[0-9a-f]{48}',ident)
            or not (owner==ident or (ticket and secrets.compare_digest(ticket,hello.get('ticket',''))))):
            await ws.close(code=4003,message=b'blocked')
            return ws
        owner,client,ticket=ident,ws,None
        src,out=await asyncio.open_unix_connection(str(RUN/'display'))
        await ws.send_json({'seconds':int(expires-time.monotonic())})
        async def frames():
            while data:=await src.read(65536):
                await ws.send_bytes(data)
        async def inputs():
            global owner
            async for m in ws:
                if m.type==WSMsgType.BINARY:
                    out.write(m.data)
                    await out.drain()
                elif m.type==WSMsgType.TEXT and m.data in ('end','leave','return'):
                    owner=None
                    if m.data=='return':
                        (RUN/'returned').touch(mode=0o600)
                    await ws.close(code=4001,message=m.data.encode())
                    if m.data=='end':
                        stop.set()
                    break
                else:
                    break
        if await ws.receive_str(timeout=10)!='ready':
            return ws
        tasks=[asyncio.create_task(fn()) for fn in (frames,inputs)]
        try:
            await asyncio.wait(tasks,timeout=max(0,expires-time.monotonic()),return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:task.cancel()
            await asyncio.gather(*tasks,return_exceptions=True)
    except (ValueError,TypeError,TimeoutError,ConnectionError):
        pass
    finally:
        if out:out.close()
        if client is ws:client=None
        await ws.close()
    return ws

async def index(req):
    return web.FileResponse(BASE/'desktop.html',headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
       'Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data: 'self'; connect-src 'self' "+ORIGIN.replace('https:','wss:')})

async def main():
    os.environ.update(HOME=str(HOME),DISPLAY=':87',XAUTHORITY=str(RUN/'xauth'),XDG_RUNTIME_DIR='/tmp')
    os.umask(0o077)
    subprocess.run(['xauth','source','-'],input=('add :87 . '+secrets.token_hex(16)+'\n').encode(),check=True)
    x=await asyncio.create_subprocess_exec(str(BASE/'usr/bin/Xtigervnc'),':87','-auth',os.environ['XAUTHORITY'],
        '-geometry','1280x800','-depth','24','-nolisten','tcp','-rfbport','-1','-rfbunixpath',str(RUN/'display'),
        '-rfbunixmode','0600','-SecurityTypes','None','-localhost','yes','-AcceptCutText=0','-SendCutText=0',
        env=dict(os.environ,LD_LIBRARY_PATH=str(BASE/'usr/lib/x86_64-linux-gnu')))
    chrome=None
    try:
        for _ in range(60):
            if (RUN/'display').is_socket():break
            await asyncio.sleep(.1)
        else:raise RuntimeError('display unavailable')
        target=(Path(os.environ['CREDENTIALS_DIRECTORY'])/'target').read_text().strip()
        token,_,url=target.rpartition('\n')
        saved=use_saved_profile(public_host(url))
        profile=HOME/'profile' if saved else Path('/tmp')/'browser-profile'
        browser_env=os.environ.copy()
        if saved:
            (RUN/'saved-profile').touch()
        else:
            browser_env['HOME']='/tmp'
        if token:
            if not saved or public_host(url)!='haiguitang.net' or not re.fullmatch('[a-f0-9]{24}',token):
                raise ValueError()
            chrome=await asyncio.create_subprocess_exec('/usr/bin/node',str(BASE/'saved-browser.cjs'),
                stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE,stderr=subprocess.DEVNULL,
                env=browser_env,limit=3500000)
            control=await asyncio.start_unix_server(lambda r,w:action(r,w,chrome),str(RUN/('tab-'+token)))
        else:
            chrome=await asyncio.create_subprocess_exec(str(BASE/'chrome/chrome'),'--kiosk','--no-first-run',
                '--no-default-browser-check','--user-data-dir='+str(profile),'--disable-sync',url,
                env=browser_env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        await asyncio.sleep(2)
        if chrome.returncode is not None:raise RuntimeError('browser exited')
        app=web.Application(middlewares=[local])
        app.router.add_get('/fish/gui/',index)
        app.router.add_get('/fish/gui/live',live)
        for name in ('core','vendor'):
            app.router.add_static('/fish/gui/'+name,BASE/'usr/share/novnc'/name)
        runner=web.AppRunner(app,access_log=None)
        await runner.setup()
        await web.UnixSite(runner,str(RUN/'web')).start()
        (RUN/'web').chmod(0o666)
        issuer=await asyncio.start_unix_server(issue,str(RUN/'issue'))
        asyncio.get_running_loop().add_signal_handler(signal.SIGTERM,stop.set)
        await asyncio.wait([asyncio.create_task(fn()) for fn in (stop.wait,x.wait,chrome.wait)],return_when=asyncio.FIRST_COMPLETED)
        issuer.close()
        if token:control.close()
    finally:
        for proc in (chrome,x):
            if proc and proc.returncode is None:
                proc.terminate()
                try:await asyncio.wait_for(proc.wait(),5)
                except TimeoutError:proc.kill()

asyncio.run(main())
