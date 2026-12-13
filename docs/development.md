# 开发与验收

面向改这个插件的人。选路证据在 [status-source.md](status-source.md)。

## 结构

```
worker/main.mjs      唯一接触数据库的地方：轮询 → snapshot → 推面板 + 更新状态栏
src/mc/              ── 数据层：照抄 Magic Context 的读库代码，与 orca 无关 ──
  read.mjs           只读连接 + 照抄 MC 的查询（一次读开一次关）
  source.mjs         读取结果 → MC 视图要的输入（StatusViewSource）：窗口、阈值、cache、dreamer…
  view.mjs           MC 的视图模型（照抄 status-view.ts）：标题、标题行、token 条、各板块的行
  m0.mjs             cached_m0/m1 里各块的分块 token 归属
  config.mjs         读 MC 自己的 magic-context.jsonc（阈值、history budget、cache TTL）
  text.mjs           状态栏文案、token 格式、tone（MC 的 fmt/trim1 与阈值）
  snapshot.mjs       把上面两层接起来，出面板要的 JSON；`buildChoices` 出会话列表
  test-fixture.mjs   造一个同形状的临时库
src/panel/           ── 渲染层：orca 侧 ──
  panel.mjs          面板 UI（orca components + `h()`），只画 view，不认识 SQLite
  render.mjs         真渲染器：把 `orca` 解析成替身模块，直接执行 panel.mjs，输出文本（无转译）
src/host.mjs         问 orca 这个工作区有哪些 agent（agents.list → 每个的 sessionId）
src/event-scope.mjs  判一个 agent 事件是不是本工作区的（workspaceListId 比对，三值）
src/host-session.mjs 把宿主给的 session id 归一化成库里那个键（pi 报的是转录文件路径）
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
| 数据行 | `session_meta`、`compartments`、`memories`、`notes`、`tags`、`pending_ops`、`historian_runs`、`tool_definition_measurements`、`dream_runs` |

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
- `Config` 的配置代次：`live.current().generation`，不写盘；没有就整节不显示（MC 也一样）。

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

1. **你点的那一个**：工作区里有多个会话时面板列出它们，选中后按工作区的 id 记住（见下节「一个工作区多个
   会话」）。这是唯一能与「你正看着哪个」对齐的来源，因为宿主 API 答不出焦点。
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
- **清理/缓存只认本工作区的答复**。选中的会话是否还在、失败时用哪份旧行，都只由 `context` 那份决定：聚焦那份属于
  「当前聚焦的工作区」，未必是面板这个。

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

`mc: workspace <workspaceId|-> term=<n> => <MC 短 id|none> orca=<Orca 短 id|-> from=<来源> context=<行/有会话/匹配> focused=<同前>`
这行日志就是选择的结果：

- `agents.list` 的那两格：`0/0/0` 形态表示「有行但没匹配」（或写着失败原因，例如 `selector_not_found`）；
- `context=-` → 面板还不知道自己的 workspace，只问了一次（聚焦那份）；
- `orca=-` → 这次显示的不是事件指认的会话，所以没有 Orca 的 id 可报（见下节）；
- 结尾还有 `picked=<短 id>` 时，这次显示的是你选的会话，不是自动答复。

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
所以会话来自列表或你手动选的那一个时，面板写 `Orca —`，不从 pid、路径、转录文件名里猜。同一条也作为
stablyai/orca#55425 的具体诉求提给了上游（行里带 `paneKey` 或 `orcaSessionId`）。

### 一个工作区多个会话：显式选择

宿主 API 缺一样东西：**「你正看着哪个会话」**。核过的现状（orca 1.4.295）：

| 想问的 | 现状 |
| --- | --- |
| `events.subscribe` 有哪些事件 | 只有 `workspace.created` / `workspace.removed` / `agent.status.changed` / `workspace.changed` / `editor.typography.changed`，没有焦点事件 |
| `PanelContext` 里有没有本 pane/本会话 | 只有 `{ subscriptions, signal, visible, panel: { id } }` |
| `agents.list` 的行有没有 focused 标记 | 每行是 `terminalId / title / agent / state / stateStartedAt / sessionId / task`，没有 |

所以同一个工作区里挂两个会话时，自动规则只能在「正在跑的 / 起得最晚的」里挑。切到一个空闲会话不产生任何
信号——面板只能继续显示另一个的数字，或者空着说「没有会话」。这不是实现没写对，是这套 API 答不出这个问题。

上游已有同症状的 issue：stablyai/orca#55425（`agents.focused()` + `agent.focused` 事件 + 挂在
`workspace.changed` 上的 `context.focusedAgent`）。在它落地之前，插件把选择权交回给人：

- **出现条件**：`agents.list` 里这个工作区有**多于一个**带会话的 agent。只有一个时不显示——按它和不按它
  结果一样，多一次点击没有意义。
- **形状**（`buildChoices`，`src/mc/snapshot.mjs`）：`{ selected, automatic, current, rows[] }`，每行是
  `{ id, shortId, title, agent, state, written }`。`written` 三态：`true` 有行、`false` 没有、
  `null` 库读不到——「读不到」不许说成「没有」。
- **`[current]` 只有一处**：`current` 是**正在显示**的会话（`status.session.sessionId`，不是想查的那个 id），
  所以有选择时标记落在被选行，没有选择时落在自动答复那一行。`Automatic` 行只在什么都没有显示时才带标记。
- **记住**：`storage:own`，键 `session-choice/<workspaceListId>`，值是 `{ sessionId }`。按**列出的**工作区 id
  记（`folder:…` / `identity:…`），不按带路径的原始 id：后者在每个 checkout 上都不一样，等于不记。同一个面板
  切到另一个项目不会带走上一个项目的选择，切回来还是原来那个。
- **结束条件只有两个**：那个会话从 `agents.list` 里消失（pane 关了），或者点了 `Automatic`。事件到达**不**结束
  它——否则就退回「谁最后说话谁赢」，而那正是这次要修的东西。判断「消失」有两条闸门，缺一条就会误清：

  1. `answered: true`——这次调用真的列出了工作区。一次失败的调用不构成「这个会话没了」（实测场景：面板指向一个
     本机 Orca 解析不到的工作区，`agents.list` 每 5 秒报 `selector_not_found`）。
  2. **工作区有名字**（`hint.workspaceId !== null`）。`agents.list` 不带工作区问的是「当前聚焦的那个」，若面板
     自己也不知道自己在哪个工作区（宿主没发过 `workspace.changed`），这份答复未必是这个工作区的，拿它清选择
     等于按别人的名单删自己的人。代价：这种情形下的选择只能活在内存里（也因为没名字而无法持久化，键是空串），
     直到 worker 重启。
- **列表比一次失败更长命，但必须自称是旧的**：`agents.list` 没答时用上一次的答复画列表（按工作区存，换了
  工作区就不用），同时把那次答复的时间放进 `choices.staleAt`，面板在列表上方画一行
  `Agent list unavailable — these rows are from 14:32:07`。否则一次瞬时失败会把人要按的那一行抹掉（列表在最
  需要它的时候消失），而悄悄拿旧行冒充现在，正是这个插件一路在删的那类谎。用**钟表时间**而不是「12 秒前」：
  5 秒轮询下，相对时间只会让步数跳来跳去，钟表时间才能让人对上「我在 14:32 之后就没动过这个工作区」。
- 选择按 `sessionId` 的归一化形态存（`src/host-session.mjs` 的第 1 条候选），与查库用的键同一个，所以选择
  与「查得到这一行」不会各说各话。

`mc.select` 请求（`{ workspaceId?, sessionId: string | null }`）同时做三件事：记下来、把这个 panel 的工作区
与「不再跟随事件」告诉 worker、立刻重读一次。这就是为什么点一下会立即切换，而不是等下一次轮询。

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
加上 tags / historian_runs / tool_definition_measurements / dream_runs 后是 20 ms，仍远低于 50 ms 预算）。

## 轮询

只在有东西看的时候跑：状态栏项开着，或有面板打开。没有面板且状态栏关掉时 worker 完全停止读库。
「有面板打开」这件事靠 `context.panel` 认出来——它是 `{ id, surface, contributionId }` 这个对象，
不是字符串；按字符串判会让 `panels` 永远为空，于是轮询从不 `post` 给面板，面板就停在挂载那一次读。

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
node --test src/mc/*.test.mjs src/*.test.mjs src/panel/*.test.mjs   # 124 例，零依赖，不用先 install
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
| 27 | 面板能按 Orca 的加载规则跑起来（无打包器、只有 `orca`/相对路径）：整套用例在一个模拟该规则的 loader 下仍然全绿 | ✅ 全树 `node --import <orca 等价 loader> --test` → 98/98；loader 生效本身用「拒绝 `node:module`」验证（子进程确实继承） |
| 28 | 数据库默认路径的用例在 Windows 上也成立（期望值不再写死 `/`） | ✅ `src/mc/read.test.mjs`：期望值改用 `join()`，并加一条 `home` 带尾分隔符不得出现 `//` 的断言；把实现改成手写 `${home}/${rel}` → 在 Linux 上也立刻变红（`/home/x//.local/…`）。另用 win32 版 `join` 跑 probe 复核：实现与期望都得到 `C:\Users\shay\.local\share\…`，而旧写法得到 `C:\Users\shay/.local/share/…`，正是 Windows 上那条失败 |
| 29 | 一个工作区两个会话时出现会话列表；只有一个时不出现 | ✅ `src/mc/snapshot.test.mjs`「the session list appears only when there is more than one session to choose」、`src/panel/choices.test.mjs`「one session is not a choice…」、`src/worker.test.mjs` 两例；把 `buildChoices` 的条件放宽到 `rows.length > 0` → 单元测试红 |
| 30 | 选中的会话压过自动答复，也压过事件 | ✅ `src/worker.test.mjs`「a pick beats the automatic answer」（选中后再发一个指向另一会话的事件，面板不换）；把 `agent` 的三元改成就用 `hint.sessionId` → 2 例红 |
| 31 | 选择只在会话消失或点 Automatic 时结束，且每个工作区各记各的 | ✅ `src/worker.test.mjs`「a choice ends when that session leaves the workspace, and only then」「a choice belongs to the workspace it was made in」；去掉消失判断 → 1 例红，把存储键写成常量 → 3 例红 |
| 32 | 重启后选择还在（按 `workspaceListId` 存在 `storage:own` 里） | ✅ `src/worker.test.mjs`「a remembered choice is read back when the worker starts again」（换一个 fake 宿主，只带上一个的存储）；同一用例也断言存的就是 `session-choice/folder:w1` |
| 33 | 面板列表：只有一处 `[current]`、点行发出的是该会话的库 id、点 Automatic 发 `null`、库读不到标 `could not check` 而不是 `not in Magic Context yet` | ✅ `src/panel/choices.test.mjs` 五例 + `src/mc/snapshot.test.mjs` 的 `written` 三态例；把 `Automatic` 行的 `current` 改回 `selected === null` → 出现两个标记，用例红；把 `selectSession(row.id)` 改成 `row.shortId` → 用例红。真实库跑过一遍渲染：3 个真会话、`written` 全为 `true`、标记落在被选行 |
| 34 | `agents.list` 一直失败时：不清选择、不抹列表、不刷日志 | ✅ `src/worker.test.mjs`「a failed agent list neither ends a choice nor blanks the list」：连续三次失败里 `selected` 与两行都在、`agents.list failed` 只有一行、`mc: workspace` 行稳定后不再增长；恢复后且会话真的不在了才清。变异：把 `rowsForList` 改成恒为 `own` → 用例红（列表被抹掉）；删掉 `answered` 闸门 → 同一用例红 |
| 35 | 面板不知道自己在哪个工作区时，不拿别人的答复清自己的选择 | ✅ `src/worker.test.mjs`「a choice made without a workspace is not ended by a list about some other workspace」（三个 pane，删掉一个仍留两行可对照）；变异：删掉 `hint.workspaceId !== null` 闸门 → 用例红（选择被清） |
| 36 | `agents.list` 失败时列表自称是旧的，且带上是哪一刻的答复 | ✅ `src/worker.test.mjs`：新鲜答复 `staleAt` 为 `null`，失败期间是数字；`src/panel/choices.test.mjs`「rows that came from an earlier answer say so, with the time of that answer」断言 `Agent list unavailable — these rows are from <钟表时间>`，并断言行仍在；「a fresh answer carries no such note」断言新鲜时不出现。变异：面板把条件改成恒真 → 新鲜那条红；worker 把 `staleAt` 恒为 `null` → worker 那条红 |
| 37 | 面板工作区认不出时用聚焦那份答复，且工作区能认出时不串 | ✅ `src/worker.test.mjs`「a workspace this Orca does not know falls back to the focused agent…」：`folder:a74526bd` 每次 `selector_not_found`、`agents.list()` 答得出一行 → 显示该会话且 `sessionSource === 'focused'`，日志 `from=focused context=selector_not_found focused=1/1/…`；「the panel`s own workspace outranks the focused one」：两个工作区各给自己的一份答复 → 显示本工作区的 `SESSION`、`sessionSource === 'context'`。变异：`fromContext` 恒 `false` → 后者红；`trustEvent` 恒 `true` → 前者红 |
| 38 | 面板不知道自己 pane 时，别的工作区的事件不顶掉已解析的会话 | ✅ 同一例：`term=0` 时再发一条带 `sessionId: 'another-workspace-session'` 的 refresh，`sessionSource` 仍是 `focused`、会话不变；一旦 `terminalIds: ['t-chat']`，同一条事件即为 `sessionSource === 'event'`。变异：`trustEvent` 恒 `true`（等于退回「谁最后响谁赢」）→ 用例红 |
| 39 | 面板上写着显示的是哪个会话，来源不是本工作区时明说 | ✅ `src/panel/render.test.mjs`「the panel says which session it is showing, and when the host did not name it」：普通渲染出现 `session 01a25f8c · pi` 且无来源注记；`sessionSource: 'focused'` 时出现 `· from the focused agent`。变异：`sessionLine(data)` 改成 `null` → 用例红 |
| 40 | 同一个方法问两次时，失败日志不因一份失败一份成功而每次读都抖 | ✅ `src/worker.test.mjs`「a host method that keeps failing is logged once…」：两份都失败 → 各一行（`(context)` / `(focused)` 结尾），连续三次轮询不再增长；消息变了才再写；恢复时各一行后不再写。去重状态按 `方法:scope` 分键，否则一份失败一份成功会每次读都写 `failed` + `answers again` |
| 41 | 面板还不知道自己 workspace 时只问一次，且不把自己的答复冒充成本工作区的 | ✅ `src/worker.test.mjs`「the panel`s workspace decides which project`s session is read」：首读 `agentCalls` 恰好一条 `{}`、日志 `term=- … from=focused context=-`；「the agent listing is refused…」同断言。变异：`namesWorkspace` 恒 `true`（等于照旧问两次）→ 两条用例同时红 |
| 42 | `paneKey` 解析：真 key 解析出 Orca 会话 id、假 key 解析出 null | ✅ `src/panel/orca-ids.test.mjs` 三例，其中真 key 取自真机（`…:1257a0f8-a9f6-440a-a731-db3e9f84ddd5`），leaf 重算必须吻合；被改过的 leaf、普通终端 `tab:leaf`、只有前缀没有尾段、非字符串 → 全 `null`。变异：去掉 leaf 重算校验 → 被改过 leaf 的那条红 |
| 43 | Orca 会话 id 随事件下传、且只属于事件指认的那个会话 | ✅ `src/panel/events.test.mjs`：chat `paneKey` → 请求带 `orcaSessionId`（完整 uuid）；另一工作区的 chat 事件 → 不刷新（更不会捐出 id）；非 chat `paneKey` → `orcaSessionId: null`。`src/worker.test.mjs`：事件带 id → 快照与日志 `orca=2d3f7393 from=event`；同一会话再报一次不带 id → 变回 `null` 与 `orca=-`（快照缓存不会留住旧 id）；`mc.select` 选中后 → `picked` + `null`。变异：面板不转发（`load` 白名单去掉 `orcaSessionId`）→ events 四条红；面板把 Orca id 从头部去掉 → 渲染用例红 |
| 44 | 面板头部两套 id 都带标签，取不到就写破折号 | ✅ `src/panel/render.test.mjs`「the panel says which session it is showing, in both id vocabularies」：`MC 01a25f8c · pi · Orca —`、带 id 时 `Orca 2d3f7393`、`focused` 时追加来源注记。真实库跑 `scripts/render-panel.mjs --session <真 id>` 得到 `MC 01a25f8c · pi · Orca —` |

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
- **「当前」这种标记，一行只能有一个**。会话列表最初把 `Automatic` 行标为 `selected === null` 时也加
  `current`，而没选中时自动答复**本身就是一个会话行**——于是两行都带着「就是这一个」的标记，人看不出下面的
  数字属于谁。渲染测试第一次跑就抓到了（断言 `[item] Automatic —` 匹配不上，实际输出里是
  `[item] [current] Automatic —`）。规则改成：`current` 指向**正在显示的会话**，`Automatic` 行只在什么都没
  有显示时才带标记。
- **测试里别自己拼路径**。`resolveDbPath` 用 `join()`，用例的期望值却写成 `` `${home}/${rel}` ``：Linux 上两边
  都是 `/`，全绿；Windows 上实现给反斜杠、期望给正斜杠，必挂。规则：期望值用**和实现同一个函数**算
  （`join(home, DB_RELATIVE_PATH)`），再补一条「`home` 带尾分隔符时不得出现 `//`」——后者在 POSIX 上也有牙齿，
  能抓住「手写拼接」这种退化。
- **插件树里不能有裸包依赖，连 devDependency 也不行**。Orca 加载插件没有打包器：除 `orca`、`node:` 内置、
  相对路径之外的 import 一律被拒（`plugins load without a bundler`），而插件自己的测试也在同一套规则下跑。
  这一条最早咬的是面板转译：`.tsx` 面板要 esbuild，仓库里装着 `node_modules` 时 97 例全绿，一旦装到别人机器上
  `orca plugin test` 整个红掉。现在面板是纯 ESM + `orca` 的 `h()`，`src/source.test.mjs` 静态扫一遍全树把这条
  规则钉住。
- 顺带：`node_modules` 本身在插件目录里只对**开发目录**无害（orca 发现开发目录时按 `DEV_FOLDER_SKIPPED_DIRECTORIES`
  跳过它，`validate` 也过），但 `inspect` 按安装产物哈希整棵树，遇到 pnpm 的 symlink 就报
  `symlink not allowed in plugin content`。零依赖之后这个坑不会再出现，`.gitignore` 里那条留着无妨。
- 面板回答里不能有 `undefined`：orca 用 `z.json()` 校验，`note: undefined` 会让整个回答变成
  `answered with a non-JSON value`。`buildSnapshot` 结尾统一过 `withoutUndefined()`。
