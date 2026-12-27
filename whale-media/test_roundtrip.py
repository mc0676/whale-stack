"""Linux-only private transport check. No QQ, provider or real microphone."""
import asyncio
import os
import pathlib
import tempfile
import unittest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from server import Camera,apps
from test_live import Detector
from test_server import ORIGIN

BRIDGE=pathlib.Path(__file__).resolve().parents[1]/'bridge/src/whale-media.mjs'
JS="""
import {CameraAdapter,control} from './whale-media.mjs';
let count=0;
const adapter=new CameraAdapter({
  base:'https://camera.invalid/',allowed:()=>true,charge:()=>true,
  request:(...args)=>control(process.argv[1],...args),
  read:async(record, signal)=>{
    if(++count===1) {
      console.log('pending');
      await new Promise((_,reject)=>signal.addEventListener('abort',()=>{console.log('aborted');reject(Error());}));
    }
    return 'OK';
  },
  send:async text=>console.log(text.split('#')[1]||'unexpected'),
  audit:()=>{}
});
await adapter.command('live');
await adapter.pending;
console.log('closed');
"""

@unittest.skipUnless(os.name=='posix' and BRIDGE.is_file(),'Unix bridge fixture')
class Roundtrip(unittest.IsolatedAsyncioTestCase):
    async def test_bridge_cancel_and_resume(self):
        async def transcribe(data):
            return 'AA'
        camera=Camera(ORIGIN,transcribe=transcribe,detector=Detector)
        public,private=apps(camera)
        runner=web.AppRunner(private,access_log=None)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        with tempfile.TemporaryDirectory() as tmp:
            socket=tmp+'/bridge.sock'
            await web.UnixSite(runner,socket).start()
            proc=await asyncio.create_subprocess_exec('node','--input-type=module','-e',JS,socket,
                stdout=asyncio.subprocess.PIPE,cwd=BRIDGE.parent)
            async def line():
                return (await asyncio.wait_for(proc.stdout.readline(),4)).decode().strip()
            try:
                async with TestClient(TestServer(public)) as client:
                    ticket=await line()
                    auth=dict(Origin=ORIGIN,Authorization='Bearer '+ticket)
                    claim=await client.post('/claim',headers=auth)
                    self.assertEqual(claim.status,200)
                    ws=await client.ws_connect('/call',origin=ORIGIN)
                    await ws.send_str((await claim.json())['key'])
                    async def event(name):
                        item=await asyncio.wait_for(ws.receive_json(),4)
                        self.assertEqual(item['event'],name)
                        return item
                    await event('ready')
                    for i in range(2):
                        await ws.send_bytes(bytes([1])*1024)
                        await event('speech')
                        if i:
                            self.assertEqual(await line(),'aborted')
                        await ws.send_bytes(bytes(1024))
                        await event('transcribing')
                        await event('question')
                        if not i:
                            self.assertEqual(await line(),'pending')
                    self.assertEqual((await event('answer'))['text'],'OK')
                    await ws.close()
                    self.assertEqual(await line(),'closed')
                    self.assertEqual(await asyncio.wait_for(proc.wait(),3),0)
            finally:
                if proc.returncode is None:
                    proc.kill()
                    await proc.wait()
