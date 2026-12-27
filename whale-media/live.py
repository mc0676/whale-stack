"""One bounded call per owner grant. No audio leaves the media server."""
import asyncio
import base64
import collections
import hmac
import math
import struct
import importlib.util
import time

from aiohttp import WSMsgType, web


def installed():
    return importlib.util.find_spec('pipecat') is not None


def dbfs(pcm):
    samples = struct.unpack('<512h', pcm)
    power = sum(x*x for x in samples) / 512 - (sum(samples)/512)**2
    return 10*math.log10(max(power, 1)/1073741824)


class OnsetGate:
    """Require more than a VAD edge before interrupting an answer."""
    def __init__(self):
        self.noise = collections.deque(maxlen=100)
        self.window = collections.deque(maxlen=12)
        self.active = False
        self.voiced = 0

    def feed(self, state, level):
        self.window.append(level)
        if state == 'quiet':
            self.noise.append(level)
            self.active = False
            self.voiced = 0
            return state
        if self.active:
            return state
        self.voiced = self.voiced+1 if state == 'speech' else 0
        if self.voiced < 2 or len(self.window) < 6:
            return 'maybe'
        floor = sorted(self.noise)[len(self.noise)//3] if len(self.noise)>=8 else -62
        # Require four strong frames in the pre-roll, with a change in level.
        threshold = max(-49, min(-24, floor+9))
        levels = sorted(self.window)
        if levels[-4] < threshold or levels[-2]-levels[1] < 3:
            return 'maybe'
        self.active = True
        return 'speech'


class TurnDetector:
    def __init__(self):
        from pipecat.audio.vad.silero import SileroVADAnalyzer
        from pipecat.audio.vad.vad_analyzer import VADParams, VADState
        self.states = VADState
        self.gate = OnsetGate()
        self.vad = SileroVADAnalyzer(params=VADParams(start_secs=0.24, stop_secs=0.72,
                                                        confidence=0.78, min_volume=0.5))
        self.vad.set_sample_rate(16000)

    async def detect(self, pcm):
        state = await self.vad.analyze_audio(pcm)
        label = 'speech' if state == self.states.SPEAKING else 'quiet' if state == self.states.QUIET else 'maybe'
        return self.gate.feed(label, dbfs(pcm))


class PauseGate:
    """Secondary end-of-speech detector on 32 ms PCM frames. Never starts a turn."""
    def __init__(self):
        self.floor = -62.0
        self.noise = collections.deque(maxlen=62)
        self.reset()

    def reset(self):
        self.high = -90.0
        self.low = 0
        self.level = -90.0

    def feed(self, pcm, state, active):
        level = dbfs(pcm)
        self.level = level
        if not active and state == 'quiet':
            self.noise.append(level)
            self.floor = max(-72, min(-36, sorted(self.noise)[len(self.noise)//3]))
        if active or state == 'speech':
            self.high = max(level, self.high)
            limit = min(self.high-12, max(-50, self.floor+5))
            self.low = self.low+1 if level <= limit else 0
        return self.low >= 26


class LiveCall:
    def __init__(self, camera, grant, ws):
        self.cam, self.g, self.ws = camera, grant, ws
        self.counter = 0
        self.photo = None
        self.history = []
        self.pending = None
        self.transcribing = None
        self.delivered = False
        self.locked = False
        self.review_all = False
        self.preview = None

    def stop(self):
        if self.transcribing and not self.transcribing.done():
            self.transcribing.cancel()
        self.pending = self.photo = self.preview = None
        self.history.clear()
        if not self.ws.closed:
            asyncio.create_task(self.ws.close())

    def interrupt(self):
        self.g.interrupted.set()
        self.g.interrupted = asyncio.Event()
        self.g.turn += 1
        self.g.frame = self.pending = self.preview = None
        self.g.ready.clear()
        self.delivered = False
        if self.transcribing and not self.transcribing.done():
            self.transcribing.cancel()

    async def take(self):
        self.cam.active(self.g)
        frame, self.g.frame = self.g.frame, None
        self.g.ready.clear()
        if not frame:
            raise web.HTTPConflict()
        return web.json_response(frame)

    async def result(self, req):
        item = await req.json()
        self.cam.active(self.g)
        if item.get('turn') != self.g.turn or not self.pending or self.delivered:
            return web.json_response({'stale':True})
        self.delivered = True
        answer = str(item.get('answer',''))[:800]
        self.locked = self.locked or bool(item.get('limit'))
        if item.get('ok'):
            self.history = (self.history + [[self.pending, answer[:300]]])[-2:]
        self.pending = None
        await self.ws.send_json(dict(event='answer', turn=self.g.turn, text=answer, last=self.locked))
        return web.json_response({'stale':False})

    async def recognize(self, audio, turn):
        try:
            async with self.cam.worker_lock:
                question = (await self.cam.transcribe(audio)).strip()[:160]
        except (OSError, ValueError, KeyError, AttributeError, asyncio.TimeoutError):
            question = ''
        if self.g.state != 'live' or turn != self.g.turn or self.ws.closed or time.monotonic() >= self.g.expiry:
            return
        letters = sum(c.isalnum() for c in question)
        if not letters:
            await self.ws.send_json(dict(event='miss',last=self.locked))
            return
        if self.review_all or letters < 2 or any(question == q for q,_ in self.history):
            self.preview = (turn, question)
            await self.ws.send_json(dict(event='review', turn=turn, text=question))
            return
        await self.queue(question,turn)

    async def queue(self,question,turn):
        if self.g.state != 'live' or self.g.turn != turn or self.ws.closed:
            return
        self.counter += 1
        self.locked = self.locked or self.counter >= 6
        self.pending = question
        photo, self.photo = self.photo, None
        self.g.frame = dict(turn=turn, question=question, jpeg=photo or '', history=self.history)
        await self.ws.send_json(dict(event='question',turn=turn,text=question,photo=bool(photo)))
        if self.g.state == 'live' and self.g.turn == turn:
            self.g.ready.set()

    async def run(self):
        ws, g = self.ws, self.g
        detector = await asyncio.to_thread(self.cam.detector)
        self.cam.active(g)
        await ws.send_json(dict(event='ready'))
        pre = collections.deque(maxlen=12)
        frames = []
        gate = PauseGate()
        wait_quiet = False
        rearm = None
        rise = 0
        async def submit(reason):
            nonlocal frames, wait_quiet, rearm, rise
            wait_quiet = reason != 'vad'
            rearm = max(gate.floor+7,gate.level+9) if reason=='pause' else None
            rise = 0
            gate.reset()
            pre.clear()
            g.attempts += 1
            self.locked = g.attempts >= 10
            await ws.send_json(dict(event='transcribing',turn=g.turn,reason=reason))
            self.transcribing = asyncio.create_task(self.recognize(b''.join(frames), g.turn))
            frames = []
        since = time.monotonic()
        count = 0
        heartbeat = since
        while not ws.closed:
            msg = await ws.receive(timeout=8)
            if msg.type in (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.CLOSING, WSMsgType.ERROR):
                break
            self.cam.active(g)
            if msg.type == WSMsgType.TEXT and msg.data in ('review:on','review:off'):
                self.review_all = msg.data == 'review:on'
                continue
            if msg.type == WSMsgType.TEXT and msg.data.startswith(('confirm:','discard:')):
                if self.preview and msg.data.split(':',1)[1] == str(self.preview[0]):
                    turn, question = self.preview
                    self.preview = None
                    if msg.data.startswith('confirm:'):
                        await self.queue(question,turn)
                    else:
                        await ws.send_json(dict(event='discarded',turn=turn,last=self.locked))
                continue
            if msg.type == WSMsgType.TEXT and msg.data == 'submit':
                if frames and not self.locked:
                    await submit('manual')
                continue
            if msg.type == WSMsgType.TEXT and msg.data == 'interrupt':
                if not self.locked:
                    self.interrupt()
                    frames.clear()
                    gate.reset()
                    pre.clear()
                    wait_quiet = True
                    rearm = None
                    await ws.send_json(dict(event='interrupt',turn=g.turn))
                continue
            if msg.type != WSMsgType.BINARY or len(msg.data) != 1024:
                break
            count += 1
            if time.monotonic()-heartbeat > 3:
                await ws.send_json(dict(event='heartbeat'))
                heartbeat = time.monotonic()
            if count > 50 + (time.monotonic()-since)*34:
                break
            if self.locked or self.preview:
                continue
            state = await detector.detect(msg.data)
            if wait_quiet:
                # When VAD sticks high, require a fresh rise above the quiet tail.
                pre.append(msg.data)
                gate.feed(msg.data, state, True)
                if rearm is None and gate.low >= 26:
                    rearm = max(gate.floor+7,gate.level+9)
                rise = rise+1 if rearm is not None and gate.level>=rearm and state=='speech' else 0
                if state == 'quiet':
                    wait_quiet = False
                    gate.reset()
                    pre.clear()
                    continue
                if rise < 4:
                    continue
                wait_quiet = False
                gate.reset()
                pre.pop()
            paused = gate.feed(msg.data, state, bool(frames))
            if not frames:
                pre.append(msg.data)
                if state != 'speech':
                    continue
                self.interrupt()
                await ws.send_json(dict(event='speech',turn=g.turn))
                frames = list(pre)
                pre.clear()
            else:
                frames.append(msg.data)
            if state == 'quiet' or paused or len(frames) >= 468:
                await submit('vad' if state=='quiet' else 'pause' if paused else 'limit')


async def connect(camera, req):
    if req.headers.get('Origin') != camera.origin:
        raise web.HTTPForbidden()
    g = camera.current
    camera.active(g)
    if not g.live or g.state != 'preview':
        raise web.HTTPConflict()
    ws = web.WebSocketResponse(max_msg_size=2048, compress=False, heartbeat=8)
    await ws.prepare(req)
    call = None
    try:
        first = await ws.receive(timeout=4)
        if (first.type != WSMsgType.TEXT or not first.data.isascii() or not g.key or
                not hmac.compare_digest(g.key,first.data) or g.state != 'preview'):
            return ws
        camera.active(g)
        g.state = 'live'
        call = g.call = LiveCall(camera,g,ws)
        call.photo, g.attachment = g.attachment, None
        await call.run()
    except (asyncio.TimeoutError, ConnectionError, web.HTTPGone):
        pass
    finally:
        if call:
            g.close()
        await ws.close()
    return ws
