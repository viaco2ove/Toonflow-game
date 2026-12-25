import u from "@/utils";
import { getPromptByCode } from "@/lib/promptHelper";
import {
  buildWorldKnowledgeText,
  getGameDb,
  isFreeChapterRuntimeMode,
  JsonRecord, parseJsonSafe,
  normalizeWorldBookOutput,
  readChapterProgressState,
  readPhaseAwareRuntimeCurrentEventDigestState,
} from "@/lib/gameEngine";
import { applyChapterOutcomeToState, ChapterOutcomeResult, evaluateChapterOutcome } from "@/modules/game-runtime/engines/ChapterOutcomeEngine";
import { activateChapterEndingCheckState, readNextEventProgressHint } from "@/modules/game-runtime/engines/ChapterProgressEngine";
import { DebugLogUtil } from "@/utils/debugLogUtil";
import { z } from "zod";
import {GLOBAL_WORLD_BOOK_TOKEN_BUDGET} from "@/constants/gobal.const";
import {
  applyAgentTimeout,
  resolveAgentMaxRetries,
  resolveAgentParams,
  resolveAgentRecentTurns,
  resolveAgentWorldBookBudget,
} from "@/modules/game-runtime/services/agentRuntimeParams";
import { recordAgentDiagnostic } from "@/modules/game-runtime/services/agentDiagnostics";

export interface EvaluateRuntimeOutcomeInput {
  userId?: number;
  world?: any;
  chapter: any;
  state: JsonRecord;
  messageContent?: string;
  eventType?: string;
  meta?: JsonRecord;
  recentMessages?: any[];
  fallbackStatus?: string;
  fallbackChapterId?: number | null;
  fallbackOutcome?: "continue" | "guide" | "success" | "failed";
  fallbackNextChapterId?: number | null;
  applyToState?: boolean;
  traceMeta?: JsonRecord;
  skipAi?: boolean;
}

export interface RuntimeOutcomeResolution {
  evaluation: ChapterOutcomeResult;
  outcome: "continue" | "guide" | "success" | "failed";
  sessionStatus: string;
  nextChapterId: number | null;
}

type ChapterJudgeTokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
};

const chapterJudgeOutputSchema = {
  result: z.enum(["continue", "guide", "success", "failed"]),
  matched_rule: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  next_chapter_id: z.union([z.number().int().positive(), z.null()]).optional(),
  guide_summary: z.string().nullable().optional(),
  guide_facts: z.array(z.string()).optional(),
  // ★ 事件链 v2：三种预测，供前端"章节判定"面板展示。
  //   均为可选，老模型返回不含这些字段时按空串处理，不影响判定结果。
  failure_prediction: z.string().nullable().optional(),
  success_prediction: z.string().nullable().optional(),
  neutral_prediction: z.string().nullable().optional(),
};

/**
 * 归一化章节判定的三种预测文本。
 *
 * 作用：
 * - 事件链 v2 要求章节判定返回「失败预测 / 成功预测 / 缓和预测」；
 * - AI 可能返回 null / "暂无" / 非字符串，需要统一收敛成可展示的短文本；
 * - 统一在这里裁剪长度，保证前端面板不会因为模型超长输出被撑破布局。
 */
function normalizePredictionText(input: unknown): string {
  const text = normalizeScalarText(input);
  if (!text || text === "暂无" || text === "null" || text === "undefined") return "";
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/**
 * 读取"已发生的事实"，用于章节判定的输入与面板展示。
 *
 * 作用：
 * - 事件链 v2 要求判章基于"发生了哪些事实"给出三种预测；
 * - 事实来源与 buildChapterJudgeInputSnapshot 保持一致（事件 digest 事实 → 记忆事实）；
 * - 面板与判章看到的是同一份事实，避免前端展示与模型输入对不上。
 */
export function readOccurredFactsForChapterJudge(state: JsonRecord): string[] {
  const digestFacts = Array.isArray((state as any)?.currentEvent?.facts)
    ? (state as any).currentEvent.facts.map((item: unknown) => normalizeScalarText(item)).filter(Boolean)
    : [];
  const memoryFacts = Array.isArray((state as any)?.memoryFacts)
    ? (state as any).memoryFacts.map((item: unknown) => normalizeScalarText(item)).filter(Boolean)
    : [];
  const merged = Array.from(new Set([...digestFacts, ...memoryFacts]));
  return merged.slice(0, 3).map((item) => (item.length > 60 ? `${item.slice(0, 60)}…` : item));
}

/**
 * 把本轮章节判定结论写入 state.lastChapterJudgeView。
 *
 * 作用：
 * - 事件链 v2 要把"章节判定"从后台黑盒变成前端可感知，需要一个稳定的数据落点；
 * - 只写 state（JSON），不改数据库表结构，老会话没有该字段时前端按空态展示；
 * - 每次判定覆盖上一轮，保证面板展示的永远是最新结论。
 */
export function writeChapterJudgeViewToState(state: JsonRecord, view: {
  outcome: string;
  reason: string | null;
  matchedRule: string | null;
  nextChapterId: number | null;
  facts: string[];
  failurePrediction: string;
  successPrediction: string;
  neutralPrediction: string;
  guideSummary: string;
  guideFacts: string[];
  traceId: string;
}): void {
  if (!state || typeof state !== "object") return;
  (state as Record<string, any>).lastChapterJudgeView = {
    outcome: normalizeScalarText(view.outcome) || "continue",
    reason: normalizeScalarText(view.reason),
    matchedRule: normalizeScalarText(view.matchedRule),
    nextChapterId: Number(view.nextChapterId) > 0 ? Number(view.nextChapterId) : null,
    facts: Array.isArray(view.facts) ? view.facts.map((item) => normalizeScalarText(item)).filter(Boolean).slice(0, 3) : [],
    failurePrediction: normalizePredictionText(view.failurePrediction),
    successPrediction: normalizePredictionText(view.successPrediction),
    neutralPrediction: normalizePredictionText(view.neutralPrediction),
    guideSummary: normalizeScalarText(view.guideSummary),
    guideFacts: Array.isArray(view.guideFacts) ? view.guideFacts.map((item) => normalizeScalarText(item)).filter(Boolean).slice(0, 3) : [],
    traceId: normalizeScalarText(view.traceId),
    judgedAt: Date.now(),
  };
}

function normalizeScalarText(input: unknown): string {
  const text = String(input ?? "").trim();
  if (!text || text === "null" || text === "undefined") return "";
  return text;
}

/**
 * 判断是否要在章节结束检测里屏蔽"已完成的自由章节静态引导事件"。
 *
 * 作用：
 * - 判章虽然不直接决定发言人，但也会读取 current_event 作为本轮上下文；
 * - 如果自由章节已经退出任务、当前应回到自由行动，却仍把 completed 的引导事件送给判章，
 *   会让判章上下文持续停留在旧引导阶段；
 * - 因此这里也统一改写成自由剧情等待态，保持和编排师、事件进度检测一致。
 */
function shouldSuppressCompletedFreeChapterGuideEvent(input: {
  chapter: any;
  state: JsonRecord;
  eventFlowType: string;
  eventStatus: string;
}): boolean {
  if (!isFreeChapterRuntimeMode(input.chapter)) {
    return false;
  }
  if (normalizeScalarText(input.eventFlowType) === "free_runtime") {
    return false;
  }
  if (normalizeScalarText(input.eventStatus) !== "completed") {
    return false;
  }
  const vars = input.state.vars && typeof input.state.vars === "object"
    ? input.state.vars as Record<string, unknown>
    : {};
  const activeFreeTask = vars.activeFreeTask && typeof vars.activeFreeTask === "object"
    ? vars.activeFreeTask as Record<string, unknown>
    : {};
  const activeTaskStatus = normalizeScalarText(activeFreeTask.status);
  return !activeTaskStatus || ["completed", "failed", "aborted"].includes(activeTaskStatus);
}

function stringifyCondition(input: unknown): string {
  if (input == null) return "null";
  if (typeof input === "string") return input.trim();
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function unwrapModelText(input: unknown): string {
  return normalizeScalarText(input).replace(/^```[a-zA-Z]*\s*|\s*```$/g, "").trim();
}

/**
 * 判断当前运行态是否已经进入"结束条件检查"阶段。
 *
 * 用途：
 * - 章节判定返回 continue 时，并不代表一定要立刻把 current_event 切到 ending；
 * - 如果正文事件还没完成，强行切到 ending 再被 sync 重算，会把 current_event 冲回错误的正文 phase；
 * - 这里只允许已经处于 ending，或正文事件确实已经完成时，才激活 ending-check 状态。
 */
function shouldActivateEndingGuideState(input: EvaluateRuntimeOutcomeInput): boolean {
  const currentProgress = readChapterProgressState(input.state);
  const currentDigest = readPhaseAwareRuntimeCurrentEventDigestState(input.chapter, input.state);
  const currentFlowType = normalizeScalarText(currentDigest.eventFlowType || currentProgress.eventKind).toLowerCase();
  const currentKind = normalizeScalarText(currentDigest.eventKind || currentProgress.eventKind).toLowerCase();
  if (currentKind === "ending" || currentFlowType === "chapter_ending_check") {
    return true;
  }
  return currentProgress.eventStatus === "completed";
}

function normalizeResultObject(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object"){
    console.log("input =", input);
    console.log("typeof input =", typeof input);
    console.log("is null =", input === null);
    console.log("is undefined =", input === undefined);
    return null;
  }
  try {
    return JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  } catch {
    return input as Record<string, unknown>;
  }
}

function normalizeTraceMeta(input: unknown): JsonRecord {
  if (!input || typeof input !== "object") return {};
  return input as JsonRecord;
}

// 用统一 tag 串起章节判定与编排请求，方便确认同一个 orchestration 请求里判章跑了几次。
function logChapterEndingKeyNode(node: string, traceMeta: unknown, extra?: Record<string, unknown>) {
  DebugLogUtil.log("game:orchestrator:key_nodes", JSON.stringify({
    node,
    ...normalizeTraceMeta(traceMeta),
    ...(extra || {}),
  }));
}

function parseFieldMap(rawText: string): Record<string, string> {
  const lines = unwrapModelText(rawText)
    .split(/\r?\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const result: Record<string, string> = {};

  // 首先尝试解析 key: value 格式
  for (const line of lines) {
    const matched = line.match(/^[-*]?\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*[:：=]\s*(.*)$/);
    if (!matched) continue;
    result[matched[1].toLowerCase()] = matched[2].trim();
  }

  // 如果没有解析到任何字段，尝试逐行 key-value 格式（key 一行，value 一行）
  if (Object.keys(result).length === 0 && lines.length >= 2) {
    const validKeys = new Set([
      "result", "matched_rule", "matchedrule", "reason",
      "next_chapter_id", "nextchapterid", "guide_summary", "guidesummary", "guide_facts", "guidefacts"
    ]);
    for (let i = 0; i < lines.length - 1; i++) {
      const key = lines[i].toLowerCase().replace(/^[-*]?\s*/, "").trim();
      if (validKeys.has(key)) {
        // 下一行是 value
        let value = lines[i + 1].trim();
        // 处理可能的 JSON 数组格式
        if (value.startsWith("[") && value.endsWith("]")) {
          // 保持数组格式
        } else if (value.startsWith("[") && !value.endsWith("]")) {
          // 数组跨多行，收集完整数组
          const arrayLines = [value];
          let j = i + 2;
          while (j < lines.length && !lines[j].trim().endsWith("]")) {
            arrayLines.push(lines[j].trim());
            j++;
          }
          if (j < lines.length) {
            arrayLines.push(lines[j].trim());
          }
          value = arrayLines.join(" ");
          i = j - 1; // 跳过已处理的行
        }
        result[key] = value;
        i++; // 跳过 value 行
      }
    }
  }

  return result;
}

function getPlainField(fields: Record<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    const value = normalizeScalarText(fields[key.toLowerCase()]);
    if (value) return value;
  }
  return "";
}

function normalizeOutcome(value: unknown): "continue" | "guide" | "success" | "failed" {
  const text = normalizeScalarText(value).toLowerCase();
  if (text === "success" || text === "completed" || text === "pass") return "success";
  if (text === "failed" || text === "fail" || text === "failure" || text === "lose") return "failed";
  if (text === "guide") return "guide";
  return "continue";
}

function shortText(input: unknown, limit = 160): string {
  const text = normalizeScalarText(input);
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

type BuildChapterJudgeInput = {
  chapter: any;
  state: JsonRecord;
  world?: any;
  messageContent?: string;
  eventType?: string;
  recentMessages?: any[];
  runtimeStateSend?: boolean;
  /** 带进 prompt 的最近对话条数上限（编排请求参数可覆盖；null = 沿用默认 10 条） */
  recentTurnsLimit?: number | null;
};

function buildChapterJudgeInputSnapshot({
  chapter,
  state,
  world,
  messageContent,
  eventType,
  recentMessages,
  runtimeStateSend = false,
  recentTurnsLimit = null,
}: BuildChapterJudgeInput): JsonRecord {
  const chapterProgress =
    typeof state.chapterProgress === "object" && state.chapterProgress !== null
      ? (state.chapterProgress as Record<string, unknown>)
      : {};

  const completedEvents = Array.isArray(chapterProgress.completedEvents)
    ? chapterProgress.completedEvents
        .map((item) => normalizeScalarText(item))
        .filter(Boolean)
    : [];

  const runtimeOutline = (chapter as any)?.runtimeOutline;
  const endingRules =
    runtimeOutline && typeof runtimeOutline === "object"
      ? (runtimeOutline as any).endingRules ?? null
      : null;

  // 判章时必须读取"按 phaseId 校正后的当前事件"。
  // 否则 chapterProgress 已经切到事件2，但旧 digest 还停在事件1时，
  // 判章 prompt 会错误读到 eventIndex=0/1，和真实运行态脱节。
  const currentEvent = readPhaseAwareRuntimeCurrentEventDigestState(chapter, state);
  const shouldSuppressGuideEvent = shouldSuppressCompletedFreeChapterGuideEvent({
    chapter,
    state,
    eventFlowType: normalizeScalarText(currentEvent.eventFlowType),
    eventStatus: normalizeScalarText(currentEvent.eventStatus) || "idle",
  });

  const recentDialogue = Array.isArray(recentMessages)
    ? recentMessages
        .slice(-(recentTurnsLimit || 10))
        .map((item) => ({
          role: normalizeScalarText(item?.role) || "未知角色",
          role_type: normalizeScalarText(item?.roleType) || "",
          event_type: normalizeScalarText(item?.eventType) || "",
          content: shortText(item?.content, 160) || "",
          // 补充事件进度标记，帮助AI判断台词归属
          event_index: item?.eventIndex ?? null,
          stage_index: item?.stageIndex ?? null,
          role_num_speech_curr_event: Number(item?.roleNumSpeechCurrEvent || 0),
          role_num_speech_curr_stage: Number(item?.roleNumSpeechCurrStage || 0),
        }))
        .filter((item) => item.content)
    : [];

  // 获取故事全局背景：优先 world.settings.globalBackground（前端"全局背景"长描述），
  // world 可能是原始数据库行（settings 是字符串）或已解析对象，intro 是兜底
  const w = (world || {}) as Record<string, any>;
  const wSettings = typeof w.settings === "string" ? parseJsonSafe(w.settings, {}) : (w.settings || {});
  const worldGlobalBackground = normalizeScalarText(
    wSettings.globalBackground
    || w.globalBackground
    || state?.worldGlobalBackground
    || state?.globalBackground
    || ""
  );
  // 获取章节内容
  const chapterContent = normalizeScalarText(chapter?.content || "");

  // 读取下一个事件信息
  const nextEventHint = readNextEventProgressHint(chapter, state);
  const nextEventInfo = nextEventHint
    ? {
        index: Number(nextEventHint.index || 0),
        kind: normalizeScalarText(nextEventHint.kind) || "scene",
        label: normalizeScalarText(nextEventHint.label) || "",
        summary: normalizeScalarText(nextEventHint.summary) || "",
        transition_hint: normalizeScalarText(nextEventHint.transitionHint) || "",
      }
    : null;

  // ★ 事件链 v2：收集"已发生的事实"，作为章节判定的新增输入。
  //   事件链 v2 要求判章能基于"发生了哪些事实"给出失败/成功/缓和预测。
  //   来源优先级：当前事件 digest 的 eventFacts（事件判定 AI#2 合并后的事实）→ 记忆事实。
  const occurredFacts = (() => {
    const digestFacts = Array.isArray(currentEvent.eventFacts)
      ? currentEvent.eventFacts.map((item: unknown) => normalizeScalarText(item)).filter(Boolean)
      : [];
    const memoryFacts = Array.isArray((state as any)?.memoryFacts)
      ? (state as any).memoryFacts.map((item: unknown) => normalizeScalarText(item)).filter(Boolean)
      : [];
    // 去重后最多取 3 条，每条最多 60 字，避免判章 prompt 无谓膨胀。
    const merged = Array.from(new Set([...digestFacts, ...memoryFacts]));
    return merged.slice(0, 3).map((item) => shortText(item, 60) || "");
  })();

  DebugLogUtil.log("story:memory:runtime", `buildChapterJudgeInputSnapshot worldGlobalBackground=${worldGlobalBackground} nextEvent=${nextEventInfo ? JSON.stringify({ index: nextEventInfo.index, label: nextEventInfo.label }) : "null"}`);
  DebugLogUtil.log("story:chapter_ending_check:debug", `recentDialogue (${recentDialogue.length}条): ${JSON.stringify(recentDialogue)}`);
  return {
    chapter: {
      title: normalizeScalarText(chapter?.title) || "未命名章节",
      completion_condition: (chapter as any)?.completionCondition ?? null,
      ending_rules: endingRules,
      content: chapterContent,
    },
    // ★ 事件链 v2：已发生事实（最多 3 条）。
    occurred_facts: occurredFacts,
    world_intro: w.intro,
    world_global_background: worldGlobalBackground,
    current_event: {
      index: Number(normalizeScalarText(currentEvent.eventIndex) || "0"),
      kind: normalizeScalarText(currentEvent.eventKind) || "scene",
      flow: shouldSuppressGuideEvent
        ? "free_runtime"
        : normalizeScalarText(currentEvent.eventFlowType) || "chapter_content",
      status: shouldSuppressGuideEvent
        ? "waiting_input"
        : normalizeScalarText(currentEvent.eventStatus) || "idle",
      summary: shouldSuppressGuideEvent
        ? "自由行动中，等待承接用户的新动作。"
        : shortText(currentEvent.eventSummary, 120) || "",
      facts: shouldSuppressGuideEvent
        ? [
          "当前无进行中的任务",
          "应根据用户最新输入继续自由剧情",
        ]
        : Array.isArray(currentEvent.eventFacts)
        ? currentEvent.eventFacts
            .map((item: unknown) => normalizeScalarText(item))
            .filter(Boolean)
        : [],
    },
    next_event: nextEventInfo,
    ...(runtimeStateSend
      ? {
          runtime_state: {
            completed_events: completedEvents,
            message_content: normalizeScalarText(messageContent) || "",
            event_type: normalizeScalarText(eventType) || "on_message",
          },
        }
      : {}),
    recent_dialogue: recentDialogue,
  };
}

function buildChapterJudgePrompt(input: {
  chapter: any;
  state: JsonRecord;
  messageContent?: string;
  eventType?: string;
  recentMessages?: any[];
  worldKnowledge?: string;
  /** 带进 prompt 的最近对话条数上限（编排请求参数可覆盖；null = 沿用默认 10 条） */
  recentTurnsLimit?: number | null;
}): string {
  const snapshotText = JSON.stringify(buildChapterJudgeInputSnapshot(input), null, 2);
  return input.worldKnowledge
    ? `${snapshotText}\n\n【世界知识】\n${input.worldKnowledge}`
    : snapshotText;
}

async function loadChapterJudgePrompt(): Promise<string> {
  return getPromptByCode("story-chapter");
}

async function resolveChapterJudgeModel(userId?: number) {
  const primary = await u.getPromptAi("storyChapterJudgeModel", userId);
  if (normalizeScalarText((primary as Record<string, unknown> | null)?.manufacturer)) {
    return primary;
  }
  const fallback = await u.getPromptAi("storyOrchestratorModel", userId);
  if (normalizeScalarText((fallback as Record<string, unknown> | null)?.manufacturer)) {
    return fallback;
  }
  throw new Error("章节判定对接的模型未配置");
}

function buildChapterJudgeStats(input: {
  systemPrompt: string;
  prompt: string;
  responseText: string;
  tokenUsage?: ChapterJudgeTokenUsage | null;
  requestStatus: "success" | "fallback" | "skip_no_prompt";
  manufacturer: string;
  model: string;
  reasoningEffort: string;
  buildMs?: number;
  invokeMs?: number;
  totalMs?: number;
  traceMeta?: JsonRecord;
  start: number;
}) {
  const cost = Date.now() - input.start;
  const totalRequestChars = input.systemPrompt.length + input.prompt.length;
  const runtimeLog = {
    manufacturer: input.manufacturer,
    model: input.model,
    reasoningEffort: input.reasoningEffort || "",
    traceMeta: normalizeTraceMeta(input.traceMeta),
    requestChars: totalRequestChars,
    systemChars: input.systemPrompt.length,
    userChars: input.prompt.length,
    requestStatus: input.requestStatus,
    responseText: input.responseText,
    responseTextLength: input.responseText.length,
    tokenUsage: input.tokenUsage || null,
    buildMs: Number(input.buildMs || 0),
    invokeMs: Number(input.invokeMs || 0),
    totalMs: Number(input.totalMs || 0),
  };
  console.log("[story:chapter_ending_check:runtime]", JSON.stringify(runtimeLog));
  DebugLogUtil.log("story:chapter_ending_check:stats", `request_chars=${totalRequestChars} system_chars=${input.systemPrompt.length} user_chars=${input.prompt.length} request_status=${input.requestStatus} build_ms=${Number(input.buildMs || 0)} invoke_ms=${Number(input.invokeMs || 0)} total_ms=${Number(input.totalMs || 0)}`);
  DebugLogUtil.log("story:chapter_ending_check:stats", `| 区块 | 实际内容 | 字符数 | 估算 Tokens |`);
  DebugLogUtil.log("story:chapter_ending_check:stats", `| System Prompt | ${shortText(input.systemPrompt, 240000) || "无"} | ${input.systemPrompt.length} | ${Math.max(input.systemPrompt ? 1 : 0, Math.ceil(input.systemPrompt.length / 4))} |`);
  DebugLogUtil.log("story:chapter_ending_check:stats", `| 用户提示词 | ${shortText(input.prompt, 240000)} | ${input.prompt.length} | ${Math.max(1, Math.ceil(input.prompt.length / 4))} |`);
  DebugLogUtil.log("story:chapter_ending_check:stats", `| 返回内容 | ${shortText(input.responseText, 240000) || "无"} | ${input.responseText.length} | ${Math.max(input.responseText ? 1 : 0, Math.ceil(input.responseText.length / 4))} |`);
  if (input.tokenUsage) {
    DebugLogUtil.log("story:chapter_ending_check:stats", `| 实际推理消耗 | input=${input.tokenUsage.inputTokens || 0}, output=${input.tokenUsage.outputTokens || 0}, reasoning=${input.tokenUsage.reasoningTokens || 0} | - | - |`);
  }
  DebugLogUtil.log("story:chapter_ending_check:stats", `耗时: ${cost}ms`);
}

function normalizeGuideSummary(reason: string, rawGuideSummary: unknown): string {
  const guideSummary = normalizeScalarText(rawGuideSummary);
  if (guideSummary) return guideSummary;
  if (!reason) {
    return "继续检查章节结束条件并引导用户补全缺失信息";
  }
  return `结束条件未满足，需引导用户继续补全信息`;
}

function normalizeGuideFacts(reason: string, rawGuideFacts: unknown): string[] {
  const guideFacts = Array.isArray(rawGuideFacts)
    ? rawGuideFacts.map((item) => normalizeScalarText(item)).filter(Boolean)
    : [];
  if (guideFacts.length) {
    return guideFacts.slice(0, 3);
  }
  return [
    "当前章节结束条件尚未命中，需要继续当前章节。",
    reason || "当前用户输入还不足以满足成功或失败条件。",
    "需要通过角色引导用户明确补充完成结束条件所需的信息。",
  ].filter(Boolean);
}

async function evaluateChapterOutcomeByAi(input: EvaluateRuntimeOutcomeInput): Promise<ChapterOutcomeResult | null> {
  const totalStartedAt = Date.now();
  const fallback = evaluateChapterOutcome({
    chapter: input.chapter,
    state: input.state,
    messageContent: input.messageContent,
    eventType: input.eventType,
    meta: input.meta,
  });
  if (!fallback.hasRule) {
    return fallback;
  }
 const start = Date.now();
  /*story-chapter*/
  const prompt = await loadChapterJudgePrompt();
  if (!prompt) {
    buildChapterJudgeStats({
      systemPrompt: "",
      prompt: buildChapterJudgePrompt(input),
      responseText: "未加载到 AI故事-章节判定 Prompt，已回退到规则判定。",
      tokenUsage: null,
      requestStatus: "skip_no_prompt",
      manufacturer: "",
      model: "",
      reasoningEffort: "",
      buildMs: 0,
      invokeMs: 0,
      totalMs: Date.now() - totalStartedAt,
      traceMeta: input.traceMeta,
      start:start,
    });
    return fallback;
  }
  const buildStartedAt = Date.now();
  // ★ 编排请求参数（设置页「模型调整 → 编排请求参数 → 章节判定参数」）。
  //   默认全部为 null → 完全沿用程序代码里的原始默认值（世界书 GLOBAL 预算 / 最近 10 条对话 / 不重试）。
  const agentParams = await resolveAgentParams(input.userId, "chapterJudge");
  // ★ 世界书注入：章节判定参考世界设定
  let worldKnowledge = "";
  const wId = Number(input.world?.id || 0);
  if (wId) {
    try {
      const scanText = [
        normalizeScalarText(input.messageContent),
        ...(Array.isArray(input.recentMessages) ? input.recentMessages.map((m) => normalizeScalarText(m?.content)) : []),
      ].filter(Boolean).join("\n");
      const wbRows = await getGameDb()("t_worldBook").where({ worldId: wId }).select("*");
      const wbEntries = normalizeWorldBookOutput(wbRows);
      const worldBookBudget = resolveAgentWorldBookBudget(agentParams, GLOBAL_WORLD_BOOK_TOKEN_BUDGET);
      worldKnowledge = buildWorldKnowledgeText(wbEntries, scanText, worldBookBudget, "chapter_outcome_judge");
    } catch (e) {
      console.warn("[chapter_outcome_judge] 世界书加载失败", e);
    }
  }
  const userPrompt = buildChapterJudgePrompt({
    ...input,
    worldKnowledge,
    recentTurnsLimit: resolveAgentRecentTurns(agentParams, 10),
  });
  const buildMs = Date.now() - buildStartedAt;
  let rawText = "";
  let tokenUsage: ChapterJudgeTokenUsage | null = null;
  let requestStage = "resolve_model";
  let invokeMs = 0;
  try {
    const modelConfig = await resolveChapterJudgeModel(input.userId);
    // ★ 编排请求参数：该 Agent 自己的接口超时（未设置时沿用公共组 / 不限时）。
    applyAgentTimeout(modelConfig as Record<string, unknown>, agentParams);
    requestStage = "invoke_model";
    const invokeStartedAt = Date.now();
    logChapterEndingKeyNode("storyChapterJudgeModel:invoke:start", input.traceMeta, {
      chapterId: Number(input.chapter?.id || 0),
      eventType: normalizeScalarText(input.eventType),
      messageLength: normalizeScalarText(input.messageContent).length,
    });
    const result = await u.ai.text.invoke(
      {
        usageType: "章节判定",
        usageRemark: normalizeScalarText(input.chapter?.title) || "未知章节",
        usageMeta: {
          stage: "storyChapterJudgeModel",
          chapterId: Number(input.chapter?.id || 0),
          chapterTitle: normalizeScalarText(input.chapter?.title),
        },
        output: chapterJudgeOutputSchema,
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: userPrompt },
        ],
        maxRetries: resolveAgentMaxRetries(agentParams, 0),
      },
      modelConfig as any,
    );
    invokeMs = Date.now() - invokeStartedAt;
    logChapterEndingKeyNode("storyChapterJudgeModel:invoke:done", input.traceMeta, {
      invokeMs,
    });
    // normalizeResultObject = 把"看起来像 object 的脏数据"修正成真正的 object
    const rawObject = (result as any)?.object ?? (typeof result === "object" ? result : null);

    const responseObject = normalizeResultObject(rawObject);
    const responseObjectText = responseObject
      ? JSON.stringify(responseObject, null, 2)
      : "";
    const fallbackText = unwrapModelText((result as any)?.text || "");
    const responseText = responseObjectText || fallbackText;
    rawText = responseText;
    tokenUsage = {
      inputTokens: Number((result as any)?.usage?.inputTokens || 0),
      outputTokens: Number((result as any)?.usage?.outputTokens || 0),
      reasoningTokens: Number((result as any)?.usage?.outputTokenDetails?.reasoningTokens || (result as any)?.usage?.reasoningTokens || 0),
    };
    const fieldMap = parseFieldMap(rawText);
    const resultValue = normalizeOutcome(
      responseObject?.result
      || responseObject?.outcome
      || getPlainField(fieldMap, "result", "outcome"),
    );
    const matchedRule = normalizeScalarText(
      responseObject?.matched_rule
      || responseObject?.matchedRule
      || getPlainField(fieldMap, "matched_rule", "matchedrule"),
    ) || null;
    const reason = normalizeScalarText(
      responseObject?.reason
      || getPlainField(fieldMap, "reason"),
    ) || null;
    const guideSummary = normalizeGuideSummary(
      reason || "",
      responseObject?.guide_summary
      || responseObject?.guideSummary
      || getPlainField(fieldMap, "guide_summary", "guidesummary"),
    );
    const guideFacts = normalizeGuideFacts(
      reason || "",
      responseObject?.guide_facts
      || responseObject?.guideFacts
      || [],
    );
    const nextChapterIdText = normalizeScalarText(
      responseObject?.next_chapter_id
      || responseObject?.nextChapterId
      || getPlainField(fieldMap, "next_chapter_id", "nextchapterid"),
    );
    const nextChapterId = Number.isFinite(Number(nextChapterIdText)) && Number(nextChapterIdText) > 0
      ? Number(nextChapterIdText)
      : fallback.nextChapterId;
    // ★ 事件链 v2：解析三种预测（失败 / 成功 / 缓和）。
    //   模型可能不返回这些字段（老 prompt 或老模型），此时统一归一化为空串。
    const failurePrediction = normalizePredictionText(
      responseObject?.failure_prediction
      || responseObject?.failurePrediction
      || getPlainField(fieldMap, "failure_prediction", "failureprediction"),
    );
    const successPrediction = normalizePredictionText(
      responseObject?.success_prediction
      || responseObject?.successPrediction
      || getPlainField(fieldMap, "success_prediction", "successprediction"),
    );
    const neutralPrediction = normalizePredictionText(
      responseObject?.neutral_prediction
      || responseObject?.neutralPrediction
      || getPlainField(fieldMap, "neutral_prediction", "neutralprediction"),
    );
    buildChapterJudgeStats({
      systemPrompt: prompt,
      prompt: userPrompt,
      responseText: rawText,
      tokenUsage,
      requestStatus: "success",
      manufacturer: normalizeScalarText((modelConfig as any)?.manufacturer),
      model: normalizeScalarText((modelConfig as any)?.model),
      reasoningEffort: normalizeScalarText((modelConfig as any)?.reasoningEffort),
      buildMs,
      invokeMs,
      totalMs: Date.now() - totalStartedAt,
      traceMeta: input.traceMeta,
      start:start,
    });
    return {
      hasRule: true,
      result: resultValue,
      nextChapterId,
      matchedBy: resultValue === "continue" ? "none" : "completion_condition",
      matchedRule,
      reason,
      guideSummary: resultValue === "continue" ? guideSummary : null,
      guideFacts: resultValue === "continue" ? guideFacts : [],
      // ★ 事件链 v2：三种预测原样透传，供上层写入 state.lastChapterJudgeView。
      failurePrediction,
      successPrediction,
      neutralPrediction,
    };
  } catch (err) {
    buildChapterJudgeStats({
      systemPrompt: prompt,
      prompt: userPrompt,
      responseText: rawText || `章节判定未拿到模型返回内容（阶段: ${requestStage}）`,
      tokenUsage,
      requestStatus: "fallback",
      manufacturer: "",
      model: "",
      reasoningEffort: "",
      buildMs,
      invokeMs,
      totalMs: Date.now() - totalStartedAt,
      traceMeta: input.traceMeta,
      start:start,
    });
    console.warn("[story:chapter_ending_check:runtime]error", {
      chapterId: Number(input.chapter?.id || 0),
      chapterTitle: normalizeScalarText(input.chapter?.title),
      traceMeta: normalizeTraceMeta(input.traceMeta),
      stage: requestStage,
      message: (err as any)?.message || String(err),
    });
    // ★ 中间 Agent 异常诊断：让用户能看见「章节判定」这一步出问题了。
    recordAgentDiagnostic("chapterJudge", (err as any)?.message || String(err));
    return fallback;
  }
}

export function resolveSessionStatusByOutcome(
  currentStatus: string,
  outcome: "continue" | "guide" | "success" | "failed",
): string {
  if (outcome === "failed") return "failed";
  if (outcome === "success") return "chapter_completed";
  // continue 和 guide 都保持当前状态
  return currentStatus;
}

/**
 * 判断章节结束条件是否为自然语言文本（非结构化规则）。
 * 自然语言条件无法被规则引擎解析，必须交给 AI 判定。
 * 规则引擎只能处理：JSON 对象（带 type/op/field 等字段）或包含 success/failure/pass/fail 节点的结构。
 */
function isNaturalLanguageCompletionCondition(chapter: any): boolean {
  const condition = chapter?.completionCondition;
  if (typeof condition !== "string") return false;
  const text = condition.trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      const ruleKeys = ["type", "op", "field", "conditions", "success", "failure", "pass", "fail"];
      if (ruleKeys.some((k) => k in parsed)) {
        return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * 先用规则引擎做一次轻量判定。
 * 这里只关心"当前章节是否存在有效结束条件"，避免没有结束条件时仍然触发 AI 章节判定。
 * 注意：自然语言条件无法被规则引擎解析，此时 hasRule=true 但 result=continue，
 * 需要由 AI 判定接管。
 */
function buildRuleBasedChapterOutcome(input: EvaluateRuntimeOutcomeInput): ChapterOutcomeResult {
  return evaluateChapterOutcome({
    chapter: input.chapter,
    state: input.state,
    messageContent: input.messageContent,
    eventType: input.eventType,
    meta: input.meta,
  });
}

// 正式链和调试链统一使用这一层做章节结果收口。
export async function evaluateRuntimeOutcome(input: EvaluateRuntimeOutcomeInput): Promise<RuntimeOutcomeResolution> {
  const fallbackEvaluation = buildRuleBasedChapterOutcome(input);

  // ★ 规则门控: AI #3 是否跳过
  // - skipAi=true: 用规则判定，不调 AI（但自然语言条件除外）
  // - 自然语言条件（如"用户成功抢夺顾子航的房间"）: 无法被规则引擎解析，必须由 AI 判定
  // - 规则说 "continue"（无章节结束条件命中）: 不可能触发章节结束，跳过 AI
  // - 规则说 "success/failed/guide"（有结束条件命中）: 才调用 AI 复核，避免误判
  // - 自由模式（fallbackStatus=chapter_completed）: 章节已完成，跳过 AI 判定，继续自由剧情
  const isNaturalLanguage = isNaturalLanguageCompletionCondition(input.chapter);
  const isRuleContinue = fallbackEvaluation.hasRule && fallbackEvaluation.result === "continue";
  const isChapterCompletedFreeMode = String(input.fallbackStatus || "").toLowerCase() === "chapter_completed";
  // 跳过 AI 的条件：不是自然语言条件时才能跳过
  // 自然语言条件必须调用 AI，因为规则引擎无法解析
  const shouldSkipAi = input.skipAi && !isNaturalLanguage || (isRuleContinue && !isNaturalLanguage) || isChapterCompletedFreeMode;

  const evaluation = (!shouldSkipAi)
    ? (await evaluateChapterOutcomeByAi(input) || fallbackEvaluation)
    : fallbackEvaluation;

  if (isRuleContinue) {
    if (isNaturalLanguage) {
      DebugLogUtil.log("story:ai_parallel", "[evaluateRuntimeOutcome] 规则门控: 章节判定 result=continue，但条件为自然语言，强制调用 AI 判定");
    } else {
      DebugLogUtil.log("story:ai_parallel", "[evaluateRuntimeOutcome] 规则门控: 章节判定 result=continue，跳过 AI #3");
    }
  } else if (isChapterCompletedFreeMode) {
    DebugLogUtil.log("story:ai_parallel", "[evaluateRuntimeOutcome] 规则门控: 会话已进入 chapter_completed（自由模式），跳过 AI 章节判定");
  }

  const outcome = evaluation.hasRule
    ? evaluation.result
    : (input.fallbackOutcome || "continue");
  const nextChapterId = evaluation.hasRule
    ? (evaluation.nextChapterId || input.fallbackChapterId || null)
    : (input.fallbackNextChapterId || input.fallbackChapterId || null);

  DebugLogUtil.log("story:chapter_ending_check:stats", JSON.stringify({nextChapterId: nextChapterId,
    evaluation: evaluation,
    fallbackNextChapterId: input.fallbackNextChapterId
  }));
  DebugLogUtil.log("story:memory:storyInfo",`chapter_ending_check nextChapterId: ${nextChapterId}`);

  const sessionStatus = resolveSessionStatusByOutcome(String(input.fallbackStatus || "active"), outcome);
  DebugLogUtil.logCurrentChapter("story:chapter_ending_check:stats", input.chapter);
  DebugLogUtil.log("story:chapter_ending_check:stats", `sessionStatus: ${sessionStatus}`);
  DebugLogUtil.log("story:chapter_ending_check:stats", `outcome: ${outcome}`);
  DebugLogUtil.log("story:chapter_ending_check:stats", `nextChapterId: ${nextChapterId == null ? "" : String(nextChapterId)}`);
  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[tag_end_chapter]", JSON.stringify({
      chapterId: Number(input.chapter?.id || 0),
      chapterTitle: String(input.chapter?.title || "").trim(),
      outcome,
      hasRule: evaluation.hasRule,
      matchedBy: evaluation.matchedBy,
      matchedRule: evaluation.matchedRule,
      nextChapterId,
      completionCondition: stringifyCondition((input.chapter as any)?.completionCondition),
      endingRules: (() => {
        try {
          return JSON.stringify((input.chapter as any)?.runtimeOutline?.endingRules || null);
        } catch {
          return String((input.chapter as any)?.runtimeOutline?.endingRules || "");
        }
      })(),
      eventType: String(input.eventType || "on_message"),
      messageContent: String(input.messageContent || "").trim(),
      why: evaluation.hasRule
        ? (evaluation.result === "continue"
          ? "章节继续推进事件，未命中结束条件"
          : evaluation.result === "guide"
            ? "需要引导用户完成结束条件"
            : `命中${evaluation.matchedBy === "runtime_outline" ? "运行时事件规则" : "章节判定"}:${evaluation.matchedRule || "未命名规则"}`)
        : "当前章节没有有效结束条件，跳过AI章节判定并沿用fallbackOutcome",
    }));
  }
  if (!evaluation.hasRule) {
    DebugLogUtil.log("story:chapter_ending_check:skip", JSON.stringify({
      chapterId: Number(input.chapter?.id || 0),
      chapterTitle: String(input.chapter?.title || "").trim(),
      reason: "skip_no_rule",
      traceMeta: normalizeTraceMeta(input.traceMeta),
    }));
  }




  // guide: 需要引导用户完成结束条件（当前章节没有下一个事件，需要进入结束条件检查阶段）
  // continue: 继续章节事件推进，不需要引导
  if (evaluation.hasRule && outcome === "guide") {
    input.state.__pendingEndingGuide = true;
    // guide 时激活结束条件检查状态
    if (shouldActivateEndingGuideState(input)) {
      activateChapterEndingCheckState({
        chapter: input.chapter,
        state: input.state,
        reason: evaluation.reason || null,
        guideSummary: evaluation.guideSummary || null,
        guideFacts: Array.isArray(evaluation.guideFacts) ? evaluation.guideFacts : [],
        eventStatus: "active",
      });
    }
  } else if (evaluation.hasRule && outcome === "continue") {
    // continue: 继续事件推进，不激活 ending guide
    input.state.__pendingEndingGuide = false;
  } else {
    input.state.__pendingEndingGuide = false;
  }

  if (Boolean(input.applyToState) && outcome !== "continue" && outcome !== "guide") {
    applyChapterOutcomeToState(input.chapter, input.state, {
      ...evaluation,
      result: outcome,
      nextChapterId,
    });
  }

  // ★ 事件链 v2：把本轮判章结论与三种预测落到 state，供前端"章节判定"面板读取。
  //   只写 state 不改表结构，迁移成本为零；面板关闭时这段逻辑对主链无任何影响。
  writeChapterJudgeViewToState(input.state, {
    outcome,
    reason: evaluation.reason || null,
    matchedRule: evaluation.matchedRule || null,
    nextChapterId,
    facts: readOccurredFactsForChapterJudge(input.state),
    failurePrediction: evaluation.failurePrediction || "",
    successPrediction: evaluation.successPrediction || "",
    neutralPrediction: evaluation.neutralPrediction || "",
    guideSummary: evaluation.guideSummary || "",
    guideFacts: Array.isArray(evaluation.guideFacts) ? evaluation.guideFacts : [],
    traceId: normalizeTraceMeta(input.traceMeta).requestId || "",
  });

  return {
    evaluation,
    outcome,
    sessionStatus,
    nextChapterId,
  };
}
