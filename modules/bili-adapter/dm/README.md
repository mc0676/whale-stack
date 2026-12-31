# `modules/bili-adapter/dm`

Bilibili DM plugin & offline auto-delivery engine for Round 6 (`platform-core` + `bili-adapter`).
Aligns Bilibili DM behavior with QQ private chat: normal visible model text is automatically attributed, deduplicated, sanitized, sent, and receipt-tracked without manual commands (`dm --msg`, `--go`, or shell calls).

## Layout

| File | Responsibility |
| --- | --- |
| `index.mjs` | Plugin entry `install({ register, service })` + public exports (`normalizeInbound`, `createReplyRouter`, `createBiliDmEngine`, etc.) |
| `engine.mjs` | `createBiliDmEngine` & `createReplyRouter`: inbound commit, session rotation, immutable turn binding, idempotent auto-send, receipts, reconciliation, scoped plugin service view |
| `inbound.mjs` | `normalizeInbound` / `normalizeInboundItem`, embedded `resource` extraction, canonical `platform-core` v1 `event` builder, `DmInboundCoalescer` burst merger & recall handling |
| `outbound.mjs` | QQ-parity `sanitizeDmSegments` (`<内省>`, `<think>`, boundary leaks, placeholders; preserves URLs & newlines) + `createTurnOutputCollector` (reordering, dedup, pre-tool drop) |
| `store.mjs` | Interchangeable `createMemoryDmStore()` and `createSqliteDmStore(dbOrPath)` (`node:sqlite`, cross-restart persistence) |
| `service.mjs` | Offline replaceable `createMockDmService()` (`transportKind: 'mock'`), `createDisabledDmService()`, and result normalizers |
| `constants.mjs` | Enum error codes (`DM_CODES`), tool names (`DM_TOOL_NAMES`), actor/session/conversation validators |

## Plugin Contract (`install({ register, service })`)

Strictly conforms to `modules/bili-adapter/index.mjs` (`dm: { scenes: ['dm'], effects: ['read'] }`):

| Tool | Effect | Scenes | Params | Behavior |
| --- | --- | --- | --- | --- |
| `bili.dm_recent` | `read` | `['dm']` | `{}` | Empty-params entry calling `service.recent(...)` strictly scoped to the current turn's `conversationId`; remembers embedded Bili resources via `ctx.remember`. |
| `bili.dm_history` | `read` | `['dm']` | `{ limit: 'int', beforeSeq: 'int' }` | Reads paginated message history strictly for `ctx.source.conversation.id`; remembers embedded Bili resources via `ctx.remember`. |
| `bili.dm_status` | `read` | `['dm']` | `{}` | Returns auto-send mode, delivery counters, and recent receipt refs (remembered as `kind: 'receipt'`) for the current conversation only. |
| `bili.dm_receipt` | `read` | `['dm']` | `{ receipt: 'ref' }` | Inspects a turn-scoped `receipt` ref remembered in the current turn; cannot cross conversation boundaries. |

Zero routing parameters (`target`, `recipient`, `chatId`, `conversation`, `sessionId`, `account`, `sender`, `owner`) are accepted by any tool. Sending replies is **never** a model tool.

## Stop-Send Kill Switch

- Pass `config: { autoSend: false }`, call `engine.setAutoSend(false)`, or inject `createDisabledDmService()`.
- Mode immediately reports `mode: 'stopped'`; turns fail closed with `AUTO_SEND_DISABLED` and `sendCount: 0` without suggesting manual commands.
- Before resuming after any `unknown` deliveries, run `await engine.reconcilePending(entries)` to verify prior receipts read-only without blind resend.
