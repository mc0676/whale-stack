# 健康记录保留 30 天模块 · 交接说明 (`modules/health-history/`)

- 分支：`feature/r2-health-history`（基线提交 `a477a92`）
- 唯一可写目录：`modules/health-history/`（未修改 `bridge/`、`modules/health-dashboard/`、`modules/memory-galaxy/`、`collab/` 或全局依赖）
- 运行环境：Node 24 原生 ESM（内置 `node:sqlite`、`node:test`、`node:assert/strict`），零新增外部依赖，无全局副作用、无隐藏持久化定时器。
- 核心目标：在不改变主线 `console_turns`（24h / 256 条）与聊天正文保留策略的前提下，提供独立 30 天滚动的纯匿名元数据趋势存储，重启后仍可查看 30 天运行健康、费用与工具趋势。

## 1. 目录结构

```text
modules/health-history/
├── schema.mjs                 # hh_ 前缀纯标量表结构、常量与严格字段白名单归一化
├── coverage.mjs               # 心跳时间戳 -> 裁剪到 [from, to) 的连续覆盖区间（60s/90s）
├── index.mjs                  # 入口：导出 createHealthHistory({ db, now }) 及常量/buildCoverage
├── bench/
│   └── history-bench.mjs      # 30 天抽象夹具性能与 SQLite 体积压测脚本
├── test/
│   └── health-history.test.mjs # 10 组全边界/异常/锁冲突/隐私哨兵/面板兼容离线测试
└── HANDOFF.md                 # 本文档
```

## 2. 接口契约与核心规则

### 工厂函数
```js
import { createHealthHistory } from './modules/health-history/index.mjs';

const history = createHealthHistory({ db, now: Date.now });
```
- `db`：由调用者提供的 `node:sqlite` `DatabaseSync` **专用库**实例；本模块不自行打开路径，不调用 `db.close()`。
- `now`：可选注入时钟（返回 Unix 毫秒非负安全整数），缺省 `Date.now`。
- 返回 `{ recordTurn, recordTool, heartbeat, snapshot, prune, close }`。
- 所有写方法均使用 `SAVEPOINT` 原子执行并捕获异常返回 `{ ok: false, error }`，**绝不向外抛错影响对话主流程**。

### 表结构（仅 `hh_` 前缀，零 JSON 列）
- `hh_turns(id PK, channel, at, ended_at, status, status_rank, reply_count, updated_at)` + `idx_hh_turns_at(at)`
- `hh_requests(id PK, turn_id, model, state, state_rank, input, cached, output, micro_cny, started_at, finished_at, event_at, updated_at)` + `idx_hh_requests_turn_id`, `idx_hh_requests_event_at`
- `hh_tools(id PK, turn_id, name, state, state_rank, started_at, finished_at, retry_of, event_at, updated_at)` + `idx_hh_tools_turn_id`, `idx_hh_tools_event_at`
- `hh_heartbeats(at PK)`

### 字段白名单与数据口径
1. **匿名稳定 ID**：仅接受 `/^[A-Za-z0-9][A-Za-z0-9_-]{2,95}$/`，显式拒绝快照临时编号（`/^[tr]\d+$/i` 如 `t1`/`r1`）、纯数字 ID（如 QQ/消息号）及含 `:`、`/`、`@`、空白、控制字符的字符串。
2. **`recordTurn(turn)`**：
   - 白名单字段：`id`, `channel`（`private|group|bili|other`）, `at`, `endedAt`, `status`（对齐 `operator-panels.mjs` 与 `health-dashboard/analytics.mjs` 枚举，未知映射为 `'待核'`）, `replyCount`, `requests[]`。
   - `requests[]` 白名单：`id`（跨回合全局去重）, `model`（`/^[\w./:-]{1,96}$/`）, `state`（`started|finished|interrupted|failed|blocked|accounting-error`）, `input`（**已包含 `cached`**，不与 `cached` 相加）, `cached`, `output`, `microCny`（`null`=未知不估算，`0`=已知零费用）, `startedAt`, `finishedAt`。
   - 严禁将 `body`、`text`、`chat`、`actor`、`prompt`、`apiKey`、`error` 等任何正文/账号/密钥/错误原文落库。
3. **`recordTool(tool)`**：
   - 严格只读 `{ id, turnId, name, state, startedAt, finishedAt, retryOf }`；`name` 拒绝路径字符（`/`、`\`）与空格。
   - **乱序、重复、迟到幂等**：终态（`ok`/`error`/`blocked`/`timeout`/`cancelled`）不会被早期状态（`running`/`unknown`）覆盖；先到 `finish` 后到 `start` 会自动合并 `startedAt`；自引用 `retryOf === id` 清空为 `null`。
4. **`heartbeat(at)` 与 `coverage`**：
   - 预期间隔 `60_000 ms`（60 秒），相邻有效观测间隔 `<= 90_000 ms` 才计入连续覆盖；`> 90_000 ms` 的空洞**绝不填补**。
   - 单点孤立心跳不构成覆盖区间；无心跳时 `coverage` 为 `[]`，**绝不按首末回合/消息伪造覆盖**。
   - 查询窗 `[from, to)` 为左闭右开，输出区间裁剪到 `[from, to]`。
5. **`snapshot({ from, to })`**：
   - 返回 `{ version: 1, from, to, coverage, turns, tools }`，直接兼容 `modules/health-dashboard/analytics.mjs` 的 `analyzeSnapshot()`。
   - 若从未写入任何工具调用记录（`hh_tools` 为空），`tools` 保持为 `null`（不伪造空数组掩盖未接入状态）。
   - 缺值统一为 `null`，数字 `0` 严格保留。
6. **`prune()`**：
   - 按 `cutoff = safeNow() - 30 * 86_400_000` 滚动清理过期回合、请求、工具、心跳，并级联清理 `hh_turns` 已不存在的孤儿 `hh_requests` 与带 `turn_id` 的孤儿 `hh_tools`。
7. **`close()`**：
   - 幂等释放语句引用，不关闭调用者传入的 `db`。

## 3. 验证命令与实测结果

在工作区根目录 `C:\Users\vomag\Pictures\claude\code\whale-r2-health-history`（Node `v24.16.0`，Windows PowerShell 5.1）执行：

```powershell
# 连续两次离线单元测试
node --test modules/health-history/test/*.test.mjs
node --test modules/health-history/test/*.test.mjs

# 30 天抽象夹具性能与体积压测
node modules/health-history/bench/history-bench.mjs
```

### 离线测试结果（连续两次一致）
- Run 1：`tests 10 | pass 10 | fail 0 | skipped 0 | duration_ms 404.04ms`
- Run 2：`tests 10 | pass 10 | fail 0 | skipped 0 | duration_ms 415.74ms`
- 覆盖点：`hh_` 前缀与零 JSON 列校验、`close()` 不关外部库、匿名稳定 ID 校验与 `t1`/`r1` 拒收、请求跨回合去重、`0` vs `null` 费用保留、乱序/迟到幂等合并、60s/90s 心跳覆盖与无采集不造覆盖、UTC+8 跨日与 `[from, to)` 左闭右开边界、负时间/负时长/倒置窗口、磁盘 SQLite 重启恢复（含 `tools: null` 保持）、滚动 30 天 `prune()` 与孤儿行清理、双连接 `SQLITE_BUSY` 锁冲突容错与恢复、隐私哨兵全库与原始文件字节扫描、与 `health-dashboard/analytics.mjs` 端到端兼容。

### 30 天抽象夹具性能与数据库体积
- 数据规模：30 天、`43,180` 条心跳（每分钟 1 条，含 2 处 10 分钟宕机空洞）、`9,000` 个回合（300/天）、`13,500` 条请求、`4,500` 条工具调用。
- 写入耗时：心跳批量 `31.96 ms`，回合+请求+工具批量 `575.08 ms`。
- 查询耗时：`snapshot(24h)` `3.92 ms`、`snapshot(7d)` `25.52 ms`、`snapshot(30d)` `161.45 ms`。
- 面板分析耗时（`analyzeSnapshot`）：24h `13.56 ms`，30d `60.54 ms`。
- 滚动清理耗时：`prune()` 删除 1 天数据（300 回合 / 450 请求 / 150 工具 / 1440 心跳）耗时 `14.92 ms`。
- 校验：`s24hTurns=300`、`s30dTurns=9000`、`s30dGaps=3`（2 处空洞将 30 天分为 3 段连续覆盖）、`a30dVersionValid=true`。
- 数据库体积（WAL checkpoint 后）：`4,165,632 bytes`（约 **3.97 MB**）。

## 4. 建议主线接入位置与示例代码

主线当前现状：
- `bridge/src/control.mjs` 的 `console_turns` 仅保留 24h / 256 条，且含聊天正文/上下文，不应扩大其保留期。
- `bridge/src/operator-panels.mjs` 的 `healthSnapshot()` 当前每次现生成 `t1`/`r1` 临时别名，且 `coverage: null`、`tools: null`。

建议接入位置：
1. **专用库初始化**：在 `bridge/src/bridge.mjs` 启动阶段单独打开 `data/health-history.db`（WAL + `busy_timeout = 3000`），与聊天库隔离。
2. **匿名稳定 ID 映射**：在主线维护仅存于内存或专用密钥的 HMAC-SHA256 截断映射（禁止把原始 `traceId`/`requestId`/QQ 号直接传给 `health-history`）：

```js
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createHealthHistory } from '../../modules/health-history/index.mjs';

// 进程内密钥或从受保护配置读取，不入库、不回显
const anonKey = process.env.WHALE_HEALTH_ANON_KEY || crypto.randomBytes(32).toString('hex');
const anonId = (prefix, raw) => {
  if (!raw) return null;
  const h = crypto.createHmac('sha256', anonKey).update(String(raw)).digest('hex').slice(0, 24);
  return `${prefix}_${h}`;
};

const hhDb = new DatabaseSync(healthDbPath);
hhDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
const healthHistory = createHealthHistory({ db: hhDb });

// 1) 在 Control.saveTurn(t) / recordRequest / stop / result 中同步写入脱敏元数据
export function syncTurnToHistory(t) {
  const channel = String(t.chat || '').split(':')[0];
  healthHistory.recordTurn({
    id: anonId('turn', t.trace),
    channel,
    at: t.at,
    endedAt: t.endedAt ?? null,
    status: t.status,
    replyCount: Array.isArray(t.replies) ? t.replies.length : null,
    requests: (t.requests || []).map((r) => ({
      id: anonId('req', r.requestId),
      model: r.model ?? null,
      state: r.state ?? null,
      input: r.input ?? null,
      cached: r.cached ?? null,
      output: r.output ?? null,
      microCny: r.microCny ?? null,
      startedAt: r.startedAt ?? null,
      finishedAt: r.finishedAt ?? null,
    })),
  });
}

// 2) 由主线现有调度器每 60s 调用 heartbeat()，每小时或每日调用 prune()
//    模块内部不创建任何持久化定时器
healthHistory.heartbeat();
healthHistory.prune();

// 3) 在 operator-panels.mjs healthSnapshot(bridge, now, { from, to }) 中按时间窗读取
export function readHealthWindow(from, to) {
  const hist = healthHistory.snapshot({ from, to });
  return {
    ...hist,
    services: [
      ['网关', true],
      ['QQ 上游', bridge.upstreamConnected],
      ['主宿主', bridge.primary?.readyState === 1],
    ].map(([name, up]) => ({ name, state: up ? 'up' : 'down', checkedAt: Date.now() })),
  };
}
```

## 5. 未测边界、限制与回退办法

### 未测边界与限制
1. **匿名 ID 跨重启稳定性**：若主线使用临时随机 HMAC 密钥，进程重启后同一跨重启迟到更新的回合 ID 会变化；主线如需跨重启关联同一未完回合，须在仓库外提供稳定密钥（如受保护 env 文件）。
2. **大数据量前端渲染**：`snapshot(30d)` 在 9,000 回合 / 13,500 请求下约 `161 ms`、`analyzeSnapshot(30d)` 约 `60 ms`；若生产 30 天超过数万回合，建议主线先按 24h / 7d 分页查询，或增加服务端日聚合接口。
3. **无工具接入状态**：在 `modules/tool-trace/` 尚未接入前，`hh_tools` 为空，本模块 `snapshot().tools` 严格返回 `null`。
4. **跨平台验证**：当前仅在 Windows Node `v24.16.0` 下验证；合入主线后建议在 Linux/WSL（Node 24）复跑 `node --test modules/health-history/test/*.test.mjs`。
5. **未改动主线文件**：本分支不包含 `bridge/src/operator-panels.mjs`、`bridge/src/control.mjs`、`bridge/src/bridge.mjs` 的接入改动。

### 回退办法
- 由于模块零侵入且仅操作专用库 `hh_*` 表：
  1. 移除主线中 `syncTurnToHistory`、`heartbeat()`、`prune()` 调用及 `healthSnapshot` 切换逻辑，即刻恢复原 24h 内存/表读取行为。
  2. 可直接删除独立 `health-history.db`（或执行 `DROP TABLE IF EXISTS hh_turns, hh_requests, hh_tools, hh_heartbeats;`），不影响任何聊天记录或记忆数据。
