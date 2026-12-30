// dsh-whale-qzone —— 跟随每日记忆自动触发（04:00 CST 清空前 1 小时，默认 03:00 CST）。
//
// 流程：
//   1. 每 60 秒检查一次当前 CST 时间与逻辑日（04:00 CST 分界）。
//   2. 到达触发窗口（默认 03:00–03:54 CST）且本逻辑日未执行时：
//      从网关只读端点 GET /bridge/qzone/daily-stream 拉取当日脱敏消息流与便签。
//   3. 当日无活动则记录 skipped-empty 不空耗模型；有活动则每天新建一个独立会话
//      whale-qzone-YYYYMMDD（标题设为「空间MMDD」），把当日消息流交给她决定是否发 QQ 空间。
//   4. 所有错误显式日志输出，绝不静默吞错。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name = 'dsh-whale-qzone';
export const inject = ['sessionController'];

const HOME = os.homedir();
const CFG_FILE = path.join(HOME, '.dsh', 'qzone.config.json');
const PLAN_FILE = path.join(HOME, '.dsh', 'qzone-plan.json');
const TICK_MS = 60_000;

export const DEFAULTS = {
  enabled: true,
  triggerHour: 3,
  triggerMinute: 0,
  right: 1,
  bridgeUrl: 'http://127.0.0.1:3010/bridge',
  maxStreamBytes: 18000,
};

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn(`[whale-qzone] config parse failed (${path.basename(file)}): ${err.message}`);
    }
    return fallback;
  }
}

function saveJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.warn(`[whale-qzone] state write failed: ${err.message}`);
  }
}

function readGatewayToken() {
  const envTok = process.env.WHALE_HTTP_TOKEN || process.env.WHALE_BRIDGE_TOKEN || '';
  if (envTok) return envTok;
  for (const cfgPath of ['/root/whale-gateway/config.json', path.join(HOME, 'whale-gateway', 'config.json')]) {
    try {
      const gw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const tok = gw?.http?.accessToken || gw?.downstream?.accessToken || '';
      if (tok) return String(tok);
    } catch { /* optional */ }
  }
  return '';
}

export function computeLogicalDay(nowMs = Date.now()) {
  const sec = Math.floor(nowMs / 1000);
  const dayKey = Math.floor((sec + 14400) / 86400);
  const startSec = dayKey * 86400 - 14400;
  const logicalDateObj = new Date((startSec + 14400 + 28800) * 1000);
  const y = String(logicalDateObj.getUTCFullYear());
  const m = String(logicalDateObj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(logicalDateObj.getUTCDate()).padStart(2, '0');
  const cst = new Date((sec + 28800) * 1000);
  return {
    dayKey,
    dateCompact: `${y}${m}${d}`,
    mmdd: `${m}${d}`,
    cstHour: cst.getUTCHours(),
    cstMinute: cst.getUTCMinutes(),
  };
}

export function shouldTriggerQzone(info, cfg, plan = {}) {
  if (!cfg || cfg.enabled === false) return false;
  if (Number(plan?.firedDayKey) === info.dayKey) return false;
  const th = Math.max(0, Math.min(23, Number(cfg.triggerHour ?? 3)));
  const tm = Math.max(0, Math.min(54, Number(cfg.triggerMinute ?? 0)));
  return info.cstHour === th && info.cstMinute >= tm && info.cstMinute < 55;
}

export function buildQzonePrompt(streamData, cfg) {
  const right = Number(cfg?.right) || 1;
  const mmdd = String(streamData?.mmdd || '').trim();
  const logicalDate = String(streamData?.logicalDate || '').trim();
  return [
    `［每日记忆收尾 · QQ空间 · ${logicalDate || mmdd}］`,
    '',
    '再过不到一小时，今天的短期记忆就要翻篇了。下面是今天各个会话的脱敏消息流与便签回顾。',
    '这不是硬性任务：如果你觉得今天有值得发一条 QQ 空间说说的事、想法或碎片，就写一条自然简短的；实在没什么想发的，就跳过这一条，不要硬凑，也不要透露别人隐私、账号或内部系统信息。',
    '',
    `要发就执行：\`node /root/.dsh/qzone.mjs "正文" --right ${right}\`（可选 --images 图片路径）。发完记一句「空间：…」。`,
    '',
    String(streamData?.streamText || '').trim(),
  ].join('\n');
}

export async function runQzoneTick(ctx, {
  nowMs = Date.now(),
  cfg = { ...DEFAULTS, ...loadJson(CFG_FILE, {}) },
  plan = loadJson(PLAN_FILE, {}) || {},
  savePlan = (next) => saveJson(PLAN_FILE, next),
  fetchImpl = fetch,
  readToken = readGatewayToken,
  homeDir = HOME,
  logger = console,
} = {}) {
  if (!ctx?.sessionController) {
    logger.warn?.('[whale-qzone] sessionController unavailable');
    return { status: 'no-controller' };
  }
  const info = computeLogicalDay(nowMs);
  if (!shouldTriggerQzone(info, cfg, plan)) {
    return { status: 'not-due', dayKey: info.dayKey };
  }

  const bridgeUrl = String(cfg.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/+$/, '');
  const maxBytes = Math.min(40000, Math.max(2000, Number(cfg.maxStreamBytes) || 18000));
  const headers = {};
  const token = readToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  let stream;
  try {
    const res = await fetchImpl(`${bridgeUrl}/qzone/daily-stream?maxBytes=${maxBytes}`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    stream = await res.json();
  } catch (err) {
    logger.warn?.(`[whale-qzone] daily-stream fetch failed (day=${info.dateCompact}): ${err.message}`);
    return { status: 'stream-error', error: err.message };
  }

  if (!stream?.hasActivity) {
    const nextPlan = { firedDayKey: info.dayKey, date: info.dateCompact, status: 'skipped-empty', at: nowMs };
    savePlan(nextPlan);
    logger.log?.(`[whale-qzone] skipped empty logical day ${info.dateCompact}`);
    return { status: 'skipped-empty', dayKey: info.dayKey };
  }

  const sid = `whale-qzone-${info.dateCompact}`;
  const titleText = `空间${info.mmdd}`;
  let createdSession = null;
  if (typeof ctx.sessionController.create === 'function') {
    try {
      const created = await ctx.sessionController.create({ id: sid, cwd: homeDir });
      createdSession = created?.session || created || null;
    } catch (err) {
      const msg = String(err?.message || '');
      if (!/exist|duplicate|already/i.test(msg)) {
        logger.warn?.(`[whale-qzone] session create failed (${sid}): ${msg}`);
        return { status: 'create-error', error: msg };
      }
    }
  }

  // 可选官方标题服务：不放进 inject，无服务或已手动命名时静默跳过
  try {
    const titleSvc = (typeof ctx.get === 'function' ? ctx.get('sessionTitle') : ctx.sessionTitle) ?? undefined;
    const sess = ctx.sessions?.get?.(sid) || createdSession?.session || createdSession;
    if (titleSvc && sess && typeof titleSvc.rename === 'function' && !titleSvc.get?.(sess)) {
      titleSvc.rename(sess, titleText);
    }
  } catch (err) {
    logger.warn?.(`[whale-qzone] title rename skipped (${sid}): ${err.message}`);
  }

  const nextPlan = { firedDayKey: info.dayKey, date: info.dateCompact, sessionId: sid, title: titleText, status: 'firing', at: nowMs };
  savePlan(nextPlan);
  try {
    await ctx.sessionController.prompt({
      requestId: `whale-qzone-${info.dateCompact}-${nowMs}`,
      sessionId: sid,
      mode: 'queue',
      content: [{ type: 'text', text: buildQzonePrompt(stream, cfg) }],
    }, new AbortController().signal);
    savePlan({ ...nextPlan, status: 'fired' });
    logger.log?.(`[whale-qzone] prompted ${sid} (title=${titleText}, msgs=${stream.messageCount}, digests=${stream.digestCount})`);
    return { status: 'fired', sessionId: sid, title: titleText, dayKey: info.dayKey };
  } catch (err) {
    logger.warn?.(`[whale-qzone] prompt failed (${sid}): ${err.message}`);
    savePlan({ ...nextPlan, status: 'prompt-error', error: err.message });
    return { status: 'prompt-error', error: err.message };
  }
}

export function apply(ctx) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await runQzoneTick(ctx);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => { tick().catch((err) => console.warn('[whale-qzone] tick error:', err.message)); }, TICK_MS);
  timer.unref?.();
  const startup = setTimeout(() => { tick().catch((err) => console.warn('[whale-qzone] startup tick error:', err.message)); }, 20_000);
  startup.unref?.();
  ctx.on('dispose', () => {
    clearInterval(timer);
    clearTimeout(startup);
  });
}
