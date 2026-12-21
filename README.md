# orca-magic-context

orca 插件：右栏面板 + 状态栏项，显示本机 [magic-context](https://github.com/cortexkit/magic-context)（下称 MC）的状态。

状态栏显示一行，和 MC 在 pi 底栏显示的同格式：

```
mc: 120.5K (16%) · idle
```

`idle` / `historian` / `⚠ historian failed` 是 historian 的状态。点开右栏面板能看到 MC 侧栏那一整套板块：

面板正文就是 MC 自己 `/ctx-status` 的那一屏：同样的标题、同样的行、同样的顺序和数字格式，所以两边
不会对不上。面板按会话折叠：每个会话一项，标题用 Orca 的 tab 名（历史会话用 Orca 的历史记录补，取不到写
`Untitled session`，不拿 id 当标题），当前会话默认展开。每个折叠项只放这个会话自己的状态；底部 `Project shared (all sessions)` 是项目共享信息，始终只画一次，没有识别出会话时也照样显示；`Global / user · all projects` 是全局/用户信息，单独一块，不塞进任何会话或项目。

| 位置 | 里面有什么 |
| --- | --- |
| 头部 | 标题和写这份数据的 MC 版本（`v0.49.132` 这种） |
| 标题行 | `占用% / 阈值%`，右边是 `输入 token / 窗口 token` |
| 窗口行 | `160.1k / 750k usable · window 1m · 250k output reserve`（MC 模型目录里有这个模型才有） |
| token 条 | System / Docs / Compartments / Memories / User Profile / Conversation / Tool Calls / Tool Defs 各占多少 |
| Tags | active（含字节数）/ dropped / total |
| Reductions | 执行阈值、上次 reduce 的锚点 |
| Pending Queue | 待执行操作数、compaction marker 是否健康 |
| Context Details | 受保护 tag 数、是否子代理、分母、窗口来源 |
| Cache TTL | 配置的 TTL、上次响应时间、剩余时间、自动执行的阈值 |
| History Compression | history 块大小、预算与占用比 |
| Memory | 注入到记忆块里的条数（`Memory injected (this session)`） |

以上都是**单个会话**自己的状态，画在对应会话的折叠项里。下面这些是**项目共享**的信息，画在面板底部 `Project shared (all sessions) · Magic Context` 一块，只出现一次，没有识别出会话时也照常显示：`Project`、`Memories active`、`Memory categories`、`Memory importance`、`Smart notes ready`、`Smart notes pending`、`Project docs`、`Primers active`、`Primers last observed`、`Dreamer last run` 和失败/跳过/不支持任务、`Dreamer backlog`、`Project state`、`Embedding model`、`Embedding coverage`。

全局/用户信息画在顶部的 `Global / user · all projects` 一块，既不属于某个会话也不属于某个项目：`User Profile active`、`User Profile version`、`Config`（配置能读 / 没配 / 读不了），以及 `Dreamer blocked`（有维护任务 tick 阻塞时）。
图里那种「A background maintenance task keeps failing on its schedule」的告警也会照原样出现在底部的项目共享块里，下面附上失败任务与 `last_error` 摘要，并带一个 `Open log` 按钮：点击后在面板当前工作区（本地或远端）开一个后台终端，执行 `tail -n 200 -f "<日志路径>"`（Windows 用 PowerShell `Get-Content -Tail 200 -Wait`）。终端打不开时面板显示可直接复制的命令；日志路径是 `<tmp>/<harness>/magic-context/magic-context.log`（远端用远端 helper 返回的 tmpdir）。


读不到的项显示 `—`（比如 MC 还没记过 context 窗口大小），不会用 0 冒充；是哪一项读不到，去
`orca plugin logs local.magic-context` 看 `mc: read failed — <字段>: <原因>`。个别字段读不到不影响其他板块。

MC 有两项数字只在它自己的进程里存在，写不进数据库，所以面板这两行是 `—`：`Context Details` 的
**Protected tags**（受保护的是哪些 tag，由运行中的 transform 决定）和 **Hygiene**（tail hygiene
基线是内存里的扫描结果）。面板不显示 MC 运行时的配置代次；全局块里的 `Config` 行只说明配置文件能否读取。

面板读的是 MC 自己的数据库，只读：不写、不 checkpoint、不 vacuum，不联网，也不显示记忆和笔记的正文。

## 安装

插件要装在**跑 orca 的那台电脑**上，读那台电脑上的 `~/.local/share/cortexkit/magic-context/context.db`。

### 方式一：开发文件夹（还没发布也能装）

先把仓库克隆到目标机器：

```bash
git clone git@github.com:yxlimo/orca-magic-context.git
cd orca-magic-context
```

然后二选一。

**在 orca 界面里**

1. Settings → Plugins → **Turn on plugins**；
2. **Development folders…** → 添加这个目录；
3. 看一遍它要的权限，**Enable**。没启用之前什么都不会跑。

**用命令行**（在克隆下来的目录里跑）

```bash
orca plugin dev load .
# 带代码的插件会先失败一次，打印 approval_required 和要授予什么；把它给的指纹填进去重跑：
orca plugin dev load . --approve ap1-…
```

日志和卸载：

```bash
orca plugin logs local.magic-context
orca plugin dev unload .
```

### 方式二：从 Git 仓库安装

orca 会从 GitHub 拉取（那台机器上要用它自己的 Git 凭证能读到仓库；私有库要先登录
`gh auth setup-git` 或配好 SSH key）。

```bash
# 装最新版本 tag（没有 tag 就装默认分支），并固定到确切 commit
orca plugin install yxlimo/orca-magic-context

# 首次会因 approval_required 停下，按提示重跑（指纹要照抄它打印的那个）：
orca plugin install yxlimo/orca-magic-context --approve ap1-…

# 装指定 tag（仓库目前还没有 tag；打了之后可用这种写法固定版本）
# orca plugin install yxlimo/orca-magic-context@v0.1.0
# 之后更新
orca plugin update yxlimo/orca-magic-context
```

### 装完之后

- 状态栏会多出一项 `mc: …`；如果 MC 从没在这台机器跑过，它是 `mc: -- (--) · no session`。
- 数据库不在默认位置时，在插件设置里填 `dbPath`。
- 想看它读到什么：`orca plugin inspect .`、`orca plugin logs local.magic-context`。

**更新插件之后，把面板标签关掉再打开一次。** 已经打开的面板是一个还活着的旧 frame，插件换了它不一定跟着换，
表现是面板报 `Failed to fetch dynamically imported module: orca-plugin-frame://…/panel.mjs` 或者干脆空白。
这是 Orca 那边的 frame 生命周期，不是面板渲染的问题；关掉标签重开就会拿到新代码。

### 插件 worker 跑在哪

worker（读数据库的那部分）跑在**装插件的 orca 插件宿主**上；面板只是那个宿主画给你的界面。
所以 `orca --environment` / 配对码连到远端 server 时，若插件装在远端，面板在你面前、worker 在远端：
`dbPath`、`agent:read`、状态栏数字和日志都是远端那台的；数据库不在远端默认位置时，要在**远端**的插件设置填 `dbPath`，不是本地的。

### 远程工作区（别的 host 上的目录）

本地装的插件也能读别的 host 上的工作区（`workspace.list` 的 `hostId` 是 `ssh:…` / `runtime:…` 等非 `local`）：

- 数据库留在远端。worker 用 orca CLI 在远端工作区开一个标题为 `mc-reader` 的终端，把只读 helper
  （优先 `python3`/`python`，否则 `node`）分块上传后执行与本地同一套查询计划，只回传面板要的行和计数，
  不下载数据库文件；worker 停用或终端失效重建时关掉这个终端；首次建连前也会关闭同一工作区遗留的 `mc-reader` 终端。
- 远端读取固定用远端 home 下的默认路径 `~/.local/share/cortexkit/magic-context/context.db`，本地 `dbPath` 设置不传给远端。
- 会话列表（远端项目最近 7 天、非子代理；`is_subagent` 或模型键含 `subagent` 都排除）、项目共享块、全局/用户块（口径是**远端那台**的 `context.db`）、
  状态栏、轮询和切项目都走远端读；远端读失败时面板写 `project-read-failed` 并带上远端错误，**不会**退回读本地库。
- 远端只回传面板需要的行：`session_meta` 的行按 `SESSION_PAYLOAD_COLUMNS` 白名单输出（只算 `__m0Tokens`，不带 `cached_m0_bytes`/`cached_m1_bytes`，也不带 `trailing_blank_decisions`、`auto_search_hint_decisions`、`deferred_execute_state`、`memory_block_cache` 等大列）；`MC_RESP` 每块 2000 字符（终端 tail 上限 256 KiB / 2000 行，单行未完成缓冲 4000 字符）。实测 907 KB `trailing_blank_decisions` 的会话响应约 31 KB / 21 行。
- 远端工作区的原始 id 可能被 Orca 从面板事件里剥成 `null`：worker 用面板报告的分支名和显示名与
  `workspace.readContext` 的聚焦工作区匹配来认出它；标签不匹配就保持 `project-unknown`，不借用本机聚焦工作区。
- 本机插件宿主的 `workspace.list` 只列本机目录，配对环境（`runtime:<id>`）的工作区常常不在里面：这时 worker 用 Orca CLI
  `environment list --json` 和每个环境的 `worktree list --environment <id> --limit 10000 --json` 找到对应工作区（先按
  `workspace.readContext` 的 id，其次按 `branch`/`displayName`，只在唯一匹配时采用），用 `runtime:<环境 id>` 作为 host 交给远端读；
  结果缓存 60 秒。`workspace.list` 有行时照旧优先、不查 CLI；查不到保持 `project-unknown`，不借用别的工作区。
- 远端会话标题用远端 Orca 的 `orca agent list --json`（开放 tab 的标题 + `orcaSessionId`）和
  `orca search --query path:<远端工作区> --sort newest --limit 100 --json`（远端会话索引，含历史会话标题）：
  开放 tab 的标题只通过索引里 `structuredSession.sessionId` 链接到对应的 provider 会话，或面板事件带下来的
  当前 `orcaSessionId`（仅 `from=event` 时），绝不拿本机 `agents.list` / `agent.listSessions` 的标题充数。
  远端标题查询按 host + 工作区缓存（成功 60 秒、失败 30 秒），失败只记一行日志；远端 Orca 也查不到标题
  （未进索引、CLI/索引不可用）时才写 `Untitled session`；Windows 现场远端索引只覆盖少数命中（`open=20 indexed=4`），其余历史会话因此仍是 `Untitled session`。
- 面板没有工作区 id 时，远端选择只在本次运行内有效（不写 `storage:own`）。
- 远端工作区的当前会话在没有本机 `agents.list` 结果时，用远端 Orca CLI 的 `agent list --json` 开放 tab（按 worktree 过滤）选出：provider 会话先按当前事件 id、索引 `structuredSession.sessionId`、行内 `providerSessionId` 映射；pi 的 search hit 没有 `structuredSession` 时，按同工作区（hit `cwd` 精确匹配）的 `updatedAt` 毫秒精确匹配（ISO 字符串自动换算；无精确命中时接受同秒唯一命中，容忍两层记录的几十毫秒差），或唯一精确标题作次级兜底，歧义/跨工作区/agent 不符一律不猜。优先 `working` / `blocked` / `waiting`，同类取最新 `stateStartedAt`（否则 `updatedAt`），`done` 也进入候选池；`picked` 与可信事件仍压过它。没有任何远端候选时，会话列表非空写 `No active session`，列表为空才写 `No session identified`。选中的远端会话在快照里 `sessionSource: 'remote'`，其 `orcaSessionId` 也显示在头部；其他工作区的 agent 不借用。
- 面板显示数据来源（provenance）：头部一行 `Host: ... · Workspace: ... · Branch: ... · Path: ...`，会话列表卡、项目共享卡、全局卡也各自带同样的说明；每个会话折叠项正文写 `Host: ... · title: ...`。本机写 `Local host`；远端优先用环境名（例如 `nas-1`，来自 workspace 解析行，不用 `runtime:` 的 UUID），本机无法解析的 workspace 写 `Unresolved workspace (not on this host)`。
- 远端读取失败时面板保留 provenance 并写明远端错误，不画本地数据；项目共享块的告警 `Open log` 按钮在远端用远端工作区 id 开终端（`mc.openLog` 按最近一次读的 host/workspace 选路），失败时同样给出命令。
- worker 激活只注册 handler、读设置后立即返回（不等首次读取），避免 Orca 10 秒 worker-ready 超时；首次读取（包括远端工作区解析、开终端、上传 helper）在后台启动，完成后再发布状态栏并开始轮询。所有读取串行排队；`deactivate` 后停止发布与调度，远端 `closeAll` 中止进行中的读取并关闭终端。

日志仍在插件 worker 那台：`orca plugin logs local.magic-context`，每轮读会打 `read startup|poll|mc.snapshot|mc.refresh — …`、
`mc: remote <host> reader ready (python|node, terminal …)`、远端失败和字段错误（去重）。

## 设置

| key | 默认 | 说明 |
| --- | --- | --- |
| `statusBar` | `true` | 是否显示状态栏项。关掉且没有面板打开时，插件完全停止读库。 |
| `pollSeconds` | `5` | 刷新间隔。 |
| `dbPath` | 空 | 留空用 `~/.local/share/cortexkit/magic-context/context.db`。 |

权限：`settings:own`、`agent:read`、`workspace:read`、`storage:own`、`history:read`、`terminal:send`（`Open log` 用 `terminal.create`；新增权限后已安装副本需要重新批准）。

- `workspace:read` 用来接收「工作区变了」事件（切换项目、开新终端），查 `workspace.list` 拿到工作区目录，并在每次读时问
  `workspace.readContext` 当前聚焦工作区：这样即使 `workspace.changed` 没到、或原始 workspaceId 被 Orca 从帧里剥掉，
  也能发现切了项目。每次 `workspace.changed` 都按工作区报告重读，并显式发 `workspaceId: null` / `sessionId: null`
  清掉旧工作区和旧事件会话。会话列表按这个目录在 Magic Context 里的项目列（见下面「会话列表」）；面板不知道自己的
  workspace id 时（例如 `workspace.changed` 报来 `workspaceId: null` 且没有本机终端），worker 先看 `workspace.list` 里这个 id 是否属于别的 host（`ssh:` / `runtime:`）：是就用远端只读 helper 读那台的库；如果原始 id 被剥掉、连 id 都没有，就用面板报告的分支名/显示名和聚焦工作区匹配，匹配上才算同一个工作区，匹配不上保持 `project-unknown`，不跟随本机聚焦工作区、也不借用别的 workspace 的活跃 session。只有面板还没收到任何工作区报告时，worker 才用 `workspace.readContext` 的聚焦工作区 id 回退解析项目；这个 id 在 `workspace.list` 里找不到本机行时，再用 Orca CLI 查配对环境的工作区（见「远程工作区」），查不到仍保持 `project-unknown`。
- `agent:read` 用来问 orca 某个工作区里有哪些 agent，只决定没有列表选择时的自动答案（事件 > 本工作区 > 聚焦工作区）。面板点名工作区时只问本工作区；面板未报告工作区，或聚焦工作区与面板的终端/工作区 id 吻合时才多问一次聚焦工作区，都是本地调用，不读库。
- `history:read` 用来调 `agent.listSessions` 给项目里的历史会话补标题（Host API 1.9，需 orca 1.4.259 起）；
  被拒绝时列表仍然显示，只是没标题的会话写成 `Untitled session`。
- `storage:own` 只存一样东西：每个工作区你选中的会话（见下面「会话列表」）。没有这个授权时选择只在本次运行
  内有效，日志会说明。

面板显示的是**你正看着的那个 agent 的**状态：会话只来自 orca 指认的 id，或者你在会话列表里点的那一个。
指认不到时面板显示「没有活动会话」并说明原因：会话列表非空写 `No active session`，列表为空写 `No session identified`，会话未写入库写 `Magic Context has no row for this session`。**不会**退而显示「最近写入的会话」——那是另一场对话的数字。这条是刻意的：宁可空着，也不显示不属于你的数据。

面板标题下面那行写着它显示的是哪个会话，两套 id 都带标签，因为这两套长得像、答的是两个问题：

```
MC 01a26e10 · pi · Orca 2d3f7393
MC 01a26e10 · pi · Orca —
```

`MC` 是 Magic Context 自己的会话键（它的库和它自己的 TUI 用它）；`Orca` 是 Orca 那边的会话 id，就是你从 orca 的
tab 引用里复制到的 `structured-agent-session-2d3f7393-…` 里那段。`Orca —` 不是缺数据待补：**这个 id 只随 agent
事件（`paneKey`）来，而 `agents.list` 的行走不带给它**，所以会话来自列表时没有可显示的值——面板宁可写破折号，也不
从 pid、路径或转录文件名里猜。你手动选中的会话同理：选中期间 live agent 的事件仍会带着它自己的 Orca id 到达，那
不属于你选中的那场对话，面板写 `Orca —`。有这一行，才能分清「这个会话还没有数据」和「显示的是另一场对话」。

问 orca「这个工作区有哪些 agent」时会问两次：一次带面板自己的工作区 id，一次不带（不带就是「当前聚焦的工作区」）。
**面板工作区能被 orca 认出来时用它**，两个工作区并排打开时不会串；**认不出来时（`selector_not_found`）才用聚焦
那份**，这时那行会多写一句 `· from the focused agent`，因为 id 不是 orca 为这个面板指认的。日志把两次答复都
打出来，并标出最后用了哪一份：

```
mc: workspace folder:a74526bd term=0 => 01a26e10 orca=- from=focused context=selector_not_found focused=2/1/1 project=git:… sessions=6/6
```

还有一条：面板不知道自己的 pane（`term=0`）时，它分辨不出一个 agent 事件来自哪个工作区。这种时候事件不再
覆盖已经解析出来的会话——否则另一个工作区的 agent 动一下就会把面板换走（现场就是这样：4 秒后被别的会话顶掉）。

orca 给的那条 id 与库里的键不总是同一个形态：pi 报的是会话转录文件的路径（`…\2026-12-12T13-00-32-205Z_01a26a57-….jsonl`），
库里存的是文件名里那段 id。插件会把它归一化再查（取最后一段、去扩展名、取 uuid / 时间戳之后那段），
原始值也留作候选。所以「路径形态的 sessionId」不影响显示，日志里会连同两种形态一起打出来。

面板不是静态的：agent 每走一步都会重读一次库（400 ms 内合并，不会一个 token 一次请求）；切项目、开新终端也会
立刻重读。默认再叠一层 5 秒轮询兜底。

### 会话列表：每个会话一个可折叠项

orca 的插件 API **答不出「你正看着哪个会话」**（issue stablyai/orca#55425）。面板不猜：它按**面板所在工作区的目录**算出 Magic Context 的项目（有 git 用根提交 `git:<sha>`，否则目录哈希 `dir:<…>`），把该项目**最近 7 天、非子代理**（`is_subagent` 或模型键含 `subagent`）的会话列在 `Sessions in this workspace · last 7 days` 下面。每个会话是一个独立的可折叠项，标题是 Orca 的 tab 名：打开的 tab 取 `agents.list` 的 `title`，已经关掉的旧会话用 `agent.listSessions` 的历史标题补；两处都拿不到就写 `Untitled session`（描述里带 `tab name unavailable`），**不会拿短 id 当标题**。每项下面一行写 `current · pi · just now`，当前显示的会话带 `current`，该折叠项默认展开；`and N more in this window` 表示还有多少行没画。别的 harness 写进同一个项目的会话（如 opencode）也在列表里；同仓库的 worktree / clone 共享根提交，所以也共享列表。

点开**另一个**会话的折叠项就是切换：它展开并选中那个会话（`mc.select`），同时懒读一份该会话自己的状态（`mc.session`，只画该会话的板块，不重复项目共享信息）。折叠当前会话只是收起，不改变选择。折叠状态按会话各自记，重启后不保留。选中压过自动规则，也压过别的 agent 的事件；选中的会话离开项目的近 7 天列表（或换了项目）时自动回到自动答案。选中状态按**工作区**记住（重启 orca 后还在），点列表上方的 `Follow live conversation` 回到自动答案。工作区目录算不出来（远端工作区）时改用当前会话自己的项目绑定；连这个都没有就不显示列表，而不是假装项目是空的。

**项目共享的 MC 信息**（项目、Memories active、记忆分类与重要度分布、Smart notes ready/pending、Project docs、Primers active/last observed、Dreamer 最近运行与失败/跳过/不支持任务及 backlog、Project state、Embedding model/coverage）在面板底部 `Project shared (all sessions) · Magic Context` 一块，只画一次，不在每个会话项里重复；即使当前没有识别出会话（`No session identified`）或当前会话不在列表里，只要项目算得出来，这块仍然显示；面板还不知道自己的工作区 id 时，worker 会用 `workspace.readContext` 返回的聚焦工作区 id 去 `workspace.list` 找本机目录并算项目，拿不到（无聚焦工作区、无 id、无匹配行或非本机）就保持 `project-unknown`，不会借用列表里别的工作区。项目算不出来（`project-unknown`）或项目读取失败时，这块明确写出原因，不会假装成空项目。全局/用户信息（`User Profile active`、`User Profile version`、`Config`，以及 `Dreamer blocked`）在顶部 `Global / user · all projects` 独立一块，不随会话或项目折叠。当前会话不在列表里（或列表为空）时，它的状态单独画在 `Current session` 折叠项里，不会和列表行混在一起。

代价说在前头：超过 7 天没响应的会话不在列表里，点不进。
## 支持的版本

manifest 声明 `engines.orca: ">=1.4.259"`。这个下限来自 orca 文档与源码的版本列：

| 用到的东西 | 文档要求 |
| --- | --- |
| `execution: "trusted-worker"` | 1.4.245 |
| 面板 `ui: "components"`（entry 是 `.mjs`，不需要 orca 转译） | 1.4.246 |
| `contributes.statusBarItems` + `statusBar.update` | 1.4.248 |
| `workspace.changed` / `workspace.readContext` | 1.0 |
| `agents.list({ workspaceId })`（按面板所在工作区选会话） | host API 1.10；更早的宿主退回「聚焦工作区」 |
| `history:read` / `agent.listSessions`（历史会话标题） | host API 1.9；`PLUGIN_HOST_API_1_9_SINCE` 声明 1.4.259 |

低版本 orca 会因为 manifest 里这些字段拒绝加载。**实际只在 orca 1.4.295（Linux x64，自带 Node v24.22.3）
跑过 233/233 测试与真实库渲染；1.4.308（Windows）此前复核过 `f2e4590`：154/154、面板 shot `errors=[]`、真实库 `render-panel` 无 session 时项目共享块照常显示，代码核对 `workspace.changed` 全量处理、`readContext` 每轮跟随 focus 移动、`workspaceReset` 回传及旧 picked 清理路径均在；`workspace - term=-` 时真实日志出现 `project=git:d79ad64169d7aaefc438(workspace)`，聚焦工作区回退生效。本轮新增远端会话标题（远端 Orca `agent list` + `search` 索引，本地 212/212，真实本机 CLI 输出已核对）并复核 `f8bdf23`：Windows 1.4.308 远端 MediaNexus `mc.snapshot` `project=git:f54f39d0…`、rows 20，开放 tab「MN 管理者」`titleSource=history` 映射成功，日志 `remote session titles runtime:94479a73… — open=20 indexed=4`；其余历史会话因远端 Orca 搜索索引仅覆盖少数命中仍为 `Untitled session`（已知边界），无新增问题。本轮修复 worker ready 超时（首次远端读取移到后台、并发读串行、停用中止、同工作区遗留 `mc-reader` 终端清理），本地 212/212，Windows 1.4.308 复核（f7aa833）：worker 自动恢复 `running`（trusted-worker），异步首读日志 `12:22:53 project=git:f54f39d0… sessions=20/102`、`12:22:54 startup read complete`，panel shot `errors=[]`、`pendingRequests=0`，面板与状态栏恢复。本轮过滤 pi-subagents 会话（`is_subagent` 或 `last_observed_model_key` 含 `subagent`）并裁掉远端 `session_meta` 大列/加大 `MC_RESP` 分块：本地 217/217，真实库 MediaNexus 近 7 天 102 行（100 个 `coder-subagent`）过滤后剩 2 个真实会话；真实库 907 KB `trailing_blank_decisions` 的会话经 python/node helper 响应 30,955 字节 / 21 行（不含大列）；Windows 1.4.308 复核（1a0e4b9）：MediaNexus 远端 snapshot 会话 20 条（含 18 条 `coder-subagent`）降到 2 条真实会话，两条 title 均解析成功（01a277dc「MN 管理者」、01a255da「跑通 media-nexus」），missing=0；`mc.session` 对 01a277dc 1.7s 成功返回 7 个 sections，不再超时，响应已瘦身，无新增问题。本轮 NAS-1 六项反馈（远端 focused session、面板视觉分层、`Memory injected (this session)` 标签、项目共享信息补齐、`Open log`、远端隔离与 provenance）：本地 228/228、`orca plugin validate/inspect` 通过、真实库渲染 0 失败读，Windows 1.4.308 复核通过（f4f9671）：NAS-1 MediaNexus 面板显示远端 focused 会话、`Host: Remote host nas-1` provenance、项目共享补齐行、`Open log` 按钮，6 项全部通过，无新增问题。本轮补远端 done chat 映射（pi search hit 无 `structuredSession` 时按同工作区 `updatedAt` 精确毫秒/同秒唯一或唯一标题兜底，歧义不猜）并把会话列表非空且无当前 agent 的文案改为 `No active session`：本地 233/233；Windows 1.4.308 复核通过（5d51e03）：NAS-1 MediaNexus `mc.snapshot` `ok=true`，`session=01a277dc`（MN 管理者）`current=true`，`sessionSource=remote`，`orcaSessionId=15629e59…`，`titles open=1 history=1 missing=0`，7 sections、`errors=0`、bytes=6511，18 条 project rows + 1 条 wording warning，`provenance=Remote host nas-1`，`log=/tmp/pi/magic-context/magic-context.log`；`No session identified` 已解决，6 项全部通过，无新增问题。1.4.259–1.4.294 没有跑过。**

实现细节、数据来源、验收记录见 [docs/development.md](docs/development.md) 与
[docs/status-source.md](docs/status-source.md)。
