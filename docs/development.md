# 开发与验收

面向改这个插件的人。选路证据在 [status-source.md](status-source.md)。

## 结构

```
worker/main.mjs      唯一接触数据库的地方：轮询 → snapshot → 推面板 + 更新状态栏
src/mc/              ── 数据层：照抄 Magic Context 的读库代码，与 orca 无关 ──
  read.mjs           只读连接 + 照抄 MC 的查询（一次读开一次关）
  text.mjs           状态栏文案、token 格式、tone（MC 的 fmt/trim1 与阈值）
  snapshot.mjs       读取结果 → 面板要的标签（不含原始行，只出计数与元数据）
  test-fixture.mjs   造一个同形状的临时库
src/panel/           ── 渲染层：orca 侧 ──
  panel.tsx          面板 UI（orca components）
  render.mjs         真渲染器：esbuild 转译 panel.tsx，用 orca 模块替身执行，输出文本
src/host.mjs         问 orca「聚焦的 agent 是哪个」（agents.list → sessionId，harness 无关）
src/protocol.ts      面板 ↔ worker 的消息类型
scripts/render-panel.mjs  拿真实库把面板画一遍（验收用）
```

两层之间只有一个接口：`buildSnapshot()` 的输出（`src/protocol.ts` 的 `Snapshot`）。数据层不认识 orca，
渲染层不认识 SQLite —— 所以数据层可以逐字段对着 MC 源码核对，渲染层可以脱离窗口真跑。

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
还没有测量值，都会记进 `errors[]`，值留 `null`，面板渲染成 `—`。0 只表示数据库里真的是 0。

**个别字段读不到不影响面板显示**：那一行是 `—`，其他板块照常画。错误本身进日志（`orca plugin logs` 里的
`mc: read failed — <字段>: <SQL 错误>`，去重，只报一次），不进面板 —— 面板是给你看数的，不是看报错的。
只有**整库读不了**（文件不存在、损坏）才占用面板：那确实没有数可看。

老 schema 是常态（MC 一直在加列），所以会话行按 `pragma table_info(session_meta)` 取实际存在的列，
少一列只让那一项变 `null` 并记一条 `sessionColumns` 错误，不会让整个读取失败。

### 一排 0 到底是谁的问题

面板上一堆 0 只有两种原因：MC 还没写过这个会话，或者插件读的库根本不是 MC 在写的那个（旧副本、
换了 HOME、`dbPath` 写错）。两者的会话行一模一样，看面板分不出来。

所以每次读都算一份「库的体量」并在日志里落一行（值变了才重打）：

```
mc: db footprint — sessions=1301 memories=3123 compartments=3260 notes=48 projects=1256 historianRuns=…
  | newest: 01a25f8c(pi, 15c) 01a255fc(pi, 820c) 01a1b086(pi, 127c)
  | this session: compartments=15 tags=1295 projects=1
```

`newest` 是 MC 最近写过的三个会话，括号里是它们各自的分段数。判读：

- **整体都是 0** → 这个库是空的：MC 没写过，或者 `dbPath` 指错了（换机器最常见）；
- **整体有数、`this session` 是 0** → 库里数据在，是这个会话（或聚焦的会话选错了）没东西；
- 后一种情况日志会补一句 `mc: this session is empty in a database that is not …`，前者补
  `mc: this database is empty for every session …`。

`node scripts/render-panel.mjs` 会打同一行，不用等日志。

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
pnpm install                    # 只为下面两件：esbuild（转译 panel.tsx）与测试
pnpm test                       # node:test，53 例
node scripts/render-panel.mjs   # 拿真实库把面板真跑一遍，打印它显示的内容
orca plugin validate .          # manifest 校验
orca plugin inspect .           # 会拿到哪些权限、内容 hash（本目录装过 node_modules 时会报 symlink 不允许：见下）
orca plugin dev watch .         # 本机调试：加载 + 流式日志 + 面板
orca plugin shot <key>          # 截图
```

`node scripts/render-panel.mjs` 是改面板后的必看项：它用 esbuild 转译 `src/panel/panel.tsx`，用一个
`orca` 模块替身（`atom`/`read`/`set`/`plugin`/`ui` + 面板用到的组件）执行真正的面板代码，把组件树按终端
排版打成文本。数据来自真实的 `context.db`（或 `--fixture`）。`src/panel/render.test.mjs` 跑同一套管道，
所以面板坏了测试会红，而不是等窗口里看不见。

## 验收记录

| # | 判据 | 状态 |
| --- | --- | --- |
| 1 | `orca plugin validate .` exit 0 | ✅ |
| 2 | `orca plugin dev watch .` 面板出现、控制台无 error | ⛔ 本机跑不了，见下 |
| 3 | 面板用真实库真渲染（本会话 01a25f8c，工作目录 `/home/shay/extensions`） | ✅ `node scripts/render-panel.mjs`：16 ms、11 板块、0 失败读、2604 字节 JSON，输出见下 |
| 4 | 库临时改名 → 降级不崩、改回自动恢复 | ✅ `src/worker.test.mjs` |
| 5 | 单次轮询 < 50 ms | ✅ 真实库全板块读 ≈20 ms |
| 6 | 只读（源码无写 SQL、库 mtime 不变） | ✅ `src/source.test.mjs` |
| 8 | 缺表/缺列 → 该行 `—`、其他板块照常画、错误只进日志 | ✅ `src/mc/read.test.mjs`（少一列不拖垮整次读）+ `src/panel/render.test.mjs`（缺表时 11 板块仍渲染，面板里不出现 SQL 错误） |
| 7 | 关掉 setting 后状态栏消失且停止轮询 | ✅ `src/worker.test.mjs` |

第 2 条在本机跑不了：`orca plugin dev load` 报 `Plugin service is not available on this runtime`（orca 应用在跑，
但这个 server runtime 没开插件服务）；`orca plugin check .` 另缺
`/home/shay/opt/resources/plugins/declarative/orca-test-register.mjs`，orca 自带的示例插件同样报错。
属环境缺口，需要在有插件服务的 orca 桌面版上跑。

第 3 条的实际输出（`node scripts/render-panel.mjs`，本会话，2026-12-10 21:0x）：

```
database: /home/shay/.local/share/cortexkit/magic-context/context.db
session:  01a25f8c (pi) source=recent
read:     16 ms, 11 sections, 0 failed reads
json:     2604 bytes

# Magic Context  21% [badge:neutral]  [icon:refresh] Read context.db again
[progress] Context used 21.4%
session 01a25f8c (pi) · just now · newest session
idle [badge:neutral]
SYSTEM
Harness  pi
Model  agentfacade/coder-main
Context limit  —  unknown
Cache TTL  5m
System prompt  9.5K
CONTEXT
Used  21.4%   Input  160.8K   New work  527.2K   Total input  603K
Protected  37.5K   Boundary  ordinal 779   Threshold hits  0
COMPARTMENTS
Count  12   Latest  #11 Rebuilt orca-magic-context status panel…   Latest age  24m ago
MEMORIES
Active (project)  532   In memory block  22   Session facts  0
Session notes  0   Smart notes  1
USER PROFILE
Version  19   Cached m0  19   Tokens  —  measured inside Magic Context, not stored
CONVERSATION
Conversation  30K   Tool calls  104.3K
TOOL DEFS
Schema cost  5.7K  18 tools, coder-b (measured for a different model)   Measured  22d ago
TAGS
Total  1042   Active  459   Dropped  583   Compacted  0
REDUCTIONS
Pending  39  drop 39   Dropped tokens  275K
HISTORIAN
Runs  5 ok, 0 failed  0 noop   Last run  success · 24m ago
DREAMER
Last run  8h ago   Tasks  1 ok, 0 failed   Smart notes  0 surfaced, 0 pending
Read-only · /home/shay/.local/share/cortexkit/magic-context/context.db
```

真的跑出来的样子见上（上面为节省行数把同一板块的几行并成了一行，脚本原始输出是一行一项）。
`Total = Active + Dropped` 这类自洽关系可以直接核对。


## 坑（文档里没有，踩过）

- 状态栏贡献点是 `contributes.statusBarItems`（数组；orca 文档标 1.4.248 起），动态值走
  `orca.statusBar.update({ id, text, tone, visible })`。
- 面板图标只能取 `PLUGIN_PANEL_ICONS` 里的名字，没有 `brain`（`gauge` / `database` / `layers` 可用）。
- `session_meta` 有 100+ 列且含大 BLOB：禁 `select *`。
- MC 的状态栏百分比在它自己进程里还来自实时 context usage，进程外只有 `last_context_percentage`；
  `contextLimit` 只读 `detected_context_limit`，MC 没记过就显示为空（不猜窗口大小）。
- `project_state` 里用户档案只有一行 `project_path = '__global__'`（存档是全局的，不是按工程的）。
  按工程路径去查会查不到、误报版本 0。
- `node_modules` 在插件目录里只对**开发目录**无害：orca 发现开发目录时按
  `DEV_FOLDER_SKIPPED_DIRECTORIES` 跳过它，`orca plugin validate .` 也过；但 `orca plugin inspect .`
  按安装产物哈希整棵树，遇到 pnpm 的 symlink 就报 `symlink not allowed in plugin content`。
  从 git 装（不含 `node_modules`，已在 `.gitignore`）不受影响；本地要看 inspect 就先移走 `node_modules`。
- 面板回答里不能有 `undefined`：orca 用 `z.json()` 校验，`note: undefined` 会让整个回答变成
  `answered with a non-JSON value`。`buildSnapshot` 结尾统一过 `withoutUndefined()`。
