/**
 * Round 5 记忆星图独立页离线真实浏览器验收与改前/改后对比脚本。
 * - 零外部依赖（Node 24 内置 http / fetch / WebSocket + 本机 Edge/Chrome CDP）。
 * - 仅监听 127.0.0.1 临时端口，严格阻止非回环请求，HTML 带线上同款 CSP。
 * - 截图统一写入仓库外目录（默认通过 --out-dir 或环境变量指定），不污染工作区。
 * - 用法：
 *     node qa/r5-galaxy/verify-browser.mjs --mode=before --out-dir=<path>
 *     node qa/r5-galaxy/verify-browser.mjs --mode=after  --out-dir=<path>
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_SHOTS_DIR = path.join(os.tmpdir(), 'r5-galaxy-shots');
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:";
const MOCK_TOKEN = 'mock';

function parseArgs(argv) {
  const out = { mode: 'after', outDir: DEFAULT_SHOTS_DIR };
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) out.mode = arg.slice(7);
    else if (arg.startsWith('--out-dir=')) out.outDir = arg.slice(10);
  }
  return out;
}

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

function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildRealisticFixture() {
  const DAY = 86400000;
  const asOf = Date.UTC(2026, 11, 30, 10, 0, 0);
  const rand = createRng(50101);
  const nodes = [];
  const edges = [];
  const members = 8;
  for (let i = 1; i <= members; i += 1) {
    nodes.push({
      id: `p${i}`,
      kind: 'person',
      scope: '长期记忆',
      label: `成员 ${i}`,
      sourceLabel: '当前快照内匿名编号',
      createdAt: null,
    });
  }
  const records = 34;
  for (let i = 1; i <= records; i += 1) {
    const id = `m${i}`;
    const isEvent = i % 3 === 0;
    const ageDays = Math.floor((records - i) / 3);
    const createdAt = asOf - ageDays * DAY - Math.floor(rand() * 3600000 * 6);
    const hitsUsed = i <= 10 ? Math.floor(1 + rand() * 14) : (i <= 18 ? 0 : 0);
    const hitsInjected = hitsUsed > 0 ? hitsUsed + Math.floor(rand() * 4) : (i <= 20 ? 1 + Math.floor(rand() * 3) : 0);
    const hitsRetrieved = hitsInjected + Math.floor(rand() * 5);
    const toolReads = i <= 6 ? 1 + (i % 3) : 0;
    const toolUsed = i <= 3 ? 1 : 0;
    const titlePrefix = isEvent ? '事件' : '人物记录';
    const topicLabel = isEvent
      ? `阶段事项 #${String(i).padStart(2, '0')}`
      : (i <= 6 ? `成员画像 #${String(i).padStart(2, '0')}` : `互动印象 #${String(i).padStart(2, '0')}`);
    nodes.push({
      id,
      kind: isEvent ? 'event' : 'person',
      scope: '长期记忆',
      label: topicLabel,
      summary: `匿名长期记忆条目 ${id}（类别=${titlePrefix}），用于验证多域群关系布局、使用亮度区分与一跳检索。`,
      sourceLabel: `${titlePrefix} v${1 + (i % 2)} · 查询返回 ${toolReads} · 回答匹配 ${toolUsed}`,
      createdAt,
      lastUsedAt: hitsUsed > 0 ? createdAt + 1800000 : null,
      hitsRetrieved,
      hitsInjected,
      hitsUsed,
    });
    const pA = ((i - 1) % members) + 1;
    edges.push({ from: `p${pA}`, to: id, kind: '关联人物', strength: null });
    if (i % 2 === 0) {
      const pB = ((pA + 1 + (i % (members - 2))) % members) + 1;
      edges.push({ from: `p${pB}`, to: id, kind: '关联人物', strength: null });
    }
  }
  nodes.push(
    {
      id: 'day20261230',
      kind: 'event',
      scope: '当天记忆',
      label: '今日回顾',
      summary: '匿名当日便签汇总：记录 3 条阶段主题与 2 项待核对事项（无原文对话）。',
      sourceLabel: '当前群便签',
      createdAt: asOf - 1200000,
    },
    {
      id: 'day20261229',
      kind: 'event',
      scope: '当天记忆',
      label: '昨日回顾',
      summary: '匿名昨日便签汇总：整理前一日主题节点关联情况。',
      sourceLabel: '当前群便签',
      createdAt: asOf - DAY - 600000,
    },
    {
      id: 'loop0',
      kind: 'event',
      scope: '未完事项',
      label: '未完事项 1',
      summary: '待跟进事项 A（匿名占位，48h 内有效）',
      sourceLabel: '当前群',
      createdAt: asOf - 7200000,
    },
    {
      id: 'loop1',
      kind: 'event',
      scope: '未完事项',
      label: '未完事项 2',
      summary: '待跟进事项 B（匿名占位，48h 内有效）',
      sourceLabel: '当前群',
      createdAt: asOf - 14400000,
    },
  );
  return { version: 1, asOf, nodes, edges, total: records, count: records };
}

function buildZeroNoDailyFixture() {
  const DAY = 86400000;
  const asOf = Date.UTC(2026, 11, 30, 10, 0, 0);
  const nodes = [];
  const edges = [];
  for (let i = 1; i <= 5; i += 1) {
    nodes.push({
      id: `p${i}`, kind: 'person', scope: '长期记忆', label: `成员 ${i}`,
      sourceLabel: '当前快照内匿名编号', createdAt: null,
    });
  }
  for (let i = 1; i <= 18; i += 1) {
    const id = `z${i}`;
    nodes.push({
      id, kind: i % 2 === 0 ? 'event' : 'person', scope: '长期记忆',
      label: `零使用记录 #${String(i).padStart(2, '0')}`,
      summary: `匿名零使用条目 ${id}（今日创建但不代表当天对话）。`,
      sourceLabel: `${i % 2 === 0 ? '事件' : '人物记录'} v1 · 查询返回 0 · 回答匹配 0`,
      createdAt: i <= 3 ? asOf - 3600000 : asOf - i * DAY,
      lastUsedAt: null, hitsRetrieved: i % 3, hitsInjected: 0, hitsUsed: 0,
    });
    edges.push({ from: `p${((i - 1) % 5) + 1}`, to: id, kind: '关联人物', strength: null });
  }
  return { version: 1, asOf, nodes, edges, total: 18, count: 18 };
}

function buildTinyFixture() {
  const base = Date.UTC(2026, 11, 29, 10, 0, 0);
  return {
    version: 1, asOf: base + 86400000, total: 2, count: 2,
    nodes: [
      { id: 'p1', kind: 'person', scope: '长期记忆', label: '成员 1', sourceLabel: '当前快照内匿名编号', createdAt: null },
      { id: 'm1', kind: 'event', scope: '长期记忆', label: '极小事件 #01', sourceLabel: '事件 v1 · 查询返回 0 · 回答匹配 0', createdAt: base, hitsRetrieved: 0, hitsInjected: 0, hitsUsed: 0, summary: '极小三节点样本 1' },
      { id: 'm2', kind: 'person', scope: '长期记忆', label: '极小记录 #02', sourceLabel: '人物记录 v1 · 查询返回 0 · 回答匹配 0', createdAt: base + 3600000, hitsRetrieved: 0, hitsInjected: 0, hitsUsed: 0, summary: '极小三节点样本 2' },
    ],
    edges: [
      { from: 'p1', to: 'm1', kind: '关联人物', strength: null },
      { from: 'p1', to: 'm2', kind: '关联人物', strength: null },
    ],
  };
}

function buildEmptyFixture() {
  return { version: 1, asOf: Date.UTC(2026, 11, 30, 10, 0, 0), total: 0, count: 0, nodes: [], edges: [] };
}

async function startFixtureServer() {
  const { studioPage } = await import('../../bridge/src/operator-panels.mjs');
  const { generateAbstractDataset } = await import('../../modules/memory-galaxy/src/synthetic.mjs');

  const fixtures = {
    'group:1001': buildRealisticFixture(),
    'group:1002': buildZeroNoDailyFixture(),
    'group:1003': buildTinyFixture(),
    'group:1004': buildEmptyFixture(),
    'group:1005': generateAbstractDataset({ nodeCount: 5000, edgeCount: 10000, scopeCount: 8 }),
  };

  let controls = { delayByChat: {}, failByChat: {}, targetsStatus: 200 };
  const requests = [];
  const externalBlocked = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const p = url.pathname;
    if (p === '/__control' && req.method === 'POST') {
      const body = await readJson(req);
      controls = { ...controls, ...body };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (p === '/__reset' && req.method === 'POST') {
      controls = { delayByChat: {}, failByChat: {}, targetsStatus: 200 };
      requests.length = 0;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (p === '/__requests') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ requests, externalBlocked }));
      return;
    }
    if (p === '/bridge/galaxy') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store' });
      res.end(studioPage(true));
      return;
    }
    if (p === '/bridge/console') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store' });
      res.end(studioPage(false));
      return;
    }
    if (p === '/bridge/debug/targets') {
      if (controls.targetsStatus !== 200) {
        res.writeHead(controls.targetsStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'denied' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        groups: [
          { type: 'group', id: '1001', name: '多域主群 · 匿名夹具' },
          { type: 'group', id: '1002', name: '全零无回顾群 · 匿名' },
          { type: 'group', id: '1003', name: '极小三节点群' },
          { type: 'group', id: '1004', name: '空快照群' },
          { type: 'group', id: '1005', name: '大图压测 5000/10000' },
        ],
        privates: [{ type: 'private', id: '9999', name: '不应出现' }],
      }));
      return;
    }
    if (p === '/bridge/operator/panels' && req.method === 'POST') {
      const body = await readJson(req);
      const auth = req.headers.authorization || '';
      const op = req.headers['x-whale-operator'] || '';
      requests.push({ path: p, view: body.view, chatId: body.chatId, authOk: auth === `Bearer ${MOCK_TOKEN}`, opOk: op === '1' });
      if (auth !== `Bearer ${MOCK_TOKEN}` || op !== '1') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (body.view === 'galaxy' && !/^group:[1-9]\d*$/.test(String(body.chatId || ''))) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad scope' }));
        return;
      }
      const chatId = body.chatId;
      const delayMs = Number(controls.delayByChat?.[chatId] || 0);
      if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
      const failCode = Number(controls.failByChat?.[chatId] || 0);
      if (failCode > 0) {
        res.writeHead(failCode, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated failure' }));
        return;
      }
      if (body.view === 'health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: 1, from: Date.now() - 86400000, to: Date.now(), services: [], coverage: null, turns: [], tools: null }));
        return;
      }
      const payload = fixtures[chatId];
      if (!payload) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (p === '/bridge/studio') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [], messages: [], dims: [], series: [], windows: [], rules: { rate: 0, cooldownMs: 0 } }));
      return;
    }
    if (p === '/bridge/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ upstream: {}, downstream: {} }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, port, requests, externalBlocked, setControls: c => { controls = { ...controls, ...c }; } };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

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
    await sleep(120);
  }
  throw new Error('Timed out waiting for CDP');
}

function createCdp(wsUrl, allowedOrigin) {
  const ws = new WebSocket(wsUrl);
  let seq = 1;
  const pending = new Map();
  const errors = [];
  const externalRequests = [];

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
      errors.push(`exception: ${msg.params?.exceptionDetails?.text || 'unknown'}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      errors.push(`console.error: ${(msg.params.args || []).map(a => a.value ?? a.description).join(' ')}`);
    } else if (msg.method === 'Fetch.requestPaused') {
      const url = msg.params?.request?.url || '';
      const id = msg.params?.requestId;
      if (url.startsWith(allowedOrigin) || url.startsWith('data:') || url.startsWith('about:')) {
        ws.send(JSON.stringify({ id: seq++, method: 'Fetch.continueRequest', params: { requestId: id } }));
      } else {
        externalRequests.push(url);
        ws.send(JSON.stringify({ id: seq++, method: 'Fetch.failRequest', params: { requestId: id, errorReason: 'BlockedByClient' } }));
      }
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
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }

  async function screenshot(filePath) {
    const res = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(res.data, 'base64'));
  }

  return { ready, send, evaluate, screenshot, errors, externalRequests, close: () => ws.close() };
}

async function waitForSelector(cdp, selector, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ok = await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      if (ok) return;
    } catch {}
    await sleep(100);
  }
  let diag = '';
  try {
    diag = await cdp.evaluate(`JSON.stringify({ url: location.href, viewer: document.getElementById('viewer')?.innerText?.slice(0,200), body: document.body?.innerText?.slice(0,200) })`);
  } catch {}
  throw new Error(`Timed out waiting for selector: ${selector} | diag=${diag} | errors=${cdp.errors.join(' || ')}`);
}

async function raf(cdp, count = 2) {
  await cdp.evaluate(`new Promise(r => { let n=${count}; const step = () => (--n <= 0 ? r() : requestAnimationFrame(step)); requestAnimationFrame(step); })`);
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const browserPath = findBrowser();
  if (!browserPath) throw new Error('Edge/Chrome executable not found');
  fs.mkdirSync(args.outDir, { recursive: true });

  const { server, port, requests, setControls } = await startFixtureServer();
  const origin = `http://127.0.0.1:${port}`;
  const debugPort = 9400 + (process.pid % 400);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmg-r5-verify-'));
  const proc = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${debugPort}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  const report = { mode: args.mode, shots: [], checks: [], findings: [] };
  const shot = async name => {
    const file = path.join(args.outDir, `${args.mode}-${name}.png`);
    await cdp.screenshot(file);
    report.shots.push(file);
  };

  try {
    const wsUrl = await waitForCdp(debugPort);
    cdp = createCdp(wsUrl, origin);
    await cdp.ready;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });

    const loadGalaxy = async (hash = '') => {
      await cdp.send('Page.navigate', { url: `${origin}/bridge/galaxy?access_token=${MOCK_TOKEN}${hash}` });
      await waitForSelector(cdp, '.wmg-root canvas');
      await raf(cdp, 3);
      await sleep(120);
    };

    // 1. Desktop 1440x860 — realistic multi-scope group
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 860, deviceScaleFactor: 1, mobile: false });
    await loadGalaxy('#group:1001');
    const desktopMetrics = await cdp.evaluate(`(() => {
      const root = document.querySelector('.wmg-root');
      const header = document.querySelector('header');
      const viewer = document.getElementById('viewer');
      const canvas = root.querySelector('canvas');
      const vr = viewer.getBoundingClientRect();
      const cr = canvas.getBoundingClientRect();
      const rr = root.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        docScrollH: document.documentElement.scrollHeight,
        innerH: window.innerHeight,
        headerH: Math.round(header.getBoundingClientRect().height),
        rootH: Math.round(rr.height),
        canvasW: Math.round(cr.width),
        canvasH: Math.round(cr.height),
        viewerH: Math.round(vr.height),
        layout: root.getAttribute('data-layout'),
        hasInnerH2: Boolean(root.querySelector('.wmg-title')),
        innerH2Visible: root.querySelector('.wmg-title') ? getComputedStyle(root.querySelector('.wmg-title')).display !== 'none' : false,
        titleText: root.querySelector('.wmg-header')?.innerText?.replace(/\\n/g, ' '),
        hasDailyFilter: Boolean(root.querySelector('[data-category="daily_digest"]')),
        hasUsedFilter: Boolean(root.querySelector('[data-role="used-only-toggle"]')),
      };
    })()`);
    report.desktopMetrics = desktopMetrics;
    await shot('desktop-1440');

    // Select a person hub to verify 1-hop detail & focus
    await cdp.evaluate(`(() => {
      const picker = document.querySelector('[data-role="person-picker"]');
      picker.value = 'p1';
      picker.dispatchEvent(new Event('change'));
    })()`);
    await raf(cdp, 3);
    await sleep(100);
    await shot('desktop-detail-1440');

    // 2. Mobile 390x860 — map & list & detail
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 860, deviceScaleFactor: 1, mobile: true });
    await sleep(120);
    await raf(cdp, 3);
    const mobileMetrics = await cdp.evaluate(`(() => {
      const root = document.querySelector('.wmg-root');
      const canvas = root.querySelector('canvas');
      const cr = canvas.getBoundingClientRect();
      const header = document.querySelector('header');
      return {
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        layout: root.getAttribute('data-layout'),
        headerH: Math.round(header.getBoundingClientRect().height),
        canvasW: Math.round(cr.width),
        canvasH: Math.round(cr.height),
        canvasTop: Math.round(cr.top),
        docScrollH: document.documentElement.scrollHeight,
      };
    })()`);
    report.mobileMetrics = mobileMetrics;
    await shot('mobile-390');

    // Switch to list on mobile and click an item — check mobile selection bar visibility
    const mobileListCheck = await cdp.evaluate(`(async () => {
      const root = document.querySelector('.wmg-root');
      root.querySelector('[data-pane="list"]').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const item = root.querySelector('.wmg-list-item');
      if (item) item.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const bar = root.querySelector('[data-role="mobile-selection-bar"]');
      const barVisible = bar ? (getComputedStyle(bar).display !== 'none' && !bar.classList.contains('wmg-hidden') && bar.getBoundingClientRect().height > 0) : false;
      return { barVisible, pane: root.getAttribute('data-mobile-pane'), hasItem: Boolean(item) };
    })()`);
    report.mobileListCheck = mobileListCheck;
    await shot('mobile-list-390');

    if (args.mode === 'before') {
      // Check group 1002 (zero hits + no daily digest)
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 860, deviceScaleFactor: 1, mobile: false });
      await loadGalaxy('#group:1002');
      await shot('before-zero-nodaily');
      const beforeNoDaily = await cdp.evaluate(`document.body.innerText.includes('当日记录不可用') || document.body.innerText.includes('无当日回顾')`);
      report.findings.push({ id: 'multi-scope-height', desktopMetrics, mobileMetrics });
      report.findings.push({ id: 'mobile-list-selbar', mobileListCheck });
      report.findings.push({ id: 'missing-daily-honest-notice', present: beforeNoDaily });
      // Check 5000/10000 cluster click
      await loadGalaxy('#group:1005');
      await shot('before-large-5000');
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    // === AFTER MODE: strict assertions across all required scenarios ===
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 860, deviceScaleFactor: 1, mobile: false });
    assert.equal(desktopMetrics.overflowX, 0, 'Desktop horizontal overflow');
    assert.ok(desktopMetrics.canvasH >= 380, `Desktop canvas too short: ${desktopMetrics.canvasH}`);
    assert.equal(desktopMetrics.innerH2Visible, false, 'Standalone mode should hide duplicate h2');
    assert.equal(desktopMetrics.hasDailyFilter, true, 'Missing daily filter chip');
    assert.equal(desktopMetrics.hasUsedFilter, true, 'Missing used-only filter chip');
    report.checks.push('desktop-layout-1440');

    assert.equal(mobileMetrics.overflowX, 0, 'Mobile horizontal overflow');
    assert.equal(mobileMetrics.layout, 'mobile', 'Mobile layout attribute');
    assert.ok(mobileMetrics.canvasH >= 240, `Mobile canvas too short: ${mobileMetrics.canvasH}`);
    assert.equal(mobileListCheck.barVisible, true, 'Mobile selection bar must be visible after clicking item in list');
    report.checks.push('mobile-layout-390-and-list-selbar');

    // Mobile detail collapse check
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 860, deviceScaleFactor: 1, mobile: true });
    await sleep(80);
    await cdp.evaluate(`document.querySelector('[data-pane="detail"]').click()`);
    await raf(cdp, 2);
    await shot('mobile-detail-390');
    await cdp.evaluate(`document.querySelector('[data-role="close-detail"]')?.click()`);
    await raf(cdp, 2);
    const afterClosePane = await cdp.evaluate(`document.querySelector('.wmg-root').getAttribute('data-mobile-pane')`);
    assert.equal(afterClosePane, 'map', 'Close detail should return to map on mobile');
    report.checks.push('mobile-detail-collapse');

    // Switch back to desktop for interactive scenarios
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 860, deviceScaleFactor: 1, mobile: false });
    await loadGalaxy('#group:1001');

    // Search + fallback + reset + dashboard-smoke compatibility selectors
    const searchCheck = await cdp.evaluate(`(async () => {
      const root = document.querySelector('.wmg-root');
      const search = root.querySelector('input[aria-label="搜索记忆节点"]');
      const initialCount = root.querySelector('.wmg-list-head').textContent;
      search.value = 'ZZZ_FAKE_NO_NODE';
      search.dispatchEvent(new Event('input'));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const emptyCount = root.querySelector('.wmg-list-head').textContent;
      const clearBtn = root.querySelector('[data-role="clear-search"]');
      clearBtn.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const restoredCount = root.querySelector('.wmg-list-head').textContent;
      search.value = '阶段事项';
      search.dispatchEvent(new Event('input'));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const hitCount = root.querySelector('.wmg-list-head').textContent;
      root.querySelector('button[aria-label="放大星图"]').click();
      root.querySelector('[data-role="reset-filters"]').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const resetCount = root.querySelector('.wmg-list-head').textContent;
      return { initialCount, emptyCount, restoredCount, hitCount, resetCount, searchVal: search.value };
    })()`);
    assert.equal(searchCheck.emptyCount.includes('0 项'), true, `Search empty failed: ${searchCheck.emptyCount}`);
    assert.equal(searchCheck.restoredCount, searchCheck.initialCount, 'Search clear did not restore all items');
    assert.equal(searchCheck.resetCount, searchCheck.initialCount, 'Reset did not restore all items');
    assert.equal(searchCheck.searchVal, '');
    report.checks.push('search-clear-reset-and-smoke-selectors');

    // Canvas drag & wheel zoom
    const zoomDrag = await cdp.evaluate(`(async () => {
      const canvas = document.querySelector('.wmg-root canvas');
      const rect = canvas.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const before = document.querySelector('.wmg-hud')?.innerText || '';
      canvas.dispatchEvent(new WheelEvent('wheel', { clientX: cx, clientY: cy, deltaY: -120, cancelable: true }));
      canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: cx, clientY: cy, pointerId: 1 }));
      canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: cx + 60, clientY: cy + 40, pointerId: 1 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { clientX: cx + 60, clientY: cy + 40, pointerId: 1 }));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const after = document.querySelector('.wmg-hud')?.innerText || '';
      return { before, after };
    })()`);
    assert.notEqual(zoomDrag.before, zoomDrag.after, 'Wheel zoom/pan did not update HUD');
    report.checks.push('drag-and-zoom');

    // Zero hits + no daily digest group:1002
    await cdp.evaluate(`(() => { const s = document.getElementById('scope'); s.value = 'group:1002'; s.dispatchEvent(new Event('change')); })()`);
    await waitForSelector(cdp, '[data-role="zero-hits-banner"]:not(.wmg-hidden)');
    await raf(cdp, 3);
    const g2Text = await cdp.evaluate(`document.querySelector('.wmg-root').innerText`);
    assert.ok(g2Text.includes('当日记录不可用') || g2Text.includes('无当日回顾'), 'Missing honest no-daily notice');
    await shot('zero-nodaily-1440');
    report.checks.push('zero-hits-and-no-daily-notice');

    // Tiny 3-node group:1003
    await cdp.evaluate(`(() => { const s = document.getElementById('scope'); s.value = 'group:1003'; s.dispatchEvent(new Event('change')); })()`);
    await sleep(150);
    await waitForSelector(cdp, '.wmg-root canvas');
    await raf(cdp, 3);
    await shot('tiny-3-1440');
    const g3Text = await cdp.evaluate(`document.querySelector('.wmg-root').innerText`);
    assert.match(g3Text, /极小事件/);
    report.checks.push('tiny-3-nodes');

    // Empty group:1004
    await cdp.evaluate(`(() => { const s = document.getElementById('scope'); s.value = 'group:1004'; s.dispatchEvent(new Event('change')); })()`);
    await sleep(150);
    await waitForSelector(cdp, '[data-role="detail-empty"]');
    const g4Text = await cdp.evaluate(`document.querySelector('.wmg-root').innerText`);
    assert.match(g4Text, /未加载任何演示数据/);
    await shot('empty-1440');
    report.checks.push('empty-snapshot');

    // Large 5000/10000 group:1005 + cluster click drill-down
    await cdp.evaluate(`(() => { const s = document.getElementById('scope'); s.value = 'group:1005'; s.dispatchEvent(new Event('change')); })()`);
    await sleep(250);
    await waitForSelector(cdp, '.wmg-root canvas');
    await raf(cdp, 4);
    await shot('large-5000-1440');
    const largeCheck = await cdp.evaluate(`(async () => {
      const hudBefore = document.querySelector('.wmg-hud')?.innerText || '';
      const pickerCount = document.querySelector('[data-role="person-picker"]').options.length;
      const canvas = document.querySelector('.wmg-root canvas');
      const rect = canvas.getBoundingClientRect();
      const ctx = canvas.getContext('2d');
      const dpr = canvas.width / Math.max(1, rect.width);
      // Scan canvas for flat cluster bubble discs (avoiding bright landmark dots, edges, and HUD)
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const bgR = img[0], bgG = img[1], bgB = img[2];
      const padX = Math.floor(canvas.width * 0.14);
      const padY = Math.floor(canvas.height * 0.18);
      const stride = canvas.width * 4;
      const step = 10;
      const candidates = [];
      for (let py = padY; py < canvas.height - padY; py += step) {
        for (let px = padX; px < canvas.width - padX; px += step) {
          const i = (py * canvas.width + px) * 4;
          const r = img[i], g = img[i + 1], b = img[i + 2], a = img[i + 3];
          if (a < 20) continue;
          const diff = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB);
          const lum = r * 0.299 + g * 0.587 + b * 0.114;
          // Reject dark background and bright white-hot landmark dots / label glyphs
          if (diff < 100 || lum > 195) continue;
          // Require neighbors at +-8px to also be colored cluster fill (flat disc interior)
          const offs = [-8 * 4, 8 * 4, -8 * stride, 8 * stride];
          let uniform = true;
          let maxDelta = 0;
          for (const o of offs) {
            const j = i + o;
            if (j < 0 || j + 2 >= img.length) { uniform = false; break; }
            const d = Math.abs(img[j] - r) + Math.abs(img[j + 1] - g) + Math.abs(img[j + 2] - b);
            if (d > maxDelta) maxDelta = d;
            if (d > 40) { uniform = false; break; }
          }
          if (uniform) {
            candidates.push({ px, py, score: diff - maxDelta * 2, diff, maxDelta });
          }
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      // Try spatially distinct flat bubble interiors until zoom changes
      const picked = [];
      for (const c of candidates) {
        if (picked.every(p => Math.hypot(p.px - c.px, p.py - c.py) > 60)) {
          picked.push(c);
          if (picked.length >= 5) break;
        }
      }
      const parsePct = (s) => { const m = String(s).match(/(\d+)%/); return m ? Number(m[1]) : NaN; };
      const beforePct = parsePct(hudBefore);
      let clickedPoint = null;
      let hudAfter = hudBefore;
      for (const cand of picked) {
        const pt = { clientX: rect.left + cand.px / dpr, clientY: rect.top + cand.py / dpr };
        canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: pt.clientX, clientY: pt.clientY, pointerId: 2, button: 0 }));
        canvas.dispatchEvent(new PointerEvent('pointerup', { clientX: pt.clientX, clientY: pt.clientY, pointerId: 2, button: 0 }));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
        const nextHud = document.querySelector('.wmg-hud')?.innerText || '';
        clickedPoint = pt;
        hudAfter = nextHud;
        if (parsePct(nextHud) > beforePct) break;
      }
      return { hudBefore, hudAfter, pickerCount, clickedPoint, tried: picked.length, overflow: document.documentElement.scrollWidth - window.innerWidth };
    })()`);
    assert.equal(largeCheck.overflow, 0, 'Large graph horizontal overflow');
    assert.ok(largeCheck.pickerCount <= 160, `Person picker should be capped for perf, got ${largeCheck.pickerCount}`);
    assert.ok(largeCheck.clickedPoint !== null, 'Could not locate a rendered cluster bubble pixel to click');
    assert.notEqual(largeCheck.hudAfter, largeCheck.hudBefore, 'Cluster click drill-down must update HUD');
    const parsePct = (s) => { const m = String(s).match(/(\d+)%/); return m ? Number(m[1]) : NaN; };
    const beforePct = parsePct(largeCheck.hudBefore);
    const afterPct = parsePct(largeCheck.hudAfter);
    if (Number.isFinite(beforePct) && Number.isFinite(afterPct)) {
      assert.ok(afterPct > beforePct, `Cluster click drill-down should increase zoom percentage (${beforePct}% -> ${afterPct}%)`);
    }
    report.largeCheck = largeCheck;
    report.checks.push('large-5000-10000');

    // Race condition: slow group:1001 then quick switch to group:1003
    setControls({ delayByChat: { 'group:1001': 550 }, failByChat: {} });
    await cdp.evaluate(`(() => {
      const s = document.getElementById('scope');
      s.value = 'group:1001'; s.dispatchEvent(new Event('change'));
    })()`);
    await sleep(40);
    // Immediately verify previous scope (group:1005) was cleared
    const clearedMidFlight = await cdp.evaluate(`document.querySelectorAll('.wmg-root').length`);
    assert.equal(clearedMidFlight, 0, 'Previous domain graph must be cleared immediately on scope change');
    await cdp.evaluate(`(() => {
      const s = document.getElementById('scope');
      s.value = 'group:1003'; s.dispatchEvent(new Event('change'));
    })()`);
    await waitForSelector(cdp, '.wmg-root canvas');
    await sleep(700); // wait for slow 1001 response to arrive and be ignored
    const raceText = await cdp.evaluate(`document.querySelector('.wmg-root').innerText`);
    assert.match(raceText, /极小事件/, 'Fast group:1003 should stay active');
    assert.ok(!raceText.includes('阶段事项 #'), 'Stale slow group:1001 must not overwrite group:1003');
    report.checks.push('scope-switch-race');

    // 500 failure must NOT echo previous domain data
    setControls({ delayByChat: {}, failByChat: { 'group:1001': 500 } });
    await cdp.evaluate(`(() => { const s = document.getElementById('scope'); s.value = 'group:1001'; s.dispatchEvent(new Event('change')); })()`);
    await sleep(200);
    const failState = await cdp.evaluate(`({ roots: document.querySelectorAll('.wmg-root').length, text: document.getElementById('viewer').innerText })`);
    assert.equal(failState.roots, 0, 'Failed load must not leave old graph rendered');
    assert.match(failState.text, /读取失败|无法展示/);
    assert.ok(!failState.text.includes('极小事件'));
    report.checks.push('failure-no-stale-echo');

    // 403 unauthorized exact copy
    setControls({ delayByChat: {}, failByChat: { 'group:1001': 403 } });
    await cdp.evaluate(`document.getElementById('reload').click()`);
    await sleep(200);
    const unauthState = await cdp.evaluate(`({ roots: document.querySelectorAll('.wmg-root').length, text: document.getElementById('viewer').innerText })`);
    assert.equal(unauthState.roots, 0);
    assert.match(unauthState.text, /请登录控制台后重试，或检查操作员权限。/);
    report.checks.push('unauthorized-403');

    // Invalid/unauthorized hash must immediately clear stale graph
    setControls({ delayByChat: {}, failByChat: {} });
    await cdp.evaluate(`(() => { const s = document.getElementById('scope'); s.value = 'group:1003'; s.dispatchEvent(new Event('change')); })()`);
    await waitForSelector(cdp, '.wmg-root canvas');
    await cdp.evaluate(`location.hash = '#group:999999'`);
    await sleep(100);
    const invalidHashState = await cdp.evaluate(`({ roots: document.querySelectorAll('.wmg-root').length, text: document.getElementById('viewer').innerText })`);
    assert.equal(invalidHashState.roots, 0, 'Invalid/unauthorized hash must clear previous graph');
    assert.match(invalidHashState.text, /未授权或无效/, 'Invalid/unauthorized hash must display clear notice');
    await cdp.evaluate(`location.hash = '#group:1001'`);
    await waitForSelector(cdp, '.wmg-root canvas');
    await raf(cdp, 2);
    report.checks.push('invalid-hash-clears-graph');

    // Clear failure, test reload + hashchange + return home + remount + destroy
    setControls({ delayByChat: {}, failByChat: {} });
    await cdp.evaluate(`document.getElementById('reload').click()`);
    await waitForSelector(cdp, '.wmg-root canvas');
    await cdp.evaluate(`(() => {
      window.whalePanels.show(document.getElementById('viewer'), 'galaxy', 'group:1003');
    })()`);
    await waitForSelector(cdp, '.wmg-root canvas');
    await cdp.evaluate(`window.whalePanels.clear()`);
    assert.equal(await cdp.evaluate(`document.querySelectorAll('.wmg-root').length`), 0);
    await cdp.evaluate(`location.hash = '#group:1003'`);
    await waitForSelector(cdp, '.wmg-root canvas');
    await raf(cdp, 2);
    assert.match(await cdp.evaluate(`document.querySelector('.wmg-root').innerText`), /极小事件/, 'hashchange to 1003 should switch scope');
    await cdp.evaluate(`location.hash = '#group:1001'`);
    await sleep(120);
    await waitForSelector(cdp, '.wmg-root canvas');
    await raf(cdp, 2);
    const hashText = await cdp.evaluate(`document.querySelector('.wmg-root').textContent`);
    assert.match(hashText, /当日回顾 \(2\)/, 'hashchange should switch scope back to group:1001');
    assert.match(hashText, /46\/46 节点/, 'group:1001 node count should be restored');

    // Return home & verify no stale galaxy instance
    await cdp.evaluate(`document.querySelector('a[href*="#home"]').click()`);
    await waitForSelector(cdp, '#nav [data-page="health"]');
    assert.equal(new URL(await cdp.evaluate(`location.href`)).pathname, '/bridge/console');
    assert.equal(await cdp.evaluate(`document.querySelectorAll('.wmg-root').length`), 0);
    report.checks.push('reload-hashchange-remount-destroy-home');

    // Security checks: zero external requests, zero non-group requests, zero console/page errors
    assert.equal(cdp.externalRequests.length, 0, `External requests detected: ${cdp.externalRequests.join(',')}`);
    assert.ok(requests.every(r => r.authOk && r.opOk), 'Every operator/panels request must carry auth & operator header');
    assert.ok(requests.every(r => r.view !== 'galaxy' || /^group:[1-9]\d*$/.test(r.chatId)), 'Galaxy only requests group:*');
    assert.deepEqual(cdp.errors, [], `Console/page errors: ${cdp.errors.join(' | ')}`);
    report.checks.push('csp-no-external-zero-errors');

    console.log(JSON.stringify(report, null, 2));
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
