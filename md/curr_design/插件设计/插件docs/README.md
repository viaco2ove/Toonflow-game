# Toonflow 插件开发文档

> 基于真实代码分析，与现有 `MiniGameController`、`MiniGameStateManager`、`ScenePlay.vue` 完全对齐。
> 最后更新：2026-12-31
>
> ## ★ 2026-12-31 现状订正（以 `plugins/convoy-doomsday` v0.7.42 + 宿主真实代码为准）
>
> 本目录多数文档成文于 2026-09/10，**部分章节已过期**。落地前以本表 + 宿主源码为准：
>
> | 过期说法 | 现状（2026-12-31） |
> |---|---|
> | 宿主注册插件专属 agent（`PluginAgentRunner` / `runPluginAgent` / 宿主 `agents/plugins.prompts.ts`） | **已整体删除（2026-12-04）**。宿主只提供通用通道 `PluginAiChannel`（text / image / matting / parseJson）；`agentName` 仅日志、不路由；提示词与业务全在插件 `src/agents/` |
> | `task-speaker-agent` / `field-survival-map-gener` 等 agent 名由宿主路由 | 宿主**不认识任何插件 agent 名**。这些名字只在插件自己的 `pluginAgentClient.ts` 里作业务分支标签 |
> | 「统一 15s 超时 `AGENT_TIMEOUT_MS`」 | 已无此常量。`timeoutMs` 由插件传，缺省 text 60s / image 150s，下限 3s |
> | `entry.ts` 用 `tsc -p tsconfig.json` 编译 | **esbuild**：`--outfile=entry.js --bundle=true --format=esm --target=es2020`（`--bundle` 必须） |
> | `entry.py` / Python 后端 subprocess 沙箱 | `entry.py` 已废弃（仅历史插件保留）；后端 entry 是**宿主进程内 Node ESM** |
> | `entry.js` 是「前端入口脚本」 | 前端跑 `ui/game.html`（vite 单文件产物）；`entry.js` 只服务后端 |
> | manifest 的 `type`/`gameType`/`mount`/`permissions` | 当前实现**不读**；有效字段见 [插件设计.md](../插件设计.md) 附录 B |
> | 「9 个 HTTP 路由」 | 实际 **13 条**（+ `mcp` / `realtime` / `events` / `rebuild`） |
> | 异步结果只靠 `state.xxxResult` + `reqId` | 仍有效；但**多并发长任务**要用两段式受理（`pendingOps` + `opId` + `forceSync` + `__respOpId`） |
> | 「前端 ctx 沙箱注入 entry.js」 | 未采用。前端是 iframe + `postMessage`（`tf_plugin_*`），宿主代发 HTTP/WS |
>
> 权威细节在**插件仓**（与代码同仓、持续维护）：
> [`md/curr_design/plugins_docs/插件开发.md`](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件开发.md)
> （含 [插件工作机制](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件补充/插件工作机制(2026-10-07).md)、
> [manifest 声明与宿主消费](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件补充/插件manifest声明与宿主消费.md)、
> [AI 通道与插件侧 Agent](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件补充/插件AI通道与插件侧Agent.md)、
> [数据储存](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件补充/数据储存.t_plugin_session_data.md)）

---

## 文档索引

| 文档 | 内容 | 2026-12-31 状态 |
|------|------|------|
| **[插件前端开发指南.md](./插件前端开发指南.md)** | 早期「前端 ctx 沙箱 + entry.js」设计稿 + **reqId 异步结果配对** | §一~§三 为历史设计；**§四 reqId 仍有效**（已补 opId/pendingOps）；manifest 示例已订正 |
| **[插件后端开发指南.md](./插件后端开发指南.md)** | `entry.ts` 写法、状态读写、奖励发放、AI 类 action | 主体有效；**§10 已重写**（agent 名不再路由 / 两段式 / protocol 声明） |
| **[插件Agent设计指南.md](./插件Agent设计指南.md)** | AI 如何理解插件、如何编排插件行为 | 前九章基于 `entry.py`（历史）；**§10 已按「插件侧 agent」重写** |
| **[插件对话链路设计.md](./插件对话链路设计.md)** | 插件内 NPC/群聊对话如何真实调大模型 | **§4/§5 已订正**为插件侧 `pluginAgentClient` + 编排器/发言器 |
| **[插件API参考.md](./插件API参考.md)** | `ctx` / `plugin` / `api` 类型定义 + `ctx.tsApi.agent.run` | §1~§5 为早期前端 ctx 形态；**§8 已重写为当前 tsApi + PluginAiChannel 契约** |
| **[插件运行时实现.md](./插件运行时实现.md)** | 安装/卸载/启停的后端运行时 | **§1 目录 / §3 路由表已订正**（13 路由、删 PluginAgentRunner） |
| **[插件前端运行时层.md](./插件前端运行时层.md)** | `usePluginRuntime`、命令面板注入、minigame iframe 容器 | 主体有效；已补 `interaction` / `protocol` 消费 |
| **[toonflowTsApi.md](./toonflowTsApi.md)** / **[toonflowJsApi.md](./toonflowJsApi.md)** | 后端 / 前端数据 API | tsApi 已订正（`getTemplate` / `aiConfigKey` / esbuild）；jsApi 主体有效 |
| **[数据变量.md](./数据变量.md)** / **[VueOrHtml.md](./VueOrHtml.md)** | 变量与前端形态 | 参考用 |

### 2026-10-05 更新要点（依据 `toonflow-game-plugins/md/curr_design/toonflow-field-survival/game.md`）

| 主题 | 变化 |
|------|------|
| 插件内对话 | 新增统一链路 `sendTick("sys_chat")` → 后端 `ctx.tsApi.agent.run("task-speaker-agent")` → 真 LLM → `state.chatResult` 按 `reqId` 回推 |
| 插件专属 agent | ~~`task-speaker-agent`（角色发言器）已注册~~ → **2026-12-04 起宿主不再注册/路由任何插件 agent，改由插件侧实现** |
| 新增路由 | `POST /plugin/agentRun`（dev-host 桩代跑 agent，保证 `--conn` 也是真 LLM） |
| 插件数据 | `POST /plugin/data` 支持 `sessionId="all"` → 跨会话共享数据（地图包等资源可独立安装） |
| 异步结果约定 | `/plugin/tick` 回包会被后续 tick 覆盖 → 长耗时结果一律写 `state.xxxResult` + `reqId` 配对（多并发用 `opId` + `pendingOps`） |
| 地图实体 | 实体外观由 `object.gid` 决定，`entity_type` 只决定行为类（NPC/DOOR/CHEST…） |

### 2026-12-13 / 12-17 新增能力（本文档集原先未覆盖）

| 能力 | 说明 |
|---|---|
| **动作协议声明** `contributes.minigame.protocol` | `slowActions` → 后端慢锁（不与帧 tick 互斥）；`immediateActions` → 网页端直发不进保序队列。**宿主不再硬编码插件业务**，未声明时回退 `sys_` 前缀规则 |
| **交互形态** `contributes.minigame.interaction` | `"realtime"`（缺省）/ `"turn-based"`（插件不发 tick）。网页端拼 `?interaction=`；后端不读 |
| **MCP 接入面** `/plugin/mcp` + `contributes.mcpTools` | AI 通过插件自声明的工具操作游戏世界；`kind: action` 与玩家操作同一权威结算链，`kind: read` 走只读快照 |
| **资产外置** | 大图走 `sprite_asset:<id>` / `convoy_img:<key>`，state 只存短引用；`persistSys` 前跑 `migrateSpriteAssetsInline` |
| **`persistSys` 序号守门** `_sysSeq` | DB 序号 > 内存序号 = 内存是旧快照 → 本次拒写（防宿主回滚旧快照覆盖） |

---

## 核心概念

### 插件与小游戏的关系

> ⚠️ 下面的 `type: minigame / panel / standalone` 是**早期设计稿**。当前实现里 manifest **不读 `type`**，
> 插件统一以 `contributes.minigame`（iframe 小游戏）形态落地；panel / standalone 未实现。

Toonflow 的插件系统是**小游戏系统的超集**：

```
插件 (Plugin)
  ├── type: "minigame"     → 挂载到会话界面小游戏面板（与现有 battle/fishing/shop 等平级）
  ├── type: "panel"        → 独立浮层面板（故事主界面之外的独立 UI）
  └── type: "standalone"   → 完全独立页面（不依赖会话 UI）
```

**现有小游戏（如 battle/fishing）其实是内置插件。** 插件系统让你可以把任意小游戏接入同一套运行时。

### 状态分层

Toonflow 会话状态（`session.state`）是 JSON，各层读写路径如下：

```
session.state
├── player
│   └── parameterCardJson       ← 角色参数卡（HP/MP/等级/技能/物品/金币/经验）
├── inventory                   ← 物品栏（{name, kind, rarity}）
├── worldClock                  ← 世界时钟
├── miniGame                    ← 小游戏状态（见下）
├── turnState                   ← 当前回合状态
├── npcs                        ← NPC 运行时状态
└── [vars.*]                    ← 任意自定义变量

miniGame 结构：
{
  session: {
    game_type: "battle" | "fishing" | "field_survival" | ...
    status: "idle" | "preparing" | "active" | "settling" | "finished" | "aborted" | "suspended"
    phase: "ready" | "playing" | "result" | ...
    round: number
    public_state: { ... }       ← 对 AI 可见的游戏状态
  },
  ui: {
    narration: string           ← 当前播报文本（AI 生成）
    state_items: [...]          ← 前端展示的状态条目
    phase_label: string         ← 阶段标签
    rule_summary: string        ← 规则摘要
    input_hint: string          ← 输入提示
    accepts_text_input: boolean
  },
  rulebook: { ... },
  actionLog: [...],
  writeback: { ... },           ← 待写入会话状态的变更
  memorySummary: string
}
```

### 插件在故事对话中的生命周期

```
用户输入 → MiniGameController.handleMiniGameTurn()
           ├── 被动触发（被动模式匹配）→ 自动开启小游戏
           └── 主动触发（#tag 触发）→ 开启小游戏
           ↓
        小游戏状态写入 session.state.miniGame
           ↓
        AI 编排（orchestration → streamlines → streamvoice）
           ↓
        前端 ScenePlay.vue 读取 activeMiniGame → 展开小游戏面板
           ↓
        用户操作 → entry.js 事件总线 → miniGameAction() API
           ↓
        后端 applyAction() → 更新 public_state
           ↓
        writeback 合并到 session.state
           ↓
        结束 → clearMiniGameSession() → 参数卡/物品更新
```

---

## 快速开始

### 第一步：创建插件骨架（2026-12-31 订正）

```
toonflow-game-plugins/plugins/your-plugin/
├── manifest.json       # 必须：id/name/version/main/entry + contributes.minigame（type/entry/protocol）
├── entry.ts            # 必须：后端唯一源码（handle_action），宿主进程内 Node ESM 运行
├── entry.js            # 必须：esbuild --bundle 产物（不入 git、严禁手改）
├── src/agents/         # 插件侧 AI 业务（提示词 / agent 客户端 / 编排器），宿主不持有
├── ui/game.html        # iframe 入口（vue/ 的 vite 单文件产物）
├── vue/                # 前端源码（vite build → ../ui/index.html → 改名 game.html）
├── test-host/          # 可选：最简拟真 host + *.test.mjs（不开浏览器跑 entry 回归）
├── locales/zh-CN.json
└── assets/             # 图片/音频资源（可选）
```

> ⚠️ 早期版本写的 `entry.js`（前端入口）+ `entry.py`（后端）+ `type/panel/standalone` + `mount` + `permissions`
> **均已不是当前形态**：`entry.py` 废弃、manifest 那些字段宿主不读、前端入口是 `ui/game.html`。

### 第二步：注册插件

- **用户安装的插件**：走插件管理器（CLI `python -m toon_plugins plugins -i <plugin>` / 网页上传 `.tbg`），无需改宿主代码。
- **内置小游戏**（battle/fishing 等）：才需要在 `MiniGameStateManager.ts` 的 `miniGameConfigList` 里加配置。
- **命令触发**：`contributes.sidebar[].command`（`#` 开头）由 `PluginExecutor.scanPluginCommands` 动态扫描，宿主零改动。

### 第三步：触发方式

- **用户触发**：侧边栏命令 / 聊天框输入 `#your_game`（`detectGameTrigger` 先扫 RULEBOOKS，再扫插件命令）
- **AI 触发**：由宿主 AI 编排识别 `#tag` 后开启；插件可通过 `public_state` / MCP 工具向 AI 暴露状态
- ~~在 `entry.py` 的 `get_trigger_prompt()` 中告诉 AI 何时开启~~ → `entry.py` 已废弃，触发语义由 manifest + 宿主 rulebook 决定

---

## 现有小游戏类型（参考）

| 类型 | 状态路径 | AI 提示 | 触发标签 |
|------|---------|---------|---------|
| battle | `public_state.enemy_list` | MiniGameIntentService | #战斗 |
| fishing | `public_state.current_status` | MiniGameIntentService | #钓鱼 |
| shop | `public_state.*` | MiniGameSellService | #商城 |
| cultivation | `public_state.*` | MiniGameIntentService | #修炼 |
| alchemy | `public_state.*` | MiniGameIntentService | #炼丹 |
| mining | `public_state.*` | MiniGameIntentService | #挖矿 |
| upgrade_equipment | `public_state.*` | MiniGameIntentService | #强化 |
| task | `public_state.*` | FreeChapterTaskService | #任务 |
| werewolf | `public_state.*` | MiniGameIntentService | #狼人杀 |

**自定义插件**（如 field_survival）只需注册新的 `gameType`，其他流程完全一致。
