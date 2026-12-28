import test from 'node:test';
import assert from 'node:assert/strict';
import { InboundQueue } from '../src/queue.mjs';

test('InboundQueue merges per-sender, extends countdown, and bypasses slash commands', async () => {
  const delivered = [];
  const q = new InboundQueue({
    initialDelayMs: 40,
    extendMs: 25,
    capMs: 60,
    maxWaitMs: 120,
    onDeliver: (item, stats) => {
      delivered.push({
        uid: String(item.event.user_id),
        raw: item.event.raw_message,
        mergedCount: stats.mergedCount,
        triggered: item.meta.triggered,
        reason:item.meta.triggerReason,mid:item.event.message_id,
      });
    },
  });

  // Non-trigger without active slot passes immediately
  await q.push('group:1', { event: { user_id: 1, raw_message: '路过' }, meta: { triggered: false } }, { isTrigger: false });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].triggered, false);

  // Triggered countdown starts; second user chatter rides along; first user extends
  const p1 = q.push('group:1', {
    event: { user_id: 10, message_id: 'm1', time: 1, message: [{ type: 'text', data: { text: '第一句' } }], raw_message: '第一句' },
    meta: { triggered: true, flags: [],triggerReason:'at' },
  }, { isTrigger: true });

  const p2 = q.push('group:1', {
    event: { user_id: 20, message_id: 'm2', time: 2, message: [{ type: 'text', data: { text: '插话' } }], raw_message: '插话' },
    meta: { triggered: false, flags: [] },
  }, { isTrigger: false });

  const p3 = q.push('group:1', {
    event: { user_id: 10, message_id: 'm3', time: 3, message: [{ type: 'text', data: { text: '第二句' } }], raw_message: '第二句' },
    meta: { triggered: true, flags: [],triggerReason:'random_poke' },
  }, { isTrigger: true });

  // Bypass command delivers immediately even while slot is open
  await q.push('group:1', {
    event: { user_id: 99, message_id: 'm4', raw_message: '/status' },
    meta: { triggered: true },
  }, { bypassMerge: true });

  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].raw, '/status');

  await Promise.all([p1, p2, p3]);
  assert.equal(delivered.length, 4);

  const u10 = delivered.find((d) => d.uid === '10' && d.mergedCount === 2);
  const u20 = delivered.find((d) => d.uid === '20');
  assert.ok(u10);
  assert.equal(u10.reason,'at');
  assert.equal(u10.mid,'m3');
  assert.equal(u10.raw, '第一句\n第二句');
  assert.equal(u10.triggered, true);
  assert.ok(u20);
  assert.equal(u20.triggered, false);
  q.stop();
});
