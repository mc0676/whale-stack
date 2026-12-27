"""Single-owner camera. Browser and bridge use separate listeners."""
import asyncio
import base64
import json
import logging
import os
import secrets
import sys
import time
from pathlib import Path

from aiohttp import web

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import live
LIMIT = 768 * 1024
RUNTIME = Path(os.environ.get('MEDIA_ASR_DIR','/opt/whale-media/voice-runtime'))


def voice_available():
    return all(p.is_file() for p in (ROOT/'sensevoice.cjs', RUNTIME/'model.int8.onnx',
                                     RUNTIME/'tokens.txt', RUNTIME/'node_modules/sherpa-onnx-node/package.json'))


async def recognize(pcm):
    worker = await asyncio.create_subprocess_exec(
        '/usr/bin/node', str(ROOT/'sensevoice.cjs'), str(RUNTIME),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        result, _ = await asyncio.wait_for(worker.communicate(pcm), 18)
        if worker.returncode:
            raise ValueError('worker')
        return json.loads(result)['text'].strip()
    finally:
        if worker.returncode is None:
            try:
                worker.kill()
            except ProcessLookupError:
                pass
            await worker.wait()


def jpeg_ok(data):
    # Only browser JPEGs. Reject metadata carrying hidden thumbnails / EXIF.
    if not data.startswith(b'\xff\xd8') or not data.endswith(b'\xff\xd9'):
        return False
    pos = 2
    while pos + 9 < len(data) and data[pos] == 255:
        tag = data[pos + 1]
        size = int.from_bytes(data[pos+2:pos+4], 'big')
        if size < 2 or pos + 2 + size > len(data) or tag == 0xe1:
            return False
        if tag in (0xc0, 0xc2):
            h = int.from_bytes(data[pos+5:pos+7], 'big')
            w = int.from_bytes(data[pos+7:pos+9], 'big')
            return size >= 11 and 0 < min(h, w) and max(h, w) <= 1280
        pos += 2 + size
    return False


class Grant:
    def __init__(self, ttl):
        self.id = secrets.token_urlsafe(24)
        self.ticket = secrets.token_urlsafe(32)
        self.key = None
        self.state = 'new'
        self.expiry = time.monotonic() + ttl
        self.ready = asyncio.Event()
        self.done = asyncio.Event()
        self.frame = None
        self.live = False
        self.call = self.attachment = None
        self.turn = 0
        self.interrupted = asyncio.Event()
        self.attempts = 0
        self.answer = None
        self.timer = asyncio.get_running_loop().call_later(ttl, self.close)

    def close(self, state='closed'):
        self.timer.cancel()
        self.ticket = self.key = self.frame = None
        self.attachment = None
        self.interrupted.set()
        if self.call:
            self.call.stop()
            self.call = None
        self.state = state
        self.ready.set()
        self.done.set()


class Camera:
    def __init__(self, origin, ttl=300, transcribe=recognize, detector=live.TurnDetector):
        self.origin = origin
        self.ttl = ttl
        self.current = None
        self.transcribe = transcribe
        self.detector = detector
        self.worker_lock = asyncio.Lock()

    def active(self, g):
        if not g or g != self.current or g.state == 'closed' or time.monotonic() >= g.expiry:
            raise web.HTTPGone()

    async def control(self, req):
        action = req.match_info['action']
        g = self.current
        if action in ('issue','issue-live'):
            if action == 'issue-live' and self.detector is live.TurnDetector and not (live.installed() and voice_available()):
                raise web.HTTPServiceUnavailable()
            if g:
                g.close()
            self.current = g = Grant(self.ttl)
            g.live = action == 'issue-live'
            return web.json_response(dict(id=g.id, ticket=g.ticket))
        if action == 'reset':
            if g:
                g.close()
            return web.json_response({})
        self.active(g)
        if g.id != req.headers.get('X-Grant'):
            raise web.HTTPGone()
        if action == 'take':
            await g.ready.wait()
            self.active(g)
            if g.live and g.call:
                return await g.call.take()
            if g.state != 'queued':
                raise web.HTTPConflict()
            frame, g.frame = g.frame, None
            g.state = 'processing'
            return web.json_response(frame)
        if g.call and action == 'turn-result':
            return await g.call.result(req)
        if g.call and action == 'wait-turn':
            if await req.text() == str(g.turn):
                await g.interrupted.wait()
            return web.json_response({})
        if action == 'cancel':
            g.close()
        elif action == 'commit' and g.state == 'processing':
            g.state = 'sending'
        elif action in ('sent', 'failed') and g.state == 'sending':
            if action == 'sent' and req.can_read_body:
                answer = await req.text()
                self.active(g)
                if g.state != 'sending':
                    raise web.HTTPConflict()
                g.answer = answer[:900]
                asyncio.get_running_loop().call_later(5, setattr, g, 'answer', None)
            g.close(action)
        else:
            raise web.HTTPConflict()
        return web.json_response({})

    async def public(self, req):
        if req.headers.get('Origin') != self.origin:
            raise web.HTTPForbidden()
        op = req.match_info['action']
        g = self.current
        self.active(g)
        expected = g.ticket if op == 'claim' else g.key
        auth = req.headers.get('Authorization', '')
        if not expected or not auth.isascii() or not secrets.compare_digest(auth, 'Bearer ' + expected):
            raise web.HTTPForbidden()
        if op == 'claim':
            g.ticket = None
            g.key = secrets.token_urlsafe(32)
            g.state = 'preview'
            return web.json_response(dict(key=g.key, seconds=int(g.expiry-time.monotonic()),
                                          asr=voice_available(), live=g.live))
        if op == 'stop':
            if g.state == 'sending':
                raise web.HTTPConflict()
            g.close()
            return web.json_response({})
        if op == 'status':
            return web.json_response(dict(active=True))
        if g.state != 'preview':
            raise web.HTTPConflict()
        if req.headers.get('Content-Encoding'):
            raise web.HTTPUnsupportedMediaType()
        if g.live:
            if op != 'attach' or req.content_type != 'image/jpeg':
                raise web.HTTPConflict()
            data = await req.read()
            self.active(g)
            if not jpeg_ok(data) or g.state != 'preview' or g.attachment is not None:
                raise web.HTTPBadRequest()
            g.attachment = base64.b64encode(data).decode()
            return web.json_response(dict(attached=True))
        if op == 'asr':
            if req.content_type != 'application/octet-stream':
                raise web.HTTPUnsupportedMediaType()
            pcm = await req.read()
            self.active(g)
            if not 8000 <= len(pcm) <= 480000 or len(pcm) % 2:
                raise web.HTTPBadRequest()
            if g.state != 'preview' or self.worker_lock.locked() or g.attempts >= 3:
                raise web.HTTPTooManyRequests()
            async with self.worker_lock:
                g.attempts += 1
                g.state = 'recognizing'
                start = time.monotonic()
                try:
                    transcript = await self.transcribe(pcm)
                except (OSError, ValueError, KeyError, AttributeError, asyncio.TimeoutError):
                    logging.warning('media asr unavailable')
                    raise web.HTTPServiceUnavailable()
                finally:
                    if g.state == 'recognizing':
                        g.state = 'preview'
                self.active(g)
                return web.json_response(dict(text=transcript[:160], truncated=len(transcript)>160,
                                              elapsedMs=round((time.monotonic()-start)*1000)))
        if op not in ('frame','ask') or req.content_type != ('image/jpeg' if op=='frame' else 'text/plain'):
            raise web.HTTPUnsupportedMediaType()
        data = await req.read()
        self.active(g)
        if g.state != 'preview':
            raise web.HTTPConflict()
        if op == 'frame' and not jpeg_ok(data):
            raise web.HTTPBadRequest()
        try:
            question = (data if op=='ask' else base64.b64decode(req.headers.get('X-Question',''), validate=True)).decode()
        except (ValueError, UnicodeError):
            raise web.HTTPBadRequest()
        if len(question) > 160 or (op == 'ask' and not question.strip()):
            raise web.HTTPBadRequest()
        g.frame = dict(jpeg=base64.b64encode(data).decode() if op=='frame' else '', question=question)
        g.state = 'queued'
        g.ready.set()
        try:
            await g.done.wait()
            if g.state != 'sent':
                raise web.HTTPGone()
            return web.json_response(dict(sent=True, answer=g.answer))
        finally:
            g.answer = None


async def page(req):
    name = req.match_info.get('name') or 'index.html'
    return web.Response(body=(ROOT/name).read_bytes(),
                        content_type='text/html' if name.endswith('html') else 'application/javascript',
                        charset='utf-8')


async def health(req):
    return web.json_response(dict(camera='single', voice=voice_available(), playback='browser',
                                  live=voice_available() and live.installed()))


async def voice(req):
    return web.json_response(dict(error='voice_disabled'), status=501)


def apps(camera):
    private = web.Application()
    private.router.add_post('/{action}', camera.control)
    public = web.Application(client_max_size=LIMIT, handler_args={'auto_decompress':False})
    public.router.add_get('/', page)
    public.router.add_get(r'/{name:camera\.js|voice\.js|call\.js|capture\.js}', page)
    public.router.add_get('/health', health)
    public.router.add_post('/{action:claim|frame|stop|status|asr|ask|attach}', camera.public)
    async def call(req):
        return await live.connect(camera, req)
    public.router.add_get('/call',call)
    public.router.add_post('/tts', voice)
    return public, private


async def main():
    public, private = apps(Camera(os.environ['MEDIA_ORIGIN']))
    local = web.AppRunner(private, access_log=None)
    external = web.AppRunner(public, access_log=None)
    await local.setup()
    await external.setup()
    await web.UnixSite(local, os.environ.get('MEDIA_SOCKET','/run/whale-media/control.sock')).start()
    await web.TCPSite(external, '127.0.0.1', int(os.environ.get('MEDIA_PORT','18134'))).start()
    try:
        await asyncio.Event().wait()
    finally:
        await external.cleanup()
        await local.cleanup()


if __name__ == '__main__':
    asyncio.run(main())
