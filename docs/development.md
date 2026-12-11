# 开发与验收

面向改这个插件的人。选路证据在 [status-source.md](status-source.md)。

## 结构

```
worker/main.mjs     唯一接触数据库的地方：轮询 → snapshot → 推面板 + 更新状态栏
src/host.mjs        问 orca「聚焦的 agent 是哪个」（agents.list → sessionId，harness 无关）
src/read.mjs        只读连接 + 照抄 MC 的查询（一次读开一次关）
src/snapshot.mjs    读取结果 → 面板要的标签（不含原始行，只出计数与元数据）
src/text.mjs        状态栏文案、token 格式、tone（MC 的 fmt/trim1 与阈值）
src/panel.tsx       面板 UI（orca components）
src/protocol.ts     面板 ↔ worker 的消息类型
src/*.test.mjs      node:test；src/test-fixture.mjs 造一个同形状的临时库
```

## 数据从哪来

MC 没有进程外的状态 API（四条备选路线的证据见 [status-source.md](status-source.md)），所以插件读它自己的
SQLite 库，并且**逐字段照抄 MC 自己的算法**：

| 显示的东西 | MC 的出处 |
| --- | --- |
| 状态栏文案、historian 状态 | `packages/pi-plugin/src/status-line.ts` |
| 面板全部板块 | `packages/plugin/src/plugin/rpc-handlers.ts`（`buildSidebarSnapshot`）+ `packages/plugin/src/tui/slots/sidebar-content.tsx`（板块划分） |
| 板块里的行 | `session_meta` 列、`compartments`、`memories`、`notes`、`session_facts`、`tags`、`pending_ops`、`historian_runs`、`tool_definition_measurements`、`dream_runs` |

面板板块（与 MC 侧栏同名同序）：System / Context / Compartments / Memories / Conversation / Tool Defs /
Tags / Reductions / Historian / Dreamer。

MC 侧栏里那几项依赖**进程内实时状态**：有效 execute threshold（配置 + 按模型换算）、tail hygiene 的实时扫描、
m[0] 的 docs/profile 归属 token（要 MC 的分词器）。这些进程外拿不到，插件不显示，也不拿别的值凑。

## 读不到就报错，不许当 0

每个可选读取都过 `attempt(errors, field, fallback, read)`：表/列不存在（老版本 MC 的库）、工程绑定缺失、
还没有测量值，都会记进 `errors[]`，值留 `null`，面板渲染成 `—` 并在顶部列出「N reads failed」及每条的
SQL 错误原文。0 只表示数据库里真的是 0。

## 会话选择

`session_meta` 是 pi / opencode2 / omp 共用的表，historian 子会话也写在这里，所以 harness 名字不足以说明
哪一行是「你正在看的那个」。规则：

1. `orca.agents.list()`（需 `agent:read` 能力）回答聚焦工作区的 agent：`sessionId`、种类、`state`。
   取正在干活的（working / blocked / waiting）优先，同档取 `stateStartedAt` 最新；
2. 用这个 `sessionId` 精确查 `session_meta`——与 harness 无关；
3. 问不到（未授权、旧宿主、MC 还没写过该行）时退回：`is_subagent = 0` 里优先 `harness = 'pi'`，
   再取 `last_response_time` 最新的。面板据此标 `focused agent` 或 `newest session`。

## 只读怎么保证

- 连接：`new DatabaseSync(path, { readOnly: true })` + `pragma query_only = 1` + `pragma busy_timeout = 3000`；
- 每次读开一次、读完就关（约 0.2 ms），这样 MC 换库/改名会立刻表现为读取失败，而不是一直读旧 inode；
- 只出计数与元数据：`memories.content`、`compartments.content`、`notes.content` 一行都不读；
- `src/source.test.mjs` 扫描源码：模块里不许出现写 SQL 动词，`db.exec` 只允许两条 pragma。

实测：真实库（200 MB+，WAL，MC 正在用）单次读 **≈20 ms**（前一版只读会话行和 4 个计数是 2.8 ms；
加上 tags / historian_runs / tool_definition_measurements / dream_runs 后是 20 ms，仍远低于 50 ms 预算）。

## 轮询

只在有东西看的时候跑：状态栏项开着，或有面板打开。没有面板且状态栏关掉时 worker 完全停止读库。

## 宿主进程在哪、日志在哪

`worker/main.mjs` 跑在 **orca 的插件宿主（server 那台机器）**，面板只是它画的界面；远程环境
（`--environment` / 配对码）时两者不在同一台机器上。因此 `dbPath`、`agents.list()`、数据库都是宿主那台的，
日志也在宿主上（`orca plugin logs local.magic-context`）。

worker 通过 `orca.log` 记录的（都带 `mc:` 前缀）：启动（平台 / node / pid / `grantedCapabilities`）、
设置变化、每次读的结论（`read startup|poll|mc.snapshot|mc.refresh — session=… source=… errors=… sections=… bytes=…`）、
每个读失败的字段（**去重**，只报一次）、状态栏显示/隐藏、面板接入与断开、`mc.snapshot answered (fresh read|cached)`、
轮询异常（带 stack）。

**面板的回答必须是 JSON。** orca 用 `z.json()` 校验 `panels.handle` 的返回值
（`src/main/plugins/panels/plugin-panel-bridge.ts`），而 JSON 里没有 `undefined`：只要有一行
`note: undefined`，整个回答就变成 `answered with a non-JSON value`，面板一个字也显示不出来。
所以 `buildSnapshot` 结尾统一走 `withoutUndefined()`，`src/snapshot.test.mjs` 用 JSON 往返把它钉住。

## 开发

```bash
node --test src/*.test.mjs      # 43 例
orca plugin validate .          # manifest 校验
orca plugin inspect .           # 它会拿到哪些权限、内容 hash
orca plugin dev watch .         # 本机调试：加载 + 流式日志 + 面板
orca plugin shot <key>          # 截图
```

## 验收记录

| # | 判据 | 状态 |
| --- | --- | --- |
| 1 | `orca plugin validate .` exit 0 | ✅ |
| 2 | `orca plugin dev watch .` 面板出现、控制台无 error | ⛔ 本机跑不了，见下 |
| 3 | 面板板块与直接查库一致 | ✅ 真实库：`mc: 174.5K (23%) · idle`；3 compartments、519 memories、session facts 0、595 tags（dropped 383 / 206.2K tokens）、93 pending drops、historian 3 ok、tool defs 5.7K、dreamer 5h 前 |
| 4 | 库临时改名 → 降级不崩、改回自动恢复 | ✅ `src/worker.test.mjs` |
| 5 | 单次轮询 < 50 ms | ✅ 真实库全板块读 ≈20 ms |
| 8 | 缺表/缺列 → 面板列出失败字段并显示 `—` | ✅ `src/read.test.mjs`（缺 tags/pendingOps/tool defs、缺工程绑定）+ `src/snapshot.test.mjs` |
| 6 | 只读（源码无写 SQL、库 mtime 不变） | ✅ `src/source.test.mjs` |
| 7 | 关掉 setting 后状态栏消失且停止轮询 | ✅ `src/worker.test.mjs` |

第 2 条在本机跑不了：`orca plugin dev load` 报 `Plugin service is not available on this runtime`（orca 应用在跑，
但这个 server runtime 没开插件服务）；`orca plugin check .` 另缺
`/home/shay/opt/resources/plugins/declarative/orca-test-register.mjs`，orca 自带的示例插件同样报错。
属环境缺口，需要在有插件服务的 orca 桌面版上跑。

## 坑（文档里没有，踩过）

- 状态栏贡献点是 `contributes.statusBarItems`（数组；orca 文档标 1.4.248 起），动态值走
  `orca.statusBar.update({ id, text, tone, visible })`。
- 面板图标只能取 `PLUGIN_PANEL_ICONS` 里的名字，没有 `brain`（`gauge` / `database` / `layers` 可用）。
- `session_meta` 有 100+ 列且含大 BLOB：禁 `select *`。
- MC 的状态栏百分比在它自己进程里还来自实时 context usage，进程外只有 `last_context_percentage`；
  `contextLimit` 只读 `detected_context_limit`，MC 没记过就显示为空（不猜窗口大小）。
