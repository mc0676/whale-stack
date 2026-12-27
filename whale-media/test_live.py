import asyncio
import struct
import unittest
from aiohttp.test_utils import TestClient, TestServer
from server import Camera,apps
from live import OnsetGate
from test_server import ORIGIN,FRAME

class Detector:
    async def detect(self,data):
        return 'speech' if data[0] else 'quiet'

class Stuck:
    async def detect(self,data):
        return 'speech'

class NoiseTests(unittest.TestCase):
    def test_no_interrupt_for_impulse_and_flat_noise(self):
        for levels in ([-44]*32,[-57]*10+[-13]*2+[-57]*10,[-53,-52,-48,-50]*8):
            gate=OnsetGate()
            for n in range(30):
                gate.feed('quiet',-51)
            self.assertNotIn('speech',[gate.feed('speech',x) for x in levels])

    def test_clear_rise_and_fall(self):
        gate=OnsetGate()
        for n in range(30):
            gate.feed('quiet',-47)
        levels=[-49,-38,-34,-32,-26,-29,-35,-26]
        self.assertIn('speech',[gate.feed('speech',x) for x in levels])
        self.assertEqual(gate.feed('quiet',-47),'quiet')

class CallTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        async def transcribe(audio):
            return 'A'+str(self.cam.current.turn)
        self.cam=Camera(ORIGIN,transcribe=transcribe,detector=Detector)
        self.web,self.ctrl=[TestClient(TestServer(app)) for app in apps(self.cam)]
        for c in [self.web,self.ctrl]:
            await c.start_server()
            self.addAsyncCleanup(c.close)
        issued=await (await self.ctrl.post('/issue-live')).json()
        self.owner={'X-Grant':issued['id']}
        self.auth={'Origin':ORIGIN,'Authorization':'Bearer '+issued['ticket']}
        claim=await (await self.web.post('/claim',headers=self.auth)).json()
        self.assertTrue(claim['live'])
        self.key=claim['key']
        self.auth['Authorization']='Bearer '+self.key

    async def connect(self):
        self.ws=await self.web.ws_connect('/call',origin=ORIGIN)
        await self.ws.send_str(self.key)
        await self.event('ready')

    async def event(self,name):
        msg=await asyncio.wait_for(self.ws.receive_json(),3)
        self.assertEqual(msg['event'],name)
        return msg

    async def start(self):
        await self.ws.send_bytes(bytes([1])*1024)
        await self.event('speech')

    async def stop(self):
        await self.ws.send_bytes(bytes(1024))
        await self.event('transcribing')
        await self.event('question')
        return await (await asyncio.wait_for(self.ctrl.post('/take',headers=self.owner),2)).json()

    async def answer(self,turn):
        return await (await self.ctrl.post('/turn-result',headers=self.owner,
                           json=dict(turn=turn,ok=True,answer='B'))).json()

    async def test_audio_photo_once_and_cancel_stale(self):
        h=dict(self.auth,**{'Content-Type':'image/jpeg'})
        self.assertEqual((await self.web.post('/attach',headers=h,data=FRAME)).status,200)
        await self.connect()
        await self.start()
        first=await self.stop()
        self.assertTrue(first['jpeg'])
        watcher=asyncio.create_task(self.ctrl.post('/wait-turn',headers=self.owner,data=str(first['turn'])))
        await self.start()
        self.assertEqual((await asyncio.wait_for(watcher,2)).status,200)
        self.assertTrue((await self.answer(first['turn']))['stale'])
        second=await self.stop()
        self.assertFalse(second['jpeg'])
        self.assertEqual(second['history'],[])
        self.assertFalse((await self.answer(second['turn']))['stale'])
        await self.event('answer')
        self.assertTrue((await self.answer(second['turn']))['stale'])
        await self.start()
        third=await self.stop()
        self.assertEqual(third['history'],[['A2','B']])
        await self.ctrl.post('/reset')
        self.assertIsNone(self.cam.current.key)
        self.assertIsNone(self.cam.current.call)

    async def test_review_before_charge_and_never_double_submit(self):
        await self.connect()
        await self.ws.send_str('review:on')
        await self.start()
        await self.ws.send_bytes(bytes(1024))
        await self.event('transcribing')
        first=await self.event('review')
        self.assertFalse(self.cam.current.ready.is_set())
        await self.ws.send_str('discard:'+str(first['turn']))
        await self.event('discarded')
        self.assertEqual(self.cam.current.call.counter,0)
        await self.start()
        await self.ws.send_bytes(bytes(1024))
        await self.event('transcribing')
        second=await self.event('review')
        for t in [first,second,second]:
            await self.ws.send_str('confirm:'+str(t['turn']))
        self.assertEqual((await self.event('question'))['turn'],second['turn'])
        self.assertEqual(self.cam.current.call.counter,1)
        await self.ws.close()

    async def test_single_symbol_and_repeated_asr_require_review(self):
        results=iter(['...', 'I.', 'AB', 'AB'])
        async def transcribe(data):
            return next(results)
        self.cam.transcribe=transcribe
        await self.connect()
        for expected in ['miss','review','question','review']:
            await self.start()
            await self.ws.send_bytes(bytes(1024))
            await self.event('transcribing')
            e=await self.event(expected)
            if expected=='review':
                self.assertFalse(self.cam.current.ready.is_set())
                await self.ws.send_str('discard:'+str(e['turn']))
                await self.event('discarded')
            elif expected=='question':
                await self.ctrl.post('/take',headers=self.owner)
                await self.answer(e['turn'])
                await self.event('answer')
        self.assertEqual(self.cam.current.call.counter,1)
        await self.ws.close()

    async def test_no_single_mode_bypass(self):
        self.assertEqual((await self.web.post('/ask',headers=self.auth,data='A')).status,409)
        bad=await self.web.ws_connect('/call',origin=ORIGIN)
        await bad.send_str('invalid')
        await asyncio.wait_for(bad.receive(),2)
        self.assertEqual(self.cam.current.state,'preview')
        await self.connect()
        await self.ws.send_bytes(bytes(1024))
        self.assertFalse(self.cam.current.ready.is_set())
        await self.ws.close()

    async def test_short_pause_noise_and_new_speech_when_vad_sticks(self):
        self.cam.detector=Stuck
        await self.connect()
        loud=struct.pack('<hh',3200,-3200)*256
        hum=struct.pack('<hh',50,-50)*256
        for packet in [loud]*10+[hum]*12+[loud]*10+[hum]*25:
            await self.ws.send_bytes(packet)
            await asyncio.sleep(.009)
        await self.event('speech')
        self.assertEqual(self.cam.current.attempts,0)
        await self.ws.send_bytes(hum)
        self.assertEqual((await self.event('transcribing'))['reason'],'pause')
        await self.event('question')
        for packet in [hum]*5+[loud]*4:
            await self.ws.send_bytes(packet)
            await asyncio.sleep(.02)
        await self.event('speech')
        self.assertEqual(self.cam.current.attempts,1)
        await self.ws.close()

    async def test_manual_end_only_submits_active_speech_once(self):
        await self.connect()
        await self.ws.send_str('submit')
        await self.start()
        await self.ws.send_str('submit')
        await self.ws.send_str('submit')
        self.assertEqual((await self.event('transcribing'))['reason'],'manual')
        await self.event('question')
        self.assertEqual(self.cam.current.attempts,1)
        await self.ws.close()

    async def test_six_turn_ceiling_and_context(self):
        await self.connect()
        for i in range(6):
            await self.start()
            turn=await self.stop()
            self.assertEqual(len(turn['history']),min(i,2))
            await self.answer(turn['turn'])
            self.assertEqual((await self.event('answer'))['last'],i==5)
        self.assertTrue(self.cam.current.call.locked)
        await self.ws.close()
