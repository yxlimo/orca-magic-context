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
| 各项计数、token 列 | `packages/plugin/src/plugin/rpc-handlers.ts`（`buildSidebarSnapshot`） |

MC 侧栏里那些依赖**进程内实时状态**的数字（工具定义实测 token、token 桶校准、rust 模块的 compartment 数）
在进程外无法等价重算，插件不显示它们，也不拿别的值凑。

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

实测：真实库（200 MB+，WAL，MC 正在用）单次读 2.8–3.0 ms。

## 轮询

只在有东西看的时候跑：状态栏项开着，或有面板打开。没有面板且状态栏关掉时 worker 完全停止读库。

## 开发

```bash
node --test src/*.test.mjs      # 38 例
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
| 3 | 面板数字与直接查库逐字段一致 | ✅ 真实库：`mc: 120.5K (16%) · idle`、3 compartments、515 memories、1 smart note |
| 4 | 库临时改名 → 降级不崩、改回自动恢复 | ✅ `src/worker.test.mjs` |
| 5 | 单次轮询 < 50 ms | ✅ 真实库单次读 2.8–3.0 ms |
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
