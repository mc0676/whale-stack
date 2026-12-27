'use strict';
const el = id => document.getElementById(id);
const video = document.querySelector('video'), canvas = document.querySelector('canvas');
const ctx = canvas.getContext('2d', {alpha:false});
let key = location.hash.slice(1), ended = false, front = false, drag, interval, claimed = false;
const voiceFirst = new URLSearchParams(location.search).has('voice');
let listening=false, sending=false;
let call;
history.replaceState(null, '', location.pathname);
const note = text => el('status').textContent = text;
function post(action, body, headers={},signal) {
  return fetch(action, {method:'POST', credentials:'omit', referrerPolicy:'no-referrer',
    headers:{Authorization:'Bearer '+key, ...headers}, body, signal, keepalive:action==='stop'});
}
const voice=createVoice({post,note,busy(value){
  listening=value;
  for (const id of ['send','again','discard','open']) el(id).disabled=value || ended || !!drag;
}});
function compose(photo) {
  el('confirm').hidden=false;
  el('photoTools').hidden=!photo;
  el('send').textContent=photo?'确认发送照片和问题':'确认发送问题';
  el('question').placeholder=photo?'描述一下你看到的画面':'按住说话或输入文字';
}
function release() {
  video.srcObject?.getTracks().forEach(t => t.stop());
  video.srcObject = null;
  video.hidden = true;
  el('flip').hidden = el('snap').hidden = true;
}
function finish(message, revoke=true) {
  if (ended) return;
  ended = true;
  call?.close();
  voice.close();
  release();
  clearInterval(interval);
  canvas.width = 0;
  canvas.hidden = el('confirm').hidden = el('open').hidden = true;
  el('question').value = el('clock').textContent = '';
  el('intro').hidden = false;
  el('replyRoute').textContent='本次连接已结束';
  el('hint').textContent = '共享已结束';
  el('stop').disabled = true;
  note(message);
  if (claimed && revoke) post('stop').catch(()=>{});
  key = '';
}
async function preview() {
  if (ended || listening || sending || drag) return;
  release();
  drag = null;
  canvas.width = 0;
  canvas.hidden = el('confirm').hidden = el('open').hidden = true;
  note('正在打开镜头…');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video:{facingMode:{ideal:front?'user':'environment'},width:{ideal:1280}},audio:false
    });
    if (ended) {stream.getTracks().forEach(t=>t.stop());return;}
    video.srcObject = stream;
    await video.play();
    if (ended) return;
    el('intro').hidden = true;
    video.hidden = el('flip').hidden = el('snap').hidden = false;
    note('仅本机预览 · 未上传');
  } catch {
    release();
    if (ended) return;
    el('open').hidden = el('intro').hidden = false;
    compose(false);
    note('无法打开镜头。请在系统浏览器中打开新链接，允许使用相机后重试。');
  }
}
el('open').onclick = el('again').onclick = preview;
el('discard').onclick = () => {
  if (drag || listening || sending) return;
  canvas.width=0;
  canvas.hidden=true;
  el('intro').hidden=el('open').hidden=false;
  compose(false);
  note('已移除照片。');
};
el('flip').onclick = () => { front=!front; preview(); };
el('stop').onclick = () => finish('共享已结束。');
window.addEventListener('pagehide',()=>finish('共享已结束。'));
// An invitation opened in the same tab can be a fragment-only navigation.
// Release the old devices before starting from a fresh page with the new ticket.
window.addEventListener('hashchange',()=>{
  if (!/^#[\w-]{43}$/.test(location.hash)) return;
  finish('正在切换到新的连接…');
  location.reload();
});
el('snap').onclick = () => {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h) return;
  const scale = Math.min(1,1280/Math.max(w,h));
  canvas.width = Math.round(w*scale);
  canvas.height = Math.round(h*scale);
  ctx.drawImage(video,0,0,canvas.width,canvas.height);
  release();
  canvas.hidden = false;
  compose(true);
  note('检查照片，遮住不想分享的部分。');
};
function point(e) {
  const r=canvas.getBoundingClientRect();
  return [(e.clientX-r.left)*canvas.width/r.width,(e.clientY-r.top)*canvas.height/r.height];
}
canvas.onpointerdown = e => {
  if (drag || el('send').disabled) return;
  canvas.setPointerCapture(e.pointerId);
  drag = [...point(e),e.pointerId];
  el('send').disabled = true;
};
function mask(e) {
  if (!drag || e.pointerId!==drag[2]) return;
  const [x,y]=point(e);
  ctx.fillStyle='#000';
  ctx.fillRect(Math.min(x,drag[0])-3,Math.min(y,drag[1])-3,Math.abs(x-drag[0])+6,Math.abs(y-drag[1])+6);
}
canvas.onpointermove = mask;
canvas.onpointerup = canvas.onpointercancel = e => {
  if (drag && e.pointerId===drag[2]) {mask(e);drag=null;el('send').disabled=listening;}
};
canvas.onlostpointercapture = () => {
  drag=null;
  el('send').disabled=ended || listening || sending;
};
el('send').onclick = async () => {
  if (ended || drag || listening || sending) return;
  const photo=!canvas.hidden, text=el('question').value.trim();
  if (!photo && !text) return note('请先说话或输入问题。');
  sending=true;
  voice.sent();
  const buttons=['send','again','open','discard','hold','question'].map(el);
  const previous=buttons.map(b=>b.disabled);
  buttons.forEach(b=>b.disabled=true);
  note('正在回答，答案会发到 QQ 私聊…');
  try {
    const blob = photo?await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.8)):null;
    if (ended) return;
    if (photo && (!blob || blob.size >= 768*1024)) {
      sending=false;
      buttons.forEach((b,i)=>b.disabled=previous[i]);
      return note('图片过大，请重拍。');
    }
    const question = btoa(String.fromCharCode(...new TextEncoder().encode(text)));
    const res = photo?await post('frame',blob,{'X-Question':question}):await post('ask',text,{'Content-Type':'text/plain;charset=UTF-8'});
    if (!res.ok) throw Error();
    const result=await res.json();
    if (ended) return;
    finish('已发到主人 QQ 私聊。',false);
    voice.answer(result.answer);
  } catch {finish('未确认发送，请查看 QQ，必要时重新申请链接。');}
};
async function start() {
  try {
    if (!/^[\w-]{43}$/.test(key)) throw Error();
    const response = await post('claim');
    if (!response.ok || ended) throw Error();
    const grant = await response.json();
    if (ended) return;
    key = grant.key;
    claimed = true;
    voice.enable(grant.asr);
    compose(false);
    el('replyRoute').textContent='单次问答 · 确认发送后，回复发回 QQ 私聊并显示在这里';
    if (grant.live) {
      el('replyRoute').textContent='连续通话 · 仅网页回复，不发 QQ · 最多 6 轮 · 打断会停止当前回复';
      el('single').hidden=el('singleNote').hidden=el('send').hidden=true;
      el('callConsent').hidden=el('startCall').hidden=false;
      el('auto').checked=!el('auto').disabled;
      el('hint').textContent='连续通话 · 可先拍照';
      call=createCall({post,token:()=>key,voice,note,finish,canvas});
    }
    if (voiceFirst) el('intro').parentElement.style.minHeight='110px';
    const until = Date.now()+grant.seconds*1000;
    function tick(){
      const s=Math.ceil((until-Date.now())/1000);
      if (s<=0) return finish('链接已过期。');
      el('clock').textContent=Math.floor(s/60)+' 分 '+s%60+' 秒';
    }
    let checks=0;
    interval=setInterval(async()=>{
      tick();
      if (ended || ++checks%4 || sending) return;
      try {
        const r=await post('status');
        if (!r.ok && !sending) finish('共享已撤销。',false);
      } catch { if (!sending) finish('连接中断，已停止预览。'); }
    },500);
    el('stop').disabled=el('open').disabled=false;
    note(call?'麦克风未开启 · 5 分钟内有效':voiceFirst?'按住说话，松手后可编辑':'主人私聊已连接 · 可先拍照或直接提问');
    tick();
  } catch {finish('链接无效、已使用或已过期。请在 QQ 私聊发送「鲸 相机」。',false);}
}
start();
