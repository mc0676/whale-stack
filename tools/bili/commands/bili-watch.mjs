// 真"看"视频：场景切换 + 弹幕高能点抽单帧 → 并发 DeepSeek 识图（带 [mm:ss] 时间戳）→ 可选兼容九宫格
//
// 用法: node bili-watch.mjs <BV号> [列x行|帧数，默认 3x3] [outDir]
//         [--vision] [--sheet] [--uniform] [--hotspots "12,45,98"]
//         [--file <本地mp4>] [--concurrency 5] [--keep] [--json]
//
// 依赖：ffmpeg（见 lib/ffmpeg.mjs）；视觉接口读取 DEEPSEEK_API_KEY / ~/.dsh/dsh.env / ~/.modlens/config.json
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { requireFfmpeg } from '../lib/ffmpeg.mjs';
import { collectMediaCandidates, downloadWithFallback } from '../lib/media-fetch.mjs';

const HOME = process.env.USERPROFILE || process.env.HOME || '.';
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const FFMPEG = (() => {
  try { return requireFfmpeg(); }
  catch (e) { console.error(String(e.message)); process.exit(2); }
})();

const argv = process.argv.slice(2);
const pos = [];
const opt = {};
const VALUE_FLAGS = new Set(['hotspots', 'file', 'concurrency']);
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    if (VALUE_FLAGS.has(k) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      opt[k] = argv[++i];
    } else {
      opt[k] = true;
    }
  } else {
    pos.push(a);
  }
}

const bvid = pos.find((a) => /^BV[0-9A-Za-z]{10}$/.test(a));
if (!bvid) {
  console.error('用法: node bili-watch.mjs <BV号> [3x3|4x4|帧数] [outDir] [--vision] [--sheet] [--hotspots "12,45"] [--keep]');
  process.exit(2);
}

const gridArg = (pos.find((a) => a !== bvid && (/^\d+x\d+$/i.test(a) || /^\d+$/.test(a))) ?? '3x3').toLowerCase();
const [cols, rows] = gridArg.includes('x')
  ? gridArg.split('x').map(Number)
  : [Math.ceil(Math.sqrt(Number(gridArg))), Math.ceil(Number(gridArg) / Math.ceil(Math.sqrt(Number(gridArg))))];
const N = gridArg.includes('x') ? cols * rows : Math.max(1, Math.min(25, Number(gridArg)));
if (!N || !cols || !rows) {
  console.error('格子格式应是 3x3 或正整数，例如 9');
  process.exit(2);
}

const outDir = pos.find((a) => a !== bvid && a !== gridArg) ?? path.join(DSH_HOME, 'shots', 'video');
const wantSheet = Boolean(opt.sheet);
const wantJson = Boolean(opt.json);
const keepVideo = Boolean(opt.keep);
const concurrency = Math.max(1, Math.min(8, Number(opt.concurrency ?? 5) || 5));

function loadDeepSeekKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  for (const envPath of [path.join(DSH_HOME, 'dsh.env'), path.join(HOME, '.dsh', 'dsh.env')]) {
    try {
      const txt = fs.readFileSync(envPath, 'utf8');
      for (const line of txt.split(/\r?\n/)) {
        if (line.startsWith('DEEPSEEK_API_KEY=')) {
          return line.slice('DEEPSEEK_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
        }
      }
    } catch { /* ignore */ }
  }
  try {
    const ml = JSON.parse(fs.readFileSync(path.join(HOME, '.modlens', 'config.json'), 'utf8'));
    if (ml?.providers?.deepseek?.apiKey) return String(ml.providers.deepseek.apiKey).trim();
  } catch { /* ignore */ }
  return '';
}

const dsKey = loadDeepSeekKey();
const useVision = Boolean(opt.vision) || (!wantSheet && Boolean(dsKey));

const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtFile = (s) => fmt(s).replace(':', '-');

const cred = JSON.parse(fs.readFileSync(path.join(HOME, '.bili-ai', 'credentials.json'), 'utf8'));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const H = { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; buvid3=${cred.buvid3}` };

const view = await (await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { headers: H })).json();
if (view.code !== 0) {
  console.error(`view 失败 code=${view.code} ${view.message}`);
  process.exit(3);
}
const { cid, title, duration, owner } = { ...view.data, owner: view.data.owner?.name };
console.log(`标题: ${title}`);
console.log(`UP: ${owner}   时长: ${duration}s   cid=${cid}`);

fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const localInput = opt.file ? String(opt.file) : '';
const mp4 = localInput || path.join(outDir, `${bvid}-${stamp}.mp4`);
const downloadedSelf = !localInput;
const tmp = path.join(outDir, `.frames-${stamp}`);

function sceneTimes(file, th) {
  try {
    const out = execFileSync(FFMPEG, ['-hide_banner', '-i', file, '-vf',
      `select='gt(scene,${th})',metadata=print:file=-`, '-an', '-f', 'null', '-'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
    const ts = [...out.matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1]));
    return [...new Set(ts)].filter((t) => t > 0.2 && t < Math.max(1, duration - 0.3));
  } catch { return []; }
}

async function describeFrame(framePath, tsSec) {
  const b64 = fs.readFileSync(framePath).toString('base64');
  const ask = [
    `这是B站视频《${title}》在 ${fmt(tsSec)} 处的单帧截图。`,
    '请严格只输出一行中文：画面：<15~35字概括主体动作/场景>｜文字：<图中可见的关键硬字幕/标题/界面文字，无则写无>',
  ].join('\n');

  let lastErr = '';
  for (let attempt = 0; attempt <= 1; attempt += 1) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25_000);
      const r = await fetch('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + dsKey },
        signal: controller.signal,
        body: JSON.stringify({
          model: 'deepseek-flash',
          thinking: { type: 'disabled' },
          max_tokens: 180,
          temperature: 0.1,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: ask },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
            ],
          }],
        }),
      });
      clearTimeout(timer);
      const j = await r.json();
      if (!r.ok) {
        lastErr = `HTTP ${r.status}: ${JSON.stringify(j.error || j).slice(0, 120)}`;
        continue;
      }
      const text = String(j.choices?.[0]?.message?.content || '').replace(/\s+/g, ' ').trim();
      if (text) return { ok: true, ts: tsSec, line: `[${fmt(tsSec)}] ${text}` };
      lastErr = 'empty response';
    } catch (e) {
      lastErr = e.message || String(e);
    }
  }
  return { ok: false, ts: tsSec, line: `[${fmt(tsSec)}] （识图失败: ${lastErr.slice(0, 60)}）` };
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  async function nextWorker() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await worker(items[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => nextWorker()));
  return results;
}

try {
  if (downloadedSelf) {
    // platform=pc + qn=80 可拿到 720p 普通 mp4 直链（优先标准 bilivideo.com 备用链，自动规避 PCDN 断流）
    const p = await (await fetch(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=80&fnval=1&platform=pc&high_quality=1`, { headers: H })).json();
    const candidates = collectMediaCandidates(p.data?.durl ?? []);
    if (!candidates.length) {
      console.error(`没拿到可用直链（code=${p.code}）——有些视频要登录或只有 dash 流`);
      process.exit(4);
    }
    const QN = { 16: '360P', 32: '480P', 64: '720P', 80: '1080P' };
    console.log(`实际画质: ${QN[p.data.quality] ?? p.data.quality}`);
    const dl = await downloadWithFallback(candidates, mp4, {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', range: 'bytes=0-' },
      timeoutMs: 90_000,
      maxAttemptsPerUrl: 2,
    });
    console.log(`已下载: ${mp4}  (${(dl.bytes / 1024 / 1024).toFixed(2)} MB，来源 ${dl.host})`);
  } else if (!fs.existsSync(mp4)) {
    console.error(`本地文件不存在: ${mp4}`);
    process.exit(2);
  }

  const hotspots = String(opt.hotspots || '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0 && n < Math.max(1, duration - 0.3));

  const uniform = Array.from({ length: N }, (_, i) => ((i + 0.5) * Math.max(1, duration)) / N);
  let times = uniform;
  let how = `等间隔（每 ${(duration / N).toFixed(1)} 秒一帧）`;

  if (!opt.uniform) {
    let st = [];
    let used = 0.3;
    for (const th of [0.3, 0.15, 0.08]) {
      used = th;
      st = sceneTimes(mp4, th);
      if (st.length >= N) break;
    }

    const half = Math.max(1.5, duration / N / 2);
    let snapped = 0;
    let hotHits = 0;
    times = uniform.map((u) => {
      const nearHot = hotspots.filter((h) => Math.abs(h - u) <= half);
      if (nearHot.length) {
        hotHits += 1;
        // 优先落在弹幕高能点附近有画面切换的那一帧
        const targetHot = nearHot[0];
        const sceneNearHot = st.filter((s) => Math.abs(s - targetHot) <= 3);
        if (sceneNearHot.length) {
          return sceneNearHot.reduce((b, s) => (Math.abs(s - targetHot) < Math.abs(b - targetHot) ? s : b), sceneNearHot[0]);
        }
        return targetHot;
      }
      const near = st.filter((s) => Math.abs(s - u) <= half);
      if (!near.length) return u;
      snapped += 1;
      return near.reduce((b, s) => (Math.abs(s - u) < Math.abs(b - u) ? s : b), near[0]);
    });

    // 合并过近的重复时间戳（< 2.0s），保证覆盖整段视频
    times.sort((a, b) => a - b);
    const deduped = [];
    for (const t of times) {
      if (!deduped.length || t - deduped[deduped.length - 1] >= 2.0 || duration < N * 2.5) {
        deduped.push(t);
      }
    }
    times = deduped;
    how = `等间隔骨架 + 场景切换吸附（阈值 ${used} 检出 ${st.length} 处，吸附 ${snapped} 帧${hotHits ? `，高能点 ${hotHits} 帧` : ''}）`;
  }

  console.log(`取帧方式: ${how}`);
  console.log(`时间点  : ${times.map((t, i) => `${i + 1}=${fmt(t)}`).join('  ')}`);

  fs.mkdirSync(tmp, { recursive: true });
  const frameFiles = [];

  times.forEach((t, i) => {
    const outFrame = path.join(tmp, `f${String(i).padStart(2, '0')}_${fmtFile(t)}.jpg`);
    execFileSync(FFMPEG, [
      '-y', '-loglevel', 'error', '-ss', t.toFixed(2), '-i', mp4,
      '-vf', "scale='min(960,iw)':-2", '-q:v', '4', '-frames:v', '1', outFrame,
    ], { stdio: 'inherit' });
    if (fs.existsSync(outFrame)) frameFiles.push({ ts: t, file: outFrame });
  });

  if (!frameFiles.length) throw new Error('没有抽到任何有效帧');

  if (wantSheet) {
    const sheet = path.join(outDir, `${bvid}-${stamp}-${cols}x${rows}.jpg`);
    // 用有序数字文件确保 ffmpeg glob/sequence 拼接
    frameFiles.forEach((f, idx) => {
      fs.copyFileSync(f.file, path.join(tmp, `s${String(idx).padStart(2, '0')}.jpg`));
    });
    execFileSync(FFMPEG, [
      '-y', '-loglevel', 'error', '-i', path.join(tmp, 's%02d.jpg'),
      '-vf', `scale=480:-1,tile=${cols}x${rows}`, '-frames:v', '1', sheet,
    ], { stdio: 'inherit' });
    if (fs.existsSync(sheet)) console.log(`SHEET: ${sheet}`);
  }

  let storyboard = [];
  if (useVision && dsKey) {
    const t0 = Date.now();
    storyboard = await runPool(frameFiles, concurrency, (item) => describeFrame(item.file, item.ts));
    const sbFile = path.join(outDir, `${bvid}-storyboard.txt`);
    const lines = storyboard.map((x) => x.line);
    fs.writeFileSync(sbFile, lines.join('\n') + '\n');
    console.log(`\nSTORYBOARD: ${sbFile}（${frameFiles.length} 帧，并发 ${concurrency} 路耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s）`);
    for (const l of lines) console.log('  ' + l);
  } else if (!wantSheet) {
    console.log('（未检测到 DEEPSEEK_API_KEY，改用 --sheet 可输出九宫格）');
  }

  if (wantJson) {
    console.log('WATCH_JSON=' + JSON.stringify({
      bvid, title, duration, times,
      storyboard: storyboard.map((x) => ({ ts: x.ts, ok: x.ok, text: x.line })),
    }));
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  try { fs.rmSync(`${mp4}.part`, { force: true }); } catch { /* ignore */ }
  if (downloadedSelf && !keepVideo) {
    try { fs.unlinkSync(mp4); } catch { /* ignore */ }
  }
}
