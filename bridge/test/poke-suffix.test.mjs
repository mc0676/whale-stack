import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WhaleBridge, extractPokeSuffix } from '../src/bridge.mjs';
import { normalizeConfig } from '../src/config.mjs';

test('extractPokeSuffix parses raw_info action+suffix, flat fields, empty defaults, and clamps length', () => {
  const botQQ = '999888777';
  assert.equal(
    extractPokeSuffix({
      raw_info: [
        { type: 'qq', uid: '123456' },
        { type: 'nor', txt: '拍了拍' },
        { type: 'qq', uid: botQQ },
        { type: 'nor', txt: '的肩膀' },
        { type: 'img', src: 'x' },
      ],
    }, botQQ),
    '拍了拍我的肩膀',
  );
  assert.equal(
    extractPokeSuffix({ action: '拍了拍', suffix: '的小脑袋' }, botQQ),
    '拍了拍我的小脑袋',
  );
  assert.equal(extractPokeSuffix({ suffix: '并递了一杯茶' }, botQQ), '并递了一杯茶');
  assert.equal(extractPokeSuffix({ action: '戳了戳', suffix: '' }, botQQ), '');
  assert.equal(extractPokeSuffix({ suffix: '啊'.repeat(60) }, botQQ).length, 40);
});

test('handlePokeNotice preserves deduplicated suffix text in merged pseudo-message', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-poke-suf-'));
  const cfg = normalizeConfig({
    upstream: { url: '' },
    downstream: { listen: '127.0.0.1:0', path: '/onebot/v11/ws', accessToken: '' },
    storage: { dbPath: path.join(tmpDir, 'gw.db') },
    logging: { dir: tmpDir, console: false, audit: false },
    behavior: { dryRun: false, botQQ: '999888777', pokeMerge: { enabled: true, windowMs: 60000 } },
  });
  const bridge = new WhaleBridge(cfg);
  const relayed = [];
  bridge.relayTriggeredToPrimary = (chatId, raw) => relayed.push({ chatId, msg: JSON.parse(raw) });
  try {
    bridge.handlePokeNotice({
      post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      group_id: 200000001, user_id: 111222333, target_id: 999888777,
      raw_info: [{ type: 'qq', uid: '111222333' }, { type: 'nor', txt: '捏了捏' }, { type: 'qq', uid: '999888777' }, { type: 'nor', txt: '的脸' }],
    });
    bridge.handlePokeNotice({
      post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      group_id: 200000001, user_id: 444555666, target_id: 999888777,
      raw_info: [{ type: 'qq', uid: '444555666' }, { type: 'nor', txt: '捏了捏' }, { type: 'qq', uid: '999888777' }, { type: 'nor', txt: '的脸' }],
    });
    bridge.flushPoke('group:200000001');
    assert.equal(relayed.length, 1);
    assert.equal(relayed[0].msg.raw_message, '[戳一戳×2：捏了捏我的脸]');
  } finally {
    await bridge.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
