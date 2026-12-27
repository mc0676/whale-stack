// Requires playwright-core. Fake camera and mock delivery on loopback only.
const {chromium}=require('playwright-core');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {createInterface}=require('node:readline');
const server=spawn(process.env.PYTHON||'python',['-B','-u','-c',`
import asyncio,base64
from aiohttp.test_utils import TestServer, TestClient
from server import Camera,apps
import server
server.voice_available=lambda:True
class Detector:
    count=0
    async def detect(self,data):
        self.count+=1
        return 'speech' if self.count in (6,7) else 'quiet'
async def recognize(pcm):
    assert 8000<=len(pcm)<=480000
    return 'A'
async def run():
    cam=Camera('',transcribe=recognize,detector=Detector)
    public,private=apps(cam)
    async with TestServer(public) as site, TestClient(TestServer(private)) as ctl:
        cam.origin=str(site.make_url('/')).rstrip('/')
        grant=await (await ctl.post('/issue')).json()
        print(cam.origin+'/#'+grant['ticket'])
        h={'X-Grant':grant['id']}
        photo=await (await ctl.post('/take',headers=h)).json()
        assert 100 < len(base64.b64decode(photo['jpeg'])) < 768*1024
        await ctl.post('/commit',headers=h)
        assert photo['question']=='A'
        await ctl.post('/sent',headers=h,data='B')
        grant=await (await ctl.post('/issue-live')).json()
        print(cam.origin+'/#'+grant['ticket'])
        h={'X-Grant':grant['id']}
        item=await (await ctl.post('/take',headers=h)).json()
        assert item['question']=='A'
        await ctl.post('/turn-result',headers=h,json=dict(turn=item['turn'],ok=True,answer='B'))
        await asyncio.sleep(30)
asyncio.run(run())
`],{cwd:__dirname,stdio:['ignore','pipe','inherit']});
(async()=>{
  let browser;
  try{
    const lines=createInterface({input:server.stdout})[Symbol.asyncIterator]();
    const buf=(await lines.next()).value;
    browser=await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,
      args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
    const page=await browser.newPage({viewport:{width:390,height:844},permissions:['camera','microphone']});
    await page.addInitScript(()=>{
      window.captured=[];
      const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia=async config=>{
        const stream=await gum(config);
        window.captured.push(...stream.getTracks());
        return stream;
      };
      window.plays=0;
      Object.defineProperty(window,'speechSynthesis',{value:{
        getVoices:()=>[{lang:'zh-CN',localService:true}],cancel(){},speak(){window.plays++;}
      }});
      window.SpeechSynthesisUtterance=class {};
    });
    page.setDefaultTimeout(7000);
    let frames=0;
    page.on('request',r=>{if(r.url().endsWith('/frame'))frames++;});
    await page.goto(String(buf).trim());
    await page.waitForFunction(()=>!document.querySelector('#open').disabled);
    assert.match(await page.textContent('#replyRoute'),/QQ/);
    assert.ok(!page.url().includes('#'));
    await page.click('#open');
    await page.click('#snap');
    await page.waitForSelector('canvas:visible');
    assert.equal(await page.locator('video').evaluate(v=>v.srcObject),null);
    const box=await page.locator('canvas').boundingBox();
    await page.mouse.move(box.x+10,box.y+10);
    await page.mouse.down();
    await page.mouse.move(box.x+80,box.y+80);
    await page.mouse.up();
    assert.equal(await page.locator('canvas').evaluate(c=>{
      const scale=c.width/c.getBoundingClientRect().width;
      return c.getContext('2d').getImageData(30*scale,30*scale,1,1).data.join(',');
    }),'0,0,0,255');
    assert.equal(frames,0);
    await page.locator('#hold').hover();
    await page.mouse.down();
    await page.waitForFunction(()=>document.querySelector('#hold').classList.contains('live'));
    await page.waitForTimeout(850);
    await page.mouse.up();
    await page.waitForFunction(()=>document.querySelector('#question').value==='A');
    assert.equal(await page.evaluate(()=>captured.every(t=>t.readyState==='ended')),true);
    await page.check('#auto');
    await page.click('#send');
    await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('已发到'));
    assert.equal(frames,1);
    assert.equal(await page.evaluate(()=>plays),1);
    await page.click('#quiet');
    assert.ok(await page.isDisabled('#quiet'));
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    console.log('fake camera / mask / microphone / one upload / stop playback OK');
    await page.goto((await lines.next()).value);
    await page.check('#noiseMode');
    assert.match(await page.textContent('#replyRoute'),/6/);
    await page.click('#startCall');
    await page.waitForSelector('#reviewTurn:visible');
    assert.equal(await page.locator('#candidate').textContent(),'A');
    assert.equal(await page.evaluate(()=>plays),0);
    await page.click('#confirmTurn');
    await page.waitForFunction(()=>document.querySelector('#answer').textContent==='B');
    assert.match(await page.textContent('#replyRoute'),/5/);
    assert.equal(await page.isVisible('#micPanel'),true);
    assert.ok(await page.locator('#inputDevice option').count()>=1);
    await page.waitForFunction(()=>document.querySelector('#levelText').textContent!=='— dBFS');
    assert.equal(await page.evaluate(()=>plays),1);
    await page.click('#interrupt');
    await page.click('#stop');
    assert.equal(await page.evaluate(()=>captured.every(t=>t.readyState==='ended')),true);
    console.log('same-tab grant / mic selector / meter / call / worklet / auto-turn / interrupt / release OK');
  } finally {await browser?.close();server.kill();}
})().catch(e=>{console.error(e.name,e.stack.split('\n').filter(l=>l.includes('smoke-browser')).slice(0,3));process.exitCode=1;});
