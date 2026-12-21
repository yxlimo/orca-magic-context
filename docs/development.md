# 开发与验收

面向改这个插件的人。选路证据在 [status-source.md](status-source.md)。

## 结构

```
worker/main.mjs      轮询 → snapshot → 推面板 + 更新状态栏；远端工作区交给 src/remote
src/mc/              ── 数据层：照抄 Magic Context 的读库代码，与 orca 无关 ──
  query.mjs          一份查询计划（queryBundle/queryParams/executeQueries/assemble*），本地与远端 helper 共用
  read.mjs           本地入口：只读连接（一次读开一次关）+ 走 query.mjs；readStatus 只读会话私有行，readProjectStatus 只读项目共享行，readGlobalStatus 只读全局/用户行，readProject 出项目会话列表
  identity.mjs       项目身份：照抄 project-identity.ts（git 根提交 → `git:<sha>`，否则 `dir:` + md5）
  source.mjs         读取结果 → MC 视图要的输入（StatusViewSource）：窗口、阈值、cache、dreamer…
  view.mjs           MC 的视图模型（照抄 status-view.ts）：标题、标题行、token 条、各板块的行
  m0.mjs             cached_m0/m1 里各块的分块 token 归属
  config.mjs         读 MC 自己的 magic-context.jsonc（阈值、history budget、cache TTL）
  text.mjs           状态栏文案、token 格式、tone（MC 的 fmt/trim1 与阈值）
  snapshot.mjs       把上面两层接起来，出面板要的 JSON；`buildSessions` 出项目会话列表，`buildSessionDetail` 出单个会话的懒读
  test-fixture.mjs   造一个同形状的临时库
src/remote/          ── 远端工作区：数据库留在别的 host，只回传行 ──
  cli.mjs            调 orca CLI 的 terminal/file 命令（`--environment` / `--worktree` 选择器，Windows cmd.exe 引号规则）
  session.mjs        每个 host 一个终端：探解释器 → 分块上传 helper → MCREQ/MC_RESP 行协议；串行队列、坏终端重建一次、停用时关闭
  workspace-lookup.mjs 配对环境工作区解析：`environment list --json` → 各环境 `worktree list --environment <id>`，按 id 或 branch/displayName 匹配并缓存（本机 workspace.list 缺行时用）
  session-titles.mjs  远端会话标题与当前会话：`agent list --json` 开放 tab + `search --query path:<远端工作区> --sort newest --limit 100 --json` 远端索引；provider 映射含结构化链接、行内 providerSessionId、同工作区 `updatedAt` 精确毫秒、唯一精确标题兜底；按工作区过滤并选出 live 优先/最新的 `focused`；缓存与失败日志去重
  helper-scripts.mjs 内嵌的 python/node helper 源码：只读打开远端 context.db，算远端项目身份，跑同一套查询计划，返回行和小文件
src/panel/           ── 渲染层：orca 侧 ──
  panel.mjs          面板 UI（orca components + `h()`），只画 view，不认识 SQLite
  render.mjs         真渲染器：把 `orca` 解析成替身模块，直接执行 panel.mjs，输出文本（无转译）
src/host.mjs         问 orca 这个工作区有哪些 agent（agents.list），并给 workspace.list（工作区目录与 hostId）
src/event-scope.mjs  判一个 agent 事件是不是本工作区的（workspaceListId 比对，三值）
src/host-session.mjs 把宿主给的 session id 归一化成库里那个键（pi 报的是转录文件路径）
src/session-titles.mjs 会话标题：打开的 tab 取 `agents.list.title`，历史取 `agent.listSessions`，都没有则 null
src/protocol.ts      面板 ↔ worker 的消息类型（含 MC 视图的 View 形状）
scripts/render-panel.mjs  拿真实库把面板画一遍（验收用）
```

数据层与渲染层之间的唯一接口是 `src/protocol.ts` 的 `Snapshot`，其中 `view` 就是 MC 自己的状态视图
（`title / headline / windowLine / bar / breakdown / sections / warnings`）。所以「面板和 MC 对不上」这类
问题只需对着 `view.mjs` 和 `status-view.ts` 比，渲染层不掺和。

## 数据从哪来

MC 没有进程外的状态 API（四条备选路线的证据见 [status-source.md](status-source.md)），所以插件读它自己的
SQLite 库，并且**逐字段照抄 MC 自己的算法**：

| 显示的东西 | MC 的出处 |
| --- | --- |
| 状态栏文案、historian 状态 | `packages/pi-plugin/src/status-line.ts` |
| 视图的板块、行、顺序、格式 | `packages/plugin/src/shared/status-view.ts`（两个宿主共用的一份视图模型） |
| 视图的输入字段 | `packages/pi-plugin/src/dialogs/status-dialog.ts` + `packages/plugin/src/plugin/rpc-handlers.ts` |
| token 归属（各块多少 token） | `packages/plugin/src/hooks/magic-context/m0-token-breakdown.ts` + `decay-render.ts` |
| 窗口几何（usable / reserve） | `packages/plugin/src/shared/window-geometry.ts` + `model-context-limits-<harness>.json` |
| 配置里的阈值 / budget / cache TTL | `~/.config/cortexkit/magic-context.jsonc` |
| 会话私有行 | `session_meta`、`compartments`、`notes`（session）、`tags`、`pending_ops`、`historian_runs`、`tool_definition_measurements`、`session_facts`（计数） |
| 项目身份（`git:<根提交 sha>` / `dir:<md5>`） | `packages/plugin/src/shared/project-identity.ts` |
| 一个项目的会话列表（近 7 天、非子代理） | `session_projects` × `session_meta`（`coalesce(is_subagent, 0) = 0` 且模型键不含 `subagent`、`last_response_time` 窗口；老 schema 缺列见正文） |
| 会话标题 | Orca `agents.list.title`（开放 tab）+ `agent.listSessions`（历史，`history:read`，Host API 1.9 / orca ≥1.4.259）；数据库不存标题 |
| 项目共享行（项目 / 活跃记忆 / 分类与重要度 / Smart notes / 项目文档 / Primers / Dreamer / Project state / Embedding） | `session_projects` 绑定 / `memories`（active/permanent 未过期；重要度直方图只取 active，照 `memory-diagnostics.ts`）/ `notes`（smart ready/pending）/ `project_key_files` + `project_key_files_version` / `primers`（active + last_observed_at + stale 判据照 `task-gates.ts`）/ `task_schedule_state`（`last_run_at` 最大值、`failed`/`skipped` + `last_error`）/ `project_state`（epoch/updated）/ `embedding_registrations` + `memory_embeddings` + `git_commit_embeddings`（覆盖口径照 `getMemoryEmbedCoverage`/`countEmbeddedCommits`）；Dreamer backlog 按 `task-gates.ts` 的计数口径计算，算不出的任务为 `null`（面板 `—`） |
| 全局/用户行（User Profile / 配置 / tick 阻塞） | `user_memories`（active）/ `project_state` 的 `__global__` 行 / `schema_migrations_meta.dreamer_tick_last_failure` / 读 `~/.config/cortexkit/magic-context.jsonc` 的状态 |

分母（`Denominator` 和标题行右边那半）按 MC 的顺序取：模型目录算出的 usable 窗口 →
`session_meta.last_usage_context_limit`（provider 上次报的窗口）→ `detected_context_limit`；三个都没有就是
`—`，不印「0 tokens」。

token 归属靠 `cached_m0_bytes` / `cached_m1_bytes` 里的分块文本。MC 用真实分词器（`ai-tokenizer`，31 MB），
装载不了时它自己退到 `Math.ceil(长度 / 3.5)`，插件用同一个除法 —— 所以没分词器的地方，数字和 MC 有分词器时
会有几个百分点的差，行和占比是对的。`factTokens` 是 0（facts 已并进 session-history，MC 里同样是 0）。

**只有进程内状态才有的，插件一律留空（`—`）**：

- `Protected tags`：哪些 tag 在保护窗口里，由运行中的 transform 走一遍会话分支决定（`protection-window.ts`），
  库里没有这一列。
- `Hygiene`：tail hygiene 的基线是内存里的扫描结果。
- MC 运行时的配置代次（`live.current().generation`）不写盘，不显示；全局块的 `Config` 行只表示配置文件能读 / 没配置 / 读不了。`dream_runs` 是已退役的 V1 运行日志，Dreamer 状态只读 `task_schedule_state`。

## 数据作用域：会话 / 项目 / 全局

读层是三个互不依赖的入口，每个入口只能读自己作用域的表：

- `readStatus(path, { sessionId, … })` —— **会话私有**。不接 `projectPath`，不查 `session_projects`、项目的 `memories` /
  `notes` / `primers` / `project_key_files`、全局 `project_state` / `user_memories`、`task_schedule_state`。
  会话视图里的 `Memories` / `User Profile` 是 `cached_m0_bytes` 内这一会话的 token 桶，不是项目/全局总数。
- `readProjectStatus(path, projectPath)` —— **项目共享**。只依赖 `projectPath`，不读任何会话行，也不读全局表；
  给出 `Memories active`、记忆分类/重要度分布、`Smart notes ready`/`pending`、`Project docs`（文件数 + 版本）、`Primers active`/`last observed`、Dreamer `last run` / `failing` / `skipped` / `backlog` / `unsupported`、`Project state`、`Embedding model`/`coverage`。缺少某张表时对应字段是 `null`，不是 0。
- `readGlobalStatus(path)` —— **全局 / 用户**。只读 `user_memories`（active）、`project_state` 的 `__global__` 行、
  `schema_migrations_meta.dreamer_tick_last_failure` 和配置文件读取状态；`User Profile active/version`、`Config`、
  `Dreamer blocked` 都在这里，绝不混进会话或项目块。
- `readProject(path, projectPath)` —— 项目近 7 天、非子代理（`is_subagent` 或模型键含 `subagent`）会话列表；只依赖 `projectPath`。

面板据此分三层画：顶部 `Global / user · all projects` 一块；中间每个会话一个折叠项，只放该会话的 `view`；底部
`Project shared (all sessions) · Magic Context` 一块，始终在折叠项之外。**没有识别出会话时**，全局块和项目块照常
显示（只要项目算得出来）；`projectPath === null` 时项目块写 `project-unknown` 的明确原因，项目读失败写
`project-read-failed`，不会假装成空项目。`mc.session` 的单会话懒读只返回该会话 `view`，不夹带项目/全局行。

**Dreamer 状态只读 `task_schedule_state`**（`last_run_at` 的最大值、`last_status = 'failed'` 且 `last_error` 非空、
`last_status = 'skipped'` 且 `last_error` 非空）；已退役的 `dream_runs.tasks_json` 一行都不读。`evaluate-smart-notes`
在 smart notes 关闭时整项排除。`Dreamer backlog` 按 MC 的 `task-gates.ts` 口径从库里算：map-memories / verify / classify-memories（≥10 条 live 记忆才计 pending）/ evaluate-smart-notes / promote-primers / refresh-primers；其余任务或不可读字段保持 `null`（面板 `—`），不编造。

## 读不到就报错，不许当 0

每个可选读取都过 `attempt(errors, field, fallback, read)`：表/列不存在（老版本 MC 的库）、工程绑定缺失、
还没有测量值，都会记进 `errors[]`，值留 `null`，面板渲染成 `—`。0 只表示数据库里真的是 0。

**个别字段读不到不影响面板显示**：那一行是 `—`，其他板块照常画。错误本身进日志（`orca plugin logs` 里的
`mc: read failed — <字段>: <SQL 错误>`，去重，只报一次），不进面板 —— 面板是给你看数的，不是看报错的。
只有**整库读不了**（文件不存在、损坏）才占用面板：那确实没有数可看。

老 schema 是常态（MC 一直在加列），所以会话行按 `pragma table_info(session_meta)` 取实际存在的列，
少一列只让那一项变 `null` 并记一条 `sessionColumns` 错误，不会让整个读取失败。

会话行（`session_meta`）也只保留 `SESSION_PAYLOAD_COLUMNS` 白名单：先算 `cached_m0_bytes`/`cached_m1_bytes` 的 token 归因（`__m0Tokens`），再丢掉这两个 BLOB 以及 `trailing_blank_decisions`、`auto_search_hint_decisions`、`deferred_execute_state`、`memory_block_cache` 等大列；本地读和远端 helper 共用同一份白名单，旧 schema 缺的列直接跳过，缺列不会让整行失败。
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

## 面板跟着对话走

面板不在挂载时读一次就完事。三条路都会触发一次新的读：

1. **agent 状态变化**（`agent.status.changed`）：一轮对话里每走一步都会有事件，面板据此重读，
   400 ms 内合并成一次，不会一个 token 一次请求；
2. **切换工作区**（`workspace.changed`）：**订阅那一刻就发一次**，所以面板一开就知道自己在哪个工作区；
3. **worker 轮询**（默认 5 s）：兜底，事件没到也能跟上。

面板要把自己知道的东西随请求发给 worker（worker 看不见面板挂在哪个工作区，`plugin.request` 里也没有）。
但 Orca 给 frame 的东西比想象中少，这两点必须按真实载荷写：

- `workspace.changed` 的载荷是 **`{ context }`**，不是 `{ workspaceId, ... }`；而且 `context.workspaceId`
  被**故意剥掉**了（真实 id 里嵌着工作区路径，只有 `identity:` / `folder:` 这两种不含路径的形态会保留）。
  留下的 `context.terminals`（`[{ id, title }]`）才是能用的那半：它点名了这个工作区的 pane。
- `agent.status.changed` 才带 **`sessionId`**（agent 自己的会话 id，Orca 没跟踪到就没有），而且这个事件
  **不会被剥**——`workspaceId`、`workspaceListId`、`terminalId` 都在。

于是面板先判断这个事件是不是本工作区的（`src/event-scope.mjs`，见下节），再把 `workspaceId` /
`terminalIds` / 事件给的 `sessionId` 一起发下去；worker 用 `sessionId` 精确查，用 `terminalIds` 判
「这个 `agents.list` 答案是不是我这个工作区的」。

## 会话选择

面板显示的是**你正看着的那个 agent 的** Magic Context 状态。所以会话只有一个来源：宿主（Orca）指认的那个
会话 id。没有第二条规则，也没有兜底——**不按时间挑、不按 harness 挑、不挑「最近写入的」**。

之前有一版按 `last_response_time` 取最新一行。它看起来能用，实际是把「这台机器上最后被写的会话」当成「你
眼前的会话」：你切到 A 项目，B 项目的 agent 刚回过话，面板就显示 B 的数据，而且面板上没有任何东西说明这一
点。这比空面板更糟，所以整条逻辑删掉了。

宿主怎么给这个 id，按可用性依次：

1. **你点的那一个**：面板按工作区所在目录算出 MC 的项目，列出该项目近 7 天的会话；点开另一个会话的折叠项就选中它，按工作区的 id 记住（见下节「工作区会话列表」）。这是唯一能与「你正看着哪个」对齐的来源，因为宿主 API 答不出焦点。
2. **`agent.status.changed` 事件里的 `sessionId`**（agent 自己的会话 id）。面板把 id 交给 worker，worker 用它
   精确查 `session_meta`。
3. **`orca.agents.list(...)`**（需 `agent:read`）的自动答复：正在干活的（working / blocked / waiting）优先，
   同档取 `stateStartedAt` 最新。面板给了 `terminalIds` 就只接受 `terminalId` 落在其中的行——面板会收到**所有**
   工作区的 agent 事件，而 Orca 只回答「聚焦工作区」，不校验就会把别的项目的 agent 当成自己的。

`agents.list` **每次读都问两次**，即使事件已经给了 id（都是本地调用，不读库）：

| 问法 | 答的是 | 什么时候用 |
| --- | --- | --- |
| `agents.list({ workspaceId })` | 面板**自己**所在的工区 | 能答就用它：两个工作区并排打开时，面板不能描述另一个工作区的 agent |
| `agents.list()` | **聚焦**工作区，也就是人正看着的那个 | 上一条答不出时用它（`selector_not_found`：chat 标签页钉在一个本机没有的 workspace id 上） |

日志一行带两份答复和用哪一份：`mc: workspace <id> term=<n> => <session> from=context|focused|event|none
context=<rows/with/匹配> focused=<rows/with/匹配>`。失败的那份写的是原因（`selector_not_found`），不是 `0/0/0`
——「没有」和「问不到」不许长得一样。

面板还不知道自己的 workspace 时（`workspace.changed` 还没到），这两问会变成同一个问题，所以**只问一次**，日志写
`context=-`、来源写 `from=focused`：这时候没有「本工作区的答复」这回事，写成 `from=context` 是把一份答复说成两份，
而两个相同的数字看起来像两次独立的同意。

由此派生的两条规则：

- **事件可信度看 `term`**。面板知道自己的 pane（`terminalIds` 非空）才分得出事件来自哪个工作区；`term=0` 时它靠
  「两边都不知道就算我的」这条让步收事件，于是别的工作区的 agent 一动，事件就到了——现场就是这样：正确的
  `01a26e10` 进来 4 秒后被另一个 chat 的 `01a26a57` 顶掉。所以 `term=0` 时事件不覆盖已经由列表解析出来的会话。
- **`agents.list` 只决定自动答案**。你选中的会话是否还在、要不要清掉，由项目会话列表的读取决定（见下节），与 `agents.list` 的答复无关；`agents.list` 失败不影响已经选中的会话。

拿到 id 之后还有一步，否则上面两条都白做：**宿主说的 `sessionId` 不是这张表的键**。Orca 文档里
`agent.status.changed.sessionId` 是「`agent.resume` 取的 id」，而 pi 的这条 id 是会话转录文件的**完整路径**：

```
C:\Users\shay\.pi\agent\sessions\--C--Users-shay--\2026-12-12T13-00-32-205Z_01a26a57-….jsonl
```

`session_meta.session_id` 存的是文件名里那一段 id（`01a26a57-…`）。逐字比较永远不等，于是面板对**正在写的
会话**报「还没写过这一行」——比空面板更误导。`src/host-session.mjs` 负责这一步，只做减法、不发明 id：

1. 取最后一段路径（`\` 与 `/` 都算），去掉 `.jsonl` / `.json` / `.ndjson`（可带 `.gz`）；
2. 名字里有 uuid 就用那个 uuid；否则去掉 `<ISO 时间戳>_` 前缀后剩下的部分；
3. 再退到文件名本身、以及宿主报的原始值。

候选按顺序查 `session_meta`（`collate nocase`，所以大小写不至于让查询落空），第一个命中的行胜出；全都不
命中仍然是「没有这一行」。**不要**用「按最后一个 `_` 切」的写法代替第 2 步：真实 id 自己可能带 `_`
（`ses_01xYz` 会被切成 `01xYz`），那是造出来的 id，永远查不到。

两者都没有 → **没有会话**，面板显示原因，而不是别人的数字。两个原因含义相反，都要能区分：

| notice | 含义 | 下一句 |
| --- | --- | --- |
| `no-session-signal` | 没有任何东西指认这个 pane 的 agent | 看 `mc: workspace` 日志的 `agents=a/b/c`（见下）；`b=0` 说明 Orca 不知道这些 pane 的会话 |
| `not-written-yet` | 指认到了，但 MC 还没写这一行 | 正常：agent 回过一次话之后就有了。若长期如此，比对日志里的 `newest` id |

`mc: workspace <workspaceId|-> term=<n> => <MC 短 id|none> orca=<Orca 短 id|-> from=<来源> context=<行/有会话/匹配> focused=<同前> picked=<短 id> project=<项目前 24 位>(workspace|session|-) sessions=<列出/总数>`
这行日志就是选择的结果：

- `agents.list` 的那两格：`0/0/0` 形态表示「有行但没匹配」（或写着失败原因，例如 `selector_not_found`）；
- `context=-` → 面板还不知道自己的 workspace，只问了一次（聚焦那份）；
- `orca=-` → 这次显示的不是事件指认的会话，所以没有 Orca 的 id 可报（见下节）；
- 选了会话时多一格 `picked=<短 id>`；`project=` 后括号里是项目键来源（`workspace` 目录 / 当前 `session` 绑定 / `-` 没有），`sessions=` 是项目列表读到的「列出/总数」（`error` 或 `-` 是读失败 / 没有项目）；`project=` 的 `git:` 段后是 40 位根提交 sha，日志只截前 24 位。

### 两套会话 id：MC 的键 与 Orca 的会话 id

面板头部同时写两个，并且都带标签：`MC 01a26e10 · pi · Orca 2d3f7393`。

| | 是什么 | 从哪来 |
| --- | --- | --- |
| `MC` | `session_meta.session_id`，Magic Context 的库键 | 宿主给的 `sessionId` 归一化后的形态 |
| `Orca` | Orca 自己的会话 id，即 tab 引用 `structured-agent-session-<id>` 里那段 | **只有** agent 事件的 `paneKey` |

`paneKey` 的形状是 `structured-agent-session-<sessionId>:<leaf>`，`leaf` 是 sha256(sessionId) 前 16 字节拼成的
uuid 形态（版本位强制 `4`、变体位强制 `a`）。解析照上游 `chatPaneKeySessionId`（`shared/agent-session/view/chat-pane-address.ts`）：
去前缀、按**最后一个** `:` 切、再把 leaf 重算一遍与原文比对，不一致就返回 null。重算这一步不是装饰——没有它，
一个 `tab:leaf` 形态的普通终端 `paneKey` 或被人改过的 key 会解析出一个看起来很像的假 id。实测：真机给的
`structured-agent-session-2d3f7393-…:1257a0f8-a9f6-440a-a731-db3e9f84ddd5` 重算 leaf 完全吻合，这条写进了用例。

`agents.list` 的行里**没有** `paneKey`（Orca 内部用它换 `terminalId`，而结构化 chat 的 `terminalId` 是 null），
所以会话来自列表或你手动选的那一个时，面板写 `Orca —`，不从 pid、路径、转录文件名里猜。**选中期间 live agent 的事件照常到达**，
也带着它自己的 `sessionId` / `orcaSessionId`（`hint` 会记下），但快照只在 `sessionSource === 'event'` 时输出
`orcaSessionId`：选中压过事件，此刻显示的不是那场 live 对话，若把事件的 id 印上去就是把另一场对话的 Orca 会话 id
安到选中的会话头上。同一条也作为 stablyai/orca#55425 的具体诉求提给了上游（行里带 `paneKey` 或 `orcaSessionId`）。

### 工作区会话列表（按项目）

`agents.list` 只答「聚焦工作区有哪些 agent」，答不出这些会话属于哪个 Magic Context 项目；而 MC 自己的数据本来就按项目归类（memories / project_state / session_projects 全按 `project_path`）。所以会话列表换个锚点：**面板所在工作区的项目**。

1. `workspace.list`（`workspace:read`）的行给出这个工作区在磁盘上的目录和 `hostId`；它的 `id` 与 `workspace.changed` 的 `context.workspaceId` 出自同一个 `pluginListedWorkspaceId`，所以对得上（见 `src/host.mjs`）。面板请求里还没有工作区 id（`hint.workspaceId === null`）时，worker 调 `workspace.readContext`（Host API 1.0，`workspace:read`）拿聚焦工作区的 `workspaceId`，再用同一个 id 去 `workspace.list` 精确找行；`readContext` 返回 null、无 `workspaceId` 或失败，或 `workspace.list` 没有这个 id 时保持 `projectPath === null`（只认指名 id，绝不拿列表里别的行猜）。行是本机（`hostId` 缺省 / `local`）就在本地算项目；是别的 host（`ssh:` / `runtime:`）就交给 `src/remote` 在远端算（见下面「远程工作区」）。面板报来 `workspaceId: null` 但带分支名/显示名时，若和聚焦工作区（`workspace.readContext`）完全一致，就认作同一个工作区并取它的 id，标签不一致则保持 unknown。若这个 id 在 `workspace.list` 里没有行（配对环境的工作区不在本机插件宿主的列表里），worker 再用 Orca CLI 的 `environment list` + `worktree list --environment <id>` 找（见下面「远程工作区」第 2 条）。
2. 目录用 MC 自己的算法（`src/mc/identity.mjs`，照抄 `project-identity.ts`）算成 `project_path`：有 `.git` 且 `git rev-list --max-parents=0 HEAD` 列出根提交 → 取最小的那条 `git:<sha>`；否则 `dir:` + md5(`path.resolve(dir)`) 前 12 字节。同仓库的 worktree 与 clone 共享根提交，因此共享同一个项目列表。
3. 本机目录算不出（`workspace.list` 没这一行）就用当前会话自己的 `session_projects.project_path`（`from: 'session'`）；远端工作区由远端 helper 用远端目录算，算不出时也在远端库查当前会话绑定；连当前会话都没有项目绑定就是**没有列表**（`sessions: null`），不是「空项目」。
4. 一个项目里**最近 7 天、非子代理**有响应的会话，按 `last_response_time` 倒序：`session_projects` join `session_meta`（`session_id` + `harness`），`coalesce(is_subagent, 0) = 0` 且 `lower(coalesce(last_observed_model_key, '')) not like '%subagent%'` 且 `last_response_time >= now - 7*86400000`。pi-subagents 写的会话 `is_subagent` 常为 0，所以模型键是必要判据。老 schema 按 `pragma table_info(session_meta)` 选变体：缺 `is_subagent` 只按模型键过滤，缺 `last_observed_model_key` 只按 flag 过滤，两者都缺不加子代理条件。超过 20 行只取前 20 行，`more` 报省下的数量。7 天窗口是硬条件：最大的项目全量有 806 个会话，不设窗口列表没法看。
5. 本地工作区的标题不来自数据库，来自本机 Orca（`src/session-titles.mjs`）：打开的 tab 用 `agents.list` 的 `row.title`；旧会话用 `agent.listSessions({ limit: 200 })`（Host API 1.9，需 `history:read` 权限，orca ≥1.4.259）补；两处都拿不到就是 `title: null` / `titleSource: 'none'`（远端工作区走下面「远程工作区」第 6 条的远端标题查询）。匹配和会话查询用同一套 `sessionIdsFor` 归一化。`agent.listSessions` 被拒或失败时保留开放 tab 标题，其余行只是没标题（`Untitled session`，不拿 id 当标题），日志按 `hostCall` 去重记一次，授权后恢复。

面板按会话折叠：每个会话是一个独立的 `Collapsible`，标题用 tab 名，描述写 `current · harness · 相对时间（just now / 3m ago / 3d ago）`，无标题时加 `tab name unavailable`。当前会话默认展开，其余默认关闭；各自展开状态独立，不持久化。点击**另一个**会话的折叠项就是切换：展开并 `mc.select` 选它，同时懒读 `mc.session` 拿它自己的状态视图；折叠当前会话只收起，不发选择。列表直接来自数据库，所以别的 harness（opencode 等）的会话也在里面；它是项目维度的，不是面板/宿主维度。读列表失败（缺表、坏库）时 `sessions` 为 `null` 且错误进日志，面板不画一个假装空项目的列表。

**项目共享的信息**（`Project`、`Memories active`、`Memory categories`、`Memory importance`、`Smart notes ready`/`pending`、`Project docs`、`Primers active`/`last observed`、`Dreamer last run` / 失败 / 跳过 / 不支持 / backlog、`Project state`、`Embedding model`/`coverage`，见 `readProjectStatus` → `buildProjectView`）在面板底部 `Project shared (all sessions) · Magic Context` 一块，**只画一次，永远不在折叠项里重复**。**全局/用户信息**（`User Profile active`、`User Profile version`、`Config`、`Dreamer blocked`，见 `readGlobalStatus` → `buildGlobalView`）在顶部 `Global / user · all projects` 一块。即使没有识别出会话（列表非空写 `No active session`，列表为空写 `No session identified`），只要项目算得出来，项目块照样画、全局块也照常画；项目算不出来时写 `project-unknown` 原因、项目读失败写 `project-read-failed`。`mc.session` 返回的单会话视图明确不带项目/全局行，避免重复。当前会话不在列表里（或列表为空）时，其状态单独画在 `Current session` 折叠项里，不和列表行混在一起。

选择规则（点开会话或 `mc.select` 之后）：

- 记在 `storage:own`，键 `session-choice/<workspaceListId>`，值 `{ sessionId }`；按列出的工作区 id 记（`folder:…` / `identity:…`），不是带路径的原始 id。重启 worker 后读回；宿主没给工作区 id 时只在内存里（日志写 `not remembered`）。
- **选择压过自动规则，也压过事件**：选中之后别的 agent 动起来不会把面板换走。
- 只有一条路会结束它：项目列表**读成功且无错误**，而被选会话不在这个列表里了（会话关闭、超过 7 天窗口、或工作区换成了别的项目）。读失败不清除——失败不构成「它不在了」。日志：`mc: session choice cleared for <workspace> (no longer among this project`s sessions)`。
- 选中时面板上方多一行 `Follow live conversation`，点它 = `mc.select { sessionId: null }`，回到自动答案（事件 > 本工作区 `agents.list` > 聚焦工作区 `agents.list`）。
- `mc.select` 同时会重置事件 hint 并立即重读；日志在 workspace 行尾部带 `picked=<短 id>`，快照 `sessionSource: 'picked'`。
- `mc.session` 是只读显示请求，不改变选择、不替换面板快照；它返回的 `view` 来自同一套 `buildStatusView`，但不含项目共享行。

7 天窗口的代价要明说：一个超过 7 天没响应的会话不出现在列表里，因此也没法从面板点进去看它的数字。
### 远程工作区（`src/remote/`）

`workspace.list` 的行 `hostId` 不是本机（`ssh:…` / `runtime:…` 等）时，数据库在那台机器上，本地算不了目录身份，也不该读本地库。worker 走 Orca CLI 在远端执行同一套只读查询：

1. **选路**（`cli.mjs`）：`hostId` 是 `runtime:<id>` 时加 `--environment <id>`（先 URI 解码）；`ssh:…` 由本地 Orca runtime 自己路由，不加 `--environment`。`terminal create` 的 `--worktree` 用 `workspace.list` 的工作区 id（`folder:…` / `identity:…`）；只有 `runtime:` host 在工作区 id 被拒时才退到 `path:<远端目录>`，`ssh:` host 绝不用本地 path 选择器（那会开到另一台 host 的工作区）。Windows 上 CLI 走 `cmd.exe /d /s /c`，整条命令行作为一个参数，含空格/元字符的参数加引号。命令路径顺序：`ORCA_CLI_COMMAND` → `~/.config/orca/cli/bin/orca(.cmd)` → `~/.local/bin/orca(.cmd)` → `%LOCALAPPDATA%/Programs/Orca/bin/orca.cmd` → PATH 里的 `orca`。
2. **workspace 解析**（`workspace-lookup.mjs`）：本机插件宿主的 `workspace.list` 只列本机目录，配对环境（`runtime:<id>`）的工作区常常不在里面。`workspace.list` 找不到 `projectWorkspaceId` 的精确行时，worker 用 Orca CLI `environment list --json` 拿各环境 id，再逐个 `worktree list --environment <id> --limit 10000 --json`；返回行按 `pluginWorkspaceId` 归一（有 `identity.key` 用 `identity:…`，否则原始 id），并带上 `hostId: runtime:<环境 id>`（远端读取的 `--environment` 作用域）与远端 `path`/`branch`/`displayName`。匹配顺序：先按 `workspace.readContext` 的 id（原始 id / `identity:…` / identity key），再按 `branch` + `displayName`（接受 `项目名: 分支` 前缀）；标签只在唯一匹配时采用，多环境同名同分支不借用。结果缓存 60 秒，未命中时最多每 30 秒刷新一次；`workspace.list` 有行时绝不查 CLI。CLI 失败或查不到返回 null，项目保持 `project-unknown`，不退回本地库/不借聚焦工作区。
3. **终端与传输**（`session.mjs`）：每个 host 一个终端（标题 `mc-reader`；Orca CLI 的 `terminal create` 没有后台模式，会开一个不抢焦点的终端），`terminal create --json` 拿 handle，`send --text … --enter` 键入命令，`read --cursor …` 增量取 tail。先探 `python3` / `python` / `node`（找不到就报出 host 与探针输出并关终端）；把 helper 源码 gzip+base64 后按块 `printf %s … >>` 写入远端 `/tmp/mc-reader-<pid>-<n>.*`，再 `exec python3 -u …` / `exec node …`。上传命令只用单引号、不含双引号：CLI 在本机 Windows 经 `cmd.exe` 解析一次，远端 POSIX shell 再解析一次，双引号需要两套不同的转义规则，容易只在一层对。请求/应答是 `MCREQ <base64>` / `MC_RESP <id> <part> <parts> <base64>` 行协议，应答每块 2000 字符（与上传块一致，落在终端 tail 256 KiB / 2000 行与单行未完成缓冲 4000 字符内）；同一 host 的请求串行排队；终端退出或 helper 不应答时重建一次，仍失败就把错误返回面板；worker 停用时 `closeAll()` 关掉所有终端。
4. **远端 helper**（`helper-scripts.mjs`）：内嵌 python（stdlib sqlite3）与 node（`node:sqlite`）两份等价脚本，内嵌同一份 `queryBundle()` 查询计划；打开 `context.db` 用只读模式（python `file:…?mode=ro` + `pragma query_only`，node `{ readOnly: true }`），在远端用同一算法算项目身份（git 根提交 / `dir:` md5），查会话/项目/全局与配置/版本/catalog 文件，只回传查询行和这些小文本，**不传数据库文件**；会话行只按 `SESSION_PAYLOAD_COLUMNS` 白名单输出（先算 `__m0Tokens`，丢掉缓存 BLOB 与 `trailing_blank_decisions` / `auto_search_hint_decisions` / `deferred_execute_state` / `memory_block_cache` 等大列，缺列跳过）。全局/用户块的口径就是**远端那台**的 `context.db`。远端库路径固定用远端 home 下的默认路径（本地 `dbPath` 设置不传给远端）。
5. **失败与归属**：远端读失败（终端打不开、无解释器、DB 不可读、查询错误）时快照 `ok: false`、`projectNotice.code = 'project-read-failed'` 并带 host 与远端错误，**绝不退回本地库**。远端读成功后 `lastRemote` 记住 host/workspace，`mc.session` 懒读也走同一 host。远端原始 workspace id 被 Orca 剥掉时（面板 hint `workspaceId: null` 但带 `branch`/`displayName`），worker 用这两个标签和 `workspace.readContext` 的聚焦工作区比对，完全一致才认作同一个工作区；不一致保持 `project-unknown`，不借用本机聚焦工作区（上一节那条防串项目规则在远端同样成立）。
6. **会话标题**（`session-titles.mjs`）：本机 `agent.listSessions` 只列本机历史，不能给远端工作区用；远端标题改问远端 Orca 的 CLI：`orca agent list --json`（开放 tab 的 `title` + `orcaSessionId` + `worktreeId`）与 `orca search --query path:<远端工作区> --sort newest --limit 100 --json`（远端会话索引；hit 的 `sessionId` 是 provider 会话，`structuredSession.sessionId` 是 Orca 会话 id，`title` 是标题）。只有 `worktreeId` 等于目标工作区 raw id / identity id，或以 `::<远端路径>` 结尾的开放 tab 才考虑；开放 tab 的 provider 会话按以下顺序解析：当前事件 id；索引里同一 Orca 会话 id 的 `structuredSession.sessionId` 最新 provider 会话（按 newest 第一条）；agent 行自己的 `providerSessionId`；对没有 `structuredSession` 的 pi hit，先在**同工作区**（hit `cwd` 归一化精确等于 workspace path）内按 `updatedAt` 精确毫秒（数字/ISO 都归一为 ms）唯一命中；没有精确命中时接受同秒（`floor(ms/1000)`）唯一命中，容忍两层记录几十毫秒差；再退到同工作区内精确 title 唯一命中；歧义、跨工作区、agent 不一致一律不猜。`done` 行也进入候选池；索引里的历史会话标题直接按 provider id 给 `resolveSessionTitles`，由同一套 `sessionIdsFor` 归一化（兼容路径形态 id）。结果按 host + 工作区缓存：成功 60 秒、失败 30 秒；CLI/索引失败按 host 去重记一行日志（`mc: remote session titles: …`），不拦会话列表，查不到标题仍写 `Untitled session`。本地 `agents.list` / `agent.listSessions` 的标题对远端工作区一律不用。`orca search` 的路径含空白时用 `path:"…"` 引号。
7. **边界**：远端 Orca 也查不到标题（会话未进远端索引、CLI 或 search 索引不可用）时才写 `Untitled session`；远端 MC 库没有标题列。面板 hint 没有工作区 id 时，远端选择只在内存里，不写 `storage:own`。
8. **激活与关闭**：`activate` 只同步注册 handler、读 settings 后立即返回（Orca 对 worker ready 有 10 秒限制）；首次 `read('startup')` 在后台启动，完成后才 `publishStatusBar()` 并 `schedule()`，`disposed` 后不发布、不调度。`read()` 通过 `readQueue` 串行，面板请求不会与启动/轮询读交错；远端 `closeAll` 置 `closed` 中止进行中的 poll/read 且不再重建终端；`ensureReady` 前用 `terminal list --json --limit 100` 关闭同一工作区标题 `mc-reader` 的遗留终端（按 `worktreeId` / `ptyId` / `worktreePath` 匹配，只关同工作区）。
9. **远端当前会话**：没有本机 `agents.list` 结果时，worker 用远端 `agent list --json` 的开放 tab（按 worktree 过滤）选当前远端会话：provider 映射按 `session-titles.mjs` 的显式链接/同工作区 `updatedAt` 精确毫秒（或同秒唯一）/唯一精确标题顺序解析，`working`/`blocked`/`waiting` 优先，同类取最新 `stateStartedAt`（否则 `updatedAt`），`done` 也进候选池，跨工作区的行不参与；`picked` 与可信事件仍压过它。没有任何远端候选时，会话列表非空写 `No active session`，列表为空才写 `No session identified`。选中的远端会话 `sessionSource: 'remote'`，`orcaSessionId` 也显示在头部。远端 `agent list` / `search` 查询按 host + 工作区缓存（60 秒成功、30 秒失败），失败只记一行日志，不借用本机会话。
10. **provenance 与日志入口**：快照带 `provenance`（`host`、`label`、`hostShort`、`workspaceName`、`branch`、`path`、`project`）和 `log`（`path`、`command`、`host`、`workspaceId`）。远端环境名优先取 workspace 解析行的 `environmentName`（如 `nas-1`），没有才从 `runtime:` / `ssh:` id 解码；本机写 `Local host`；本机无法解析的 workspace 写 `Unresolved workspace (not on this host)`。面板头部、会话列表卡、项目共享卡、全局卡及会话折叠项正文都带来源说明；远端读失败的面板也保留 provenance 并写明远端错误。`mc.openLog` 用最近一次读的 workspaceId 调 `terminal.create` 开后台终端，执行 `tail -n 200 -f "<tmp>/<harness>/magic-context/magic-context.log"`（Windows PowerShell `Get-Content -Tail 200 -Wait`），打不开或没有 workspace id 时返回可直接复制的命令。

单测覆盖：`src/remote/cli.test.mjs`（选择器、Windows 引号、launcher 顺序、JSON/错误信封）、`src/remote/session.test.mjs`（fake CLI 串行/分块/重建/关闭，以及用真实 bash 执行上传的 python 与 node helper 端到端）、`src/remote/helper-scripts.test.mjs`（两种 helper 对 fixture 库的答案与只读、907 KB 大列会话只回白名单列且响应 <48 KB、块数按 2000 字符）、`src/remote/workspace-lookup.test.mjs`（配对环境 worktree 解析、id/标签匹配、多环境歧义不借用、缓存/失败去重）、`src/remote/session-titles.test.mjs`（远端 `agent list` + `search` 映射、当前 Orca id 兜底、worktree 过滤、失败降级与日志去重、缓存 TTL、路径引号、无 `structuredSession` 的 done 行按同工作区 `updatedAt` 精确匹配或同秒唯一匹配（86ms 差也能映射）、唯一标题次级兜底、歧义/错 agent/跨目录不猜）、`src/worker.test.mjs`（远端 host 读、失败不退回本地、stripped id 标签匹配与不匹配、远端 pick 重读同一 host、远端大列会话 `mc.session` 成功、远端 done chat 经精确时间映射为当前会话）、`src/panel/sessions.test.mjs`（列表非空无当前会话写 `No active session`）、`src/panel/events.test.mjs`（`branch`/`displayName` 随 hint 转发）、`src/source.test.mjs`（远端模块 import 与只读扫描）。

### 事件属于哪个工作区（`src/event-scope.mjs`）

`agent.status.changed` 会发给**所有**订阅了的面板，不管你那个面板在哪个工作区。所以「事件带 `sessionId` 就
用」等于换了个入口重犯「谁最后说话就显示谁」的错：现场见过 A 工作区的面板显示 B 工作区会话的数字。

判据在 `agentEventScope(event, hint)`，返回三值，不是二值：

先把两个 id 分清楚，它们**不可互换**：

| 字段 | 是什么 | 能不能和面板的 `workspaceId` 比 |
| --- | --- | --- |
| `context.workspaceId`（`workspace.changed`） | `pluginListedWorkspaceId` 的结果，`identity:…` 或 `folder:…` | —— |
| `event.workspaceListId` | 同一个函数算出来的，`workspace.list` 给的那个 id | **能**，逐字相等即可 |
| `event.workspaceId` | **原始** id，git 工作区里含路径 | 只有 folder 工作区碰巧也是 `folder:…`；git 工作区永远不等 |

所以拿 `event.workspaceId` 去比是本 PR 差点写下的第二个错：在 coordinator 那台机器的 folder 工作区上它
「看起来能用」，一到 git 工作区就把该收的事件全丢了。

1. 两边都有 `workspaceListId` / `context.workspaceId` → 相等即 `mine`，不等即 `other`；
2. 只有原始 id：等于面板 id → `mine`；面板 id 是 `identity:…`（含路径的原始 id 不可能等于它）→ `unknown`，
   其余 → `other`；
3. 回落到 pane：`terminalIds` 非空且事件带 `terminalId` → 命中 `mine`，否则 `other`；
4. 什么都不知道 → `unknown`。

`unknown` **不是** `mine`：面板不把那个 `sessionId` 交给 worker（请求里显式带 `sessionId: null`），worker 于是
按这个工作区去问 `agents.list`——宁可等一个正确的答案，也不要一个不知道是谁的答案。唯一的例外是面板连自己
在哪个工作区都不知道（宿主根本没发 `workspace.changed`）：那时没有可比的东西，拒绝唯一可用的信号只会让面板
永远空白，所以按 `mine` 处理。

另外两条不变量，两边各钉一次（面板 `events.test.mjs`、worker `worker.test.mjs`）：

- 工作区搬走时**丢掉旧的 `sessionId`**，否则新项目下会显示旧项目的数字；
- `sessionId: null` 与「请求里没有 `sessionId`」是**两个意思**：前者是「忘掉手上这个」，后者是「这次没消息」。

`mc: db footprint` 那行是**诊断**，不参与选择：它带每行的**年龄**（`now` / `12m` / `3h`）。如果你眼前的
会话在 `newest` 里根本没有，或最新一行是几小时前，那说明当前对话没写进这个库（`dbPath` 指错、或 MC 没在
这个宿主上装）——这时面板显示 `not-written-yet` 是对的，不是 bug。

## 只读怎么保证

- 连接：`new DatabaseSync(path, { readOnly: true })` + `pragma query_only = 1` + `pragma busy_timeout = 3000`；
- 每次读开一次、读完就关（约 0.2 ms），这样 MC 换库/改名会立刻表现为读取失败，而不是一直读旧 inode；
- 只出计数与元数据：`memories.content`、`compartments.content`、`notes.content` 一行都不读；
- `src/source.test.mjs` 扫描源码：模块里不许出现写 SQL 动词，`db.exec` 只允许两条 pragma。

实测：真实库（200 MB+，WAL，MC 正在用）单次读 **≈20 ms**（前一版只读会话行和 4 个计数是 2.8 ms；
加上 tags / historian_runs / tool_definition_measurements 的会话读，再加项目/全局两条独立读，真实库 `render-panel` 实测带会话 **27.6 ms**、无会话 **14.8 ms**，仍远低于 50 ms 预算）。

## 轮询

只在有东西看的时候跑：状态栏项开着，或有面板打开。没有面板且状态栏关掉时 worker 完全停止读库。
「有面板打开」这件事靠 `context.panel` 认出来——它是 `{ id, surface, contributionId }` 这个对象，
不是字符串；按字符串判会让 `panels` 永远为空，于是轮询从不 `post` 给面板，面板就停在挂载那一次读。

## 宿主进程在哪、日志在哪

`worker/main.mjs` 跑在 **装插件的 orca 插件宿主**上，面板只是它画的界面；用 `--environment` / 配对码连远端
server 时若插件装在远端，两者不在同一台机器上，`dbPath`、`agents.list()`、数据库和日志都是宿主那台的
（`orca plugin logs local.magic-context`）。本地插件读远端工作区时 worker 仍在本地，只有 `context.db` 留在远端，
由 `src/remote` 的终端 helper 读取（日志在本地插件宿主）。

worker 通过 `orca.log` 记录的（都带 `mc:` 前缀）：启动（平台 / node / pid / `grantedCapabilities`）、
设置变化、每次读的结论（`read startup|poll|mc.snapshot|mc.refresh — session=… source=… errors=… sections=… bytes=…`）、
每个读失败的字段（**去重**，只报一次）、状态栏显示/隐藏、面板接入与断开、`mc.snapshot answered (fresh read|cached)`、
轮询异常（带 stack）。
远端读取另有 `mc: remote <host> reader ready (python|node, terminal <id>)`、`mc: remote <host> read failed — …`。
worker 启动/关闭另有 `mc: startup read complete`、`mc: remote <host> closed N stale mc-reader terminal(s)`。

**面板的回答必须是 JSON。** orca 用 `z.json()` 校验 `panels.handle` 的返回值
（`src/main/plugins/panels/plugin-panel-bridge.ts`），而 JSON 里没有 `undefined`：只要有一行
`note: undefined`，整个回答就变成 `answered with a non-JSON value`，面板一个字也显示不出来。
所以 `buildSnapshot` 结尾统一走 `withoutUndefined()`，`src/snapshot.test.mjs` 用 JSON 往返把它钉住。

## 开发

```bash
node --test src/mc/*.test.mjs src/*.test.mjs src/panel/*.test.mjs src/remote/*.test.mjs   # 212 例，零依赖，不用先 install
npm test                        # 同上（package.json 的 test 脚本）
node scripts/render-panel.mjs   # 拿真实库把面板真跑一遍，打印它显示的内容
orca plugin validate .          # manifest 校验
orca plugin inspect .           # 会拿到哪些权限、内容 hash（本插件零依赖，不需要 node_modules）
orca plugin dev watch .         # 本机调试：加载 + 流式日志 + 面板
orca plugin shot <key>          # 截图
```

`node scripts/render-panel.mjs` 是改面板后的必看项：它把 `orca` 解析成替身模块，直接执行
`src/panel/panel.mjs`（**没有**转译/打包这一步——Orca 里也没有），把组件树按终端排版打成文本；数据来自真实的
`context.db`（或 `--fixture`）。`src/panel/render.test.mjs` 跑同一套管道，
所以面板坏了测试会红，而不是等窗口里看不见。

### 为什么面板是 `.mjs` 而不是 `.tsx`

Orca 的插件加载器**没有打包器**：一个模块除了 `orca`、`node:` 内置和相对路径之外，任何裸包名都会被拒（
`plugins load without a bundler`），**插件自己的测试也在同一套规则下跑**。面板原本是 `.tsx` + esbuild 转译，
仓库里有 `node_modules` 时一切正常，装到别人机器上 `orca plugin test` 直接红——那是「只在仓库里成立」的测试。

现在：面板是纯 ESM，JSX 换成 `orca` 导出的 `h()`（Orca 编 JSX 时也是转到 `jsx`/`jsxs`/`h` 这几个函数）。
于是 `npm test` 零依赖（不用先 install）、`orca plugin inspect` 不会再撞 pnpm 的 symlink、manifest 的 panel
entry 也不再受「`.tsx` 需要更新 Orca 才转译」那条版本约束。`src/source.test.mjs` 有一条静态扫描把这条规则钉住
（见验收记录第 25 条）。

**但「允许 `node:` 内置」只对 worker 和 Node 里的测试成立，面板 frame 里不成立。** 面板跑在 Orca 的 plugin frame
（CSP `script-src 'self'`）：`import … from 'node:crypto'` 在 Node 测试、`orca plugin check`、`render.mjs` 里都
正常，到真实宿主却被 CSP 当成 `node:` 脚本 URL 拦掉（Windows Orca 1.4.308 实测 `blocked script-src-elem node::`），
整个面板加载失败。所以面板可达的模块一个 `node:` 内置都不能有：`src/panel/orca-ids.mjs` 的 leaf 校验改用纯 JS
SHA-256；`src/source.test.mjs` 从 `panel/panel.mjs` 沿相对 import 递归走完整张图，出现任何 `node:` 立刻变红
（验收记录第 47 条）。
替身提供 `atom`/`read`/`set`/`plugin`/`ui`/`h` 和面板用到的组件，所以整条渲染管道没有外部依赖。

## 验收记录

| # | 判据 | 状态 |
| --- | --- | --- |
| 1 | `orca plugin validate .` exit 0 | ✅ |
| 2 | `orca plugin dev watch .` 面板出现、控制台无 error | ⛔ 本机跑不了，见下 |
| 3 | 面板用真实库真渲染（本会话 01a25f8c，工作目录 `/home/shay/extensions`） | ✅ `node scripts/render-panel.mjs`：18 ms、7 板块、0 失败读、3347 字节 JSON，输出见下 |
| 4 | 板块的标题、行、顺序与 MC 的 `status-view.ts` 一致 | ✅ `src/mc/snapshot.test.mjs`（标题数组、逐行文本）、`src/panel/render.test.mjs`（真渲染的文本；顺序按 index 递增断言） |
| 5 | 分母与占用和 MC 一致（provider 上报窗口 750K，占用 26.4%） | ✅ 真实库实测 `204K / 750K tokens`，`26.4% / 30%` |
| 6 | 库临时改名 → 降级不崩、改回自动恢复 | ✅ `src/worker.test.mjs` |
| 7 | 单次轮询 < 50 ms | ✅ 真实库全视图读 ≈18 ms（3272 段、3148 条记忆的 200 MB 库） |
| 8 | 只读（源码无写 SQL、库 mtime 不变） | ✅ `src/source.test.mjs` |
| 9 | 缺表/缺列 → 该行 `—`、其他板块照常画、错误只进日志 | ✅ `src/mc/read.test.mjs`、`src/mc/snapshot.test.mjs`（缺 tags 表时三行都是 `—` 且 Memory 仍画）、`src/panel/render.test.mjs` |
| 10 | 关掉 setting 后状态栏消失且停止轮询 | ✅ `src/worker.test.mjs` |
| 11 | 变异验证（改坏的实现必须让用例变红） | ✅ 窗口 reserve、tag 计数替 0、dreamer 失败筛选、m[1] 增量 compartment 四处各变红一次 |
| 12 | 面板跟着对话走：agent 事件触发重读、切项目换成那个项目的会话 | ✅ `src/panel/events.test.mjs`（6 例：订阅、切工作区、同工作区不重读、agent 事件、400 ms 合并、首读不带 workspaceId）+ `src/worker.test.mjs`（轮询推面板、workspaceId 传到 `agents.list` 并被后续轮询沿用） |
| 13 | 面板不是「死的」：注册上的面板每个轮询都收到推送 | ✅ `src/worker.test.mjs`「a poll pushes to the panel that asked」；把 `subscribe` 退回按字符串判会立刻变红 |
| 14 | 按 Orca 真实载荷解析事件：`workspace.changed` 是 `{ context }`（剥掉 id，留 terminals），agent 事件带 `sessionId` | ✅ `src/panel/events.test.mjs`（11 例，真实载荷形状）；把 `{ context }` 退回平铺解构 4 例立刻变红 |
| 15 | 事件给的 `sessionId` 直接生效，不再问 `agents.list`；`agents.list` 的答案必须属于本面板的 pane | ✅ `src/host.test.mjs`（9 例）+ `src/worker.test.mjs` 两例；去掉 sessionId 短路、去掉 terminalId 过滤各变红 2–3 例 |
| 16 | 会话只来自宿主指认；没有指认就没有会话，且面板说明是哪种原因 | ✅ `src/mc/read.test.mjs` 两例（按 id 取、无 id 与未写入各自的 `reason`）、`src/worker.test.mjs`「with no agent named, the panel shows no session instead of borrowing one」；把 `readSessionRow` 的任何兜底查询加回去，这两处立刻变红 |
| 17 | 面板渲染「没有会话」而不是别人的数字 | ✅ `src/panel/render.test.mjs`（空状态 + notice 文案）与 `src/worker.test.mjs`（`snapshot.session === null`、状态栏 `mc: -- (--) · no session`） |
| 18 | 宿主报的转录路径能解析成 `session_meta` 的 id，且只解析这一个 | ✅ `src/host-session.test.mjs`（6 例，用真机抄的 Windows / POSIX 路径）、`src/mc/read.test.mjs`（按候选顺序、大小写、全不命中仍是「没这一行」）、`src/worker.test.mjs`（路径形态的 `sessionId` 端到端出会话）；去掉候选归一化、去掉 `collate nocase` 各自变红 |
| 19 | 状态栏与 `agents.list` 都真的发出去了：走 `orca.host.call`，不通的成员根本不存在 | ✅ `src/worker.test.mjs`（fake 只有 `host.call`/`host.has`，16 例）与 `src/host.test.mjs`（`agents.list` 按方法名发出）；把 `orca.statusBar?.update` 或 `orca.agents` 加回 worker，分别红 6 / 6 例 |
| 20 | worker 只碰 worker API 真有的成员 | ✅ `src/source.test.mjs` 静态扫描 `orca.<member>` 白名单；加回 `orca.statusBar` 立刻变红 |
| 21 | 状态栏 patch 不超 orca 的 64 / 256 上限（超了整条被拒，状态栏冻住） | ✅ `src/worker.test.mjs`（超长路径的 tooltip 被裁到 256 且带 `…`）；去掉裁剪立刻变红 |
| 22 | 别的 `workspaceListId` 的 agent 事件不会进这个面板 | ✅ `src/event-scope.test.mjs`（6 例，含真机抓的 folder / git / 无工作区三种 payload）与 `src/panel/events.test.mjs`「an event whose `workspaceListId` is another workspace is dropped」；去掉面板里的 `other` 早退立刻红 2 例 |
| 23 | 判据用 `workspaceListId` 而不是含路径的 `workspaceId` | ✅ `src/event-scope.test.mjs`（git 工作区：原始 id 是路径，必须靠 list id 判定）与 `events.test.mjs`（`identity:` 面板 + 无 list id 时降级为 `unknown`）；把 `listed` 换成 `event.workspaceId` 立刻红 3 例 |
| 24 | 工作区搬走 → 丢掉旧会话；`sessionId: null` → 忘掉手上会话 | ✅ `src/panel/events.test.mjs`「a workspace move forgets the session…」、`src/worker.test.mjs` 两例（面板侧与 worker 侧各一）；分别去掉面板的 `workspaceMoved` 重置、去掉 worker 的 `workspaceMoved`、把 `sessionCleared` 写成 `false`，各变红 1 例 |
| 25 | 插件树里没有裸包 import（`orca` / `node:` / 相对路径之外），所以 `orca plugin test` 在安装副本上也能跑 | ✅ `src/source.test.mjs`「every module imports only orca, node builtins and relative files」；把 `import { build } from 'esbuild'` 加回 `panel/render.mjs` 立刻变红 |
| 26 | 同一个宿主方法连续失败只记一行，恢复时再记一行 | ✅ `src/worker.test.mjs`「a host method that keeps failing is logged once…」（4 次轮询 1 行、换错误 1 行、恢复 1 行）；把 `logHostTrouble` 的去重判断删掉立刻变红 |
| 27 | 面板能按 Orca 的加载规则跑起来（无打包器、只有 `orca`/相对路径）：整套用例在一个模拟该规则的 loader 下仍然全绿 | ✅ 全树 `node --import <orca 等价 loader> --test` → 151/151；loader 生效本身用「拒绝 `node:module`」验证（子进程确实继承） |
| 28 | 数据库默认路径的用例在 Windows 上也成立（期望值不再写死 `/`） | ✅ `src/mc/read.test.mjs`：期望值改用 `join()`，并加一条 `home` 带尾分隔符不得出现 `//` 的断言；把实现改成手写 `${home}/${rel}` → 在 Linux 上也立刻变红（`/home/x//.local/…`）。另用 win32 版 `join` 跑 probe 复核：实现与期望都得到 `C:\Users\shay\.local\share\…`，而旧写法得到 `C:\Users\shay/.local/share/…`，正是 Windows 上那条失败 |
| 29 | 会话列表按工作区目录算出的 MC 项目从库里读出：`workspace.list` → `project-identity` → `session_projects`/`session_meta` 近 7 天非子代理，按 `last_response_time` 倒序 | ✅ `src/worker.test.mjs`「the workspace`s project decides the session list, read from the database」；真实库 `/home/shay/extensions` → `dir:19a35d74c224`：42 个全会话里近 7 天 6 个、窗口内子代理 0 个，与独立 SQL 逐项一致，行 id 与 `render-panel` 输出一致 |
| 30 | 选中的会话压过自动答复，也压过事件 | ✅ `src/worker.test.mjs`「a pick outranks events, is stored under the workspace id, and ends when its session leaves the list」：选 `SESSION` 后自动挑中的是 `other-session`（working），事件再报 `other-session` 面板仍显示 `SESSION` 且 `sessionSource: 'picked'` |
| 31 | 选择只在项目列表读成功且无错误、且该会话不在列表里时结束；读失败不清除；每个工作区各记各的 | ✅ `src/worker.test.mjs` 三例（「…ends when its session leaves the list」「a project read that fails keeps the pick, shows no list, and logs the failure once」「picks belong to the workspace they were made in」）；删掉 `projectRead.errors.length === 0` 闸门 → 读失败那例红 |
| 32 | 重启后选择还在（`session-choice/<workspaceListId>`）；没有工作区 id 时只在内存里 | ✅ `src/worker.test.mjs`「a remembered choice is read back when the worker starts again」「a pick made without a workspace stays in memory and is not remembered」 |
| 33 | 列表渲染（会话折叠版）：`Sessions in this workspace · last 7 days` 下每个会话独立折叠，标题是 tab 名（无标题写 `Untitled session`，不写 id），描述含 `current · harness · 相对时间`；当前会话默认展开；`Follow live conversation` 清选择；截断写 `and N more in this window` | ✅ `src/panel/sessions.test.mjs` 九例 + `src/panel/render.test.mjs`；把 `sessionTitle` 的 `Untitled session` 换成 `row.shortId` → 用例红；把 `expandedSessions` 的合并写入改成覆盖 → 独立折叠用例红；真实库 `render-panel --workspace /home/shay/extensions --session 01a25f8c…` 当前折叠项展开、8 行列表、底部项目共享块 |
| 34 | 近 7 天窗口与 `is_subagent = 0` 两个过滤都生效 | ✅ `src/mc/read.test.mjs` 3 例（含边界、超窗、子代理）；变异：`coalesce(sm.is_subagent, 0) = 0` 改成 `>= 0` → 2 例红；`sm.last_response_time >= ?` 改成 `>= 0` → 3 例红 |
| 35 | 项目身份照抄 MC：git 根提交取最小 `git:<sha>`（与列出顺序无关），无 `.git` 用 `dir:` + md5 路径前 12 字节 | ✅ `src/mc/identity.test.mjs` 5 例；删掉 `.sort()` → 两清单顺序那条红 |
| 36 | 算不出工作区目录时用当前会话自己的 `session_projects` 绑定；两者都没有或读失败 → `sessions: null`（不是空项目），不画列表 | ✅ `src/worker.test.mjs`「without a usable workspace directory the session`s own project binding supplies the list」「the list shows from the workspace`s project even when no session is identified」「a project read that fails keeps the pick, shows no list…」；`src/mc/snapshot.test.mjs`「an unknown project is no list at all, not an empty project」；变异：`project === null` 改成 `=== undefined` → 单元红；删掉 `projectRead.errors.length === 0` → worker 红 |
| 37 | 面板工作区认不出时用聚焦那份答复，且工作区能认出时不串 | ✅ `src/worker.test.mjs`「a workspace this Orca does not know falls back to the focused agent…」：`folder:a74526bd` 每次 `selector_not_found`、`agents.list()` 答得出一行 → 显示该会话且 `sessionSource === 'focused'`，日志 `from=focused context=selector_not_found focused=1/1/…`；「the panel`s own workspace outranks the focused one」：两个工作区各给自己的一份答复 → 显示本工作区的 `SESSION`、`sessionSource === 'context'`。变异：`fromContext` 恒 `false` → 后者红；`trustEvent` 恒 `true` → 前者红 |
| 38 | 面板不知道自己 pane 时，别的工作区的事件不顶掉已解析的会话 | ✅ 同一例：`term=0` 时再发一条带 `sessionId: 'another-workspace-session'` 的 refresh，`sessionSource` 仍是 `focused`、会话不变；一旦 `terminalIds: ['t-chat']`，同一条事件即为 `sessionSource === 'event'`。变异：`trustEvent` 恒 `true`（等于退回「谁最后响谁赢」）→ 用例红 |
| 39 | 面板上写着显示的是哪个会话，来源不是本工作区时明说 | ✅ `src/panel/render.test.mjs`「the panel says which session it is showing, and when the host did not name it」：普通渲染出现 `session 01a25f8c · pi` 且无来源注记；`sessionSource: 'focused'` 时出现 `· from the focused agent`。变异：`sessionLine(data)` 改成 `null` → 用例红 |
| 40 | 同一个方法问两次时，失败日志不因一份失败一份成功而每次读都抖 | ✅ `src/worker.test.mjs`「a host method that keeps failing is logged once…」：两份都失败 → 各一行（`(context)` / `(focused)` 结尾），连续三次轮询不再增长；消息变了才再写；恢复时各一行后不再写。去重状态按 `方法:scope` 分键，否则一份失败一份成功会每次读都写 `failed` + `answers again` |
| 41 | 面板还不知道自己 workspace 时只问一次，且不把自己的答复冒充成本工作区的 | ✅ `src/worker.test.mjs`「the panel`s workspace decides which project`s session is read」：首读 `agentCalls` 恰好一条 `{}`、日志 `term=- … from=focused context=-`；「the agent listing is refused…」同断言。变异：`namesWorkspace` 恒 `true`（等于照旧问两次）→ 两条用例同时红 |
| 42 | `paneKey` 解析：真 key 解析出 Orca 会话 id、假 key 解析出 null | ✅ `src/panel/orca-ids.test.mjs` 三例，其中真 key 取自真机（`…:1257a0f8-a9f6-440a-a731-db3e9f84ddd5`），leaf 重算必须吻合；被改过的 leaf、普通终端 `tab:leaf`、只有前缀没有尾段、非字符串 → 全 `null`。变异：去掉 leaf 重算校验 → 被改过 leaf 的那条红 |
| 43 | Orca 会话 id 随事件下传、且只属于事件指认的那个会话 | ✅ `src/panel/events.test.mjs`：chat `paneKey` → 请求带 `orcaSessionId`（完整 uuid）；另一工作区的 chat 事件 → 不刷新（更不会捐出 id）；非 chat `paneKey` → `orcaSessionId: null`。`src/worker.test.mjs`：事件带 id → 快照与日志 `orca=2d3f7393 from=event`；同一会话再报一次不带 id → 变回 `null` 与 `orca=-`（快照缓存不会留住旧 id）；`mc.select` 选中后 → `picked` + `null`。变异：面板不转发（`load` 白名单去掉 `orcaSessionId`）→ events 四条红；面板把 Orca id 从头部去掉 → 渲染用例红 |
| 44 | 面板头部两套 id 都带标签，取不到就写破折号 | ✅ `src/panel/render.test.mjs`「the panel says which session it is showing, in both id vocabularies」：`MC 01a25f8c · pi · Orca —`、带 id 时 `Orca 2d3f7393`、`focused` 时追加来源注记。真实库跑 `scripts/render-panel.mjs --session <真 id>` 得到 `MC 01a25f8c · pi · Orca —` |
| 45 | `render-panel.mjs` 用真实库按工作区目录走会话列表，并用独立的 `readProjectStatus` / `readGlobalStatus` 出项目/全局块（无识别会话时也照常） | ✅ `node scripts/render-panel.mjs --workspace /home/shay/extensions` 输出 `sessions: 8 of 8 in 7d — dir:19a35d74c224 (workspace)`，面板正文含 `Global / user`（`User Profile active 30`、`version 27`、`Config loaded`）、8 个会话折叠项和底部 `Project shared`（`Memories active 622`、`Smart notes ready 1`、`Dreamer last run last 13h ago`、`Dreamer failing none`、`Dreamer skipped compress-cues: mural is not enabled`）；加 `--session 01a25f8c…` 时当前折叠项展开显示 `12.9% / 30%`、`97K / 750K`，`read: 27.6 ms, 7 sections, 0 failed reads`（无会话那次 `14.8 ms, 0 sections, 0 failed reads`） |
| 46 | 全树测试与 manifest 校验在新结构下通过 | ✅ `node --test src/mc/*.test.mjs src/*.test.mjs src/panel/*.test.mjs` → 151/151；`orca plugin validate .` 与 `orca plugin inspect .` exit 0；`src/source.test.mjs` 的 import / 只读扫描覆盖新模块（`session-titles.mjs` 等） |
| 47 | 面板 frame 可达的模块不 import 任何 `node:` 内置（CSP `script-src 'self'` 会拦） | ✅ `src/source.test.mjs`「modules the panel frame loads import no node builtins」沿 `panel/panel.mjs` 的 import 图递归检查 `panel/orca-ids.mjs`、`event-scope.mjs`；把 `import { createHash } from 'node:crypto'` 加回 `orca-ids.mjs` → 该例红（其余 6 例仍绿）。`src/panel/orca-ids.test.mjs` 纯 JS SHA-256 与 Node 的 `createHash` 在 `abc`、55/56/64 字节边界、UTF-8 多块、1000 字节输入上逐一对齐（含固定 `sha256("abc")` 向量）；把 padding 的 `+9` 改成 `+8` → 该例红 |
| 48 | Windows Orca 1.4.308 真机面板加载失败（`Failed to fetch dynamically imported module …/src/panel/panel.mjs`，日志 `blocked script-src-elem node::`） | ✅ Windows Orca 1.4.308 该机复核：换成纯 JS SHA-256 后面板正常加载、会话列表 7 条、`[current]` 标记正确、点击切换 `picked` 生效（该机同时报出第 49 条）。修复前 `orca plugin check` 与 Node 测试全绿是因为它们都在 Node 进程里，见上面「为什么面板是 `.mjs`」 |
| 49 | 选中（`picked`）期间 live agent 事件到达：不得把事件的 `orcaSessionId` 输出到选中的会话上 | ✅ `src/worker.test.mjs`「Orca`s own session id is reported for the session an event named, and only then」：先 `mc.select` 选中 `SESSION`，再发带另一会话 `sessionId` + `orcaSessionId: ORCA_SESSION` 的 `mc.refresh`，断言仍 `sessionSource === 'picked'`、`session.shortId` 为选中会话、`orcaSessionId === null`、日志 `orca=- from=picked`；变异：把输出守卫退回「直接用 `hint.orcaSessionId`」→ 该用例红。Windows Orca 1.4.308 复核（a20805d）：选 `01a278b0` 后收到 live 事件，`snapshot.orcaSessionId` 保持 `null`、日志 `orca=- from=picked`；`workspaceId=identity:…` 时 `project` 来自 `workspace`、`context=1/1/1` |
| 50 | 会话标题来自 Orca：开放 tab 标题优先，历史用 `agent.listSessions` 补，拿不到写 `Untitled session`，绝不退回短 id | ✅ `src/session-titles.test.mjs` 三例（开放/历史/缺失、路径形态 id 匹配、空白标题）；`src/worker.test.mjs`「session rows are named by Orca tabs or history, and mc.session reads one without switching」断言 `title/titleSource`、`agent.listSessions({ limit: 200 })`、日志 `session titles open=1 history=1 missing=0`；`src/panel/sessions.test.mjs`「a session Orca cannot name is Untitled session, never a short id」。变异：去掉 history 兜底 → 3 例红；history 压过 open → 单元红；面板标题退回 `row.shortId` → 面板红 |
| 51 | 每个会话独立折叠；打开另一个折叠项 = 切换（`mc.select`）并懒读自己的状态（`mc.session`）；折叠当前项不选中；展开状态互不覆盖 | ✅ `src/panel/sessions.test.mjs`「a historical fold reads and switches to its session, and its fold state is independent」「opening another session fold switches to it; folding the current one selects nothing」。变异：移除 `mc.select`、`if (open && !row.current)` 改成 `if (open)`、移除 `mc.session` 调用、展开状态合并改成覆盖 → 各 1–2 例红 |
| 52 | 项目共享的 MC 信息只在底部画一次，且没有会话时仍显示（有项目身份即可） | ✅ `src/panel/sessions.test.mjs`「project-shared Magic Context rows are drawn once at the bottom, outside every fold」「with no session identified the list still draws and project-wide information stays visible」；`src/worker.test.mjs` 无会话用例断言 `snapshot.project.projectPath === project` 且行含 `Memories active`。变异：`read.mjs` 无会话分支 `project` 改 `null` → 用例红；把共享块塞进会话视图 → 重复计数用例红 |
| 53 | `mc.session` 只读显示：不改变选择、不替换面板快照，返回的视图不含项目共享行 | ✅ `src/worker.test.mjs`「session rows are named by Orca tabs or history, and mc.session reads one without switching」：读 `old-session` 后 `detail.view.sections` 无 `Project shared`，随即 `mc.refresh` 仍是 `SESSION` / `sessionSource: 'context'`。变异：在 `mc.session` handler 里偷偷 `choose(hint.workspaceId, asked)` → 该用例红 |
| 54 | `agent.listSessions` 被拒时降级不崩：保留开放 tab 标题、其余 Untitled，同一错误只记一次，授权后无需重载恢复 | ✅ `src/worker.test.mjs`「when agent.listSessions is refused, open tab titles stay and unknown rows are Untitled」：两次 refresh 只 1 行 `agent.listSessions failed`，`failing.now=false` 后行标题变为 `Old investigation` 并出现 `answers again` |
| 55 | 本次会话折叠/标题改动实机验证与边界 | ✅ 本机 `render-panel --workspace /home/shay/extensions`（真实库，无会话）画出 8 个折叠项 + 底部项目共享块；`--session 01a25f8c…` 当前项展开显示状态、其余关闭；`orca plugin validate .` / `inspect .` 通过；Windows 本地（ab6e6c0，1.4.308）复核通过：全量测试 145/145，面板 shot `errors=[]`，真实库快照 7 行会话全部拿到 tab 名（`titleSource=history`、`missing=0`、无短 id 当标题），项目共享区独立输出 |
| 56 | 读层按作用域拆开：`readStatus` 不查项目/全局表且 `counts` 不含项目/全局字段；`readProjectStatus` 只依赖 `projectPath` 不碰会话表；`readGlobalStatus` 只读全局/用户表 | ✅ `src/mc/read.test.mjs`「the session read is independent of project bindings and carries no project fields」「the project read uses only project tables and never touches session tables」「the global read uses only global tables and reports the tick failure and config state」。「every count is read from the table Magic Context keeps it in」钉住计数归属。变异：`readStatus` 的 `counts` 塞回 `memories = 0` → 计数归属用例红；项目记忆 `active` 改 `archived` → 5 例红；全局 `active` 改 `dismissed` → 4 例红 |
| 57 | Dreamer 状态只读 `task_schedule_state`（最近运行、失败、跳过、backlog 不可算写 `—`），不读退役的 `dream_runs` | ✅ `src/mc/read.test.mjs`「the project read uses only project tables and never touches session tables」（fixture 里 `dream_runs` 故意留有更新的旧行）、`src/mc/snapshot.test.mjs`「a failing maintenance task is named, not hidden behind a blank row」；真实库项目块 `Dreamer last run last 13h ago`、`Dreamer failing none`、`Dreamer skipped compress-cues: mural is not enabled`、`Dreamer backlog —`。变异：查询表名 `task_schedule_state` 改回 `dream_runs` → 4 例红 |
| 58 | 全局/用户信息独立成层，不在会话 `view` 或项目块里 | ✅ `src/mc/snapshot.test.mjs`「global/user rows stay outside the session and project layers, with tick failure named」、`src/panel/sessions.test.mjs`「with no session identified the list still draws and project/global information stays visible」；真实库面板顶部 `Global / user · all projects` 显示 `User Profile active 30`、`version 27`、`Config loaded`。变异：`snapshot.global` 改成 `null` → 3 例红 |
| 59 | 没有识别出会话时，项目共享块和全局块照常显示；项目算不出来写明确原因，不假装空项目 | ✅ `src/panel/sessions.test.mjs`「with no session identified the list still draws and project/global information stays visible」「an unknown project draws no session list and says why instead of faking project rows」、`src/worker.test.mjs` 无会话用例断言项目读仍发生；真实库 `render-panel --workspace /home/shay/extensions`（无 `--session`）输出全局块 + 8 个会话折叠项 + 底部项目共享块。变异：`projectBlock` 去掉 `notice` 分支（`project === null` 直接返回 `null`）→ 未知项目说明用例红 |
| 60 | `Config` 从会话折叠区移出：只说明配置文件能否读取，不显示运行时配置代次；全局层还报告 tick 阻塞 | ✅ `src/mc/snapshot.test.mjs` 全局分层用例（`Config` 行在 `global` 而不在会话板块标题里）、`src/mc/read.test.mjs` 全局读用例（配置 `loaded` 与 `missing` 已断言，另含 `dreamer_tick_last_failure`）；真实库渲染 `Config loaded`、`Dreamer blocked —`。变异：`snapshot.global` 去掉 → 会话视图/全局用例红（第 58 条同源覆盖） |
| 61 | 全树零依赖测试、manifest 校验与真实库渲染在本轮作用域拆分后通过 | ✅ `node --test src/mc/*.test.mjs src/*.test.mjs src/panel/*.test.mjs` → 149/149（普通 loader 与模拟 orca loader 各一次）；`orca plugin validate .`、`orca plugin inspect .` exit 0；真实库渲染无会话 `14.8 ms`、带会话 `27.6 ms`，均 `0 failed reads`。Windows 1.4.308 已复核 `34ab928`：149/149、panel shot `errors=[]`、会话/项目/全局作用域拆分后的行与数值正确 |
| 62 | 无会话 + 面板未带 workspaceId 时，worker 用 `workspace.readContext` 的聚焦工作区 id → `workspace.list` 本机目录 → 项目块照常读取；拿不到时保持 `project-unknown`，不借用别的工作区 | ✅ `src/worker.test.mjs`「without a panel workspace the focused context resolves the project even with no session」（`workspace.readContext` 恰好一次 `{}`、`session: null`、`project.projectPath`/`sessions.rows`/`projectNotice: null`/全局行都在）、「a failed focused workspace lookup leaves the project unknown instead of borrowing another workspace」（`folder:not-present` + 列表里只有别的 `other-w1` 行 → `project: null`、`sessions: null`、`project-unknown`，且不选 `other-w1`）；已知工作区用例断言面板指名后不再多调 `workspace.readContext`。变异：去掉 `focusedWorkspaceId` → 2 例红；无精确匹配时取 `workspace.list` 第一行 → 借用用例红；面板已指名仍调 `workspace.readContext` → 已知工作区用例红。本轮全树门禁：普通 loader 与模拟 orca loader 各 151/151，`orca plugin validate .` / `inspect .` 通过，真实库 `render-panel --workspace` 正常；Windows 1.4.308 已复核 `e44a3f5`：151/151、panel shot `errors=[]`，真实日志 `workspace - term=-` 时 `project=git:d79ad64169d7aaefc438(workspace)`（`workspace.readContext` 回退生效），`render-panel` 无 session 仍有 `Project shared` 数值且与真实库一致 |

| 63 | 切换项目后面板跟着换项目、会话列表、当前会话与选择：`workspace.changed` 每报必读并显式清旧 workspace/session；worker 每轮 `workspace.readContext` 发现聚焦工作区移动后切到新项目；旧 picked 不跨项目；面板收到 `workspaceReset` 清本地旧 hint | ✅ `src/worker.test.mjs`「a project switch whose raw workspace id Orca stripped replaces project, list and picked session」「a focus move noticed on the poll replaces the old project even when no workspace event arrived」；`src/panel/events.test.mjs`「a workspace report refreshes even when its rendered context looks the same」「a snapshot saying the worker followed focus resets the panel workspace hint」及显式 `workspaceId`/`sessionId: null` 用例。变异：去掉 adopted focus 跟随 → 轮询用例红（旧项目）；`workspace.changed` 加回同形去重 → 同形刷新用例红；面板 `workspaceReset` 处理去掉 → reset 用例红。本轮门禁：普通 loader 与模拟 orca loader 各 154/154，`orca plugin validate .` / `inspect .` 通过，`git diff --check` 干净；Windows 1.4.308 已复核 `f2e4590`：154/154、面板 shot `errors=[]`、真实库 `render-panel` 无 session 时项目共享块照常显示；代码核对 `workspace.changed` 全量处理、`readContext` 每轮跟随 focus 移动、`workspaceReset` 回传及旧 picked 清理路径均在。 |
| 64 | 远程/无法解析项目的 workspace 面板认住自己的 workspace：`workspaceId: null` + 空终端保持 `project-unknown`；另一 workspace 的活跃事件和聚焦 `agents.list` 都不借用；focus 移动也不 adoption | ✅ `src/worker.test.mjs`「a remote workspace panel never borrows the focused workspace active session」（含 focus 移到别的 workspace 后 `workspaceReset: null`、`session: null`）、「a remote workspace with its own panes stays unknown when focus is on another workspace」（聚焦列表按终端过滤掉 research agent）、「a named workspace on another host is read from that host, never from the local database」（第 65 条起改为远端读取）；`src/panel/events.test.mjs`「a remote workspace with no local terminals still knows itself and never forwards another workspace session」。变异：去掉 `eventSession` 守卫 → 远程用例红；允许空终端 unresolved 走聚焦列表 → 远程用例红；`panelFollowsFocus` 去掉 `!panelUnresolvedBefore` → focus 移动用例红；面板 `knowsItself` 退回按长度判断 → 面板用例红。本轮门禁：普通 loader 与模拟 orca loader 各 157/157，`orca plugin validate .` / `inspect .` 通过，`git diff --check` 干净；Windows 1.4.308 待复核 |
| 65 | 远程工作区（`workspace.list` 的 `hostId` 非 `local`）读远端数据库：会话列表/项目共享/全局与版本按远端库组装；失败写 `project-read-failed` 不退回本地；原始 workspace id 被剥掉时用 `branch`/`displayName` 与聚焦工作区匹配，不符保持 `project-unknown`；`mc.select`/`mc.session` 懒读仍走同一 host | ✅ `src/worker.test.mjs`「a named workspace on another host is read from that host, never from the local database」（断言 `remote.readRemote` 的 `hostId`/`workspaceId`/`workspacePath`/`params.c0`、`v0.50.1`、项目行与会话列表、停用时 `closeAll`）、「a failed remote read is reported on the panel and never falls back to the local project」、「a remote worktree whose raw id Orca stripped is resolved by its reported branch and name」、「a stripped remote workspace does not borrow a focused workspace with a different label」、「a named workspace on another host …」后的 `mc.select` 重读同 host 断言；`src/panel/events.test.mjs` 断言 `mc.refresh` 带 `branch`/`displayName`。变异：`remoteHostId` 强制 `null` → 远端读/失败 2 例红；标签比较改成恒真 → 不匹配用例红；面板转发 `input.branch` 改成 `null` → events 用例红。 |
| 66 | 远端传输与 helper：CLI 选路/Windows `cmd.exe` 引号；每 host 一个终端、探解释器、分块上传、串行队列、坏终端重建一次、停用关闭；python/node helper 在真实 shell 端到端跑同一查询计划；只读打开远端库；上传命令不含双引号 | ✅ `src/remote/cli.test.mjs`（选择器、Windows 引号、launcher 顺序、JSON/错误信封）、`src/remote/session.test.mjs`（fake CLI 串行/分块/重建/关闭 + 真实 bash 执行 python 与 node helper）、`src/remote/helper-scripts.test.mjs`、`src/source.test.mjs`（`mode=ro` 字面量、`readOnly: true`、import 扫描覆盖 `src/remote/*`）。变异：上传命令加双引号 → `session.test.mjs` 红；`readOnly: true` 改 `false` → `source.test.mjs` 红；`?mode=ro` 改 `?mode=rw` → `source.test.mjs` 红（并把测试从匹配注释改为匹配代码字面量）。本轮门禁：普通 loader 与模拟 orca loader 各 182/182，`orca plugin validate .` / `inspect .` 通过，真实库 `render-panel --workspace /home/shay/extensions` 0 failed reads，`git diff --check` 干净 |
| 67 | 本机 `workspace.list` 缺失远端工作区行时，用 Orca CLI 解析配对环境工作区（`environment list` → `worktree list --environment`，id 或 branch/displayName 唯一匹配，缓存），hostId 用 `runtime:<环境 id>` 走远端读；本地行优先，查不到保持 `project-unknown` | ✅ `src/remote/workspace-lookup.test.mjs`（raw id/identity id/标签回退/多环境歧义不借用/60 秒缓存与 30 秒 miss 刷新/环境或 worktree 列表失败日志去重/throw 不炸 worker）；`src/worker.test.mjs`「a paired-environment workspace missing from workspace.list is resolved through the Orca CLI lookup」（`workspace.list` 只有本地行 + `workspace.readContext` 给远端 raw id → lookup → `hostId: runtime:<id>`、`workspacePath`、项目块/会话列表、无 session）、「a workspace.list row wins, so the CLI lookup is not consulted for a known workspace」、「an unresolved remote workspace stays unknown when the CLI lookup finds no match」（不借本地聚焦工作区、不调远端读）。变异：lookup hostId 用环境名 → 4 例红；缓存条件置假 → 2 例红；歧义标签取第一个 → 歧义用例红；worker 关闭 fallback → 2 例红；worker 对已知本地行也查 CLI → 本地行优先用例红。本轮门禁：普通 loader 与模拟 orca loader 各 195/195，`orca plugin validate .` / `inspect .` 通过，`git diff --check` 干净；真实本机 CLI `worktree list` 行（`cb7d4d24-…::/home/shay/projects/agentfacade`，displayName `agentfacade`，branch `refs/heads/main`）经 lookup 匹配成功。Windows 1.4.308 待复核 |
| 68 | 远端工作区会话标题改问远端 Orca：`agent list --json` 开放 tab + `search --query path:<远端工作区> --sort newest --limit 100 --json` 远端会话索引；open tab 标题只通过索引 `structuredSession.sessionId` 链接 provider 会话或当前 event 的 `orcaSessionId`，不用本机 `agents.list`/`agent.listSessions` 标题；失败/无标题降级 `Untitled session`，缓存与日志去重 | ✅ `src/remote/session-titles.test.mjs` 九例（open↔provider 映射且 newest 优先、其他 worktree 忽略、当前 Orca id 在 search unavailable 时兜底、错误当前 id 不借用、当前 event id 替换陈旧索引链接且不重复、agent list 失败仍保留历史标题、60 秒成功/30 秒失败缓存与日志去重、含空格路径引号、`pathQuery`/`rowMatchesWorkspace`）；`src/worker.test.mjs` 四例（远端标题用 remote lookup 且不调 `agent.listSessions`/不用本地开放标题、无远端标题仍 `Untitled`、remoteTitles throw 只记一行日志且列表可读、仅 event 源把当前 `orcaSessionId` 传给标题查询、picked 为 null）。变异：去掉 worktree 过滤 → 模块用例红（多出别的 worktree 标题）；worker 关闭远端分支改走本地标题 → worker 用例红（`LOCAL OPEN TITLE`）；索引映射改成后者覆盖前者 → 模块用例红（映射到旧 provider 会话）；picked 也传 `hint.orcaSessionId` → worker 用例红；缓存判断置假 → 缓存用例红。本轮门禁：普通 loader 与模拟 orca loader 各 208/208，`orca plugin validate .` / `inspect .` 通过，`git diff --check` 干净；真实本机 CLI 探针（`agent list --json` + `search path:/home/shay/extensions --sort newest --limit 100 --json`）返回 20 个开放 tab / 13 条索引 hit，映射出 6 个开放标题与 13 个历史标题（含 `01a25f8c…` → `orca插件`），`orca search` 真实 hit 形状与代码一致（`structuredSession.sessionId` + 路径形态 `sessionId`）。Windows 1.4.308 复核（`f8bdf23`）：远端 MediaNexus `mc.snapshot` `project=git:f54f39d0…`、rows 20，开放 tab「MN 管理者」`titleSource=history` 映射成功，日志 `remote session titles runtime:94479a73… — open=20 indexed=4`；其余历史会话因远端 Orca 搜索索引仅覆盖少数命中仍为 `Untitled session`（已知边界），无新增问题。 |
| 69 | `activate` 不等首次读取（远端工作区解析 + 开终端 + 上传 helper 可能 >10 秒，Orca worker ready 超时会把插件标 errored、面板消失）：注册 handler/读 settings 后立即返回，首次读后台启动，完成后才发布状态栏并开始轮询；读串行队列；`deactivate` 中止；远端建连前清理同工作区遗留 `mc-reader` 终端 | ✅ `src/worker.test.mjs` 两例（慢远端首次读未决时 `activate` 立即 ready，期间面板 `mc.snapshot` 排在启动读后，放行后状态栏/快照正常更新；`deactivate` 在慢启动读期间调用 → `closeAll` 调用一次、后到的读取不发布状态栏/快照也不记 `startup read complete`）；`src/remote/session.test.mjs` 两例（同工作区旧 `mc-reader` 终端被关闭、别的标题/工作区终端不动；`closeAll` 中止 pending 读取且不重建第二个终端）。变异：`void (async` 改 `await (async` → 慢启动用例红（`activate resolves` 断言拿到 `timeout`）；`readQueue` 改 `Promise.resolve` → 并发用例红（`reads 2 !== 1`）；删 `closeStaleReaders` 调用 → 清理用例红（closes `[]`）；去掉 `mc-reader` 标题过滤 → 清理用例红（多关 `term_other_user`）；均 `undo_last_change` 还原。本轮门禁：普通 loader 与模拟 orca loader 各 212/212，`orca plugin validate .` / `inspect .` 通过，`git diff --check` 干净；真实库 `render-panel --workspace /home/shay/extensions` 0 failed reads；Windows 1.4.308 复核（f7aa833）：此前 `errored` 的 yxlimo.magic-context 自动恢复 `running`（trusted-worker）；worker 异步完成首读，日志 `12:22:53 project=git:f54f39d0… sessions=20/102`、`12:22:54 startup read complete`；`orca plugin` panel shot `errors=[]`、`pendingRequests=0`，面板与状态栏恢复 |
| 70 | 子代理会话过滤同时看 `is_subagent` 与模型键：`coalesce(is_subagent, 0) = 0` 且 `lower(coalesce(last_observed_model_key, '')) not like '%subagent%'`；项目列表/计数查询按可用列带上子代理判据（完整 schema 同时查 flag 与模型键；老 schema 缺列降级）；本地与远端查询计划一致 | ✅ `src/mc/read.test.mjs`（普通、大小写、reviewer 子代理、正常/空 model key、老 schema 分别缺 `is_subagent` / `last_observed_model_key` / 两者）；`src/worker.test.mjs` 本地与远端列表用例；`src/remote/helper-scripts.test.mjs` 共用查询计划。变异：`NOT_SUBAGENT_MODEL` 改成 `1 = 1` → 3 例红；恢复后绿。本轮门禁：普通 loader 与模拟 orca loader 各 217/217，`orca plugin validate .` / `inspect .` 通过，`git diff --check` 干净；真实库 MediaNexus（`git:f54f39d0…`）近 7 天 `is_subagent=0` 102 行中 100 行 `agentfacade/coder-subagent`，过滤后 **2** 个真实会话（`coder-main` / `coder-free`），与独立 SQL 一致。Windows 1.4.308 复核（1a0e4b9）：MediaNexus 远端 snapshot 会话 20 条（含 18 条 `coder-subagent`）降为 2 条真实会话，两条 title 均解析成功（01a277dc「MN 管理者」、01a255da「跑通 media-nexus」），missing=0；无新增问题 |
| 71 | 远端/本地 `sessionRow` 只输出 `SESSION_PAYLOAD_COLUMNS` 白名单（含 `__m0Tokens`，排除缓存 BLOB、`trailing_blank_decisions`、`auto_search_hint_decisions`、`deferred_execute_state`、`memory_block_cache`），旧 schema 缺列跳过；`MC_RESP` 每块 2000 字符，避免 180 字符分块导致大响应超 15 秒/终端环 | ✅ `src/remote/helper-scripts.test.mjs` 两种 helper 对 907 KB 大列 fixture 会话：响应不含被排除列、与本地 `readPanelData` 逐字段一致、`JSON < 48 KB`、`chunkCount <= ceil(encodedLength/1000)`；`src/worker.test.mjs`「a remote session with huge cached fields still opens through mc.session」断言 `mc.refresh`/`mc.session` 都成功且远端答案 <48 KB；变异：本地白名单去掉 → 4 例红；python helper 去掉列过滤 → 2 例红；node helper 去掉列过滤 → 2 例红；`RESPONSE_CHUNK_SIZE` 退回 180 → 2 例红，均 `undo_last_change` 还原。真实库探针（907,475 字符 `trailing_blank_decisions` 的会话）：python/node helper 响应 30,955 字节 / 21 行、不含大列；`orca plugin validate/inspect` 通过；Windows 1.4.308 复核（1a0e4b9）：`mc.session` 对 01a277dc 1.7s 成功返回 7 个 sections，不再超时，响应已瘦身 |
| 72 | 远端工作区当前会话来自远端活跃 agent（不是本机 `agents.list`，也不是最新库行）：按 worktree 过滤的 `agent list` + `search` 映射，live 状态优先、同类最新；`picked`/事件仍压过它；无远端活跃 agent 时显示 `No session identified` | ✅ `src/remote/session-titles.test.mjs`「remote focused agent prefers a live state, then newest, and ignores other workspaces」；`src/worker.test.mjs`「a remote workspace follows its live remote agent and reports remote provenance」（`sessionSource: 'remote'`、`orcaSessionId`、event 覆盖为 `event`、`mc.select` 覆盖为 `picked`）、「a remote workspace with no live remote agent says no session identified and still reads project data」；变异：`pool` 退回全部候选 → 模块用例红；worker 把 `remoteFocused` 置 null → 远端用例红；event 优先级置 false → 远端用例红；均 `undo_last_change` 还原 |
| 73 | 面板视觉分层与项目共享信息补齐：全局/会话/项目分块，项目共享含分类、重要度、Smart notes ready/pending、Project docs、Primers active/last observed、Dreamer 全任务、Project state、Embedding model/coverage；`Memory` 行改 `Memory injected (this session)`；告警带失败任务/`last_error` 摘要 | ✅ `src/mc/snapshot.test.mjs`（项目行逐项断言）、`src/mc/read.test.mjs`（backlog 口径、分类/重要度、Dreamer）、`src/panel/sessions.test.mjs`、`src/panel/render.test.mjs`；真实库 `render-panel --workspace /home/shay/extensions` 输出 `Memories active 625`、分类/重要度、`Primers`、`Dreamer backlog`、`Project state`、`Embedding coverage`、`Memory injected (this session)`；变异：删掉 `Dreamer unsupported` 行 → 项目行用例红，均 `undo_last_change` 还原 |
| 74 | `Open log` 入口在本地和远端都能开终端并执行日志 tail/PowerShell；打不开/无 workspace id 时返回命令；面板按钮真正调用 `mc.openLog`，失败显示错误 | ✅ `src/worker.test.mjs`「mc.openLog opens a background terminal in the workspace on screen」「mc.openLog opens the log terminal on the remote workspace it is showing」「mc.openLog reports the command when Orca cannot open a terminal」「mc.openLog returns the command when the workspace has no id to open a terminal in」；`src/panel/sessions.test.mjs` 两个告警按钮用例（成功与失败）；manifest `terminal:send`，`orca plugin validate/inspect` 通过；变异：`mc.openLog` 条件置 `true` → 本地/远端开终端两例红；按钮 `onPress` 置空 → 面板按钮用例红，均 `undo_last_change` 还原 |
| 75 | provenance 显示 host/environment、workspace、branch、path；远端 host 用环境名（`nas-1`）而不是 runtime UUID；本机写 `Local host`；远端读失败保留 provenance 与错误；每个会话折叠项带 host/title 来源 | ✅ `src/worker.test.mjs` 远端用例断言 `provenance`（runtime id + `environmentName: 'nas-1'` → `Remote host nas-1`、`hostShort: 'nas-1'`）；`src/panel/render.test.mjs`「the panel names the host and workspace it read, locally and remotely」「a remote read failure names the remote host and the error instead of drawing local data」；`src/panel/sessions.test.mjs` 会话列表卡/项目卡 `Host:` 描述；真实库 `render-panel --workspace /home/shay/extensions` 输出 `Host: Local host · Workspace: extensions · Path: /home/shay/extensions`；变异：worker 不优先 `environmentName` → 远端 provenance 用例红（显示 runtime UUID），均 `undo_last_change` 还原 |
| 76 | 全树门禁、真实库渲染与只读扫描通过 | ✅ `npm test` → 228/228；`/tmp/orcalike/refuse-bare.mjs` 模拟 orca loader → 228/228；`orca plugin validate .`、`orca plugin inspect .` exit 0；`git diff --check` 干净；真实库 `render-panel --workspace /home/shay/extensions` 0 failed reads 且带 Host provenance 行；七处变异（focused pool、worker remoteFocused、event 优先级、openLog 条件、面板 Open log 按钮、provenance environmentName、Dreamer unsupported 行）均先红后 `undo_last_change` 还原 |
| 77 | NAS-1 现场复核（Windows Orca 1.4.308） | ✅ 复核通过（f4f9671）：面板显示远端 focused 会话、`Host: Remote host nas-1` provenance、项目共享补齐行、告警 `Open log` 按钮，6 项全部通过，无新增问题 |
| 78 | 远端 pi 会话缺少 `structuredSession` 时的 provider 映射；会话列表非空但无当前 agent 的文案 | ✅ `src/remote/session-titles.test.mjs`「a done open chat without structuredSession maps by exact updatedAt inside its workspace」「a done chat 86 ms off the search hit maps inside the same second even when the title differs」「a unique exact title is the secondary fallback when updatedAt differs inside the workspace」「fallback mapping refuses ambiguous, wrong-agent, or other-workspace matches instead of guessing」；`src/worker.test.mjs`「a done remote chat maps by updatedAt to its provider session instead of saying no session identified」；`src/panel/sessions.test.mjs`「sessions in the list with no active session say No active session, never No session identified」。变异：`rowUpdatedAt` 置 null → 精确时间用例红；关闭同秒分支 → 86 ms 用例红；关闭 title fallback → 次级兜底用例红；移除 workspace 过滤 → 冲突/跨目录用例红；agent 过滤退化为 true → 歧义用例红；面板判断置 false → 文案用例红，均 `undo_last_change` 还原。门禁：`npm test` 233/233，`orca plugin validate`/`inspect` 与模拟 loader 通过；Windows 1.4.308 复核通过（5d51e03）：NAS-1 MediaNexus `mc.snapshot` `ok=true`，`session=01a277dc`（MN 管理者）`current=true`，`sessionSource=remote`，`orcaSessionId=15629e59…`，`titles open=1 history=1 missing=0`，7 sections、`errors=0`、bytes=6511，18 条 project rows + 1 条 wording warning，`provenance=Remote host nas-1`，`log=/tmp/pi/magic-context/magic-context.log`；`No session identified` 已解决，6 项全部通过，无新增问题 |
第 2 条在本机跑不了：`orca plugin dev load` 报 `Plugin service is not available on this runtime`（orca 应用在跑，
但这个 server runtime 没开插件服务）；`orca plugin check .` 另缺
`/home/shay/opt/resources/plugins/declarative/orca-test-register.mjs`，orca 自带的示例插件同样报错。
属环境缺口，需要在有插件服务的 orca 桌面版上跑。

第 3 条的实际输出（`node scripts/render-panel.mjs --session <完整 id>`，本会话，2026-12-12；脚本不再自己挑会话，
不给 `--session` 时会打印 `session: none (no-session-signal)` 并渲染空状态面板）：

```
database: /home/shay/.local/share/cortexkit/magic-context/context.db
session:  01a25f8c (pi)
read:     18.0 ms, 7 sections, 0 failed reads
json:     3347 bytes

# ⚡ Magic Context Status  v0.49.132  [icon:refresh] Read context.db again
27.2% / 30%  204K / 750K tokens
[progress] Context used 27%
System 4.6% · Compartments (20) 4.3% · Memories (22) 1.2% · User Profile 1.0% · Conversation 14.1% · Tool Calls 71.9% · Tool Defs 2.8%
System  9K (4.6%)
Compartments (20)  9K (4.3%)
Memories (22)  3K (1.2%)
User Profile  2K (1.0%)
Conversation  29K (14.1%)
Tool Calls  145K (71.9%)
Tool Defs  5K (2.8%)
Tags
Active  384 (~366 KB)
Dropped  1300
Total  1684
Reductions
Execute threshold  30%
Last reduce anchor  137K tok
Pending Queue
Drops  43
Marker  healthy
Context Details
Protected tags  —
Subagent  no
Denominator  750000 tokens
Window source  unknown
Cache TTL
Configured  5m (built-in default, frozen for this session)
Last response  just now
Remaining  5m 0s
Auto-execute  at ≥30%
History Compression
History block  ~9K tok
Budget  ~34K tok (26% used)
Dreamer  last 11m ago
Dreamer failing  verify
Dreamer failing  map-memories
Memory
Active  553
Injected  22
A background maintenance task keeps failing on its schedule. Check the Magic Context log.
session 01a25f8c (pi) · read-only  [button:refresh] Refresh
```

上面为节省行数把板块标题和行并在一起，脚本原始输出每个板块之间有分隔线、每行一项。
`Active + Dropped = Total` 这类自洽关系可以直接核对（384 + 1300 = 1684）。


## 坑（文档里没有，踩过）

- **面板的 workspace id 可能是脏的**。chat 标签页会把面板钉在一个本机不存在的 workspace id 上（现场是
  nas-1 上的 bot home），于是 `agents.list({ workspaceId })` 每次 `selector_not_found`，而 `agents.list()`
  好好的。只问一次就等于只看事件，而 `term=0` 时「两边都不知道就算我的」，别的工作区的事件会把面板顶走
  ——现场是正确会话进来 4 秒后被另一个 chat 顶掉。修法就是两边都问、认不出来才用聚焦那份，并让事件在
  `term=0` 时不覆盖列表已解析的答案。
- **同一个方法在一轮里问两次时，去重键不能只有方法名**：一份失败一份成功会让日志每次读都写一遍
  `failed` + `answers again`，正好是去重要消除的刷屏。键要用 `方法:scope`，消息里也带上 scope。
- **`paneKey` 有两个词汇**：普通终端是 `tabId:leafId`，结构化 chat 是 `structured-agent-session-<id>:<leaf>`。
  只按「前缀对了就切」解析，会把上一行的 `tab:leaf` 也当成会话（或把一个不合法的 key 解析出一个像真的 id）。
  上游的做法是重算 leaf 再比对，照抄这一条；重算还顺带证了我们的公式与上游一致（真机 key 吻合）。
- **升级插件后，已经打开的面板还是旧 frame**。宿主实测：换过一次内容目录之后，开着的面板报
  `Failed to fetch dynamically imported module: orca-plugin-frame://c904885a895c091b/src/panel/panel.mjs`，
  `orca plugin open` 与 `disable`+`enable` 都没让它重建，关掉标签再打开才拿到新代码。**排错时别把 URL 里那段
  和内容目录哈希对比**：frame key 是 `sha256("<publisher>.<id>")` 的前 16 位（`pluginFrameKey`），按插件身份
  算、跨版本恒定——`sha256("yxlimo.magic-context")[0:16]` 正是 `c904885a895c091b`；而 `8e64ecad…`／`d3537e69…`
  是内容目录的树哈希，两个命名空间本来就不可能相等。所以「frame key 谁都不是」不构成证据，只能说明你看的是
  我们的面板。要判断是不是真的没换：关标签重开（换过就好），或看面板报的错是否消失。
- **`context.panel` 是对象**（`{ id, surface, contributionId }`），不是字符串。按字符串判会让面板永远注册
  不上，轮询就从不推给面板——面板看起来是「死的」。用例里用 `panel: 'p1'` 这种字符串会掩盖它，所以要按
  真实形状写夹具。
- **`agents.list()` 只回答「聚焦工作区」**，面板挂在哪个工作区 Orca 不通过 `plugin.request` 告诉，
  `workspace.changed` 也只给 `{ context }` 且剥掉 `workspaceId`。所以别指望按工作区 id 选会话：
  能用的信号是 `context.terminals`（本工作区的 pane）和 `agent.status.changed` 里的 `sessionId`。
- **`workspace.changed` 的载荷是 `{ context }`**，不是平铺的 `workspaceId`/`terminals`；按平铺解构会
  永远拿到 `undefined`，表现就是「切项目没反应」。`context.workspaceId` 只在 `identity:` / `folder:`
  形态下保留，别把它当通用字段。
- **`agent.status.changed` 自带 `sessionId` 和 `terminalId`**，且不被原始路径剥离；但它会发给所有订阅了的面板，
  必须自己判断是不是本工作区的，否则会把别的项目的 agent 当成自己的。
- **别用 `terminalId` 当唯一判据**。`terminalIds` 为空时（面板还没收到 `workspace.changed`、或宿主没给 pane
  列表）`includes` 恒假而「空即全收」的写法恒真，两种都错。真正的判据是同源的 `workspaceListId`
  与面板 `context.workspaceId`，pane 只是补充；见「事件属于哪个工作区」。
- **`event.workspaceId` 不是 `context.workspaceId` 的同义词**。前者是含路径的原始 id，后者是
  `pluginListedWorkspaceId` 的 `identity:`/`folder:` 形态；拿前者去比在 folder 工作区上碰巧成立，在 git
  工作区上永远不等。可比的是 `event.workspaceListId`（host API 1.7 起）。
- **永远不要在没有宿主指认时挑一个会话显示**。任何「取最新一行」的规则（按时间、按 harness、按项目）都是
  在赌「机器上最后被写的会话 = 你眼前的会话」，而这两件事在切换项目、别的 agent 刚回过话、多个 harness 混写
  时立刻分叉。面板对此的正确答案是「没有会话」加原因，不是另一个会话的数字。
- **`agent.status.changed.sessionId` 不能直接当数据库键**。pi 报的是转录文件路径，`session_meta` 存的是文件名
  里的 id。只在自己的测试里喂数据库形态的 id，测出来全绿而现场永远空——这是真实踩过的坑，所以
  `src/host-session.test.mjs` 用的是从真机抄下来的 Windows / POSIX 路径原文。
- **日志里别只打 `slice(0, 8)`**。路径形态的 id 前 8 位是 `C:\Users`，十条日志长得一模一样，看一天也看不出
  问题。现在归一化后的 id 与原始值的尾巴一起打：`=> 01a26a57 raw=…3-205Z_01a26a57-….jsonl`。
- `events.subscribe` 只有 panel / editor 能调（worker 没有），worker 要事件得写 `contributes.events`。
  本插件不用后者：面板订阅事件、再 `plugin.request('mc.refresh')` 让 worker 重读，路径更短。
- 新增能力（这次加了 `workspace:read`）要重新批准插件：已安装的插件仍是旧 manifest 的授权集，
  `orca plugin update` 之后会再要一次 `--approve`。
- 状态栏贡献点是 `contributes.statusBarItems`（数组；orca 文档标 1.4.248 起）。动态值**没有** `orca.statusBar`
  这个成员：worker 的 `orca` 是 `PluginWorkerOrcaApi`，只有 `api / commands / events / hooks / host / panels /
  storage / settings / secrets / grantedCapabilities / log`，宿主方法一律走
  `orca.host.call('statusBar.update', { id, text, tone, tooltip, visible })`，`orca.host.has(name)` 问有没有。
  这是真实踩过的坑：`orca.statusBar?.update` 永远 undefined，状态栏一直停在 manifest 里的文案，日志也一句话没有。
- 同理 `agents.list` 不是 `orca.agents`：`orca.agents?.list?.(…)` 也是 undefined，那条兜底从来没跑过。
  `src/source.test.mjs` 现在扫 `worker/main.mjs` 里所有 `orca.<member>`，只允许上面那 11 个，这类错误不会再
  靠人眼发现。**测试假的 orca 必须只有 `host.call`/`host.has`**：之前 fake 里给了 `statusBar` 和 `agents`，
  于是单测全绿而真机全废——自证式 fixture 只能证明自己自洽。
- `statusBar.update` 的 patch 被严格校验：`text` ≤ 64、`tooltip` ≤ 256，超了整条 patch 被拒（不是截断），
  状态栏就冻在上一次的值。所以发送前按这两个上限裁剪并加 `…`。
- 面板图标只能取 `PLUGIN_PANEL_ICONS` 里的名字，没有 `brain`（`gauge` / `database` / `layers` 可用）。
- `session_meta` 有 100+ 列且含大 BLOB：禁 `select *`。
- MC 的状态栏百分比在它自己进程里还来自实时 context usage，进程外只有 `last_context_percentage`；
- 分母不是 `detected_context_limit`（本机这个会话里它是 0，provenance 还是 `unknown`）。真正的窗口在
  `last_usage_context_limit`（provider 上次响应报的，这里 750000），和 `last_context_percentage` 用的正是它；
  只看 `detected_context_limit` 会印出「198K / 0 tokens」。
- MC 把「上次折叠之后新增的 compartment」放在 `cached_m1_bytes` 的 `<new-compartments>` 块里；只数
  `cached_m0_bytes` 会漏掉这一段，会话刚压缩完时 token 条偏小。
- `estimateTokens` 计数含块自己的标签（`<session-history>…</session-history>`），所以 1400 字的块是 1410 左右
  而不是 1400，写用例时别按净字数断言。
- `project_state` 里用户档案只有一行 `project_path = '__global__'`（存档是全局的，不是按工程的）。
  按工程路径去查会查不到、误报版本 0。
- **「当前」这种标记，一行只能有一个**：`current` 由**正在显示的会话**（`status.session.sessionId`）算，不由选中的 id 或自动答案算。选中一个库里还没有行的会话时 `status.session` 是 null，列表里没有任何行带 `current`——正确，因为上面的数字不属于任何一行。折叠版里当前行的 `description` 写 `current`，且默认展开；一个列表只允许一行带这个标记。
- **会话列表两个过滤缺一不可**：`coalesce(sm.is_subagent, 0) = 0` 与
  `lower(coalesce(sm.last_observed_model_key, '')) not like '%subagent%'`（pi-subagents 写的会话 `is_subagent` 常为 0，只靠 flag 会让 100 个子代理会话冒充真实会话）以及
  `last_response_time >= now - 7 天`（最大的项目全量 806 个会话）。漏窗口 → 列表爆掉；漏子代理 → 一次压缩的十几个
  子代理会话全冒出来。真实库 MediaNexus 近 7 天 `is_subagent=0` 102 行里 100 行 `agentfacade/coder-subagent`，过滤后只剩 2 个。老 schema 按 `pragma table_info` 选变体：缺 `is_subagent` 只按模型键过滤，缺 `last_observed_model_key` 只按 flag 过滤，两者都缺不加子代理条件（列表不是空的）。
- **远端 `sessionRow` 不能只排除缓存 BLOB 就整行回传**：`session_meta` 还有 `trailing_blank_decisions`（真实库见过 907 KB）、`auto_search_hint_decisions`、`deferred_execute_state`、`memory_block_cache` 等大列；旧 helper 只丢掉 `cached_m0_bytes`/`cached_m1_bytes`，一个会话响应 713 KB / 3963 块（180 字符）撞上 15 秒超时。现在本地和远端共用 `SESSION_PAYLOAD_COLUMNS` 白名单（先算 `__m0Tokens` 再丢缓存 BLOB），响应约 31 KB / 21 行；`MC_RESP` 块大小同为 2000 字符，在 Orca 终端 tail 的 256 KiB / 2000 行、partial 4000 字符上限内。`helper-scripts.test.mjs` 大列会话用例把「不含大列 + <48 KB + 块数」钉住，`worker.test.mjs` 钉住 `mc.session` 远端成功。
- **项目身份是仓库/目录，不是工作区**：`project-identity.ts` 用 git 根提交（多条取最小 sha）→ 同仓库的 worktree、clone
  全落到 `git:<sha>`；没有可提交的根才用 `dir:` + md5(目录)。所以列表标题写的是 workspace，口径是 MC 的「项目」——
  同仓库别的 worktree 的会话出现在列表里是正常的，不是串项目。`workspace.list` 里 `hostId` 不是本机（`ssh:` /
  `runtime:`）的行给的是远端路径，本机算不了 git/dir；这种行必须走 `src/remote` 在远端算身份并读远端库，绝不能把远端路径交给本地 `identityForDirectory`，失败也不能退回本地库（见「远程工作区」）。
- **远端上传命令不能带双引号**：CLI 在本机 Windows 经 `cmd.exe` 解析一次，远端 POSIX shell 再解析一次；双引号要两套不同转义，`session.test.mjs` 直接断言上传命令里没有 `"`。helper 里 python 用 `?mode=ro`、node 用 `{ readOnly: true }`，`source.test.mjs` 按代码字面量扫描（不能只匹配注释里的 `mode=ro`）。
- **远端 workspace id 被剥掉时只认标签，不认「聚焦」本身**：面板 hint 是 `workspaceId: null` 且带 `branch`/`displayName`，只有和 `workspace.readContext` 的聚焦工作区标签完全一致才认作同一个；不一致就保持 `project-unknown`，绝不能拿本机聚焦工作区顶上。`mc.session` 也要用 `lastRemote` 记住的 host，否则懒读会跑到本地库。
- **本机 `workspace.list` 不含配对环境的工作区**：插件宿主只回答本机目录，`workspace.readContext` 却可能给出远端原始 id（`<repoId>::<远端路径>`）；只按 `workspace.list` 查会把 MediaNexus（nas-1）这类远端工作区永久判成 `project-unknown`。缺失行必须用 Orca CLI（`environment list --json` → 各环境 `worktree list --environment <id> --limit 10000 --json`）解析，`hostId` 写 `runtime:<环境 id>`（不是环境名，`session.mjs` 的 `scopeArgs` 要用它加 `--environment`），结果缓存；本地行优先，查不到保持 unknown，多环境同名同分支不算匹配。Windows 现场日志：`workspace.list` 只有本地 5 行，`workspace.readContext` 的 `cb7d4d24-…::/home/shay/projects/agentfacade` 在 nas-1 的 worktree 列表里。
- **远端会话标题不能拿本机标题顶**：本机 `agents.list` / `agent.listSessions` 只描述本机；远端工作区标题必须走远端 Orca CLI（`agent list --json` + `search --query path:<远端路径> --sort newest --limit 100 --json`）。`agent list` 的开放 tab 行有 `worktreeId`、`orcaSessionId`、`title`，但没有 provider 会话 id——只能通过 `search` hit 的 `structuredSession.sessionId` 对 `orcaSessionId` 找最新 provider 会话（或当前 event 的 `orcaSessionId`），不能按 worktree 或时间猜。`search` hit 的 `sessionId` 可能是路径形态，交给 `resolveSessionTitles` 的 `sessionIdsFor` 归一化。远端标题查询失败按 host 去重记一行日志，不拦会话列表；远端 MC 库没有标题列，查不到仍是 `Untitled session`。
- **worker `activate` 不能等首次读完成**：Orca 给 worker ready 的等待上限是 10 秒，而远端首次读要查工作区、开终端、上传 helper（现场 9.4 秒，重试后 `worker did not become ready within 10000ms`，插件被标成 `errored`，面板消失）。`activate` 只注册 handler、读 settings 后返回，首次读在后台进行，完成后才发布状态栏并开始轮询；所有读经 `readQueue` 串行避免启动读与面板请求交错；`deactivate` 后不再发布/调度，远端关闭会中止进行中的读取；远端建连前清理同工作区遗留的 `mc-reader` 终端，防止 worker 被杀后留下孤儿终端。
- **别拿 `agents.list` 的失败或答复结束一个选择**：选择是否还活着只看项目会话列表；列表读取失败（缺
  `session_projects` 表、锁库）时 `projectRead.ok` 可能还是 true 但 `errors` 非空——两个都要查，删掉
  `errors.length === 0` 闸门会当场误清（用例「a project read that fails keeps the pick…」）。
- **没有项目不等于空项目**：算不出项目（`projectPath === null`）或列表读失败时返回 `sessions: null`，面板不画列表；
  返回 `{ rows: [] }` 会让面板写「No sessions recorded for this project in that window」，把「不知道」说成「没有」。
- **`workspace.readContext` 每次读都调**，不只是面板没 workspaceId 时：它是发现「聚焦工作区换了」的唯一信号
  （`workspace.changed` 可能没到，或原始 workspaceId 被 Orca 从帧里剥成 null）。worker 记住上次聚焦工作区
  `followedWorkspaceId`；它变了且面板本来跟着旧工作区（`hint.workspaceId` 为 null 或等于旧聚焦 id）时，丢弃旧工作区、
  事件会话、Orca id、旧终端和 id-less 在内存选择，并在快照带 `workspaceReset` 让面板清掉本地旧 hint；并排打开且被
  明确钉在另一个 workspace id 的面板不跟随。项目目录仍只用当前工作区 id 在 `workspace.list` 精确匹配本机行，
  `null` / 空 id / 失败 / 不匹配 / 非本机都保持 `projectPath === null`，绝不取列表第一行或别的工作区；没有会话也照常
  读项目共享块（不依赖 `readStatus`）。fake 的 `agents.list` 之外包含真实宿主方法 `workspace.readContext`，缺省返回 null。
- **远程/无法解析的 workspace 不能借用本机聚焦工作区**：Orca 对远程工作区会剥掉原始 `workspaceId`（帧里是
  `null`），终端列表也可能为空。旧逻辑把「`workspaceId: null`」当成「面板还不知道自己是谁」：`focusedAgent` 用聚焦
  工作区列表顶上、`panelFollowsFocus` 又把本机 focus 移动当成切项目，结果 MediaNexus（nas-1）的面板被本机 research
  的活跃 pi session 劫持成 `git:d79ad641…` 项目。现在 `panelKnowsOwnWorkspace` 区分「收到过工作区报告（即使
  `workspaceId: null`、终端为空）」与「从未收到报告」：前者保持 `project-unknown`、不调聚焦 `agents.list`（除非终端能
  证明是同一工作区）、`panelFollowsFocus` 为 false（focus 移动不 adoption）、不把事件 session 当自己的（面板侧
  `knowsItself` 也把已报告但无终端的工作区算作知道自己，scope unknown 时只发 `sessionId: null`）。只有面板从未报告
  工作区时，才允许用聚焦工作区回退解析项目。
- **切项目不能只信 `workspace.changed` 的形状，也不能按 terminal diff 去重**：切到另一项目时帧里可能没有
  `workspaceId`（原始 id 嵌路径被剥成 null），或新报告长得和旧报告一样。旧代码按 `workspaceId`/terminal 相等跳过重读，
  面板就永久停在旧项目。每次 `workspace.changed` 都要重读并显式发 `workspaceId: null` / `sessionId: null`；`noteHint`
  要区分「key 缺失 = 没消息」和「`workspaceId: null` = 清空旧工作区」，旧写法 `askedWorkspace ?? hint.workspaceId`
  会把 null 当没消息。即便宿主一条 `workspace.changed` 都没发，每轮 `workspace.readContext` 发现聚焦工作区移动时，
  worker 自己丢旧工作区/事件会话/id-less 选择，并用快照的 `workspaceReset` 清掉面板本地旧 hint 与待发的 trailing 刷新。
- **会话项绝不拿 short id 当标题**：标题只能来自 Orca（开放 tab 的 `agents.list.title`，否则 `agent.listSessions` 的历史标题），两处都没有就写 `Untitled session`（描述加 `tab name unavailable`）。用 id 当标题会让「同一 tag 名没取到」看起来像正常名字；`session-titles.test.mjs` 和 `sessions.test.mjs` 各钉一遍。`agent.listSessions` 失败只降级成无标题，不拦列表，同一错误由 `hostCall` 去重用一行日志，授权后恢复。`history:read` 是 Host API 1.9（orca 1.4.259），因此 manifest 的 `engines.orca` 下限从 1.4.248 提到 1.4.259，老安装更新后需重新批准权限。
- **折叠与选择是两回事**：`Collapsible` 的 `onChange` 只负责展开/收起；打开**非当前**会话的折叠项才触发 `mc.select` + `mc.session`（保留原来的「点会话切换」语义），打开/收起当前会话不选择，收起历史会话也不重选或重读。折叠状态存 `expandedSessions` 的按会话 map，写的时候必须展开旧 map（覆盖成 `{ [key]: open }` 会让别的折叠项状态丢失；变异已验证变红）。`mc.session` 是只读显示请求：不调用 `choose`、不替换面板快照，返回视图不带项目共享行；在 `mc.session` 里偷偷选择会让「读过一次之后 refresh」用例变红。
- **项目/全局块必须与会话读彻底分开**：项目块来自 `readProjectStatus(dbPath, projectPath)`，全局块来自 `readGlobalStatus(dbPath)`，都不依赖 `readStatus` 的会话行。worker 即使 `session === null` 也照常读这两块；`projectPath === null` 时项目块写 `project-unknown` 明确原因，项目读失败写 `project-read-failed`；`render-panel.mjs` 走同样的三读，不能只在有会话时传项目。`mc.session` 的 `buildSessionDetail` 不带 `project`/`global` 行；把共享块塞进会话折叠项会在面板出现重复的 `Memories active`。
- **会话私有读不许夹带项目/全局字段**：`readStatus` 只查 `session_meta` + 会话私有表；`counts` 里出现 `memories` / `smartNotes` / `dream` / `profileVersion` 就是把作用域混在一起（用例断言 `'memories' in counts === false` 等）。会话视图的 `Memories` / `User Profile` 是 `cached_m0_bytes` 的 token 桶，不是项目/全局总数。
- **Dreamer 只认 `task_schedule_state`，不认退役的 `dream_runs`**：`last_run_at` 取最大值，`failed` 与 `skipped` 都要求 `last_error` 非空；`dream_runs` 的 fixture 故意留一条更新的旧日志，读回它就会让项目用例变红。`Dreamer backlog` 是运行时闸门计算，DB-only 读取保持 `—`。
- **全局配置代次不属于会话**：`Config` 行只说明 `magic-context.jsonc` 能否读取（`loaded` / `missing` / `unreadable`），不显示运行时 `generation`，也不要放回会话折叠项；`User Profile active/version` 来自 `user_memories` 与 `project_state.__global__`，不在会话 `view` 里。
- **项目共享行与单会话行的归属别混**：`Memory` 的 `Injected` 是会话自己的；`Memories active` / `Smart notes ready` / `Project docs` / `Primers active` / `Dreamer last run` 是项目级的；`User Profile active/version` / `Config` / `Dreamer blocked` 是全局/用户级的。把项目级数据画到会话折叠项里，或把单会话行画到 7 天列表外，都会破坏「折叠项=单个会话、底部=项目共享、顶部=全局」的归属。
- **测试里别自己拼路径**。`resolveDbPath` 用 `join()`，用例的期望值却写成 `` `${home}/${rel}` ``：Linux 上两边
  都是 `/`，全绿；Windows 上实现给反斜杠、期望给正斜杠，必挂。规则：期望值用**和实现同一个函数**算
  （`join(home, DB_RELATIVE_PATH)`），再补一条「`home` 带尾分隔符时不得出现 `//`」——后者在 POSIX 上也有牙齿，
  能抓住「手写拼接」这种退化。
- **插件树里不能有裸包依赖，连 devDependency 也不行**。Orca 加载插件没有打包器：除 `orca`、`node:` 内置、
  相对路径之外的 import 一律被拒（`plugins load without a bundler`），而插件自己的测试也在同一套规则下跑。
  这一条最早咬的是面板转译：`.tsx` 面板要 esbuild，仓库里装着 `node_modules` 时 97 例全绿，一旦装到别人机器上
  `orca plugin test` 整个红掉。现在面板是纯 ESM + `orca` 的 `h()`，`src/source.test.mjs` 静态扫一遍全树把这条
  规则钉住。
- **面板 frame 里不能 import `node:` 内置，哪怕无打包器规则允许**。Orca 的 frame CSP 是 `script-src 'self'`，
  `import { createHash } from 'node:crypto'` 会被拦成 `blocked script-src-elem node::`，Node 测试和
  `orca plugin check`（它们都在 Node 里跑）全绿也发现不了，只有真宿主面板加载时才炸。面板可达模块（`panel.mjs` →
  `orca-ids.mjs` / `event-scope.mjs`）一律用纯 JS（如 `orca-ids.mjs` 里的 SHA-256）；需要 Node 能力就留在 worker 或
  `src/mc/`。`src/source.test.mjs` 的 frame 可达图扫描会拦住这类回归。
- 顺带：`node_modules` 本身在插件目录里只对**开发目录**无害（orca 发现开发目录时按 `DEV_FOLDER_SKIPPED_DIRECTORIES`
  跳过它，`validate` 也过），但 `inspect` 按安装产物哈希整棵树，遇到 pnpm 的 symlink 就报
  `symlink not allowed in plugin content`。零依赖之后这个坑不会再出现，`.gitignore` 里那条留着无妨。
- 面板回答里不能有 `undefined`：orca 用 `z.json()` 校验，`note: undefined` 会让整个回答变成
  `answered with a non-JSON value`。`buildSnapshot` 结尾统一过 `withoutUndefined()`。
- **远端 focused 会话不是「最新一行」**：`agent list --json` 的开放 tab 行有 `orcaSessionId`/`title`/`state`，通常没有 provider `sessionId`；必须先用同一 worktree 的 `search` 索引把 `orcaSessionId` 映射到 provider 会话（或当前事件 id）。真实 pi 的 search hit 没有 `structuredSession`，所以映射还要在目标 worktree 的 `agent list` 行上补 fallback：优先同工作区（hit `cwd` 精确等于 workspace path）的 `updatedAt` 毫秒精确匹配；精确命中为空时接受同秒唯一匹配（两层记录可能差几十毫秒），其次同工作区唯一精确 title；`done` 行也要进候选池。禁止按全局最新、模糊时间或跨 worktree 标题猜；匹配歧义就保持未映射。再按 `working`/`blocked`/`waiting` 优先、同类 `stateStartedAt`（否则 `updatedAt`）最新选一个。其他 worktree 的行即使更活跃也不能借用。没有远端候选时会话列表非空写 `No active session`，列表为空才写 `No session identified`。优先级仍是 `picked` > 可信事件 > 本工作区/聚焦列表 > 远端 focused，别让远端兜底顶掉面板事件或选中。
- **provenance 的 host 不能直接印 `runtime:` UUID**：真实 nas-1 的 `hostId` 是 `runtime:94479a73…`，用户要看的是环境名 `nas-1`。workspace-lookup 的行已经带 `environmentName`（来自 `environment list --json`），优先用它；只有没有行时才从 `runtime:` / `ssh:` id 解码。本机写 `Local host`，解析不了的 workspace 写 `Unresolved workspace (not on this host)`；远端读失败也必须保留 provenance 与错误，不画本地数据。
- **`Open log` 要按当前工作区选终端和命令**：本地用 `tmpdir()`，远端用 helper 返回的远端 `tempfile.gettempdir()`（不能把本机路径拼给远端）；路径含反斜杠或盘符时用 `win32.join` + PowerShell `Get-Content -Tail 200 -Wait`，否则 `posix.join` + `tail -n 200 -f`。`terminal.create` 需要 manifest 的 `terminal:send` 权限，已安装副本要重新批准；终端打不开或没有 workspaceId 时返回可直接复制的命令，不要静默失败。日志路径照 MC `data-path.ts`：`<tmp>/<harness>/magic-context/magic-context.log`。
- **项目共享行要照 MC 口径，不要凭名字编数**：重要度直方图只算 `status='active'`（`memory-diagnostics.ts`）；活跃记忆/分类按 active+permanent 且未过期；`Primers` stale 判据包含 `answer is null/空`、`answer_refreshed_at is null`、`last_observed_at > answer_refreshed_at`；`classify-memories` 的 pending 只在 live 记忆 ≥ `MIN_POOL_TO_CLASSIFY`（10）时计数；无法从库里算出的任务（verify-broad/curate/compress-cues/retrospective/maintain-docs/review-user-memories）保持 `null`，面板写 `—`，不猜。`Memory` 的注入行明确写 `Memory injected (this session)`，它是 `session_meta.memory_block_count`，不是项目总数。
- **告警的 `Open log` 按钮是面板动作，不是静态文案**：`warningBlock` 必须调用 `mc.openLog` 并把 `answer.ok === false` 的 `answer.error`（含命令）显示出来；只画路径/命令不触发请求的测试会绿但按钮是死的。
