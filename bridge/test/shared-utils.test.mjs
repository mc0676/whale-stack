import test from 'node:test';
import assert from 'node:assert/strict';
import { logicalDayKey, logicalDayStart, calendarDayKey, isCommandText, buildCommandMatcher } from '../src/shared-utils.mjs';

test('logicalDayKey (04:00 CST) and calendarDayKey (00:00 CST) boundaries are distinct', () => {
  const beforeMidnight = Math.floor(Date.parse('2026-12-27T23:59:59+08:00') / 1000);
  const afterMidnight = Math.floor(Date.parse('2026-12-28T00:00:01+08:00') / 1000);
  const before04 = Math.floor(Date.parse('2026-12-28T03:59:59+08:00') / 1000);
  const after04 = Math.floor(Date.parse('2026-12-28T04:00:01+08:00') / 1000);

  // Calendar day rolls at 00:00 CST
  assert.equal(calendarDayKey(afterMidnight), calendarDayKey(beforeMidnight) + 1);
  // Logical day stays the same across midnight and rolls at 04:00 CST
  assert.equal(logicalDayKey(beforeMidnight), logicalDayKey(afterMidnight));
  assert.equal(logicalDayKey(beforeMidnight), logicalDayKey(before04));
  assert.equal(logicalDayKey(after04), logicalDayKey(before04) + 1);

  assert.equal(logicalDayStart(logicalDayKey(after04)), Math.floor(Date.parse('2026-12-28T04:00:00+08:00') / 1000));
});

test('isCommandText matches slash commands, default/legacy aliases, and custom prefixes', () => {
  assert.equal(isCommandText('/new'), true);
  assert.equal(isCommandText('/compact now'), true);
  assert.equal(isCommandText('鲸 潜水'), true);
  assert.equal(isCommandText('鲸 全权'), true);
  assert.equal(isCommandText('鲸收权'), true);
  assert.equal(isCommandText('鲸 声呐'), true);
  assert.equal(isCommandText('鲸今天天气不错'), false);
  assert.equal(isCommandText('普通聊天'), false);

  const custom = buildCommandMatcher({ prefix: '!', aliases: { 闭嘴: 'dive' } });
  assert.equal(custom('! 闭嘴'), true);
  assert.equal(custom('!dive'), true);
  assert.equal(custom('! 早上好'), false);
});
