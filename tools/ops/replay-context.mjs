// Offline adapter replay. Transport envelopes are reconstructed, message content is unchanged.
import { GatewayStorage } from '../../bridge/src/storage.mjs';
import { conversationIndex } from '../../bridge/src/conversation-index.mjs';
import { memoryView, packEvidence } from '../../bridge/src/memory-view.mjs';
import { prepareDelta } from '../../memory/tools/deepseek-delta.mjs';
import { apply } from '../../bridge/adapters/dsh-bridge-context/index.js';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const rows = JSON.parse(readFileSync(0, 'utf8'));
const db = new GatewayStorage(':memory:');
const current = rows.at(-1);
const previous = rows.slice(1, -2).findLast(r => r.triggered && !r.is_bot && r.message_id);
assert(previous && current.triggered && !current.is_bot);
const chatId = current.chat_id;
const index = conversationIndex(chatId, rows);
const humans = rows.filter(r => !r.is_bot && r.message_id && /^[1-9]\d*$/.test(r.user_id));
const authors = new Set(humans.map(r => String(r.user_id)));
let repeat = 0;
let linked = 0;
let ranked = 0, packed = 0, verified = 0, cross = 0;
for (const r of humans) {
  const profile = index.speakerBefore(r.message_id);
  const prior = humans.filter(x => x.seq < r.seq && String(x.user_id) === profile.qq);
  assert(profile.qq === String(r.user_id) && profile.previousCount === prior.length);
  assert(profile.last?.seq === prior.at(-1)?.seq);
  const view = memoryView(chatId, rows, r.message_id, () => true);
  assert.equal(view.history(profile.qq).total, prior.length);
  const date = x => new Date(x.ts * 1000).toLocaleDateString('en-CA', {timeZone:'Asia/Shanghai'});
  assert.equal(view.today().total, prior.filter(x => date(x) === date(r)).length);
  assert(!view.source(r.message_id));
  assert(!memoryView(chatId, rows, r.message_id, () => false));
  const narrow = memoryView(chatId, rows, r.message_id, x => x === r);
  assert(!narrow.parent && !narrow.rank().length && !narrow.history(profile.qq).total);
  assert(!view.pack({budget: 240}).text);
  const hits = view.rank();
  if (Object.hasOwn(r, 'reply_id')) verified++;
  cross += hits.filter(h => h.route === 'topic').length;
  if (r.reply_id != null && index.source(r.reply_id)?.seq < r.seq) {
    assert(view.parent?.mid === String(r.reply_id));
    assert(view.parent.storedText === index.source(r.reply_id).storedText);
    const hidden = memoryView(chatId, rows, r.message_id, x => String(x.message_id) !== String(r.reply_id));
    assert(!hidden.parent && !hidden.source(r.reply_id));
    assert(hits.every(h => h.item.mid !== view.parent.mid));
  }
  ranked += hits.length;
  assert.equal(new Set(hits.map(h => h.root)).size, hits.length);
  assert(hits.every(h => h.item.seq < r.seq && (h.direct || h.score >= .45)));
  // UTF-8 bytes exercise the budget boundary, not a model token measurement.
  const countTokens = s => Buffer.byteLength(s);
  const result = view.pack({countTokens, budget: 500});
  assert(result.entries.length <= 2 && result.tokens <= 240 && result.tokens === countTokens(result.text));
  packed += result.entries.length;
  const excluded = new Set(hits.map(h => h.item.mid));
  assert(!view.pack({countTokens, budget: 240, excluded}).entries.some(id => excluded.has(id)));
  if (prior.length) repeat++;
  const source = index.source(r.message_id);
  assert(source.storedText === r.raw_text);
  if (source.replyAuthor) {
    const parent = index.source(source.replyId);
    assert(parent.author === source.replyAuthor && parent.seq < source.seq);
    assert(index.thread(source.mid).total >= 2);
    linked++;
  }
}
for (const qq of authors) {
  const expected = humans.filter(r => String(r.user_id) === qq);
  let before, found = [];
  do {
    const p = index.history(qq, { before, limit: 2 });
    assert.equal(p.total, expected.length);
    found = p.entries.concat(found);
    before = p.nextBefore;
  } while (before != null);
  assert(found.every((x, i) => x.seq === expected[i].seq) && found.length === expected.length);
}
// Test serialization independently of relevance, using only real stored rows.
const countTokens = s => Buffer.byteLength(s);
const opts = {chatId, canUse: () => true, inputLimit: 1500,
  countTokens: messages => Buffer.byteLength(JSON.stringify(messages))};
const draft = prepareDelta(rows, opts);
assert(draft && draft.tokens <= 1500 && draft.max_tokens === 300);
assert.equal(prepareDelta(rows, opts).batch, draft.batch);
assert(!prepareDelta(rows, {...opts, canUse: () => false}));
assert(!prepareDelta(rows, {...opts, after: current.seq}));
assert.throws(() => draft.validate('{"changes":[{"refs":[0]}]}'));
assert.deepEqual(draft.validate('{"changes":[]}'), []);
const records = JSON.parse(draft.messages[1].content);
assert(records.every(x => x.who === '鱼' || /^p\d+$/.test(x.who)));
console.log('offline delta', {records: records.length, through: draft.through <= current.seq});
const evidence = humans.map(r => ({item: index.source(r.message_id)})).filter(h => h.item.storedText);
const sample = packEvidence(evidence, {countTokens, budget: 500});
assert(sample.entries.length > 0 && sample.entries.length <= 2 && sample.tokens <= 240);
const one = evidence.filter(h => h.item.mid === sample.entries[0]);
const size = packEvidence(one, {countTokens, budget: 240}).tokens;
assert(!packEvidence(one, {countTokens, budget: size - 1}).text);
assert(packEvidence(one, {countTokens, budget: size}).tokens === size);
assert(!packEvidence(one, {countTokens: () => 241, budget: 500}).text);
console.log('person index', {authors: authors.size, checked: humans.length, repeat, verified, linked, cross, ranked, packed, budgetChecks: 3});
const asMessage = r => ({
  chatId: r.chat_id, chatType: r.chat_type, userId: r.user_id, nick: r.nick,
  isAdmin: r.is_admin, isBot: r.is_bot, triggered: r.triggered, messageId: r.message_id,
  ts: r.ts, textSummary: r.text_summary, rawText: r.raw_text,
});
let step;
const requests = [];
const originalFetch = globalThis.fetch;
try {
  for (const r of rows) {
    assert(r.chat_id === chatId && r.chat_type === 'group');
    assert(db.recordMessage(asMessage(r)).inserted);
  }
  assert(!db.recordMessage(asMessage(current)).inserted);
  globalThis.fetch = async url => {
    const u = new URL(url);
    if (u.pathname !== '/turn-context') return new Response(null, {status: 404});
    const q = u.searchParams;
    const result = db.getTurnContext({
      chatId: q.get('chatId'), mid: q.get('mid'), consume: q.get('consume') === '1',
      limit: Number(q.get('limit')),
    });
    requests.push(result);
    return Response.json(result);
  };
  apply({
    on(event, fn) { if (event === 'agent/pre-step') step = fn; return () => {}; },
    systemPrompt: { context() { return () => {}; }, section() { return () => {}; } },
  }, { bridgeUrl: 'http://offline.invalid', extraGuidance: '' });
  const agent = { session: { id: chatId.replace(/^group:/, 'onebot-group-') } };
  async function replay(row) {
    const input = { role: 'user', content: [
      { type: 'text', text: `<user_message mid="${row.message_id}">${row.raw_text}</user_message>` },
    ] };
    const decision = await step({agent}, async () => ({ kind: 'enter', messages: [input] }));
    assert(decision.messages.at(-1) === input);
    const delta = requests.at(-1);
    assert(delta && delta.mid === String(row.message_id));
    const expected = rows.slice(delta.lastSeq, rows.indexOf(row)).slice(delta.lastSeq ? -15 : -12);
    assert.equal(delta.deltaMessages.length, expected.length);
    assert(delta.deltaMessages.every((item, i) => item.text === expected[i].text_summary));
    assert.equal(decision.messages.length, expected.length ? 2 : 1);
    if (expected.length) {
      const injected = decision.messages[0];
      assert(injected.role === 'user' && injected.source.kind === 'plugin:dsh-bridge-context');
      assert(expected.every(r => injected.content[0].text.includes(r.text_summary)));
    }
    return expected.length;
  }
  const boot = await replay(previous);
  const delta = await replay(current);
  const retry = await replay(current);
  assert(boot && delta && !retry);
  const skipped = rows.indexOf(current) - rows.indexOf(previous) - 1 - delta;
  console.log('context', { rows: rows.length, boot, delta, skipped, retry, duplicateRejected: true });
} finally {
  globalThis.fetch = originalFetch;
  db.close();
}
