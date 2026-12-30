# `qa/memory-audit` 主线接入与服务器只读验收说明

本模块为纯 ESM、零外部依赖、只读无副作用工具，可在**不修改任何生产代码、数据库结构或权重**的前提下运行。

---

## 1. 本地 / CI 离线回归

```powershell
# 全量离线单测（15 项：漏斗、三通道、六大检测器、切片、只读四库零副作用与严格脱敏）
node --test qa/memory-audit/test/*.test.mjs

# 复核历史文档脱敏基线（非实时）
node qa/memory-audit/run-audit.mjs --mode recorded --format md

# 运行离线抽象夹具评估（非线上实测）
node qa/memory-audit/run-audit.mjs --mode fixture --compare-by all --format md
node qa/memory-audit/run-audit.mjs --mode fixture --compare-by all --format json
```

---

## 2. 服务器内只读验收命令模板（真实库严禁离服）

> **隐私与只读红线**：真实 `memory.db` / `gateway.db` / `p1-formation.db` / `legacy_background.db` 严禁离开服务器。请在服务器内以只读方式执行，并仅回传脱敏输出（不含原文、原始群号/QQ 号、`mid`、回执令牌与真实路径）。

### 2.1 执行前后只读零写入核验（Day 0 基线）

```bash
set -euo pipefail
MEM_DB=/root/.dsh/memory/memory.db
GW_DB=/root/whale-gateway/data/gateway.db
FM_DB=/root/.dsh/memory/p1-formation.db
BG_DB=/root/.dsh/memory/legacy_background.db   # 不存在时会自动标 missing，不报错
OUT_DIR=/tmp/whale-mem-audit-out
mkdir -p "$OUT_DIR"

# 1) 记录执行前 SHA-256（确认数据库文件字节零改动）
sha256sum "$MEM_DB" "$GW_DB" "$FM_DB" > "$OUT_DIR/before.sha256"

# 2) 运行只读脱敏审计（输出 JSON 快照与 Markdown 报告）
node qa/memory-audit/run-audit.mjs \
  --memory-db "$MEM_DB" \
  --gateway-db "$GW_DB" \
  --formation-db "$FM_DB" \
  --background-db "$BG_DB" \
  --trusted-qqs "<WHALE_TRUSTED_QQS>" \
  --since 2026-12-25 \
  --compare-by all \
  --format json > "$OUT_DIR/snap-d0.json"

node qa/memory-audit/run-audit.mjs \
  --memory-db "$MEM_DB" \
  --gateway-db "$GW_DB" \
  --formation-db "$FM_DB" \
  --background-db "$BG_DB" \
  --trusted-qqs "<WHALE_TRUSTED_QQS>" \
  --since 2026-12-25 \
  --compare-by all \
  --format md > "$OUT_DIR/report-d0.md"

# 3) 校验执行后文件字节完全一致
sha256sum -c "$OUT_DIR/before.sha256"

# 4) 回传前自检：确认输出不含 raw group:/private:/onebot- 及路径
grep -En '(group:[0-9]+|private:[0-9]+|onebot-(group|private)-[0-9]+|/root/|/home/)' "$OUT_DIR/snap-d0.json" "$OUT_DIR/report-d0.md" \
  && echo "LEAK_FOUND_ABORT" && exit 1 || echo "SANITIZE_CHECK_OK"
```

### 2.2 跨日增量差分（Day 1 / Day 3 / Day 7）

```bash
node qa/memory-audit/run-audit.mjs \
  --memory-db "$MEM_DB" \
  --gateway-db "$GW_DB" \
  --formation-db "$FM_DB" \
  --background-db "$BG_DB" \
  --trusted-qqs "<WHALE_TRUSTED_QQS>" \
  --since 2026-12-25 \
  --prev-snapshot "$OUT_DIR/snap-d0.json" \
  --compare-by all \
  --format json > "$OUT_DIR/snap-d7.json"

node qa/memory-audit/run-audit.mjs \
  --memory-db "$MEM_DB" \
  --gateway-db "$GW_DB" \
  --formation-db "$FM_DB" \
  --background-db "$BG_DB" \
  --trusted-qqs "<WHALE_TRUSTED_QQS>" \
  --since 2026-12-25 \
  --prev-snapshot "$OUT_DIR/snap-d0.json" \
  --compare-by all \
  --format md > "$OUT_DIR/report-d7.md"
```

### 2.3 只读与脱敏保证（见 [sqlite-reader.mjs](lib/sqlite-reader.mjs) & [sanitize.mjs](lib/sanitize.mjs)）

- `DatabaseSync(dbPath, { readOnly: true })` + `PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;`，异常与 `finally` 均关闭句柄，不生成 `-wal`/`-shm`/`-journal`。
- 缺库/权限不足/损坏文件显式返回 `missing`/`permission_denied`/`unreadable`，**绝不回显宿主路径**。
- SQL 层绝不 `SELECT` `content`/`context`/`raw_text`/`text_summary`/`text`/`nick`/`title`/`prompt`/`raw_output`/`token`/`prior`/`current`/`summary`/`public_summary`/`topic`/`label`/`user_id`/`author`/`term`/`result`/`body` 等禁止列。
- `scope` 经 `anonymizeScope`、`mid`/`revision.key` 经 `anonymizeId`、`whale_read_stats.ref` 经 `anonymizeRef` 统一做加盐 SHA-256 截断；`console_turns.recallSkip` 仅过 `classifySkipReason` 严格白名单映射；最终输出再经 `sanitizeOutput` 二次剔除与路径/令牌脱敏。

---

## 3. 新增观测字段最小建议（仅报告，本轮不改生产代码）

以下改动需主线另行授权实施，按最小增量原则列出目标文件与接口：

1. **`gateway.db` · `memory_recalls` 增补脱敏结构列**（`bridge/src/storage.mjs`、`bridge/src/bridge.mjs`）：
   - 建议新增 `channel TEXT DEFAULT 'auto_recall'`、`hit_count INTEGER`、`hit_ids_json TEXT`、`skipped_reason TEXT`、`degraded INTEGER DEFAULT 0`；
   - 在 `/report/memory` 接收跳过事件时同步落盘脱敏跳过代码，消除「`memory_recalls` >24h 无法区分零命中/跳过/降级」及「无法检测单条冷却穿透与跨域召回」两大盲区。
2. **`memory.db` · `whale_read_daily` 无原文聚合表**（`memory/tools/read_stats.py`、`memory/tools/whale_tool.py`）：
   - 建议新增 `whale_read_daily(day TEXT, scope_hash TEXT, status TEXT, cnt INTEGER, PRIMARY KEY(day, scope_hash, status))`；
   - 区分主动工具查询的 `ok`/`empty`/`backend_error`/`timeout`/`limit_reached`，支持按日/匿名域与自动召回严格分口对比。
3. **`gateway.db` · `day_digests` 增补消费标量计数**（`bridge/src/day-digest.mjs`）：
   - 建议新增 `injected_count INTEGER DEFAULT 0`、`used_count INTEGER DEFAULT 0`，使「当日回顾」通道也可追踪注入与实际使用转化。
4. **日常巡检联动**（`ops/check.py`，按需）：
   - 可直接调用 `node qa/memory-audit/run-audit.mjs --mode sqlite --format json` 读取 `statusBreakdown`、`post_dec25_omission` 与 `snapshotDiff` 标量摘要。
