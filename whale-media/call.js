'use strict';
// Browser owns capture. The socket accepts only the in-memory key and fixed PCM packets.
function createCall({post,token,voice,note,finish,canvas}) {
  const by=id=>document.getElementById(id);
  let ws,ctx,source,node,stream,watch,closed=false,turn=0,last=0,interrupted=0;
  let questions=0;
  let lastMeter=0, switching=false, audioStarted=false;
  const input=by('inputDevice'), submit=by('submitTurn');
  const noise=by('noiseMode'), review=by('reviewTurn'), blank=new ArrayBuffer(1024);
  by('noiseOptions').hidden=false;
  function syncMode(){
    if (ws?.readyState===WebSocket.OPEN && audioStarted) ws.send(noise.checked?'review:on':'review:off');
  }
  noise.onchange=syncMode;
  function decide(action) {
    if (review.hidden || ws?.readyState!==WebSocket.OPEN) return;
    ws.send(action+':'+turn);
    review.hidden=true;
    by('candidate').textContent='';
    note(action==='confirm'?'正在提交…':'已忽略，等待下一句');
  }
  by('confirmTurn').onclick=()=>decide('confirm');
  by('discardTurn').onclick=()=>decide('discard');
  function meter(data) {
    const now=performance.now();
    if (now-lastMeter<80) return;
    lastMeter=now;
    const samples=new Int16Array(data);
    let sum=0;
    for (const sample of samples) sum+=sample*sample;
    const db=Math.round(10*Math.log10(Math.max(1,sum/samples.length)/1073741824));
    by('micLevel').value=db;
    by('levelText').textContent=(db < -75?'静音':db+' dBFS');
  }
  async function microphone(deviceId) {
    const next=await navigator.mediaDevices.getUserMedia({video:false,audio:{
      channelCount:1,echoCancellation:true,noiseSuppression:true,autoGainControl:false,
      ...(deviceId?{deviceId:{exact:deviceId}}:{})}});
    if (closed || document.hidden) {next.getTracks().forEach(t=>t.stop());stop();return;}
    const track=next.getAudioTracks()[0];
    let nextSource;
    try {
      nextSource=ctx.createMediaStreamSource(next);
      if (audioStarted) nextSource.connect(node);
    } catch(e) {next.getTracks().forEach(t=>t.stop());throw e;}
    if (stream) {
      if (!submit.disabled) interrupt();
      source.disconnect();
      stream.getTracks().forEach(t=>{t.onended=null;t.stop();});
    }
    source=nextSource;
    stream=next;
    track.onended=stop;
    const settings=track.getSettings();
    const selected=settings.deviceId||deviceId||'default';
    let devices=[];
    try {devices=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='audioinput' && d.deviceId);} catch {}
    if (closed || stream!==next) return;
    input.replaceChildren(new Option(track.label||'浏览器默认麦克风',selected));
    for (const device of devices) if (device.deviceId!==selected)
      input.add(new Option(device.label||'麦克风 '+(input.length+1),device.deviceId));
    input.value=selected;
    by('micHint').textContent='回声消除'+(settings.echoCancellation===true?'已开':'未确认')+
      ' · 降噪'+(settings.noiseSuppression===true?'已开':'未确认')+' · 请避免立体声混音';
  }
  input.onchange=async()=>{
    if (closed || switching) return;
    switching=input.disabled=true;
    try {await microphone(input.value);}
    catch {
      input.selectedIndex=0;
      by('micHint').textContent='切换失败，继续使用原麦克风。';
    } finally {switching=input.disabled=false;}
  };
  submit.onclick=()=>{
    if (submit.disabled || ws?.readyState!==WebSocket.OPEN) return;
    submit.disabled=true;
    ws.send('submit');
  };
  function close() {
    closed=true;
    clearInterval(watch);
    stream?.getTracks().forEach(t=>t.stop());
    node?.disconnect();
    source?.disconnect();
    ctx?.close().catch(()=>{});
    ws?.close();
    by('callControls').hidden=true;
    by('micPanel').hidden=true;
    by('noiseOptions').hidden=review.hidden=true;
    by('candidate').textContent='';
  }
  const stop=()=>{if (!closed) finish('通话已结束，麦克风已关闭。');};
  function interrupt() {
    if (!review.hidden) return decide('discard');
    interrupted=turn;
    voice.silence();
    if (ws?.readyState===WebSocket.OPEN) ws.send('interrupt');
    note('已打断，等待你说话。');
  }
  function receive(event) {
    if (closed) return;
    last=performance.now();
    const data=JSON.parse(event.data);
    if (data.event==='ready') {
      audioStarted=true;
      syncMode();
      by('micPanel').hidden=false;
      by('callControls').hidden=false;
      note('等待说话 · 检测到人声后自动开始');
      node.port.onmessage=({data})=>{
        if (closed) return;
        if (ws.readyState!==WebSocket.OPEN || ws.bufferedAmount>64000) return stop();
        meter(data);
        ws.send(!review.hidden || (noise.checked && voice.playing()) ? blank : data);
      };
      source.connect(node);
      node.connect(ctx.destination);
      return;
    }
    if (data.turn<turn) return;
    if (data.event==='speech' || data.event==='interrupt') {
      turn=data.turn;
      voice.silence();
      submit.disabled=data.event!=='speech';
      note(data.event==='speech'?'已检测到人声 · 停顿后自动发送':'已打断 · 等待下一句');
    } else if (data.event==='transcribing') {
      voice.sent();
      submit.disabled=true;
      note((data.reason==='pause'?'检测到音量回落 · ':data.reason==='limit'?'已达 15 秒 · ':'')+'正在转写…');
    } else if (data.event==='review') {
      by('candidate').textContent=data.text;
      review.hidden=false;
      note('已暂停收音，请确认或忽略这句。');
      review.scrollIntoView({block:'nearest'});
    } else if (data.event==='discarded') {
      if (data.last) finish('本次转写次数已用完。',false);
      else note('已忽略，等待下一句');
    } else if (data.event==='question') {
      questions++;
      by('replyRoute').textContent='仅网页回复 · 已提交 '+questions+' 轮 · 最多还可提问 '+Math.max(0,6-questions)+' 次';
      by('heard').textContent=(data.photo?'附图 · ':'')+data.text;
      note('正在回答…');
    } else if (data.event==='answer' || data.event==='miss') {
      if (data.event==='answer' && data.turn===interrupted && !data.last) return;
      if (data.last) finish('本次通话已达上限，已停止采集。',false);
      else note(data.event==='miss'?'没听清，请再说一次。':'已回复 · 等待下一句');
      if (data.event==='answer' && data.turn!==interrupted) voice.answer(data.text);
    }
  }
  async function start() {
    if (closed || by('startCall').disabled) return;
    voice.silence();
    by('testSound').hidden=true;
    for (const id of ['startCall','open','again','discard']) by(id).disabled=true;
    note('正在连接，麦克风开启后请留意提示…');
    try {
      ctx=new AudioContext({sampleRate:16000});
      if (!ctx.audioWorklet || ctx.sampleRate!==16000) throw Error();
      const resume=ctx.resume();
      await microphone();
      if (closed || document.hidden) return closed?close():stop();
      await resume;
      await ctx.audioWorklet.addModule('capture.js');
      if (closed) return;
      node=new AudioWorkletNode(ctx,'voice-capture');
      if (!canvas.hidden) {
        const image=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.8));
        if (closed) return;
        if (!image || image.size>=768*1024 || !(await post('attach',image)).ok) throw Error();
        canvas.width=0;
        canvas.hidden=true;
      }
      if (closed) return;
      by('confirm').hidden=by('open').hidden=true;
      by('intro').hidden=false;
      by('hint').textContent='连续通话中';
      const url=new URL('call',location.href);
      url.protocol=url.protocol==='https:'?'wss:':'ws:';
      ws=new WebSocket(url);
      ws.onopen=()=>{if (!closed) ws.send(token());};
      ws.onmessage=receive;
      ws.onclose=ws.onerror=stop;
      last=performance.now();
      watch=setInterval(()=>{if (performance.now()-last>14000) stop();},1000);
    } catch {
      if (!closed) finish('无法开启通话，请检查麦克风权限或改用「鲸 语音」。');
    }
  }
  by('startCall').onclick=start;
  by('interrupt').onclick=interrupt;
  document.addEventListener('visibilitychange',()=>{if(document.hidden) stop();});
  return {close};
}
