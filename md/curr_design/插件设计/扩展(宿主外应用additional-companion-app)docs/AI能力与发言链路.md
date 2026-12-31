# AI能力与发言链路

> 扩展根：`webapp/src/composables/{useSpeech,speechPrompts}.js`、`server/lib/speech-agent.cjs`（遗留）、`serve.cjs`（`/api/conn/agent/*`）、`tools/ikemen-go-web/patches/`。
> 宿主契约见 [`扩展与宿主契约.md`](./扩展与宿主契约.md)。

## 一、三条 AI 能力总览

| 能力 | 通道 | 现状 |
|---|---|---|
| 文本（台词/旁白） | 前端组 prompt → `POST /api/conn/agent/chat` → 宿主 `POST /plugin/agentRun {agentName:"plugin-llm", aiConfigKey:"storyMiniGameModel", input:{systemPrompt, userPrompt}}` → `output.text` | ✅ 现役 |
| 语音（角色音色） | `POST /api/conn/agent/tts` → 宿主 `POST /game/streamvoice` → audioProxy → 字节 | ✅ 仅 `clone` 形态可用 |
| 生图 | `POST /api/conn/agent/generate` → `POST /plugin/agentRun {agentName:"field-survival-sprite-gener", …}` | ❌ **缺 `channel:"image"`，当前必失败** |
| 引擎 AI 难度 | 不是大模型：overlay 决策层 + `-aiprofile` argv | ✅ |

## 二、发言链路（单一源在前端）

`webapp/src/composables/speechPrompts.js` 是**提示词唯一真源**（2026-12-06 从 `server/lib/speech-agent.cjs` 平移；放前端是为了 PC / APK 共用一份，避免再用 Java 抄一份必漂移）。

### 链路

```
roleOf(side)  按【实际开打的 charId】反查 roster.storyChars
   └ storyRoles.find(name) 补 skills / voice
buildSpeechRequest({side, kind, role, storyName, worldText, extraContext})
   → { aiConfigKey:'storyMiniGameModel', input:{systemPrompt, userPrompt} }
fetch('/api/conn/agent/chat', {signal: AbortSignal.timeout(timeoutMs)})
   → cleanLine(r.text) → text.slice(0,120)
   → 气泡 / 加载台词 / 结算横幅 + speakLines()
```

任何一步失败/超时都返回 `null`（调用方走兜底），**绝不抛**；`!conn.on || !conn.roster`（纯本地 MUGEN 对战）直接 `null`。

### kind（场合）

| kind | 触发 | 字数 | 用途 |
|---|---|---|---|
| `intro` | 开打加载期（`startMatchSpeech` 预生成） | 20 | P1 入场开场白 |
| `face` | 揭幕（`battleIntro`） | 20 | P2 叫阵（与 intro 必不同句） |
| `random` | 对局中随机（5s 间隔 / 30% 概率，仅 agent 档） | 16 | 交手时脱口而出 |
| `win` | 整场结算 | 24 | 胜者感言（横幅与结算面板共用同一句） |
| `roundStart` | `TF_ROUND`（预生成） | 18 | 回合开场（**双方各一句**） |
| `roundEnd` | `TF_OVER`（预生成） | 18 | 回合结束（胜方一句） |

提示词结构：system = 故事名 + 角色名 + `# 人设`（名字/职业/设定/身份/擅长前 5 个技能）+ `# 世界观`（故事名 + `storyIntro` 前 600 字 + 登场角色前 8）+ 说话方式约束 + 「只输出台词本身，一句话，N 字以内」；user = 【角色】（我方/对手）+【职业】+【当前处境】+【补充上下文】+ 字数与额外要求。

`cleanLine()` 清洗：剥 ``` 围栏 → 去首尾引号（含 `「『`）→ 去「角色名：」前缀（≤12 字）→ 折叠空白。

### 档位与文案源

| 设置 | 取值 | 含义 |
|---|---|---|
| `settings.battle.speech` | `off` / `text` / `voice` / `backend` | 关 / 只出字 / 字 + 本机朗读 / 字 + 后端音色 |
| `settings.battle.narrSource` | `handwritten` / `agent` / `auto` / `smart` | `auto` = 仅生存且该关 `narrSource==="agent"`；`smart` = 非生存或该关 `agent`；`agent` = 恒走 agent |
| 关卡级覆盖 | `survival.json` 的 `stages.N.narrSource` / `bosses.{mini,mid,final}.narrSource` | 缺省 `null` = 跟随系统 |

### 时序与兜底

- **局级四句预生成**（`startMatchSpeech`，仅 agent 档）：`intro` / `face` / `winP1` / `winP2` 各 25s 超时，存 `window.__tfMatchNarr`。
- **加载期**：`showLoadingNarr()` 最多等 `intro` 8s，超时/失败 → 手写池第 1 条（`prepareIntroPair` 洗牌，保证加载期与揭幕两条不同）；揭幕后不再补显/补读（`VO.revealed`）。
- **揭幕**：`battleIntro()` 最多等 `face` 6s → 否则手写第 2 条；`?auto=1` 直接跳过语音/旁白（自动化验证不打断）。
- **结算**：`matchEndLine(winner, waitMs=4000)` 取预生成缓存 → 否则手写 `win/lose` 池；结果缓存 `window.__tfMatchEndLine`（结算面板 `waitMs=0` 复用同一句，不重复请求）。
- **回合**：`prefetchRoundSpeech()` 并发 4 份（`startP1/startP2` 8s、`endP1/endP2` 25s）→ `showRoundStart()` 双方各一句（任一侧失败走兜底，且两条不重复；等待期间回合已结束则作废 `VO.pendingStart`）→ `showRoundEnd(winner)` 胜方一句（最多再等 4s）。
- **兜底池优先级**：`survival.json` / `mapping.versus` 里的 `roundStart` / `roundEnd` 数组 > 内置 `FALLBACK_LINES`；`intro/win/lose` 走 `survival.js` 的 `matchNarrPool` / `matchNarr`。
- 观测点：`__tfSpeechLog`（120 条环）、`__tfMatchNarr`、`__tfRoundSpeech`、`__tfMatchEndLine`、`__tfIntroPair`、`__tfAgentSay`、`__tfShowSpeech`、`__tfTts`。

### 遗留双源（不要在新 kind 里加）

`server/lib/speech-agent.cjs` + `POST /api/conn/agent/speech` 是**旧 `index.html` 的遗留入口**（自带一套 `SPEECH_SYSTEM/PROMPTS/NARR_*`）。当前前端只用 `speechPrompts.js` + `/api/conn/agent/chat`。两套 prompt 长期并存会漂移——新场合一律加在 `speechPrompts.js`。

## 三、语音

### 档位 `voice`（本机朗读）

- APK：原生 `Capacitor.Plugins.Tts`（系统 TTS 引擎，`speak({text, lang:'zh-CN', rate:1.1})` 读完才 resolve，25s 看护）。
- 浏览器：`speechSynthesis`；**Android WebView 没有 `speechSynthesis`**（Chromium issue 40417848），所以 APK 必须走原生插件；Chrome `cancel()` 后立刻 `speak()` 会被吞 → 隔 90ms；优先本地 `zh-CN` 音色（网络音色 15s 截断 + `pause` 怪癖）；必须持有 utterance 引用（被 GC 不回调）。
- 自检：`ttsStatus()` → `{via:'native'|'browser'|'none', available, voices?, error?}`。

### 档位 `backend`（角色音色）

```
playBackend(item)
  charId = item.charId || battle.curP1/curP2
  c = roster.storyChars.find(charId)      // 没有 → {ok:false,'没有该侧的开打角色'}
  v = storyRoles.find(name===c.name).voice  // 没有 voice → {ok:false,'该角色没配置后端音色'}
  effMode = v.referenceAudioPath ? 'clone' : (v.mode || 'clone')
  POST /api/conn/agent/tts {text, speed:1.1, voice:{mode,presetId,referenceAudioPath,referenceText,promptText,mixVoices}}
  → audio/* blob → new Audio(url) 播放（60s 硬上限；pause 视为被清队）
```

- **只有 `clone` 能出声**（后端实测：`mode=text + voicePresetId` 一律 400 `Param Incorrect`；而后端存的 `voiceMode` 常与实际可用形态对不上——林羽/许飞都是 `mode=text` 却带参考音频）→ 「有参考音频一律走 clone」。
- 音色字段来自宿主 `normalizeRole` 的平铺字段组装（`voiceMode/voicePresetId/voiceReferenceAudioPath/voiceReferenceText/voicePromptText/voiceMixVoices` → `voice.{mode,presetId,referenceAudioPath,referenceText,promptText,mixVoices}`）；**名字口径不一致就永远 `novoice`**。
- BFF 侧：`speed` 缺省 1.1、上限 2，LRU 64 缓存（key = `mode|voiceKey|speed|text`，响应头 `X-TTS-Cache`）。
- 失败在实战里**静默**（只写 `__tfVoiceLog` / `__tfSpeechLog`）；设置页「测试语音」(`testBackendSpeech`) 走同一条链但**如实报错**，并标记 `slow`（耗时 > `ROUND_SPEECH_LIMIT_MS` 8s，实战会改用兜底文案）。

## 四、生图（当前不可用）

`serve.cjs` 的 `/api/conn/agent/generate` 组的是旧 sprite agent 契约：

```js
{ agentName: 'field-survival-sprite-gener',
  input: { prompt, systemPrompt, style, refImages, size, aspectRatio } }   // ❌ 缺 channel
```

宿主 `PluginAiChannel.runPluginAiChannel` 的 `channel` **缺省 = `"text"`**，text 分支要 `userPrompt` → 必失败；且 `agentName` 现在只作日志（`PluginAgentRunner` 已删）。

**正确写法**（对齐宿主 image 契约）：

```js
{ agentName: 'field-survival-sprite-gener',            // 仅日志
  input: { channel: 'image', prompt, systemPrompt,     // channel 必填
           style, refImages /* ≤3 */, size: '1K'|'2K'|'4K', aspectRatio,
           matting /* 可选，走 separateGeneratedSpriteBackground */ } }
```

## 五、引擎 AI 难度（不是大模型）

- **决策层**（`patches/src__input.go`，v3）：`AiInput.Update(level, char)` 在 `level>0` 时由 `tfDecide` 接管，按 `t=(level-1)/7` 插值 `attackCooldown / attackChance / aggression / comboLen`；作弊曲线 `m=31/(1-0.45t)`（lv1 0% → lv8 44.2%）。低难度晃动**绝不朝向对手**。
- **野 AI 闸**（`patches/src__char.go`）：`getAILevel()` 钳 0 → 关掉所有角色包内置 AI（如 `Hinako-AI.st` 的 `var(59)` 门，内置 AI 绕过 `AiInput`，不关就管不住）；作弊概率改 `0.11*t`。
- **`-aiprofile` 实参格式**（`settings.aiProfileArgv()`，v3.8.1 恒返回全档绝对值）：
  `c1:c3:c6:c8|d1:d3:d6:d8|<proWildAI 0|1>`，其中 `c=cheat/100`、`d=aggr/100`（4 位小数），档位固定 1/3/6/8，**档内用 `:` 分隔（`loadStart` 用 `,` 拆参数，严禁含逗号）**，第 3 段是职业级野 AI 开关。
  ⚠️ 项目自述 `AGENTS.md` 写的 `aiprofile=<c1>.<c3>.<c6>.<c8>/<d1>.<d3>.<d6>.<d8>` 是旧格式，与代码不符。
- **生存难度**：`survival.json.ai = {start, step, max}` + `survAiAt(stage)`；URL `?ai=` 显式值优先；练习模式恒 0。

## 六、排障

1. 「台词不显示」≠ 没对接：先 `curl -X POST http://127.0.0.1:8100/api/conn/agent/chat -d '{"systemPrompt":"…","userPrompt":"…"}'`（带 `tf_sid` cookie）；模型额度耗尽时全部静默跳过。
2. 看 `window.__tfSpeechLog`：`agent-ok` / `agent-fail`（含 error）/ `roundStart` / `roundEnd` / `backend-novoice` / `tts-none` / `drop`。
3. 「只有 P2 发言」：老版本手机原生 `ConnApi` 把 `/api/conn/agent/*` 全回「暂不支持」→ agent 必失败 → 回合开始兜底只给一条；现版本已透传 `agent/chat` + `agent/tts`。
4. 「没有语音」：查 `settings.battle.speech` 档位 → `ttsStatus()` → 角色 `voice` 字段是否为空 → `__tfVoiceLog`。
5. 改了提示词不用重启 8100（prompt 在前端）；改了 `server/lib/speech-agent.cjs` 也不会影响现役链路。
