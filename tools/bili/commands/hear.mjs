// 「听」—— Linux/跨平台本地语音转写：ffmpeg 抽 16kHz 单声道音轨 + sherpa-onnx (SenseVoice-Small int8 + Silero VAD)
//
// 用法: node hear.mjs <BV号> [--file <本地音视频>] [--max-sec 900] [--print N] [--force] [--keep] [--json]
// 产出: ~/.dsh/shots/subs/<BV>-asr.txt（[mm:ss] 逐行时间戳文本），用完自动删临时音频。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { config } from '../lib/config.mjs';
import { requireFfmpeg } from '../lib/ffmpeg.mjs';
import { collectMediaCandidates, downloadWithFallback } from '../lib/media-fetch.mjs';

const HOME = process.env.USERPROFILE || process.env.HOME || '.';
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const ASR_DIR = process.env.WHALE_ASR_DIR || path.join(DSH_HOME, 'asr');

const argv = process.argv.slice(2);
const opt = {};
const VALUE_FLAGS = new Set(['file', 'max-sec', 'print', 'language', 'threads']);
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    if (VALUE_FLAGS.has(k) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      opt[k] = argv[++i];
    } else {
      opt[k] = true;
    }
  }
}

const bvid = argv.find((a) => /^BV[0-9A-Za-z]{10}$/.test(a));
if (!bvid) {
  console.error('用法: node hear.mjs <BV> [--file <path>] [--max-sec 900] [--print N] [--force] [--keep] [--json]');
  process.exit(2);
}

const FFMPEG = (() => {
  try { return requireFfmpeg(); }
  catch (e) { console.error(String(e.message)); process.exit(2); }
})();

// 降优先级：绝不抢 QQ 网关与 DSH 主进程的 CPU
try { os.setPriority(0, 10); } catch { /* ignore */ }

if (!opt.force && os.platform() === 'linux') {
  try {
    const load1m = Number(fs.readFileSync('/proc/loadavg', 'utf8').split(/\s+/)[0]);
    const cpus = Math.max(1, os.cpus().length);
    if (Number.isFinite(load1m) && load1m > Math.max(3.5, cpus * 0.9)) {
      console.log(`[hear] 服务器负载偏高（1m load=${load1m.toFixed(2)}）—— 跳过本次听写（--force 可强跑）`);
      process.exit(0);
    }
  } catch { /* ignore */ }
}

const require = createRequire(import.meta.url);
const sherpaPath = path.join(ASR_DIR, 'node_modules', 'sherpa-onnx-node');
if (!fs.existsSync(sherpaPath)) {
  console.error(`✗ 找不到 sherpa-onnx-node（期望路径: ${sherpaPath}）`);
  process.exit(3);
}

const modelPath = path.join(ASR_DIR, 'models', 'sense-voice', 'model.int8.onnx');
const tokensPath = path.join(ASR_DIR, 'models', 'sense-voice', 'tokens.txt');
const vadPath = path.join(ASR_DIR, 'models', 'silero_vad.onnx');
if (!fs.existsSync(modelPath) || !fs.existsSync(tokensPath)) {
  console.error(`✗ 找不到 SenseVoice 模型文件（期望路径: ${path.dirname(modelPath)}）`);
  process.exit(3);
}

const sherpa = require(sherpaPath);
const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const cred = JSON.parse(fs.readFileSync(path.join(HOME, '.bili-ai', 'credentials.json'), 'utf8'));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const H = { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}` };

const view = await (await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { headers: H })).json();
if (view.code !== 0) {
  console.error(`view 失败 code=${view.code} ${view.message}`);
  process.exit(4);
}
const { cid, title, duration } = view.data;
console.log(`标题: ${title}   时长: ${duration}s`);

const maxSec = Math.max(30, Number(opt['max-sec'] ?? (Number(config().asr?.maxMinutes ?? 15) * 60)));
if (!opt.force && duration > maxSec * 2) {
  console.log(`[hear] 视频 ${(duration / 60).toFixed(1)} 分钟较长，将只截取前 ${(maxSec / 60).toFixed(0)} 分钟转写`);
}

const subDir = path.join(DSH_HOME, 'shots', 'subs');
const tmpDir = path.join(DSH_HOME, 'shots', 'video');
fs.mkdirSync(subDir, { recursive: true });
fs.mkdirSync(tmpDir, { recursive: true });

const stamp = Date.now();
const localFile = opt.file ? String(opt.file) : '';
const tempMedia = localFile || path.join(tmpDir, `.hear-${bvid}-${stamp}.m4a`);
const tempWav = path.join(tmpDir, `.hear-${bvid}-${stamp}.wav`);

try {
  if (!localFile) {
    // 优先取 DASH 纯音轨（体积仅为视频的 ~10%），按可靠 CDN 排序并自动回退；全失败再回退 mp4 直链
    const dlHeaders = { 'user-agent': UA, referer: 'https://www.bilibili.com/', range: 'bytes=0-' };
    const dashRes = await (await fetch(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=64&fnval=16&platform=pc`, { headers: H })).json();
    const audios = [...(dashRes?.data?.dash?.audio ?? [])].sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0));
    const dashCandidates = collectMediaCandidates(audios);

    let dl = null;
    if (dashCandidates.length) {
      try {
        dl = await downloadWithFallback(dashCandidates, tempMedia, { headers: dlHeaders, timeoutMs: 45_000, maxAttemptsPerUrl: 2 });
      } catch (e) {
        console.warn(`[hear] DASH 音轨拉取失败，尝试回退 MP4 直链：${e.message}`);
      }
    }
    if (!dl) {
      const mp4Res = await (await fetch(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=32&fnval=1&platform=pc`, { headers: H })).json();
      const mp4Candidates = collectMediaCandidates(mp4Res?.data?.durl ?? []);
      if (!mp4Candidates.length) {
        console.error('✗ 没拿到可用的 B 站音视频公网流地址');
        process.exit(5);
      }
      dl = await downloadWithFallback(mp4Candidates, tempMedia, { headers: dlHeaders, timeoutMs: 60_000, maxAttemptsPerUrl: 2 });
    }
    console.log(`已拉取音轨: ${(dl.bytes / 1048576).toFixed(2)} MB（来源 ${dl.host}）`);
  } else if (!fs.existsSync(localFile)) {
    console.error(`✗ 本地文件不存在: ${localFile}`);
    process.exit(2);
  }

  execFileSync(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', tempMedia,
    '-t', String(maxSec),
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    tempWav,
  ], { stdio: 'inherit' });

  const wave = sherpa.readWave(tempWav);
  const sampleRate = wave.sampleRate || 16000;
  const threads = Math.max(1, Math.min(4, Number(opt.threads ?? 2) || 2));
  const language = String(opt.language ?? 'auto');

  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate, featureDim: 80 },
    modelConfig: {
      senseVoice: {
        model: modelPath,
        language,
        useInverseTextNormalization: 1,
      },
      tokens: tokensPath,
      numThreads: threads,
      provider: 'cpu',
      debug: 0,
    },
  });

  const t0 = Date.now();
  const lines = [];

  if (fs.existsSync(vadPath)) {
    const windowSize = 512;
    const vad = new sherpa.Vad({
      sileroVad: {
        model: vadPath,
        threshold: 0.45,
        minSilenceDuration: 0.45,
        minSpeechDuration: 0.25,
        maxSpeechDuration: 18,
        windowSize,
      },
      sampleRate,
      numThreads: 1,
      provider: 'cpu',
      debug: 0,
    }, 60);

    const buf = new sherpa.CircularBuffer(Math.max(sampleRate * 30, wave.samples.length + windowSize));
    buf.push(wave.samples);
    while (buf.size() >= windowSize) {
      const chunk = buf.get(buf.head(), windowSize, false);
      buf.pop(windowSize);
      vad.acceptWaveform(chunk);
    }
    vad.flush();

    while (!vad.isEmpty()) {
      const seg = vad.front(false);
      vad.pop();
      const startSec = Number(seg.start || 0) / sampleRate;
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate, samples: seg.samples });
      recognizer.decode(stream);
      const res = recognizer.getResult(stream);
      const text = String(res?.text || '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(`[${fmt(startSec)}] ${text}`);
    }
  } else {
    // 兜底：无 VAD 模型时按 18 秒固定切片转写
    const step = sampleRate * 18;
    for (let off = 0; off < wave.samples.length; off += step) {
      const slice = wave.samples.subarray(off, Math.min(wave.samples.length, off + step));
      if (slice.length < sampleRate * 0.4) break;
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate, samples: slice });
      recognizer.decode(stream);
      const res = recognizer.getResult(stream);
      const text = String(res?.text || '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(`[${fmt(off / sampleRate)}] ${text}`);
    }
  }

  const outTxt = path.join(subDir, `${bvid}-asr.txt`);
  fs.writeFileSync(outTxt, lines.join('\n') + (lines.length ? '\n' : ''));
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n本地转写完成（SenseVoice-Small · ${lines.length} 行 · 耗时 ${elapsed}s）→ ${outTxt}`);
  const printLimit = opt['no-print'] ? 0 : Number(opt.print ?? 30);
  for (const l of lines.slice(0, printLimit)) console.log('  ' + l);
  if (opt.json) console.log('HEAR_JSON=' + JSON.stringify({ bvid, outTxt, lines }));
} finally {
  if (!localFile && !opt.keep) {
    try { fs.unlinkSync(tempMedia); } catch { /* ignore */ }
  }
  try { fs.unlinkSync(tempWav); } catch { /* ignore */ }
}
