import asyncio
import unittest
from aiohttp.test_utils import TestClient, TestServer

from server import Camera, apps

ORIGIN = 'https://camera.invalid'
# Transport fixture for size checks only. Browser smoke test uses a real canvas JPEG.
FRAME = bytes.fromhex('ffd8 ffc0 000b 08 0001 0001 01 01 1100 ffda 0008 0101 0000 3f00 00 ffd9')


class Tests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.camera = Camera(ORIGIN)
        self.web, self.ctl = [TestClient(TestServer(a)) for a in apps(self.camera)]
        for c in [self.web,self.ctl]:
            await c.start_server()
            self.addAsyncCleanup(c.close)
        self.grant = await (await self.ctl.post('/issue')).json()
        self.headers = {'X-Grant':self.grant['id']}
        self.ticket = dict(Origin=ORIGIN, Authorization='Bearer '+self.grant['ticket'])
        self.key = (await (await self.web.post('/claim',headers=self.ticket)).json())['key']
        self.auth = dict(Origin=ORIGIN,Authorization='Bearer '+self.key)
        self.photo = dict(self.auth, **{'Content-Type':'image/jpeg'})

    async def test_isolation(self):
        for name in ['issue','take','cancel','commit','reset','sent']:
            self.assertEqual((await self.web.post('/'+name,headers=self.auth)).status,404)
        self.assertEqual((await self.web.post('/claim',headers=self.ticket)).status,403)
        self.assertEqual((await self.web.post('/frame',headers=self.ticket)).status,403)
        self.assertEqual((await self.web.post('/stop',headers=dict(self.auth,Origin='null'))).status,403)
        self.assertEqual((await self.web.post('/tts')).status,501)
        for name in ['asr','ask']:
            self.assertEqual((await self.web.post('/'+name)).status,403)
        self.assertEqual((await self.web.get('/camera.js')).status,200)

    async def test_bad_input(self):
        for frame, code in [(b'x',400),(FRAME.replace(b'\x08\x00', b'\x08\x70'),400),(bytes(800000),413)]:
            self.assertEqual((await self.web.post('/frame',headers=self.photo,data=frame)).status,code)
        self.assertEqual(self.camera.current.state,'preview')

    async def in_flight(self):
        task = asyncio.create_task(self.web.post('/frame',headers=self.photo,data=FRAME))
        take = await asyncio.wait_for(self.ctl.post('/take',headers=self.headers),2)
        self.assertTrue((await take.json())['jpeg'])
        return task

    async def test_delivery(self):
        task = await self.in_flight()
        self.assertEqual((await self.web.post('/frame',headers=self.photo,data=FRAME)).status,409)
        self.assertEqual((await self.ctl.post('/take',headers=self.headers)).status,409)
        for name in ('commit','sent'):
            self.assertEqual((await self.ctl.post('/'+name,headers=self.headers)).status,200)
        self.assertEqual((await task).status,200)
        self.assertIsNone(self.camera.current.frame)
        self.assertEqual((await self.web.post('/status',headers=self.auth)).status,403)

    async def test_cancel_during_recognition(self):
        task = await self.in_flight()
        await self.web.post('/stop',headers=self.auth)
        self.assertEqual((await self.ctl.post('/commit',headers=self.headers)).status,410)
        self.assertEqual((await task).status,410)

    async def test_replacement(self):
        await self.ctl.post('/issue')
        self.assertEqual((await self.web.post('/status',headers=self.auth)).status,403)
        self.assertEqual((await self.ctl.post('/cancel',headers=self.headers)).status,410)

    async def test_expiry(self):
        self.camera.current.expiry = 0
        self.assertEqual((await self.web.post('/frame',headers=self.photo,data=FRAME)).status,410)

    async def test_voice_limits(self):
        async def transcribe(data):
            return 'A'*161
        self.camera.transcribe = transcribe
        for size in (100, 8001, 480002):
            self.assertEqual((await self.web.post('/asr',headers=self.auth,data=bytes(size))).status,400)
        for size in (8000, 32000, 480000):
            res = await (await self.web.post('/asr',headers=self.auth,data=bytes(size))).json()
            self.assertTrue(res['truncated'])
            self.assertEqual(len(res['text']),160)
            self.assertFalse(self.camera.current.ready.is_set())
        self.assertEqual((await self.web.post('/asr',headers=self.auth,data=bytes(8000))).status,429)

    async def test_voice_cancel(self):
        started, finish = asyncio.Event(), asyncio.Event()
        async def transcribe(data):
            started.set()
            await finish.wait()
            return 'A'
        self.camera.transcribe = transcribe
        job = asyncio.create_task(self.web.post('/asr',headers=self.auth,data=bytes(8000)))
        await asyncio.wait_for(started.wait(),2)
        self.assertEqual((await self.web.post('/frame',headers=self.photo,data=FRAME)).status,409)
        await self.web.post('/stop',headers=self.auth)
        finish.set()
        self.assertEqual((await job).status,410)

    async def test_voice_only_after_failed_asr(self):
        async def fail(data):
            raise ValueError()
        self.camera.transcribe = fail
        self.assertEqual((await self.web.post('/asr',headers=self.auth,data=bytes(8000))).status,503)
        self.assertEqual((await self.web.post('/ask',headers=self.auth,data=' ')).status,400)
        task = asyncio.create_task(self.web.post('/ask',headers=self.auth,data='A'))
        taken = await asyncio.wait_for(self.ctl.post('/take',headers=self.headers),2)
        self.assertEqual(await taken.json(),dict(question='A',jpeg=''))
        self.assertEqual((await self.web.post('/ask',headers=self.auth,data='A')).status,409)
        await self.ctl.post('/commit',headers=self.headers)
        self.assertFalse(task.done())
        await self.ctl.post('/sent',headers=self.headers,data='OK')
        self.assertEqual(await (await task).json(),dict(sent=True,answer='OK'))
        self.assertIsNone(self.camera.current.answer)

    async def test_photo_and_transcript_are_atomic(self):
        import base64
        headers = dict(self.photo, **{'X-Question':base64.b64encode(b'A').decode()})
        task = asyncio.create_task(self.web.post('/frame',headers=headers,data=FRAME))
        taken = await asyncio.wait_for(self.ctl.post('/take',headers=self.headers),2)
        item = await taken.json()
        self.assertEqual(item['question'],'A')
        self.assertEqual(base64.b64decode(item['jpeg']),FRAME)
        await self.ctl.post('/commit',headers=self.headers)
        await self.ctl.post('/failed',headers=self.headers)
        self.assertEqual((await task).status,410)


if __name__ == '__main__':
    unittest.main()
