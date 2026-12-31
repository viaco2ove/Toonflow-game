# 扩展docs
这里的扩展是 additional companion app（额外的配套应用） 而不是业界的 extension。

本目录记录**「扩展」**（additional companion app）这一类形态的设计与实现：**不安装进宿主 `toonflow-game-app`、不占用插件槽位，而是作为独立终端，通过宿主对外的 HTTP 接口借用账号、会话、故事角色、AI 与语音能力**。

当前只有一个扩展：**Toon-Fighting-web**（网页版 AI 格斗终端，Ikemen GO 引擎 wasm + Vue 前端 + 自写 BFF）。

- 扩展根目录：`D:\Users\viaco\tools\Toonflow-game\Toonflow-game-plugin-ex\Toon-Fighting-web`（下文简称**扩展根**）
- 对接的宿主版本：`toonflow-game-app` **1.0.37**（`package.json` 的 `description` 声明）
- 插件体系文档在同级 [`../插件docs/`](../插件docs/README.md)、总纲在 [`../插件设计.md`](../插件设计.md)；本目录只写扩展，不重复插件契约

---

## 一、扩展是什么（一句话）

| | 插件 | 扩展（本目录） |
|---|---|---|
| 安装 | zip 装进宿主 `plugins/`，宿主读 `manifest.json` | 不安装，独立进程/独立站点 |
| 运行位置 | 宿主进程内（`entry.ts` bundle）+ 宿主 Web 的 iframe | 自己的浏览器页面 + 自己的 BFF（`serve.cjs`）+ 自己的引擎 |
| 状态 | `plugin_state`（宿主内存态 + 落盘）、`t_plugin_session_data` | 直接读写宿主的 `t_plugin_session_data`（`pluginId` 命名空间），不写 `plugin_state` |
| AI | `ctx.tsApi.agent.run`（进程内） | HTTP `POST /plugin/agentRun`（宿主通用通道） |
| 协议声明 | `contributes.minigame.protocol` / `mcpTools` | 无（扩展没有 manifest，宿主不知道它存在） |

详见 [`与插件体系的边界与接入建议.md`](./与插件体系的边界与接入建议.md)。

---

## 二、文档索引

| # | 文档 | 内容 | 什么时候读 |
|---|---|---|---|
| 1 | [`扩展总体架构.md`](./扩展总体架构.md) | 运行形态 A/B/C/D、进程与模块、数据流、目录地图、端口与依赖 | 第一次接触扩展 |
| 2 | [`扩展与宿主契约.md`](./扩展与宿主契约.md) | 扩展实际调用的 9 个宿主端点、鉴权模型、字段口径、现状偏差 | 改联动 / 排查接口 400 |
| 3 | [`扩展BFF接口参考.md`](./扩展BFF接口参考.md) | `serve.cjs` 全部 `/api/*` 路由（本地 / conn / engine）+ Android 原生对照 | 写前端、调 BFF |
| 4 | [`故事联动与数据模型.md`](./故事联动与数据模型.md) | 会话→角色→绑定→开打→结算全链、`tf_fight_roster` / `tf_fight_bind`、`normalizeRole` 双实现 | 改角色/绑定/结算 |
| 5 | [`资产集与VFS挂载.md`](./资产集与VFS挂载.md) | 兜底层 vs 资产集、6 个元数据 JSON、登记流程、VFS 三层读取、manifest 铁律 | 加角色包 / 改资源 |
| 6 | [`引擎启动与信号协议.md`](./引擎启动与信号协议.md) | wasm 启动分支、argv 全表、turns 摊命、`TF_*` 信号、结算双通道、自愈链 | 改引擎对接 / 排查黑屏 |
| 7 | [`AI能力与发言链路.md`](./AI能力与发言链路.md) | 发言 agent（提示词单一源）、TTS 后端音色、生图契约缺口、引擎 AI 难度与野 AI 闸 | 改台词 / 语音 / 难度 |
| 8 | [`前端结构与构建.md`](./前端结构与构建.md) | Vue+Pinia 结构、装配与 boot 链、URL 参数、探针观测点、localStorage、构建与 302 | 改前端 |
| 9 | [`安卓端与MCP服务.md`](./安卓端与MCP服务.md) | Capacitor 7 工程、原生 7073 服务、fetch 重写、MCP 15 工具与执行桥 | 改 APK / MCP |
| 10 | [`运维排障与红线.md`](./运维排障与红线.md) | 启动档位、.env 键、7 条红线、症状→处置速查、探针脚本、已知缺陷 | 出问题先看这里 |
| 11 | [`与插件体系的边界与接入建议.md`](./与插件体系的边界与接入建议.md) | 插件 vs 扩展逐项对比、改造成插件的差距清单、宿主侧应稳定的事项 | 决策形态时 |

---

## 三、现状缺口速览（2026-12-31 代码核对）

以下均为**读扩展与宿主源码核实**的结论，不是推测。修复建议写在对应文档里。

| 级别 | 问题 | 位置 | 影响 |
|---|---|---|---|
| 阻断 | `normalizeRole` 里 `const card = {}` 之后又赋值 → 运行时 `TypeError`，被 `/roles` 路由的 try 吞掉 | `serve.cjs:351-352` | PC 端 `GET /api/conn/sessions/:sid/roles` 只要角色表非空就恒返回 `{ok:false}`；Android 的 `ConnApi.java` 版本正常 |
| 高 | 生图请求未带 `channel:"image"`，宿主默认走 text 分支（缺 `userPrompt` 必失败）；且 `agentName` 在宿主只作日志 | `serve.cjs:740-770` | `/api/conn/agent/generate` 在当前宿主（1.0.37+）不可用 |
| 高 | MCP 执行桥 `window.__tfMcp` / `__tfMcpCall` / `__tfMcpResults` 只存在于旧单文件页，Vue 版（`webapp/src`、`dist/`）未实现 | `McpExecutor.java:366-410` vs `webapp/` | APK 上 8 个依赖 `callGame` 的 MCP 工具全部失效 |
| 中 | 项目自述 `AGENTS.md` 已过期：仍写「无 package.json、无构建脚本、无 git 仓库」「index.html 唯一页面」「发言走 `/api/conn/agent/speech`」，标题「四条机制」实为 17 条 | `AGENTS.md:7,21,31,76` | 照它改代码会走错入口 |
| 低 | `vite.config.js` 注释写 serve.cjs 默认端口 8105，实际 8100 | `webapp/vite.config.js` | 误导 |
| 低 | 传给 `/game/streamvoice` 的 `use_cache` 不在宿主 zod schema 内，被静默 strip（无害但无效） | `serve.cjs` tts 段 / `routes/voice/preview.ts:1615` | 以为开了缓存其实没开 |

---

## 四、事实来源与校验口径

- **代码核对**（本目录的权威来源）：扩展根的 `serve.cjs`、`webapp/src/**`、`vfs.js`、`server/lib/*.cjs`、`android_h5/android/app/src/main/java/**`；宿主的 `src/routes/**`、`src/lib/plugins/PluginAiChannel.ts`、`src/middleware/middleware.ts`、`src/router.ts`。
- **项目自述**（可能过期，已在文中标注）：扩展根 `AGENTS.md`、`README.md`、`md/curdesign/**`。凡与代码冲突，**以代码为准**，并在文档里写明冲突点。
- 行号以 2026-12-31 的工作区文件为准，改动后需重新核对。
