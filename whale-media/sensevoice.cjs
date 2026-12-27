// Short-lived CPU worker. Receives only signed 16-bit mono PCM, never paths from clients.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
const asr = require(path.join(dir,'node_modules/sherpa-onnx-node'));
const pcm = fs.readFileSync(0);
if (pcm.length < 8000 || pcm.length > 480000 || pcm.length%2) process.exit(2);
const samples = new Float32Array(pcm.length/2);
for (let i=0; i<samples.length; i++) samples[i]=pcm.readInt16LE(i*2)/32768;
const recognizer = new asr.OfflineRecognizer({
  featConfig:{sampleRate:16000,featureDim:80},
  modelConfig:{
    senseVoice:{model:path.join(dir,'model.int8.onnx'),language:'auto',useInverseTextNormalization:1},
    tokens:path.join(dir,'tokens.txt'),provider:'cpu',numThreads:2,debug:0
  },
  decodingMethod:'greedy_search'
});
const stream=recognizer.createStream();
stream.acceptWaveform({sampleRate:16000,samples});
recognizer.decode(stream);
const transcript=recognizer.getResult(stream).text.replace(/<\|[^|]*\|>/g,'').trim();
process.stdout.write(JSON.stringify({text:transcript}));
