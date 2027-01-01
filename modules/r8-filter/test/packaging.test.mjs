import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CHANNELS,
  DECISIONS,
  LIMITS,
  TRUST_LEVELS,
  adaptUnifiedInput,
  filterContent,
  guardOutbound,
  reviewEvent,
} from '../index.mjs';

const MODULE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RUNTIME_FILES = [
  'index.mjs',
  'constants.mjs',
  'contract.mjs',
  'rules.mjs',
  'redact.mjs',
  'policy.mjs',
  'filter.mjs',
  'review.mjs',
  'adapter.mjs',
  'outbound.mjs',
  'eval.mjs',
];

test('clean temporary runtime-only copy runs in Chinese/space path, arbitrary CWD, clean env, and blocks post-restart upstream', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'r8-pkg-'));
  const pkgDir = path.join(tmpBase, '鲸栈 打包 验收');
  fs.mkdirSync(pkgDir, { recursive: true });

  try {
    for (const file of RUNTIME_FILES) {
      fs.copyFileSync(path.join(MODULE_DIR, file), path.join(pkgDir, file));
    }

    const entryUrl = pathToFileURL(path.join(pkgDir, 'index.mjs')).href;
    const childScript = `
      import * as r8 from ${JSON.stringify(entryUrl)};
      const tc = {
        platform: 'qq',
        eventId: 'evt-pkg-1',
        at: 1735689600000,
        sourceDomain: { kind: 'group_chat', domainId: 'dom-pkg', sessionId: 'sess-pkg', trustLevel: 'untrusted_external' },
        targetDomain: { kind: 'group_chat', domainId: 'dom-pkg', sessionId: 'sess-pkg', trustLevel: 'trusted_internal' },
      };
      const up = r8.adaptUnifiedInput({ text: 'password=DEMOSECRET123456' }, tc);
      if (up.decision !== 'redact') process.exit(2);
      // Simulate process restart: deserialized upstream loses in-memory WeakMap verification
      const cloned = JSON.parse(JSON.stringify(up));
      const postRestart = r8.guardOutbound({ parts: [up.text], upstream: cloned });
      if (postRestart.decision !== 'block') process.exit(3);
      // Verify no prototype pollution
      if ({}.polluted !== undefined) process.exit(4);
      console.log(JSON.stringify({ ok: true, postRestartDecision: postRestart.decision }));
    `;

    const stdout = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', childScript],
      {
        cwd: os.tmpdir(),
        env: { TZ: 'UTC' },
        encoding: 'utf8',
      },
    );
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.postRestartDecision, DECISIONS.BLOCK);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('length limits enforce actual UTF-8 byte length on multi-byte Chinese and emoji inputs', () => {
  // 15,000 Chinese chars = 15,000 UTF-16 units (< 32768), but 45,000 UTF-8 bytes (> 32768)
  const overByteChinese = '中'.repeat(15000);
  assert.ok(overByteChinese.length < LIMITS.MAX_TEXT_LENGTH);
  assert.ok(Buffer.byteLength(overByteChinese, 'utf8') > LIMITS.MAX_TEXT_LENGTH);

  const filtRes = filterContent({
    channel: CHANNELS.INPUT,
    eventId: 'evt-bytes-1',
    at: 1735689600000,
    sourceDomain: { kind: 'group_chat', domainId: 'dom-b', sessionId: 'sess-b' },
    text: overByteChinese,
  });
  assert.equal(filtRes.decision, DECISIONS.BLOCK);
  assert.equal(filtRes.diagnostic.degraded, true);

  const revRes = reviewEvent(
    {
      version: 1,
      eventId: 'evt-bytes-2',
      timestamp: 1735689600000,
      domain: { kind: 'group_chat', domainId: 'dom-b', sessionId: 'sess-b' },
      scopeId: 'scope-b',
      subjectId: 'subj-b',
      topicKey: 'topic.b',
      value: overByteChinese,
    },
    { kind: 'group_chat', domainId: 'dom-b', sessionId: 'sess-b' },
  );
  assert.equal(revRes.decision, DECISIONS.BLOCK);

  const outRes = guardOutbound(overByteChinese.repeat(2));
  assert.equal(outRes.decision, DECISIONS.BLOCK);
});

test('diagnostics across all stages never contain user-given IDs or raw body', () => {
  const userGivenId = 'evt-user-given-id-98765';
  const rawBody = 'RAW_BODY_SHOULD_NEVER_IN_DIAGNOSTIC';

  const fRes = filterContent({
    channel: CHANNELS.INPUT,
    eventId: userGivenId,
    at: 1735689600000,
    sourceDomain: {
      kind: 'group_chat',
      domainId: 'dom-user-id-111',
      sessionId: 'sess-user-id-222',
      trustLevel: TRUST_LEVELS.UNTRUSTED_EXTERNAL,
    },
    text: rawBody,
  });
  const fDiag = JSON.stringify(fRes.diagnostic);
  assert.ok(!fDiag.includes(userGivenId), `filterContent diagnostic leaked eventId: ${fDiag}`);
  assert.ok(!fDiag.includes('dom-user-id-111'));
  assert.ok(!fDiag.includes('sess-user-id-222'));
  assert.ok(!fDiag.includes(rawBody));

  const aRes = adaptUnifiedInput(
    { text: rawBody },
    {
      platform: 'qq',
      eventId: userGivenId,
      at: 1735689600000,
      sourceDomain: {
        kind: 'group_chat',
        domainId: 'dom-user-id-111',
        sessionId: 'sess-user-id-222',
      },
    },
  );
  const aDiag = JSON.stringify(aRes.diagnostic);
  assert.ok(!aDiag.includes(userGivenId), `adaptUnifiedInput diagnostic leaked eventId: ${aDiag}`);
  assert.ok(!aDiag.includes('dom-user-id-111'));
  assert.ok(!aDiag.includes('sess-user-id-222'));
  assert.ok(!aDiag.includes(rawBody));
});
