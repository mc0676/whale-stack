import { framePlan } from './frame-plan.mjs';
import { createInterface } from 'node:readline';
// Runs only in the transient service. No model, arbitrary URLs or shell commands.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
const run = promisify(execFile);
const bvid = process.argv[2];
if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) process.exit(2);
const {sessdata,bili_jct,buvid3} = JSON.parse(fs.readFileSync(process.env.CREDENTIALS_DIRECTORY+'/bili'));
const headers = {'user-agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  referer:'https://www.bilibili.com/'};
async function api(path) {
  const r = await fetch('https://api.bilibili.com/x/'+path, {redirect:'error',signal:AbortSignal.timeout(12000),
    headers:{...headers,cookie:'SESSDATA='+sessdata+'; bili_jct='+bili_jct+'; buvid3='+buvid3}});
  const result = await r.json();
  if (result.code !== 0) throw Error('api');
  return result.data;
}
const limit = 240*1024*1024;
async function download(track) {
  const urls = [track.baseUrl,...(track.backupUrl || [])].filter(u =>
    /^https:\/\/([a-z0-9-]+\.)+bilivideo\.(com|cn)\//i.test(u));
  for (const url of new Set(urls.slice(0,3))) {
    try {
      const res = await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(85000)});
      const size = Number(res.headers.get('content-length'));
      if (res.status!==200 || !size || size>limit) { await res.body?.cancel(); continue; }
      await pipeline(res.body,fs.createWriteStream('clip.mp4'));
      if (fs.statSync('clip.mp4').size===size) return size;
    } catch { /* try another official CDN */ }
  }
  throw Error('download');
}
async function pictures() {
  const view = await api('web-interface/view?bvid='+bvid);
  const {cid,duration} = view.pages?.[0] || view;
  if (!(duration>0 && duration<=3600 && Number.isSafeInteger(cid))) return {error:'duration_limit'};
  const play = await api('player/playurl?bvid='+bvid+'&cid='+cid+'&qn=32&fnval=16&platform=pc');
  const tracks = play.dash?.video || [];
  const track = [32,16].flatMap(id=>[7,12].map(codec=>tracks.find(t=>t.id===id && t.codecid===codec))).find(Boolean);
  if (!track) return {error:'no_low_resolution_track'};
  const bytes = await download(track);
  return {duration,bytes,quality:track.id===32?'480P':'360P'};
}
async function render({times,from,to}) {
  const single=times.length===1;
  for (const [i,t] of times.entries()) {
    const fmt=n=>String(n).padStart(2,'0');
    fs.writeFileSync('stamp.txt',fmt(Math.floor(t/60))+':'+fmt(Math.floor(t%60)));
    const filter='scale=400:-2,drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf:textfile=stamp.txt:fontsize=18:fontcolor=white:x=6:y=6:box=1:boxcolor=black@0.75:boxborderw=3';
    await run('/usr/bin/ffmpeg',['-y','-nostdin','-loglevel','error','-protocol_whitelist','file','-f','mov',
      '-threads','2','-ss',String(t),'-i','clip.mp4','-frames:v','1',...(single?[]:['-vf',filter]),
      '-q:v','3','-threads','1',i+'.jpg'],{timeout:10000});
  }
  if (!single) await run('/usr/bin/ffmpeg',['-y','-nostdin','-loglevel','error','-i','%d.jpg','-vf','tile=3x3','-frames:v','1','-q:v','3','sheet.jpg'],{timeout:10000});
  return {from,to,times,jpeg:fs.readFileSync(single?'0.jpg':'sheet.jpg','base64')};
}
const summary = run(process.execPath,[fileURLToPath(new URL('./debrief.mjs',import.meta.url)),bvid,'--compact-local'],
  {timeout:45000,maxBuffer:2*1024*1024}).then(r=>JSON.parse(r.stdout)).catch(()=>({textUnavailable:true}));
const video=await pictures().catch(e=>({error:['api','download'].includes(e.message)?e.message:'frame_processing'}));
const send=data=>process.stdout.write(JSON.stringify(data)+'\n');
send({...video,...await summary});
if (!video.error) {
  const lines=createInterface({input:process.stdin});
  for await (const line of lines) {
    try {
      const {mode,at}=JSON.parse(line);
      const sheets=[];
      for (const part of framePlan(video.duration,mode,at)) sheets.push(await render(part));
      send({sheets});
    } catch (e) {
      send({error:e.message==='invalid_timestamp'?e.message:'frame_processing'});
    }
  }
}
