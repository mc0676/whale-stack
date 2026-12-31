# 第六轮交接 · 独立联调与回归（`feature/r6-qa`）

- 工作区：`code/whale-r6-qa` · 分支：`feature/r6-qa` · 基线：`1098892`
- 授权写入范围：仅 `qa/r6-platform/` 与 `collab/round6/results/qa.md`。未修改任何业务实现（`modules/`、`bridge/`、`tools/`）、既有冻结测试、QQ/旧 OneBot、正式配置或其他工作区。
- 离线与隐私边界：全部用例仅使用匿名标量、内存模拟服务与 `withNetworkGuard`（拦截 `globalThis.fetch` / `http.request` / `https.request`）；零私密数据、零真实凭据、零付费接口、零真实发送。

---

## 1. 新增测试套件与覆盖矩阵

| 文件 | 覆盖维度 | 说明 |
|---|---|---|
| `qa/r6-platform/helpers/fixtures.mjs` | 公共固件与网络守卫 | 匿名标量事件/资源/能力/动作构造器、`withNetworkGuard`（拦截意外真实出网）、`captureUnhandledRejections` |
| `qa/r6-platform/helpers/mock-plugins.mjs` | 模拟服务与参考插件 | 完整离线三组插件（`dm` / `browse` / `social`）模拟实现、副作用探针、`createOfflineDomainService`（普通对象替身，明确区分可调用服务方法与可选配置属性，不伪造 `quietAfterDays` 等配置键） |
| `qa/r6-platform/test/01-protocol-and-compat.test.mjs` | 协议与接口兼容性 | 冻结公开导出面校验、`version === 1` 兼容矩阵、跨平台嵌入资源保留原提供方、深拷贝与深冻结防篡改、事件类型与空内容边界、64 段/120 字符标签/128 字符 token/UTF-8 65536B 与 16384B 限额、14 个保留路由/权限参数与标量类型校验 |
| `qa/r6-platform/test/02-registry-and-host-lifecycle.test.mjs` | 注册表与宿主生命周期 | 首次 `begin()` 永久封缄（`close` 后不解封）、按场景发现、原子 `open`/`whale_open`（1–3 批与全成功/全失败）、`snapshot()` 数组防污染、`turn_in_use` 与旧句柄 `close()` 不误关新回合、每回合资源表（`remember`/幂等/`resource_conflict`/256 上限）、动作幂等与 128 上限（前置失败不占额度）、`host.dispose()` 并发中止在途请求 |
| `qa/r6-platform/test/03-permission-isolation.test.mjs` | 权限隔离与动态复核 | `authorize` 三阶段（`list`/`open`/`execute`）上下文不可变审计、**按阶段隔离的三组撤权用例**（参数级拒绝→验证收回 `not_open`→重开复查执行权限；执行阶段撤权→验证零业务调用与收回→重开恢复；列表阶段撤权→宿主驱逐可见工具→复权仍须显式重开）、fail-closed（缺省/抛错/异步 Promise/真值非布尔全拒）、主人与陌生人并发回合三隔离、`createBiliAdapter` 插件白名单/前缀/场景/效果/服务隔离与强制只读闸门 |
| `qa/r6-platform/test/04-anomaly-and-boundaries.test.mjs` | 异常与安全边界 | 非纯对象/`Object.create(null)`/`JSON.parse("__proto__")` 与权限字段注入拒收、入站同事件资源冲突与相同重复、`authorize` 重入 `close()` 绝不执行 handler、handler 异常后回合可恢复与关闭后 `remember()` 拒收、畸形调用入参及重复 `close`/`dispose` 幂等 |
| `qa/r6-platform/test/05-bili-plugins-mock-e2e.test.mjs` | 三组插件离线模拟联调 | `browse -> watch` 跨工具资源引用接力与 `save` 拦截；`dm` 主人/访客并发归属隔离与零手发工具；`social` 通知/动态/主人互动判定与 `publish`/`delete` 硬拦截；`browse -> watch -> dm -> social` 连续切场景工具与引用零残留 |
| `qa/r6-platform/test/06-real-modules-integration.test.mjs` | 合入后真实插件离线联调 | 使用 `createOfflineDomainService` 普通对象替身验证方法/配置分离；自动探测 `modules/bili-adapter/{dm,browse,social}/index.mjs`（设 `R6_REQUIRE_PLUGINS=1` 时缺模块直接失败，不跳过）；验证三组最小工具（`bili.dm_recent`、`bili.browse_feed`、`bili.social_notifications`）真实加载、执行拒权零服务调用、重开后空参数 `{}` 真实执行并断言命中 `service.recent` / `service.feed` / `service.notifications`；保留 `social` 非法 `quietAfterDays` 拒绝测试（`invalid_quiet_days`）与三插件联合挂载零冲突测试 |
| `qa/r6-platform/test/07-baseline-defect-probes.test.mjs` | 基线严格缺陷探针 | 不弱化断言，直接针对基线 `1098892` 的安全与健壮性缺陷断言应有契约（D1a、D1b、D2、D3a、D3b、D4a、D4b）；生产修复后自动转绿 |

---

## 2. 实际测试命令与连续两次运行结果（一轮返工后）

运行环境：Windows PowerShell 5.1，Node `v24.16.0`。

### 2.1 全量 R6 QA 套件（连续运行两次）

```sh
node --test qa/r6-platform/test/*.test.mjs
```

| 轮次 | 总计 | 通过 | 失败 | 跳过 | 取消 | 退出码 | 说明 |
|---|---:|---:|---:|---:|---:|---:|---|
| Run 1 | 43 | 29 | 9 | 5 | 0 | 1 | 9 项失败 = `07` 基线缺陷探针 7 项 + `03` 执行/参数拒绝后收回工具契约 2 项（依赖 `registry` 保守收回实现，合入联调时转绿）；5 项跳过为孤立分支尚未合入的真实插件联调 |
| Run 2 | 43 | 29 | 9 | 5 | 0 | 1 | 与 Run 1 完全一致，无抖动、无临时文件残留 |

### 2.2 `R6_REQUIRE_PLUGINS=1` 严格模式检查

```sh
R6_REQUIRE_PLUGINS=1 node --test qa/r6-platform/test/06-real-modules-integration.test.mjs
```

- 孤立分支结果：`6 tests -> 1 pass / 5 fail / 0 skip`（缺少真实插件目录时严格失败，绝不静默跳过）。
- 联调组装 `dm` / `browse` / `social` 返工提交后预期：`6/6 pass, 0 skip`。

### 2.3 既有冻结测试与 `git diff --check`

```sh
node --test modules/platform-core/test/protocol.test.mjs tools/bili/test/r6-receipt.test.mjs tools/bili/test/r5-bili-dm-transport.test.mjs tools/bili/test/scheduler.test.mjs
git diff --check
```

- 既有冻结测试：`27 tests -> 27 pass / 0 fail / 0 skip`（退出码 `0`）。
- `git diff --check`：退出码 `0`（无尾随空白与多余空行）。

---

## 2.4 一轮联合验收返工改动摘要（针对 `qa · 62b63cc`）

1. **修复全函数 Proxy（对应验收项 115、116）**：移除会把 `quietAfterDays` 等可选配置键也返回为异步函数的 `createSpyServiceProxy`，替换为普通对象工厂 `createOfflineDomainService`，明确区分领域只读方法、写入陷阱与可选配置覆盖。
2. **补齐三个最小工具真实调用断言与非法配置拒绝**：在 `06-real-modules-integration.test.mjs` 中为 `bili.dm_recent`、`bili.browse_feed`、`bili.social_notifications` 增加真实加载、执行拒权零服务调用、打开后空参数 `{}` 调用及 `service.recent` / `service.feed` / `service.notifications` 命中断言；保留 `social` 传入函数型 `quietAfterDays` 触发 `invalid_quiet_days` 的拒绝用例；支持 `R6_REQUIRE_PLUGINS=1` 禁止跳过。
3. **撤权用例按阶段隔离（对应验收项 100）**：将 `03-permission-isolation.test.mjs` 原混写撤权用例拆分为三项独立用例——参数拒绝（验证 `forbidden` → 验证收回 `not_open` → `whale_open` 重开后复查执行权）、执行阶段撤权、列表阶段撤权；全部拒绝断言严格匹配错误码且断言业务 handler 零调用。

---

## 3. 发现的基线缺陷清单（按风险排序，仅报告未改动业务代码）

### 【高风险】D1a / D1b · `getter` TOCTOU 可走私非法 `event.type` 并绕过 `bili-adapter` 插件命名空间边界

- **位置**：
  - `modules/platform-core/protocol.mjs`（`event()` 第 34/52/53 行多次读取 `input.type`；`capability()` 第 64/74 行多次读取 `input.name`、第 66/75 行多次读取 `input.scenes`、第 68/69 行多次读取 `input.params`）
  - `modules/bili-adapter/index.mjs`（第 19 行先读 `def.name`/`def.effect`/`def.scenes`，第 21 行再把原 `def` 传入 `registry.register(def, fn)`）
- **失败用例**：`07-baseline-defect-probes.test.mjs` — `D1a`、`D1b`
- **失败断言**：
  - `D1a`：`TOCTOU smuggled invalid event.type=admin.forged`
  - `D1b`：`TOCTOU bypassed dm namespace boundary and registered: ["bili.social_hijack"]`（`dm` 插件成功注册出 `bili.social_hijack`）
- **建议修复方向**：
  - 在 `r6-core` 的 `fields()` 或各构造器入口拒绝 accessor 属性（检查 `Object.getOwnPropertyDescriptor` 无 `get`/`set`），并将每个字段只读取一次存入局部变量。
  - 后续解冻 `modules/bili-adapter/index.mjs` 时，先调用 `capability(def)` 拿到冻结副本后再校验前缀/场景/效果并传入 `registry.register`。

### 【高风险】D2 · `createBiliAdapter` 吞掉异步 `policy` 返回的 rejected Promise，触发 `UnhandledPromiseRejection`

- **位置**：`modules/bili-adapter/index.mjs` 第 28–32 行（`return policy(ctx) === true`）
- **失败用例**：`07-baseline-defect-probes.test.mjs` — `D2`
- **失败现象**：`platform-core/index.mjs` 第 37 行对 `authorize` 返回的 Promise 做了 `.catch(() => {})` 防崩溃，但 `bili-adapter` 在外层把 `policy(ctx)` 与 `true` 直接比较返回布尔 `false`，导致外层看不到 Promise，异步 `policy` 抛错直接变成进程级 `unhandledRejection`（`Error: async_policy_boom`）。
- **建议修复方向**：由于 `modules/bili-adapter/index.mjs` 本轮冻结，建议 Codex 合入评审阶段修补为：捕获 `const res = policy(ctx); if (res instanceof Promise) res.catch(() => {}); return res === true;`。

### 【中风险】D3a · `registry.begin()` 未校验 `scene` 合法性

- **位置**：`modules/platform-core/index.mjs` 第 14–18 行
- **失败用例**：`07-baseline-defect-probes.test.mjs` — `D3a`
- **失败现象**：传入 `scene: ''`、`undefined`、`null`、`123`、`'INVALID SCENE!'` 时 `begin()` 均静默成功并封缄注册表，仅在后续 `list()` 返回空数组，掩盖调用方配置错误。
- **建议修复方向**：在 `r6-registry` 中对 `scene` 做与 `capability.scenes` 一致的标识校验（`name(scene)` 或抛出 `invalid_scene`）。

### 【中风险】D3b · `registry.begin()` 校验入站资源失败前就提前置位 `sealed = true`

- **位置**：`modules/platform-core/index.mjs` 第 18 行与第 31 行
- **失败用例**：`07-baseline-defect-probes.test.mjs` — `D3b`
- **失败断言**：`begin()` 因入站 `resource_conflict` 失败后，再次 `register()` 意外抛出 `Error: sealed`。
- **建议修复方向**：将 `sealed = true` 移至 `begin()` 入站资源全部校验通过、回合对象即将返回之前。

### 【中风险】D4a / D4b · `host.start()` 与 `createBiliAdapter` 缺少选项或畸形插件定义时抛出未编码的原生 `TypeError`

- **位置**：
  - `bridge/adapters/platform-v1/host.mjs` 第 9 行（`const {turnId,scene}=options`）
  - `modules/bili-adapter/index.mjs` 第 19 行（`def.name.startsWith` / `def.scenes.every`）与第 25 行（`function start(input,{turnId,scene})`）
- **失败用例**：`07-baseline-defect-probes.test.mjs` — `D4a`、`D4b`
- **失败现象**：缺少 `options` 或插件传入 `{ name: 'bili.dm_broken' }` 抛出无 `.code` 的原生 `TypeError`，破坏全栈统一的 `err.code` 错误契约。
- **建议修复方向**：为 `options` 提供默认空对象（`options = {}`）并用 `check(..., code)` 校验 `def` 结构（或在 `bili-adapter` 解冻后先经过 `capability(def)`）。

### 附：安全加固观察项（未设为失败断言，供架构评审参考）

1. `protocol.mjs` 的 `reserved` 参数名集合目前未涵盖大小写变体（如 `chatid`）、B 站特有路由字段（`targetMid`、`accountMid`、`mid`、`uid`、`userId`、`roomId`）及凭据词（`cookie`、`secret`、`auth`、`apiKey`），且 `capability.params` 未限制键数量上限。
2. `host.dispose()` 关闭全部活跃回合后未标记宿主已销毁，仍可继续调用 `host.start()`；如设计意图为一次性销毁，建议补 `disposed` 守卫。
3. 当 `turn.close()` / `host.dispose()` 触发 `AbortSignal` 时，若 handler 按标准 Node 惯例响应 `signal` 并 reject `AbortError`，`execute()` 会透传 `AbortError` 而非统一为 `{ code: 'closed' }`（若 handler 正常 resolve 则统一 reject `{ code: 'closed' }`）。

---

## 4. 合入后复跑真实模块离线联调指引

合入 `feature/r6-core`、`feature/r6-registry`、`feature/r6-dm`、`feature/r6-browse`、`feature/r6-social` 后，无需修改测试代码，直接执行：

```sh
# 1. 全量独立回归 + 真实三插件自动激活联调 + 缺陷修复核验（禁止跳过）
R6_REQUIRE_PLUGINS=1 node --test qa/r6-platform/test/*.test.mjs

# 2. 单独复跑合入后的真实插件离线联调（6/6 应全绿，0 skip）
R6_REQUIRE_PLUGINS=1 node --test qa/r6-platform/test/06-real-modules-integration.test.mjs

# 3. 核验既有冻结测试未回归
node --test modules/platform-core/test/protocol.test.mjs tools/bili/test/r6-receipt.test.mjs tools/bili/test/r5-bili-dm-transport.test.mjs tools/bili/test/scheduler.test.mjs
```

---

## 5. 未覆盖项

1. **真实三组 B 站插件（`dm/`、`browse/`、`social/`）逻辑执行**：当前孤立分支 `feature/r6-qa` 不含上述目录（默认模式下 `06-real-modules-integration.test.mjs` 5 项显式 `skip`，设 `R6_REQUIRE_PLUGINS=1` 时严格失败）；真实模块的内部业务行为须在合入后复跑 `06` 并结合各组单测验收。
2. **线上真实 B 站网络/Cookie/真实发送**：按规则严格离线，未访问真实账号、线上接口或服务器环境。
3. **DSH 运行时宿主联调**：本轮验证覆盖 `platform-core`、`bridge/adapters/platform-v1/host.mjs` 与 `modules/bili-adapter/index.mjs`；与真实 DSH `agent/inbox/claimed` 宿主循环的实机衔接不在本分支离线范围内。
4. **Linux / WSL 环境复跑**：本次仅在 Windows PowerShell 5.1 + Node `v24.16.0` 验证，建议合入后在 Linux/WSL 复跑一次确认跨平台一致。
