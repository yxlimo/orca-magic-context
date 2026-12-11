# orca-magic-context

orca 插件：右栏面板 + 状态栏项，显示本机 [magic-context](https://github.com/cortexkit/magic-context)（下称 MC）的状态。

状态栏显示一行，和 MC 在 pi 底栏显示的同格式：

```
mc: 120.5K (16%) · idle
```

`idle` / `historian` / `⚠ historian failed` 是 historian 的状态。点开右栏面板能看到 MC 侧栏那一整套板块：

| 板块 | 里面有什么 |
| --- | --- |
| System | harness、模型、上下文窗口、cache TTL、system prompt token |
| Context | 占用 %、输入 token、新工作 / 总输入、受保护 token、boundary、触发阈值次数 |
| Compartments | 数量、最新一段的序号/标题/时间 |
| Memories | 本工程 active 记忆、记忆块里的条数、会话事实、会话笔记、智能笔记 |
| User Profile | 用户档案版本、缓存 m0 用的是哪一版（不一致就是过期） |
| Conversation | 对话 token、tool call token |
| Tool Defs | 工具 schema 的实测 token、工具数、测的是哪个模型 |
| Tags | 总数、active / dropped / compacted |
| Reductions | 待处理操作（按类型）、已丢弃 token |
| Historian | 成功/失败次数、最近一次的状态与失败原因 |
| Dreamer | 最近一次运行、任务成功/失败、智能笔记产出/待处理 |

读不到的项显示 `—`（比如 MC 还没记过 context 窗口大小），不会用 0 冒充；是哪一项读不到，去
`orca plugin logs local.magic-context` 看 `mc: read failed — <字段>: <原因>`。个别字段读不到不影响其他板块。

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

权限：`settings:own` 和 `agent:read`。`agent:read` 只用来问 orca「当前聚焦的 agent 是哪个会话」，用来把面板
对准你正在看的那个 agent；不给也能用，只是会退回到「最近的一个会话」，面板上会标 `newest session` 而不是
`focused agent`。

## 支持的版本

manifest 声明 `engines.orca: ">=1.4.248"`。这个下限来自 orca 文档的版本列：

| 用到的东西 | 文档要求 |
| --- | --- |
| `execution: "trusted-worker"` | 1.4.245 |
| 面板 `ui: "components"`（含 `.tsx` entry 由 orca 转译） | 1.4.246 |
| `contributes.statusBarItems` + `statusBar.update` | 1.4.248 |

低版本 orca 会因为 manifest 里这些字段拒绝加载。**实际只在 orca 1.4.295（Linux x64，自带 Node v24.22.3）
上验证过**，1.4.248–1.4.294 没有跑过。

实现细节、数据来源、验收记录见 [docs/development.md](docs/development.md) 与
[docs/status-source.md](docs/status-source.md)。
