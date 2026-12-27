'use strict';
// Microphone buffers live only for the current press. No codec or uploaded files.
function createVoice({post,note,busy}) {
  const by=id=>document.getElementById(id);
  const hold=by('hold'), field=by('question'), synth=window.speechSynthesis;
  let current=null, closed=false, attempts=0, released=0, started=0, generation=0;
  const Context=window.AudioContext || window.webkitAudioContext;
  const Offline=window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const sound=message=>{by('soundState').textContent=message;};
  const localVoice=()=>synth?.getVoices?.().find(v=>v.localService && /^(zh|cmn|yue)(?:-|_|$)/i.test(v.lang));
  let speechTimer, utteranceRef, tested=false, muteUntil=0;
  function inspectSound(){
    if (utteranceRef || tested) return;
    if (!synth || !window.SpeechSynthesisUtterance) sound('浏览器不支持朗读，请换系统浏览器。');
    else sound(localVoice()?'可先测试本机中文声音，不消耗问答次数。':'尚未找到本机中文音色，请检查系统语音包。');
  }
  function enable(available) {
    by('audioCheck').hidden=false;
    inspectSound();
    hold.disabled=!(available && Context && Offline && navigator.mediaDevices?.getUserMedia);
    if (hold.disabled) by('voiceInfo').textContent='语音转写暂不可用，仍可输入文字。';
  }
  function release(r) {
    clearInterval(r.timer);
    r.stream?.getTracks().forEach(track=>track.stop());
    r.node?.disconnect();
    r.source?.disconnect();
    if (r.node) r.node.onaudioprocess=null;
    r.ctx?.close().catch(()=>{});
  }
  function reset(r) {
    if (r!==current) return;
    current=null;
    hold.textContent=attempts>=3?'本次转写已用完':'按住说话 · 最长 15 秒';
    hold.classList.remove('live');
    busy(false);
    field.disabled=false;
    hold.disabled=closed || attempts>=3;
  }
  async function begin(pointer) {
    if (closed || current || hold.disabled) return;
    const r=current={pointer,frames:[],length:0,done:false,abort:new AbortController()};
    field.disabled=true;
    busy(true);
    note('正在请求麦克风权限…');
    try {
      r.ctx=new Context();
      r.rate=r.ctx.sampleRate;
      const resume=r.ctx.resume().catch(()=>{});
      r.stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true},video:false});
      if (r.done || r!==current) return release(r);
      await resume;
      if (r.done || r!==current) return release(r);
      r.source=r.ctx.createMediaStreamSource(r.stream);
      r.node=r.ctx.createScriptProcessor(2048,1,1);
      r.node.onaudioprocess=e=>{
        if (r.done) return;
        const block=e.inputBuffer.getChannelData(0);
        const copy=block.slice(0,Math.min(block.length,15*r.rate-r.length));
        r.frames.push(copy);
        r.length+=copy.length;
        if (r.length>=15*r.rate) end(true);
      };
      r.source.connect(r.node);
      r.node.connect(r.ctx.destination);
      hold.classList.add('live');
      note('正在录音 · 松手转写');
      const t=performance.now();
      r.timer=setInterval(()=>{
        const remaining=15-Math.floor((performance.now()-t)/1000);
        hold.textContent='松手转写 · '+remaining+' 秒';
        if (remaining<=0) end(true);
      },200);
    } catch {
      release(r);
      if (!closed && current===r) {
        reset(r);
        note('麦克风未就绪，请允许权限后再试，或直接输入文字。');
      }
    }
  }
  async function end(upload) {
    const r=current;
    if (!r || r.done) return;
    r.done=true;
    release(r);
    hold.classList.remove('live');
    if (!upload || !r.rate || r.length<r.rate*0.25) {
      reset(r);
      if (!closed) note(upload?'没有录到足够的声音，请重新按住说话。':'本次录音已取消。');
      return;
    }
    released=performance.now();
    note('服务器正在转写，尚未发送问题…');
    hold.textContent='转写中…';
    hold.disabled=true;
    const timer=setTimeout(()=>r.abort.abort(),24000);
    try {
      const size=Math.min(240000,Math.floor(r.length*16000/r.rate));
      const offline=new Offline(1,size,16000);
      const buffer=offline.createBuffer(1,r.length,r.rate);
      const out=buffer.getChannelData(0);
      let at=0;
      for (const block of r.frames) {out.set(block,at);at+=block.length;}
      r.frames=[];
      const src=offline.createBufferSource();
      src.buffer=buffer;
      src.connect(offline.destination);
      src.start();
      const samples=(await offline.startRendering()).getChannelData(0);
      const pcm=new DataView(new ArrayBuffer(samples.length*2));
      for (let i=0;i<samples.length;i++) pcm.setInt16(i*2,Math.round(Math.max(-1,Math.min(1,samples[i]))*32767),true);
      if (closed) return;
      if (r.abort.signal.aborted) throw Error();
      attempts++;
      const response=await post('asr',pcm.buffer,{'Content-Type':'application/octet-stream'},r.abort.signal);
      if (!response.ok) throw Error();
      const data=await response.json();
      if (closed) return;
      if (!data.text) throw Error();
      field.value=data.text;
      note((data.truncated?'仅保留前 160 字，请检查':'请确认转写内容')+' · 转写 '+data.elapsedMs+' ms');
    } catch {
      if (!closed) note('转写未成功，请重试或直接输入文字。');
    } finally {
      clearTimeout(timer);
      reset(r);
    }
  }
  hold.oncontextmenu=e=>e.preventDefault();
  hold.onpointerdown=e=>{
    if (!e.isPrimary || e.button!==0 || current) return;
    e.preventDefault();
    hold.setPointerCapture(e.pointerId);
    begin(e.pointerId);
  };
  hold.onpointerup=e=>{if(current?.pointer===e.pointerId) end(true);};
  hold.onlostpointercapture=hold.onpointercancel=e=>{if(current?.pointer===e.pointerId) end(false);};
  hold.onkeydown=e=>{if ([' ','Enter'].includes(e.key)) {e.preventDefault();if (!e.repeat) begin('keyboard');}};
  hold.onkeyup=e=>{if (current?.pointer==='keyboard' && [' ','Enter'].includes(e.key)) end(true);};
  hold.onblur=()=>{if(current?.pointer==='keyboard') end(false);};
  function silence(){
    generation++;
    if (utteranceRef) muteUntil=performance.now()+500;
    clearTimeout(speechTimer);
    if (utteranceRef) sound('朗读已停止。');
    utteranceRef=null;
    synth?.cancel();
    by('quiet').disabled=true;
    by('play').disabled=false;
  }
  function speak(test=false){
    silence();
    const local=localVoice();
    if (!local || !window.SpeechSynthesisUtterance) {tested=false;inspectSound();return;}
    const id=generation;
    const utterance=utteranceRef=new SpeechSynthesisUtterance(test?'中文声音测试。':by('answer').textContent);
    sound('正在启动本机朗读…');
    utterance.voice=local;
    utterance.lang=local.lang;
    by('quiet').disabled=false;
    by('play').disabled=true;
    utterance.onstart=()=>{
      if (id!==generation) return;
      clearTimeout(speechTimer);
      sound('正在朗读 · '+(local.name||local.lang));
      if (test) return;
      const now=performance.now();
      by('timing').textContent='发送至首声 '+Math.round(now-started)+' ms'+
        (released?' · 松手至首声（含确认）'+Math.round(now-released)+' ms':'');
    };
    utterance.onend=utterance.onerror=e=>{
      if(id!==generation) return;
      muteUntil=performance.now()+500;
      clearTimeout(speechTimer);
      utteranceRef=null;
      tested=true;
      by('quiet').disabled=true;
      by('play').disabled=false;
      sound(e.error?'朗读失败，请手动点朗读或换系统浏览器。':test?'试播结束。若无声，请检查媒体音量和输出设备。':'朗读结束。');
    };
    speechTimer=setTimeout(()=>{
      if (id!==generation) return;
      silence();
      sound('浏览器没有开始播放，请手动点朗读或换系统浏览器。');
    },4500);
    try {synth.speak(utterance);} catch {utterance.onerror({error:true});}
  }
  by('play').onclick=()=>speak();
  by('testSound').onclick=()=>speak(true);
  synth?.addEventListener?.('voiceschanged',inspectSound);
  by('quiet').onclick=silence;
  by('auto').disabled=!synth;
  synth?.getVoices();
  window.addEventListener('blur',()=>{if(current?.stream) end(false);});
  document.addEventListener('visibilitychange',()=>{if(document.hidden){end(false);silence();}});
  window.addEventListener('pagehide',()=>{silence();by('answer').textContent='';by('result').hidden=true;});
  return {
    playing:()=>!!utteranceRef || performance.now()<muteUntil,
    silence,
    enable,
    sent(){started=performance.now();},
    close(){
      closed=true;
      by('testSound').hidden=true;
      if (current) {current.abort.abort();end(false);}
      hold.disabled=true;
      silence();
    },
    answer(text){
      if(!text) return;
      by('answer').textContent=text;
      by('result').hidden=false;
      by('result').scrollIntoView({block:'nearest'});
      if (by('auto').checked && !document.hidden) speak();
    }
  };
}
