# HANDOFF — orca-magic-context

状态：调研完成，实现未开始。本文件只写「要做什么」和「去哪里看」，调研正文不再复制。

## 要做什么

一个 orca 插件：右栏面板 + 状态栏显示 magic-context 状态 —— 当前会话的上下文占用、compartments、记忆计数、historian/dreamer 状态。只读 MC 自己的数据库。

结论：没有现成插件可复用，需自建；面板是 orca 插件自有 UI，与 pi 扩展的显示通道无关，不受那个 orca PR 影响。

## 去哪里看

- 调研正文：`~/research/docs/agent/orca-magic-context-panel-20261209.md`（无现成插件的证据、orca 插件体系、数据源与风险、建议形状）
- 同目录背景：`orca-chat-pi-plugin-audit-20261209.md`、`orca-pr-pi-custom-message-display-20261209.md`
- `context.db` 的 schema 探针：`~/research/labs/mc-db-schema.mjs`（`node mc-db-schema.mjs --counts`）
- orca 插件规范：https://github.com/stablyai/orca/tree/main/docs/reference （`plugin-manifest.md`、`plugin-authoring.md`、`plugin-host-api.md`）；本机只读副本 `~/otherprojects/orca/docs/reference/`，最贴近的示例 `~/otherprojects/orca/examples/plugins/hello-worker-panel/`
- MC 的 `/ctx-status` 字段与 TUI 侧栏设计：https://docs.cortexkit.io/magic-context/reference/commands 、仓库 `cortexkit/magic-context` 的 `packages/docs/.../reference/tui-sidebar.md`

## 已知坑（文档里没有，踩过）

- 状态栏贡献点是 `contributes.statusBarItems`（数组，orca ≥ 1.4.248），不是 `statusBar`；动态数值走 `orca.statusBar.update({id, text, tone, visible})`。
- 图标只能取 `PLUGIN_PANEL_ICONS` 里的名字，没有 `brain`（`gauge`/`database`/`layers` 可用）。
- `session_meta` 有 100+ 列且含大 BLOB，禁 `select *`；整个库 595 MB，禁全表扫。
- 当前会话用 `harness='pi'` + `last_response_time` 最新 + `is_subagent=0` 近似，多会话并存会选错。

## 边界

只读 `~/.local/share/cortexkit/magic-context/context.db`（不写、不 `vacuum`、不 `checkpoint`、不建索引）；不改 orca 源码、不改 MC 源码；不碰 `~/research`；不联网；面板与日志只出计数与元数据，不出正文（`memories.content`、`compartments.content`、`notes.content`）。

## 验收

1. `orca plugin validate .` → exit 0。
2. `orca plugin dev watch .` 后右栏出现面板，控制台无 error；`orca plugin shot <key>` 出 PNG。
3. 面板数字与直接查库的结果逐字段一致（同一次采样）。
4. 库临时改名 → 面板降级提示、不崩、不刷错误日志；改回自动恢复。
5. 595 MB 库上：首次查询 < 300 ms，单次轮询 < 50 ms，空闲 worker CPU < 1%。
6. 只读：代码里无 `insert`/`update`/`delete`/`vacuum`，运行期间 `context.db` 的 mtime 不由插件改变。
7. 状态栏项文案正确，关掉对应 setting 后消失且 worker 停止轮询。
