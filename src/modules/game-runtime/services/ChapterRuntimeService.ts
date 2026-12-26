import u from "@/utils";
import { getPromptByCode } from "@/lib/promptHelper";
import {
  buildWorldKnowledgeText,
  getGameDb,
  isFreeChapterRuntimeMode,
  JsonRecord, parseJsonSafe,
  normalizeChapterRuntimeOutline,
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
import type { AgentRecentScope, StoryAgentParamMode } from "@/lib/storyRuntimeSettings";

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

/**
 * 章节正文里的一级小节标题（`## xxx`），用于按阶段切片。
 *
 * ★ 必须与 gameEngine.extractRuntimeSections 用的 h2 正则保持一致
 *   （`gameEngine.ts:460` 的 `/^##(?!#)\s*(.+)$/gm`），
 *   否则「phase 怎么生成」和「正文怎么切」会各算一套，切出来的段落和 phase 对不上。
 *   `(?!#)` 用来排除 `###`；`\s*` 允许 `##标题` 这种无空格写法。
 */
const CHAPTER_SECTION_HEADING_RE = /^##(?!#)\s*(.+)$/;

/**
 * 按 stage 边界取对话时，最多带多少条台词（极速档的硬上限）。
 *
 * 为什么要有硬上限：stage 切片是"当前这一步的全部台词 + 2 条衔接"，
 * 正常一步只有 2~4 条；但老数据可能没有 eventIndex/stageIndex，
 * 那时所有条目会落在同一个 key 上，理论上会把整个章节的对话全塞进来。
 * 这里用一个绝对上限兜住，宁可少给也不让 prompt 失控。
 */
const STAGE_SCOPE_MAX_MESSAGES = 12;

/** 当前阶段在章节正文里的位置。 */
type CurrentPhaseLocation = {
  /** 当前阶段在 phases 里的下标（0 起） */
  index: number;
  /** 阶段总数 */
  total: number;
  /** 当前阶段标题 */
  label: string;
  /** 当前阶段正文起始行（含 `## 标题` 行） */
  startLine: number;
  /** 当前阶段正文结束行（不含，即下一个同级标题所在行） */
  endLine: number;
  /** 已经走过的阶段标题，按原顺序 */
  prevLabels: string[];
};

/**
 * 定位「当前阶段」在章节正文里的位置（不改动正文）。
 *
 * 极速档用它切正文，均衡档只用它拿 index/total/label 做指针标注。
 *
 * 实现约定（都是为了让它在拿不准时退回全文而不是判错）：
 * - phase 的权威锚点沿用 state.chapterProgress.phaseId，与
 *   readPhaseAwareRuntimeCurrentEventDigestState 用的是同一个来源；
 * - 切分直接用 phase.label 匹配正文里的 `## 标题` 行，不另写一套 slug 规则，
 *   避免和 gameEngine 的 heading 归一化逻辑漂移；
 * - 任何一步对不上（没有 outline / 没有 phaseId / 正文里找不到该标题）都返回 null，
 *   由调用方回退整章正文。
 *
 * @param chapter 章节数据（含 content 与 runtimeOutline）
 * @param state 运行态
 * @returns 定位结果；无法安全定位时返回 null
 */
function locateCurrentPhase(chapter: any, state: JsonRecord): CurrentPhaseLocation | null {
  const content = normalizeScalarText(chapter?.content);
  if (!content) return null;

  const phases = normalizeChapterRuntimeOutline(chapter?.runtimeOutline).phases;
  if (!phases.length) return null;

  const { phaseId } = readChapterProgressState(state);
  const phaseIndex = phaseId ? phases.findIndex((item) => item.id === phaseId) : -1;
  if (phaseIndex < 0) return null;

  const label = normalizeScalarText(phases[phaseIndex]?.label);
  if (!label) return null;

  // 逐行扫描：先定位当前阶段的 `## 标题`，再定位下一个同级标题作为右边界。
  const lines = content.split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const matched = CHAPTER_SECTION_HEADING_RE.exec(lines[i]);
    if (!matched) continue;
    if (start < 0) {
      if (matched[1].trim() === label) start = i;
      continue;
    }
    end = i;
    break;
  }
  if (start < 0) return null;

  return {
    index: phaseIndex,
    total: phases.length,
    label,
    startLine: start,
    endLine: end,
    prevLabels: phases
      .slice(0, phaseIndex)
      .map((item) => normalizeScalarText(item.label))
      .filter(Boolean),
  };
}

/** 章节正文切片结果。 */
type ChapterContentSlice = {
  /** 当前阶段正文（含该阶段的 `## 标题` 行） */
  content: string;
  /** 已经走过的阶段标题，按原顺序 */
  prevLabels: string[];
};

/**
 * 从章节正文里切出「当前 phase」那一段正文（仅极速档使用）。
 *
 * 为什么需要：
 * 实测三档抓包里 chapter.content 恒为 2388 字，占极速档 user 消息的 58%，
 * 且极速档完全没碰它 —— 也就是说极速档省的 2900 字 100% 来自砍对话条数，
 * 砍的正是「发生了什么」。而判章这一刻真正要判的，只是当前阶段有没有达成结束条件，
 * 前面已完成的阶段只需知道"走过哪儿"，用一串标题就够。
 *
 * @param chapter 章节数据（含 content 与 runtimeOutline）
 * @param state 运行态
 * @returns 切片结果；无法安全切片时返回 null
 */
export function sliceChapterContentByCurrentPhase(chapter: any, state: JsonRecord): ChapterContentSlice | null {
  const location = locateCurrentPhase(chapter, state);
  if (!location) return null;
  const lines = normalizeScalarText(chapter?.content).split(/\r?\n/);
  return {
    content: lines.slice(location.startLine, location.endLine).join("\n").trim(),
    prevLabels: location.prevLabels,
  };
}

/**
 * 按 stage 边界截取最近对话。
 *
 * 为什么要按 stage 而不是按条数：
 * 极速档原来固定取 3 条（AGENT_PRESET_FAST.chapterJudge.ctxRecentTurns = 3）。
 * 一个 stage 里往往有三四个角色轮流说话，3 条只够看到最后一个人的台词，
 * "用户上一步说了什么""谁先挑的头"全被切掉，判定自然不准。
 * 按 stage 切则保证「当前这一步的完整对话」都在，且不会把更早的阶段拖进来。
 *
 * 规则：取最后一条所属 (eventIndex, stageIndex) 的全部台词，再往前补 2 条做衔接，
 * 最后按硬上限 STAGE_SCOPE_MAX_MESSAGES 收敛。
 *
 * ★ 仅极速档使用。均衡档不走这里 —— 实测在「上下限相等」时按 stage 取值恒等于
 *   「取最后 N 条」，对均衡档是无效改动。
 *
 * @param messages 原始最近对话（含 eventIndex / stageIndex 标记）
 * @returns 截取后的对话数组；入参为空时返回空数组
 */
export function sliceRecentMessagesByStage(messages: any[]): any[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  // 用 "事件序号#阶段序号" 组合成 stage 标识；两者都缺失时归为同一个 key。
  const stageKey = (item: any) => `${item?.eventIndex ?? ""}#${item?.stageIndex ?? ""}`;
  const lastKey = stageKey(messages[messages.length - 1]);
  // 从尾部往前找到与最后一条同 stage 的最早位置。
  let start = messages.length - 1;
  while (start > 0 && stageKey(messages[start - 1]) === lastKey) start -= 1;
  // 再往前补 2 条，保证"上一句"在场。
  const from = Math.max(0, start - 2);
  return messages.slice(from).slice(-STAGE_SCOPE_MAX_MESSAGES);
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
  /**
   * 章节正文的取法。
   * - full：整章正文（默认，不设置 / 自定义两档恒为此值）；
   * - current_phase：只取当前阶段正文 + 已完成阶段标题（仅极速档）。
   */
  chapterScope?: "full" | "current_phase";
  /**
   * 最近对话的取法。
   * - turns：按 recentTurnsLimit 取条数（默认；不设置 / 均衡 / 自定义三档）；
   * - stage：按 stage 边界取（仅极速档，见 sliceRecentMessagesByStage）。
   */
  recentScope?: AgentRecentScope;
  /**
   * 是否对 current_event.facts 做去重（剔除已出现在 occurred_facts 的条目）。
   * 极速档 / 均衡档开启；不设置 / 自定义两档保持原样（不去重、不限条数）。
   */
  factDedup?: boolean;
  /**
   * 是否在 chapter 上附加 current_phase 指针（不改动正文）。
   * 仅均衡档开启：整章正文一字不改，只告诉模型"现在在第几阶段"，
   * 省掉它自己在 2388 字里定位的推理。
   */
  phasePointer?: boolean;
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
  chapterScope = "full",
  recentScope = "turns",
  factDedup = false,
  phasePointer = false,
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

  // 取哪些对话：
  // - stage（仅极速档）：按 stage 边界取，硬上限 12 条，不看 recentTurnsLimit
  //   —— 那个数字表达的是"按条数"，与 stage 边界是两套语义，混用会自我抵消；
  // - turns（其余三档）：按条数取，与改动前完全一致。
  const dialogueSource = (() => {
    if (!Array.isArray(recentMessages)) return [];
    if (recentScope === "stage") return sliceRecentMessagesByStage(recentMessages);
    return recentMessages.slice(-(recentTurnsLimit || 10));
  })();
  const recentDialogue = dialogueSource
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
    .filter((item) => item.content);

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
  // 获取章节内容。
  // - full：整章正文（不设置 / 均衡 / 自定义三档走这条）；
  // - current_phase：只取当前阶段正文，另附已完成阶段标题（仅极速档）；
  //   切片失败时自动回退整章正文，不会让 prompt 缺内容。
  const chapterContentSlice = chapterScope === "current_phase"
    ? sliceChapterContentByCurrentPhase(chapter, state)
    : null;
  const chapterContent = chapterContentSlice
    ? chapterContentSlice.content
    : normalizeScalarText(chapter?.content || "");
  // ★ 均衡档：正文一字不改，只定位"现在在第几阶段"，省掉模型自己在整章里找的推理。
  //   定位失败就不加这个字段（回退到改动前的快照结构）。
  const currentPhasePointer = phasePointer ? locateCurrentPhase(chapter, state) : null;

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
    // ★ 三种形态，字段顺序各自固定：
    //   - 极速档切片成功：带 content_scope / prev_phases，明确告诉模型"这是当前阶段，不是整章"；
    //   - 均衡档：整章正文一字不改，只加 current_phase 指针（index 从 1 起，便于阅读）；
    //   - 其余两档：保持改动前的原字段与原顺序（title → completion_condition → ending_rules → content）。
    chapter: chapterContentSlice
      ? {
          title: normalizeScalarText(chapter?.title) || "未命名章节",
          completion_condition: (chapter as any)?.completionCondition ?? null,
          ending_rules: endingRules,
          content_scope: "current_phase",
          prev_phases: chapterContentSlice.prevLabels,
          content: chapterContent,
        }
      : currentPhasePointer
      ? {
          title: normalizeScalarText(chapter?.title) || "未命名章节",
          completion_condition: (chapter as any)?.completionCondition ?? null,
          ending_rules: endingRules,
          current_phase: {
            // index 从 1 起：与正文里 `##` 小节的出现顺序一致，模型读起来不用做减一
            index: currentPhasePointer.index + 1,
            total: currentPhasePointer.total,
            label: currentPhasePointer.label,
          },
          content: chapterContent,
        }
      : {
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
      // ★ 事实去重（极速档 / 均衡档）：**只剔除已经在 occurred_facts 里出现过的条目，其余原样保留**。
      //   早期版本这里直接写成 occurredFacts（只有 3 条、每条截 60 字），
      //   实测会把 eventFacts 里第 4~10 条真正的剧情事实整段丢掉
      //   （"扩音器广播""褚澈限定十分钟""铁狮提醒紧弩弦"等），
      //   只剩前 3 条"结束条件原文/成功条件/尚未命中"这类元描述 —— 与"更大信息密度"的目标相反。
      //   现在按 occurred_facts 的同一口径（shortText 60 字）比对，
      //   既消掉重复，又一条不丢。
      //   不设置 / 自定义两档保持原样（不限条数、不限字数、不去重）。
      facts: shouldSuppressGuideEvent
        ? [
          "当前无进行中的任务",
          "应根据用户最新输入继续自由剧情",
        ]
        : factDedup
        ? (Array.isArray(currentEvent.eventFacts)
            ? currentEvent.eventFacts
                .map((item: unknown) => normalizeScalarText(item))
                .filter(Boolean)
            : []
          ).filter((item) => !occurredFacts.includes(shortText(item, 60) || ""))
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
  /** 章节正文取法：full=整章（默认）/ current_phase=仅当前阶段（极速档） */
  chapterScope?: "full" | "current_phase";
  /** 最近对话取法：turns=按条数（默认，不设置 / 均衡 / 自定义三档）/ stage=按阶段边界（仅极速档） */
  recentScope?: AgentRecentScope;
  /** 是否对 current_event.facts 去重（极速 / 均衡档开启） */
  factDedup?: boolean;
  /** 是否在 chapter 上附加 current_phase 指针（均衡档开启，正文不动） */
  phasePointer?: boolean;
}): string {
  const snapshotText = JSON.stringify(buildChapterJudgeInputSnapshot(input), null, 2);
  return input.worldKnowledge
    ? `${snapshotText}\n\n【世界知识】\n${input.worldKnowledge}`
    : snapshotText;
}

/**
 * 读取章节判定提示词。
 *
 * 极速档读 `story-chapter-fast`，均衡档读 `story-chapter-balanced`，
 * 不设置 / 自定义两档仍读 `story-chapter`，保证这两档行为逐字节不变。
 *
 * 为什么拆 code 而不是在运行时拼接：提示词可从 DB 后台编辑，
 * 同一个 code 里做条件分支会把"用户编辑的内容"和"程序的改动"搅在一起，
 * 拆成独立 code 后，各档各自可独立预览、独立回滚。
 *
 * @param mode 参数模式；只有 fast / balanced 会换 code
 */
async function loadChapterJudgePrompt(mode?: StoryAgentParamMode): Promise<string> {
  if (mode === "fast") return getPromptByCode("story-chapter-fast");
  if (mode === "balanced") return getPromptByCode("story-chapter-balanced");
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
  // 通用提示词：不设置 / 均衡 / 自定义三档走这里，
  // 读取时机与改动前完全一致（仍在读设置之前），保证早返回路径不被影响。
  let prompt = await loadChapterJudgePrompt();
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
  const isFastMode = agentParams.mode === "fast";
  const isBalancedMode = agentParams.mode === "balanced";
  // ★ 极速档 / 均衡档：把上面读到的通用提示词换成各自专用版。
  //   放在这里而不是把整段提前，是为了让"提示词缺失 → 回退规则判定"这条
  //   早返回路径保持改动前的顺序（不读设置、不碰 DB）。
  //   专用版读不到时保留通用版，避免出现"没有提示词可用"的死路。
  if (isFastMode || isBalancedMode) {
    const modePrompt = await loadChapterJudgePrompt(agentParams.mode);
    if (modePrompt) prompt = modePrompt;
  }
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
    // ★ 档位差异只落在这四个开关上：
    //   - 极速档：正文只带当前阶段 + 对话按 stage 边界（不再被 3 条硬砍）+ 事实去重；
    //   - 均衡档：整章正文一字不改，只加 current_phase 指针 + 对话按 stage 边界但锁 6 条 + 事实去重；
    //   - 不设置 / 自定义：四个值都是默认（full / turns / false / false），快照与改动前逐字节一致。
    chapterScope: isFastMode ? "current_phase" : "full",
    recentScope: agentParams.ctxRecentScope,
    factDedup: isFastMode || isBalancedMode,
    phasePointer: isBalancedMode,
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
