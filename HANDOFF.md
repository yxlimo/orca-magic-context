# HANDOFF — orca-magic-context

一个 orca 插件：在右栏面板与状态栏里显示 magic-context（下称 MC）的运行状态。

- **状态**：调研完成（2026-12-09），实现未开始。本文件是唯一入口，读完即可动手。
- **位置**：约定路径 `F:\extensions\orca-magic-context\`；本机（NixOS）对应 `~/extensions/orca-magic-context/`，本文件即在此目录。
- **谁写的**：调研方（只做过 read-only 调研，没有碰 orca / MC 源码）。

先读第 0 节，能省三轮摸索。

---

## 0. 前置结论（都已验证过，不要重新调研）

1. **没有现成插件。** 社区目录 `stablyai/orca-community-plugins` 的 `directory.json` 共 925 个插件 id、`orca-catalog.json` 200 k 字符全量，`magic` 命中 **0 次**。orca 侧四个「看起来相关」的插件都不显示 MC 状态（它们的实际能力见 §1.3）。MC 官方只给 OpenCode TUI / OpenCode Desktop / Pi overlay 做了显示，没有 orca 面板。
2. **本插件不依赖 orca 的 Pi 扩展显示通道。** 那条通道在 orca 里是坏的（`notify`/`setWidget`/`setStatus` 被丢，`sendMessage({display:true})` 也被丢），修复 PR 已提交（`stablyai/orca#61997`）。但**面板是 orca 插件自己的 UI**（sandboxed frame / components），与 Pi 扩展通道无关 —— 所以那个 PR 合不合都不阻塞本项目。
3. **数据源是 MC 自己的 SQLite，不需要 MC 配合改造**：`~/.local/share/cortexkit/magic-context/context.db`，只读打开即可，`session_meta` 一行里就有现成的上下文百分比、输入 token、memory block 计数、historian 失败计数。
4. **库有 595 MB**（实测，2026-12-10），`tags` 表 248 182 行。**禁止全表扫描**：所有查询必须带 `session_id` / `project_path` 或 `limit`，否则面板会把 orca 拖死。

---

## 1. 目标

### 1.1 MVP（v1 就做这些）

- 一个 **components 面板**（右栏），显示：
  - 当前会话的上下文占用：百分比 + `已用 / 上限` token（直接读 DB，不自己估）
  - compartments 计数与最近一条的时间/标题
  - 记忆计数（按 category 分组，可折叠）
  - historian 最近若干次运行的状态（成功/失败/原因）
  - dreamer 最近一次运行的状态
  - DB 读不到 / schema 不匹配时的降级提示（不能崩、不能刷屏）
- 一个 **状态栏项**：紧凑文案，如 `ctx 17% · 14 memories`。
- **只读**。不写 MC 的库，不触发 historian / dreamer。

### 1.2 非目标（v1 明确不做）

- 记忆的编辑 / 删除 / 提升，compartments 全文浏览，dreamer 手动触发，检索（`ctx_search` 那类）。
- OpenCode 以外的 harness 适配（库里有 `harness` 字段，v1 只处理 `'pi'`，结构上留出扩展位）。
- 任何联网行为。

### 1.3 已排除的现成插件（省你再查一遍）

| 插件 | 实际能力 | 差在哪 |
| --- | --- | --- |
| `ellebam.context-meter`（Context Meter，右栏面板） | 每个活 agent 的上下文占用 + 压缩次数 | 支持 Claude Code / Codex / Hermes / Antigravity，**不含 Pi** |
| `shenkegs.orca-agent-token-monitor` | 状态栏 + token 速率、成本 | 没有 compartment / 记忆 / historian |
| `reisen7/orca-tps` | 状态栏 token/s | 同上；但可作**读 pi 数据的先例**（读 `~/.pi/agent/sessions`） |
| `dom8509.pi-workflow-status` | 面板：pi-agent-suite 工作流阶段 | 工作流看板，不是 MC 状态 |

---

## 2. orca 插件机制（照这份做就行）

权威文档在 orca 仓库：`docs/reference/plugin-manifest.md`、`plugin-authoring.md`、`plugin-host-api.md`、`plugin-declarative-ui.md`、`plugin-isolated-frames.md`、`plugin-catalog.md`（或 https://github.com/stablyai/orca/tree/main/docs/reference ）。本机 orca 源码副本：`~/otherprojects/orca`（**只读**，别改）。下面是要点摘录，均已核对。

### 2.1 骨架

插件就是一个文件夹，根目录放 `orca-plugin.json`：

```sh
orca plugin create ~/extensions/orca-magic-context --template worker-panel
```

最接近的参考实现（可直接照抄结构）：`~/otherprojects/orca/examples/plugins/hello-worker-panel/`
—— `orca-plugin.json` + `src/panel.tsx`（components 面板，无构建步骤）+ `src/protocol.ts`（panel 与 worker 共享的类型契约）+ `worker/main.mjs`。

### 2.2 manifest 骨架

```json
{
  "manifestVersion": 2,
  "execution": "trusted-worker",
  "id": "magic-context",
  "name": "Magic Context",
  "version": "0.1.0",
  "description": "Magic Context status for the current session: context use, compartments, memories, historian and dreamer. Reads Magic Context's own database read-only.",
  "engines": { "orca": ">=1.4.248" },
  "pluginApi": 1,
  "main": "worker/main.mjs",
  "contributes": {
    "panels": [
      { "id": "status", "title": "Magic Context", "icon": "gauge", "entry": "src/panel.tsx", "ui": "components" }
    ],
    "statusBarItems": [
      { "id": "ctx", "text": "MC —", "icon": "gauge", "tone": "neutral", "tooltip": "Magic Context" }
    ]
  },
  "capabilities": [{ "kind": "storage:own" }, { "kind": "settings:own" }]
}
```

上面这些字段名与取值都已对着 `docs/reference/plugin-manifest.md` 核对过：状态栏贡献点是 **`contributes.statusBarItems`**（数组，不是 `statusBar`，1.4.248 起），每项字段是 `id` / `text` / `icon` / `tone` / `tooltip` / `alignment` / `command`；`icon` 只能取 `PLUGIN_PANEL_ICONS` 里的名字（`gauge`、`database`、`layers`、`activity` 等，**没有 `brain`**）；`alignment` 是 1.4.300 才有，别用。`engines.orca` 用 `>=1.4.248`（因为用了 statusBarItems），只想留面板可降到 `>=1.4.246`。

要点：

- `execution: "trusted-worker"` —— worker 跑在**独立 Node 进程**里，可读本机文件、起子进程。四档授权从低到高：`data` < `declarative` < `sandboxed-ui`（只 panel）< `trusted-worker`。我们要读文件，所以必须最高档；装的时候用户会被要求明确同意（没有全局开关，逐个插件批准）。
- `publisher` **不要写**，orca 按仓库 owner 派生（`github.com/yxlimo/...` → `yxlimo`），安装键是 `yxlimo.magic-context`。保留 `publisher` 会吃一条警告。`engines.orca` 需 `>=1.4.246` 才能省略。
- **`id` 不能以 `orca-` 开头**，owner 不能用 `stablyai`/`official`/`anthropic`/`openai`/`github`（这些保留给官方）。
- 能力是显式声明的：`workspace:read|write`、`agent:read|launch`、`terminal:send|read`、`notifications:show`、`storage:own`、`secrets:own`、`settings:own`、`appearance:write`、`workspace:create`、`automation:read|write`、`history:read`。**读文件不需要能力声明**——那是 `trusted-worker` 这个 profile 本身带来的，用户批准的是 profile。
- 面板是 `sandboxed-ui`：它**不能直接读文件**，一切数据经 worker 走 RPC。`ui: "components"` 是从 `'orca'` 导入组件的写法（无需构建，参考 hello-worker-panel）；`ui: "frame"` 是 HTML + `window.orca`。
- **状态栏项是动态的**：manifest 里的 `text` 只是初值，worker 用 `orca.statusBar.update({ id, text, tone, tooltip, visible })` 更新（能力 `none`，worker 表面，1.2 起；仅桌面端，值只活到 orca 重启）。关键机制：**只要插件有 `main` 且有 statusBarItems，orca 在插件启用期间就让 worker 常驻** —— 所以「状态栏显示百分比」这一个需求就足以让 worker 一直活着轮询，不必依赖面板被打开。

### 2.3 panel ↔ worker 契约（同 schema，双向）

共享一个 `src/protocol.ts` 声明方法名与载荷：

```ts
// src/protocol.ts
export {}
declare module 'orca' {
  interface PluginRequests {
    'mc.snapshot': { input: { sessionId?: string }; output: Snapshot }
    'mc.sessions': { input: {}; output: SessionSummary[] }
  }
  interface PluginPanelEvents {
    'mc.changed': { snapshot: Snapshot }
  }
}
```

worker（`worker/main.mjs`）：

```js
export default function activate(orca) {
  orca.panels.handle('mc.snapshot', async ({ sessionId }, { panel, signal }) => snapshot(sessionId))
  orca.panels.post('mc.changed', { snapshot })   // 推给本插件的所有开着的面板
}
```

面板（`src/panel.tsx`）：

```ts
import { plugin, usePluginRequest } from 'orca'
const snap = await plugin.request('mc.snapshot', {}, { timeoutMs: 5000 })
plugin.on('mc.changed', ({ snapshot }) => setSnap(snapshot))
```

限制（超了会被拒绝，要按这个设计）：入参 ≤ 64 KiB、应答 ≤ 1 MiB、`post` 每次 ≤ 256 KiB 且每 10 秒 ≤ 200 次；请求超时默认 30 s、上限 120 s。**只允许同插件的面板与 worker 互访。**

存储/设置/密钥是插件自己的，各 surface 共享：`storage`（`storage.set/get`、`storage.onDidChange`）、`settings`、`secrets`。建议把「轮询间隔」「要不要显示状态栏」做成 declared settings。

### 2.4 开发、验证、发布命令（全部来自官方文档，已核对）

```sh
orca plugin create <dir> --template worker-panel   # 脚手架（还有其他 template）
orca plugin dev watch .        # 开发：写 typings、把文件夹装成 dev 插件、实时重载、打印 panel/worker 日志
orca plugin check <dir>        # 在 orca 之外跑你的代码，看每个 components 面板画出了什么/抛了什么
orca plugin shot <plugin-key>  # 出面板 PNG 到 .orca/shots/，用于验收截图
orca plugin validate <dir>     # 严格校验 manifest + 文件存在 + 代码里出现的 host 方法名
orca plugin inspect <dir>      # 显示它会被授予什么权限 + 内容 hash
orca plugin logs               # worker/hook 的运行日志
```

- `dev watch` 遇到需要新权限的改动会打印 `orca plugin dev reload <dir> --approve <fingerprint>`；非 TTY（脚本/子代理）下它会**拒绝自行批准**并以 exit 3 退出，这是刻意的：批准必须是人做的。
- `validate` 退出码：`0` 通过 / `1` 有无效或缺失 / `2` 插件无效 / `3` 需要批准。
- 发布：`git tag -a v0.1.0` + push tag → `gh repo edit yxlimo/orca-magic-context --add-topic orca-plugin` → 页面出现在 `https://orca.dev/plugins/yxlimo/orca-magic-context`。要进社区目录再往 `stablyai/orca-community-plugins` 提条目（社区 catalog `https://github.com/stablyai/orca-community-plugins.git`，ref `main`）。

---

## 3. 数据源：MC 的 context.db（已实测）

### 3.1 打开方式

- 路径：`~/.local/share/cortexkit/magic-context/context.db`（Linux）；Windows 侧 MC 的等价目录需实测确认。
- **只读**打开 + `busy_timeout 3000`：MC 自己读这个库也是这个姿势（它对子代理失败报告用只读连接 + 3 秒 busy timeout 读 `subagent_invocations`）。
- 同一个目录里还有若干 `context.db.bak-*`（最大 146 MB），**不要**去扫它们。
- 库体积 595 MB（2026-12-10），其中 `tags` 248 182 行、`compartments` 3 229、`memories` 3 062、`session_meta` 1 293、`historian_runs` 1 476、`dream_runs` 1 816、`notes` 48、`pending_ops` 6 081。

### 3.2 关键表（字段已实测，只列要用的）

`session_meta`（主键 `session_id`，一行就是「当前会话的仪表盘」）

- 上下文：`last_context_percentage` (REAL)、`last_input_tokens`、`last_usage_context_limit`（本会话实测 750000）、`detected_context_limit`、`conversation_tokens`、`tool_call_tokens`、`system_prompt_tokens`、`new_work_tokens`、`total_input_tokens`
- 记忆注入：`memory_block_count`、`memory_block_ids`、`cached_m0_max_memory_id`
- historian / 压缩：`historian_failure_count`、`historian_last_error`、`historian_last_failure_at`、`compartment_in_progress`、`emergency_recovery_origin`
- 身份/范围：`harness`（`'pi'` / `'opencode'` / `'omp'`）、`is_subagent`、`last_response_time`、`last_observed_model_key`
- 注意：这表有 100+ 列且很多是大 BLOB（`cached_m0_bytes`、`cached_m1_bytes`、`memory_block_cache`），**查询必须显式列名，禁止 `select *`**。

`compartments`：`id, session_id, sequence, start_message, end_message, title, content, importance, episode_type, created_at, harness`
`compartment_events`：`id, session_id, compartment_id, kind, at_compartment, fields_json, created_at`
`memories`：`id, project_path, category, content, importance, scope, status, seen_count, retrieval_count, first_seen_at, last_seen_at, ...`（`status` 的取值集合需实测：`select distinct status from memories`）
`historian_runs`：`id, session_id, harness, run_kind, status, failure_reason, chunk_start_ordinal, chunk_end_ordinal, compartments_produced, facts_emitted, importance_avg, created_at`（有 `idx_historian_runs_session`、`idx_historian_runs_status`）
`dream_runs`：`id, project_path, started_at, finished_at, tasks_json, tasks_succeeded, tasks_failed, smart_notes_pending, memory_changes_json`
`notes`：`id, type, status, content, session_id, project_path, surface_condition, created_at, ...`
`tags`：`id, session_id, message_id, type, status, tag_number, token_count, input_token_count, drop_mode, tool_name, tool_owner_message_id`
`pending_ops`：`id, session_id, tag_id, operation, queued_at, harness`
`session_projects`：`session_id, harness, project_path, updated_at`（会话 → 项目路径）

`context_store_meta` / `dream_state` 是 `key/value` 表，值得先 `select * from context_store_meta limit 20` 看有没有 schema 版本号，用它做降级判据。

### 3.3 MVP 能直接用的查询（都在真实库上验证过形状）

```sql
-- 1) 当前会话概况
select session_id, harness, last_context_percentage, last_input_tokens,
       last_usage_context_limit, memory_block_count, historian_failure_count,
       historian_last_error, compartment_in_progress, last_response_time
from session_meta where session_id = ?;

-- 2) compartments 计数 + 最近三条
select count(*) from compartments where session_id = ?;
select sequence, title, importance, created_at from compartments
where session_id = ? order by sequence desc limit 3;

-- 3) 记忆计数（按分类）
select category, count(*) from memories where project_path = ? and status = 'active'
group by category order by 2 desc;   -- status 取值先实测

-- 4) historian 最近 5 次
select status, failure_reason, compartments_produced, facts_emitted, created_at
from historian_runs where session_id = ? order by id desc limit 5;

-- 5) 谁最吃上下文（可选，v1 先不做）
select coalesce(tool_name, type) as what, sum(token_count) as tokens, count(*) as n
from tags where session_id = ? group by 1 order by 2 desc limit 8;
```

查询 5 没有 `(session_id, token_count)` 复合索引，只有 `idx_tags_active_session_tag_number` 等；单会话的 tag 行数不大时可用，但**不要**跨会话聚合。

### 3.4 「当前会话是谁」——本项目的头号未决点

- `session_meta.session_id` 是 UUIDv7 形态（`01a25ad5-a194-7668-92d3-0db4e78a3f2d`），与 pi 的 session id 看起来同一套。
- 实测：`select ... from session_meta where harness='pi' order by last_response_time desc limit 5` 的**第一行就是正在跑的会话**（`pct=17.49`、`last_usage_context_limit=750000`，与本会话实际模型一致）。
- 所以 v1 用「`harness='pi'` 且 `last_response_time` 最新且 `is_subagent=0`」作为当前会话，够用。但要注意同时开多个 pi 会话时会选错 —— 见 §5 待定项。

---

## 4. 运行时注意（Node / SQLite）

- orca 是 Electron **45.6.1**，仓库 `engines.node` 声明 `24`；worker 是独立 Node 进程。
- 本机 node 是 26.14.0，`node:sqlite`（`DatabaseSync`）可用，本文件的 schema/计数就是用它在**只读**模式下跑出来的（探针脚本见 `~/research/labs/mc-db-schema.mjs`）。
- **必须在 orca 的 worker 环境里先验证 `node:sqlite` 可用**（Electron 的 Node 可能不带这个内置模块）：

  ```js
  // worker/main.mjs 里临时打一行
  try { const { DatabaseSync } = await import('node:sqlite'); console.error('ok', typeof DatabaseSync) }
  catch (e) { console.error('no node:sqlite', e.message) }
  ```

- 不可用时的备选，按风险从低到高：
  1. 让 worker 起一个子进程跑 `node --experimental-sqlite -e ...`（本机 node 26 已验证可行），IPC 拿 JSON —— 零原生依赖；
  2. 打 orca 已经加载的某个 sqlite 能力（若 host API 有，先查 `plugin-host-api.md`）；
  3. `better-sqlite3` 自编译（**最后手段**：插件里带原生模块，跨平台分发很痛）。
- 轮询：建议 5 s（面板可见时）/ 30 s（仅状态栏），用 declared setting 暴露。`fs.watch` 盯 `context.db-wal` 可做即时刷新，但 WAL 变化极频繁，v1 不建议。

---

## 5. 待定项（动手前先定，不要边写边猜）

1. worker 里 `node:sqlite` 是否可用（§4 的一行探针）。
2. 当前会话识别：能否拿到 orca 自己的 agent session id / pi session id 并直接对上 `session_meta.session_id`？如果能，就不用猜。查 `plugin-host-api.md` 里 agent 相关方法（`agent:read`）。
3. 记忆的 `status` 取值集合（`select distinct status from memories`），面板要按它过滤。
4. `context_store_meta` 里有没有可供降级判断的 schema 版本键。
5. 状态栏文案与阈值（如 ≥80% 变警告色）。
6. 是否顺手支持 `harness='opencode'`（同库，字段相同；成本很低，但会扩大验收面）。
7. 仓库归属：publisher 由 GitHub owner 派生，需要先在 `github.com/yxlimo/` 下建仓、加 `orca-plugin` topic 才能上 orca.dev 列表；本地先用 dev folder 开发和验收。

---

## 6. 验收标准（逐条可执行，别用「能显示」糊过去）

1. `orca plugin validate .` → exit 0。
2. `orca plugin dev watch .` 启动后，右栏出现 **Magic Context** 面板；控制台无 error；`↻ reloaded` 在保存后出现。
3. `orca plugin shot yxlimo.magic-context` 产出 PNG，面板内容与真实数据一致。
4. **数字必须与库对得上**：跑 §3.3 查询 1，面板显示的百分比/token/上限与之逐字段相同（同一次采样）。
5. 面板刷新：库里的 `last_context_percentage` 变化后 ≤ 2×轮询间隔 反映到面板（用状态栏或面板时间戳证明）。
6. **降级**：把 `context.db` 临时改名（不要删）→ 面板显示「读不到 Magic Context 数据库」，不崩、不抛未捕获异常、不刷错误日志；改回后自动恢复。
7. **性能**：595 MB 库上，首次快照查询 < 300 ms；单次轮询 < 50 ms；空闲时 worker CPU < 1%（用 `ps` 观察 10 分钟）。
8. **只读**：全程 `git status` 之外，用 `ls -l --time-style=full-iso context.db*` 确认插件运行期间 `context.db` 的 mtime 不由插件改变（MC 自己会写，注意区分）；插件代码里不出现 `insert`/`update`/`delete`/`vacuum`。
9. 隐私：面板与日志只出现计数与元数据（分类名、标题、状态），**不打印**记忆正文、对话正文、`content` 字段。
10. 状态栏项出现且文案正确；开关（setting）关掉后状态栏消失、worker 随之降级为不轮询。

---

## 7. 硬边界

- **只读** MC 的数据库；绝不写、不 `vacuum`、不 `checkpoint`、不建索引。
- **不改 orca 源码**（`~/otherprojects/orca` 只读；那边已有一个独立 PR 在改 Pi 消息 lane，与本项目无关）。
- **不改 MC 源码**，不要求 MC 为本插件新增接口。
- 不碰 `~/research`（调研仓只读），本项目的代码/文档只在 `~/extensions/orca-magic-context/`。
- 不联网、不发 telemetry、不读除 `context.db` 之外的用户文件。
- 面板与日志只出现计数/元数据；正文类字段（`memories.content`、`compartments.content`、`notes.content`、`tags` 的 fingerprint）一律不进 UI、不进日志。

---

## 8. 参考资料

**orca 插件规范（权威）**

- https://github.com/stablyai/orca/tree/main/docs/reference — `plugin-manifest.md`（字段、capability、statusBar/panel 形状）、`plugin-authoring.md`（写/装载/验证/发布全流程）、`plugin-host-api.md`（host 方法、表面、能力）、`plugin-declarative-ui.md`（components 面板）、`plugin-isolated-frames.md`（frame 面板）、`plugin-catalog.md`（目录发布）
- 本机只读副本：`~/otherprojects/orca/docs/reference/`；示例插件 `~/otherprojects/orca/examples/plugins/hello-worker-panel/`（最贴近本项目）、`hello-orca/`
- 社区目录：`https://github.com/stablyai/orca-community-plugins`（`directory.json`、`orca-catalog.json`）

**magic-context（数据源与「该显示什么」的参照）**

- 仓库 `https://github.com/cortexkit/magic-context`（`CONFIGURATION.md` 里有 `/ctx-status` 的字段清单；`packages/docs/src/content/docs/reference/tui-sidebar.md` 是 OpenCode TUI 侧栏的设计参照）
- 文档站 `https://docs.cortexkit.io/magic-context/reference/commands`（`/ctx-status` 在各宿主的呈现形态）
- 本机库：`~/.local/share/cortexkit/magic-context/context.db`；schema 探针：`~/research/labs/mc-db-schema.mjs`（`node mc-db-schema.mjs --counts`）

**调研方留下的文字（背景，不必全读）**

- `~/research/docs/agent/orca-magic-context-panel-20261209.md` — 为什么自建、排除清单、可行性（本 HANDOFF 的前身）
- `~/research/docs/agent/orca-chat-pi-plugin-audit-20261209.md` — orca chat（`pi --mode rpc`）模式下插件体检，第四节之二解释 `notify`/`sendMessage` 为何被丢
- `~/research/docs/agent/orca-pr-pi-custom-message-display-20261209.md` — 已提的 orca PR（#61997），与本项目互补但互不阻塞
