import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { cleanRecallQuery, buildRecallQuery, detectUsedMemoryIds, extractRecallTokens } from '../../memory/plugin/index.js';

test('cleanRecallQuery preserves card titles and buildRecallQuery borrows recent topic for short/image turns', () => {
  assert.match(cleanRecallQuery('[卡片:哔哩哔哩 · 千万不要让Gemini开发前端 https://b23.tv/abc]'), /千万不要让Gemini开发前端/);

  const msgs = [
    { role: 'user', source: { kind: 'plugin:dsh-onebot' }, content: [{ type: 'text', text: '<user_message nickname="星幻" mid="1">3D打印机热床温度又报错了</user_message>' }] },
    { role: 'assistant', content: [{ type: 'text', text: '热敏电阻松了吧<内省>又是硬件问题</内省>' }] },
    { role: 'user', source: { kind: 'plugin:dsh-bridge-context' }, content: [{ type: 'text', text: '无关群增量背景' }] },
    { role: 'user', source: { kind: 'plugin:dsh-onebot' }, content: [{ type: 'text', text: '<user_message nickname="星幻" mid="2">[图片]</user_message>' }] },
  ];
  const q = buildRecallQuery(msgs);
  assert.match(q.cleaned, /星幻/);
  assert.match(q.cleaned, /热敏电阻/);
  assert.match(q.cleaned, /打印机/);
  assert.doesNotMatch(q.cleaned, /无关群增量背景|又是硬件问题/);
});

test('detectUsedMemoryIds requires unique memory tokens beyond user echo', () => {
  const hits = [
    { id: 101, content: '星幻生日是十二月二十五号圣诞节', context: '' },
    { id: 102, content: '昨天聊了红石中继器电路', context: '' },
  ];
  const queryTokens = extractRecallTokens('今天圣诞节红石');
  // Merely echoing query tokens must NOT count as used
  assert.deepEqual(detectUsedMemoryIds(hits, '圣诞节开心啊', queryTokens), []);
  // Using >=2 unique memory tokens (生日 + 十二月 / 二十五) counts as used
  assert.deepEqual(detectUsedMemoryIds(hits, '祝你生日快乐，十二月冷注意保暖', queryTokens), [101]);
});

test('memory_graph mark-injected and mark-used increment funnel counters without touching weight', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mg-b2-'));
  const dbPath = path.join(tmp, 'memory.db');
  const script = path.resolve(new URL('../../memory/memory_graph.py', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE memories (
      id INTEGER PRIMARY KEY, content TEXT NOT NULL,
      hits_retrieved INTEGER DEFAULT 0, hits_used INTEGER DEFAULT 0, weight REAL DEFAULT 1.0
    )`);
    db.prepare('INSERT INTO memories(id, content, hits_retrieved, hits_used, weight) VALUES (1, ?, 2, 0, 1.0)').run('测试记忆');
    db.close();

    const env = { ...process.env, WHALE_MEMORY_DB: dbPath };
    const r1 = JSON.parse(execFileSync('python', ['-B', script, 'mark-injected', '1,abc,999'], { env, encoding: 'utf8' }));
    assert.equal(r1.updated, 1);
    const r2 = JSON.parse(execFileSync('python', ['-B', script, 'mark-used', '1'], { env, encoding: 'utf8' }));
    assert.equal(r2.updated, 1);

    const check = new DatabaseSync(dbPath, { readOnly: true });
    const row = check.prepare('SELECT hits_retrieved, hits_injected, hits_used, weight FROM memories WHERE id=1').get();
    check.close();
    assert.deepEqual({ ...row }, { hits_retrieved: 2, hits_injected: 1, hits_used: 1, weight: 1.0 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
