import test from 'node:test';
import assert from 'node:assert/strict';
import { browserTool, browserSummary } from '../src/browser-tool.mjs';

test('browser operations require an owner session and use fixed helpers', async () => {
  const calls = [];
  const session = 'a'.repeat(24);
  const ctx = {
    cfg: { behavior: { dryRun: false } }, botQQ: '100000002', now: Date.now,
    isOwnerAuthorizedTurn: id => id === 'private:100000001',
    runExec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { stdout: args[0] === 'open' ? JSON.stringify({ session }) : '{}' };
    },
    handleOwnerDm: async body => ({ body: { kind: body.kind } }),
  };
  const run = (op, fields = {}) => browserTool(ctx, {
    op, session, chatId: 'private:100000001', sessionId: 'onebot-private-100000001-s1', ...fields,
  });
  const url = 'https://haiguitang.net/';
  assert.equal((await run('open',{ url, chatId: 'group:1' })).error, 'owner_only');
  assert.equal((await run('open',{ url: 'file:///etc' })).error, 'invalid_url');
  assert.equal((await run('read')).error, 'unknown_session');
  assert.equal((await run('open',{ url: url+'@'+ctx.botQQ })).session, session);
  const summary=browserSummary(ctx,session);
  assert.equal(summary.host,'haiguitang.net');
  assert.ok(summary.secondsLeft>0 && summary.secondsLeft<=660);
  assert.deepEqual(Object.keys(summary).sort(),['host','secondsLeft','session']);
  assert.deepEqual(calls[0], ['/usr/local/bin/whale-browser','open',url]);
  assert.equal((await run('read',{sessionId:'onebot-private-100000001-s2'})).error, 'unknown_session');
  for (const op of ['worker','mail_fill','pause','bash']) assert.equal((await run(op)).error, 'invalid_operation');
  assert.equal((await run('click',{ref:'--help'})).error, 'invalid_ref');
  assert.equal((await run('fill',{ref:'@e1',value:'--help'})).error, 'invalid_value');
  assert.equal(calls.length, 1);
  for (const op of ['mail_arm','mail_wait','mail_status','gui_status','gui_room','gui_shot']) {
    await run(op);
    const [kind, action] = op.split('_');
    assert.deepEqual(calls.at(-1).slice(0,2), ['/usr/local/bin/whale-'+kind,action]);
  }
  assert.equal((await run('handoff')).kind,'handoff');
  assert.equal((await run('gui_open',{url})).kind,'gui');
  assert.equal((await run('gui_reconnect')).kind,'gui');
  await run('close');
  assert.equal((await run('read')).error,'unknown_session');
  ctx.cfg.behavior.dryRun = true;
  assert.equal((await run('open',{url})).error,'dry_run');
});
