# Toonflow TS API

> 参考 [TavoJS API](https://docs.tavoai.dev/cn/guides/javascript-api/) 设计，面向 Toonflow 互动故事游戏的后端插件接口。
>
> ## ★ 2026-12-31 现状订正（本文成文于 2026-09/10，多处已过期）
>
> | 原文 | 现状 |
> |---|---|
> | §1.2 / §2 用 **Python** 签名与 dict 描述 `handle_action` / `context` | 后端是 **TypeScript**（`entry.ts` → esbuild → `entry.js`），`entry.py` 已废弃 |
> | §2.1 tsApi 缺 `getTemplate`、缺第三参 `aiConfigKey`、列「宿主已注册 agent」表 | 已有 `getTemplate`（`sessionId="all"` 命名空间）与 `aiConfigKey`；**宿主已删除 `PluginAgentRunner`，不存在任何「宿主已注册 agent」** |
> | §5.2 标题「entry.py 编写模板」 | 模板本身是 TS，标题与注释里的 python 痕迹应忽略 |
> | §7.1 `fetch('/api/miniGame/action')` | 真实链路：iframe `postMessage`（`tf_plugin_tick` / `tf_plugin_action`）→ 宿主代发 `POST /plugin/tick` 或 WS `/plugin/realtime` |
> | §8「禁止 fs / http / fetch / child_process」 | **不是强制限制**：宿主未使用 `node:vm` 沙箱，entry 在**宿主进程内**以 Node ESM 运行、可用 Node 全部能力。安全边界靠插件来源可信 + 安装审核，**不要把这条当安全保证** |
> | §9.1 / §10「`tsc -p tsconfig.json` 编译」 | **esbuild**：`--outfile=entry.js --bundle=true --format=esm --target=es2020`（`--bundle` 必须） |
> | §9.1「entry.ts 底部自测 + `node entry.js`」 | 仍可用，但更推荐插件自带 `test-host/`（最简拟真 host）+ `*.test.mjs` |
>
> 权威细节在插件仓：[`插件AI通道与插件侧Agent.md`](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件补充/插件AI通道与插件侧Agent.md)、
> [`插件manifest声明与宿主消费.md`](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件补充/插件manifest声明与宿主消费.md)。

---

## 一、概述

Toonflow TS API 是 Toonflow 插件系统的后端 TypeScript API，供插件的 `entry.ts` 使用。每个插件的 `entry.ts`（esbuild 编译为 `entry.js`）提供游戏逻辑、数据处理、AI 能力扩展等功能，与前端 minigame iframe（`ui/game.html`）协同工作。

### 1.1 入口文件约定

插件根目录下必须有 `entry.ts`（编译为 `entry.js`），其中定义以下**可选**的钩子函数：

| 钩子函数 | 说明 | 调用时机 |
|---------|------|---------|
| `on_install(plugin_id, version)` | 安装插件时调用 | 用户安装插件后执行一次 |
| `on_enable(plugin_id, version)` | 启用插件时调用 | 用户开启插件时执行 |
| `on_disable(plugin_id)` | 禁用插件时调用 | 用户关闭插件时执行 |
| `handle_action(action, params, state, context)` | **核心入口**，处理前端插件的请求 | 每次插件操作时调用 |

### 1.2 handle_action 签名（TypeScript，2026-12-31 订正）

```typescript
export async function handle_action(
  action: string,                      // 'init' | 'start' | 'tick' | 'sys_*' | 'ai_*' | ...
  params: Record<string, unknown>,     // 前端 / MCP 传入的参数
  state: Record<string, unknown>,      // 当前插件状态（**由宿主保管并传入**，entry 本身无状态）
  context: PluginGameContext,          // 执行上下文（见 §2）
): Promise<{
  code: number;                        // 0 = 成功
  message: string;
  state: Record<string, unknown>;      // 必须返回，下次调用会传入
  response?: string;                   // 给前端的纯文本回复（旁白/日志）
  actions?: string[];                  // 当前可选动作列表
  data?: Record<string, unknown>;      // ★ 结构化数据（两段式受理回 opId / MCP read 类工具的 structuredContent）
}>
```

> ⚠️ 原文此处的 Python 签名（`async def handle_action(action: str, params: Dict, ...)`）**已过期**。
> `entry.py` 已废弃，宿主只加载 `entry.js`（`entry.ts` 的 esbuild 产物）。
>
> ★ **entry 本身无状态**：每次调用拿传入 `state` 重建、只推进一次。权威状态由宿主内存态保管
> （`PluginStateExecutor.executePluginActionWithState()` 是唯一写入口，DB 只是 ≤2s 滞后的快照）。

---

## 二、context 参数详解（2026-12-31 订正）

`handle_action` 的 `context`（`PluginGameContext`，由 `src/lib/plugins/PluginExecutionContext.ts` 组装）：

```typescript
{
  pluginId: string;                       // manifest.id（运行时一切 scope 按它）
  pluginDir: string;                      // 安装副本绝对路径
  manifest: any;                          // manifest 快照（带 TTL 缓存）
  userId: number;
  sessionId: string;
  roles: any[];                           // 故事运行时角色（与 MiniGameController.setup 同源）
  playerCard?: Record<string, any>;       // 玩家动态卡
  worldId?: number;
  worldName?: string;                     // ★ 故事名：地图/链定义等模板 key 要带它做隔离
  worldBookDigest?: string;               // 常驻世界书摘要（60s TTL 缓存）
  globalBackground?: string;              // 故事全局背景
  dynamicGlobalBackground?: string;       // 故事动态背景（state.memorySummary）
  tsApi: ToonflowTsApi;                   // 见 §2.1
}
```

> ⚠️ 原文此处的 Python dict（`session_id` / `user_id` / `plugin_id` / `chapter_id`）**已过期**：
> 现在是驼峰命名的 TS 字段，没有 `chapter_id` / `plugin_version`。

**示例**：

```typescript
const userId = context.userId;
const sessionId = context.sessionId;
const pluginId = context.pluginId;
const pluginDir = context.pluginDir;
const manifest = context.manifest;
const worldName = context.worldName ?? "";
```

### 2.1 `context.tsApi`（后端插件调宿主的标准能力）★ 2026-12-31 订正

`PluginExecutor` / `PluginExecutionContext` 在调 `handle_action` 前挂上
`context.tsApi = buildToonflowTsApi({ userId, sessionId, pluginId })`
（文件：`src/lib/plugins/toonflowTsApi.ts`；AI 走 `src/lib/plugins/PluginAiChannel.ts`）。

```typescript
interface ToonflowTsApi {
  /** 插件会话数据（t_plugin_session_data，按 userId×sessionId×pluginId×dataKey 隔离） */
  pluginData: {
    get(dataKey: string): Promise<any>;              // 当前会话；无数据 → null
    getTemplate(dataKey: string): Promise<any>;      // ★ sessionId="all" 命名空间；不存在 → null
    set(dataKey: string, value: unknown): Promise<void>;
    list(): Promise<string[]>;
    remove(dataKey: string): Promise<void>;
  };
  /** ★ 插件唯一 AI 能力（通用通道；agentName 仅日志，不参与路由） */
  agent: {
    run(agentName: string, input: PluginAiInput, aiConfigKey?: string)
      : Promise<{ ok: boolean; output?: Record<string, any>; error?: string }>;
  };
}
```

```typescript
// 读/写插件数据
const map = await context.tsApi.pluginData.get('map_data');                    // 当前会话
const tpl = await context.tsApi.pluginData.getTemplate('map_visual:<故事名>');  // all 命名空间
await context.tsApi.pluginData.set('shop_goods', goods);

// 调通用 AI 通道（提示词必须插件自带）
const r = await context.tsApi.agent.run('plugin-llm', {
  channel: 'text',
  systemPrompt: MY_SYSTEM_PROMPT,
  userPrompt: buildUserPrompt(...),
  parseJson: 'object',          // ★ 要 JSON 必须显式传，否则拿到 { text }
  timeoutMs: 25000,
}, 'storyOrchestratorModel');
if (!r.ok) { /* 写 state.xxxResult{ ok:false, error } 回推，不要伪造内容 */ }
```

**要点**

- `pluginData.get` **只读当前会话**的行；CLI 播种的模板在 `sessionId="all"` → 必须 `get` + `getTemplate` 双通道
  （顺序：故事隔离 key → 老全局 key；会话 → `all`）。
- **宿主已删除 `PluginAgentRunner`（2026-12-04）**，原文那张「已注册 agent」表
  （`field-survival-map-gener` / `-shop-gener` / `task-speaker-agent`）**不再存在**；
  这些名字只在插件自己的 `src/agents/pluginAgentClient.ts` 里作业务分支标签。
- `input.systemPrompt` 必须插件自带；`promptCode` 只能引用宿主自己持有的通用提示词；两者都空 → `ok:false`。
- image 通道：`{ channel:'image', prompt, imageBase64?|refImages?（≤3）, style, size, aspectRatio, matting }`；
  宿主优先取 `storyImageModel`，大图自动压 JPEG（q90 / 最长边 1600）。
- 完整输入输出契约、插件侧范式与踩坑见 [插件API参考.md](./插件API参考.md) §8 与插件仓
  [`插件AI通道与插件侧Agent.md`](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件补充/插件AI通道与插件侧Agent.md)。

> ~~（原文此处有「调插件专属 agent」示例 + 「已注册 agent」表 + 「注册新 agent」指引）~~
> **2026-12-04 起全部作废**：宿主不再注册/路由任何插件 agent，也不再持有插件提示词。

---

## 三、state 参数详解

`state` 是插件在当前会话中的持久化状态字典，**由系统自动管理**。插件可以在 `state` 中存储任意数据，下次调用时会自动恢复。

```typescript
if (action === 'init') {
  // 初始化游戏状态
  state['hp'] = 100;
  state['score'] = 0;
  state['enemies'] = [];
  return { code: 0, message: 'ok', state };
} else if (action === 'attack') {
  // 读取状态
  const hp = (state['hp'] as number) ?? 100;
  // 修改状态
  state['hp'] = hp - 10;
  // 返回结果
  return { code: 0, message: 'ok', state, response: `攻击！HP 变为 ${state['hp']}` };
}
```

> 📌 **状态持久化**：修改 `state` 字典后，系统会自动保存。下一次 `handle_action` 调用时，会传入上次修改后的 `state`。

---

## 四、生命周期钩子

### 4.1 生命周期钩子（已废弃）

> ⚠️ `on_install` / `on_enable` / `on_disable` 钩子在当前 Toonflow 实现中**不再调用**。插件激活流程由 `MiniGameController.detectGameTrigger` 统一处理。

如需在插件加载时做初始化，请直接在 `handle_action('init')` 中处理。

---

## 五、插件开发规范

### 5.1 标准目录结构（2026-12-31 订正）

```
my-plugin/                            # 打包为 .tbg / .tpg（zip）
├── manifest.json       # 必须：id/name/version/main/entry + contributes.minigame（type/entry/protocol）
├── entry.ts            # 必须：后端唯一源码（handle_action）
├── entry.js            # 必须：esbuild --bundle 产物（不入 git、严禁手改）
├── src/agents/         # 插件侧 AI 业务（提示词 / agent 客户端 / 编排器）
├── ui/game.html        # iframe 入口（vue/ 的 vite 单文件产物）
├── vue/                # 前端源码（部分纯逻辑可被 entry.ts import，需 --bundle）
├── test-host/          # 可选：最简拟真 host + *.test.mjs
└── locales/zh-CN.json
```

> ⚠️ 原文写的 `entry.js`（前端入口）已不是当前形态：前端入口是 `ui/game.html`，`entry.js` 只服务后端。

### 5.2 entry.ts 编写模板

```typescript
// entry.ts —— 插件后端入口（esbuild --bundle 编译为 entry.js 后由 PluginExecutor 加载）
// ⚠️ 原文标题与注释里的「entry.py」是历史残留：entry.py 已废弃。

interface PluginGameContext {
  pluginId: string;
  pluginDir: string;
  manifest: any;
}

// ============================================================
# 主入口
// ============================================================

export async function handle_action(
  action: string,
  params: Record<string, unknown>,
  state: Record<string, unknown>,
  _context: PluginGameContext,
): Promise<{
  code: number;
  message: string;
  state: Record<string, unknown>;
  response?: string;
  actions?: string[];
}> {
  switch (action) {
    case 'init': {
      state['hp'] = 100;
      state['score'] = 0;
      return {
        code: 0, message: 'ok', state,
        response: '游戏开始！',
        actions: ['攻击', '防御', '寻找食物', '寻找水源'],
      };
    }
    case 'attack': {
      const hp = (state['hp'] as number) ?? 100;
      state['hp'] = hp - 10;
      return { code: 0, message: 'ok', state, response: '攻击！', actions: ['攻击', '防御'] };
    }
    default:
      return { code: 0, message: 'ok', state };
  }
}
```

---

## 六、完整插件示例：野外生存

### 6.1 entry.ts 核心结构

> 完整代码见 `toonflow-game-plugins/plugins/toonflow-field-survival/entry.ts`

```typescript
// handle_action 签名
export async function handle_action(
  action: string,
  params: Record<string, unknown>,
  state: Record<string, unknown>,
  _context: PluginGameContext,
): Promise<{
  code: number;
  message: string;
  state: Record<string, unknown>;
  response?: string;
  actions?: string[];
}> {
  switch (action) {
    case 'init':   // 初始化
    case 'find_food':  // 寻找食物
    case 'find_water': // 寻找水源
    case 'search':     // 搜索周围
    case 'attack':     // 攻击
    case 'defend':     // 防御
    case 'exit':       // 退出
      return { code: 0, message: 'ok', state, response: '...', actions: ['...'] };
  }
}
```

### 6.2 action 处理示例

```typescript
case 'init': {
  const fresh = emptyState();
  fresh.wave = 1;
  fresh.enemies = buildEnemies(1);
  fresh.events.push(`第 1 波来袭！出现了 ${fresh.enemies.length} 只野兽！`);
  fresh.score += 10;
  return {
    code: 0,
    message: 'ok',
    state: fresh,
    response: `野外生存开始！你有 100 点生命值。野兽出现了！`,
    actions: ['寻找食物', '寻找水源', '搜索周围', '攻击', '防御'],
  };
}

case 'attack': {
  tickSurvival(s);
  const aliveEnemies = s.enemies.filter(e => e.hp > 0);
  const enemy = aliveEnemies[0];
  const myDmg = 15 + Math.floor(Math.random() * 10);
  enemy.hp -= myDmg;
  s.events.push(`对 ${enemy.name} 造成 ${myDmg} 点伤害！`);
  s.score += enemy.hp <= 0 ? 20 : 5;
  // 敌人反击...
  return { code: 0, message: 'ok', state: s, response: s.events[s.events.length - 1], actions: ['...'] };
}
```

### 6.3 奖励发放逻辑

```typescript
// 野外生存状态更新逻辑（TS 实现）
function tickSurvival(state: FieldSurvivalState): void {
  state.hunger = clamp(state.hunger - 3, 0, 100);
  state.thirst = clamp(state.thirst - 5, 0, 100);
  if (state.hunger === 0 || state.thirst === 0) {
    state.hp = clamp(state.hp - 10, 0, 100);
  }
  if (state.hp <= 0) state.alive = false;
}

function buildEnemies(wave: number): Enemy[] {
  const count = Math.min(1 + Math.floor(wave / 2), 4);
  return Array.from({ length: count }, (_, i) => ({
    id: `enemy_${wave}_${i}`,
    name: wave >= 3 && i === 0 ? '荒野巨兽' : `野兽 ${i + 1}`,
    hp: 30 + wave * 10,
    maxHp: 30 + wave * 10,
    attack: 5 + wave * 3,
    type: wave >= 3 && i === 0 ? 'boss' : 'beast',
  }));
}
```

---

## 七、前后端交互协议

### 7.1 前端 → 后端（2026-12-31 订正）

iframe **不能**直接 `fetch` 后端（不同源、无 JWT）。真实链路是 `postMessage` 由宿主代发：

```typescript
// 插件前端（iframe 内）
window.parent?.postMessage({ type: "tf_plugin_tick", action, params }, "*");    // 每帧 / 一次性动作
window.parent?.postMessage({ type: "tf_plugin_action", action, params }, "*"); // 玩家一次性动作
```

```
iframe → postMessage → 宿主网页端（ScenePlay.vue，持有 JWT）
   ├─ HTTP：POST /plugin/tick   { sessionId, pluginId, action, params }
   └─ WS ：/plugin/realtime     （服务端权威 tick + 动作 ack + state 推送，主通道）
        ↓
   共享执行层 executePluginActionWithState() → entry.handle_action()
        ↓
   state 推回 → postMessage tf_plugin_state / tf_plugin_data → iframe
```

> ⚠️ 原文的 `fetch('/api/miniGame/action', { pluginId, action, params, sessionId })` **不存在**。
> 动作分流：`immediateActions` 直发，其余进保序队列（上限 32，满则并发发出）；帧 tick 在途时 latest-wins。
> 队列指标见 `window.__pluginActionMetrics`（`waitMs` / `execMs` / `depth`）。

### 7.2 后端返回格式

```typescript
// 成功
{ code: 0, message: 'ok', state: {...}, response: '...', actions: ['...'] }

// 失败
{ code: 1, message: '参数错误', state: {...} }
```

### 7.3 典型交互流程

```
iframe minigame            后端 PluginExecutor         Toonflow 引擎
     │                           │                          │
     │  POST /api/miniGame/action│                          │
     │ ──────────────────────────>│                          │
     │                           │                          │
     │                           │ executePluginAction()     │
     │                           │ import(entry.js)         │
     │                           │ handle_action()          │
     │                           │                          │
     │     {code:0, state:{...}} │                          │
     │ <──────────────────────────│                          │
     │                           │         写入 session.state│
     │                           │                          │
```

---

## 八、TypeScript / JavaScript 标准能力

Toonflow 插件后端运行在 Node.js ESM 环境中，**允许使用以下标准能力**：

| 能力 | 用途 |
|------|------|
| `Math.*` | 数学运算 |
| `Date` / `Intl` | 日期时间处理 |
| `JSON.stringify/parse` | JSON 序列化 |
| `crypto.randomUUID()` | UUID 生成 |
| `async/await` | 异步编程 |
| `console.log` | 日志（用于调试） |

**禁止使用**（安全限制）：
- `fs` / `path`（文件系统访问）
- `http` / `https` / `fetch`（直接网络请求）
- `child_process`（命令执行）
- `eval` / `new Function`（动态代码执行）

> ⚠️ **2026-12-31 订正：以上「禁止」是约定，不是强制。**
> 宿主**没有**使用 `node:vm` 沙箱——`entry.js` 是在**宿主进程内**以 Node ESM 直接 `import` 执行的，
> 技术上可用 Node 全部能力（含 `fs` / `child_process`）。
> 所以安全边界靠**插件来源可信 + 安装审核**，不要把这条列表当安全保证；
> 插件也不应真的去碰宿主文件/网络/子进程（会与宿主互相干扰）。
>
> 另一个与「自包含」相关的硬约束：宿主 `PluginExecutor.isSelfContainedEntry()` 会检查 `entry.js`
> 是否含 `import` / `import()` / `import.meta`——**只有自包含单文件才能走「影子模块」热加载**
> （绕过 Node ESM 同 URL 只求值一次的缓存）。这正是 `--bundle` 必须的第二个原因。

---

## 九、调试与测试

### 9.1 本地测试入口

在 `entry.ts` 中直接运行（需要 ts-node 或编译后运行）：

```typescript
// entry.ts 底部
if (typeof process !== 'undefined' && process.argv[1]?.includes('entry.ts')) {
  (async () => {
    const state = {};
    const ctx = { pluginId: 'test', pluginDir: __dirname, manifest: {} };
    const result = await handle_action('init', {}, state, ctx as any);
    console.log(JSON.stringify(result, null, 2));
  })();
}
```

编译并运行（2026-12-31 订正：**是 esbuild，不是 tsc**）：

```bash
cd plugins/<plugin>
npx esbuild entry.ts --bundle --format=esm --platform=node --target=node18 --outfile=entry.js
node entry.js
```

> `--bundle` 必须（把 `src/agents/*` 与 `vue/src/*` 的相对 import 内联成单文件）。
> 更推荐插件自带 `test-host/`（最简拟真 host，convoy 用 5000 端口）+ `*.test.mjs` 做回归。

### 9.2 通过后端 PluginExecutor 调试

查看已扫描的命令：

```typescript
import { getAllPluginCommands, scanPluginCommands } from '@/lib/PluginExecutor';

await scanPluginCommands(userId);
console.log('已扫描命令:', getAllPluginCommands());
```

---

## 十、常见问题

### Q: handle_action 中抛出异常会怎样？

异常会被捕获并返回 `{ code: 1, message: '...' }`，不会影响 Toonflow 主进程。

### Q: state 的大小有限制吗？

state 存储在 session 状态中，建议单个插件的 state 总大小不超过 1MB。

### Q: 如何在插件间共享数据？

插件间数据隔离，不支持直接共享。如需共享，可通过 Toonflow 游戏状态作为中转。

### Q: handle_action 是同步还是异步的？

`handle_action` 是 `async function`，支持 `await` 异步调用。PluginExecutor 会等待其返回后再处理结果。

### Q: entry.ts 和 entry.js 是什么关系？

`entry.ts` 是插件唯一源码；`entry.js` 是它的 **esbuild 产物**
（宿主统一参数 `--outfile=entry.js --bundle=true --format=esm --target=es2020`），后端 `PluginExecutor` 加载 `entry.js`。
**`entry.js` 不入 git、严禁手改**；改了 `entry.ts` 由三个一致性入口（CLI 装 / 网页装 / vue 启动）自动重建 + 清 `entryModuleCache`。
~~`tsc -p tsconfig.json`~~ 是过期说法。
⚠️ 漏 `--bundle` → 残留相对 import → `ERR_MODULE_NOT_FOUND` → 「entry 模块加载失败」→ 开局永远超时。

### Q: entry.py 还能用吗？

已废弃。`PluginExecutor` 只加载 `entry.js`，不再调用 `entry.py`。旧插件如需迁移，请将 `entry.py` 改写为 `entry.ts`。

### Q: 新增一个 action 后为什么「点了没反应」或「整个游戏卡住」？

没在 `manifest.contributes.minigame.protocol` 里声明：
- 该慢的（调模型/生图）没进 `slowActions` → 走 fast 锁占住帧 tick → 画面冻结；
- 该即时的没进 `immediateActions` → 被前端保序队列压在慢请求后面。
声明了 `slowActions` 后，`sys_` 前缀**不再自动**算慢动作。

### Q: 为什么插件调模型返回 `ok:true` 但字段全是空的？

没传 `parseJson`。text 通道缺省**原文直通**（`output={text}`）；要 JSON 必须显式传 `parseJson:"object"` / `"any"`。

---

## 9. 命令注册与扫描机制

> ⚠️ 此章节内容已迁移到 `插件设计.md` §8.6。本节仅保留 FAQ。

### 设计目标

实现"插件动态注册游戏命令"机制，让插件可声明自己的 `#命令`，运行时被扫描识别并触发对应的插件 minigame，**完全避免硬编码游戏名**。

### 命令声明

插件在 `manifest.json` 的 `contributes.sidebar` 数组中声明命令：

```json
{
  "id": "com.toonflow.minigame-field-survival",
  "name": "野外生存",
  "contributes": {
    "minigame": {
      "type": "field_survival",
      "title": "野外生存",
      "width": 480,
      "height": 640,
      "entry": "ui/game.html"
    },
    "sidebar": [
      {
        "id": "field-survival-cmd",
        "label": "野外生存",
        "command": "#野外生存"
      }
    ]
  }
}
```

- `command` 必须以 `#` 开头
- 用户在聊天框输入 `#野外生存` 时会被识别为插件命令
- `minigame.entry` 是 iframe 入口（前端使用）

### 运行时扫描

后端在 `MiniGameController.detectGameTrigger()` 中：

1. 先扫内置 `RULEBOOKS` 的 `triggerTags`（如 `#战斗`、`#钓鱼`）
2. 未命中时调 `PluginExecutor.scanPluginCommands(userId)` 扫所有**已启用插件**的 `contributes.sidebar[].command`
3. 命中则返回 `{ gameType: 'plugin', pluginId, pluginType, source: 'plugin' }`

`PluginExecutor` 内部缓存 `command → PluginGameContext` 映射，避免重复扫描。

### 插件 minigame rulebook

`RULEBOOKS.plugin` 是内置的"通杀"rulebook，所有插件 minigame 共用：

```typescript
RULEBOOKS.plugin = {
  gameType: 'plugin',
  displayName: '插件小游戏',
  setup: (ctx, sessionId) => ({
    session_id: sessionId,
    game_type: 'plugin',
    plugin_id: ctx.pluginId,
    plugin_type: ctx.pluginType,
    public_state: {
      plugin_id: ctx.pluginId,
      entry: ctx.manifest.contributes.minigame.entry,
      title: ctx.manifest.contributes.minigame.title,
      width: ctx.manifest.contributes.minigame.width,
      height: ctx.manifest.contributes.minigame.height,
    },
    status: 'active',
    can_quit: true,
  }),
};
```

- `setup` 上下文从 `root._pluginManifest` 取（detectGameTrigger 写入）
- `public_state.plugin_type` 写入 manifest 的 `contributes.minigame.type`，前端用此识别插件入口

### entry.ts 标准契约

插件必须导出：

```typescript
export async function handle_action(
  action: string,           // 'init' | 'find_food' | 'attack' | ...
  params: Record<string, any>,
  state: Record<string, any>,    // 上一次返回的 state（自动持久化）
  context: { pluginId: string; pluginDir: string; manifest: any }
): Promise<{
  code: number;            // 0=成功，非0=失败
  message: string;
  state: Record<string, any>;    // 必须返回，下次调用会传入
  response?: string;       // 给前端的纯文本回复（旁白/日志）
  actions?: string[];      // 当前可选动作列表
}>;
```

### 数据流

```
用户输入 "#野外生存"
  ↓
MiniGameController.handleMiniGameTurn
  ↓
detectGameTrigger (扫插件命令 → 命中)
  ↓
RULEBOOKS.plugin.setup (写入 public_state.plugin_type = "field_survival")
  ↓
前端 ScenePlay 收到 meta.miniGame.publicState
  ↓
pluginMinigameView.iframeUrl = pluginAssetUrl(pluginId, entry)
  ↓
iframe 加载 ui/game.html
  ↓
iframe 内游戏 → postMessage → 后端 (TODO: postMessage 协议)
```

### Q: 已禁用的插件的命令还能触发吗？

不能。`scanPluginCommands` 只扫 `enabled && status === 'installed'` 的插件。禁用后命令自动失效。

### Q: 多个插件声明同一个命令怎么办？

后端**先到先得**：先扫到的插件命令会覆盖后扫到的同名命令。建议插件作者避免命令冲突。

### Q: 如何调试扫描结果？

`PluginExecutor.getAllPluginCommands()` 返回所有已扫命令数组，可用于日志输出。
