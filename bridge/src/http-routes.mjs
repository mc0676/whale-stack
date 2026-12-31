import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { readBudget } from './budget-view.mjs';
import { auditSqliteReadOnly } from './delivery-audit.mjs';
import { logicalDayKey, logicalDayStart, isCommandText } from './shared-utils.mjs';
import { stripBoundaryLeakage } from './filters.mjs';

const QZONE_SECRET_RE = /(?:密钥|密码|验证码|私钥|邀请码|token|secret|api[_-]?key|bearer\s+\S+|https?:\/\/\S*(?:token|key|sign|ticket)=|1[3-9]\d{9}|[A-Za-z0-9_-]{28,})/i;

function fmtCstHHMM(tsSec) {
  const d = new Date((Number(tsSec) + 28800) * 1000);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function fmtCstDateParts(tsSec) {
  const d = new Date((Number(tsSec) + 28800) * 1000);
  const y = String(d.getUTCFullYear());
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return { logicalDate: `${y}${m}${day}`, mmdd: `${m}${day}` };
}

function sanitizeQzoneLine(text) {
  let s = stripBoundaryLeakage(String(text ?? ''));
  s = s.replace(/<内省>[\s\S]*?<\/内省>/g, '').replace(/<\/?内省>/g, '');
  s = s.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').replace(/<\/?think(?:ing)?>/gi, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s || QZONE_SECRET_RE.test(s) || isCommandText(s)) return '';
  return s.length > 180 ? s.slice(0, 180) + '…' : s;
}

/**
 * Extracted read-only, diagnostic, status, and explicit model-route HTTP handlers.
 * Returns true if the route was handled, false to let WhaleBridge.handleHttp continue.
 * Note: reply-layer automatic small-model routing has been retired; /model-route only
 * serves explicit per-chat or global operator selections.
 */
export async function handleOperatorRoutes(bridge, { req, sub, url, send, readJsonBody, defaultModelCatalog, parseTargetNames, collectTargetUsage, isLoopback = false }) {
  if (sub === '/status' && req.method === 'GET') {
    const dbStats = bridge.storage.stats();
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const host = {
      cpuCount: os.cpus().length, load: os.loadavg(), uptimeSec: Math.floor(os.uptime()),
      totalMb: Math.round(os.totalmem() / 1048576), freeMb: Math.round(os.freemem() / 1048576),
      processCpuMs: Math.round((cpu.user + cpu.system) / 1000),
      heapTotalMb: Math.round(mem.heapTotal / 1048576),
      externalMb: Math.round(mem.external / 1048576),
    };
    try {
      const dbPath = bridge.cfg.storage.dbPath;
      const disk = fs.statfsSync(dbPath);
      host.diskMb = Math.round(disk.blocks * disk.bsize / 1048576);
      host.diskFreeMb = Math.round(disk.bavail * disk.bsize / 1048576);
      host.dbBytes = fs.statSync(dbPath).size;
      host.walBytes = fs.statSync(dbPath + '-wal', { throwIfNoEntry: false })?.size ?? 0;
    } catch { /* An in-memory gateway has no database volume. */ }
    send(200, {
      ok: true,
      host,
      uptimeSec: Math.floor((bridge.now() - bridge.startedAt) / 1000),
      dryRun: bridge.cfg.behavior.dryRun,
      botQQ: bridge.botQQ,
      upstream: {
        url: bridge.cfg.upstream.url,
        connected: bridge.upstreamConnected,
        lastFrameAgeMs: bridge.lastUpstreamFrameAt ? bridge.now() - bridge.lastUpstreamFrameAt : null,
      },
      downstream: {
        primaryConnected: Boolean(bridge.primary && bridge.primary.readyState === WebSocket.OPEN),
        taps: bridge.taps.size,
        offlineBufferedChats: bridge.offlineBuffer.size,
      },
      queue: bridge.queue.depth(),
      storage: dbStats,
      counters: bridge.counters,
      smallLlm: bridge.smallLlm?.stats?.(bridge.now()) ?? null,
      wake: bridge.wakePipeline?.stats?.() ?? null,
      privateWindow: bridge.privateWindow?.status?.(bridge, bridge.now()) ?? null,
      providerAlerts: bridge.providerAlerts?.snapshot?.() ?? null,
      receiptAttribution: bridge.receiptAttribution?.stats?.() ?? null,
      biliRuntime: bridge.biliDelivery?.modeInfo?.() ?? null,
      memoryMb: {
        rss: Math.round(mem.rss / 1048576),
        heapUsed: Math.round(mem.heapUsed / 1048576),
      },
    });
    return true;
  }

  if (sub === '/wake-stats' && req.method === 'GET') {
    send(200, {
      ok: true,
      smallLlm: bridge.smallLlm?.stats?.(bridge.now()) ?? null,
      wake: bridge.wakePipeline?.stats?.() ?? null,
    });
    return true;
  }

  if (sub === '/private-window' && req.method === 'GET') {
    send(200, {
      ok: true,
      ...(bridge.privateWindow?.status?.(bridge, bridge.now()) ?? {
        config: { enabled: false, mode: 'off' },
        stats: { evaluated: 0, rotated: 0, observed: 0, blockedByReason: {} },
        rotatedSidCount: 0,
        chats: [],
        recentDecisions: [],
      }),
    });
    return true;
  }

  if (sub === '/budget-summary' && req.method === 'GET') {
    send(200, readBudget(bridge.now()));
    return true;
  }

  if (sub === '/model-route' && req.method === 'GET') {
    const chatId = url.searchParams.get('chatId') || '';
    if (!chatId) { send(400, { error: 'chatId required' }); return true; }
    const direct = bridge.storage.getModelRoute(chatId);
    if (direct) { send(200, direct); return true; }
    const global = bridge.storage.getModelRoute('global');
    send(200, global ? { ...global, chatId, inherited: true } : { chatId, provider: null, model: null });
    return true;
  }

  if (sub === '/models' && req.method === 'GET') {
    const hasCustom = Array.isArray(bridge.cfg.models) && bridge.cfg.models.length > 0;
    const catalog = hasCustom ? bridge.cfg.models : defaultModelCatalog;
    send(200, { models: catalog, source: hasCustom ? 'config' : 'default' });
    return true;
  }

  if (sub === '/model-routes' && req.method === 'GET') {
    send(200, { routes: bridge.storage.listModelRoutes() });
    return true;
  }

  if (sub === '/model-route' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const chatId = String(body.chatId ?? '');
    const provider = String(body.provider ?? '');
    const model = String(body.model ?? '');
    if (!chatId || !provider || !model) { send(400, { error: 'chatId/provider/model required' }); return true; }
    bridge.storage.setModelRoute(chatId, provider, model, bridge.now());
    send(200, { ok: true, chatId, provider, model });
    return true;
  }

  if (sub === '/model-route' && req.method === 'DELETE') {
    const chatId = url.searchParams.get('chatId') || '';
    if (!chatId) { send(400, { error: 'chatId required' }); return true; }
    bridge.storage.deleteModelRoute(chatId);
    send(200, { ok: true, chatId });
    return true;
  }

  if (sub === '/debug/targets' && req.method === 'GET') {
    if (bridge.upstreamConnected && !bridge.cfg.behavior.dryRun && Date.now() - (bridge.control.nameTime || 0) > 3600000) {
      bridge.control.nameTime = Date.now();
      await bridge.control.namesFromQQ().catch(() => {});
    }
    const targets = bridge.storage.getTargets();
    const names = parseTargetNames(bridge.runtimePaths.groupsPath);
    const biliLabel = (t) => {
      if (t.id === 'bili:owner' || t.id === 'bili:chat') return 'B站开发者私信';
      if (t.id.startsWith('bili:peer:')) return `B站访客 · ${t.id.slice(10)}`;
      if (t.id === 'bili:live') return 'B站直播间';
      if (t.id === 'bili:public' || t.id === 'bili:comment') return 'B站评论互动';
      return t.id;
    };
    const enrich = (t) => ({
      ...t,
      name: t.type === 'group' ? (names.groups[t.id] || bridge.control.label(t)) : t.type === 'bili' ? biliLabel(t) : bridge.control.label(t),
    });
    const biliMap = new Map(targets.filter((t) => t.type === 'bili').map((t) => [t.id, enrich(t)]));
    for (const [id, name] of [['bili:owner', 'B站开发者私信'], ['bili:live', 'B站直播间']]) {
      if (!biliMap.has(id)) {
        biliMap.set(id, { type: 'bili', id, lastActive: 0, messageCount: 0, lastSeq: 0, name });
      }
    }
    const privates = await Promise.all(
      targets.filter((t) => t.type === 'private').map(async (t) => {
        let name = bridge.control.label(t);
        if (!name && bridge.upstreamConnected && !bridge.cfg.behavior.dryRun) {
          name = await bridge.control.strangerName(t.id.slice(8));
        }
        if (!name) name = names.privates[t.id] || '';
        return { ...t, name: name || t.id };
      })
    );
    send(200, {
      count: targets.length,
      groups: targets.filter((t) => t.type === 'group').map(enrich),
      privates,
      bili: [...biliMap.values()],
    });
    return true;
  }

  if (sub === '/debug/sessions' && req.method === 'GET') {
    const chatId = url.searchParams.get('chatId') || '';
    if (!chatId) { send(400, { error: 'chatId required' }); return true; }
    const days = Math.max(1, Math.min(30, Number(url.searchParams.get('days')) || 1));
    const dir = bridge.cfg.behavior.commands?.sonar?.tokenUsageDir;
    if (!dir) { send(200, { chatId, days, sessions: [], summary: null, error: 'tokenUsageDir 未配置' }); return true; }
    send(200, collectTargetUsage(dir, chatId, days));
    return true;
  }

  if (sub === '/debug/injections' && req.method === 'GET') {
    const chatId = url.searchParams.get('chatId') || '';
    if (!chatId) { send(400, { error: 'chatId required' }); return true; }
    const limit = Number(url.searchParams.get('limit')) || 10;
    const items = bridge.storage.getInjections(chatId, limit);
    send(200, { chatId, count: items.length, items });
    return true;
  }

  if (sub === '/debug/memory' && req.method === 'GET') {
    const chatId = url.searchParams.get('chatId') || '';
    if (!chatId) { send(400, { error: 'chatId required' }); return true; }
    const limit = Number(url.searchParams.get('limit')) || 5;
    const items = bridge.storage.getMemoryRecalls(chatId, limit);
    send(200, { chatId, count: items.length, items });
    return true;
  }

  if (sub === '/debug/digests' && req.method === 'GET') {
    const items = bridge.dayDigest ? bridge.dayDigest.listRecent(bridge.now(), 3) : [];
    const openLoops = bridge.dayDigest ? bridge.dayDigest.listOpenLoops('', bridge.now()) : [];
    send(200, { count: items.length, items, openLoops });
    return true;
  }

  if (sub === '/debug/digest-warm' && req.method === 'POST') {
    if (!bridge.dayDigest) { send(400, { ok: false, error: 'dayDigest disabled' }); return true; }
    const body = await readJsonBody(req).catch(() => ({}));
    const result = await bridge.dayDigest.warmToday({ now: bridge.now(), force: Boolean(body.force) });
    send(200, result);
    return true;
  }

  if (sub === '/debug/introspects' && req.method === 'GET') {
    const chatId = url.searchParams.get('chatId') || '';
    if (!chatId) { send(400, { error: 'chatId required' }); return true; }
    const limit = Number(url.searchParams.get('limit')) || 5;
    const items = bridge.storage.getIntrospects(chatId, limit);
    send(200, { chatId, count: items.length, items });
    return true;
  }

  if (sub === '/debug/judge-logs' && req.method === 'GET') {
    const chatId = url.searchParams.get('chatId') || '';
    const limit = Number(url.searchParams.get('limit')) || 5;
    const items = bridge.storage.getJudgeLogs(chatId, limit);
    send(200, { chatId, count: items.length, items });
    return true;
  }

  if (sub === '/debug/persona' && req.method === 'GET') {
    const file = bridge.runtimePaths.personaPath;
    let text = '';
    try {
      if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf8');
    } catch { /* ignore */ }
    send(200, { path: file, chars: text.length, text });
    return true;
  }

  if (sub === '/debug/last-turn' && req.method === 'GET') {
    const chatId = url.searchParams.get('chatId') || '';
    if (!chatId) { send(400, { error: 'chatId required' }); return true; }
    const groupMode = bridge.storage.getGroupMode(chatId);
    const modelRoute = bridge.storage.getModelRoute(chatId);
    const turn = bridge.storage.getTurnContext({ chatId, limit: 15, bootstrapLimit: 12, consume: false, now: bridge.now() });
    const recentTriggers = bridge.logger.tail({ type: 'audit', chatId, lines: 30 })
      .filter((r) => r.action === 'forwarded')
      .map((r) => ({ at: r.ts, mid: r.msgId, uid: r.uid, reason: r.triggerReason, flags: r.annotations, mergedCount: r.mergedCount, latencyMs: r.latencyMs }));
    send(200, {
      chatId,
      groupMode,
      modelRoute: modelRoute ?? null,
      turn: { mid: turn.mid, lastSeq: turn.lastSeq, nextSeq: turn.nextSeq, annotations: turn.annotations, deltaMessages: turn.deltaMessages },
      recentTriggers,
      sceneTag: null,
      moodContext: null,
    });
    return true;
  }

  if (sub === '/logs' && req.method === 'GET') {
    const type = url.searchParams.get('type') === 'audit' ? 'audit' : 'gateway';
    const lines = Number(url.searchParams.get('lines') || 50);
    const chatId = url.searchParams.get('chatId') || '';
    const level = url.searchParams.get('level') || '';
    const traceId = url.searchParams.get('traceId') || '';
    const items = bridge.logger.tail({ type, lines, chatId, level, traceId });
    send(200, { type, count: items.length, items });
    return true;
  }

  if (sub === '/audit/delivery' && req.method === 'GET') {
    const hasToken = Boolean(bridge.cfg.http?.accessToken || bridge.cfg.downstream?.accessToken);
    if (!isLoopback && !hasToken) {
      send(403, { error: 'loopback or token required' });
      return true;
    }
    const dbPath = bridge.cfg.storage?.dbPath;
    if (!dbPath || dbPath === ':memory:') {
      send(400, { error: 'sqlite db unavailable' });
      return true;
    }
    const now = bridge.now();
    const rawDays = url.searchParams.get('sinceDays');
    let sinceMs = now - 86_400_000;
    if (rawDays !== null && rawDays !== '') {
      const parsedDays = Number(rawDays);
      if (!Number.isFinite(parsedDays) || parsedDays < 0) {
        send(400, { error: 'invalid sinceDays' });
        return true;
      }
      if (parsedDays === 0) sinceMs = null;
      else sinceMs = now - Math.min(30, Math.max(0.01, parsedDays)) * 86_400_000;
    }
    const rawSlow = Number(url.searchParams.get('slowMs') || 5000);
    const slowMs = Number.isFinite(rawSlow) && rawSlow >= 1 ? Math.floor(rawSlow) : 5000;
    const dataDir = path.dirname(dbPath);
    const report = auditSqliteReadOnly({
      gatewayDbPath: dbPath,
      healthDbPath: path.join(dataDir, 'health-history.db'),
      healthKeyPath: path.join(dataDir, 'health-history.key'),
      auditLogDir: bridge.cfg.logging?.dir || '',
      sinceMs,
      slowMs,
      now,
    });
    send(200, report);
    return true;
  }

  if (sub === '/ops/provider-alerts' && req.method === 'GET') {
    const hasToken = Boolean(bridge.cfg.http?.accessToken || bridge.cfg.downstream?.accessToken);
    if (!isLoopback && !hasToken) {
      send(403, { error: 'loopback or token required' });
      return true;
    }
    const rawLimit = Number(url.searchParams.get('limit') || 32);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 32;
    send(200, {
      ok: true,
      snapshot: bridge.providerAlerts?.snapshot?.() ?? null,
      recentEvents: bridge.providerAlerts?.recentEvents?.(limit) ?? [],
    });
    return true;
  }

  if (sub === '/ops/receipt-attribution' && req.method === 'GET') {
    const hasToken = Boolean(bridge.cfg.http?.accessToken || bridge.cfg.downstream?.accessToken);
    if (!isLoopback && !hasToken) {
      send(403, { error: 'loopback or token required' });
      return true;
    }
    const rawLimit = Number(url.searchParams.get('limit') || 32);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 32;
    send(200, {
      ok: true,
      stats: bridge.receiptAttribution?.stats?.() ?? null,
      pendingReviews: bridge.receiptAttribution?.listPendingReviews?.(limit) ?? [],
    });
    return true;
  }

  if (sub === '/qzone/daily-stream' && req.method === 'GET') {
    const hasToken = Boolean(bridge.cfg.http?.accessToken || bridge.cfg.downstream?.accessToken);
    if (!isLoopback && !hasToken) {
      send(403, { error: 'loopback or token required' });
      return true;
    }
    const rawMax = Number(url.searchParams.get('maxBytes') || 18000);
    const maxBytes = Number.isFinite(rawMax) ? Math.min(40000, Math.max(2000, Math.floor(rawMax))) : 18000;
    const now = bridge.now();
    const nowSec = Math.floor(now / 1000);
    const dk = logicalDayKey(nowSec);
    const startSec = logicalDayStart(dk);
    const { logicalDate, mmdd } = fmtCstDateParts(startSec + 14400);
    const db = bridge.storage?.db;
    if (!db) {
      send(400, { error: 'storage unavailable' });
      return true;
    }
    const names = parseTargetNames(bridge.runtimePaths?.groupsPath);
    const labelFor = (cid) => {
      if (cid === 'bili:owner' || cid === 'bili:chat') return 'B站私信(主人)';
      if (cid.startsWith('bili:peer:')) return 'B站访客';
      if (cid.startsWith('bili:')) return 'B站互动';
      if (cid.startsWith('group:')) return names.groups[cid] || bridge.control?.label?.({ type: 'group', id: cid }) || '群聊';
      if (cid.startsWith('private:')) return bridge.control?.label?.({ type: 'private', id: cid }) || names.privates[cid] || '私聊';
      return '会话';
    };

    const digests = bridge.dayDigest?.listToday?.(now) || [];
    const headerLines = [`# 今日记忆流（逻辑日 ${logicalDate}，04:00 CST 起）`];
    let digestCount = 0;
    for (const d of digests) {
      const sum = sanitizeQzoneLine(d.summary);
      if (!sum) continue;
      digestCount += 1;
      headerLines.push(`- [${labelFor(d.chat_id)}·便签] ${sum}`);
    }

    const hasRevoked = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='whale_revoked'").get());
    const revokedClause = hasRevoked
      ? 'AND NOT EXISTS (SELECT 1 FROM whale_revoked rv WHERE rv.scope = m.chat_id AND rv.mid = m.message_id)'
      : '';
    const rows = db.prepare(`
      SELECT m.chat_id, m.ts, m.nick, m.is_bot, m.raw_text
      FROM messages m
      WHERE m.ts >= ? ${revokedClause}
        AND (m.chat_id LIKE 'group:%' OR m.chat_id LIKE 'private:%' OR m.chat_id LIKE 'bili:%')
      ORDER BY m.ts DESC, m.seq DESC
      LIMIT 600
    `).all(startSec);

    const kept = [];
    const chats = new Set();
    let usedBytes = Buffer.byteLength(headerLines.join('\n') + '\n\n', 'utf8');
    for (const r of rows) {
      const text = sanitizeQzoneLine(r.raw_text);
      if (!text) continue;
      const who = Number(r.is_bot) === 1 ? '我' : (String(r.nick || '').trim() || '对方');
      const line = `[${fmtCstHHMM(r.ts)} ${who}] ${text}`;
      const lineBytes = Buffer.byteLength(line + '\n', 'utf8');
      if (usedBytes + lineBytes > maxBytes) break;
      usedBytes += lineBytes;
      kept.push({ chatId: r.chat_id, line });
      chats.add(r.chat_id);
    }
    kept.reverse();

    const byChat = new Map();
    for (const item of kept) {
      if (!byChat.has(item.chatId)) byChat.set(item.chatId, []);
      byChat.get(item.chatId).push(item.line);
    }
    const bodyParts = [...headerLines];
    for (const [cid, lines] of byChat) {
      bodyParts.push('', `## ${labelFor(cid)}（${lines.length} 条）`, ...lines);
    }
    const streamText = bodyParts.join('\n');
    send(200, {
      ok: true,
      dayKey: dk,
      logicalDate,
      mmdd,
      chatCount: chats.size,
      messageCount: kept.length,
      digestCount,
      hasActivity: kept.length > 0 || digestCount > 0,
      streamText,
    });
    return true;
  }

  return false;
}
