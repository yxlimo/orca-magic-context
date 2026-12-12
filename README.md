# orca-magic-context

orca 插件：右栏面板 + 状态栏项，显示本机 [magic-context](https://github.com/cortexkit/magic-context)（下称 MC）的状态。

状态栏显示一行，和 MC 在 pi 底栏显示的同格式：

```
mc: 120.5K (16%) · idle
```

`idle` / `historian` / `⚠ historian failed` 是 historian 的状态。点开右栏面板能看到 MC 侧栏那一整套板块：

面板正文就是 MC 自己 `/ctx-status` 的那一屏：同样的标题、同样的行、同样的顺序和数字格式，所以两边
不会对不上。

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
| History Compression | history 块大小、预算与占用比、dreamer 最近运行、失败/跳过的任务 |
| Config | 配置代次与采用时间（MC 运行时才有，没写盘时不显示这一节） |
| Memory | active 记忆数、注入到记忆块里的条数 |

图里那种「A background maintenance task keeps failing on its schedule」的告警也会照原样出现在面板底部。


读不到的项显示 `—`（比如 MC 还没记过 context 窗口大小），不会用 0 冒充；是哪一项读不到，去
`orca plugin logs local.magic-context` 看 `mc: read failed — <字段>: <原因>`。个别字段读不到不影响其他板块。

MC 有两项数字只在它自己的进程里存在，写不进数据库，所以面板这两行是 `—`：`Context Details` 的
**Protected tags**（受保护的是哪些 tag，由运行中的 transform 决定）和 **Hygiene**（tail hygiene
基线是内存里的扫描结果）。`Config` 这一节同理，MC 没把配置代次写盘时整节不显示。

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

### 面板和 worker 不在同一台机器上时

worker（读数据库的那部分）跑在**装插件的 orca 主机**上，也就是 orca server 那台；面板只是那个 host 给你的
窗口画的界面。远程连接（`orca --environment` / 配对码）时，面板在你面前的电脑上，worker 仍在远端，
所以：

- `dbPath`、`agent:read` 问到的 agent、状态栏的数字，全都是**远端那台**的；
- 远端那台必须真的跑过 MC，否则状态栏就是 `mc: -- (--) · no session`；
- 数据库在远端另一处时，要给**远端**的插件设置填 `dbPath`，不是本地的；
- 出问题时日志也在远端：在那台机器上跑 `orca plugin logs local.magic-context`。
  worker 会把每次读的结论打进去：`worker started on …`（平台、node、pid、已授予能力）、
  `settings {...}`、`read startup — session=… source=… errors=… sections=… bytes=…`、
  读不到的字段 `read failed — <字段>: <SQL 错误>`、面板接入/断开、`mc.snapshot answered (fresh read|cached)`。

## 设置

| key | 默认 | 说明 |
| --- | --- | --- |
| `statusBar` | `true` | 是否显示状态栏项。关掉且没有面板打开时，插件完全停止读库。 |
| `pollSeconds` | `5` | 刷新间隔。 |
| `dbPath` | 空 | 留空用 `~/.local/share/cortexkit/magic-context/context.db`。 |

权限：`settings:own`、`agent:read`、`workspace:read`。

- `workspace:read` 只用来接收「工作区变了」事件（切换项目、开新终端）：面板据此重读，切项目时就换成那个项目
  的会话。
- `agent:read` 只用来问 orca 某个工作区里哪个 agent 在跑。**大多数情况下用不到它**：面板会收到 agent 状态事件，
  事件里就带着那个 agent 自己的会话 id，直接按 id 查库即可。

面板显示的是**你正看着的那个 agent 的**状态：会话只来自 orca 指认的 id。指认不到时面板显示「没有会话」并说明
原因（`No session identified` 或 `Magic Context has no row for this session`），**不会**退而显示「最近写入的
会话」——那是另一场对话的数字。这条是刻意的：宁可空着，也不显示不属于你的数据。

orca 给的那条 id 与库里的键不总是同一个形态：pi 报的是会话转录文件的路径（`…\2026-12-12T13-00-32-205Z_01a26a57-….jsonl`），
库里存的是文件名里那段 id。插件会把它归一化再查（取最后一段、去扩展名、取 uuid / 时间戳之后那段），
原始值也留作候选。所以「路径形态的 sessionId」不影响显示，日志里会连同两种形态一起打出来。

面板不是静态的：agent 每走一步都会重读一次库（400 ms 内合并，不会一个 token 一次请求）；切项目、开新终端也会
立刻重读。默认再叠一层 5 秒轮询兜底。

升级到带 `workspace:read` 的版本后，orca 会再要一次批准：新增能力属于新的授权集。

## 支持的版本

manifest 声明 `engines.orca: ">=1.4.248"`。这个下限来自 orca 文档的版本列：

| 用到的东西 | 文档要求 |
| --- | --- |
| `execution: "trusted-worker"` | 1.4.245 |
| 面板 `ui: "components"`（entry 是 `.mjs`，不需要 orca 转译） | 1.4.246 |
| `contributes.statusBarItems` + `statusBar.update` | 1.4.248 |
| `workspace.changed` / `workspace.readContext` | 1.0 |
| `agents.list({ workspaceId })`（按面板所在工作区选会话） | host API 1.10；更早的宿主退回「聚焦工作区」 |

低版本 orca 会因为 manifest 里这些字段拒绝加载。**实际只在 orca 1.4.295（Linux x64，自带 Node v24.22.3）
上验证过**，1.4.248–1.4.294 没有跑过。

实现细节、数据来源、验收记录见 [docs/development.md](docs/development.md) 与
[docs/status-source.md](docs/status-source.md)。
