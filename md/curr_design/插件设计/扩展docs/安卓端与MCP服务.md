# 安卓端与MCP服务

> 扩展根：`android_h5/`（Capacitor 7 工程）、`android_h5/android/app/src/main/java/com/viaco/toonfighting/mcp/*.java`、`server/lib/mcp-tools.cjs`、`webapp/src/composables/capacitorShim.js`。

## 一、工程形态

| 项 | 值 |
|---|---|
| 框架 | Capacitor **7.4**（`@capacitor/core|cli|android`）+ `@capacitor/screen-orientation` |
| appId / appName | `com.viaco.toonfighting` / `Toon Fighting`；`webDir: www`；`server.androidScheme: https`；`allowMixedContent: false`；`adjustMarginsForEdgeToEdge: force` |
| 同步 | `node sync.mjs` 把站点文件复制进 `www/`：`rootFiles`（`index.html`、`vfs.js`、`ff-decode.js`、`wasm_exec.js`、`ikemen.wasm`、`assets/ui/{johnny-walk.png,sasuke-run.png,load-bg.jpg,load-bg-neon.jpg}`）+ `dist/` 整目录（存在才带）+ **`ikemen-fs/` 全量**（排除 `*.bak*`） |
| 打包 | `npm run apk:debug` = `sync.mjs` + `npx cap sync android` + `gradlew assembleDebug` → `android/app/build/outputs/apk/debug/app-debug.apk`（约 84MB） |
| 构建环境 | `JAVA_HOME` 必须指 `D:\Users\viaco\.jdks\jdk-21.0.10+7`（PATH 里的 java 1.8 无关）；`android/local.properties` 写 SDK 路径（被 gitignore，换机器要重写）；gradle wrapper 用本地缓存 `gradle-8.14-all.zip`；`android/build.gradle` 前置阿里云镜像 |
| 铁律 | 改了 web 层文件（`webapp/src` / `ikemen-fs` / wasm / lua）**必须**重跑 `sync.mjs && npx cap sync android` 才进 APK；`www/`、`android/app/build/`、`local.properties` 在 `.gitignore` 里，`android/` 平台源码要提交 |

## 二、原生服务（`127.0.0.1:7073`）

APK 里 WebView 没有同源 API 服务端，`capacitorShim.installCapacitorFetchShim()` 把 **`^(?:\./|\/)?(api\/|packs\/)`** 的 fetch 重写到 `localStorage['tf-mcp-base'] || 'http://127.0.0.1:7073'`（非原生环境直接返回，不劫持）。

服务由 `McpPlugin`（Capacitor 插件 `Mcp`）在 `load()` 时按配置启动；路由分发顺序：

```
OPTIONS → 204
/mcp | / | /sse  → 仅 POST（否则 405 {"ok":false,"error":"MCP 端点只接受 POST"}）→ handleMcp
/health           → {ok, port, enabled, tools, packs}
ConnApi           → /api/conn/*
AvatarApi         → /api/role-avatar/*、/api/portrait/*、/api/pose/*、/api/anim/*
PackApi           → /api/assetpacks、/api/packs/:dir/*、/packs/:dir/*（含 /char.json）
其它              → 404
```

设置页 JS 接口：`Capacitor.Plugins.Mcp.getStatus() / setEnabled(bool) / setPort(n) / setBackendUrl(url) / login(user, pwd)`。

**配置持久化**（`McpConfig`，`SharedPreferences`）：`enabled`、`port`、`backendUrl`、**`token`、`user`、`password`**、`boundPackId`、`boundSessionId`。⚠️ 与 PC「token 只在内存」不同，APK 把 token 和**明文密码**落盘。

## 三、MCP

- 传输：**JSON-RPC 2.0 over HTTP**，`POST /mcp`（单条 → 对象；批量数组 → 数组；全为通知 → `202` 空体；`GET` → 405）。无状态，不推 SSE。
- 方法：`initialize`（`protocolVersion: "2024-11-05"`、`capabilities.tools.listChanged=false`、`serverInfo: toon-fighting-android 1.0.0`）、`notifications/initialized`（不回）、`ping`、`tools/list`、`tools/call`、`prompts/list`。
- **工具目录唯一事实源**：`server/lib/mcp-tools.cjs`（纯数据、零依赖），Android 转成 `McpTools.java` 常量。**PC 端 `serve.cjs` 没有 `/mcp` 端点**——MCP 只在手机上。

### 工具清单（13 个 + 1 prompt）

| 工具 | 参数 | 执行方式 | 现状 |
|---|---|---|---|
| `list_asset_packs` | — | `callGame("listPacks")` | ❌ 桥缺失 |
| `get_asset_pack` | `packId` | `callGame("getPack")` | ❌ |
| `select_asset_pack` | `packId` | `callGame("selectPack")` → 成功后 `config.setBoundPackId` | ❌ |
| `get_current_asset_pack` | — | `callGame("currentPack")` | ❌ |
| `list_installed_packs` | — | 原生 `PackStore.listPacks()` | ✅ |
| `install_asset_pack` | `source`（zip/目录绝对路径）, `packId?` | 原生 `PackStore.install` | ✅ |
| `uninstall_asset_pack` | `packId` | 原生 `PackStore.uninstall` | ✅ |
| `list_story_sessions` | — | `callGame("listSessions")` | ❌ |
| `get_story_session` | `sessionId` | `callGame("getSession")` | ❌ |
| `bind_story_session` | `sessionId`, `packId?` | **原生直写**（会话列表查标题 → `getSessionMeta` 取 worldId → `conn.putSessionData(sid,"tf_fight_bind")` + `config.setBound*`）+ best-effort `callGame("bindSession", 15s)` 通知页面 | ✅（页面未就绪只带 `note`） |
| `get_current_story` | — | `callGame("currentStory")` | ❌ |
| `get_config` | — | 原生 `McpConfig.toPublicJson()` | ✅ |
| `set_config` | `enabled?`, `port?`, `backendUrl?`, `login?{user,password}` | 原生改配置（登录走 `ConnApi`） | ✅ |
| prompt `asset_pack_overview` | — | 概览提示词 | ✅ |

### 与 WebView 的执行桥（两步）

`McpExecutor.callGame(fn, argsJson, budgetMs=90_000)`：

1. `evalRaw("window.__tfMcpCall({id,fn,args})")` → 期望 ack 含 `accepted`（WebView 的 `evaluateJavascript` **不 await Promise**，直接调只能拿到 `"[object Promise]"`）。
2. 每 200ms 轮询 `window.__tfMcpResults[id]`，落地即取并 `delete`；**总预算** 90s（`bindSession` 用 15s），单次 eval 10s 上限；超时清结果位并返回 `null`。

### 现状缺口（重要）

**Vue 版（`webapp/src`、`dist/`）没有实现 `window.__tfMcp` / `__tfMcpCall` / `__tfMcpResults`**——这三个桥只存在于旧单文件页 `index.html.orig-backup`。因此上表 7 个 `callGame` 工具在当前 APK 上会返回「`__tfMcpCall` 不可用」/「游戏未响应」/「没有这个会话」。

**修复方向**：在 `webapp/src` 加一个 `mcpBridge.js`（`main.js` 里 `installCapacitorFetchShim()` 之后装配），实现：

```js
window.__tfMcp = { listPacks, getPack, selectPack, currentPack,
                   listSessions, getSession, bindSession, currentStory };
window.__tfMcpResults = {};
window.__tfMcpCall = ({ id, fn, args }) => {
  Promise.resolve(window.__tfMcp[fn](...(args || [])))
    .then((r) => { window.__tfMcpResults[id] = r; })
    .catch((e) => { window.__tfMcpResults[id] = { ok: false, error: String(e && e.message || e) }; });
  return 'accepted';
};
```

各 `fn` 的返回结构直接照 `index.html.orig-backup` 里同名实现对齐（`selectPack` 需返回 `{ok, id}`，其余返回数组/对象）。

## 四、其它原生能力

- **TTS**（`TtsPlugin.java`，Capacitor 插件名 `Tts`）：`speak({text, lang, rate})` / `status()`；用系统 `TextToSpeech`。⚠️ **targetSdk ≥ 30 必须在 `AndroidManifest.xml` 的 `<queries>` 声明 `TTS_SERVICE`**，否则绑定不到引擎。Android WebView **没有 `speechSynthesis`**（Chromium issue 40417848），所以 APK 的 `voice` 档只能走它。
- **资产集**（`PackStore`）：设备本地仓库（安装 zip / 复制目录、卸载、列举），与 PC 的 `map_design` **完全独立**；资产集文件靠 `push-pack` 推到手机。
- **图片**（`AvatarApi`）：`/api/role-avatar`（后端头像代理）、`/api/portrait`、`/api/pose`、`/api/anim`；APK 里 `<img src="/api/...">` **不过 fetch 劫持**，必须走 `resolveImgSrc` / `hydrateImgSrcs` 换 blob URL。

## 五、Android 与 PC 的行为差异

| 项 | PC（`serve.cjs`） | Android（原生） |
|---|---|---|
| 登录态 | 内存 `sessions` + HttpOnly cookie `tf_sid` | `SharedPreferences`（token + **明文密码**） |
| `/api/conn/register` | 真注册（`/other/register`） | **转 `login()`**，新账号会失败 |
| `/api/conn/sessions/:sid/messages` | 支持 | `notSupported("messages")` |
| `/api/conn/agent/generate` / `agent/speech` | 支持（generate 当前另有缺陷） | `notSupported("agent")` |
| `agent/chat` 读超时 | 70s | 45s |
| `/api/engine/*`（原生引擎档） | 支持 | 无 |
| MCP | 无 | `POST /mcp` |
| 资产集来源 | `map_design` + 登记簿 | 设备本地 `PackStore` |
