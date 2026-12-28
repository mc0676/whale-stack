#!/usr/bin/env node
/**
 * Offline replay evaluator for WakePipeline Mode A (zero paid calls by default).
 *
 * Input JSONL schema (one anonymized event per line):
 *   { "chatId": "group:1", "mid": "101", "userId": "u1", "nick": "A", "ts": 1700000000000,
 *     "text": "...", "reason": "at|keyword:x|attention|random_poke|", "coreReplied": true|false|null,
 *     "moodHint": "neutral|tighten|relax", "windowFactor": 1 }
 *
 * Usage:
 *   node scripts/replay-wake-gate.mjs --input replay.jsonl [--mock] [--min-messages 4] [--window-ms 20000] [--cooldown-ms 90000]
 */
import fs from 'node:fs';
import { SmallLlmClient } from '../src/small-llm.mjs';
import { WakePipeline } from '../src/wake-pipeline.mjs';

function parseArgs(argv) {
  const args = { input: '', mock: true, minMessages: 4, minMessagesOnWindow: 2, windowMs: 20_000, cooldownMs: 90_000, hourlyLimit: 6, llmPath: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--input') args.input = argv[++i] || '';
    else if (a === '--llm') { args.llmPath = argv[++i] || ''; args.mock = false; }
    else if (a === '--mock') args.mock = true;
    else if (a === '--min-messages') args.minMessages = Number(argv[++i]) || 4;
    else if (a === '--window-ms') args.windowMs = Number(argv[++i]) || 20_000;
    else if (a === '--cooldown-ms') args.cooldownMs = Number(argv[++i]) || 90_000;
    else if (a === '--hourly-limit') args.hourlyLimit = Number(argv[++i]) || 6;
  }
  return args;
}

function mockRunner(payload) {
  // Heuristic dry-run classifier for offline wiring verification only (zero cost).
  const text = String(payload.prompt || '');
  const candidateLine = text.match(/候选编号=([^\n]+)/)?.[1] || '';
  const ids = candidateLine.split(',').filter(Boolean);
  const addressed = /洄|\?|？|在吗/.test(text.split('\n').slice(-4).join(' '));
  return {
    ok: true,
    json: addressed
      ? { speak: true, reason: 'addressed', targetMid: ids.at(-1) || '', confidence: 0.8 }
      : { speak: false, reason: 'chatter', targetMid: '', confidence: 0.85 },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input || !fs.existsSync(args.input)) {
    console.error('Usage: node scripts/replay-wake-gate.mjs --input <events.jsonl> [--mock | --llm <llm.mjs>]');
    process.exit(1);
  }
  const lines = fs.readFileSync(args.input, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const events = lines.map((l) => JSON.parse(l));

  let simNow = events[0]?.ts || Date.now();
  const smallLlm = new SmallLlmClient({
    llmPath: args.llmPath,
    now: () => simNow,
    runner: args.mock ? mockRunner : null,
  });

  const woke = new Map();
  const outcomeMap = new Map();
  const pipeline = new WakePipeline({
    smallLlm,
    now: () => simNow,
    onWake: async (item) => {
      woke.set(`${item.meta.chatId}/${item.meta.messageId}`, item.meta);
    },
  });

  const triggerCfg = {
    at: true,
    reply: true,
    keywords: ['洄'],
    wakeGate: {
      enabled: true,
      shadow: false,
      observeKeywords: false,
      minMessages: args.minMessages,
      minMessagesOnWindow: args.minMessagesOnWindow,
      windowMs: args.windowMs,
      cooldownMs: args.cooldownMs,
      hourlyLimit: args.hourlyLimit,
    },
  };

  let legacyAmbientTurns = 0;
  let legacyAmbientSilent = 0;
  let legacyAmbientReplied = 0;

  for (const ev of events) {
    simNow = Number(ev.ts) || simNow;
    const key = `${ev.chatId}/${ev.mid}`;
    if (typeof ev.coreReplied === 'boolean') outcomeMap.set(key, ev.coreReplied);
    const reason = String(ev.reason || '');
    if (reason === 'attention' || reason === 'random_poke') {
      legacyAmbientTurns += 1;
      if (ev.coreReplied === true) legacyAmbientReplied += 1;
      else if (ev.coreReplied === false) legacyAmbientSilent += 1;
    }

    const msg = {
      message_id: String(ev.mid),
      user_id: String(ev.userId || '1'),
      sender: { nickname: ev.nick || 'member' },
      message: reason === 'at'
        ? [{ type: 'at', data: { qq: 'bot' } }, { type: 'text', data: { text: ev.text || '' } }]
        : [{ type: 'text', data: { text: ev.text || '' } }],
      raw_message: ev.text || '',
    };
    const res = pipeline.evaluateInbound({
      msg,
      chatId: ev.chatId,
      chatType: 'group',
      messageId: String(ev.mid),
      userId: String(ev.userId || '1'),
      nick: ev.nick || 'member',
      isAdmin: Boolean(ev.isAdmin),
      full: ev.text || '',
      botQQ: 'bot',
      groupMode: { at: true, keyword: true, random: true },
      triggerCfg,
      pokeCfg: { enabled: true, rate: 0.03, cooldownMs: 300_000 },
      previousTurn: ev.windowFactor < 1 ? { sid: 's', at: simNow - 1_000_000, requests: [{ input: 35_000 }] } : null,
      moodSnap: ev.moodHint === 'tighten' ? { fatigue: 80 } : ev.moodHint === 'relax' ? { curiosity: 80 } : null,
      nowMs: simNow,
    });
    if (res.trig.triggered) woke.set(key, res.trig);
    await pipeline.flushPending();
  }
  pipeline.stop();

  let blockedSilent = 0;
  let missedReply = 0;
  for (const ev of events) {
    if (!['attention', 'random_poke'].includes(String(ev.reason || ''))) continue;
    const key = `${ev.chatId}/${ev.mid}`;
    const wouldWake = woke.has(key);
    if (!wouldWake && ev.coreReplied === false) blockedSilent += 1;
    if (!wouldWake && ev.coreReplied === true) missedReply += 1;
  }

  const st = pipeline.stats();
  console.log(JSON.stringify({
    mode: args.mock ? 'mock' : 'llm',
    totalEvents: events.length,
    tiers: st.tiers,
    gate: st.gate,
    legacyAmbientTurns,
    legacyAmbientReplied,
    legacyAmbientSilent,
    blockedSilent,
    missedReply,
    silentBlockRate: legacyAmbientSilent ? Number((blockedSilent / legacyAmbientSilent).toFixed(3)) : null,
    replyMissRate: legacyAmbientReplied ? Number((missedReply / legacyAmbientReplied).toFixed(3)) : null,
    smallLlm: smallLlm.stats(simNow),
  }, null, 2));
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
