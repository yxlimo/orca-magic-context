# 数据源：为什么是「只读它的数据库」

本文件记录选路的证据与结论，避免以后重新走一遍。结论先行：**magic-context（下称 MC）没有进程外的状态 API**，
所以插件读它的 SQLite 库；能复制的是它自己算这些字段的那段代码，不能复制的是依赖进程内实时状态的那部分，
那部分明确不显示，不猜。

## 一、走过的四条路

### 1. 直接 import MC 的导出函数 —— 做不到

- `@magic-context/core/*` 不是发布包，只是 tsconfig 路径别名：
  `packages/cli/tsconfig.json:18`、`packages/pi-plugin/tsconfig.json:18`、`packages/e2e-tests/tsconfig.json:14`
  全都指向 `packages/plugin/src/*`。仓库里没有名为 `@magic-context/core` 的包。
- Pi 扩展的发布产物 `@cortexkit/pi-magic-context` 只有 `"."` 一个 exports，指向 `dist/index.js`
  （12 MB、63,892 行的拆分 bundle，chunk 名带 hash，如 `index-226a4410.js`）。它是**宿主扩展入口**：
  import 即注册 pi 的 hooks（`registerStatusLine` 监听 session_start / agent_end / message_end …），
  不是无副作用的查询函数。
- OpenCode 插件（`@cortexkit/opencode-magic-context`）同理，peerDeps 是 `@opencode-ai/plugin`、
  `@opentui/core`、`solid-js`，只有装进宿主进程才有意义。

结论：没有可被另一个进程 import 的状态 API。若硬接 bundle 内部的 hash chunk，等于依赖一个随时会变的私有形状。

### 2. 调它的 CLI —— 没有那条命令

`@cortexkit/magic-context` 的子命令只有 setup / doctor / migrate 三族
（`packages/cli/src/commands/`：`setup*.ts`、`doctor*.ts`、`migrate*.ts`），没有 `status`；
`doctor` 是**配置体检**（插件装没装、缓存对不对、库能不能修），不是会话状态，也没有机器可读的状态输出。

### 2b. `packages/` 下每个包的导出符号（逐个查过）

不是只有 pi 那个包——七个包全查了，只有三个是可发布的：

| 包 | 可发布 | 导出 | 能不能在进程外用 |
| --- | --- | --- | --- |
| `packages/cli` → `@cortexkit/magic-context` | 是 | 只有 `bin`（`dist/index.js`）；`main` 从 `src/cli.ts` 导出，不在 `exports` 里 | 无状态子命令，见上 |
| `packages/pi-plugin` → `@cortexkit/pi-magic-context` | 是 | `"."` = `dist/index.js`；命名导出只有 pi 宿主用的小工具（`persistPiMessageEndModelMeta`、`handlePiSessionBeforeCompact`、`resolveHistorianFromConfig`…）+ `default` 扩展注册函数 + `__test` | 全绑 pi 宿主，没有算状态的函数 |
| `packages/plugin` → `@cortexkit/opencode-magic-context` | 是 | `"."` 与 `"./tui"`；`src/index.ts:1232` 只有 `export default plugin` | 绑 opencode 宿主（peerDeps `@opencode-ai/plugin`、`@opentui/core`、`solid-js`） |
| `packages/dashboard` → `@cortexkit/magic-context-dashboard` | 否（private） | 无 `exports`，是 Tauri 桌面应用（Rust 侧读库，前端 solid-js） | 只有 GUI，没有 JSON/HTTP 接口；其 release 产物是桌面二进制 |
| `packages/docs` | 否（private） | 无 | 文档站 |
| `packages/e2e-tests` | 否（private） | 无 | 测试 |
| `packages/retina-local-fs` | 否（private） | `"./provider"`、`"./path-fence"` | 与本主题无关（文件系统 provider） |

所以「拿别的包导出的东西来用」这条路走不通：可发布的三个包，一个是 CLI（无状态命令）、两个是宿主插件（导出的是
宿主生命周期函数）。真正算状态的 `buildSidebarSnapshot` / `buildStatusDetail` 在 `packages/plugin/src` 里是
**导出给测试用**的模块级函数，没有出现在任何包的 `exports` 里。

顺带一句：orca 这边**不需要**只服务 pi —— 会话与 harness 由 `orca.agents.list()` 指认（见下节），
pi / opencode / omp 一视同仁。

### 3. 复制它的实现 —— **采用**

可复制的部分（本插件 `src/read.mjs` 与 `src/text.mjs` 逐字段照抄）：

| 显示的东西 | MC 的出处 | 我们照抄了什么 |
| --- | --- | --- |
| 状态栏文案 `mc: 90.1K (12%) · idle` | `packages/pi-plugin/src/status-line.ts` | `session_meta` 一行读取的列、`fmt`/`trim1` 的 K/M 规则、`renderHistorianState` 的 idle / historian / ⚠ historian failed（60 s 窗口） |
| 上下文占用 %、输入 token | 同上（`last_context_percentage`、`last_input_tokens`） | 同名列，不做二次换算 |
| compartments 数 | `packages/plugin/src/plugin/rpc-handlers.ts`（`buildSidebarSnapshot`） | `COUNT(*) FROM compartments WHERE session_id = ?` |
| 记忆数 | 同上 | `memories WHERE project_path = ? AND status = 'active'` |
| 会话笔记 / 智能笔记 | 同上 | `notes` 两个 COUNT（`type='session' AND status='active'`；`type='smart' AND status='ready'`） |
| 待处理操作 | 同上 | `pending_ops WHERE session_id = ?` |

不可复制的部分（进程外拿不到，所以不显示）：`buildSidebarSnapshot` 还依赖

- `liveSessionState`（进程内 latch：本会话的 provider/model/agent），
- `getMeasuredToolDefinitionTokens(...)`（工具定义实测 token），
- `moduleStatus`（rust 模块的 `compartment_count`、`pending_drop_count`、`compartment_tokens`），
- `calibrateBuckets(...)`（token 桶按真实 input token 校准）。

这些只在 MC 自己的宿主进程里有。我们照抄的边界是「能等价重算的」；剩下的一律留空，并在面板上不并列展示，
以免出现「我们的数字和 /ctx-status 不一致」这种更难解释的问题。

### 4. 全局 rust server —— 今天不可行

- 2026-11-13 确实交付过一个只读 HTTP+JSON 服务 `~/extensions/mc-monitor`
  （`/v1/live`、`/v1/events` SSE、`report` 全局快照等，见 `~/research/docs/agent/mc-monitor-delivery-20261113.md`），
  但**磁盘上已经没有了**：`~/extensions/mc-monitor` 不存在，只剩那份交付文档和 turso 引擎选型 spike
  (`~/research/labs/mc-monitor-spike`)。交付文档写明它是独立本地仓库、`本地提交 898682c，未 push`，
  所以没有可下载的发布产物。
- MC 自带的 Rust 侧（`crates/mc-module` → 二进制 `ck-mc`）**不是独立服务**：它是 subc 模块，
  靠 `--subc <connection-file>` 由 `ck-subc` 守护进程托管，并持有单写者 lease
  （`crates/mc-module/src/main.rs` 顶部注释、`Cargo.toml` 里 `subc-client-rs` 的 `serve`）。
  本机没有 subc daemon 在跑（`ps` 无进程、无 socket），要用就得把 ck-subc 一起装起来。
- 结论：插件「安装时下载并拉起一个全局服务」这条路的**前置条件是先有发布产物**。要做就得复活 mc-monitor
  并发 GitHub release，再让插件下载——那是另一个决定，不是这次实现的一部分。

## 二、会话怎么选

`session_meta` 是 pi 与 opencode2 共用的表，且 historian 子会话也写在这里。选择规则：

`session_meta` 是 pi / opencode2 / omp 共用的表，且 historian 子会话也写在这里。而这个插件跑在 orca 里，
所以**会话只由 orca 指认，没有任何兜底**：

1. `agent.status.changed` 事件里的 `sessionId`（agent 自己的会话 id）——最准，也不依赖 `agent:read`；
2. 首读还没收到事件时，`orca.agents.list()`（需要 `agent:read` 能力）回答聚焦工作区里的 agent：`sessionId`、
   `agent` 种类、`state`。取「正在干活」的那个（working / blocked / waiting）优先，同档取 `stateStartedAt`
   最新的；
3. 拿到 id 后精确查 `session_meta`——**与 harness 无关**，pi、opencode、omp 一视同仁。

拿不到 id 时**没有第 4 步**：面板显示「没有会话」并给出原因（`no-session-signal` / `not-written-yet`）。
早期版本在这里退回「`is_subagent = 0` 里 `last_response_time` 最新的一行」，那等于把「机器上最后被写的会话」
当成「你眼前的会话」，切项目或别的 agent 刚回过话时就显示错的那一场，而且面板上没有任何标识说明这一点。

这样多会话并存时不再「只会选最近那个」：orca 知道每个终端跑的是哪个 agent、哪个 session
（`agents.list` 的字段见 orca 的 `docs/reference/plugin-host-api.md`）。

## 三、只读是怎么保证的

- 连接：`new DatabaseSync(path, { readOnly: true })` + `pragma query_only = 1` + `pragma busy_timeout = 3000`；
- 每次读开一次、读完就关（约 0.2 ms），这样 MC 换库/改名会立刻表现为读取失败，而不是一直读旧 inode；
- 只出计数与元数据，`memories.content`、`compartments.content`、`notes.content` 一行都不读；
- `src/source.test.mjs` 扫描源码：模块里不许出现写 SQL 动词，`db.exec` 只允许两条 pragma。

实测：真实库（200 MB+，WAL，MC 正在用）单次读 2.8–3.0 ms。
