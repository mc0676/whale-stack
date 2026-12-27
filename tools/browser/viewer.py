"""Authenticated nginx serves only /fish/ and /fish/live. Registration is local."""
import asyncio, json, math, os, re, secrets, time
from pathlib import Path
from aiohttp import web, ClientSession, WSMsgType

HERE = Path(__file__).resolve().parent
RUN = Path('/run/whale-view')
ORIGIN = (HERE/'origin').read_text().strip()
rooms = {}

class Room:
    def __init__(self, key, upstream):
        self.key = key
        self.up = upstream
        self.end = time.monotonic()+300
        self.owner = self.client = self.frame = None
        self.ticket = secrets.token_urlsafe(32)
        self.control = False

    def signal(self, status):
        path = RUN/self.key
        tmp = path.with_suffix('.tmp')
        tmp.write_text(status)
        tmp.chmod(0o644)
        tmp.replace(path)

    async def finish(self, reason):
        if rooms.pop(self.key,None) is not self:
            return
        self.control = False
        self.signal(reason)
        asyncio.get_running_loop().call_later(60,(RUN/self.key).unlink,True)
        if self.client is not None:
            await self.client.close(code=1000,message=reason.encode())
        await self.up.close()

    async def pump(self):
        try:
            async with asyncio.timeout(300):
                await self.up.send_json({'type':'config','maxFps':7})
                async for m in self.up:
                    if m.type!=WSMsgType.TEXT:
                        break
                    frame = m.json()
                    if frame.get('type')!='frame':
                        continue
                    self.frame = frame['data']
                    if self.client is not None and not self.client.closed:
                        try:
                            await asyncio.wait_for(self.client.send_json({'image':self.frame}),3)
                        except (ConnectionError,TimeoutError):
                            self.control = False
        finally:
            await self.finish('ended')

    async def input(self, msg):
        action = msg.get('action')
        if action in ('resume','end'):
            await self.finish('returned' if action=='resume' else 'ended')
        elif action=='take':
            self.control = True
            await self.client.send_json({'control':True})
        elif self.control:
            if action in ('click','scroll','move'):
                x,y = msg['x'],msg['y']
                if not all(type(v) in (int,float) and 0<=v<8192 for v in (x,y)):
                    return
                data = dict(type='input_mouse',x=x,y=y)
                if action=='click':
                    for kind in ('mousePressed','mouseReleased'):
                        await self.up.send_json(dict(data,eventType=kind,button='left',clickCount=1))
                elif action=='scroll':
                    await self.up.send_json(dict(data,eventType='mouseWheel',deltaX=0,
                                                 deltaY=max(-600,min(600,int(msg['delta'])))))
                else:
                    await self.up.send_json(dict(data,eventType='mouseMoved'))
            elif action=='text' and isinstance(msg['text'],str) and 0<len(msg['text'])<=128:
                for c in msg['text']:
                    if c.isprintable():
                        await self.up.send_json(dict(type='input_keyboard',eventType='char',text=c))
            elif action=='key' and msg['key'] in ('Enter','Backspace','Tab','Escape','ArrowUp','ArrowDown'):
                for kind in ('keyDown','keyUp'):
                    await self.up.send_json(dict(type='input_keyboard',eventType=kind,key=msg['key'],code=msg['key']))

async def register(reader,writer):
    up = None
    try:
        data = json.loads(await asyncio.wait_for(reader.readline(),3))
        key,port = data['key'],int(data['port'])
        if not re.fullmatch('[a-f0-9]{32}',key) or key in rooms or len(rooms)>=4 or not 1024<=port<=65535:
            return
        up = await asyncio.wait_for(http.ws_connect('ws://127.0.0.1:%d/'%port,
                                        max_msg_size=6000000,heartbeat=15),5)
        room = Room(key,up)
        rooms[key] = room
        room.signal('waiting')
        room.task = asyncio.create_task(room.pump())
        writer.write((ORIGIN+'/fish/#'+room.ticket+'\n').encode())
        await writer.drain()
    finally:
        writer.close()

async def live(request):
    if request.headers.get('Origin')!=ORIGIN:
        raise web.HTTPForbidden()
    ws = web.WebSocketResponse(max_msg_size=2048,heartbeat=15)
    await ws.prepare(request)
    room = None
    try:
        hello = await ws.receive_json(timeout=6)
        owner = hello.get('owner','')
        if not re.fullmatch('[a-f0-9]{48}',owner):
            return ws
        for r in rooms.values():
            if r.client is not None:
                continue
            if (r.owner is None and secrets.compare_digest(r.ticket,hello.get('ticket',''))) or r.owner==owner:
                room = r
                break
        if room is None:
            await ws.close(code=4003,message=b'expired')
            return ws
        room.client,room.owner,room.control = ws,owner,False
        room.ticket = None
        await ws.send_json({'seconds':math.ceil(room.end-time.monotonic())})
        if room.frame:
            await ws.send_json({'image':room.frame})
        start,count = time.monotonic(),0
        async for m in ws:
            if m.type!=WSMsgType.TEXT or room.client is not ws:
                break
            if time.monotonic()-start>1:
                start,count=time.monotonic(),0
            count+=1
            if count>80:
                break
            await room.input(m.json())
    except (TypeError,ValueError,KeyError,TimeoutError,ConnectionError):
        pass
    finally:
        if room and room.client is ws:
            room.client,room.control=None,False
        await ws.close()
    return ws

async def index(request):
    return web.FileResponse(HERE/'viewer.html',headers={'Cache-Control':'no-store',
        'Referrer-Policy':'no-referrer','Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'self' "+ORIGIN.replace('https:','wss:')+"; frame-ancestors 'none'; base-uri 'none'"})

async def main():
    global http
    http = ClientSession()
    app = web.Application()
    app.router.add_get('/fish/',index)
    app.router.add_get('/fish/live',live)
    runner = web.AppRunner(app,access_log=None)
    await runner.setup()
    os.umask(0o077)
    admin = await asyncio.start_unix_server(register,str(RUN/'register'),limit=1024)
    await web.UnixSite(runner,str(RUN/'web')).start()
    (RUN/'web').chmod(0o660)
    await admin.serve_forever()

if __name__=='__main__':
    asyncio.run(main())
