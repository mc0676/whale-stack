class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm=new DataView(new ArrayBuffer(1024));
    this.pos=0;
  }
  process(inputs) {
    const samples=inputs[0]?.[0];
    if (samples) for (const v of samples) {
      this.pcm.setInt16(this.pos,Math.round(Math.max(-1,Math.min(1,v))*32767),true);
      this.pos+=2;
      if (this.pos===1024) {
        this.port.postMessage(this.pcm.buffer,[this.pcm.buffer]);
        this.pcm=new DataView(new ArrayBuffer(1024));
        this.pos=0;
      }
    }
    return true;
  }
}
registerProcessor('voice-capture',VoiceCapture);
