# platform-v1 宿主适配入口

独立、零外部依赖的桥侧宿主适配层，将 `modules/platform-core` 的按场景工具注册表桥接到任意 LLM 宿主运行时（如 DSH 或无 DSH 离线执行器）。

> 边界约定：本模块**不依赖**任何 DSH 内部字段、目录结构或插件补丁，仅通过最小鸭子类型 `toolSink`（`{ register(toolDef) -> unregister }`）完成格式转换、动态挂载、权限复核与结果回传。

## 导出接口（`bridge/adapters/platform-v1/host.mjs`）

### 1. `createHost(registry, hostOptions?)`
桥侧回合门面，保持与既有 `bili-adapter` / `protocol.test.mjs` 完全兼容：
- `start(input, options)`：校验事件与 `turnId`，返回冻结回合句柄：
  - `snapshot()`：返回 `{ scene, platform, channel, sender, content, replyTo, directory, tools }`；仅包含当前场景下通过鉴权的目录名与已打开工具定义。
  - `whale_open(names)`：原子打开 1..N（默认上限 3）个获准工具；超出 `maxOpened`（默认 6）时按 LRU 自动淘汰最久未用工具。
  - `call(action)`：执行前复核目录、打开状态、参数与实时策略；若被策略撤销或场景切换，自动回收可见工具。
  - `switchScene(nextScene, { keepSourceResources = false })`：切场景、中止旧场景在途任务（`scene_changed`）、回收全部已打开工具并清空过期资源引用。
  - `reclaim(names?)`：主动回收指定或全部已打开工具。
  - `step()`：推进步骤计数并按 `idleTtlSteps` 回收闲置工具。
  - `toolSchemas({ grouped, includeClose })`：生成最小化、KV 缓存友好的 `{ metaTools, activeTools, directoryText }`。
  - `metrics()`：输出相对全量注册工具（`vsAll`）和当前场景工具（`vsScene`）的字节/Token 节省统计。
  - `isClosed()` / `close()`：查询与幂等关闭回合。
- `get(turnId)` / `activeTurns()` / `dispose()`：回合查询与全局回收（关闭时同步中止全部在途任务）。

### 2. `mountTurn(hostTurn, toolSink, options?)`
将单个 `hostTurn` 动态绑定到任意宿主工具槽 `toolSink`：
- **零工具短路**：若当前场景允许的工具数为 0，不向宿主注册任何工具（含 `whale_open`），Token 消耗为 **0**。
- **渐进暴露**：仅注册单个紧凑元工具 `whale_open`；模型调用 `whale_open` 后动态 `register` 对应业务工具，并同步 `unregister` 被 LRU 淘汰的工具；当场景内所有获准工具均已打开时自动卸载 `whale_open`。
- **KV 缓存稳定**：同一场景内只要允许目录不变，`whale_open` 的描述文本保持字节恒定不重注册；已打开业务工具按打开顺序稳定挂载，执行更新 LRU 活跃度但不重排已挂载顺序。
- **即时撤销与回收**：`switchScene()`、`reclaim()`、`step()`、`sync()` 或执行期权限被拒时，立即调用 `unregister()` 从宿主移除失效工具；`unmount()` 幂等清理全部句柄并关闭回合。

### 3. `createHostAdapter(registry, options?)`
一站式独立入口，组合 `createHost` 与 `mountTurn`：
- `attach(input, turnOptions, toolSink, mountOptions?)`：启动回合並自动挂载（挂载失败自动回滚释放 `turnId`）。
- `dispose()`：卸载所有已挂载回合並销毁宿主。

## 宿主接入示例

### 通用 / 无 DSH 离线运行时
```js
import { createRegistry } from '../../../modules/platform-core/index.mjs'
import { createHostAdapter } from './host.mjs'

const registry = createRegistry()
// registry.register(spec, handler) 或 registry.mount(install, { prefix, scenes, effects, service })

const adapter = createHostAdapter(registry, {
  maxOpened: 4,
  idleTtlSteps: 2,
  allowCloseTool: false
})

const binding = adapter.attach(
  incomingEvent,
  { turnId: 'turn-1', scene: 'watch', authorize: ctx => ctx.def.effect === 'read' },
  {
    register(toolDef) {
      hostTools.set(toolDef.name, toolDef)
      return () => hostTools.delete(toolDef.name)
    }
  }
)

// 场景切换（自动卸载旧工具并刷新新场景 whale_open）
binding.switchScene('dm')

// 回合结束回收
binding.unmount()
```

### DSH 侧薄胶水（外部接线，不耦合 DSH 内部）
DSH 的 `agent.ctx.tools` 已具备 `register(toolDef) -> unregister` 约定，可在 DSH 插件的 `agent/inbox/claimed` 与 `agent/turn-stopping` 中直接对接：
```js
// 仅示意：由 DSH 侧胶水把 agent.ctx.tools 包装成 toolSink 传给 adapter.attach(...)
const toolSink = {
  register(toolDef) {
    return agent.ctx.tools.register({
      name: toolDef.name,
      description: toolDef.description,
      parameters: toolDef.parameters,
      output: {
        schema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } },
        render: (_, v) => [{ type: 'text', text: v.text }]
      },
      async execute(args, exec) {
        const res = await toolDef.execute(args, { signal: exec?.signal })
        return { text: typeof res === 'string' ? res : JSON.stringify(res) }
      }
    })
  }
}
```

## 拒绝即回收与重新打开规则（Fail-Closed）

为避免被撤权或越界探测的工具继续滞留在活跃工具集中，运行时统一采用保守回收策略：

1. **格式校验失败不回收**：在策略判定之前触发的参数结构/资源不存在错误（如 `invalid_fields`、`missing_param`、`invalid_text`、`unknown_resource`），不会关闭已打开的工具。
2. **执行期策略拒绝即回收**：无论 `authorize` / `policy` 在 `phase: 'execute'` 因参数/资源条件不满足拒绝，还是因执行期撤权拒绝，本次调用均以 `{ code: 'forbidden' }` 失败，且**立即回收该工具**（同步从宿主 `toolSink` 卸载）。
3. **列表期撤权即回收**：`phase: 'list'` 返回非 `true` 时，在 `list()`、`snapshot()` 或 `sync()` 中立即回收并卸载该工具。
4. **必须显式重新打开**：因策略拒绝被回收后，直接再次执行会收到 `{ code: 'not_open' }`；即使策略随后恢复放行或调用方更换合法参数，也必须先显式重新调用 `open([name])` / `whale_open([name])` 再次通过 `phase: 'open'` 复核后才能执行。

## Token 降本机制汇总

| 机制 | 效果 |
| --- | --- |
| 按场景与策略过滤目录 | 屏蔽跨场景与未授权工具，不进入目录与 Schema |
| 零工具短路 | 场景内无可用工具时不挂载 `whale_open`（0 字节） |
| 分组目录 `prefix.{a,b}` | 同命名空间工具去重前缀，压缩目录文本 |
| 按需加载（`whale_open`） | 仅在调用时物化被选中的极简 JSON Schema（无冗余字段） |
| 有界窗口 + 回收 | `maxOpened` LRU 淘汰、`idleTtlSteps` 步长回收、`reclaim()` / `switchScene()` 立即回收 |
| KV 缓存前缀稳定 | 同场景目录不变时不重注册 `whale_open`，已打开工具保持追加顺序 |
