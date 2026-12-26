# ai-doubao_章节_极速_1

> 这是豆包的分析与建议，不代表已采纳。全部数据来自 `logs/req` 真实抓包与 `app-2026-12-25.log`，代码位置已标注。

## 一、结论先行：现在的「极速」砍错了对象

极速档只做了一件事——**减资源**，而且减掉的正好是「发生」，最大的那一块一点没动。

三份章节判定抓包的字段级体积（单位：字符）：

| 字段 | 未设置（10 条） | 未设置（10 条 + facts） | 极速（3 条） |
|---|---|---|---|
| **user 消息总长** | 6668 | 7014 | **4114** |
| `chapter.content` | **2388** | **2388** | **2388** |
| `world_intro` | 192 | 192 | 192 |
| `world_global_background` | 269 | 269 | 269 |
| `recent_dialogue` | 2285（10 条） | 2285（10 条） | **280（1 条）** |
| `current_event` | 115 | 321（6 条 facts） | 163 |
| `next_event` | 121 | 121 | 121 |
| `occurred_facts` | 0 条 | 3 条 | 1 条 |
| 【世界知识】块 | 无 | 无 | 无 |

**`chapter.content` 在三档里都是 2388 字，极速档完全没碰它。** 极速省下的 2900 字，100% 来自 `recent_dialogue`（2285 → 280）。

于是极速档的 user 消息里，`chapter.content` 占比从 34% 涨到 **58%**——整章正文成了绝对主角，而「用户到底说了什么」只剩 280 字。这就是「极速 = 丢发生」的机械原因。

代码依据：极速档预设 `src/lib/storyRuntimeSettings.ts:373-376` 只定义了 `ctxWorldBookBudget / ctxRecentTurns / speedTimeoutSeconds / speedMaxRetries` 四项，没有任何一项作用在 `chapter.content` 上。

## 二、第二个事实：83% 的输出是看不见的推理

12-25 全天同一模型（agnes-3.0-flash，reasoning_effort=minimal）实测：

| 节点 | 调用 | 平均输入 | 输出 token | 其中推理 | 可见字数 | 平均耗时 | 最慢 |
|---|---|---|---|---|---|---|---|
| 记忆管理 | 94 | 9473 | 3295 | 2362 | 1624 | 18.96s | 25.9s |
| **章节判定** | 53 | 8668 | 1171 | **973（83%）** | 439 | **11.97s** | 47.7s |
| 编排师 | 66 | 6387 | 1128 | 955 | 362 | 8.38s | 11.8s |
| 事件进度检测 | 44 | 3024 | 1108 | 889 | 417 | 7.14s | 16.0s |

章节判定返回 439 个可见字，却生成了 1171 token。**「删掉三个预测字段能提速」这个方向基本无效**——最多少 180 token，不到 2 秒。

真正的问题是：模型把算力花在了「重新推导系统已经算完的结论」上（见第四节）。

## 三、根因：三条

### 1. 章节正文是整章给的，模型要自己在里面找「现在在哪一步」

`buildChapterJudgeInputSnapshot`（`ChapterRuntimeService.ts:396`）无条件塞入 `chapter.content` 全文：

```ts
const chapterContent = normalizeScalarText(chapter?.content || "");
```

而编排师**已经**有当前 stage 的精确文本——`current_event.curr_stage`（`NarrativeOrchestrator.ts:2402`）。章节判定没有这个字段，所以只能靠整章正文 + `current_event.summary` 自己拼出「现在在哪一步」。

这既是体积问题，也是准确率问题：模型在 2388 字里定位错了，判定就错。

### 2. `recent_dialogue` 被砍到只剩 280 字，模型只能读二手描述

极速档 3 条，实测只剩 1 条。模型要判断「用户是否回应了结束条件」，却看不到用户原话，只能读 `current_event.facts` 里这种二手描述：

```
"进度判定：用户多次输入'.'表示跳过，当前广播场景阶段已可视为完成，系统应推进至…"
```

这是编排师/进度检测**自己的判定过程**被当成**剧情事实**写了回来（`current_event.facts` 是自由字符串，会回写下一轮）。极速档砍掉了原话、留下了二手转述——**信息密度反而更低**。

### 3. 自然语言结束条件 → 每次都强制调 AI，即使规则已经判定 continue

`evaluateRuntimeOutcome`（`ChapterRuntimeService.ts:857-862`）：

```ts
const isNaturalLanguage = isNaturalLanguageCompletionCondition(input.chapter);
const isRuleContinue = fallbackEvaluation.hasRule && fallbackEvaluation.result === "continue";
const shouldSkipAi = input.skipAi && !isNaturalLanguage || (isRuleContinue && !isNaturalLanguage) || ...;
```

`isNaturalLanguageCompletionCondition`（`:812-829`）的判定是「`completionCondition` 不是能解析成规则对象的 JSON，就返回 true」。实测这一章的条件是 `"查看（破损）手弩"` → 自然语言 → **每次都调 AI**，哪怕规则引擎已经明确说 continue。

日志印证：

```
[evaluateRuntimeOutcome] 规则门控: 章节判定 result=continue，但条件为自然语言，强制调用 AI 判定
```

这一天 53 次调用，基本都走这条路径。**这是唯一能降到 0 次调用的杠杆点。**

## 四、方案：把「减资源」换成「换表示」

核心原则：**极速不是给更少的信息，而是给同一份信息的更紧凑表示。** 判定需要的全部信息都保留，只是不再让模型自己从整章正文里挖。

### 方案 1（核心）：章节正文按 phase 切片

用 `readPhaseAwareRuntimeCurrentEventDigestState`（`gameEngine.ts:2303`）已经拿到的 `phaseId`，去 `normalizeChapterRuntimeOutline(chapter.runtimeOutline).phases` 里定位当前 phase，把 `chapter.content` 换成：

```jsonc
"chapter": {
  "title": "第 1 章：不要掉队",
  "completion_condition": "查看（破损）手弩",
  "ending_rules": { ... },          // 原样保留，这是判定依据
  "content_scope": "current_phase",
  "content": "<当前 phase 的原文切片>",       // 约 500 字
  "prev_phases": [                              // 已完成 phase，只给标签
    { "label": "队尾·三道疤的二八大杠", "status": "completed" },
    { "label": "路沟·招手的东西", "status": "completed" }
  ]
}
```

- **体积**：2388 → 约 500 + 约 100 = 600，省 1788 字（-75%）
- **信息密度**：↑ 剩下的每一句都是判定依据
- **准确率**：↑ 模型不再需要自己定位当前进度

实现要点（踩坑点）：

1. **必须按 phase heading 精确切，不能按字符数截断**。`gameEngine.ts:695-719` 已有从 `##` section 自动生成 phase 的逻辑（`phase_${index+1}_${slugifyRuntimeKey(...)}`），切片必须复用**同一套 heading 解析**，否则 `phaseId` 对不上会切错。
2. **切片文本要缓存**（key = chapterId + phaseId），保证同一 phase 内多次判定的字节完全一致——厂商前缀缓存（实测 `cacheReadTokens` 平均 4159）靠的就是字节级稳定。
3. `prev_phases` 只放 label，不要放正文摘要。已完成 phase 的正文对「当前是否满足结束条件」没有判定价值。

### 方案 2：把 `recent_dialogue` 还回来，但换成按 stage 边界切

极速档的「3 条」改成「当前 stage 内全部台词 + 上一 stage 最后 2 条」，条数不设死。

`recent_dialogue` 里**已经带** `event_index` / `stage_index`（`ChapterRuntimeService.ts:376-379`），直接按这两个字段切即可，不需要新数据。

- 体积：比「10 条全给」少，比「3 条」多，但每条都是「发生」
- 准确率：这是「更准」的主要来源——判定「用户是否回应了结束条件」必须有用户原话

配套修一处：`current_event.facts` 加产出约束（≤3 条、每条 ≤30 字、禁止以「进度判定」开头），堵住元描述回灌。

### 方案 3：出参按需 + 删掉跨世界观示例

现状两处冲突：

- schema `required` 只有 `["result"]`、`additionalProperties: false`，但 prompt 要求 9 个字段全给；
- prompt 里「`result=continue` 时无须给出 guide_summary 和 guide_facts」与「三个预测必须始终给出」**直接打架**。

改法：

1. 明确「`result=continue` 时不要求三个预测」，删掉那条「必须始终给出」；
2. 删掉两个 JSON 输出示例（合计约 700 字），换成一行字段约束。

这两个示例的内容是「输入姓名、性别、年龄」和「西游孙悟空站队」——跟当前世界（末世公路）完全无关，属于**跨世界观噪声**，会把无关剧情带进判定。日志里 57 行出现这些句子，全部来自 system prompt 本身，模型没有照抄，但每次都要读一遍。

- 预期：可见输出 439 → 约 200 字；reasoning 同步下降（不用为三个预测做推演）
- 注意：三个预测是前端展示字段，改之前要确认前端在 continue 分支不读它。`:761-766` 显示 guide 字段在 continue 分支本来就被丢弃（`resultValue === "continue" ? guideSummary : null`），但三个预测是原样透传的

### 方案 4（收益最大）：自然语言结束条件预编译

`gameEngine.ts:963-1020` 的 `normalizeCompletionConditionArtifacts` **已经**把自然语言条件转成了 `fixed_event_查看_破损_手弩` 这样的固定事件 ID，缺的只是「用户这句话算不算命中」这一步——现在每次都交给 AI。

改法：

1. 章节保存或首次进入时，用**一次** AI 调用把 `completionCondition` 编译成可判定结构（关键词集合 + 命中 stage + 排除项），结果缓存在章节行里；
2. 之后每次判定先跑编译后的规则：明确命中 → success；明确不可能命中（如当前事件还没走到 ending 事件）→ continue，**都不调 AI**；
3. **兜底必须保留**：编译失败、规则无法覆盖、或命中判定不确定时，仍走现在的 AI 路径，行为不变。

- 收益：单次 12s → 0s。四个方案里唯一的数量级收益
- 风险：编译错了会一直错 → 兜底分支不能省

### 方案 5：字段顺序与前缀缓存

实测 `cacheReadTokens` 平均 4159（章节判定），说明厂商侧有前缀缓存，要让命中率最大化。

当前 user JSON 字段顺序已经是「静态在前、动态在后」（chapter → occurred_facts → world_intro → world_global_background → current_event → next_event → recent_dialogue），方向是对的。切片后要守住两条：

- 静态段（chapter 切片 + ending_rules + world_intro + world_global_background）放最前，且**同一 phase 内字节不变**；
- 动态段（current_event + recent_dialogue）放最后；
- 不要每轮重新生成 `prev_phases` 摘要（会破坏前缀）。

## 五、参数模式重新定义

现有 4 项全是「减资源」，建议改成 3 项「换表示」+ 保留 2 项兜底：

| 参数 | 现状极速值 | 建议 | 说明 |
|---|---|---|---|
| `ctxWorldBookBudget` | 2000 token | 保留 | 实测这几次世界书根本没注入（user 消息里无【世界知识】块），不是主因 |
| `ctxRecentTurns` | 3 条 | → `ctxRecentScope: stage` | 按 stage 边界切，不按条数 |
| — | — | **新增** `ctxChapterScope: full / phase` | 极速 = phase |
| — | — | **新增** `outPredictions: always / on_demand` | 极速 = on_demand |
| `speedTimeoutSeconds` | 20s | 保留 | 不是调速手段，是防卡死上限 |
| `speedMaxRetries` | 0 | 保留 | — |

这样「极速」的语义就变成**同一份信息的更紧凑表示**，而不是更少信息。

## 六、落地顺序

| 顺序 | 方案 | 改动面 | 预期 |
|---|---|---|---|
| 1 | 方案 1（phase 切片）+ 方案 5（字段顺序） | 纯入参重构，不改语义 | user 4114 → 约 2300 |
| 2 | 方案 2（recent_dialogue 按 stage） | 与方案 1 同一处代码，一起做 | 准确率主要来源 |
| 3 | 方案 3（出参按需 + 删示例） | 要同步确认前端 | 输出 token 1171 → 约 600 |
| 4 | 方案 4（条件预编译） | 改动最大，最后做 | 12s → 0s |

方案 1+2 合起来能把 user 消息从 4114 压到约 2300，**同时信息量比现在高**——这是「更大信息密度」的落点。

## 七、验证方法

日志里已有全部需要的指标（`story:chapter_ending_check:stats`）：

```
request_chars / system_chars / user_chars / actual_input_tokens
actual_output_tokens / actual_reasoning_tokens / invoke_ms
```

1. **体积回归**：拿 `logs/req` 下现有 3 份抓包，重放同一 state，比对新旧 user 消息的字段体积。
2. **准确率回归**：拿 12-25 全天 53 次调用的 state 重放，比对 `result` + `matched_rule` 是否一致。**不一致的必须逐条看**，不能只看总一致率。
3. **缓存回归**：比对 `cacheReadTokens` 是否下降（切片后静态段更短，理论上缓存命中更少但绝对输入更小，要看总成本而不是单看命中率）。

## 八、风险

- **phase 切片切错**：heading 解析必须复用 `gameEngine.ts:695-719` 那一套，不能自己另写正则。切错 phase 会让判定完全失准。
- **删示例导致输出格式漂移**：先只删跨世界观的那个，保留一个最小示例做格式锚点。
- **条件预编译编译错**：兜底分支（编译失败/不确定 → 调 AI）必须保留，否则会一直错下去。
- **前端依赖三个预测**：改出参前先确认 continue 分支不读它。

## 附：关键代码位置

| 内容 | 位置 |
|---|---|
| 极速档预设 | `src/lib/storyRuntimeSettings.ts:373-376` |
| 章节判定入参快照 | `src/modules/game-runtime/services/ChapterRuntimeService.ts:329-473` |
| prompt 拼装（世界知识追加在 JSON 之后） | `ChapterRuntimeService.ts:475-489` |
| 规则门控 | `ChapterRuntimeService.ts:848-876` |
| 自然语言条件判定 | `ChapterRuntimeService.ts:812-829` |
| 参数解析 | `src/modules/game-runtime/services/agentRuntimeParams.ts` |
| phaseId 校正 | `src/lib/gameEngine.ts:2303-2359` |
| 从 heading 自动生成 phase | `src/lib/gameEngine.ts:695-719` |
| 自然语言条件 → fixedEvent | `src/lib/gameEngine.ts:963-1020` |
| 编排师已有 curr_stage | `src/modules/game-runtime/engines/NarrativeOrchestrator.ts:2402` |
