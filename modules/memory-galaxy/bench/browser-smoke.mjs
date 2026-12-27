/**
 * 零外部依赖真实无头浏览器冒烟验证脚本（Node 24 内置 http/fetch/WebSocket/CDP）。
 * - 仅监听 127.0.0.1 临时端口，仅提供 modules/memory-galaxy/ 文件，阻止一切外部请求。
 * - 自动探测本机 Edge / Chrome（或使用环境变量 WHALE_BROWSER_EXE）。
 * - 不测量也不报告 FPS，不验证物理触屏手势。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MOD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function findBrowser() {
  const candidates = [
    process.env.WHALE_BROWSER_EXE,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function startStaticServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const rel = urlPath === '/' ? 'demo.html' : urlPath.replace(/^\/+/, '');
      const file = path.resolve(MOD_DIR, rel);
      if (!file.startsWith(MOD_DIR + path.sep) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(file);
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function waitForCdp(debugPort) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find(item => item.type === 'page' && item.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await sleep(150);
  }
  throw new Error('Timed out waiting for headless browser CDP endpoint');
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 1;
  const pending = new Map();
  const errors = [];

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });

  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params?.exceptionDetails?.text || 'Runtime exception');
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      errors.push((msg.params.args || []).map(a => a.value ?? a.description).join(' '));
    }
  });

  function send(method, params = {}) {
    const id = seq++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  return { ready, send, evaluate, errors, close: () => ws.close() };
}

async function run() {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.log('SKIP: 未检测到本机 Edge/Chrome，跳过真实无头浏览器冒烟。');
    return;
  }

  const { server, port } = await startStaticServer();
  const debugPort = 9222 + (process.pid % 500);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmg-smoke-'));
  const proc = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${debugPort}`,
    `http://127.0.0.1:${port}/demo.html`,
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    const wsUrl = await waitForCdp(debugPort);
    cdp = createCdpClient(wsUrl);
    await cdp.ready;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // 等待页面加载与模块挂载完成（重试容忍导航瞬间 execution context 销毁）
    const mountDeadline = Date.now() + 8000;
    let mounted = false;
    while (Date.now() < mountDeadline && !mounted) {
      try {
        mounted = await cdp.evaluate(`Boolean(document.querySelector('.wmg-root canvas'))`);
      } catch {}
      if (!mounted) await sleep(120);
    }
    assert.equal(mounted, true, 'demo.html 挂载超时');

    for (const vp of [{ width: 1440, height: 860 }, { width: 390, height: 860 }]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.width < 500,
      });
      await sleep(120);
      const check = await cdp.evaluate(`(() => {
        const root = document.querySelector('.wmg-root');
        const canvas = root.querySelector('canvas');
        const ctx = canvas.getContext('2d');
        const px = ctx.getImageData(0, 0, Math.min(200, canvas.width), Math.min(200, canvas.height)).data;
        let nonZero = 0;
        for (let i = 3; i < px.length; i += 16) if (px[i] > 0) nonZero++;
        return {
          layout: root.getAttribute('data-layout'),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          canvasW: canvas.width,
          canvasH: canvas.height,
          nonZero,
          note: root.querySelector('[data-role="timeline-note"]')?.textContent || '',
          zeroBanner: !root.querySelector('[data-role="zero-hits-banner"]')?.classList.contains('wmg-hidden'),
        };
      })()`);

      assert.equal(check.overflow, 0, `视口 ${vp.width} 存在横向溢出: ${check.overflow}`);
      assert.ok(check.canvasW > 0 && check.canvasH > 0, `视口 ${vp.width} Canvas 尺寸异常`);
      assert.ok(check.nonZero > 0, `视口 ${vp.width} Canvas 未绘制像素`);
      assert.match(check.note, /按现有记录回看/);
      assert.equal(check.zeroBanner, true, '生产全零预设应展示零值提示');
      console.log(`browser-smoke ${vp.width}x${vp.height}: layout=${check.layout}, overflow=${check.overflow}, canvas=${check.canvasW}x${check.canvasH}`);
    }

    // 在 1440px 下验证交互：指标切换、人物定位、时间轴播放暂停、搜索/重置、切换所有预设与销毁
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 860, deviceScaleFactor: 1, mobile: false });
    await sleep(80);
    const interactions = await cdp.evaluate(`(async () => {
      const root = document.querySelector('.wmg-root');
      const degreeBtn = root.querySelector('[data-metric="degree"]');
      degreeBtn.click();
      const degreeActive = degreeBtn.getAttribute('aria-pressed') === 'true';
      const legendText = root.querySelector('[data-role="legend"]').textContent;

      const picker = root.querySelector('[data-role="person-picker"]');
      picker.value = 'p1';
      picker.dispatchEvent(new Event('change'));
      const selectedTitle = root.querySelector('[data-role="detail-title"]')?.textContent || '';
      const hasAnonNote = Boolean(root.querySelector('[data-role="anonymous-member-note"]'));

      const playBtn = root.querySelector('[data-role="timeline-play"]');
      playBtn.click();
      const playingLabel = playBtn.textContent;
      playBtn.click();
      const pausedLabel = playBtn.textContent;

      const presetSel = document.getElementById('preset');
      const presetResults = [];
      for (const val of ['three', 'edge', 'empty', 'large', 'groupZero']) {
        presetSel.value = val;
        presetSel.dispatchEvent(new Event('change'));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        presetResults.push({ val, overflow: document.documentElement.scrollWidth - window.innerWidth });
      }

      document.getElementById('destroy').click();
      const afterDestroyCount = document.querySelectorAll('.wmg-root').length;

      return { degreeActive, legendText, selectedTitle, hasAnonNote, playingLabel, pausedLabel, presetResults, afterDestroyCount };
    })()`);

    assert.equal(interactions.degreeActive, true);
    assert.match(interactions.legendText, /非亲密度/);
    assert.equal(interactions.selectedTitle, '成员 1');
    assert.equal(interactions.hasAnonNote, true);
    assert.equal(interactions.playingLabel, '暂停');
    assert.equal(interactions.pausedLabel, '播放新增');
    assert.equal(interactions.afterDestroyCount, 0);
    for (const p of interactions.presetResults) {
      assert.equal(p.overflow, 0, `预设 ${p.val} 出现横向溢出: ${p.overflow}`);
    }
    assert.deepEqual(cdp.errors, [], `浏览器控制台或异常报错: ${cdp.errors.join('; ')}`);
    console.log('browser-smoke interactions & all presets passed (0 page errors).');
    console.log('说明: 未验证真实物理触屏双指手势，未测量且不报告 FPS。');
  } finally {
    if (cdp) cdp.close();
    try { proc.kill(); } catch {}
    await new Promise(r => server.close(r));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

run().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
