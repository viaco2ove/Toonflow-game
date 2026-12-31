# 扩展BFF接口参考

> 扩展根 `serve.cjs`（PC）与 `android_h5/.../mcp/*.java`（APK）提供**同构**的 `/api/*` 接口：前端只打同源（或被重写后的原生地址）`/api/*`，永远不直接连宿主。
> 行号以 2026-12-31 为准。

## 一、通用约定

| 项 | 约定 |
|---|---|
| 响应 | JSON：`Content-Type: application/json; charset=utf-8` + `Cache-Control: no-store`（`json()`，`serve.cjs:335`） |
| 错误 | **绝大多数是 HTTP 200 + `{ok:false, error, what?}`**（`fail()`）；少数本地接口用 400（参数不合法）/404（未知 API）/503（未开 `--conn`） |
| 未知路由 | `/api/*` 里未命中 → `404 {ok:false, error:"未知 API: <path>"}` |
| `--conn` | 未开时，所有 `/api/conn/*` → `503 {ok:false, error:"未启用 --conn"}`；开了但 `.env` 缺 `game_app_service_url` → `200 {ok:false, error:".env 缺 game_app_service_url"}` |
| 鉴权 | `/api/conn/*` 用**请求 cookie 里的 `tf_sid`** 找内存会话取后端 token；没有会话则回落到 `.env auth_token` |
| 静态 | 除 `.wasm`（`public, max-age=604800, immutable`）外一律 `no-store`；支持 `Range` |
| 红线 | **对局进行中前端不发任何 `/api` 请求**（`serve.cjs:26`） |
| 降级 | 后端不可达时全部 `{ok:false}`，页面回落本地模式（纯兜底角色 + 手写旁白） |

## 二、本地接口（不依赖 `--conn`）

| 方法 | 路径 | 响应 | 说明 |
|---|---|---|---|
| GET | `/api/assetpacks` | `{ok, packs, fallbackChars, localChars, packChars, charMeta, story}` | 扫 `map_design/*/pack.json` + 合并 `assets/assetpacks/index.json` 登记簿；`packChars[key]` 是**资产集自己**的可跑角色；`charMeta` 汇总各包 `char.json`（职业/roleType/关键帧模式）；`localChars` 是旧字段（= 兜底角色） |
| GET | `/api/packs/:dir` | `{ok, meta}` / `{ok:false,error}` | 资产集元数据（pack/story/roster/mapping）；优先登记目录，再回落 `map_design` |
| GET | `/api/packs/:dir/chars` | `{ok, dir, chars}` | 资产集下真实存在的角色目录（查看器用它把「本地选文件夹」反查成 `(pack, charId)`） |
| GET | `/api/packs/:dir/files` | `{ok, dir, baseUrl, files, chars, pool, defs}` | **挂载用**：`files` 是 `vpath → 字节数`，`baseUrl` 是 HTTP 根，`defs[charId] = "chars/<id>/<def>"`（与目录同名优先） |
| GET | `/api/packs/:dir/select.def` | `text/plain` | 按资产集自己的 `chars/` **现生成**的名单，运行时以挂载方式盖住兜底那份 |
| POST | `/api/packs/register` | `{ok, pack}` | body `{dirName, pack, story, roster, mapping}`；只落 4 个元数据 JSON 到 `assets/assetpacks/<packId>/` 并写登记簿，**不拷引擎资产、不上传后端**；同 id 幂等覆盖 |
| POST | `/api/charmeta` | `{ok, ...}` | 写角色资产标记 `char.json`（ff-studio 查看器按钮用） |
| GET | `/api/portrait/:charId?pack=` | `image/png` 或 `{ok:false,error}` | 从角色包 SFF 解 `9000,0` 头像；`charId` 白名单 `[A-Za-z0-9_'-]+`；资产集优先、兜底其次 |
| GET | `/api/anim/:charId/:action?pack=` | `{ok, charId, action, w, h, frames:[{png(base64), ms}]}` | AIR 动作帧序列（选人屏大头像区播放）；进程内 `ANIM_CACHE` |
| GET | `/api/pose/:charId?pack=` | `image/png` | 站立姿势单帧（动作 0 首帧），无动作帧回退 `9000,0` 头像；与 anim 共用缓存 key |
| GET | `/api/role-avatar/<OSS 相对路径>` | `image/webp`（有 sharp）/ 原图 | toonflow 角色头像代理：后缀白名单 `png/jpg/webp/gif`；`sharp` 缩到 192×192 `fit:cover position:top`、webp q82；**动图 webp 用 `animated:true`**（否则退化成死图）；`thumbCache` 缓存；动图 `max-age=86400`、静态 `3600`；前端用 `?v=` 破缓存（服务端会剥 query） |

## 三、`--go` 原生引擎调度接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/engine/status` | `engineStatus()`：前端先探测 `supported+available`，不满足就回落 wasm |
| POST | `/api/engine/start` | body 为前端 `startEngine` 构造的 argv（直通 spawn 原生 `Ikemen_GO.exe`） |
| POST | `/api/engine/stop` | 结束原生对局 |
| POST | `/api/engine/key` | 注入按键（常驻 PowerShell 吃 stdin 行 → `keybd_event`） |

## 四、`--conn` 联动接口

| 方法 | 路径 | 响应 | 宿主调用 |
|---|---|---|---|
| GET | `/api/conn/status` | `{ok, connected, backendVersion, sessions, user, viaSession}` | `GET /other/version` + `POST /game/listSession {limit:100}` |
| GET | `/api/conn/sessions` | `{ok, sessions}` 或 `{ok, cached:true, sessions}` | `POST /game/listSession {limit:100}`（**60s 缓存**） |
| GET | `/api/conn/sessions/:sid/messages` | `{ok, meta, messages, done}` | `POST /game/getSession {sessionId, messageLimit:50}`，NDJSON 重组 |
| GET | `/api/conn/sessions/:sid/roles` | `{ok, worldId, worldName, intro, roles[]}` 或 `{ok:true, roles:[], note}` | `getSessionMeta` → `getWorld` → 合并 `playerRole` → `normalizeRole` |
| GET | `/api/conn/session-data/:sid/:key` | `{ok, key, value, updatedAt}` | `POST /plugin/data {op:"get"}` |
| PUT | `/api/conn/session-data/:sid/:key` | `{ok, merged:true}` | body `{"value": …}`；**800ms 同 key 合并**后 `POST /plugin/data {op:"set"}` |
| POST | `/api/conn/agent/chat` | `{ok, text}`（≤400 字）或 `{ok:false, error, output?}` | `POST /plugin/agentRun {agentName:"plugin-llm", aiConfigKey, input:{systemPrompt, userPrompt}}`，超时 70s；`systemPrompt` 必填、`userPrompt` ≤2000 |
| POST | `/api/conn/agent/tts` | 音频字节（`X-TTS-Cache: hit\|miss`）或 `{ok:false,error}` | `POST /game/streamvoice` → `audioUrl` → 取回字节；见 §五 |
| POST | `/api/conn/agent/generate` | `{ok, image}` 或 `{ok:false, error}` | `POST /plugin/agentRun {agentName:"field-survival-sprite-gener", input:{prompt(≤800), systemPrompt(≤600), style, refImages(≤3), size, aspectRatio}}` —— **当前不可用**（缺 `channel:"image"`） |
| POST | `/api/conn/agent/speech` | `{ok, text}` | **遗留**：prompt 由 `server/lib/speech-agent.cjs` 组装；只有旧 `index.html` 在用 |
| POST | `/api/conn/login` / `/api/conn/register` | `{ok, user:{id,name}}` + `Set-Cookie: tf_sid=…; HttpOnly; SameSite=Lax; Max-Age=180d` | `/other/login`、`/other/register`（注册校验：账号 2–32、密码 6–64） |
| GET | `/api/conn/story` | `{ok, source:"map_design", story}` / `{ok, source:"env", story:{storyName,sessionId,worldId}}` / `{ok:false,error}` | 纯本地：`--story` 读 `map_design/<故事名>/story.json`；否则读 `.env game_app_sessionId` |

## 五、TTS（`/api/conn/agent/tts`）细节

- 入参：`{text(≤300), speed?, voice:{mode, presetId, referenceAudioPath, referenceText, promptText, mixVoices}}`。
- **模式重判**：只要 `voice.referenceAudioPath` 非空就**强制 `mode:"clone"`**（后端实测：preset + `voicePresetId` 一律 400 `Param Incorrect`）。其余按 `mode` 走 `text`（要 `presetId`→`voiceId`）/ `mix`（要 `mixVoices`）/ `prompt_voice`（要 `promptText`），缺配置直接 `{ok:false, error:"该角色没有配置…"}`。
- `speed` 缺省 1.1，上限 2。
- 缓存 key = `mode|voiceKey|speed|text`，**LRU 上限 64**（超限删最早插入的 key），命中直接回字节。
- 链路：`/game/streamvoice`（超时 90s）→ `audioUrl`（audioProxy，URL 自带 token）→ `fetch` 取字节（<512B 判异常）→ 回前端。
- 顺带发给宿主的 `use_cache:true` **会被宿主 zod 静默 strip**（不在 schema 内）。

## 六、缓存与节流一览

| 缓存 | 位置 | 键 | 失效 |
|---|---|---|---|
| 会话列表 | BFF 内存 `sessionsCache` | — | 60s TTL |
| pluginData 写合并 | BFF 内存 `setMerge` | `sid::key` | 800ms 定时器（后写覆盖前写） |
| 动作帧 | BFF 内存 `ANIM_CACHE` | `pack\|charId\|action` | 进程内不失效（角色包不热更） |
| TTS | BFF 内存 `TTS_CACHE` | `mode\|voiceKey\|speed\|text` | LRU 64 |
| 头像缩略 | BFF 内存 `thumbCache` | `rel@192[@anim]` | 进程内不失效 |
| 登录会话 | BFF 内存 `sessions` | `tf_sid` | 180 天 |

## 七、Android 原生对照（`127.0.0.1:7073`）

APK 里 `capacitorShim.js` 把 `/api/*` 与 `/packs/*` 的 fetch 重写到原生服务（基址取 localStorage `tf-mcp-base`，默认 `http://127.0.0.1:7073`）。

| 路由 | 原生实现 | 与 PC 的差异 |
|---|---|---|
| `/api/conn/status`、`sessions`、`sessions/:sid/roles`、`session-data/*`、`login`、`story` | `ConnApi.java` | 语义对齐；token/user/**password** 持久化在 `SharedPreferences`（`McpConfig`），不是内存 cookie |
| `/api/conn/sessions/:sid/messages` | `ConnApi` → `notSupported("messages")` | **不支持** |
| `/api/conn/register` | `ConnApi:69` 直接转 `login()` | **实际只调 `/other/login`**，新账号注册会失败 |
| `/api/conn/agent/chat` | `ConnApi.agentChat` | 读超时 45s（PC 70s） |
| `/api/conn/agent/tts` | `ConnApi.agentTts` | 同链路（streamvoice 90s → audioUrl → 字节），LRU 64 |
| `/api/conn/agent/generate`、`agent/speech` | `ConnApi:74` → `notSupported("agent")` | **不支持** |
| `/api/assetpacks`、`/api/packs/*`、`/packs/<dir>/…`（含 `/char.json`） | `PackApi.java` + `PackStore` | 资产集是**手机本地独立数据**（安装/卸载/推送），不是 PC 的 `map_design` |
| `/api/portrait/*`、`/api/anim/*`、`/api/pose/*`、`/api/role-avatar/*` | `AvatarApi.java` | 与 PC 同构（缺 `FFDecode` 时前端自己解码兜底） |
| `/api/engine/*` | 无 | 原生引擎档只在 PC |
| `POST /mcp` | `McpHttpServer`（JSON-RPC） | PC 端**没有** MCP 入口，见 [`安卓端与MCP服务.md`](./安卓端与MCP服务.md) |
