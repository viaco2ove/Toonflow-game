import u from "@/utils";
import { getPromptByCode } from "@/lib/promptHelper";
import {
  buildWorldKnowledgeText,
  getGameDb,
  isFreeChapterRuntimeMode,
  isFreeRuntimeFlowState,
  JsonRecord,
  normalizeChapterRuntimeOutline,
  normalizeWorldBookOutput,
  readChapterProgressState,
  readPhaseAwareRuntimeCurrentEventDigestState,
} from "@/lib/gameEngine";
import {
  AiEventProgressResolution,
  readNextEventProgressHint,
} from "@/modules/game-runtime/engines/ChapterProgressEngine";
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

/**
 * 事件进度检测输入。
 *
 * 用途：
 * - 给 AI 提供当前事件、当前进度和最近 10 条对话
 * - 只判断"当前事件是否结束、现在进行到哪一步"
 * - 明确告诉 AI：当前事件完成后应切到哪个下一事件，减少它在边界上的猜测
 */
export interface EvaluateEventProgressInput {
  userId?: number;
  world?: any;
  chapter: any;
  state: JsonRecord;
  messageContent?: string;
  messageRole?: string;
  messageRoleType?: string;
  eventType?: string;
  recentMessages?: any[];
  traceMeta?: JsonRecord;
}

type EventProgressTokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
};

const eventProgressOutputSchema = {
  ended: z.boolean(),
  event_status: z.enum(["active", "waiting_input", "completed"]).optional(),
  progress_summary: z.string().nullable().optional(),
  progress_facts: z.array(z.string()).optional(),
  reason: z.string().nullable().optional(),
};

/**
 * 归一化单值文本，过滤 null/undefined/空串。
 */
function normalizeScalarText(input: unknown): string {
  const text = String(input ?? "").trim();
  if (!text || text === "null" || text === "undefined") return "";
  return text;
}

/**
 * 归一化 traceMeta，保证日志输出结构稳定。
 */
function normalizeTraceMeta(input: unknown): JsonRecord {
  if (!input || typeof input !== "object") return {};
  return input as JsonRecord;
}

/**
 * 判断是否要在事件进度检测里屏蔽"已完成的自由章节静态引导事件"。
 *
 * 作用：
 * - 自由章节里，任务结束后 state 可能短暂仍残留最后一个静态引导事件；
 * - 如果事件进度检测继续读取这个 completed 事件，会误以为当前轮还在围绕"任务推荐引导"推进；
 * - 这里只在没有进行中任务的前提下，将其视为自由剧情等待态。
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

/**
 * 对较长文本做日志截断，避免一轮事件进度检测把终端刷爆。
 */
function shortText(input: unknown, limit = 160): string {
  const text = normalizeScalarText(input);
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

/**
 * 去掉 markdown 代码块包裹，兼容模型偶尔返回 ```json 的情况。
 */
function unwrapModelText(input: unknown): string {
  return normalizeScalarText(input).replace(/^```[a-zA-Z]*\s*|\s*```$/g, "").trim();
}

/**
 * 尽量把 SDK 返回结果归一化为普通对象，避免 Proxy / getter 干扰后续解析。
 */
function normalizeResultObject(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== "object") return null;
  try {
    return JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
  } catch {
    return input as Record<string, unknown>;
  }
}

/**
 * 同一 orchestration 请求下，记录事件进度检测关键节点，方便核对是否重复调用。
 */
function logEventProgressKeyNode(node: string, traceMeta: unknown, extra?: Record<string, unknown>) {
  DebugLogUtil.log("game:orchestrator:key_nodes", JSON.stringify({
    node,
    ...normalizeTraceMeta(traceMeta),
    ...(extra || {}),
  }));
}

/**
 * 回退解析纯文本 key-value 输出，兼容模型偶发未按 schema 返回对象的情况。
 */
function parseFieldMap(rawText: string): Record<string, string> {
  const lines = unwrapModelText(rawText)
    .split(/\r?\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const result: Record<string, string> = {};
  for (const line of lines) {
    const matched = line.match(/^[-*]?\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*[:：=]\s*(.*)$/);
    if (!matched) continue;
    result[matched[1].toLowerCase()] = matched[2].trim();
  }
  return result;
}

/**
 * 从 field map 中读取第一个非空字段。
 */
function getPlainField(fields: Record<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    const value = normalizeScalarText(fields[key.toLowerCase()]);
    if (value) return value;
  }
  return "";
}

/**
 * 归一化布尔值，兼容模型输出 true/false/yes/no/1/0。
 */
function normalizeBoolean(input: unknown): boolean | null {
  const text = normalizeScalarText(input).toLowerCase();
  if (!text) return null;
  if (["true", "yes", "1", "completed", "ended"].includes(text)) return true;
  if (["false", "no", "0", "active", "waiting_input", "ongoing"].includes(text)) return false;
  return null;
}

/**
 * 归一化事件状态，确保只落库允许的状态值。
 */
function normalizeEventStatus(input: unknown): "active" | "waiting_input" | "completed" {
  const text = normalizeScalarText(input).toLowerCase();
  if (text === "completed") return "completed";
  if (text === "waiting_input") return "waiting_input";
  return "active";
}

/**
 * 读取事件进度检测 prompt。
 */
async function loadEventProgressPrompt(): Promise<string> {
  return getPromptByCode("story-event-progress");
}

/**
 * 解析事件进度检测模型配置。
 *
 * 回退顺序：
 * 1. storyEventProgressModel
 * 2. storyChapterJudgeModel
 * 3. storyOrchestratorModel
 */
async function resolveEventProgressModel(userId?: number) {
  const primary = await u.getPromptAi("storyEventProgressModel", userId);
  if (normalizeScalarText((primary as Record<string, unknown> | null)?.manufacturer)) {
    return primary;
  }
  const chapterJudgeFallback = await u.getPromptAi("storyChapterJudgeModel", userId);
  if (normalizeScalarText((chapterJudgeFallback as Record<string, unknown> | null)?.manufacturer)) {
    return chapterJudgeFallback;
  }
  const orchestratorFallback = await u.getPromptAi("storyOrchestratorModel", userId);
  if (normalizeScalarText((orchestratorFallback as Record<string, unknown> | null)?.manufacturer)) {
    return orchestratorFallback;
  }
  throw new Error("事件进度检测对接的模型未配置");
}

/**
 * 组装给事件进度检测 agent 的最小输入快照。
 *
 * @param input          检测输入
 * @param recentTurnsLimit 带进快照的最近对话条数上限（编排请求参数可覆盖）
 */
function buildEventProgressInputSnapshot(
  input: EvaluateEventProgressInput,
  recentTurnsLimit: number = 10,
): JsonRecord {
  // 事件进度检测和编排、判章必须使用同一套"phase 感知事件读取逻辑"，
  // 否则 phaseId 已经进到事件2，但这里仍按旧 digest 读到事件1，就会出现 1/2/0 混乱。
  const chapterProgress = readChapterProgressState(input.state) as unknown as Record<string, unknown>;
  const currentEvent = readPhaseAwareRuntimeCurrentEventDigestState(input.chapter, input.state);
  const shouldSuppressGuideEvent = shouldSuppressCompletedFreeChapterGuideEvent({
    chapter: input.chapter,
    state: input.state,
    eventFlowType: normalizeScalarText(currentEvent.eventFlowType),
    eventStatus: normalizeEventStatus(currentEvent.eventStatus || chapterProgress.eventStatus),
  });

  // 读取当前 phase 的 stages 信息
  const outline = normalizeChapterRuntimeOutline(input.chapter?.runtimeOutline);
  const currentPhaseId = normalizeScalarText(chapterProgress.phaseId);
  const currentPhase = outline.phases.find((p) => p.id === currentPhaseId);
  const stageIndex = Number(chapterProgress.stageIndex || 0);
  const currentStage = currentPhase?.stages?.[stageIndex] || null;
  const nextStage = currentPhase?.stages?.[stageIndex + 1] || null;

  const recentDialogue = Array.isArray(input.recentMessages)
    ? input.recentMessages
        .slice(-(recentTurnsLimit || 10))
        .map((item) => {
          // 打印 map 处理中的每一个 item
             DebugLogUtil.log("story:event_progress:runtime", "[stage][buildEventProgressInputSnapshot]", JSON.stringify({
                  role: normalizeScalarText(item?.role) || "未知角色",
                  // 事件/阶段标记，帮助AI判断台词归属
                  event_index: item?.eventIndex ?? null,
                  stage_index: item?.stageIndex ?? null,
                  // 角色当前事件/阶段的发言计数
                  role_num_speech_curr_event: item?.roleNumSpeechCurrEvent ?? 0,
                  role_num_speech_curr_stage: item?.roleNumSpeechCurrStage ?? 0,
                }
            ));
          return ({
          role: normalizeScalarText(item?.role) || "未知角色",
          role_type: normalizeScalarText(item?.roleType) || "",
          event_type: normalizeScalarText(item?.eventType) || "",
          content: shortText(item?.content, 160),
          // 事件/阶段标记，帮助AI判断台词归属
          event_index: item?.eventIndex ?? null,
          stage_index: item?.stageIndex ?? null,
          // 角色当前事件/阶段的发言计数
          role_num_speech_curr_event: item?.roleNumSpeechCurrEvent ?? 0,
          role_num_speech_curr_stage: item?.roleNumSpeechCurrStage ?? 0,
        })
        })
        .filter((item) => item.content)
    : [];
  const nextEvent = readNextEventProgressHint(input.chapter, input.state);
  return {
    chapter: {
      id: Number(input.chapter?.id || 0),
      title: normalizeScalarText(input.chapter?.title) || "未命名章节",
    },
    current_event: {
      index: Number(currentEvent.eventIndex || chapterProgress.eventIndex || 0),
      kind: normalizeScalarText(currentEvent.eventKind || chapterProgress.eventKind) || "scene",
      flow: shouldSuppressGuideEvent
        ? "free_runtime"
        : normalizeScalarText(currentEvent.eventFlowType) || "chapter_content",
      status: shouldSuppressGuideEvent
        ? "waiting_input"
        : normalizeEventStatus(currentEvent.eventStatus || chapterProgress.eventStatus),
      summary: shouldSuppressGuideEvent
        ? "自由行动中，等待承接用户的新动作。"
        : normalizeScalarText(currentEvent.eventSummary || chapterProgress.eventSummary),
      facts: shouldSuppressGuideEvent
        ? [
          "当前无进行中的任务",
          "应根据用户最新输入继续自由剧情",
        ]
        : Array.isArray(currentEvent.eventFacts)
        ? currentEvent.eventFacts.map((item) => normalizeScalarText(item)).filter(Boolean)
        : [],
    },
    current_progress: {
      phase_id: normalizeScalarText(chapterProgress.phaseId),
      phase_index: Number(chapterProgress.phaseIndex || 0),
      stage_index: stageIndex,
      total_stages: currentPhase?.stages?.length || 0,
      user_node_status: normalizeScalarText(chapterProgress.userNodeStatus) || "idle",
      pending_goal: normalizeScalarText(chapterProgress.pendingGoal),
      completed_events: Array.isArray(chapterProgress.completedEvents)
        ? chapterProgress.completedEvents.map((item) => normalizeScalarText(item)).filter(Boolean)
        : [],
      // 用户发言计数
      user_speak_count: Number(chapterProgress.userSpeakCount || 0),
      user_speak_required: currentStage?.userSpeakRequired || null,
    },
    current_stage: currentStage
      ? {
        index: stageIndex,
        label: normalizeScalarText(currentStage.label),
        kind: normalizeScalarText(currentStage.kind),
        summary: normalizeScalarText(currentStage.targetSummary),
        user_speak_required: currentStage.userSpeakRequired || null,
      }
      : null,
    next_stage: nextStage
      ? {
        index: stageIndex + 1,
        label: normalizeScalarText(nextStage.label),
        kind: normalizeScalarText(nextStage.kind),
        summary: normalizeScalarText(nextStage.targetSummary),
      }
      : null,
    next_event: nextEvent
      ? {
        index: Number(nextEvent.index || 0),
        kind: normalizeScalarText(nextEvent.kind) || "scene",
        phase_id: normalizeScalarText(nextEvent.phaseId),
        label: normalizeScalarText(nextEvent.label),
        summary: normalizeScalarText(nextEvent.summary),
      }
      : null,
    phase_transition_hint: nextEvent?.transitionHint || "",
    latest_message: {
      role: normalizeScalarText(input.messageRole) || "",
      role_type: normalizeScalarText(input.messageRoleType) || "",
      event_type: normalizeScalarText(input.eventType) || "",
      content: normalizeScalarText(input.messageContent) || "",
    },
    recent_dialogue: recentDialogue,
  };
}

/**
 * 把事件进度检测输入快照压成更适合 debug 日志阅读的结构。
 *
 * 用途：
 * - 快速确认发给 agent 的到底是不是当前事件
 * - 直接看到 latest_message / recent_dialogue 是否把无关内容混进去了
 */
function buildEventProgressDebugSnapshot(snapshot: JsonRecord): JsonRecord {
  const currentEvent =
    typeof snapshot.current_event === "object" && snapshot.current_event !== null
      ? snapshot.current_event as Record<string, unknown>
      : {};
  const currentProgress =
    typeof snapshot.current_progress === "object" && snapshot.current_progress !== null
      ? snapshot.current_progress as Record<string, unknown>
      : {};
  const latestMessage =
    typeof snapshot.latest_message === "object" && snapshot.latest_message !== null
      ? snapshot.latest_message as Record<string, unknown>
      : {};
  const nextEvent =
    typeof snapshot.next_event === "object" && snapshot.next_event !== null
      ? snapshot.next_event as Record<string, unknown>
      : {};
  const currentStage =
    typeof snapshot.current_stage === "object" && snapshot.current_stage !== null
      ? snapshot.current_stage as Record<string, unknown>
      : null;
  const nextStage =
    typeof snapshot.next_stage === "object" && snapshot.next_stage !== null
      ? snapshot.next_stage as Record<string, unknown>
      : null;
  const recentDialogue = Array.isArray(snapshot.recent_dialogue)
    ? snapshot.recent_dialogue as Array<Record<string, unknown>>
    : [];
  return {
    currentEvent: {
      index: Number(currentEvent.index || 0),
      kind: normalizeScalarText(currentEvent.kind),
      flow: normalizeScalarText(currentEvent.flow),
      status: normalizeScalarText(currentEvent.status),
      summary: normalizeScalarText(currentEvent.summary),
      facts: Array.isArray(currentEvent.facts)
        ? currentEvent.facts.map((item) => normalizeScalarText(item)).filter(Boolean)
        : [],
    },
    currentProgress: {
      phaseId: normalizeScalarText(currentProgress.phase_id),
      phaseIndex: Number(currentProgress.phase_index || 0),
      stageIndex: Number(currentProgress.stage_index || 0),
      totalStages: Number(currentProgress.total_stages || 0),
      userNodeStatus: normalizeScalarText(currentProgress.user_node_status),
      pendingGoal: normalizeScalarText(currentProgress.pending_goal),
      completedEvents: Array.isArray(currentProgress.completed_events)
        ? currentProgress.completed_events.map((item) => normalizeScalarText(item)).filter(Boolean)
        : [],
    },
    currentStage: currentStage
      ? {
        index: Number(currentStage.index || 0),
        label: normalizeScalarText(currentStage.label),
        kind: normalizeScalarText(currentStage.kind),
        summary: normalizeScalarText(currentStage.summary),
      }
      : null,
    nextStage: nextStage
      ? {
        index: Number(nextStage.index || 0),
        label: normalizeScalarText(nextStage.label),
        kind: normalizeScalarText(nextStage.kind),
        summary: normalizeScalarText(nextStage.summary),
      }
      : null,
    nextEvent: {
      index: Number(nextEvent.index || 0),
      kind: normalizeScalarText(nextEvent.kind),
      phaseId: normalizeScalarText(nextEvent.phase_id),
      label: normalizeScalarText(nextEvent.label),
      summary: normalizeScalarText(nextEvent.summary),
      transitionHint: normalizeScalarText(snapshot.phase_transition_hint),
    },
    latestMessage: {
      role: normalizeScalarText(latestMessage.role),
      roleType: normalizeScalarText(latestMessage.role_type),
      eventType: normalizeScalarText(latestMessage.event_type),
      content: normalizeScalarText(latestMessage.content),
      contentLength: normalizeScalarText(latestMessage.content).length,
    },
    recentDialogueCount: recentDialogue.length,
    recentDialogue: recentDialogue.map((item) => ({
      role: normalizeScalarText(item.role),
      roleType: normalizeScalarText(item.role_type),
      eventType: normalizeScalarText(item.event_type),
      content: normalizeScalarText(item.content),
    })),
  };
}

/**
 * 构造最终发送给模型的用户 prompt。
 */
function buildEventProgressPrompt(input: EvaluateEventProgressInput): string {
  return JSON.stringify(buildEventProgressInputSnapshot(input), null, 2);
}

/**
 * 打印事件进度检测的 runtime/stats 日志。
 */
function buildEventProgressStats(input: {
  systemPrompt: string;
  prompt: string;
  inputSnapshot: JsonRecord;
  responseText: string;
  parsedResolution?: AiEventProgressResolution | null;
  tokenUsage?: EventProgressTokenUsage | null;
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
  const inputDebugSnapshot = buildEventProgressDebugSnapshot(input.inputSnapshot);
  const runtimeLog = {
    manufacturer: input.manufacturer,
    model: input.model,
    reasoningEffort: input.reasoningEffort || "",
    traceMeta: normalizeTraceMeta(input.traceMeta),
    inputSnapshot: inputDebugSnapshot,
    requestChars: input.systemPrompt.length + input.prompt.length,
    systemChars: input.systemPrompt.length,
    userChars: input.prompt.length,
    requestStatus: input.requestStatus,
    responseText: input.responseText,
    responseTextLength: input.responseText.length,
    parsedResolution: input.parsedResolution || null,
    tokenUsage: input.tokenUsage || null,
    buildMs: Number(input.buildMs || 0),
    invokeMs: Number(input.invokeMs || 0),
    totalMs: Number(input.totalMs || 0),
  };
  console.log("[story:event_progress:runtime]", JSON.stringify(runtimeLog));
  DebugLogUtil.log("story:event_progress:stats", `request_chars=${runtimeLog.requestChars} system_chars=${runtimeLog.systemChars} user_chars=${runtimeLog.userChars} request_status=${input.requestStatus} build_ms=${runtimeLog.buildMs} invoke_ms=${runtimeLog.invokeMs} total_ms=${runtimeLog.totalMs}`);
  DebugLogUtil.log("story:event_progress:stats", `| 输入摘要 | current_event=${inputDebugSnapshot.currentEvent?.index || 0}/${inputDebugSnapshot.currentEvent?.status || ""} ↩ phase=${inputDebugSnapshot.currentProgress?.phaseId || ""} ↩ next_event=${inputDebugSnapshot.nextEvent?.index || 0}/${inputDebugSnapshot.nextEvent?.label || ""} ↩ latest_role=${inputDebugSnapshot.latestMessage?.role || ""}/${inputDebugSnapshot.latestMessage?.eventType || ""} ↩ recent_dialogue_count=${inputDebugSnapshot.recentDialogueCount || 0} | - | - |`);
  DebugLogUtil.log("story:event_progress:stats", `| 解析结果 | ended=${String(input.parsedResolution?.ended ?? "")} ↩ event_status=${normalizeScalarText(input.parsedResolution?.eventStatus)} ↩ progress_summary=${shortText(input.parsedResolution?.progressSummary, 240000)} ↩ reason=${shortText(input.parsedResolution?.reason, 240000)} | - | - |`);
  DebugLogUtil.log("story:event_progress:stats", `| 区块 | 实际内容 | 字符数 | 估算 Tokens |`);
  DebugLogUtil.log("story:event_progress:stats", `| System Prompt | ${shortText(input.systemPrompt, 240000) || "无"} | ${input.systemPrompt.length} | ${Math.max(input.systemPrompt ? 1 : 0, Math.ceil(input.systemPrompt.length / 4))} |`);
  DebugLogUtil.log("story:event_progress:stats", `| 用户提示词 | ${shortText(input.prompt, 240000) || "无"} | ${input.prompt.length} | ${Math.max(input.prompt ? 1 : 0, Math.ceil(input.prompt.length / 4))} |`);
  DebugLogUtil.log("story:event_progress:stats", `| 返回内容 | ${shortText(input.responseText, 240000) || "无"} | ${input.responseText.length} | ${Math.max(input.responseText ? 1 : 0, Math.ceil(input.responseText.length / 4))} |`);
  if (input.tokenUsage) {
    DebugLogUtil.log("story:event_progress:stats", `| 实际推理消耗 | input=${input.tokenUsage.inputTokens || 0}, output=${input.tokenUsage.outputTokens || 0}, reasoning=${input.tokenUsage.reasoningTokens || 0} | - | - |`);
  }
  DebugLogUtil.log("story:event_progress:stats", `耗时: ${Date.now() - input.start}ms`);
}

/**
 * 调用 AI 判断当前事件进度。
 *
 * 返回 null 代表：
 * - prompt 未配置
 * - 模型未配置
 * - 模型调用失败
 *
 * 此时调用方必须回退到旧规则逻辑。
 */
export async function evaluateEventProgressByAi(
  input: EvaluateEventProgressInput,
): Promise<AiEventProgressResolution | null> {
  const totalStartedAt = Date.now();
  const start = Date.now();
  // ★ 事件链 v2：自由模式门控 —— 自由模式不调用事件进度判定。
  //
  // 背景：
  // - 自由模式下没有静态事件提纲，事件进度判定要回答的「当前事件是否结束、下一步到哪」
  //   在这里没有意义；
  // - 自由模式的事件推进完全由编排 AI 负责（编排结果里的 eventFacts 持续写入 digest），
  //   如果这里再跑一次判定，AI#2 会对着动态事件瞎猜，容易把 phase 错切到不存在的下一事件；
  // - 自由模式仍然需要事实记录，那部分由编排 AI + 记忆管理器负责，不依赖本判定。
  //
  // ★ 判定维度（v2 修正）：
  // - 之前用的是 `isFreeChapterRuntimeMode(chapter)`，那是**章节属性**（没有完成条件/切章规则），
  //   会把「有完整静态事件链、但没有章节完成条件」的章节整个判成自由模式，
  //   导致事件进度判定被跳过 → 事件永远停在第一个事件上（事件不推进）。
  // - 现在改为**运行态**判定：只有真正进入自由模式（当前事件 flowType 已是 free_runtime，
  //   或章节根本没有静态 phase）才跳过。
  //   「自由章节」只说明这一章不判章结束、不按 endingRules 切章，与事件推进无关。
  if (isFreeRuntimeFlowState(input.state, input.chapter)) {
    // 这里用 console.log 而不是 DebugLogUtil.log：自由模式跳过判定直接影响 AI 调用量，
    // 属于需要在生产日志里也能看到的关键行为，不应该只在 debug 开关打开时才可见。
    console.log("[story:event_progress:runtime] 自由模式：跳过事件进度判定", JSON.stringify({
      chapterId: Number(input.chapter?.id || 0),
      chapterTitle: normalizeScalarText(input.chapter?.title),
      runtimeFreeMode: true,
    }));
    return null;
  }
  // story-event-progress
  const systemPrompt = await loadEventProgressPrompt();
  // ★ 编排请求参数（设置页「模型调整 → 编排请求参数 → 事件进度参数」）。
  //   默认全部为 null → 完全沿用程序代码里的原始默认值（世界书 GLOBAL 预算 / 最近 10 条对话 / 不重试）。
  const agentParams = await resolveAgentParams(input.userId, "eventProgress");
  const inputSnapshot = buildEventProgressInputSnapshot(
    input,
    resolveAgentRecentTurns(agentParams, 10),
  );
  const userPrompt = JSON.stringify(inputSnapshot, null, 2);
  if (!systemPrompt) {
    buildEventProgressStats({
      systemPrompt: "",
      prompt: userPrompt,
      inputSnapshot,
      responseText: "未加载到 AI故事-事件进度检测 Prompt，已回退到规则推进。",
      parsedResolution: null,
      tokenUsage: null,
      requestStatus: "skip_no_prompt",
      manufacturer: "",
      model: "",
      reasoningEffort: "",
      buildMs: 0,
      invokeMs: 0,
      totalMs: Date.now() - totalStartedAt,
      traceMeta: input.traceMeta,
      start,
    });
    return null;
  }
  const buildStartedAt = Date.now();
  // ★ 世界书注入：事件进度判定参考世界设定
  let worldKnowledge = "";
  const wId = Number((input.world as any)?.id || 0);
  if (wId) {
    try {
      const scanText = [
        String(input.messageContent || ""),
        ...(Array.isArray(input.recentMessages) ? input.recentMessages.map((m: any) => String(m?.content || "")) : []),
      ].filter(Boolean).join("\n");
      const wbRows = await getGameDb()("t_worldBook").where({ worldId: wId }).select("*");
      const wbEntries = normalizeWorldBookOutput(wbRows);
      const worldBookBudget = resolveAgentWorldBookBudget(agentParams, GLOBAL_WORLD_BOOK_TOKEN_BUDGET);
      worldKnowledge = buildWorldKnowledgeText(wbEntries, scanText, worldBookBudget, "event_progress_judge");
    } catch (e) {
      console.warn("[event_progress_judge] 世界书加载失败", e);
    }
  }
  const prompt = JSON.stringify(inputSnapshot, null, 2) + (worldKnowledge ? `\n\n【世界知识】\n${worldKnowledge}` : "");
  const buildMs = Date.now() - buildStartedAt;
  let rawText = "";
  let tokenUsage: EventProgressTokenUsage | null = null;
  let requestStage = "resolve_model";
  let invokeMs = 0;
  try {
    const modelConfig = await resolveEventProgressModel(input.userId);
    // ★ 编排请求参数：该 Agent 自己的接口超时（未设置时沿用公共组 / 不限时）。
    applyAgentTimeout(modelConfig as Record<string, unknown>, agentParams);
    requestStage = "invoke_model";
    logEventProgressKeyNode("storyEventProgressModel:invoke:start", input.traceMeta, {
      chapterId: Number(input.chapter?.id || 0),
      eventType: normalizeScalarText(input.eventType),
      messageLength: normalizeScalarText(input.messageContent).length,
    });
    const invokeStartedAt = Date.now();
    const result = await u.ai.text.invoke(
      {
        usageType: "事件进度检测",
        usageRemark: normalizeScalarText(input.chapter?.title) || "未知章节",
        usageMeta: {
          stage: "storyEventProgressModel",
          chapterId: Number(input.chapter?.id || 0),
          chapterTitle: normalizeScalarText(input.chapter?.title),
        },
        output: eventProgressOutputSchema,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
        maxRetries: resolveAgentMaxRetries(agentParams, 0),
      },
      modelConfig as any,
    );
    invokeMs = Date.now() - invokeStartedAt;
    logEventProgressKeyNode("storyEventProgressModel:invoke:done", input.traceMeta, { invokeMs });
    const rawObject = (result as any)?.object ?? (typeof result === "object" ? result : null);
    const responseObject = normalizeResultObject(rawObject);
    const responseObjectText = responseObject ? JSON.stringify(responseObject, null, 2) : "";
    const fallbackText = unwrapModelText((result as any)?.text || "");
    rawText = responseObjectText || fallbackText;
    tokenUsage = {
      inputTokens: Number((result as any)?.usage?.inputTokens || 0),
      outputTokens: Number((result as any)?.usage?.outputTokens || 0),
      reasoningTokens: Number((result as any)?.usage?.outputTokenDetails?.reasoningTokens || (result as any)?.usage?.reasoningTokens || 0),
    };
    const fieldMap = parseFieldMap(rawText);
    const ended = normalizeBoolean(
      responseObject?.ended
      ?? getPlainField(fieldMap, "ended"),
    );
    const resolution: AiEventProgressResolution = {
      ended: ended ?? false,
      eventStatus: normalizeEventStatus(
        responseObject?.event_status
        ?? responseObject?.eventStatus
        ?? getPlainField(fieldMap, "event_status", "eventstatus"),
      ),
      progressSummary: normalizeScalarText(
        responseObject?.progress_summary
        ?? responseObject?.progressSummary
        ?? getPlainField(fieldMap, "progress_summary", "progresssummary"),
      ) || null,
      progressFacts: Array.isArray(responseObject?.progress_facts)
        ? responseObject.progress_facts.map((item) => normalizeScalarText(item)).filter(Boolean)
        : [],
      reason: normalizeScalarText(
        responseObject?.reason
        ?? getPlainField(fieldMap, "reason"),
      ) || null,
    };
    buildEventProgressStats({
      systemPrompt,
      prompt,
      inputSnapshot,
      responseText: rawText,
      parsedResolution: resolution,
      tokenUsage,
      requestStatus: "success",
      manufacturer: normalizeScalarText((modelConfig as any)?.manufacturer),
      model: normalizeScalarText((modelConfig as any)?.model),
      reasoningEffort: normalizeScalarText((modelConfig as any)?.reasoningEffort),
      buildMs,
      invokeMs,
      totalMs: Date.now() - totalStartedAt,
      traceMeta: input.traceMeta,
      start,
    });
    return resolution;
  } catch (err) {
    buildEventProgressStats({
      systemPrompt,
      prompt,
      inputSnapshot,
      responseText: rawText || `事件进度检测未拿到模型返回内容（阶段: ${requestStage}）`,
      parsedResolution: null,
      tokenUsage,
      requestStatus: "fallback",
      manufacturer: "",
      model: "",
      reasoningEffort: "",
      buildMs,
      invokeMs,
      totalMs: Date.now() - totalStartedAt,
      traceMeta: input.traceMeta,
      start,
    });
    console.warn("[story:event_progress:runtime]error", {
      chapterId: Number(input.chapter?.id || 0),
      chapterTitle: normalizeScalarText(input.chapter?.title),
      traceMeta: normalizeTraceMeta(input.traceMeta),
      stage: requestStage,
      message: (err as any)?.message || String(err),
    });
    // ★ 中间 Agent 异常诊断：让用户能看见「事件进度检测」这一步出问题了。
    recordAgentDiagnostic("eventProgress", (err as any)?.message || String(err));
    return null;
  }
}
