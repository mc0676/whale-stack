// 仅供离线演示与单元测试使用的匿名统计夹具，不含任何真实聊天、昵称、账号或密钥。
// 组件入口 index.mjs 不会引用本文件。

const BASE = Date.parse('2026-12-26T15:30:00.000Z'); // 北京时间 2026-12-26 23:30:00
const MIN = 60_000;
const HOUR = 3_600_000;

export const DEMO_SNAPSHOT = {
  version: 1,
  from: BASE - 2 * HOUR,
  to: BASE + 10 * HOUR,
  coverage: [
    { from: BASE - 2 * HOUR, to: BASE + 1 * HOUR },
    { from: BASE + 1.5 * HOUR, to: BASE + 6 * HOUR },
    { from: BASE + 7 * HOUR, to: BASE + 10 * HOUR },
  ],
  services: [
    { name: 'svc-gateway', state: 'ok', checkedAt: BASE + 9.9 * HOUR },
    { name: 'svc-memory', state: 'ok', checkedAt: BASE + 9.9 * HOUR },
    { name: 'svc-bili-poll', state: 'degraded', checkedAt: BASE + 9.8 * HOUR },
    { name: 'svc-media-cache', state: 'down', checkedAt: BASE + 9.7 * HOUR },
    { name: 'svc-legacy-probe', state: 'unknown', checkedAt: null },
  ],
  turns: [
    {
      id: 'turn-001',
      channel: 'ch-group-alpha',
      at: BASE + 20 * MIN, // 2026-12-26 23:50:00 UTC+8
      endedAt: BASE + 20 * MIN + 4200,
      status: '已回复',
      replyCount: 1,
      requests: [
        {
          id: 'req-001',
          model: 'model-primary',
          state: 'finished',
          input: 12000,
          cached: 9000,
          output: 380,
          microCny: 4200,
          startedAt: BASE + 20 * MIN + 100,
          finishedAt: BASE + 20 * MIN + 3900,
        },
        // 重复上报同一 request id，测试自动去重
        {
          id: 'req-001',
          model: 'model-primary',
          state: 'finished',
          input: 12000,
          cached: 9000,
          output: 380,
          microCny: 4200,
          startedAt: BASE + 20 * MIN + 100,
          finishedAt: BASE + 20 * MIN + 3900,
        },
      ],
    },
    {
      id: 'turn-002',
      channel: 'ch-private-beta',
      at: BASE + 35 * MIN, // 跨日后：2026-12-27 00:05:00 UTC+8
      endedAt: BASE + 35 * MIN + 78_000, // 超 60s
      status: '已回复',
      replyCount: 2,
      requests: [
        {
          id: 'req-002',
          model: 'model-primary',
          state: 'finished',
          input: 18500,
          cached: 6000,
          output: 920,
          microCny: 9100,
          startedAt: BASE + 35 * MIN + 300,
          finishedAt: BASE + 35 * MIN + 74_000,
        },
      ],
    },
    {
      id: 'turn-003',
      channel: 'ch-group-alpha',
      at: BASE + 2 * HOUR,
      endedAt: BASE + 2 * HOUR + 145_000, // 超 120s
      status: 'replied',
      replyCount: 1,
      requests: [
        {
          id: 'req-003',
          model: 'model-vision',
          state: 'finished',
          input: 9500,
          cached: 0,
          output: 460,
          microCny: null, // 缺计价：显示未知，不估算
          startedAt: BASE + 2 * HOUR + 200,
          finishedAt: BASE + 2 * HOUR + 141_000,
        },
      ],
    },
    {
      id: 'turn-004',
      channel: 'ch-group-alpha',
      at: BASE + 2.5 * HOUR,
      endedAt: BASE + 2.5 * HOUR + 1500,
      status: '主动沉默',
      replyCount: 0,
      requests: [
        {
          id: 'req-004',
          model: 'model-fast',
          state: 'finished',
          input: 2400,
          cached: 1800,
          output: 40,
          microCny: 0, // 已知零费用
          startedAt: BASE + 2.5 * HOUR + 50,
          finishedAt: BASE + 2.5 * HOUR + 1200,
        },
      ],
    },
    {
      id: 'turn-005',
      channel: 'ch-bili-dm',
      at: BASE + 3 * HOUR,
      endedAt: BASE + 3 * HOUR + 75_000,
      status: '等待超时',
      replyCount: 0,
      requests: [
        {
          id: 'req-005',
          model: 'model-fast',
          state: 'timeout',
          input: 3100,
          cached: 1200,
          output: 0,
          microCny: null,
          startedAt: BASE + 3 * HOUR + 100,
          finishedAt: BASE + 3 * HOUR + 75_000,
        },
      ],
    },
    {
      id: 'turn-006',
      channel: 'ch-private-beta',
      at: BASE + 4 * HOUR,
      endedAt: BASE + 4 * HOUR + 8200,
      status: '已取消',
      replyCount: 0,
      requests: [],
    },
    {
      id: 'turn-007',
      channel: 'ch-group-alpha',
      at: BASE + 4.5 * HOUR,
      endedAt: BASE + 4.5 * HOUR + 6500,
      status: '请求失败',
      replyCount: 0,
      requests: [
        {
          id: 'req-007',
          model: 'model-primary',
          state: 'failed',
          input: 5400,
          cached: 4000,
          output: 0,
          microCny: 0,
          startedAt: BASE + 4.5 * HOUR + 200,
          finishedAt: BASE + 4.5 * HOUR + 6000,
        },
      ],
    },
    {
      id: 'turn-008',
      channel: 'ch-bili-dm',
      at: BASE + 5 * HOUR,
      endedAt: BASE + 5 * HOUR + 3400,
      status: '结束 · 未关联出站',
      replyCount: 0,
      requests: [
        {
          id: 'req-008',
          model: 'model-fast',
          state: 'finished',
          input: 4100,
          cached: 3000,
          output: 120,
          microCny: 950,
          startedAt: BASE + 5 * HOUR + 100,
          finishedAt: BASE + 5 * HOUR + 3100,
        },
      ],
    },
    {
      id: 'turn-009',
      channel: 'ch-private-beta',
      at: BASE + 9 * HOUR + 50 * MIN,
      endedAt: null, // 未结束
      status: 'running',
      replyCount: 0,
      requests: [
        {
          id: 'req-009',
          model: 'model-primary',
          state: 'running',
          input: 6800,
          cached: null,
          output: null,
          microCny: null,
          startedAt: BASE + 9 * HOUR + 50 * MIN + 100,
          finishedAt: null,
        },
      ],
    },
    {
      id: 'turn-010',
      channel: 'ch-group-alpha',
      at: BASE + 1 * HOUR,
      endedAt: BASE + 1 * HOUR + 5100,
      status: '已回复',
      replyCount: 1,
      requests: [
        {
          id: 'req-010',
          model: 'model-primary',
          state: 'finished',
          input: 15000,
          cached: 12000,
          output: 260,
          microCny: 3100,
          startedAt: BASE - 1 * HOUR, // 落在前一日 22:30 UTC+8
          finishedAt: BASE - 1 * HOUR + 4800,
        },
      ],
    },
  ],
  tools: [
    {
      id: 'tool-001',
      turnId: 'turn-001',
      name: 'tool_search_memory',
      state: 'ok',
      startedAt: BASE + 20 * MIN + 300,
      finishedAt: BASE + 20 * MIN + 820,
      retryOf: null,
    },
    {
      id: 'tool-002',
      turnId: 'turn-002',
      name: 'tool_fetch_recent',
      state: 'error',
      startedAt: BASE + 35 * MIN + 600,
      finishedAt: BASE + 35 * MIN + 6400,
      retryOf: null,
    },
    {
      id: 'tool-003',
      turnId: 'turn-002',
      name: 'tool_fetch_recent',
      state: 'ok',
      startedAt: BASE + 35 * MIN + 6600,
      finishedAt: BASE + 35 * MIN + 8100,
      retryOf: 'tool-002',
    },
    {
      id: 'tool-004',
      turnId: 'turn-003',
      name: 'tool_vision_see',
      state: 'ok',
      startedAt: BASE + 2 * HOUR + 500,
      finishedAt: BASE + 2 * HOUR + 12_900,
      retryOf: null,
    },
    {
      id: 'tool-005',
      turnId: 'turn-003',
      name: 'tool_search_memory',
      state: 'ok',
      startedAt: BASE + 2 * HOUR + 13_200,
      finishedAt: BASE + 2 * HOUR + 14_150,
      retryOf: null,
    },
    {
      id: 'tool-006',
      turnId: 'turn-999', // 孤立工具调用：所属回合不在 turns 中
      name: 'tool_bili_lookup',
      state: 'ok',
      startedAt: BASE + 5.2 * HOUR,
      finishedAt: BASE + 5.2 * HOUR + 2100,
      retryOf: null,
    },
  ],
};

export const EMPTY_SNAPSHOT = {
  version: 1,
  from: BASE,
  to: BASE + HOUR,
  coverage: [],
  services: [],
  turns: [],
  tools: [],
};

export const ANOMALY_SNAPSHOT = {
  version: 1,
  from: BASE,
  to: BASE + 2 * HOUR,
  // 故意省略 coverage 与 tools，测试缺项显示为“未知”且不推断工具调用次数
  services: [
    { name: 'svc-alpha', state: 'mystery_state', checkedAt: BASE + 1000 },
  ],
  toolCount: 42, // 目录数量字段，组件不得据此推断调用次数
  turns: [
    {
      id: 'turn-bad-1',
      channel: 'ch-test',
      at: BASE + 10 * MIN,
      endedAt: BASE + 5 * MIN, // 负时长
      status: '已回复',
      replyCount: 1,
      requests: [
        {
          id: 'req-bad-1',
          model: 'model-x',
          state: 'finished',
          input: 1000,
          cached: 1500, // 异常：cached > input
          output: 200,
          microCny: null,
          startedAt: BASE + 10 * MIN,
          finishedAt: BASE + 9 * MIN, // 负时长
        },
      ],
    },
    {
      id: 'turn-bad-2',
      channel: 'ch-test',
      at: BASE + 20 * MIN,
      endedAt: null,
      status: 'unknown_custom_status',
      replyCount: null,
      requests: [],
    },
  ],
};
