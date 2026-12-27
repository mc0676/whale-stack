import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const worker = fileURLToPath(new URL('./qq-video.py', import.meta.url));
const running = new WeakSet();
const sampled = new WeakMap();

export async function sampleQQVideo(bridge, body) {
  const { chatId, mid, traceId, sessionId } = body ?? {};
  const turn = bridge.turnTrace.find(chatId, mid);
  const active = bridge.control.recent.get(traceId);
  if (!turn || !traceId || turn.traceId !== traceId || !sessionId || active?.sid !== sessionId ||
      active.chat !== chatId || active.mid !== String(mid) || active.ended ||
      Date.now()-turn.prepared > 900000) return {error:'current_turn_required'};
  if (sampled.has(turn)) return sampled.get(turn);
  if (running.has(bridge)) return {error:'video_busy'};
  running.add(bridge);
  try {
    const [type,id] = chatId.split(':');
    const call = (name, data) => bridge.callUpstream(name, data, 5000);
    const message = async key => {
      if (!/^-?\d+$/.test(String(key))) throw Error();
      const msg = await call('get_msg', {message_id:Number(key)});
      const same = type==='group' ? String(msg.group_id)===id :
        type==='private' && !msg.group_id && String(msg.sender?.user_id)===id;
      if (!same || String(msg.message_id)!==String(key) || !Array.isArray(msg.message)) throw Error();
      return msg.message;
    };
    const pick = segments => segments.find(s=>s.type==='video' ||
      (s.type==='file' && /\.(mp4|mov|m4v|webm|mkv)$/i.test(s.data?.name || s.data?.file || '')));
    const current = await message(mid);
    const reply = current.find(s=>s.type==='reply')?.data?.id;
    let seg = pick(current);
    if (!seg && reply) seg=pick(await message(reply));
    if (!seg) return {error:'no_video_in_message_or_reply'};
    const d = seg.data;
    if (Number(d.file_size || d.size)>64*1024*1024) return {error:'video_too_large'};
    let url, native = false;
    if (seg.type==='file') {
      const file_id=d.file_id || d.id;
      if (!file_id) return {error:'missing_native_file_id'};
      const result = type==='group' ?
        await call('get_group_file_url',{group_id:Number(id),file_id,...(d.busid!=null?{busid:d.busid}:{})}) :
        await call('get_private_file_url',{user_id:Number(id),file_id});
      url=result?.url;
      native=true;
    } else url=d.url;
    if (!url) return {error:'missing_download_url'};
    const run=await bridge.runExec('/usr/bin/python3',['-I',worker],{
      input:JSON.stringify({url,native}),timeoutMs:45000
    });
    if (run.code!==0) return {error:'video_processing_failed'};
    const output=JSON.parse(run.stdout);
    if (output.error) return {error:output.error};
    const jpeg=Buffer.from(output.jpeg,'base64');
    if (jpeg.length<100 || jpeg.readUInt16BE(0)!==0xffd8) throw Error();
    const dir=await fs.mkdtemp(path.join('/tmp','whale-video-'));
    const file=path.join(dir,randomUUID()+'.jpg');
    await fs.writeFile(file,jpeg,{mode:0o600,flag:'wx'});
    const result={image:file,duration:output.duration,frames:6,audio:false};
    sampled.set(turn,result);
    setTimeout(async()=>{
      sampled.delete(turn);
      await fs.unlink(file).catch(()=>{});
      await fs.rmdir(dir).catch(()=>{});
    },300000).unref();
    return result;
  } catch {return {error:'qq_video_unavailable'};}
  finally {running.delete(bridge);}
}
