import {
  getGameDb,
  normalizeChapterOutput,
  normalizeMessageOutput,
  normalizeRolePair,
  normalizeSessionState,
  nowTs,
  parseJsonSafe,
  readChapterProgressState,
  readDefaultRuntimeEventViewState,
  readRuntimeCurrentEventDigestState,
  normalizeChapterRuntimeOutline,
  RuntimeEventDigestState,
  RuntimeEventViewState,
  syncRuntimeCurrentEventFromChapterProgress,
  advanceWorldClock,
  detectNarrativeTimeJump,
  getWeatherForSlot,
  isFreeChapterRuntimeMode,
  readTimeMode,
  readWorldClock,
  WORLD_TIME_SLOTS,
  toJsonText,
  upsertRuntimeEventDigestState,
  normalizeWorldBookOutput,
  buildWorldKnowledgeText,
  setChapterProgressState,
  writeOrchestrationViewToState,
} from "@/lib/gameEngine";
import { ensureWorldRolesWithAiParameterCards } from "@/lib/roleParameterCard";
import { applyExplicitMemoryDirectiveToPlayerCard } from "@/modules/game-runtime/services/PlayerMemoryDirectiveService";
import { getCurrentUserId } from "@/lib/requestContext";
import {
  getStoryRuntimeSettings,
  resolveAiContextSpeed,
} from "@/lib/storyRuntimeSettings";
import {
  loadPublishedChapter,
  loadPublishedFirstChapter,
  loadPublishedChapters,
} from "@/modules/game-runtime/services/publishedRuntime";
import {
  alignSessionProgress,
  extractOldPhaseIdsFromState,
  ProgressAlignReport,
} from "@/modules/game-runtime/services/progressAlign";
import { runStoryUpdateAlignAgent, mergeAiAlignIntoReport } from "@/modules/game-runtime/agents/storyUpdateAlign/StoryUpdateAlignAgent";
import {
  applyMemoryResultToState,
  applyNarrativeMemoryHintsToState,
  advanceNarrativeUntilPlayerTurn,
  NarrativePlanSummary,
  RuntimeMessageInput,
  allowPlayerTurn,
  applyOrchestratorResultToState,
  applyPlayerProfileFromMessageToState,
  canPlayerSpeakNow,
  markForcePlayerTurnNext,
  resolveOpeningMessage,
  refreshStoryMemoryBestEffort,
  runtimeStoryRoles,
  normalizeScalarText,
  runNarrativePlan,
  runNarrativeOrchestrator,
  setRuntimeTurnState,
  summarizeNarrativePlan,
  triggerStoryMemoryRefreshInBackground,
} from "@/modules/game-runtime/engines/NarrativeOrchestrator";
import {
  applyAiEventProgressResolution,
  AiEventProgressResolution,
  recordChapterProgressSignals,
  initializeChapterProgressForState,
  markCurrentUserNodeCompleted,
  readNextEventProgressHint,
  syncChapterProgressWithRuntime,
} from "@/modules/game-runtime/engines/ChapterProgressEngine";
import { handleMiniGameTurn, isMiniGameActiveState, readActiveTaskStateFromState } from "@/modules/game-runtime/engines/MiniGameController";
import { evaluateTaskProgress } from "@/modules/game-runtime/agents/taskMode/TaskProgressAgent";
// ★ P1: 记忆凝练完成后写入 t_role_memory，供角色发言器按角色过滤读取
import { directTaskNarrative } from "@/modules/game-runtime/agents/taskMode/TaskDirectorAgent";
import { evaluateTaskCompletion } from "@/modules/game-runtime/agents/taskMode/TaskCompletionAgent";
import { analyzeIntentWithAi as analyzeTaskIntent } from "@/modules/game-runtime/agents/intentAnalyzer/IntentClassifier";
import { resolveIntentAnalysisTiming } from "@/modules/game-runtime/services/agentRuntimeParams";
import { runTaskProgressEngine } from "@/modules/game-runtime/engines/TaskProgressEngine";
import {
  applyAttributeChanges,
  runTriggerEngine,
} from "@/modules/game-runtime/engines/TriggerEngine";
import { evaluateRuntimeOutcome } from "@/modules/game-runtime/services/ChapterRuntimeService";
import { evaluateEventProgressByAi } from "@/modules/game-runtime/services/EventProgressRuntimeService";
import {
  ensureFreeTaskMiniGameState,
  isActiveFreeTaskDoing,
  maybeActivateFreeChapterTaskEvent,
  mergeProcessItemPhases,
  normalizeTaskProcess,
} from "@/modules/game-runtime/services/FreeChapterTaskService";
import { persistSnapshotIfNeeded } from "@/modules/game-runtime/services/SnapshotService";
import {
  AppliedDelta,
  AttributeChangeInput,
  TaskProgressChange,
  TriggerHit,
} from "@/modules/game-runtime/types/runtime";
import { DebugLogUtil } from "@/utils/debugLogUtil";
import {miniGameStateManager, MiniGameOrchestrationResult} from "@/modules/game-runtime/engines/MiniGameStateManager";
import {GLOBAL_WORLD_BOOK_TOKEN_BUDGET, TASK_CHAIN_WORLD_BOOK_TOKEN_BUDGET} from "@/constants/gobal.const";

// ==================== 游玩模式回溯功能内存缓存 ====================
//
// 设计：
//   - 内存层：每个 sessionId 保留最近 SESSION_REVISIT_HOT_SIZE 条，热数据直接命中
//   - 持久化层：t_sessionMessage.revisitData 字段
//   - 读取顺序：优先内存 → 数据库字段 → 提示缺少记忆

const SESSION_REVISIT_HOT_SIZE = 10; // 内存保留最近 N 条

interface SessionRevisitCacheItem {
  sessionId: string;
  messageId: number;
  revisitData: SessionMessageRevisitData;
  capturedAt: number;
}

// 内存层：sessionId -> 最近 N 条（按 messageId 升序）
const SESSION_REVISIT_HOT = new Map<string, SessionRevisitCacheItem[]>();

// ==================== Session 编排锁 ====================
//
// 防止同一 session 的并发编排请求导致重复台词。
// 内存级互斥锁：同一 sessionId 同时只允许一个编排/commit 操作执行。

const SESSION_LOCKS = new Map<string, Promise<any>>();

export async function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = SESSION_LOCKS.get(sessionId) || Promise.resolve();
  const next = prev.then(() => fn(), (err) => { throw err; });
  SESSION_LOCKS.set(sessionId, next);
  try {
    return await next;
  } finally {
    if (SESSION_LOCKS.get(sessionId) === next) {
      SESSION_LOCKS.delete(sessionId);
    }
  }
}

// 保存回溯点到内存缓存
function saveSessionRevisitToHotCache(
  sessionId: string,
  messageId: number,
  revisitData: SessionMessageRevisitData,
): void {
  const items = SESSION_REVISIT_HOT.get(sessionId) || [];
  // 移除重复的 messageId
  const filtered = items.filter((item) => item.messageId !== messageId);
  // 添加新的
  filtered.push({
    sessionId,
    messageId,
    revisitData,
    capturedAt: revisitData.t,
  });
  // 按 messageId 排序
  filtered.sort((a, b) => a.messageId - b.messageId);
  // 保留最近 N 条
  const trimmed = filtered.slice(-SESSION_REVISIT_HOT_SIZE);
  SESSION_REVISIT_HOT.set(sessionId, trimmed);
}

// 从内存缓存读取回溯点
function readSessionRevisitFromHotCache(
  sessionId: string,
  messageId: number,
): SessionMessageRevisitData | null {
  const items = SESSION_REVISIT_HOT.get(sessionId);
  if (!items) return null;
  const found = items.find((item) => item.messageId === messageId);
  return found?.revisitData || null;
}

// 清空指定 session 的缓存
export function clearSessionRevisitCache(sessionId: string): void {
  SESSION_REVISIT_HOT.delete(sessionId);
}

// 清空所有缓存
export function clearAllSessionRevisitCaches(): void {
  SESSION_REVISIT_HOT.clear();
}

/**
 * 切章时清理上一章残留的运行态事件缓存。
 *
 * 用途：
 * - 正式游玩链切到下一章后，新章节同样会从 eventIndex=1 开始；
 * - 如果保留上一章的 currentEvent/currentEventDigest/dynamicEvents/chapterProgress，
 *   编排师就会把上一章的事件 1 误当成新章节的事件 1 继续使用；
 * - 这里和调试链保持一致，在真正进入新章节前先把旧章事件缓存清空。
 */
function resetSessionChapterRuntimeOnSwitch(
  state: Record<string, any>,
  nextChapterId: number | null,
  previousChapterId?: number | null,
  nextChapterTitle?: string | null,
): void {
  const normalizedNextChapterId = Number(nextChapterId || 0) || 0;
  const normalizedPreviousChapterId = Number(
    previousChapterId ?? state.chapterId ?? 0,
  ) || 0;
  const chapterSwitched = normalizedNextChapterId > 0
    && normalizedPreviousChapterId > 0
    && normalizedNextChapterId !== normalizedPreviousChapterId;
  if (!chapterSwitched) {
    return;
  }
  // 这些字段都和"当前章节的事件推进"强绑定。
  // 一旦切章还继续保留，后续读取 current_event 时就会串到上一章。
  delete state.currentEvent;
  delete state.currentEventDigest;
  delete state.eventDigestWindow;
  delete state.eventDigestWindowText;
  delete state.dynamicEvents;
  delete state.chapterProgress;
  delete state.__pendingEndingGuide;
  // 方向2：对齐报告与具体章节绑定，切章后清掉，避免前端弹错章节的对齐预览。
  delete state.alignReport;
  state.chapterId = normalizedNextChapterId;
  if (String(nextChapterTitle || "").trim()) {
    state.chapterTitle = String(nextChapterTitle || "").trim();
  }
}

/**
 * 开场白不属于章节事件图，提交或消费开场白后必须回到章节第一个内容事件。
 *
 * 用途：
 * - 防止旧初始快照或开场白裁决把 phase_1 误标为 completed；
 * - 保证 `/initStory -> /introduction -> /orchestration` 后编排师读取的是事件 1，而不是事件 2。
 */
function resetSessionChapterContentProgressForOpening(chapter: any, state: Record<string, any>): void {
  if (!chapter) return;
  delete state.currentEvent;
  delete state.currentEventDigest;
  delete state.eventDigestWindow;
  delete state.eventDigestWindowText;
  delete state.dynamicEvents;
  delete state.chapterProgress;
  delete state.__pendingEndingGuide;
  state.chapterId = Number(chapter.id || 0) || state.chapterId || null;
  state.chapterTitle = String(chapter.title || "").trim() || String(state.chapterTitle || "").trim();
  initializeChapterProgressForState(chapter, state);
  syncChapterProgressWithRuntime(chapter, state);
}

/**
 * 判断消息是否为章节外开场白。
 *
 * 用途：开场白只负责展示入场文案，不能触发章节判定、事件完成或章节切换。
 */
function isOpeningRuntimeEventType(eventType: unknown): boolean {
  return String(eventType || "").trim() === "on_opening";
}

export interface AddSessionMessageInput {
  sessionId: string;
  roleType?: string | null;
  role?: string | null;
  content: string;
  eventType?: string | null;
  meta?: unknown;
  attrChanges?: AttributeChangeInput[] | null;
  saveSnapshot?: boolean | null;
  orchestrate?: boolean | null;
}

export interface AddSessionMessageResult {
  sessionId: string;
  status: string;
  chapterId: number | null;
  message: Record<string, any> | null;
  narrativeMessage: Record<string, any> | null;
  generatedMessages: Record<string, any>[];
  narrativePlan: any | null;
  currentEventDigest: RuntimeEventViewState["currentEventDigest"];
  eventDigestWindow: RuntimeEventViewState["eventDigestWindow"];
  eventDigestWindowText: RuntimeEventViewState["eventDigestWindowText"];
  /**
   * 历史兼容字段：保留在类型里防止外部直接访问炸错；
   * 当前 addMessage 实际已不再返回，前端应通过 /game/storyInfo 接力刷新 state。
   */
  chapter?: Record<string, any> | null;
  state?: Record<string, any>;
  chapterSwitchMessage?: Record<string, any> | null;
  triggered?: TriggerHit[];
  taskProgress?: TaskProgressChange[];
  deltas?: AppliedDelta[];
  snapshotSaved?: boolean;
  snapshotReason?: string;
}

export type ContinueSessionNarrativeResult = AddSessionMessageResult;

export interface SessionNarrativePlanResult {
  role: string;
  roleType: string;
  motive: string;
  awaitUser: boolean;
  nextRole: string;
  nextRoleType: string;
  memoryHints: string[];
  source: "ai" | "fallback" | "rule";
  triggerMemoryAgent: boolean;
  eventType: string;
  presetContent: string | null;
  eventAdjustMode?: "keep" | "update" | "waiting_input" | "completed";
  eventIndex?: number;
  eventKind?: "opening" | "scene" | "user" | "fixed" | "ending";
  eventSummary?: string;
  eventFacts?: string[];
  eventStatus?: "idle" | "active" | "waiting_input" | "completed";
  speakerMode?: "template" | "fast" | "premium";
  speakerRouteReason?: string;
  nextNarrativePlan?: SessionNarrativePlanResult | null;
  orchestratorRuntime?: {
    modelKey: string;
    manufacturer: string;
    model: string;
    reasoningEffort: "none" | "minimal" | "low" | "medium" | "high" | "";
    payloadMode: "compact" | "advanced";
    payloadModeSource: "explicit" | "inferred";
  };
  /** 剧情推动模式:本轮编排显式声明的时间推进 { tick, weather?, reason? } 或时段数 */
  timeAdvance?: { tick: number; weather?: string; reason?: string } | number;
  /** 阶段2 debug:本轮激活注入的世界书条目（title+category+constant+content），透传给前端展示 */
  activatedWorldBook?: { title: string; category: string; constant: boolean; content: string }[];
}

export interface SessionChapterCommand {
  type: "init_chapter";
  chapterId: number;
  chapterTitle: string;
  trigger: "chapter_completed";
}

export interface SessionOrchestrationResult {
  sessionId: string;
  status: string;
  chapterId: number | null;
  expectedRole: string;
  expectedRoleType: string;
  command?: SessionChapterCommand | null;
  currentEventDigest: RuntimeEventViewState["currentEventDigest"];
  eventDigestWindow: RuntimeEventViewState["eventDigestWindow"];
  eventDigestWindowText: RuntimeEventViewState["eventDigestWindowText"];
  plan: SessionNarrativePlanResult | null;
  /** 编排错误标识：本轮应产生编排但 plan 无效（role/motive 都空）时置 "orchestration_failed"。
   *  合法中间态（章节切换/waiting_input/null plan）不置。前端据此提示重新编排。 */
  orchestrationError?: string | null;
}

export interface InitSessionChapterResult {
  sessionId: string;
  status: string;
  worldId: number;
  chapterId: number | null;
  chapterTitle: string;
  state: Record<string, any>;
  chapter: Record<string, any> | null;
  currentEventDigest: RuntimeEventViewState["currentEventDigest"];
  eventDigestWindow: RuntimeEventViewState["eventDigestWindow"];
  eventDigestWindowText: RuntimeEventViewState["eventDigestWindowText"];
}

type SessionOrchestrationResultSeed = Omit<
  SessionOrchestrationResult,
  "currentEventDigest" | "eventDigestWindow" | "eventDigestWindowText"
>;

export interface SessionMessageRevisitData {
  v: 1;
  c: number | null;
  s: string;
  r: number;
  t: number;
  st: Record<string, any>;
}

export interface CommitSessionNarrativeTurnInput {
  sessionId: string;
  state?: Record<string, any> | null;
  chapterId?: number | null;
  status?: string | null;
  role?: string | null;
  roleType?: string | null;
  eventType?: string | null;
  content: string;
  createTime?: number | null;
  saveSnapshot?: boolean | null;
}

export class SessionServiceError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "SessionServiceError";
  }
}

export function isSessionServiceError(err: unknown): err is SessionServiceError {
  return err instanceof SessionServiceError;
}

function parseJsonMaybe(input: unknown): Record<string, any> {
  return parseJsonSafe<Record<string, any>>(input, {});
}

function pushRecentEvent(state: Record<string, any>, event: Record<string, any>): void {
  const list = Array.isArray(state.recentEvents) ? state.recentEvents : [];
  list.push(event);
  state.recentEvents = list.slice(-20);
}

function normalizeMessageId(value: unknown): number {
  const n = Number(Array.isArray(value) ? value[0] : value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeSessionRound(state: Record<string, any>): number {
  const round = Number(state.round || 0);
  return Number.isFinite(round) && round >= 0 ? round : 0;
}

function normalizeSessionChapterId(chapterId: number | null | undefined, state: Record<string, any>): number | null {
  const explicitChapterId = Number(chapterId || 0);
  if (Number.isFinite(explicitChapterId) && explicitChapterId > 0) {
    return explicitChapterId;
  }
  const stateChapterId = Number(state.chapterId || 0);
  return Number.isFinite(stateChapterId) && stateChapterId > 0 ? stateChapterId : null;
}

export function buildSessionMessageRevisitData(params: {
  state: Record<string, any>;
  chapterId: number | null | undefined;
  status: string;
  capturedAt?: number;
}): SessionMessageRevisitData {
  return {
    v: 1,
    c: normalizeSessionChapterId(params.chapterId, params.state),
    s: String(params.status || "active").trim() || "active",
    r: normalizeSessionRound(params.state),
    t: Number(params.capturedAt || nowTs()) || nowTs(),
    st: parseJsonSafe<Record<string, any>>(toJsonText(params.state, {}), {}),
  };
}

export function readSessionMessageRevisitData(
  input: unknown,
  sessionId?: string,
  messageId?: number,
): SessionMessageRevisitData | null {
  // 1. 优先从内存缓存读取
  if (sessionId && messageId && Number.isFinite(messageId) && messageId > 0) {
    const cached = readSessionRevisitFromHotCache(sessionId, messageId);
    if (cached) {
      return cached;
    }
  }
  
  // 2. 从数据库字段读取
  const parsed = parseJsonMaybe(input);
  if (!Object.keys(parsed).length) return null;
  const state = parseJsonMaybe(parsed.st);
  if (!Object.keys(state).length) return null;
  const round = Number(parsed.r || 0);
  const capturedAt = Number(parsed.t || 0);
  const chapterId = Number(parsed.c || 0);
  
  const result: SessionMessageRevisitData = {
    v: 1,
    c: Number.isFinite(chapterId) && chapterId > 0 ? chapterId : null,
    s: String(parsed.s || "active").trim() || "active",
    r: Number.isFinite(round) && round >= 0 ? round : 0,
    t: Number.isFinite(capturedAt) && capturedAt > 0 ? capturedAt : 0,
    st: state,
  };
  
  // 如果从数据库读取成功，同时缓存到内存
  if (sessionId && messageId && Number.isFinite(messageId) && messageId > 0) {
    saveSessionRevisitToHotCache(sessionId, messageId, result);
  }
  
  return result;
}

export async function persistSessionMessageRevisitData(params: {
  db: any;
  rows: Array<Record<string, any> | null | undefined>;
  state: Record<string, any>;
  chapterId: number | null | undefined;
  status: string;
  capturedAt?: number;
  sessionId?: string | null; // 添加 sessionId 参数
}): Promise<void> {
  const rowIds = params.rows
    .map((row) => Number(row?.id || 0))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (!rowIds.length) return;
  const revisitData = buildSessionMessageRevisitData({
    state: params.state,
    chapterId: params.chapterId,
    status: params.status,
    capturedAt: params.capturedAt,
  });
  
  // 保存到内存缓存
  if (params.sessionId) {
    rowIds.forEach((messageId) => {
      saveSessionRevisitToHotCache(params.sessionId!, messageId, revisitData);
    });
  }
  
  // 持久化到数据库
  const revisitDataText = toJsonText(revisitData, {});
  await params.db("t_sessionMessage").whereIn("id", rowIds).update({
    revisitData: revisitDataText,
  });
  const parsedRevisitData = parseJsonMaybe(revisitDataText);
  params.rows.forEach((row) => {
    if (!row || typeof row !== "object") return;
    row.revisitData = parsedRevisitData;
  });
}

function buildRecentMessages(rows: any[], state?: any): RuntimeMessageInput[] {
  // 获取当前事件/阶段标记，用于补充历史消息
  const chapterProgress = state ? readChapterProgressState(state) : null;
  return rows
    .reverse()
    .map((item: any) => {
      // 解析 meta，提取事件标记
      let metaData: Record<string, any> = {};
      if (item.meta) {
        try {
          metaData = JSON.parse(item.meta) || {};
        } catch { /* ignore */ }
      }
      // 从 meta 中读取标记，如果没有（undefined）则使用当前 chapterProgress 的值
      // 注意：不能简单用 ?? 操作符，因为 null ?? fallback 会返回 null
      const hasEventIndex = metaData.hasOwnProperty("eventIndex");
      const hasStageIndex = metaData.hasOwnProperty("stageIndex");
      const hasPhaseId = metaData.hasOwnProperty("phaseId");

      // 角色发言计数
      const roleData: Record<string, any> = metaData.roleData || {};
      const roleNumSpeechCurrEvent = Number(roleData.numSpeechCurrEvent || 0);
      const roleNumSpeechCurrStage = Number(roleData.numSpeechCurrStage || 0);

      DebugLogUtil.log("story:event_progress:runtime", "[stage][buildRecentMessages]", JSON.stringify({
        role: String(item.role || ""),
        eventIndex: hasEventIndex ? metaData.eventIndex : (chapterProgress?.eventIndex ?? null),
        stageIndex: hasStageIndex ? metaData.stageIndex : (chapterProgress?.stageIndex ?? 0),
      }));

      return {
        messageId: Number(item.id || 0),
        role: String(item.role || ""),
        roleType: String(item.roleType || ""),
        eventType: String(item.eventType || ""),
        content: String(item.content || ""),
        createTime: Number(item.createTime || 0),
        eventIndex: hasEventIndex ? metaData.eventIndex : (chapterProgress?.eventIndex ?? null),
        stageIndex: hasStageIndex ? metaData.stageIndex : (chapterProgress?.stageIndex ?? 0),
        phaseId: hasPhaseId ? metaData.phaseId : (chapterProgress?.phaseId ?? null),
        roleNumSpeechCurrEvent,
        roleNumSpeechCurrStage,
      };
    });
}

/**
 * 检查是否需要调用 AI #2 (evaluateEventProgressByAi)。
 *
 * 这个函数从 applySessionUserEventProgress 的 fast path 检查逻辑中提取，
 * 用于在 addSessionMessage 中预判断是否需要预计算 AI #2。
 *
 * Fast path:
 * - 如果 chapter 为 null，不需要 AI
 * - 如果是 user phase，不需要 AI（直接 markCurrentUserNodeCompleted）
 * - 如果消息内容是 "."，不需要 AI（没有实质内容）
 *
 * @returns true 表示需要调用 AI #2，false 表示走 fast path
 */
function checkEventProgressAiNeeded(
  chapter: any,
  state: Record<string, any>,
  messageContent: string
): boolean {
  if (!chapter) return false;

  initializeChapterProgressForState(chapter, state);
  syncChapterProgressWithRuntime(chapter, state);

  const currentProgress = readChapterProgressState(state);
  const outline = normalizeChapterRuntimeOutline(chapter?.runtimeOutline);
  const currentPhase = outline.phases.find((p) => p.id === currentProgress.phaseId) || null;
  const currentStage = currentPhase?.stages?.[currentProgress.stageIndex || 0] || null;
  const nextStage = currentPhase?.stages?.[(currentProgress.stageIndex || 0) + 1] || null;
  const isUserPhase = currentPhase?.kind === "user" || currentStage?.kind === "user";
  const trimmedContent = String(messageContent || "").trim();

  DebugLogUtil.log("story:ai_parallel", "[checkEventProgressAiNeeded] 开始检查", {
    phaseId: currentProgress.phaseId,
    stageIndex: currentProgress.stageIndex || 0,
    phaseKind: currentPhase?.kind || "unknown",
    stageKind: currentStage?.kind || "unknown",
    nextStageKind: nextStage?.kind || "unknown",
    nextStageLabel: nextStage?.label || "",
    isUserPhase,
    trimmedContentLength: trimmedContent.length,
    messagePreview: trimmedContent.slice(0, 60),
  });

  // Fast path 1: user phase + player 消息，不需要 AI
  if (isUserPhase) {
    DebugLogUtil.log("story:ai_parallel", "[checkEventProgressAiNeeded] fast path: user phase，跳过 AI");
    return false;
  }

  // Fast path 2 (新增): 玩家只发了占位字符（"嗯"/"哦"等），事件状态不可能被改变
  if (trimmedContent.length === 0 || /^[\s.,。!?！？…\-_=~`'"]+$/.test(trimmedContent)) {
    DebugLogUtil.log("story:ai_parallel", "[checkEventProgressAiNeeded] fast path: 占位消息，跳过 AI");
    return false;
  }

  // Fast path 3 (新增): phase 没有 completionEventIds / requiredEventIds / advanceSignals
  //                    → 没有具体完成条件，AI 没办法判"事件达成"，调用也是浪费
  if (currentPhase && !(
    (Array.isArray(currentPhase.completionEventIds) && currentPhase.completionEventIds.length > 0) ||
    (Array.isArray(currentPhase.requiredEventIds) && currentPhase.requiredEventIds.length > 0) ||
    (Array.isArray(currentPhase.advanceSignals) && currentPhase.advanceSignals.length > 0)
  )) {
    DebugLogUtil.log("story:ai_parallel", "[checkEventProgressAiNeeded] fast path: phase 无明确完成条件，跳过 AI");
    return false;
  }

  // Fast path 4 (新增): 当前 stage 之后是 user-kind stage（用户发言阶段），
  //                    说明当前 scene 的目的就是等用户回应一次然后推进到 user 阶段，
  //                    用户的发言本身已经满足"场景 → 用户发言"的推进条件，
  //                    让 recordChapterProgressSignals 标记完成即可，不需要 AI 复核。
  if (nextStage && nextStage.kind === "user" && !isUserPhase) {
    DebugLogUtil.log("story:ai_parallel", "[checkEventProgressAiNeeded] fast path: next stage 是 user kind，跳过 AI（用户发言已满足推进）");
    return false;
  }

  DebugLogUtil.log("story:ai_parallel", "[checkEventProgressAiNeeded] 需要调用 AI #2");
  return true;
}

/**
 * 将"正式会话里的用户发言"应用到当前事件进度。
 *
 * 用途：
 * - 先把 trigger / task / delta 等规则信号写进运行态
 * - 再让 AI 判断当前事件到底推进到了哪一步、是否已经结束
 * - 只有 AI 不可用时，才回退到旧的用户节点完成逻辑
 */
async function applySessionUserEventProgress(params: {
  userId?: number;
  world?: any;
  chapter: any;
  state: Record<string, any>;
  messageId?: number | null;
  messageContent: string;
  eventType?: string;
  triggered?: TriggerHit[];
  taskProgress?: TaskProgressChange[];
  deltas?: AppliedDelta[];
  recentMessages?: RuntimeMessageInput[];
  traceMeta?: Record<string, any>;
  precomputedAiResolution?: AiEventProgressResolution | null;
  /** 强制走 AI，不使用快路径 */
  forceAi?: boolean;
}): Promise<void> {
  if (!params.chapter) {
    return;
  }
  initializeChapterProgressForState(params.chapter, params.state);
  syncChapterProgressWithRuntime(params.chapter, params.state);
  recordChapterProgressSignals(params.chapter, params.state, {
    messageContent: params.messageContent,
    messageRole: String(params.state.player?.name || "用户"),
    messageRoleType: "player",
    triggered: params.triggered,
    taskProgress: params.taskProgress,
    deltas: params.deltas,
  });
  syncChapterProgressWithRuntime(params.chapter, params.state);

  // ★ AI #2 分流（事件进度检测）
  // - user phase → 规则标记完成，不调 AI
  // - scene/fixed/opening 等非 user phase + 非 "." 快路径 + forceAi=false → 跳过 AI，事件不推进
  // - scene 等阶段 + "." 快路径 或 forceAi=true → 保留 AI #2，判定事件是否推进
  {
    const currentProgress = readChapterProgressState(params.state);
    const outline = normalizeChapterRuntimeOutline(params.chapter?.runtimeOutline);
    const currentPhase = outline.phases.find((p) => p.id === currentProgress.phaseId) || null;
    const currentStage = currentPhase?.stages?.[currentProgress.stageIndex || 0] || null;
    const isUserPhase = currentPhase?.kind === "user" || currentStage?.kind === "user";
    const trimmedContent = String(params.messageContent || "").trim();

    if (isUserPhase) {
      // user phase：用户发言即完成节点，规则推进，不调 AI
      console.log("[applySessionUserEventProgress] user phase，跳过事件进度 AI，走规则标记完成", {
        phaseId: currentProgress.phaseId,
        phaseKind: currentPhase?.kind || "unknown",
      });
      markCurrentUserNodeCompleted(params.chapter, params.state, params.messageId ?? null);
      syncChapterProgressWithRuntime(params.chapter, params.state);
      return;
    }

    // 非 user phase：仅当是 "." 快路径 或 forceAi=true 时才调 AI
    const shouldSkipAi = trimmedContent !== "." && !params.forceAi;
    if (shouldSkipAi) {
      // Fast path 加权: 如果当前 scene stage 之后紧跟 user stage（说明这一段 NPC 引导
      // 之后需要让用户说话），用户的发言已经"对 NPC 引导的回应"——视作 current stage 完成，
      // 直接把 stageIndex 推进到 user stage，让编排器把输入权交还用户。
      const nextStage = currentPhase?.stages?.[(currentProgress.stageIndex || 0) + 1] || null;
      if (currentStage && nextStage && nextStage.kind === "user" && !params.forceAi) {
        setChapterProgressState(params.state, {
          stageIndex: (currentProgress.stageIndex || 0) + 1,
          eventSummary: nextStage.targetSummary || nextStage.label,
          userNodeId: nextStage.userNodeId || "",
          userNodeStatus: "waiting_input",
          eventStatus: "waiting_input",
          userSpeakCount: 0,
        });
        console.log("[applySessionUserEventProgress] scene→user stage 推进（fast path，无需 AI）", {
          phaseId: currentProgress.phaseId,
          fromStage: currentProgress.stageIndex,
          toStage: (currentProgress.stageIndex || 0) + 1,
          stageLabel: nextStage.label,
        });
        syncChapterProgressWithRuntime(params.chapter, params.state);
        return;
      }

      console.log("[applySessionUserEventProgress] 非 user phase + 非 '.' 快路径，跳过事件进度 AI，事件不推进", {
        phaseId: currentProgress.phaseId,
        phaseKind: currentPhase?.kind || "unknown",
        forceAi: params.forceAi,
      });
      return;
    }

    console.log("[applySessionUserEventProgress] 非 user phase，调用事件进度 AI（'.' 或 forceAi）", {
      phaseId: currentProgress.phaseId,
      phaseKind: currentPhase?.kind || "unknown",
      forceAi: params.forceAi,
    });
  }

  // ★ 新增: 如果已预计算 AI #2，直接使用；否则 **不再调 AI**（addMessage 入口已用
  //    checkEventProgressAiNeeded 决定是否预计算；如果没预计算就说明 fast path 命中，
  //    此处直接走规则推进，不应该再花 5s 调一次 MiniMax）
  let resolution: AiEventProgressResolution | null = null;
  const currentPhaseId = readChapterProgressState(params.state)?.phaseId || null;
  if (params.precomputedAiResolution !== undefined) {
    resolution = params.precomputedAiResolution;
    DebugLogUtil.log("story:ai_parallel", "[applySessionUserEventProgress] 使用预计算的 AI #2 结果", {
      ended: resolution?.ended,
      eventStatus: resolution?.eventStatus,
      phaseId: currentPhaseId,
    });
  } else {
    DebugLogUtil.log("story:ai_parallel", "[applySessionUserEventProgress] AI #2 未预计算（fast path 命中），跳过 AI 走规则推进");
  }
  console.log("[applySessionUserEventProgress] resolution applied", {
    ended: resolution?.ended,
    eventStatus: resolution?.eventStatus,
    phaseId: params.state.chapterProgress?.phaseId,
    eventIndex: params.state.chapterProgress?.eventIndex,
    isPrecomputed: params.precomputedAiResolution !== undefined,
  });
  if (DebugLogUtil.isDebugLogEnabled()) {
    // [story:event_progress:stats] resolution
    DebugLogUtil.logEventProgressResolution("story:event_progress:stats", {
      chapter: params.chapter,
      currentEventIndex: Number(params.state?.chapterProgress?.eventIndex || params.state?.currentEventDigest?.eventIndex || 0),
      currentPhaseId: params.state?.chapterProgress?.phaseId,
      currentPhaseLabel: params.state?.chapterProgress?.phaseId,
      ended: resolution?.ended,
      eventStatus: resolution?.eventStatus,
      nextEventIndex: Number(readNextEventProgressHint(params.chapter, params.state)?.index || 0),
      nextEventSummary: readNextEventProgressHint(params.chapter, params.state)?.summary,
    });
  }
  if (resolution) {
    const progressApplied = applyAiEventProgressResolution({
      chapter: params.chapter,
      state: params.state,
      resolution,
    });
    console.log("[applySessionUserEventProgress] after applyAiEventProgressResolution", {
      ended: resolution.ended,
      phaseChanged: progressApplied.phaseChanged,
      stageAdvanced: progressApplied.stageAdvanced,
      enteredUserPhase: progressApplied.enteredUserPhase,
      chapterProgressEventIndex: params.state.chapterProgress?.eventIndex,
      chapterProgressPhaseId: params.state.chapterProgress?.phaseId,
      currentEventIndex: params.state.currentEvent?.index,
      currentEventStatus: params.state.currentEvent?.status,
    });
    syncChapterProgressWithRuntime(params.chapter, params.state);
    // ★ 关键修复: 进入 user phase 时，必须交还输入权给用户
    //   否则编排器检测到 canPlayerSpeak=false，会继续编排 NPC/旁白，而不是等用户输入
    if (progressApplied.enteredUserPhase) {
      allowPlayerTurn(
        params.state,
        null as any,
        "narrator",
        String(params.state.narrator?.name || "旁白"),
      );
      console.log("[applySessionUserEventProgress] 进入 user phase，已调用 allowPlayerTurn");
    }
    return;
  }
  markCurrentUserNodeCompleted(params.chapter, params.state, params.messageId ?? null);
  syncChapterProgressWithRuntime(params.chapter, params.state);
}

/**
 * 在正式 `/game/orchestration` 前，对"最近一条已落库消息"补做一次事件进度检测。
 *
 * 用途：
 * - 之前事件进度 AI 只在用户消息提交时运行，旁白/NPC 自动续写不会触发；
 * - 当旁白已经把当前事件推进到"等待用户输入"时，后端若不先检测，就会继续错误编排下一句旁白；
 * - 这里在真正进入编排前补一刀，命中 `waiting_input` 后立即把输入权交还给用户。
 */
async function applySessionPreOrchestrationEventProgress(params: {
  userId: number;
  world: any;
  chapter: any;
  state: Record<string, any>;
  recentMessages: RuntimeMessageInput[];
  traceMeta?: Record<string, any>;
}): Promise<void> {
  const latestRecentMessage = params.recentMessages[params.recentMessages.length - 1];
  const latestMessageId = Number(latestRecentMessage?.messageId || 0);
  const latestRoleType = String(latestRecentMessage?.roleType || "").trim().toLowerCase();
  const latestEventType = String(latestRecentMessage?.eventType || "").trim();
  const latestContent = String(latestRecentMessage?.content || "").trim();
  if (!params.chapter || !latestMessageId || !latestContent) {
    return;
  }
  if (latestEventType === "on_opening") {
    return;
  }
  // ★ player 消息（on_message）也交给编排阶段的 AI #2 评估
  // 此前跳过是因为 addMessage 内会做事件进度检测；该检测已迁移到本函数，
  // 若继续跳过，用户发言的事件推进将无人处理。
  // 幂等由下方 orchestrationEventProgressMessageId 游标保证，不会重复评估。
  const progressCursor = Number(params.state?.orchestrationEventProgressMessageId || 0);
  if (progressCursor === latestMessageId) {
    return;
  }
  // 如果事件已经被标记为完成（phaseId 已清空），跳过预检测避免重复评估覆盖已有结果
  const currentPhaseId = String(params.state?.chapterProgress?.phaseId || "").trim();
  const currentEventStatus = String(params.state?.chapterProgress?.eventStatus || "").trim().toLowerCase();
  if (!currentPhaseId && currentEventStatus === "completed") {
    return;
  }

  // ★ 小游戏激活中：让位给小游戏本身的事件状态机，
  //   事件进度检测器是主线编排阶段的判定器，不该在小游戏期间运行，
  //   否则会让主线的 current_event 等状态被无意义地"修正"或误推进。
  const miniGameActive = isMiniGameActiveState(params.state as any);
  if (miniGameActive) {
    DebugLogUtil.log("story:event_progress:runtime", "小游戏激活中，跳过事件进度检测", JSON.stringify({
      latestMessageId,
      latestRoleType,
      latestEventType,
    }));
    return;
  }

  const resolution = await evaluateEventProgressByAi({
    userId: params.userId,
    world: params.world,
    chapter: params.chapter,
    state: params.state,
    messageContent: latestContent,
    messageRole: String(latestRecentMessage?.role || ""),
    messageRoleType: String(latestRecentMessage?.roleType || ""),
    eventType: latestEventType,
    recentMessages: params.recentMessages,
    traceMeta: {
      ...(params.traceMeta || {}),
      stage: "pre_orchestration",
      latestMessageId,
    },
  });
  params.state.orchestrationEventProgressMessageId = latestMessageId;
  if (!resolution) {
    return;
  }

  const progressApplied = applyAiEventProgressResolution({
    chapter: params.chapter,
    state: params.state,
    resolution,
  });
  syncChapterProgressWithRuntime(params.chapter, params.state);
  if (DebugLogUtil.isDebugLogEnabled()) {
    DebugLogUtil.logEventProgressResolution("story:event_progress:stats", {
      chapter: params.chapter,
      currentEventIndex: Number(params.state?.chapterProgress?.eventIndex || params.state?.currentEventDigest?.eventIndex || 0),
      currentPhaseId: params.state?.chapterProgress?.phaseId,
      currentPhaseLabel: params.state?.chapterProgress?.phaseId,
      ended: resolution?.ended,
      eventStatus: resolution?.eventStatus,
      nextEventIndex: Number(readNextEventProgressHint(params.chapter, params.state)?.index || 0),
      nextEventSummary: readNextEventProgressHint(params.chapter, params.state)?.summary,
    });
  }
  // ★ BUG 修复：只在上轮发言人不是玩家时才交还输入权。
  //   旧逻辑里，只要 AI #2 判定 eventStatus="waiting_input" 就 allowPlayerTurn，
  //   但 free-mode 动态事件初始 eventStatus 就是 waiting_input，
  //   AI 大概率也回 "still waiting" → 永远停在等用户循环。
  //   现在多一条 guard：如果最新发言是玩家（on_message），跳过 allowPlayerTurn，
  //   让编排器真去生成 NPC 回复，而不是硬编码 "等待用户输入下一步行动"。
  const lastSpeakerIsPlayer = latestRoleType === "player" && latestEventType === "on_message";
  if (!lastSpeakerIsPlayer && (progressApplied.enteredUserPhase || resolution.eventStatus === "waiting_input")) {
    allowPlayerTurn(
      params.state,
      params.world,
      String(latestRecentMessage?.roleType || "narrator"),
      String(latestRecentMessage?.role || params.state.narrator?.name || "旁白"),
    );
  }
}

function readMemoryCursorMessageId(state: Record<string, any>): number {
  const cursor = parseJsonMaybe(state?.memoryCursor);
  const id = Number(cursor.lastMessageId || 0);
  return Number.isFinite(id) && id > 0 ? id : 0;
}

function readMemoryCursor(state: Record<string, any>): Record<string, any> {
  return parseJsonMaybe(state?.memoryCursor);
}

function readStableMemoryEventDigest(state: Record<string, any>): RuntimeEventDigestState & {
  stableEventSummary: string;
  stableEventFacts: string[];
  stableMemorySummary: string;
  stableMemoryFacts: string[];
} {
  const digest = readRuntimeCurrentEventDigestState(state);
  return {
    ...digest,
    stableEventSummary: String(digest.eventSummary || "").trim(),
    stableEventFacts: Array.isArray(digest.eventFacts)
      ? digest.eventFacts.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 6)
      : [],
    stableMemorySummary: String(digest.memorySummary || "").trim(),
    stableMemoryFacts: Array.isArray(digest.memoryFacts)
      ? digest.memoryFacts.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 6)
      : [],
  };
}

function hasMemoryEventDelta(state: Record<string, any>): boolean {
  const cursor = readMemoryCursor(state);
  const currentEventDigest = readStableMemoryEventDigest(state);
  const cursorFacts = Array.isArray(cursor.lastEventFacts)
    ? cursor.lastEventFacts.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const currentFacts = currentEventDigest.stableEventFacts;
  return Number(cursor.lastEventIndex || 0) !== Number(currentEventDigest.eventIndex || 0)
    || String(cursor.lastEventKind || "").trim() !== String(currentEventDigest.eventKind || "").trim()
    || String(cursor.lastEventSummary || "").trim() !== currentEventDigest.stableEventSummary
    || cursorFacts.join("｜") !== currentFacts.join("｜");
}

function setMemoryCursor(state: Record<string, any>, lastMessageId: number, updateTime: number): void {
  const cursor = readMemoryCursor(state);
  const stableLastMessageId = Number.isFinite(lastMessageId) && lastMessageId > 0
    ? lastMessageId
    : Number.isFinite(Number(cursor.lastMessageId || 0)) && Number(cursor.lastMessageId || 0) > 0
      ? Number(cursor.lastMessageId || 0)
      : 0;
  const currentEventDigest = readStableMemoryEventDigest(state);
  state.memoryCursor = {
    lastMessageId: stableLastMessageId,
    lastEventIndex: currentEventDigest.eventIndex,
    lastEventKind: currentEventDigest.eventKind,
    lastEventSummary: currentEventDigest.stableEventSummary,
    lastEventFacts: currentEventDigest.stableEventFacts,
    updateTime: Number.isFinite(updateTime) && updateTime > 0 ? updateTime : nowTs(),
  };
}

function buildMemoryEventDeltaInput(state: Record<string, any>): RuntimeMessageInput | null {
  const currentEventDigest = readStableMemoryEventDigest(state);
  const eventFacts = currentEventDigest.stableEventFacts;
  const memoryFacts = currentEventDigest.stableMemoryFacts;
  return {
    messageId: null,
    role: "系统",
    roleType: "system",
    eventType: "on_event_memory_delta",
    content: [
      `事件#${Number(currentEventDigest.eventIndex || 1)} ${String(currentEventDigest.eventKind || "scene")}`,
      currentEventDigest.stableEventSummary,
      eventFacts.length ? `事件事实：${eventFacts.join("；")}` : "",
    ].filter(Boolean).join("\n"),
    createTime: nowTs(),
    memoryDelta: {
      eventIndex: Number(currentEventDigest.eventIndex || 1),
      eventKind: String(currentEventDigest.eventKind || "scene"),
      eventSummary: currentEventDigest.stableEventSummary,
      eventFacts,
      memorySummary: currentEventDigest.stableMemorySummary,
      memoryFacts,
    },
  };
}

async function loadIncrementalMessagesForMemory(db: any, sessionId: string, state: Record<string, any>): Promise<RuntimeMessageInput[]> {
  const lastMessageId = readMemoryCursorMessageId(state);
  const rows = lastMessageId > 0
    ? await db("t_sessionMessage")
      .where({ sessionId })
      .andWhere("id", ">", lastMessageId)
      .orderBy("id", "asc")
      .limit(20)
    : await db("t_sessionMessage")
      .where({ sessionId })
      .orderBy("id", "desc")
      .limit(20);
  const recentMessages = buildRecentMessages(rows, state);
  if (!hasMemoryEventDelta(state)) {
    return recentMessages;
  }
  const eventDeltaInput = buildMemoryEventDeltaInput(state);
  if (!eventDeltaInput) {
    return recentMessages;
  }
  return [
    ...recentMessages,
    eventDeltaInput,
  ];
}

function resolveDefaultRoleName(roleType: string, state: Record<string, any>): string {
  if (roleType === "player") return String(state.player?.name || "用户");
  if (roleType === "narrator") return String(state.narrator?.name || "旁白");
  return "系统";
}

function runtimeTurnStateFromState(state: Record<string, any>): Record<string, any> {
  const turnState = state?.turnState;
  return turnState && typeof turnState === "object" && !Array.isArray(turnState)
    ? turnState
    : {};
}

function buildSessionRuntimeMeta(state: Record<string, any>, lineIndex: number) {
  const turnState = runtimeTurnStateFromState(state);
  const canPlayerSpeakNow = turnState.canPlayerSpeak !== false;
  return {
    kind: "runtime_stream",
    streaming: false,
    lineIndex,
    status: "generated",
    nextRole: String(
      canPlayerSpeakNow
        ? state.player?.name || "用户"
        : turnState.expectedRole || "",
    ).trim(),
    nextRoleType: String(
      canPlayerSpeakNow
        ? "player"
        : turnState.expectedRoleType || "",
    ).trim(),
  };
}

function buildSessionExpectedSpeaker(state: Record<string, any>) {
  const turnState = runtimeTurnStateFromState(state);
  const canPlayerSpeakNow = turnState.canPlayerSpeak !== false;
  return {
    expectedRole: String(
      canPlayerSpeakNow
        ? state.player?.name || "用户"
        : turnState.expectedRole || "",
    ).trim(),
    expectedRoleType: String(
      canPlayerSpeakNow
        ? "player"
        : turnState.expectedRoleType || "",
    ).trim(),
  };
}

/**
 * 为"当前已轮到用户输入"的正式会话编排结果构造一个最小计划。
 *
 * 用途：
 * - `/game/orchestration` 必须稳定返回 `role/roleType/motive/awaitUser`；
 * - 之前 waiting_input 分支直接回 `plan: null`，前端就会拿到空角色、空类型；
 * - 这里显式返回"用户可输入"的计划，避免把正常等待用户误渲染成空编排结果。
 */
function buildWaitingForUserSessionPlan(state: Record<string, any>): SessionNarrativePlanResult {
  const playerName = String(state.player?.name || "用户").trim() || "用户";
  return buildSessionPlanResult({
    role: "用户",
    roleType: "player",
    motive: `等待${playerName}输入下一步行动`,
    awaitUser: true,
    nextRole: "",
    nextRoleType: "",
    source: "rule",
    triggerMemoryAgent: false,
    eventType: "on_waiting_input",
    presetContent: "",
    eventAdjustMode: "waiting_input",
    eventStatus: "waiting_input",
  })!;
}

function buildSessionPlanResult(plan: ({
  role?: unknown;
  roleType?: unknown;
  motive?: unknown;
  awaitUser?: unknown;
  nextRole?: unknown;
  nextRoleType?: unknown;
  memoryHints?: unknown;
  source?: unknown;
  triggerMemoryAgent?: unknown;
  eventType?: unknown;
  presetContent?: unknown;
  eventAdjustMode?: unknown;
  eventIndex?: unknown;
  eventKind?: unknown;
  eventSummary?: unknown;
  eventFacts?: unknown;
  eventStatus?: unknown;
  speakerMode?: unknown;
  speakerRouteReason?: unknown;
  nextNarrativePlan?: unknown;
  orchestratorRuntime?: unknown;
  timeAdvance?: unknown;
  activatedWorldBook?: unknown;
}) | null | undefined): SessionNarrativePlanResult | null {
  if (!plan) return null;
  return {
    role: String(plan.role || "").trim(),
    roleType: String(plan.roleType || "").trim() || "narrator",
    motive: String(plan.motive || "").trim(),
    awaitUser: Boolean(plan.awaitUser),
    nextRole: String(plan.nextRole || "").trim(),
    nextRoleType: String(plan.nextRoleType || "").trim(),
    source: plan.source === "fallback"
      ? "fallback"
      : plan.source === "rule"
        ? "rule"
        : "ai",
    triggerMemoryAgent: Boolean(plan.triggerMemoryAgent),
    eventType: String(plan.eventType || "on_orchestrated_reply").trim() || "on_orchestrated_reply",
    presetContent: String(plan.presetContent || "").trim() || null,
    eventAdjustMode: plan.eventAdjustMode === "update"
      ? "update"
      : plan.eventAdjustMode === "waiting_input"
        ? "waiting_input"
        : plan.eventAdjustMode === "completed"
          ? "completed"
          : "keep",
    eventIndex: Number.isFinite(Number(plan.eventIndex)) ? Math.max(1, Number(plan.eventIndex)) : undefined,
    eventKind: plan.eventKind === "opening"
      ? "opening"
      : plan.eventKind === "user"
        ? "user"
        : plan.eventKind === "fixed"
          ? "fixed"
          : plan.eventKind === "ending"
            ? "ending"
          : plan.eventKind === "scene"
            ? "scene"
            : undefined,
    eventSummary: String(plan.eventSummary || "").trim(),
    eventFacts: Array.isArray(plan.eventFacts)
      ? plan.eventFacts.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    eventStatus: plan.eventStatus === "active"
      ? "active"
      : plan.eventStatus === "waiting_input"
        ? "waiting_input"
        : plan.eventStatus === "completed"
          ? "completed"
          : plan.eventStatus === "idle"
            ? "idle"
            : undefined,
    speakerMode: plan.speakerMode === "template"
      ? "template"
      : plan.speakerMode === "fast"
        ? "fast"
        : plan.speakerMode === "premium"
          ? "premium"
          : undefined,
    speakerRouteReason: String(plan.speakerRouteReason || "").trim(),
    memoryHints: Array.isArray(plan.memoryHints)
      ? plan.memoryHints.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    nextNarrativePlan: plan.nextNarrativePlan
      ? buildSessionPlanResult(plan.nextNarrativePlan as any)
      : null,
    orchestratorRuntime: (() => {
      const raw = parseJsonMaybe(plan.orchestratorRuntime);
      if (!Object.keys(raw).length) return undefined;
      const reasoningEffort = String(raw.reasoningEffort || "").trim().toLowerCase();
      return {
        modelKey: String(raw.modelKey || "").trim(),
        manufacturer: String(raw.manufacturer || "").trim(),
        model: String(raw.model || "").trim(),
        reasoningEffort: reasoningEffort === "none" || reasoningEffort === "minimal" || reasoningEffort === "low" || reasoningEffort === "medium" || reasoningEffort === "high"
          ? reasoningEffort
          : "",
        payloadMode: String(raw.payloadMode || "").trim().toLowerCase() === "advanced" ? "advanced" : "compact",
        payloadModeSource: String(raw.payloadModeSource || "").trim().toLowerCase() === "explicit" ? "explicit" : "inferred",
      };
    })(),
    // ★ 透传 timeAdvance（对象格式 { tick, weather, reason } 或数字）
    timeAdvance: (() => {
      const raw = plan.timeAdvance as any;
      if (typeof raw === "object" && raw !== null) {
        return {
          tick: typeof raw.tick === "number" ? Math.floor(raw.tick) : 0,
          weather: typeof raw.weather === "string" ? raw.weather.trim() : undefined,
          reason: typeof raw.reason === "string" ? raw.reason.trim() : undefined,
        };
      }
      if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
      return undefined;
    })(),
    // ★ 阶段2 debug:透传激活的世界书条目（title+category+constant+content+sticky），供前端"激活的世界书"面板展示
    activatedWorldBook: Array.isArray(plan.activatedWorldBook)
      ? (plan.activatedWorldBook as any[]).map((item) => ({
        title: String(item?.title || "").trim(),
        category: String(item?.category || "").trim(),
        constant: Boolean(item?.constant),
        content: String(item?.content || "").trim(),
        sticky: typeof item?.sticky === "number" ? item.sticky : undefined,
      })).filter((item) => item.title || item.content)
      : undefined,
  };
}

/**
 * 对外返回正式会话编排结果时，隐藏"下一个是谁"字段。
 *
 * 用途：
 * - 后端内部仍然需要 nextRole/nextRoleType 来维护 turnState；
 * - 但接口返回给前端时，只允许暴露"当前谁说、为什么说"，禁止前端消费下一位角色。
 */
function buildPublicSessionPlanResult(plan: SessionNarrativePlanResult | null): SessionNarrativePlanResult | null {
  if (!plan) return null;
  return {
    ...plan,
    nextRole: "",
    nextRoleType: "",
  };
}

/**
 * 判断编排 plan 是否"实质为空"（编排失败信号）。
 *
 * plan 为 null、或 role/motive 都空、或 roleType 为空，视为无效。
 * 用于主编排路径标记 orchestrationError，让前端提示重新编排。
 * 注意：waiting_input 的合法 plan 有 role="用户"/roleType="player"/motive="等待输入"，不会被误判。
 */
function isSessionPlanEffectivelyEmpty(plan: SessionNarrativePlanResult | null): boolean {
  if (!plan) return true;
  const role = String(plan.role || "").trim();
  const roleType = String(plan.roleType || "").trim();
  const motive = String(plan.motive || "").trim();
  // awaitUser=true 的 plan 即使 motive 简短也是合法的"等待用户"，不算失败
  if (plan.awaitUser && roleType) return false;
  return !role && !motive && !roleType;
}

function buildEventView(state: Record<string, any>) {
  return readDefaultRuntimeEventViewState(state);
}

function getPendingSessionChapterId(state: Record<string, any>): number | null {
  const pendingChapterId = Number(state?.pendingChapterId || 0);
  return Number.isFinite(pendingChapterId) && pendingChapterId > 0 ? pendingChapterId : null;
}

function setPendingSessionChapterId(state: Record<string, any>, chapterId: number | null): void {
  if (chapterId && chapterId > 0) {
    state.pendingChapterId = chapterId;
    return;
  }
  delete state.pendingChapterId;
}

/**
 * 判断当前会话是否已经显式完成下一章初始化，等待新章节首轮编排。
 *
 * 用途：
 * - `/orchestration` 在收到 `init_chapter` 命令前不能偷偷进入下一章；
 * - `/initchapter` 完成后再把这个标记设为 true，让下一次 `/orchestration`
 *   明确走"新章节启动编排"而不是继续沿用旧章节残局。
 */
function getPendingSessionChapterStart(state: Record<string, any>): boolean {
  return state?.pendingChapterStart === true;
}

/**
 * 写入"下一次编排应该从新章节开场开始"的显式标记。
 *
 * 用途：
 * - 只有 `/initchapter` 才允许把 pendingChapterStart 设为 true；
 * - 一旦 `/orchestration` 消费完新章节开场，就立刻清掉，避免重复开场。
 */
function setPendingSessionChapterStart(state: Record<string, any>, enabled: boolean): void {
  if (enabled) {
    state.pendingChapterStart = true;
    return;
  }
  delete state.pendingChapterStart;
}

function getPendingSessionNarrativePlan(state: Record<string, any>): SessionNarrativePlanResult | null {
  return buildSessionPlanResult(state?.pendingNarrativePlan);
}

function setPendingSessionNarrativePlan(state: Record<string, any>, plan: SessionNarrativePlanResult | null): void {
  if (plan) {
    state.pendingNarrativePlan = plan;
    const isMiniGameMode = miniGameStateManager.isMiniGameMode(state || {});
    if (isMiniGameMode) {
     DebugLogUtil.log("story:mini_game:agent", "把小游戏的编排计划存入 state.pendingNarrativePlan ", JSON.stringify(plan));
    }
    return;
  }
  const isMiniGameMode = miniGameStateManager.isMiniGameMode(state || {});
  if (isMiniGameMode) {
     DebugLogUtil.log("story:mini_game:agent", "把小游戏的编排计划移出 state.pendingNarrativePlan ", JSON.stringify(plan));
  }
  delete state.pendingNarrativePlan;
}

function cloneSessionRuntimeValue<T>(input: T): T {
  try {
    return JSON.parse(JSON.stringify(input ?? null)) as T;
  } catch {
    return input;
  }
}

// 正式会话也用统一 tag 串起请求链路，方便和调试态一起比对重复调用。
function logSessionOrchestrationKeyNode(node: string, traceMeta: Record<string, unknown>, extra?: Record<string, unknown>) {
  DebugLogUtil.log("game:orchestrator:key_nodes", JSON.stringify({
    node,
    ...traceMeta,
    ...(extra || {}),
  }));
}

function applyPlanTurnStateToSessionState(
  state: Record<string, any>,
  world: any,
  plan: {
    awaitUser?: boolean;
    nextRole?: string;
    nextRoleType?: string;
    role?: string;
    roleType?: string;
  },
) {
  const speakingRoleType = String(plan.roleType || "").trim().toLowerCase();
  const hasNonPlayerLineToGenerate = Boolean(String(plan.role || "").trim()) && speakingRoleType !== "player";
  // 编排结果里的 nextRole/awaitUser 只描述"这句台词之后"的方向。
  // 如果当前还有旁白/NPC 台词要生成，必须等 /streamlines 落库后才能把输入权交还用户。
  const shouldYieldToPlayer = !hasNonPlayerLineToGenerate && Boolean(plan.awaitUser);
  if (shouldYieldToPlayer) {
    allowPlayerTurn(state, world, String(plan.roleType || "narrator"), String(plan.role || state.narrator?.name || "旁白"));
    return;
  }
  setRuntimeTurnState(state, world, {
    canPlayerSpeak: false,
    // nextRoleType 为空时不应拿当前 roleType 兜底，否则会把"当前发言角色"误当成"下一轮预期角色"
    expectedRoleType: String(plan.nextRoleType || ""),
    expectedRole: String(plan.nextRole || ""),
    lastSpeakerRoleType: String(plan.roleType || "narrator"),
    lastSpeaker: String(plan.role || state.narrator?.name || "旁白"),
  });
}

// 正式会话只在裁决完成后提交一次 plan，避免 candidatePlan 提前污染 session state。
// ★ 事件链 v2 的编排视图（state.lastOrchestrationView）统一由
//   NarrativeOrchestrator.applyOrchestratorResultToState 写入，那是所有编排落地路径的汇合点。
function applySessionNarrativePlanToState(params: {
  userId: number;
  world: any;
  chapter: any;
  state: Record<string, any>;
  recentMessages: RuntimeMessageInput[];
  plan: Awaited<ReturnType<typeof runNarrativePlan>>;
}) {  applyOrchestratorResultToState(params.state, params.plan);
  applyNarrativeMemoryHintsToState(params.state, params.plan.memoryHints);
  // ★ 阶段2 debug:把本轮激活的世界书条目写到 state.vars，供 /game/storyInfo 读取返回前端面板。
  //   不走 /game/orchestration 响应（保持最小 role/roleType/motive 响应）。
  if (!params.state.vars || typeof params.state.vars !== "object") {
    params.state.vars = {};
  }
  (params.state.vars as Record<string, any>).activatedWorldBook = Array.isArray(params.plan.activatedWorldBook)
    ? params.plan.activatedWorldBook
    : [];
  if (params.plan.triggerMemoryAgent) {
    triggerStoryMemoryRefreshInBackground({
      userId: params.userId,
      world: params.world,
      chapter: params.chapter,
      state: params.state,
      recentMessages: params.recentMessages,
    });
  }
  applyPlanTurnStateToSessionState(params.state, params.world, params.plan);
  // ★ 事件链 v2：编排视图（state.lastOrchestrationView）统一在
  //   applyOrchestratorResultToState 内部写入（那里是所有编排落地路径的汇合点）。
  //   这里不再重复写，避免把并发仲裁层补写的 arbitrationReason 覆盖掉。
  return buildSessionPlanResult({
    ...params.plan,
    eventType: "on_orchestrated_reply",
  });
}

/**
 * 任务模式下构造 NarrativePlan：
 *  - Intent → Progress → Director 三步走完，得到 speaker / motive / taskType
 *  - 不调用 Speaker（台词由 /game/streamlines 流式生成）
 *  - 任务结束时调用 Completion 生成总结旁白（这种情况 plan.presetContent 直接落库）
 *
 * 返回 null 表示当前不是任务模式，调用方继续走主线编排。
 */
async function tryBuildTaskModePlan(input: {
  state: Record<string, any>;
  sessionId: string;
  userId: number;
  world: any;
  chapter: any;
  recentMessages: RuntimeMessageInput[];
  latestRecentMessage: RuntimeMessageInput | null;
}): Promise<SessionNarrativePlanResult | null> {
  const card = (input.state.player?.parameterCardJson || {}) as Record<string, any>;
  const miniGameSession = (input.state.miniGame as any)?.session || {};
  const vars = (input.state.vars || {}) as Record<string, any>;
  // 主要依据：activeTaskId；其次：miniGame.game_type="task"；最后：vars.activeFreeTask
  const primaryTaskId = String(card.activeTaskId || "").trim();
  const miniGameTaskActive = String(miniGameSession.game_type || "").trim() === "task"
    && String(miniGameSession.status || "").trim() === "active";
  // ★ 只有 status==="doing" 才算任务进行中。
  //   历史会话里任务放弃/完成后 vars.activeFreeTask 会残留（旧代码只改 status 不删除），
  //   旧判据「对象存在即任务态」会让任务链在任务结束后永久空转。
  const varsTaskActive = isActiveFreeTaskDoing(input.state);
  // ★ 只有同时能从 state 读出有效任务标题，才认为是任务模式（避免残留字段把普通剧情拖进任务链）
  const taskState = readActiveTaskStateFromState(input.state);
  const taskModeActive = Boolean(taskState) && Boolean(primaryTaskId || miniGameTaskActive || varsTaskActive);
  console.log("[task-mode-plan] tryBuildTaskModePlan 入口", {
    sessionId: input.sessionId,
    activeTaskId: primaryTaskId || null,
    miniGameTaskActive,
    varsTaskActive,
    taskModeActive,
    hasLatestMessage: !!input.latestRecentMessage,
    latestRoleType: String((input.latestRecentMessage as any)?.roleType || ""),
    recentMessageCount: input.recentMessages.length,
  });
  if (!taskModeActive) {
    console.log("[task-mode-plan] 不是任务模式，返回 null");
    return null;
  }

  if (!taskState) {
    console.log("[task-mode-plan] task 状态缺失，返回 null");
    return null;
  }

  /**
   * ★ 任务面板自愈：后端在任务模式、但 miniGame.session 不是 task 时立刻重建面板。
   *   任务面板与插件小游戏共用 state.miniGame.session 单槽位，插件开局会把 session 顶掉、
   *   插件退出会把 session 清空，而 vars.activeFreeTask 仍在 —— 这正是
   *   「后端在任务模式、前端看不到任务面板」的分裂状态。进入任务链时先自愈，保证前后端口径一致。
   */
  if (!miniGameTaskActive) {
    const healed = ensureFreeTaskMiniGameState(input.state);
    if (healed) {
      console.log("[task-mode-plan] 检测到任务面板缺失，已按 vars.activeFreeTask 重建", {
        sessionId: input.sessionId,
        taskTitle: taskState.title,
      });
    }
  }

  // 取最新的玩家消息（latestRecentMessage 可能是旁白），找到最近的 player 消息
  const latestPlayerMsg = [...input.recentMessages]
    .reverse()
    .find((m) => String((m as any).roleType || "").trim() === "player");
  // ★ 只把玩家真实发言（roleType=player）当作本轮输入。
  //   系统生成的旁白消息（如任务开启提示"…输入 #退出 可放弃当前任务"）含"放弃"等关键词，
  //   混进 evaluateTaskProgress 的 evalKeyword 会被误判为 abandon，任务刚开启就被放弃。
  const latestIsPlayerInput = String((input.latestRecentMessage as any)?.roleType || "").trim() === "player";
  let playerMessage = latestIsPlayerInput
    ? String((input.latestRecentMessage as any)?.content || "").trim()
    : "";
  if (!playerMessage) {
    playerMessage = String((latestPlayerMsg as any)?.content || "").trim();
  }
  if (!playerMessage) {
    // 没有任何用户输入时，task 模式继续主动推进：给 AI 一个占位文本
    playerMessage = "（任务继续推进）";
    console.log("[task-mode-plan] 无明确 player 消息，使用占位文本继续 task 编排", {
      sessionId: input.sessionId,
      lastRole: String(((input.recentMessages.slice(-1)[0]) as any)?.role || ""),
    });
  }

  console.log("[task-mode-plan] 启动 task 编排", {
    sessionId: input.sessionId,
    playerMessage: playerMessage.slice(0, 60),
    taskTitle: taskState.title,
  });

  const dialogue = input.recentMessages.map((m) => ({
    role: String((m as any).role || "?"),
    content: String((m as any).content || ""),
  }));

  // 提前准备 NPC 列表 + 原始/动态全局背景
  // 为什么提前：早期"用户主动放弃"分支也会调 evaluateTaskCompletion，
  // 之前那里只传了 userId 后就没传上下文，AI 缺少世界观和 NPC 提示，输出质量很差。
  const memoryDigest = readStableMemoryEventDigest(input.state);
  // ★ 角色列表按"本轮是否出场/是否与任务相关"裁剪，避免 12 张 800 字角色卡 × 3~4 次调用重复膨胀
  const npcList = collectTaskNpcList(input.world, input.state, {
    playerMessage,
    dialogue,
    taskText: [taskState.title, taskState.objective, ...(taskState.process || [])].join("\n"),
  });
  const npcCards = npcList.map(n => `- ${n.name}（${n.roleType || "npc"}）：${n.card || "无描述"}`).join("\n") || "（无可用角色）";
  // 故事初始全局背景：优先 settings.globalBackground（前端"全局背景"长描述），回退到  background
  // settings 可能是字符串（直接从数据库来的旧数据）或已解析的对象
  const worldRecord = (input.world || {}) as Record<string, any>;
  const settingsObj = typeof worldRecord.settings === "string"
    ? parseJsonSafe(worldRecord.settings, {})
    : (worldRecord.settings || {});
  const worldGlobalBackground = String(
    settingsObj.globalBackground
    || worldRecord.globalBackground
    || worldRecord.background
    || ""
  ).trim();
  const originalGlobalBg = worldGlobalBackground || "（无）";
  // 故事动态全局背景：来自记忆管理器维护的 memorySummary
  const memorySummary = String(memoryDigest.stableMemorySummary || "").trim();
  const dynamicGlobalBg = memorySummary || "（无动态事实）";

  // ★ 阶段2:预加载世界书并匹配本轮关键词，注入任务编排器/发言器
  //   scanText = playerMessage + dialogue.content（任务模式用 dialogue）
  //   worldKnowledgeText 拼好后传给 directTaskNarrative
  let worldKnowledgeText = "";
  try {
    const worldId = Number(input.world?.id || 0);
    if (worldId) {
      const wbRows = await getGameDb()("t_worldBook").where({ worldId }).select("*");
      const wbEntries = normalizeWorldBookOutput(wbRows);
      if (wbEntries.length) {
        const scanText = [
          playerMessage,
          ...dialogue.map((d) => String(d.content || "")),
        ].join("\n");
        worldKnowledgeText = buildWorldKnowledgeText(wbEntries, scanText, TASK_CHAIN_WORLD_BOOK_TOKEN_BUDGET, "task_director");
      }
    }
  } catch (err) {
    console.warn("[task-mode-plan] 世界书预加载失败", (err as any)?.message || err);
  }
  // ★ 阶段2:把 worldKnowledgeText 存 state.vars，供 /streamlines 的 TaskSpeaker 读取复用
  //   （任务发言器在 streamlines 链路，拿不到 tryBuildTaskModePlan 的局部变量）
  if (!input.state.vars || typeof input.state.vars !== "object") {
    input.state.vars = {};
  }
  (input.state.vars as Record<string, any>).taskWorldKnowledge = worldKnowledgeText;

  // 1. Intent
  const intentResult = await analyzeTaskIntent({
    userId: input.userId,
    playerMessage,
    activeTaskId: primaryTaskId || null,
    chapterTitle: String(input.chapter?.title || ""),
  });
  console.log("[task-mode-plan] Intent:", intentResult.intent, intentResult.confidence, "| reasoning:", intentResult.reasoning?.slice(0, 50));

  // 退出/放弃 → Completion 评估，写为 narrator preset 落库（不需要 streamlines）
  // 注意：embedding 模型对短句（"到了"、"完成"、"结束"等）容易误判为 exit_task，
  // 把 confidence 阈值从 0.7 抬到 0.85，避免任务推进中的用户发言被误判成放弃。
  if (intentResult.intent === "exit_task" && intentResult.confidence >= 0.9) {
     console.log("[story:mini_game:task] AI 触发退出任务 r4");
    const completion = await evaluateTaskCompletion(
      "abandon",
      taskState,
      dialogue,
      playerMessage,
      // progressLevel：用户主动放弃没有真正的进展等级，传 "abandon" 作为占位标记
      "abandon",
      input.userId,
      npcCards,
      originalGlobalBg,
      dynamicGlobalBg,
      worldKnowledgeText,
    );
    console.log("[task-mode-plan] 任务放弃，生成完成评估");
    return buildTaskNarrativePlan({
      state: input.state,
      role: "旁白",
      roleType: "narrator",
      motive: completion.statement,
      eventType: "on_mini_game_finished",
      presetContent: completion.narration,
      taskMeta: {
        completionLevel: completion.level,
        suggestion: completion.suggestion,
      },
    });
  }

  // ★ 意图 = memory_update：调用记忆管理器更新参数卡，然后继续走任务编排
  if (intentResult.intent === "memory_update" && intentResult.confidence >= 0.7) {
    try {
      const { refreshStoryMemoryBestEffort } = await import("@/modules/game-runtime/engines/NarrativeOrchestrator");
      console.log("[task-mode-plan] 命中 memory_update，调用记忆管理器更新参数卡", {
        sessionId: input.sessionId,
        playerMessage: playerMessage.slice(0, 80),
      });
      await refreshStoryMemoryBestEffort({
        userId: input.userId,
        world: input.world,
        chapter: input.chapter,
        state: input.state,
        recentMessages: input.recentMessages,
      });
      console.log("[task-mode-plan] 记忆管理器已更新参数卡");
    } catch (err) {
      console.error("[task-mode-plan] memory_update 记忆管理器调用失败", err);
    }
  }

  // 2. Progress（全局背景/NPC 上下文在前面已准备）
  console.log("[task-mode-plan] context_summary", JSON.stringify({
    npcCount: npcList.length,
    npcCardsChars: npcCards.length,
    originalGlobalBgChars: originalGlobalBg.length,
    dynamicGlobalBgChars: dynamicGlobalBg.length,
  }));

  const progressResult = await evaluateTaskProgress(
    {
      intent: intentResult.intent,
      confidence: intentResult.confidence,
      reasoning: intentResult.reasoning || "",
    },
    taskState,
    dialogue,
    playerMessage,
    input.userId,
    npcCards,
    originalGlobalBg,
    dynamicGlobalBg,
    worldKnowledgeText,
  );
  console.log("[task-mode-plan] Progress:", progressResult.level, "/", progressResult.tier, "/", JSON.stringify(progressResult.processUpdate), "| process:", taskState.process?.join(" → "));

  // ★★★ 将 processUpdate 写回 state.vars.activeFreeTask.process ★★★
  const miniGame = (input.state.miniGame || {}) as Record<string, any>;

  if (progressResult.processItem) {
    /**
     * ★ AI 直接返回了完整推进过程文字，这里必须按「阶段数组」落库，不能把整段字符串写进 process。
     *   旧实现 `activeTask.process = progressResult.processItem`（字符串）会导致：
     *   1) 后续 Array.isArray(process) 判定失败 → 任务链每轮都认为推进过程为空、重新编阶段；
     *   2) 前端 public_state.process_steps 不是数组 → 任务面板「推进过程」渲染不出分阶段状态；
     *   3) 判定/完成/编排三次请求里的「推进过程阶段」区块全空，模型只能靠脑补。
     *   现在统一拆成数组并重新计算 [i]/[s]/[] 标记。
     */
    const vars = (input.state.vars || {}) as Record<string, any>;
    const activeTask = vars.activeFreeTask as Record<string, any> | null;
    const processItemPhases = normalizeTaskProcess(progressResult.processItem);
    if (activeTask) {
      // 保留原有阶段完成状态：AI 给的是"当前完整推进过程"，按文本位置尽量与旧阶段对齐
      activeTask.process = processItemPhases.length
        ? mergeProcessItemPhases(progressResult.processItem, normalizeTaskProcess(activeTask.process))
        : normalizeTaskProcess(activeTask.process);
      vars.activeFreeTask = activeTask;
      input.state.vars = vars;
    }
    // 同步到 miniGame.ui.state_items
    const ui = (miniGame.ui || {}) as Record<string, any>;
    const stateItems = Array.isArray(ui.state_items) ? ui.state_items as Record<string, string>[] : [];
    const processItemEntry = stateItems.find(item => item.key === "推进过程");
    if (processItemEntry) {
      processItemEntry.value = processItemPhases.join("；");
    }
    const session = (miniGame.session || {}) as Record<string, any>;
    const publicState = (session.public_state || {}) as Record<string, any>;
    // public_state.process_steps 必须是数组，前端按数组渲染「任务目标/推进过程/成功条件/失败条件」
    publicState.process_steps = processItemPhases;
    miniGame.session = session;
    miniGame.ui = ui;
    console.log("[task-mode-plan] processItem 直接更新:", JSON.stringify(processItemPhases));
  } else if (progressResult.processUpdate?.action && progressResult.processUpdate.action !== "none") {
    // 旧逻辑：通过 processUpdate 指令更新
    const vars = (input.state.vars || {}) as Record<string, any>;
    const activeTask = vars.activeFreeTask as Record<string, any> | null;
    if (activeTask && Array.isArray(activeTask.process)) {
      const { applyProcessUpdateToPhases } = await import("@/modules/game-runtime/agents/taskMode/TaskProgressAgent");
      const updatedProcess = applyProcessUpdateToPhases(activeTask.process as string[], progressResult.processUpdate);
      activeTask.process = updatedProcess;
      vars.activeFreeTask = activeTask;
      input.state.vars = vars;
      const ui = (miniGame.ui || {}) as Record<string, any>;
      const stateItems = Array.isArray(ui.state_items) ? ui.state_items as Record<string, string>[] : [];
      const processEntry = stateItems.find(item => item.key === "推进过程");
      if (processEntry) {
        processEntry.value = updatedProcess.join("；");
      }
      const session = (miniGame.session || {}) as Record<string, any>;
      const publicState = (session.public_state || {}) as Record<string, any>;
      publicState.process_steps = updatedProcess;
      console.log("[task-mode-plan] processUpdate 更新:", JSON.stringify(updatedProcess));
    }
  }

  if (progressResult.level === "abandon") {
    const completion = await evaluateTaskCompletion(
      "abandon",
      taskState,
      dialogue,
      playerMessage,
      progressResult.reason,
      input.userId,
      npcCards,
      originalGlobalBg,
      dynamicGlobalBg,
      worldKnowledgeText,
    );
    await finalizeTaskMiniGame({
      state: input.state,
      world: input.world,
      chapter: input.chapter,
      sessionId: input.sessionId,
      userId: input.userId,
      recentMessages: input.recentMessages,
      taskState,
      reason: progressResult.reason,
      finalStatus: "abandon",
    });
    return buildTaskNarrativePlan({
      state: input.state,
      role: "旁白",
      roleType: "narrator",
      motive: completion.statement,
      eventType: "on_mini_game_finished",
      presetContent: completion.narration,
      taskMeta: {
        completionLevel: completion.level,
        suggestion: completion.suggestion,
      },
    });
  }

  // ★ 每轮都调用 TaskCompletionAgent 让它自己判断 decision
  // 强信号：用户输入"完成任务""提交任务""结算"等 → 标记 finalStatus=success 提示 AI
  const submitKeywords = /(完成任务|提交任务|结算|任务结束|交差|收工)/;
  const hintFinalStatus: "auto" | "success" = submitKeywords.test(playerMessage) ? "success" : "auto";
  const completionResult = await evaluateTaskCompletion(
    hintFinalStatus,
    {
      title: taskState.title,
      objective: taskState.objective,
      // 优先使用 AI 刚返回的 processItem 文字，否则用原 process 数组
      process: progressResult.processItem || taskState.process,
    },
    dialogue,
    playerMessage,
    progressResult.level || "",
    input.userId,
    npcCards,
    originalGlobalBg,
    dynamicGlobalBg,
    worldKnowledgeText,
  );
  console.log("[task-mode-plan] Completion 评估", {
    decision: completionResult.decision,
    level: completionResult.level,
    hintFinalStatus,
  });

  if (completionResult.decision === "success" || completionResult.decision === "failed") {
    const finalStatus = completionResult.decision === "success" ? "success" : "failed";
    await finalizeTaskMiniGame({
      state: input.state,
      world: input.world,
      chapter: input.chapter,
      sessionId: input.sessionId,
      userId: input.userId,
      recentMessages: input.recentMessages,
      taskState,
      reason: completionResult.statement || `任务${finalStatus === "success" ? "完成" : "失败"}`,
      finalStatus,
    });
    return buildTaskNarrativePlan({
      state: input.state,
      role: "旁白",
      roleType: "narrator",
      motive: completionResult.statement,
      eventType: "on_mini_game_finished",
      presetContent: completionResult.narration,
      taskMeta: {
        completionLevel: completionResult.level,
        suggestion: completionResult.suggestion,
      },
    });
  }
  // decision === "continue" → 任务继续，往下走 Director

  if (progressResult.needClarify && progressResult.clarifyContent) {
    return buildTaskNarrativePlan({
      state: input.state,
      role: "任务系统",
      roleType: "narrator",
      motive: "请求澄清",
      eventType: "on_orchestrated_reply",
      presetContent: progressResult.clarifyContent,
      taskMeta: {
        progressLevel: progressResult.level,
        clarify: true,
      },
    });
  }

  // 3. Director（npcList 已在 Progress 段收集）
  const directorResult = await directTaskNarrative(
    progressResult.level,
    taskState,
    npcList,
    dialogue,
    playerMessage,
    input.userId,
    npcCards,
    originalGlobalBg,
    dynamicGlobalBg,
    worldKnowledgeText,
  );
  console.log("[task-mode-plan] Director:", directorResult.speaker, "/", directorResult.taskType, "| motive:", directorResult.motive, "| direction:", directorResult.direction, "| speakerRole:", directorResult.speakerRole);

  // Director 决定 speaker，但 speaker 实际台词由 /streamlines 调 TaskSpeaker 生成
  /**
   * ★ 编排师把发言权交回玩家（speakerRole="player"）：
   *   此时不应该生成任何 NPC 台词，直接返回"等待玩家输入"的计划，
   *   否则会拿用户的名字当成 NPC 生成一句台词，台词归属全乱。
   */
  if (directorResult.speakerRole === "player") {
    const waitingPlan = buildWaitingForUserSessionPlan(input.state);
    (waitingPlan as any).taskMeta = {
      progressLevel: progressResult.level,
      taskType: directorResult.taskType,
      direction: directorResult.direction,
      expectedResult: directorResult.expectedResult,
    };
    console.log("[task-mode-plan] Director 交还发言权给用户", {
      speaker: directorResult.speaker,
      direction: directorResult.direction,
    });
    return waitingPlan;
  }
  return buildTaskNarrativePlan({
    state: input.state,
    role: directorResult.speaker,
    roleType: directorResult.speakerRole === "system"
      ? "narrator"
      : (directorResult.speakerRole as "narrator" | "npc"),
    motive: directorResult.motive,
    eventType: "on_orchestrated_reply",
    presetContent: null,
    taskMeta: {
      progressLevel: progressResult.level,
      taskType: directorResult.taskType,
      direction: directorResult.direction,
      expectedResult: directorResult.expectedResult,
    },
  });
}

/**
 * 任务完成/放弃后的统一收尾：
 * 1. 调用记忆管理器写双方关系到 player/npc 参数卡的 other 字段、写奖励到 player 卡
 * 2. 关闭 miniGame session、清 vars.activeFreeTask、清 player.activeTaskId
 */
async function finalizeTaskMiniGame(params: {
  state: Record<string, any>;
  world: any;
  chapter: any;
  sessionId: string;
  userId: number;
  recentMessages: RuntimeMessageInput[];
  taskState: { title?: string; objective?: string; process?: any };
  reason: string;
  finalStatus: "success" | "abandon" | "failed";
}): Promise<void> {
  const { state, world, chapter, userId, recentMessages, taskState, finalStatus } = params;

  // 1. 触发记忆管理器，把任务结果（包括 NPC 关系、奖励、状态变化）合并进参数卡
  try {
    const { refreshStoryMemoryBestEffort } = await import("@/modules/game-runtime/engines/NarrativeOrchestrator");
    console.log("[task-mode-plan] finalize 触发记忆管理器", {
      sessionId: params.sessionId,
      taskTitle: taskState.title,
      finalStatus,
    });
    await refreshStoryMemoryBestEffort({ userId, world, chapter, state, recentMessages });
  } catch (err) {
    console.error("[task-mode-plan] finalize 记忆管理器失败", err);
  }

  // 2. 清掉 miniGame 会话，让玩家退出小游戏模式
  const miniGame = (state.miniGame || {}) as Record<string, any>;
  const session = (miniGame.session || {}) as Record<string, any>;
  session.status = "finished";
  session.result = finalStatus;
  session.finish_reason = params.reason;
  miniGame.session = session;
  state.miniGame = miniGame;

  // 3. 清 vars.activeFreeTask + player.parameterCardJson.activeTaskId
  const vars = (state.vars || {}) as Record<string, any>;
  delete vars.activeFreeTask;
  state.vars = vars;
  const player = (state.player || {}) as Record<string, any>;
  const card = (player.parameterCardJson || {}) as Record<string, any>;
  delete card.activeTaskId;
  delete card.activeTaskTitle;
  delete card.activeTaskCategory;
  player.parameterCardJson = card;
  state.player = player;

  console.log("[task-mode-plan] finalize 已退出小游戏，已清 activeTaskId/activeFreeTask", {
    sessionId: params.sessionId,
    finalStatus,
  });
}

/**
 * 从 world.settings.roles + state.npcs 收集「本轮任务链真正可能出场」的角色列表。
 *
 * 为什么要裁剪（而不是全量塞）：
 * - 上一次线上问题里，12 张角色卡 × 每张 800 字 ≈ 9.2k 字符，被推进判定 / 完成评估 / 任务编排
 *   三次请求各带一遍，单轮上下文直接冲到 4 万+ 字符；
 * - 但任务判定只关心"在场/被点名/与本任务相关"的角色，不在场的角色卡（如场景里根本没出现的刀疤/主教）
 *   对判定没有任何帮助，只是纯冗余。
 * 因此：用户本人固定排第一（roleType=player，任务模式必须能看到"用户"），
 * 其余角色按"本轮是否被提到 / 是否与任务目标相关"打分取前 6 张，卡片压成紧凑单行。
 */
function collectTaskNpcList(
  world: any,
  state?: Record<string, any>,
  context?: { playerMessage?: string; dialogue?: Array<{ content?: string }>; taskText?: string },
): Array<{ id: string; name: string; roleType?: string; card?: string }> {
  const settings = (world?.settings || {}) as Record<string, any>;
  const roles = Array.isArray(settings.roles) ? settings.roles : [];
  const stateNpcs = (state?.npcs || {}) as Record<string, any>;
  const playerRecord = (state?.player || {}) as Record<string, any>;
  const npcs: Array<{ id: string; name: string; roleType?: string; card?: string }> = [];

  // 0. 用户本人：任务模式下编排需要知道玩家当前状态与能力（旧实现永远跳过 player）
  const playerName = String(playerRecord?.name || "").trim() || "用户";
  npcs.push({
    id: String(playerRecord?.id || "player").trim(),
    name: playerName,
    roleType: "player",
    card: buildCompactTaskRoleCard({
      card: asRecordValue(playerRecord?.parameterCardJson),
      fallback: String(playerRecord?.description || ""),
    }),
  });

  // 1. 先从 world.settings.roles 收集（narrator 仍然跳过：旁白不是可选角色，由任务系统统一出）
  for (const role of roles) {
    if (!role || typeof role !== "object") continue;
    const r = role as Record<string, any>;
    const rt = String(r.roleType || "npc").trim().toLowerCase();
    if (rt === "player" || rt === "narrator") continue;
    const name = String(r.name || "").trim();
    if (!name) continue;
    const id = String(r.id || `npc_${name}`).trim();
    // 优先用 state.npcs 里运行时更新过的最新参数卡
    const stateCard = asRecordValue(stateNpcs[id]?.parameterCardJson);
    npcs.push({
      id,
      name,
      roleType: rt,
      card: buildCompactTaskRoleCard({
        card: stateCard,
        fallback: String(r.description || ""),
      }),
    });
  }

  // 2. 兜底：state.npcs 里有但 world.settings.roles 里没有的（线上历史数据）
  for (const [id, npcVal] of Object.entries(stateNpcs)) {
    if (npcs.find(n => n.id === id)) continue;
    const npc = npcVal as Record<string, any>;
    const name = String(npc?.name || npc?.role_name || "").trim();
    if (!name) continue;
    npcs.push({
      id,
      name,
      roleType: "npc",
      card: buildCompactTaskRoleCard({
        card: asRecordValue(npc?.parameterCardJson),
        fallback: String(npc?.description || ""),
      }),
    });
  }

  // 3. 按"本轮相关性"排序裁剪：被本轮输入/最近对话提到 > 与任务目标/推进过程相关 > 其他
  const haystack = [
    String(context?.playerMessage || ""),
    ...(context?.dialogue || []).slice(-8).map((item) => String(item?.content || "")),
  ].join("\n");
  const taskText = String(context?.taskText || "");
  const scored = npcs.map((npc, index) => {
    let score = 0;
    if (npc.roleType === "player") score += 100; // 用户永远保留
    if (haystack && npc.name && haystack.includes(npc.name)) score += 10;
    if (taskText && npc.name && taskText.includes(npc.name)) score += 5;
    return { npc, score, index };
  });
  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  const kept = scored.filter(item => item.score > 0).slice(0, TASK_NPC_CARD_MAX_COUNT);
  // 一个都没匹配上时（例如玩家刚开局说了句"开始吧"），至少保留用户 + 前几个角色，避免列表全空
  if (kept.length <= 1) {
    kept.splice(0, kept.length, ...scored.slice(0, TASK_NPC_CARD_MAX_COUNT));
  }
  const finalList = kept.sort((a, b) => a.index - b.index).map(item => item.npc);

  console.log("[task-mode-plan] collectTaskNpcList", JSON.stringify({
    fromWorldRoles: roles.length,
    fromStateNpcs: Object.keys(stateNpcs).length,
    beforeTrim: npcs.length,
    afterTrim: finalList.length,
    names: finalList.map(n => n.name),
    cardChars: finalList.reduce((sum, n) => sum + String(n.card || "").length, 0),
  }));

  return finalList;
}

/** 任务链角色卡最多带几张（用户 + 至多 5 个 NPC），避免角色卡区块再次膨胀到 9k 字符 */
const TASK_NPC_CARD_MAX_COUNT = 6;

/**
 * 把角色参数卡压成一行紧凑描述（≤200 字）。
 *
 * 用途：任务链只关心姓名/性别/等级/性格/当前行为/关键身份，完整 JSON（含 raw_setting）纯属冗余。
 */
function buildCompactTaskRoleCard(input: { card: Record<string, any>; fallback?: string }): string {
  const card = input.card || {};
  const parts = [
    String(card.name || "").trim(),
    String(card.gender || "").trim() ? `性别:${String(card.gender).trim()}` : "",
    String(card.level ?? "").trim() ? `等级:${String(card.level).trim()}` : "",
    String(card.personality || "").trim() ? `性格:${String(card.personality).trim().slice(0, 40)}` : "",
    String(card.role_key_information || "").trim()
      ? `身份:${String(card.role_key_information).trim().slice(0, 60)}`
      : "",
    String(card.current_action || card.currentAction || "").trim()
      ? `当前行为:${String(card.current_action || card.currentAction).trim().slice(0, 50)}`
      : "",
  ].filter(Boolean);
  const compact = parts.join(" | ");
  if (compact) return compact.slice(0, 200);
  return String(input.fallback || "").replace(/\s+/gu, " ").slice(0, 120);
}

/** 安全地把未知值转成普通对象（非对象返回空对象），供角色卡紧凑化使用 */
function asRecordValue(input: unknown): Record<string, any> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, any>;
  }
  return {};
}

/**
 * 构造 task 模式专用的 SessionNarrativePlanResult
 */
function buildTaskNarrativePlan(params: {
  state: Record<string, any>;
  role: string;
  roleType: "narrator" | "npc";
  motive: string;
  eventType: "on_orchestrated_reply" | "on_mini_game_finished";
  presetContent: string | null;
  taskMeta?: Record<string, unknown>;
}): SessionNarrativePlanResult {
  const currentEvent = (params.state.currentEvent || {}) as Record<string, any>;
  const eventIndex = Number(currentEvent.index || 0) || 1;
  return {
    role: params.role,
    roleType: params.roleType,
    motive: params.motive,
    awaitUser: false,
    nextRole: "",
    nextRoleType: "",
    memoryHints: [],
    source: "rule",
    triggerMemoryAgent: false,
    eventType: params.eventType,
    presetContent: params.presetContent,
    eventAdjustMode: "keep",
    eventIndex,
    eventKind: (String(currentEvent.kind || "scene") as any) || "scene",
    eventSummary: String(currentEvent.summary || ""),
    eventFacts: Array.isArray(currentEvent.facts) ? currentEvent.facts : [],
    eventStatus: (String(currentEvent.status || "active") as any) || "active",
    speakerMode: "fast",
    speakerRouteReason: "task-mode-plan",
    // taskMeta 不在 SessionNarrativePlanResult 类型上，但前端能从 plan.meta 读取
    ...(params.taskMeta ? { taskMeta: params.taskMeta } : {}),
  } as SessionNarrativePlanResult;
}

async function countSessionMessages(db: any, sessionId: string): Promise<number> {
  const row = await db("t_sessionMessage")
    .where({ sessionId })
    .count({ count: "*" })
    .first();
  const raw = Array.isArray(row) ? row[0]?.count : row?.count;
  const count = Number(raw || 0);
  return Number.isFinite(count) && count >= 0 ? count : 0;
}

// 正式会话并发执行"章节判定 + 候选编排"，最后只提交裁决后的 finalPlan。
async function runConcurrentSessionJudgeAndNarrative(params: {
  userId: number;
  world: any;
  chapter: any;
  state: Record<string, any>;
  recentMessages: RuntimeMessageInput[];
  latestRecentMessage: RuntimeMessageInput;
  sessionStatus: string;
  fallbackChapterId: number | null;
  traceMeta: Record<string, unknown>;
  /** 章节判定是否跳过 AI（默认 false）。true 时走纯规则 fallback，不调章节判定 AI */
  skipChapterJudgeAi?: boolean;
}) {
  const candidateState = cloneSessionRuntimeValue(params.state);
  const candidateRecentMessages = cloneSessionRuntimeValue(params.recentMessages);
  logSessionOrchestrationKeyNode("session_concurrent_arbiter:start", params.traceMeta, {
    recentMessageCount: params.recentMessages.length,
  });
  const candidatePlanPromise = runNarrativePlan({
    userId: params.userId,
    world: params.world,
    chapter: params.chapter,
    state: candidateState,
    recentMessages: candidateRecentMessages,
    playerMessage: "",
    maxRetries: 0,
    allowControlHints: false,
    allowStateDelta: false,
    traceMeta: {
      ...params.traceMeta,
      planMode: "candidate",
    },
  });
  DebugLogUtil.log("story:memory:storyInfo",`runConcurrentSessionJudgeAndNarrative nextChapterId: ${params.fallbackChapterId}`);
  const mergedOutcome = await evaluateRuntimeOutcome({
    userId: params.userId,
    world: params.world,
    chapter: params.chapter,
    state: params.state,
    messageContent: String(params.latestRecentMessage?.content || ""),
    eventType: String(params.latestRecentMessage?.eventType || "on_message"),
    meta: {},
    recentMessages: params.recentMessages,
    fallbackStatus: params.sessionStatus,
    fallbackChapterId: params.fallbackChapterId,
    applyToState: true,
    // 章节判定是否调 MiniMax 取决于 skipChapterJudgeAi。
    // addSessionMessage 路径传 true（章节判定已在编排阶段做）；编排路由传 false。
    skipAi: params.skipChapterJudgeAi,
    traceMeta: {
      ...params.traceMeta,
      judgeMode: "primary",
    },
  });
  logSessionOrchestrationKeyNode("session_concurrent_arbiter:judge_done", params.traceMeta, {
    outcome: mergedOutcome.outcome,
    hasPendingEndingGuide: params.state.__pendingEndingGuide === true,
  });
  const discardCandidatePlan = () => {
    void candidatePlanPromise.catch(() => null);
  };
  // ★ 事件链 v2：记录本轮仲裁结果，供前端「编排」tab 展示"为什么丢弃/复用了候选编排"。
  //   只写 state，不影响仲裁逻辑本身。
  const recordArbitration = (reason: string, planSource: string) => {
    if (!params.state || typeof params.state !== "object") return;
    const existing = (params.state.lastOrchestrationView as any) || {};
    params.state.lastOrchestrationView = {
      ...existing,
      arbitrationReason: String(reason || ""),
      outcome: String(mergedOutcome.outcome || ""),
      planSource: String(planSource || existing.planSource || ""),
      updatedAt: nowTs(),
    };
  };
  // guide 结局（需要引导用户完成章节条件）：丢弃当前编排结果，用章节判定的 guide 提示重新跑编排
  if (mergedOutcome.outcome === "guide") {
    logSessionOrchestrationKeyNode("session_concurrent_arbiter:discard_candidate", params.traceMeta, {
      reason: "judge_guide",
    });
    discardCandidatePlan();
    recordArbitration("judge_guide", "guide_replan");
    const guideReason = String(mergedOutcome.evaluation?.reason || "章节需要引导用户推进剧情").trim();
    const guideHint = guideReason ? `[引导提示] ${guideReason}` : "";
    const finalPlan = await runNarrativePlan({
      userId: params.userId,
      world: params.world,
      chapter: params.chapter,
      state: params.state,
      recentMessages: params.recentMessages,
      playerMessage: guideHint,
      maxRetries: 0,
      allowControlHints: false,
      allowStateDelta: false,
      traceMeta: {
        ...params.traceMeta,
        planMode: "guide_replan",
      },
    });
    return {
      mergedOutcome,
      plan: applySessionNarrativePlanToState({
        userId: params.userId,
        world: params.world,
        chapter: params.chapter,
        state: params.state,
        recentMessages: params.recentMessages,
        plan: finalPlan,
      }),
    };
  }
  if (mergedOutcome.outcome !== "continue") {
    logSessionOrchestrationKeyNode("session_concurrent_arbiter:discard_candidate", params.traceMeta, {
      reason: `judge_${mergedOutcome.outcome}`,
    });
    discardCandidatePlan();
    recordArbitration(`judge_${mergedOutcome.outcome}`, "none");
    return {
      mergedOutcome,
      plan: null as SessionNarrativePlanResult | null,
    };
  }
  if (params.state.__pendingEndingGuide === true) {
    logSessionOrchestrationKeyNode("session_concurrent_arbiter:rerun_with_guide", params.traceMeta, {
      reason: "judge_continue_requires_guide",
    });
    discardCandidatePlan();
    recordArbitration("judge_continue_requires_guide", "final");
    const finalPlan = await runNarrativePlan({
      userId: params.userId,
      world: params.world,
      chapter: params.chapter,
      state: params.state,
      recentMessages: params.recentMessages,
      playerMessage: "",
      maxRetries: 0,
      allowControlHints: false,
      allowStateDelta: false,
      traceMeta: {
        ...params.traceMeta,
        planMode: "final",
      },
    });
    return {
      mergedOutcome,
      plan: applySessionNarrativePlanToState({
        userId: params.userId,
        world: params.world,
        chapter: params.chapter,
        state: params.state,
        recentMessages: params.recentMessages,
        plan: finalPlan,
      }),
    };
  }
  try {
    const candidatePlan = await candidatePlanPromise;

    // ★ 防"事件鬼打墙"：candidate 是基于旧 state 跑的，如果它的 eventIndex 比当前 state 已推进的事件还旧，
    //   直接丢弃 candidate 重新跑 final，避免把 chapterProgress 倒退到旧事件。
    const currentProgress = readChapterProgressState(params.state);
    const candidateEventIndex = Number.isFinite(Number((candidatePlan as any)?.eventIndex))
      ? Math.max(0, Number((candidatePlan as any).eventIndex))
      : 0;
    if (candidateEventIndex > 0 && candidateEventIndex < currentProgress.eventIndex) {
      logSessionOrchestrationKeyNode("session_concurrent_arbiter:discard_stale_candidate", params.traceMeta, {
        candidateEventIndex,
        currentEventIndex: currentProgress.eventIndex,
        reason: "candidate_event_index_behind_state",
      });
      recordArbitration("candidate_event_index_behind_state", "rerun_after_stale_candidate");
      const finalPlan = await runNarrativePlan({
        userId: params.userId,
        world: params.world,
        chapter: params.chapter,
        state: params.state,
        recentMessages: params.recentMessages,
        playerMessage: "",
        maxRetries: 0,
        allowControlHints: false,
        allowStateDelta: false,
        traceMeta: {
          ...params.traceMeta,
          planMode: "rerun_after_stale_candidate",
        },
      });
      return {
        mergedOutcome,
        plan: applySessionNarrativePlanToState({
          userId: params.userId,
          world: params.world,
          chapter: params.chapter,
          state: params.state,
          recentMessages: params.recentMessages,
          plan: finalPlan,
        }),
      };
    }

    logSessionOrchestrationKeyNode("session_concurrent_arbiter:reuse_candidate", params.traceMeta, {
      role: String(candidatePlan.role || ""),
      awaitUser: Boolean(candidatePlan.awaitUser),
    });
    recordArbitration("reuse_candidate", "candidate");
    return {
      mergedOutcome,
      plan: applySessionNarrativePlanToState({
        userId: params.userId,
        world: params.world,
        chapter: params.chapter,
        state: params.state,
        recentMessages: params.recentMessages,
        plan: candidatePlan,
      }),
    };
  } catch (err) {
    logSessionOrchestrationKeyNode("session_concurrent_arbiter:candidate_failed", params.traceMeta, {
      reason: String((err as any)?.message || "candidate_failed"),
    });
    recordArbitration("candidate_failed", "fallback_final");
    const finalPlan = await runNarrativePlan({
      userId: params.userId,
      world: params.world,
      chapter: params.chapter,
      state: params.state,
      recentMessages: params.recentMessages,
      playerMessage: "",
      maxRetries: 0,
      allowControlHints: false,
      allowStateDelta: false,
      traceMeta: {
        ...params.traceMeta,
        planMode: "fallback_final",
      },
    });
    return {
      mergedOutcome,
      plan: applySessionNarrativePlanToState({
        userId: params.userId,
        world: params.world,
        chapter: params.chapter,
        state: params.state,
        recentMessages: params.recentMessages,
        plan: finalPlan,
      }),
    };
  }
}

async function insertSessionNarrativeMessages(params: {
  db: any;
  sessionId: string;
  state: Record<string, any>;
  messages: RuntimeMessageInput[];
  now: number;
  eventTypeFallback?: string;
}): Promise<Record<string, any>[]> {
  const insertedRows: Record<string, any>[] = [];
  if (!params.messages.length) return insertedRows;
  let lineIndex = await countSessionMessages(params.db, params.sessionId);
  for (const item of params.messages) {
    lineIndex += 1;
    // 构建 meta 数据，包含事件/阶段标记和角色发言计数
    const chapterProgress = readChapterProgressState(params.state);
    const metaBase = buildSessionRuntimeMeta(params.state, lineIndex);
    DebugLogUtil.log("story:event_progress:runtime", "[stage][insertSessionNarrativeMessages]", JSON.stringify({
        role: String(item.role || ""),
        // 事件/阶段标记，帮助AI判断台词归属
        eventIndex: item.eventIndex ?? chapterProgress.eventIndex ?? null,
        stageIndex: item.stageIndex ?? chapterProgress.stageIndex ?? 0,
        // 角色当前事件/阶段的发言计数
        numSpeechCurrEvent: item.roleNumSpeechCurrEvent ?? 0,
        numSpeechCurrStage: item.roleNumSpeechCurrStage ?? 0,
      }));
    const meta = {
      ...metaBase,
      // 事件/阶段标记
      eventIndex: item.eventIndex ?? chapterProgress.eventIndex ?? null,
      stageIndex: item.stageIndex ?? chapterProgress.stageIndex ?? 0,
      phaseId: item.phaseId ?? chapterProgress.phaseId ?? null,
      // 角色发言计数
      roleData: {
        numSpeechCurrEvent: item.roleNumSpeechCurrEvent ?? 0,
        numSpeechCurrStage: item.roleNumSpeechCurrStage ?? 0,
      },
    };
    const inserted = await params.db("t_sessionMessage").insert({
      sessionId: params.sessionId,
      role: String(item.role || params.state.narrator?.name || "旁白"),
      roleType: String(item.roleType || "narrator"),
      content: String(item.content || ""),
      eventType: String(item.eventType || params.eventTypeFallback || "on_orchestrated_reply"),
      meta: toJsonText(meta, {}),
      createTime: Number(item.createTime || params.now),
    });
    const insertedId = normalizeMessageId(inserted);
    const row = await params.db("t_sessionMessage").where({ id: insertedId }).first();
    const normalizedRow = row ? normalizeMessageOutput(row) : null;
    if (normalizedRow) {
      insertedRows.push(normalizedRow);
    }
  }
  return insertedRows;
}

async function resolveNextChapterIdByOrder(
  db: any,
  worldId: number,
  chapterId: number | null,
  worldPublishId?: number,
): Promise<number | null> {
  const currentChapterId = Number(chapterId || 0);
  if (!Number.isFinite(currentChapterId) || currentChapterId <= 0) return null;
  // 方向2：runtime 读发布表章节列表（与草稿隔离）；无 worldPublishId 回退草稿。
  let chapters: any[];
  if (Number.isFinite(worldPublishId) && worldPublishId && worldPublishId > 0) {
    chapters = await loadPublishedChapters(worldPublishId, db);
  } else {
    chapters = await db("t_storyChapter")
      .where({ worldId })
      .orderBy("sort", "asc")
      .orderBy("id", "asc");
  }
  const currentIndex = chapters.findIndex((item: any) => Number(item.id || 0) === currentChapterId);
  const next = currentIndex >= 0 ? chapters[currentIndex + 1] : null;
  const nextId = Number(next?.id || 0);
  return Number.isFinite(nextId) && nextId > 0 ? nextId : null;
}

function scheduleSessionMemoryRefresh(params: {
  sessionId: string;
  userId: number;
  world: any;
  chapter: any;
  state: Record<string, any>;
  recentMessages: RuntimeMessageInput[];
  lastMessageId: number;
}) {
  triggerStoryMemoryRefreshInBackground({
    userId: params.userId,
    world: params.world,
    chapter: params.chapter,
    state: params.state,
    recentMessages: params.recentMessages,
    sessionId: params.sessionId,
    // ★ 回溯水位：这里手上就有本批消息的最大 id，直接透传给 t_role_memory.sourceTurn。
    //   以前写表侧去读 state.lastMessageId（该键不存在），导致 sourceTurn 全表 NULL。
    lastMessageId: params.lastMessageId,
    onResolved: async (memory) => {
      const row = await getGameDb()("t_gameSession").where({ sessionId: params.sessionId }).first();
      if (!row) return;
      const latestState = parseJsonSafe<Record<string, any>>(row.stateJson, {});
      applyMemoryResultToState(latestState, memory);
      const currentEventDigest = readStableMemoryEventDigest(latestState);
      upsertRuntimeEventDigestState(latestState, {
        eventIndex: currentEventDigest.eventIndex,
        memorySummary: String(memory.summary || "").trim(),
        memoryFacts: Array.isArray(memory.facts)
          ? memory.facts.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 8)
          : [],
        updateTime: nowTs(),
        summarySource: currentEventDigest.summarySource === "ai"
          ? "ai"
          : "memory",
      });
      setMemoryCursor(latestState, params.lastMessageId, nowTs());
      await getGameDb()("t_gameSession").where({ sessionId: params.sessionId }).update({
        stateJson: toJsonText(latestState, {}),
        updateTime: nowTs(),
      });
      // ★ t_role_memory 的写入已下沉到 refreshStoryMemoryBestEffort 内部
      //   （NarrativeOrchestrator.scheduleRoleMemoryPersist），
      //   覆盖全部触发路径，这里不再重复写——避免双份写入逻辑各漏一半。
    },
  });
}

// 后台补扫参数卡，只在缺卡时才会真正生成，不阻塞用户发送主流程。
function scheduleSessionRoleParameterCardRefresh(params: {
  userId: number;
  world: any;
}) {
  void (async () => {
    const ownerUserId = Number(params.world?.ownerUserId || 0);
    await ensureWorldRolesWithAiParameterCards({
      userId: ownerUserId > 0 ? ownerUserId : params.userId,
      world: params.world,
      persist: ownerUserId > 0 && ownerUserId === params.userId,
    });
  })().catch((err) => {
    console.warn("[session:role-card] refresh skipped", {
      userId: params.userId,
      worldId: Number(params.world?.id || 0),
      message: (err as any)?.message || String(err),
    });
  });
}

// 用户发言主链路只读取已保存的世界设定，避免每次发言都触发角色补卡模型。
// 方向2：优先按 session.worldPublishId 读发布表（与作者草稿隔离）；
// 旧 session 无 worldPublishId 时回退读草稿表（兼容不崩）。
// 注意：返回的是 raw 行（含 published.version 整数列），版本感知对齐逻辑依赖该字段；
// 草稿回退行无 version 列（视为 0，不触发对齐）。改此处归一化时务必保留 version。
async function loadSessionWorld(db: any, worldId: number, worldPublishId?: number) {
  if (Number.isFinite(worldPublishId) && worldPublishId && worldPublishId > 0) {
    // 单版本下 published.worldId = worldId；按 worldId 列查（与 loadPublishedWorld 门面一致）
    const published = await db("t_storyWorld_published as w")
      .leftJoin("t_project as p", "w.projectId", "p.id")
      .where("w.worldId", worldId)
      .select("w.*", "p.userId as ownerUserId")
      .first();
    if (published) return published;
    // published 行缺失（未发布或被删）-> 回退草稿，保证 runtime 不崩
  }
  let world = await db("t_storyWorld as w")
    .leftJoin("t_project as p", "w.projectId", "p.id")
    .where("w.id", worldId)
    .select("w.*", "p.userId as ownerUserId")
    .first();
  if (!world) return null;
  return world;
}

export async function addSessionMessage(input: AddSessionMessageInput): Promise<AddSessionMessageResult> {
  const sessionId = String(input.sessionId || "").trim();
  if (!sessionId) {
    throw new SessionServiceError(400, "sessionId 不能为空");
  }

  // ★ 并发保护：防止用户快速发消息导致状态覆盖
  // 注意：这里只锁 addSessionMessage 自身，不影响 orchestrateSessionTurn 等其他操作
  return withSessionLock(sessionId, async () => addSessionMessageInner(input, sessionId));
}

async function addSessionMessageInner(input: AddSessionMessageInput, sessionId: string): Promise<AddSessionMessageResult> {
  let narrativeMessageRow: any = null;  // 移到函数开头，避免 used before declaration
  const narrativeMessageRows: any[] = [];  // 移到函数开头
  const db = getGameDb();
  const now = nowTs();
  // 性能诊断：ADDSESSION_PROBE=1 时打印各阶段耗时
  const probe = process.env.ADDSESSION_PROBE === "1";
  const probeMarks: Array<[string, number]> = probe ? [["start", Date.now()]] : [];
  const probeMark = (label: string) => {
    if (probe) probeMarks.push([label, Date.now()]);
  };
  const probeFlush = (note: string) => {
    if (!probe || probeMarks.length < 2) return;
    const lines: string[] = [];
    for (let i = 1; i < probeMarks.length; i += 1) {
      const [label, t] = probeMarks[i];
      const prev = probeMarks[i - 1][1];
      lines.push(`${label}=${t - prev}ms`);
    }
    console.log(`[addMessage.probe] sessionId=${sessionId} ${note} ${lines.join(" ")} total=${Date.now() - probeMarks[0][1]}ms`);
  };
  if (!DebugLogUtil.isDebugLogEnabled()) {
    console.log(`[story:streamlines:stats] sesionid=${sessionId}`);
  }
  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) {
    throw new SessionServiceError(404, "会话不存在");
  }
  const currentUserId = getCurrentUserId(0);
  if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
    throw new SessionServiceError(403, "无权访问该会话");
  }

  const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), Number(sessionRow.worldPublishId || 0));
  probeMark("after_loadSessionWorld");
  if (probe) {
    const settingsLen = String((world as any)?.settings || "").length;
    const stateLen = String((sessionRow as any)?.stateJson || "").length;
    const recentCount = await db("t_sessionMessage").where({ sessionId }).count({ count: "id" }).first();
    console.log(`[addMessage.probe] sizes sessionId=${sessionId} world.settings=${settingsLen}B session.stateJson=${stateLen}B messages=${Number((recentCount as any)?.count || 0)}`);
  }
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const prevChapterId = Number(sessionRow.chapterId || 0) || null;
  const prevStatus = String(sessionRow.status || "active");

  const state = normalizeSessionState(
    sessionRow.stateJson,
    Number(sessionRow.worldId || 0),
    prevChapterId,
    rolePair,
    world,
  );
  probeMark("after_normalizeState");

  // ★ 方向2：版本感知 + 确定性进度对齐。
  // session.worldVersion 落后于 published.version 时，把 state 对齐到新 outline（幂等、零 token）。
  // 对齐报告写入 state.alignReport 供前端"聊过"面板弹框预览；worldVersion 更新为最新。
  const publishedVersion = Number((world as any)?.version || 0);
  const sessionWorldVersion = Number(sessionRow.worldVersion || 0);
  // 未记录版本的存量会话（旧链路 initStory 未写 worldVersion）：只要有发布记录就视为
  // 可能落后，继续游玩时执行确定性对齐兜底（幂等、零 token）。
  const sessionVersionLagged = sessionWorldVersion > 0
    ? sessionWorldVersion < publishedVersion
    : Number(sessionRow.worldPublishId || 0) > 0;
  if (publishedVersion > 0 && sessionVersionLagged) {
    const alignChapterId = Number(state.chapterId || prevChapterId || 0);
    const alignChapter = alignChapterId > 0
      ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), alignChapterId, db)
      : null;
    if (alignChapter?.runtimeOutline) {
      const oldPhaseIds = extractOldPhaseIdsFromState(state);
      const { report } = alignSessionProgress({
        oldPhaseIds,
        newOutline: alignChapter.runtimeOutline,
        state,
      });
      state.alignReport = report;
      state.worldVersion = publishedVersion;
      // 写回 session：更新 worldVersion + 对齐后 stateJson（编排继续用内存里已对齐的 state）
      await db("t_gameSession").where({ sessionId }).update({
        worldVersion: publishedVersion,
        stateJson: toJsonText(state, {}),
        updateTime: now,
      });
      sessionRow.worldVersion = publishedVersion;
    }
  }

  // ★ 回溯支持：在 state 任何修改之前先快照一份 preMessageState
  // 用户消息的 revisitData 用这份"消息发送前"的 state，
  // 这样回溯到用户消息时可以重新走一遍 handleMiniGameTurn / orchestration 流程
  // 而不是停留在已处理完的 state（旁白丢失）。
  const preMessageStateJson = toJsonText(state, {});
  state.round = Number(state.round || 0) + 1;

  // 诊断：addMessage 入口时检查 state 中的任务字段
  {
    const card = (state.player?.parameterCardJson || {}) as Record<string, any>;
    const miniGameSession = (state.miniGame as any)?.session;
    console.log("[story:mini_game:task] addMessage 入口 state", {
      sessionId,
      activeTaskId: card.activeTaskId || null,
      taskListLength: Array.isArray(card.taskList) ? card.taskList.length : 0,
      executingTaskTitle: card.executing_task ? (card.executing_task as any).title : null,
      miniGameSessionStatus: miniGameSession?.status || null,
      miniGameGameType: miniGameSession?.game_type || null,
      stateJsonHasActiveTaskId: typeof sessionRow.stateJson === "string" ? sessionRow.stateJson.includes("\"activeTaskId\"") : null,
    });
  }

  const roleTypeValue = String(input.roleType || "player").trim() || "player";
  const eventTypeValue = String(input.eventType || "on_message").trim() || "on_message";
  const messageContent = String(input.content || "");
  const metaObj = parseJsonMaybe(input.meta);
  if (roleTypeValue === "player" && eventTypeValue === "on_message" && messageContent.trim()) {
    applyPlayerProfileFromMessageToState(state, world, messageContent);
  }
  const roleValue = String(input.role || resolveDefaultRoleName(roleTypeValue, state)).trim() || "系统";

  const insertedMessage = await db("t_sessionMessage").insert({
    sessionId,
    role: roleValue,
    roleType: roleTypeValue,
    content: messageContent,
    eventType: eventTypeValue,
    meta: toJsonText(metaObj, {}),
    createTime: now,
  });
  const messageId = normalizeMessageId(insertedMessage);

  const attrChangeList = Array.isArray(input.attrChanges) ? input.attrChanges : [];
  const attrDeltas = applyAttributeChanges(state, attrChangeList);

  const currentChapter = prevChapterId
    ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), prevChapterId, db)
    : null;
  if (currentChapter) {
    initializeChapterProgressForState(currentChapter, state);
    syncChapterProgressWithRuntime(currentChapter, state);
  }
  let asyncMemoryRefreshRequested = false;
  let asyncMemoryRefreshChapter: any = null;

  pushRecentEvent(state, {
    messageId,
    eventType: eventTypeValue,
    roleType: roleTypeValue,
    contentPreview: messageContent.slice(0, 120),
    time: now,
  });

  // 显式 @记忆管理 指令要在正式会话里同步写回用户参数卡，
  // 不能只停留在记忆摘要层，否则用户详情面板看不到新增物品/装备/技能。
  //
  // ★ 注意：这里【不】手写 t_role_memory 的事实句。
  //   "@记忆管理" 在系统提示词里的定义是「交给记忆管理器 AI 的直接管理指令」，
  //   facts 必须由 AI 从上下文凝练产出，代码侧穷举关键词拼出来的句子
  //   （学会了技能「X」/ 状态更新：「Y」）既丢语境也不成事实。
  //   这里只负责「参数卡立刻可见」+「标记需要早触发记忆刷新」，
  //   真正的写表在函数末尾由 scheduleSessionMemoryRefresh 链路完成。
  let explicitMemoryDirectiveApplied = false;
  if (roleTypeValue === "player" && eventTypeValue === "on_message" && messageContent.trim()) {
    explicitMemoryDirectiveApplied = applyExplicitMemoryDirectiveToPlayerCard(state, messageContent).applied;
  }

  // ★ AI 并行化优化: 声明 triggerResult 和 taskResult，使其在整个函数范围内可用
  // 当 player 消息走 AI #1 拦截路径时，这些变量会在 player 块内被设置
  let triggerResult: Awaited<ReturnType<typeof runTriggerEngine>> | undefined = undefined;
  let taskResult: Awaited<ReturnType<typeof runTaskProgressEngine>> | undefined = undefined;
  // ★ AI #2（事件进度检测）已迁移至 /game/orchestration 阶段，addMessage 内不再预计算
  let precomputedAiResolution: AiEventProgressResolution | null | undefined = undefined;
  let recentMessagesForProgress: RuntimeMessageInput[] = [];

  if (roleTypeValue === "player" && eventTypeValue === "on_message" && messageContent.trim()) {
    const rawRecentMessages = await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(20);
    probeMark("after_loadRecentMessages");
    const recentMessages = buildRecentMessages(rawRecentMessages, state);
    probeMark("after_buildRecentMessages");

    // ★ AI 并行化优化: 将 trigger/task 引擎和 AI #2 预计算移到 AI #1 之前
    // 1. 先运行 trigger/task 引擎（快速，无 AI）
    triggerResult = await runTriggerEngine({
      db,
      chapterId: prevChapterId,
      state,
      messageContent,
      eventType: eventTypeValue,
      meta: metaObj,
      initialStatus: prevStatus,
      worldPublishId: Number(sessionRow.worldPublishId || 0),
    });

    taskResult = await runTaskProgressEngine({
      db,
      chapterId: triggerResult.nextChapterId,
      state,
      messageContent,
      eventType: eventTypeValue,
      meta: metaObj,
      now,
      nextChapterId: triggerResult.nextChapterId,
      currentStatus: triggerResult.sessionStatus,
      worldPublishId: Number(sessionRow.worldPublishId || 0),
    });
    probeMark("after_runTaskProgressEngine");

    // 2. 检查是否需要 AI #2（仅用于日志观察；判定本身已迁移到编排阶段）
    const needsAi2 = checkEventProgressAiNeeded(currentChapter, state, messageContent);

    // ★ 事件进度检测（AI #2）已迁移到 /game/orchestration 阶段
    // （applySessionPreOrchestrationEventProgress 不再跳过 player 消息）
    // addMessage 只保留纯规则的 fast path（user phase 完成 / scene→user 推进），
    // 命中不了 fast path 的场景由编排阶段的 AI #2 兜底判定。
    // 原因：AI #2 调 MiniMax 约 5s，是 addMessage 最大的串行开销；编排请求
    // 紧跟 addMessage 由前端发起，事件推进延后 ~1s 用户无感知。
    if (needsAi2) {
      DebugLogUtil.log("story:ai_parallel", "[addSessionMessage] AI #2 需要判定但已迁移至编排阶段，跳过（fast path 规则仍生效）");
    }

    // 4. 并发运行 AI #1 (handleMiniGameTurn)
    DebugLogUtil.log("story:ai_parallel", "[addSessionMessage] 开始 AI #1 (handleMiniGameTurn)");
    const miniGameResult = await handleMiniGameTurn({
      userId: currentUserId,
      sessionId,
      world,
      chapter: currentChapter || { id: prevChapterId || state.chapterId || 0, title: "当前章节" },
      state,
      recentMessages,
      playerMessage: messageContent,
      mode: "session",
    });
    probeMark("after_handleMiniGameTurn");

    if (miniGameResult?.intercepted) {
      const pendingPlan = miniGameResult.pendingNarrativePlan;
      // 小游戏退出/中止时，必须清除可能残留的 pendingNarrativePlan，
      // 否则后续编排会被过期的 plan 挡住，导致"自动推进没有产出新内容"的死循环。
      // 参见 h1.md 分析。
      const miniGameEventType = String(miniGameResult.message?.eventType || "");
      const isMiniGameEnded = miniGameEventType === "on_mini_game_abort"
        || miniGameEventType === "on_mini_game_finish"
        || !isMiniGameActiveState(state);

      // 输出小游戏拦截日志
      DebugLogUtil.log("story:mini_game:agent", "小游戏拦截", JSON.stringify({
        sessionId,
        intercepted: true,
        hasPendingPlan: !!pendingPlan,
        eventType: miniGameEventType,
        isMiniGameEnded: Boolean(isMiniGameEnded),
        gameType: pendingPlan?.source === "rule" ? "小游戏编排" : (((state?.miniGame as Record<string, any>)?.rulebook as Record<string, any>)?.gameType || "未知"),
        motive: String(pendingPlan?.motive || miniGameResult.message?.content || "").trim().slice(0, 100),
      }));

      if (isMiniGameEnded) {
          DebugLogUtil.log("story:mini_game:agent", "退出状态",isMiniGameEnded);
        // 小游戏已结束，清除残留的 pendingNarrativePlan 和 heldNarrativePlan
        if (getPendingSessionNarrativePlan(state)) {
          setPendingSessionNarrativePlan(state, null);
        }
        if (state.heldNarrativePlan) {
          delete state.heldNarrativePlan;
        }
      }
      if (pendingPlan) {
        // 有编排计划：只写入 session.pendingNarrativePlan，由后续 orchestration/streamlines 消费。
        // 这里不能提前把输入权交还用户，否则前端会误以为小游戏回合已经结束。
        setPendingSessionNarrativePlan(state, pendingPlan as any);
        applyPlanTurnStateToSessionState(state, world, pendingPlan as any);
        // ★ 事件链 v2：小游戏旁白播报也是一种「角色说话」，必须记进编排视图。
        //   小游戏分支不经过 applyOrchestratorResultToState，如果这里不写，
        //   面板的「编排」tab 在小游戏回合就会显示"本轮未产生编排"。
        writeOrchestrationViewToState(state, {
          planSource: "mini_game",
          role: String(pendingPlan.role || state.narrator?.name || "旁白"),
          roleType: String(pendingPlan.roleType || "narrator"),
          motive: String(pendingPlan.motive || pendingPlan.presetContent || ""),
        });
        // 记录小游戏回合日志
        const orchestration: MiniGameOrchestrationResult = {
          intercepted: true,
          eventType: pendingPlan.eventType || "on_mini_game",
          narration: pendingPlan.presetContent || pendingPlan.motive || "",
          isStart: pendingPlan.eventType === "on_mini_game_start",
          isEnd: pendingPlan.eventType === "on_mini_game_abort" || pendingPlan.eventType === "on_mini_game_finish",
          awaitUser: pendingPlan.awaitUser ?? true,
          nextPhase: null,
        };
        const miniGameStateInfo = miniGameStateManager.getMiniGameStateInfo(state);
        const turnType = miniGameStateManager.detectTurnType(state, messageContent, orchestration);
        miniGameStateManager.logMiniGameTurn(turnType, {
          gameType: miniGameStateInfo.gameType,
          displayName: miniGameStateInfo.displayName,
          phase: miniGameStateInfo.phase,
          userInput: messageContent,
          eventType: orchestration.eventType,
        });
        // 小游戏走编排通道时，也要将 messages（含陪练发言）插入数据库，确保陪练台词落库。
        // 这些 messages 已经在 handleMiniGameTurn 中由 resolveMiniGameStepMessages 生成。
        const miniGameMessages = miniGameResult.messages && miniGameResult.messages.length
          ? miniGameResult.messages
          : miniGameResult.message
            ? [miniGameResult.message]
            : [];
        for (const item of miniGameMessages) {
          const inserted = await db("t_sessionMessage").insert({
            sessionId,
            role: String(item.role || state.narrator?.name || "旁白"),
            roleType: String(item.roleType || "narrator"),
            content: String(item.content || ""),
            eventType: String(item.eventType || "on_mini_game"),
            meta: toJsonText(item.meta || {}, {}),
            createTime: now,
          });
          const narrativeMessageId = normalizeMessageId(inserted);
          const insertedRow = await db("t_sessionMessage").where({ id: narrativeMessageId }).first();
          if (insertedRow) {
            narrativeMessageRows.push(insertedRow);
            narrativeMessageRow = insertedRow;
          }
        }
        // 不再直接插入旁白消息，小游戏旁白由 /game/streamlines 生成
      } else {
        // 任务/小游戏开始时，清除可能残留的 pendingNarrativePlan，
        // 防止旧轮次的 waiting_input plan 挡住当前编排，导致 tryBuildTaskModePlan 等判定器永远跑不到。
        setPendingSessionNarrativePlan(state, null);
        allowPlayerTurn(
          state,
          world,
          String(miniGameResult.message?.roleType || "narrator"),
          String(miniGameResult.message?.role || state.narrator?.name || "旁白"),
        );
        // 插入 miniGame messages
        const miniGameMessages = miniGameResult.messages && miniGameResult.messages.length
          ? miniGameResult.messages
          : miniGameResult.message
            ? [miniGameResult.message]
            : [];
        for (const item of miniGameMessages) {
          const inserted = await db("t_sessionMessage").insert({
            sessionId,
            role: String(item.role || state.narrator?.name || "旁白"),
            roleType: String(item.roleType || "narrator"),
            content: String(item.content || ""),
            eventType: String(item.eventType || "on_mini_game"),
            meta: toJsonText(item.meta || {}, {}),
            createTime: now,
          });
          const narrativeMessageId = normalizeMessageId(inserted);
          const insertedRow = await db("t_sessionMessage").where({ id: narrativeMessageId }).first();
          if (insertedRow) {
            narrativeMessageRows.push(insertedRow);
            narrativeMessageRow = insertedRow;
          }
        }
      }
      if (attrDeltas.length > 0) {
        const deltaRows = attrDeltas.map((delta) => ({
          sessionId,
          eventId: `message:${messageId}`,
          entityType: delta.entityType,
          entityId: delta.entityId,
          field: delta.field,
          oldValue: toJsonText(delta.oldValue, null),
          newValue: toJsonText(delta.newValue, null),
          source: delta.source,
          createTime: now,
        }));
        await db("t_entityStateDelta").insert(deltaRows);
      }

	      if (currentChapter) {
	        syncChapterProgressWithRuntime(currentChapter, state);
	      }
	      const stateJson = toJsonText(state, {});
      if (DebugLogUtil.isDebugLogEnabled()) {
        const inv = (state as any)?.inventory;
        console.log("[SessionService] 保存前 state.inventory:", JSON.stringify(inv));
      }
	      await db("t_gameSession").where({ sessionId }).update({
        stateJson,
        chapterId: prevChapterId,
        status: prevStatus,
        updateTime: now,
      });
      // 任务/小游戏 拦截路径下的状态校验
      const cardAfterSave = (state.player?.parameterCardJson || {}) as Record<string, any>;
      const taskListLen = Array.isArray(cardAfterSave.taskList) ? cardAfterSave.taskList.length : 0;
      console.log("[story:mini_game:task] handleMiniGameTurn 拦截路径 state 已保存", {
        sessionId,
        activeTaskId: cardAfterSave.activeTaskId || null,
        taskListLength: taskListLen,
        executingTaskTitle: cardAfterSave.executing_task ? (cardAfterSave.executing_task as any).title : null,
        miniGameSessionStatus: ((state.miniGame as any)?.session?.status) || null,
        miniGameGameType: ((state.miniGame as any)?.session?.game_type) || null,
      });

      const snapshotResult = await persistSnapshotIfNeeded({
        db,
        sessionId,
        stateJson,
        round: Number(state.round || 0),
        now,
        policy: {
          saveSnapshot: input.saveSnapshot,
          nextChapterId: prevChapterId,
          prevChapterId,
          sessionStatus: prevStatus,
          prevStatus,
          round: Number(state.round || 0),
        },
      });

      const messageRow = await db("t_sessionMessage").where({ id: messageId }).first();
      // ★ 用户消息的 revisitData 存"消息发送前"的 state（preMessageState）
      // 这样回溯后还能重新触发 handleMiniGameTurn（再次创建任务、推进剧情等）
      const preMessageState = parseJsonSafe<Record<string, any>>(preMessageStateJson, {});
      await persistSessionMessageRevisitData({
        db,
        rows: [messageRow],
        state: preMessageState,
        chapterId: prevChapterId,
        status: prevStatus,
        capturedAt: now,
        sessionId,
      });
      // ★ 旁白/小游戏消息的 revisitData 存"消息发送后"的最终 state
      if (narrativeMessageRow) {
        await persistSessionMessageRevisitData({
          db,
          rows: [narrativeMessageRow],
          state,
          chapterId: prevChapterId,
          status: prevStatus,
          capturedAt: now,
          sessionId,
        });
      }
      const eventView = buildEventView(state);
      // 如果有编排计划（小游戏或普通编排），返回它
      const returnedPlan = state.pendingNarrativePlan
        ? buildSessionPlanResult(state.pendingNarrativePlan)
        : miniGameResult?.pendingNarrativePlan
          ? buildSessionPlanResult(miniGameResult.pendingNarrativePlan as any)
          : null;
      return {
        sessionId,
        status: prevStatus,
        chapterId: prevChapterId,
        chapter: currentChapter || null,
        state,
        currentEventDigest: eventView.currentEventDigest,
        eventDigestWindow: eventView.eventDigestWindow,
        eventDigestWindowText: eventView.eventDigestWindowText,
        message: normalizeMessageOutput(messageRow),
        chapterSwitchMessage: null,
        narrativeMessage: narrativeMessageRow ? normalizeMessageOutput(narrativeMessageRow) : null,
        generatedMessages: narrativeMessageRows
          .map((row) => normalizeMessageOutput(row))
          .filter(Boolean) as Record<string, any>[],
        narrativePlan: returnedPlan,
        triggered: [],
        taskProgress: [],
        deltas: attrDeltas,
        snapshotSaved: snapshotResult.snapshotSaved,
        snapshotReason: snapshotResult.snapshotReason,
      };
    }
  }

  // ★ AI 并行化优化: triggerResult 和 taskResult 已在 player 消息块内预计算
  // 如果 player 消息未走 AI #1 拦截路径，则它们已经被赋值

  const appliedDeltas: AppliedDelta[] = [
    ...attrDeltas,
    ...(triggerResult?.appliedDeltas || []),
    ...(taskResult?.appliedDeltas || []),
  ];
  const triggered: TriggerHit[] = [
    ...(triggerResult?.triggerHits || []),
    ...(taskResult?.triggerHit ? [taskResult.triggerHit] : []),
  ];
  let nextChapterId: number | null = taskResult?.nextChapterId ?? prevChapterId ?? 0;
  let sessionStatus = taskResult?.sessionStatus ?? prevStatus;
  // ★ 兜底: 检测连续两次发 "." 且中间无 NPC/旁白说话
  //    连续 "." 说明前一次快路径没有推进剧情，此时禁用快路径，强制走 AI 完整链路。
  let forceAi = false;
  // ★ AI #2（事件进度检测）已迁移至 /game/orchestration 阶段。
  //    precomputedAiResolution 保持 undefined，applySessionUserEventProgress 走纯规则 fast path。
  precomputedAiResolution = undefined;
  if (currentChapter) {
    if (roleTypeValue === "player" && eventTypeValue === "on_message" && messageContent.trim()) {
      const rawRecentMessagesForProgress = await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(5);
      recentMessagesForProgress = buildRecentMessages(rawRecentMessagesForProgress, state);

      if (messageContent.trim() === ".") {
        const msgs = rawRecentMessagesForProgress;
        // 找最近一条玩家消息（排除当前这条，因为它还没入库）
        const prevPlayerMsg = msgs.find((m: any) => String(m.roleType || "").trim().toLowerCase() === "player");
        if (prevPlayerMsg && String(prevPlayerMsg.content || "").trim() === ".") {
          // 检查该 "." 之后是否有 NPC/旁白
          const prevIdx = msgs.indexOf(prevPlayerMsg);
          const afterPrev = msgs.slice(prevIdx + 1);
          const hasNpcOrNarrator = afterPrev.some((m: any) => {
            const rt = String(m.roleType || "").trim().toLowerCase();
            return rt === "narrator" || rt === "role" || rt === "npc";
          });
          if (!hasNpcOrNarrator) {
            DebugLogUtil.log("story:ai_parallel", "[addSessionMessage] 兜底: 检测到连续 '.'（前一次无 NPC 响应），强制走 AI 完整链路");
            forceAi = true;
          }
        }
      }
      /**
       * ★ 旧的"自由章节任务结算"链路（resolveFreeChapterTask）已被禁用。
       *
       * 现在任务的完成/放弃/继续判定全部走新的 task-mode-plan 链路：
       *   addMessage → /orchestration/minigame → tryBuildTaskModePlan
       *     → Intent → Progress → TaskCompletionAgent (decision: success/failed/continue)
       *     → finalizeTaskMiniGame
       *
       * 这样 [story:mini_game:task:completion:runtime/stats] 才会真正出现在日志里。
       * 不再在 addMessage 阶段直接 return on_task_resolution。
       */
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 历史死代码保留：类型用 any 避免 TS 把常量 narrow 到 never
      const resolvedFreeChapterTask: any = null;
      if (resolvedFreeChapterTask) {
        setRuntimeTurnState(state, world, {
          canPlayerSpeak: true,
          expectedRoleType: "player",
          expectedRole: String(state.player?.name || "用户"),
          lastSpeakerRoleType: "narrator",
          lastSpeaker: String(state.narrator?.name || "旁白"),
        });
        syncChapterProgressWithRuntime(currentChapter, state);
        const taskNarrativeRows = await insertSessionNarrativeMessages({
          db,
          sessionId,
          state,
          messages: [{
            role: String(state.narrator?.name || "旁白"),
            roleType: "narrator",
            eventType: "on_task_resolution",
            content: resolvedFreeChapterTask.narration,
            createTime: now,
          }],
          now,
          eventTypeFallback: "on_task_resolution",
        });
        const latestRecentRows = await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(20);
        const latestRecentMessages = buildRecentMessages(latestRecentRows, state);
        await refreshStoryMemoryBestEffort({
          userId: currentUserId,
          world,
          chapter: currentChapter,
          state,
          recentMessages: latestRecentMessages,
        });
        const lastNarrativeMessageId = Number(taskNarrativeRows[taskNarrativeRows.length - 1]?.id || messageId || 0);
        setMemoryCursor(state, lastNarrativeMessageId, nowTs());
        const stateJson = toJsonText(state, {});
        await db("t_gameSession").where({ sessionId }).update({
          stateJson,
          chapterId: state.chapterId || prevChapterId,
          status: sessionStatus,
          updateTime: now,
        });
        const snapshotResult = await persistSnapshotIfNeeded({
          db,
          sessionId,
          stateJson,
          round: Number(state.round || 0),
          now,
          policy: {
            saveSnapshot: input.saveSnapshot,
            nextChapterId: state.chapterId || prevChapterId,
            prevChapterId,
            sessionStatus,
            prevStatus,
            round: Number(state.round || 0),
          },
        });
        scheduleSessionRoleParameterCardRefresh({
          userId: currentUserId,
          world,
        });
        const messageRow = await db("t_sessionMessage").where({ id: messageId }).first();
        const narrativeRow = taskNarrativeRows[taskNarrativeRows.length - 1]
          ? await db("t_sessionMessage").where({ id: Number(taskNarrativeRows[taskNarrativeRows.length - 1].id || 0) }).first()
          : null;
        // ★ 用户消息存"发送前" state，旁白消息存"最终" state
        const preMessageState = parseJsonSafe<Record<string, any>>(preMessageStateJson, {});
        await persistSessionMessageRevisitData({
          db,
          rows: [messageRow],
          state: preMessageState,
          chapterId: prevChapterId,
          status: prevStatus,
          capturedAt: now,
          sessionId,
        });
        if (narrativeRow) {
          await persistSessionMessageRevisitData({
            db,
            rows: [narrativeRow],
            state,
            chapterId: state.chapterId || prevChapterId,
            status: sessionStatus,
            capturedAt: now,
            sessionId,
          });
        }
        const activeChapterId = Number(state.chapterId || prevChapterId || 0) || null;
        const activeChapter = activeChapterId
          ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), activeChapterId, db)
          : null;
        const eventView = buildEventView(state);
        return {
          sessionId,
          status: sessionStatus,
          chapterId: activeChapterId,
          chapter: activeChapter,
          state,
          currentEventDigest: eventView.currentEventDigest,
          eventDigestWindow: eventView.eventDigestWindow,
          eventDigestWindowText: eventView.eventDigestWindowText,
          message: normalizeMessageOutput(messageRow),
          chapterSwitchMessage: null,
          narrativeMessage: narrativeRow ? normalizeMessageOutput(narrativeRow) : null,
          generatedMessages: taskNarrativeRows,
          narrativePlan: null,
          triggered,
          taskProgress: taskResult?.taskProgressChanges ?? [],
          deltas: appliedDeltas,
          snapshotSaved: snapshotResult.snapshotSaved,
          snapshotReason: snapshotResult.snapshotReason,
        };
      }
      /**
       * 自由章节里"领取推荐任务"不是普通的一句用户输入，而是要正式切入一个动态任务事件。
       *
       * 这里放在事件进度检测之后执行，原因是：
       * 1. 先保留静态引导事件的正常完成判定；
       * 2. 再把"用户选中了哪一个任务"升级成新的动态事件；
       * 3. 新事件创建后立刻把回合交给旁白，让旁白继续描述任务开场，而不是继续等待用户输入。
       */
      const activatedFreeChapterTask = await maybeActivateFreeChapterTaskEvent({
        userId: currentUserId,
        world,
        chapter: currentChapter,
        state,
        recentMessages: recentMessagesForProgress,
        playerMessage: messageContent,
      });
      if (activatedFreeChapterTask) {
        // 任务领取成功后，应由旁白先补充任务过程、成功条件与失败条件。
        setRuntimeTurnState(state, world, {
          canPlayerSpeak: false,
          expectedRoleType: "narrator",
          expectedRole: String(state.narrator?.name || "旁白"),
          lastSpeakerRoleType: "player",
          lastSpeaker: roleValue,
        });
        /**
         * 任务接取后立即刷新一次记忆。
         *
         * 用途：
         * - 让"正在执行的任务"立刻写入记忆摘要/事实和用户参数卡相关上下文；
         * - 避免用户刚接任务时，记忆管理还停留在接任务前的状态。
         */
        await refreshStoryMemoryBestEffort({
          userId: currentUserId,
          world,
          chapter: currentChapter,
          state,
          recentMessages: recentMessagesForProgress,
        });
        setMemoryCursor(state, messageId, nowTs());
        syncChapterProgressWithRuntime(currentChapter, state);
      }
    } else {
      recordChapterProgressSignals(currentChapter, state, {
        messageContent,
        triggered,
        taskProgress: taskResult?.taskProgressChanges,
        deltas: appliedDeltas,
      });
      syncChapterProgressWithRuntime(currentChapter, state);
    }
  }
  if (currentChapter) {
    // ★ AI #2 ∥ AI #3 并发优化
    //    applySessionUserEventProgress（内含 AI #2）和 evaluateRuntimeOutcome（内含 AI #3）
    //    两者输入基本独立（都读当前 state 快照），可以并发。
    //    总耗时 ≈ max(AI #2, AI #3) 而非相加，省 3-5s。
    const recentMessagesForOutcome = roleTypeValue === "player" && eventTypeValue === "on_message"
      ? buildRecentMessages(await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(20), state)
      : [];

    const ai2Promise = (async () => {
      await applySessionUserEventProgress({
        userId: currentUserId,
        world,
        chapter: currentChapter,
        state,
        messageId,
        messageContent,
        eventType: eventTypeValue,
        triggered,
        taskProgress: taskResult?.taskProgressChanges,
        deltas: appliedDeltas,
        recentMessages: recentMessagesForOutcome,
        traceMeta: {
          route: "/game/addMessage",
          sessionId,
          chapterId: Number(currentChapter.id || 0),
          userId: currentUserId,
        },
        precomputedAiResolution,
        forceAi,
      });
    })();
    DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] pre")
    DebugLogUtil.log("story:memory:storyInfo",`addSessionMessage nextChapterId: ${nextChapterId || prevChapterId}`);
    // ★ 章节判定（AI #3）已迁移到 /game/orchestration 阶段负责
    // 原因：
    //   - 章节结束条件通常是自然语言，规则无法短路 → 必须调 AI（~3-5s）
    //   - 编排阶段（/game/orchestration）会再调一次章节判定（合并 runConcurrentSessionJudgeAndNarrative）
    //   - 同一轮 addMessage 内做两次 AI 章节判定是冗余，且会拉长用户感知延迟
    // 副作用：用户发言触发章节完成的检测会延迟到下一轮编排（编排通常由前端紧跟 addMessage 调用）
    // 兜底：forceAi=true 时仍调 AI，处理"连续 . 中间无 NPC"的卡死场景
    const ai3Promise = evaluateRuntimeOutcome({
      chapter: currentChapter,
      world,
      state,
      messageContent,
      eventType: eventTypeValue,
      meta: metaObj,
      recentMessages: recentMessagesForOutcome,
      fallbackStatus: sessionStatus,
      fallbackChapterId: nextChapterId || prevChapterId,
      applyToState: true,
      skipAi: true, // 章节判定完全交给 /game/orchestration；forceAi 已不再需要
    });

    // ★ 并发等待: AI #2 和 AI #3 同时运行
    const [ai2Result, mergedOutcome] = await Promise.all([ai2Promise, ai3Promise]);
    probeMark("after_ai2_ai3");
    sessionStatus = mergedOutcome.sessionStatus;
    nextChapterId = mergedOutcome.nextChapterId;
  }
  console.log("[story:chapter_switch:addMessage] 章节成功后的 nextChapterId 处理", {
    sessionId,
    prevChapterId,
    sessionStatus,
    nextChapterId_beforeResolve: nextChapterId,
    flagsChapterCompleted: state.flags?.chapterCompleted,
  });
  if (sessionStatus === "chapter_completed" && (!nextChapterId || nextChapterId === prevChapterId)) {
    const resolvedNextChapterId = await resolveNextChapterIdByOrder(db, Number(sessionRow.worldId || 0), prevChapterId, Number(sessionRow.worldPublishId || 0));
    console.log("[story:chapter_switch:addMessage] resolveNextChapterIdByOrder 结果", {
      sessionId,
      worldId: Number(sessionRow.worldId || 0),
      prevChapterId,
      resolvedNextChapterId,
    });
    if (resolvedNextChapterId && resolvedNextChapterId !== prevChapterId) {
      nextChapterId = resolvedNextChapterId;
      sessionStatus = "active";
    }
  }
  const hasPendingNextChapter = Boolean(nextChapterId && nextChapterId !== prevChapterId);
  console.log("[story:chapter_switch:addMessage] 最终 hasPendingNextChapter", {
    sessionId,
    prevChapterId,
    nextChapterId,
    hasPendingNextChapter,
    sessionStatus,
  });
  if (hasPendingNextChapter) {
    setPendingSessionChapterId(state, nextChapterId);
    setPendingSessionChapterStart(state, false);
    state.chapterId = prevChapterId;
    console.log("[story:chapter_switch:addMessage] 已设置 pendingChapterId", { sessionId, nextChapterId, pendingChapterId: state.pendingChapterId });
  } else {
    setPendingSessionChapterId(state, null);
    setPendingSessionChapterStart(state, false);
    state.chapterId = nextChapterId;
    console.log("[story:chapter_switch:addMessage] 未设置 pendingChapterId（没有下一章）", { sessionId, nextChapterId, prevChapterId });
  }

  if (appliedDeltas.length > 0) {
    const deltaRows = appliedDeltas.map((delta) => ({
      sessionId,
      eventId: `message:${messageId}`,
      entityType: delta.entityType,
      entityId: delta.entityId,
      field: delta.field,
      oldValue: toJsonText(delta.oldValue, null),
      newValue: toJsonText(delta.newValue, null),
      source: delta.source,
      createTime: now,
    }));
    await db("t_entityStateDelta").insert(deltaRows);
  }

  if (input.orchestrate === false) {
    if (roleTypeValue === "player" && eventTypeValue === "on_message" && messageContent.trim()) {
      setRuntimeTurnState(state, world, {
        canPlayerSpeak: false,
        expectedRoleType: "narrator",
        expectedRole: String(state.narrator?.name || "旁白"),
        lastSpeakerRoleType: "player",
        lastSpeaker: roleValue,
      });
      if (currentChapter) {
        syncChapterProgressWithRuntime(currentChapter, state);
      }
    }
    const stateJson = toJsonText(state, {});
    await db("t_gameSession").where({ sessionId }).update({
      stateJson,
      chapterId: state.chapterId || prevChapterId,
      status: sessionStatus,
      updateTime: now,
    });
    const snapshotResult = await persistSnapshotIfNeeded({
      db,
      sessionId,
      stateJson,
      round: Number(state.round || 0),
      now,
      policy: {
        saveSnapshot: input.saveSnapshot,
        nextChapterId: state.chapterId || prevChapterId,
        prevChapterId,
        sessionStatus,
        prevStatus,
        round: Number(state.round || 0),
      },
    });
    scheduleSessionRoleParameterCardRefresh({
      userId: currentUserId,
      world,
    });
    const messageRow = await db("t_sessionMessage").where({ id: messageId }).first();
    // ★ 用户消息存"发送前" state，回溯后能重新触发后续编排
    const preMessageState = parseJsonSafe<Record<string, any>>(preMessageStateJson, {});
    await persistSessionMessageRevisitData({
      db,
      rows: [messageRow],
      state: preMessageState,
      chapterId: prevChapterId,
      status: prevStatus,
      capturedAt: now,
      sessionId,
    });
    const activeChapterId = Number(state.chapterId || prevChapterId || 0) || null;
    const activeChapter = activeChapterId
      ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), activeChapterId, db)
      : null;
    const eventView = buildEventView(state);
    DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] return")
    return {
      sessionId,
      status: sessionStatus,
      chapterId: activeChapterId,
      chapter: activeChapter,
      state,
      currentEventDigest: eventView.currentEventDigest,
      eventDigestWindow: eventView.eventDigestWindow,
      eventDigestWindowText: eventView.eventDigestWindowText,
      message: normalizeMessageOutput(messageRow),
      chapterSwitchMessage: null,
      narrativeMessage: null,
      generatedMessages: [],
      narrativePlan: null,
      triggered,
      taskProgress: taskResult?.taskProgressChanges ?? [],
      deltas: appliedDeltas,
      snapshotSaved: snapshotResult.snapshotSaved,
      snapshotReason: snapshotResult.snapshotReason,
    };
  }

  DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] chapterSwitchMessageRow")
  let chapterSwitchMessageRow: any = null;
  let generatedMessages: Record<string, any>[] = [];
  let narrativePlan: any | null = null;
  if (!(nextChapterId && nextChapterId !== prevChapterId) && roleTypeValue === "player" && eventTypeValue === "on_message" && messageContent.trim()) {
    const playChapter = nextChapterId
      ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), nextChapterId, db)
      : null;
    if (playChapter) {
      const rawRecentMessages = await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(20);
      const recentMessages = buildRecentMessages(rawRecentMessages, state);
      const orchestrator = await runNarrativeOrchestrator({
        userId: currentUserId,
        world,
        chapter: playChapter,
        state,
        recentMessages,
        playerMessage: messageContent,
        maxRetries: 0,
        allowControlHints: false,
        allowStateDelta: false,
      });
      narrativePlan = summarizeNarrativePlan(orchestrator);
      asyncMemoryRefreshRequested = Boolean(orchestrator.triggerMemoryAgent);
      asyncMemoryRefreshChapter = playChapter;
      const orchestrated = await advanceNarrativeUntilPlayerTurn({
        userId: currentUserId,
        world,
        chapter: playChapter,
        state,
        recentMessages,
        playerMessage: messageContent,
        initialResult: orchestrator,
        maxAutoTurns: 1,
      });
      applyNarrativeMemoryHintsToState(state, orchestrator.memoryHints);
      generatedMessages = await insertSessionNarrativeMessages({
        db,
        sessionId,
        state,
        messages: orchestrated.messages,
        now,
        eventTypeFallback: "on_orchestrated_reply",
      });
      narrativeMessageRow = generatedMessages[generatedMessages.length - 1] || null;
      syncChapterProgressWithRuntime(playChapter, state);
      // ★ 世界时钟推进（P1-a）已迁移至 orchestrateSessionTurnInner 的 finalizeOrchestrationResult。
      // 本条 addMessage 内联编排路径仅在 orchestrate!==false 时执行；前端固定发 orchestrate:false，
      // 真正编排走 /game/orchestration -> orchestrateSessionTurnInner，故此处不再推进 worldClock，
      // 避免与 orchestrateSessionTurnInner 双重推进。参见 applyWorldClockForTurn。

    }
  }

  const stateJson = toJsonText(state, {});
  await db("t_gameSession").where({ sessionId }).update({
    stateJson,
    chapterId: state.chapterId || prevChapterId,
    status: sessionStatus,
    updateTime: now,
  });

  const snapshotResult = await persistSnapshotIfNeeded({
    db,
    sessionId,
    stateJson,
    round: Number(state.round || 0),
    now,
    policy: {
      saveSnapshot: input.saveSnapshot,
      nextChapterId: state.chapterId || prevChapterId,
      prevChapterId,
      sessionStatus,
      prevStatus,
      round: Number(state.round || 0),
    },
  });

  if (asyncMemoryRefreshRequested && asyncMemoryRefreshChapter) {
    const recentMessagesForMemory = await loadIncrementalMessagesForMemory(db, sessionId, state);
    const lastMemoryMessageId = recentMessagesForMemory.reduce((max, item) => {
      const currentId = Number(item?.messageId || 0);
      return Number.isFinite(currentId) && currentId > max ? currentId : max;
    }, 0);
    if (recentMessagesForMemory.length) {
    scheduleSessionMemoryRefresh({
      sessionId,
      userId: currentUserId,
      world,
      chapter: asyncMemoryRefreshChapter,
      state,
      recentMessages: recentMessagesForMemory,
      lastMessageId: lastMemoryMessageId,
    });
    }
  }

  // ★ @记忆管理 早触发：不等后续 /game/orchestration。
  //   用户发 "@记忆管理 xxx" 时前端不一定再走编排，
  //   而编排链路才是原本唯一的记忆刷新入口 —— 断在这里 t_role_memory 就永远是空的。
  //   补一次同级触发；facts 仍由记忆管理器 AI 凝练产出，代码侧不代写内容。
  if (explicitMemoryDirectiveApplied && !asyncMemoryRefreshRequested) {
    const directiveMessages = await loadIncrementalMessagesForMemory(db, sessionId, state);
    const directiveLastMessageId = directiveMessages.reduce((max, item) => {
      const currentId = Number(item?.messageId || 0);
      return Number.isFinite(currentId) && currentId > max ? currentId : max;
    }, 0);
    if (directiveMessages.length) {
      scheduleSessionMemoryRefresh({
        sessionId,
        userId: currentUserId,
        world,
        chapter: currentChapter ?? asyncMemoryRefreshChapter,
        state,
        recentMessages: directiveMessages,
        lastMessageId: directiveLastMessageId,
      });
    }
  }
  scheduleSessionRoleParameterCardRefresh({
    userId: currentUserId,
    world,
  });

  const messageRow = await db("t_sessionMessage").where({ id: messageId }).first();
  // ★ 用户消息（messageRow）存"发送前" state，回溯能重新触发后续编排
  const preMessageStateForRevisit = parseJsonSafe<Record<string, any>>(preMessageStateJson, {});
  await persistSessionMessageRevisitData({
    db,
    rows: [messageRow],
    state: preMessageStateForRevisit,
    chapterId: prevChapterId,
    status: prevStatus,
    capturedAt: now,
    sessionId,
  });
  // ★ 旁白/章节切换消息存"最终" state
  const otherRows = [chapterSwitchMessageRow, ...generatedMessages].filter(Boolean);
  if (otherRows.length) {
    await persistSessionMessageRevisitData({
      db,
      rows: otherRows,
      state,
      chapterId: state.chapterId || prevChapterId,
      status: sessionStatus,
      capturedAt: now,
      sessionId,
    });
  }
  const activeChapterId = Number(state.chapterId || prevChapterId || 0) || null;
  const activeChapter = activeChapterId
    ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), activeChapterId, db)
    : null;
  const eventView = buildEventView(state);
  // ★ addMessage 是高频 RPC：返回体积必须小。
  //   不返回 state/chapter/snapshotSaved 等大字段（前端 addMessage 后会立刻调
  //   /game/storyInfo 拿最新 state；此处返回的 state 会被立刻覆盖，造成双倍响应）。
  //   不返回 taskProgress / deltas / chapterSwitchMessage / chapter / triggered：
  //   前端已确认不消费这些字段。
  const result = {
    sessionId,
    status: sessionStatus,
    chapterId: activeChapterId,
    message: normalizeMessageOutput(messageRow),
    narrativeMessage: narrativeMessageRow,
    generatedMessages,
    narrativePlan,
    currentEventDigest: eventView.currentEventDigest,
    eventDigestWindow: eventView.eventDigestWindow,
    eventDigestWindowText: eventView.eventDigestWindowText,
  };
  probeFlush("done");
  return result;
}

// =============================================================================
// 玩家行动提示器 (PlayTipAgent)
// =============================================================================

/**
 * 给玩家生成 3 条第一人称行动提示，每次点击 play-tip-fab 都会调一次。
 *
 * - 模型：storyOrchestratorModel（与 task speaker / director 一致）
 * - 失败兜底：返回 3 条与角色/章节相关的中性提示，永不抛错
 */
export async function generatePlayTips(
  sessionIdInput: string,
  options?: { onTip?: (tip: string, index: number) => void | Promise<void> },
): Promise<{ tips: string[]; source: "ai" | "fallback"; latencyMs: number }> {
  const sessionId = String(sessionIdInput || "").trim();
  if (!sessionId) {
    throw new SessionServiceError(400, "sessionId 不能为空");
  }

  const db = getGameDb();
  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) {
    throw new SessionServiceError(404, "会话不存在");
  }
  const currentUserId = getCurrentUserId(0);
  if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
    throw new SessionServiceError(403, "无权访问该会话");
  }

  const currentChapterId = Number(sessionRow.chapterId || 0) || null;
  const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), Number(sessionRow.worldPublishId || 0));
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const state = normalizeSessionState(
    sessionRow.stateJson,
    Number(sessionRow.worldId || 0),
    currentChapterId,
    rolePair,
    world,
  );
  // ★ BUG 修复：session.worldPublishId=NULL 时 loadPublishedChapter 因前置检查直接 return null。
  //   此时回退查草稿表（按 worldId+id 锁定，避免跨世界）。
  //   storyInfo.ts:162 已有同等 fallback，主编排路径之前漏了。
  const chapter = currentChapterId
    ? (await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), currentChapterId, db))
      ?? normalizeChapterOutput(await db("t_storyChapter").where({ id: currentChapterId, worldId: Number(sessionRow.worldId || 0) }).first())
    : null;

  // ★ 运行时配置（提示词配置页「模型调整」→ AI 提示参数-上下文与接口速度）。
  // 这组参数只作用于玩家行动提示器 (play_tip)：
  // - 模式「不设置」：跟随「使用公共配置」勾选状态；没勾选时 play_tip 完全走代码原始默认值。
  // - 模式「极速」：用本模块自己填的那组值，并让 play_tip 走快模型槽位 + 紧凑裁剪。
  // - 模式「个性化」：用本模块自己填的那组值，模型槽位照常（编排师）。
  const playTipRuntimeSettings = await getStoryRuntimeSettings(currentUserId);
  const playTipResolved = resolveAiContextSpeed(playTipRuntimeSettings);
  // 是否有任何一组值真正生效：
  // - 模式「极速」/「个性化」→ 本模块自己填的那组；
  // - 模式「不设置」→ 跟随「使用公共配置」（没勾选时各值都是 null，等于不生效）。
  const playTipValuesActive = playTipResolved.mode === "fast"
    || playTipResolved.mode === "personalized"
    || playTipResolved.ctxSpeakerTurns != null
    || playTipResolved.ctxSpeakerChars != null
    || playTipResolved.ctxOtherRoleCount != null
    || playTipResolved.ctxWorldBookBudget != null;
  // 最近对话条数：极速默认 2 条，其余沿用程序原来的 10 条。
  const playTipDialogueTurns = Number(playTipResolved.ctxSpeakerTurns ?? (playTipResolved.fastEnabled ? 2 : 10));
  // 最近对话总字数：极速默认 180 字，其余沿用程序原来的上限（每条 80 字 × 10 条）。
  const playTipDialogueChars = Number(playTipResolved.ctxSpeakerChars ?? (playTipResolved.fastEnabled ? 180 : 800));
  // NPC 卡数量上限：null = 不额外限制（沿用程序原行为）。
  const playTipNpcCount = playTipResolved.ctxOtherRoleCount != null ? Number(playTipResolved.ctxOtherRoleCount) : null;
  // NPC 卡单卡文本长度：极速默认 120 字，其余 400 字。
  const playTipNpcCardChars = playTipResolved.fastEnabled ? 120 : 400;
  // 世界书注入预算：极速默认 800 字，其余沿用程序的全局预算。
  const playTipWorldBookBudget = Number(
    playTipResolved.ctxWorldBookBudget ?? (playTipResolved.fastEnabled ? 800 : GLOBAL_WORLD_BOOK_TOKEN_BUDGET),
  );
  // 世界书预算是否由用户显式设置（显式设置才做按字硬裁剪）。
  const playTipWorldBookBudgetExplicit = playTipResolved.ctxWorldBookBudget != null;

  const rawRecentMessages = await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(10);
  const recentMessages = buildRecentMessages(rawRecentMessages, state);
  // 默认（没有任何一组值生效）时与改动前逐字一致：10 条、每条最多 80 字、不做总长裁剪。
  const dialogueText = playTipValuesActive
    ? recentMessages
      .slice(0, Math.max(1, playTipDialogueTurns))
      .map(m => `${m.role || "?"}：${String((m as any).content || "").slice(0, 80)}`)
      .join("\n")
      .slice(-Math.max(80, playTipDialogueChars))
    : recentMessages
      .map(m => `${m.role || "?"}：${String((m as any).content || "").slice(0, 80)}`)
      .join("\n");

  // 当前任务（如有）
  const vars = (state.vars || {}) as Record<string, any>;
  const activeTask = vars.activeFreeTask as Record<string, any> | null;
  const taskTitle = String(activeTask?.title || "").trim();
  const taskObjective = String(activeTask?.objective || "").trim();
  const taskProcess = Array.isArray(activeTask?.process)
    ? (activeTask?.process as string[]).join("；")
    : String(activeTask?.process || "").trim();

  // NPC 卡 / 全局背景
  // 默认（没有任何一组值生效）时与改动前逐字一致：全部 NPC、卡片文本不截断。
  const npcList = collectTaskNpcList(world, state);
  const playTipNpcList = playTipValuesActive && playTipNpcCount != null
    ? npcList.slice(0, Math.max(0, playTipNpcCount))
    : npcList;
  const npcCards = playTipNpcList.length
    ? playTipNpcList.map(n => {
      const card = String(n.card || "");
      const text = playTipValuesActive ? card.slice(0, playTipNpcCardChars) : card;
      return `- ${n.name}（${n.roleType || "npc"}）：${text}`;
    }).join("\n")
    : "（无可用 NPC）";

  // 全局背景：优先 globalBackground，回退 intro / background
  // world 直接从数据库加载（loadSessionWorld），settings 可能是字符串或对象
  const w = (world || {}) as Record<string, any>;
  const wSettings = typeof w.settings === "string" ? parseJsonSafe(w.settings, {}) : (w.settings || {});
  const globalBackground = String(
    wSettings.globalBackground || w.globalBackground || w.intro || w.background || ""
  ).trim();

  // 玩家身份卡
  const player = (state.player || {}) as Record<string, any>;
  const playerCard = player.parameterCardJson
    ? JSON.stringify(player.parameterCardJson).slice(0, 800)
    : `${String(player.name || "用户")}（${String(player.description || "").slice(0, 200)}）`;
  const playerHandle = `@${String(player.name || "故事角色")}`;

  const { generatePlayerTips } = await import("@/modules/game-runtime/agents/playTip/PlayTipAgent");
  // 动态背景：直接从 state.memorySummary 读取（与 buildDynamicWorldBackground 同源）
  const dynamicGlobalBackground = String(state.memorySummary || "").trim() || undefined;
  // ★ 世界书注入
  let worldKnowledgeTip = "";
  const wId = Number(sessionRow.worldId || 0);
  if (wId) {
    try {
      const scanText = [dialogueText].filter(Boolean).join("\n");
      const wbRows = await db("t_worldBook").where({ worldId: wId }).select("*");
      const wbEntries = normalizeWorldBookOutput(wbRows);
      worldKnowledgeTip = buildWorldKnowledgeText(wbEntries, scanText, playTipWorldBookBudget, "play_tip");
      // ★ 按字数硬上限裁剪：世界书里的「常驻条目」会绕过 token 预算直接注入，
      //   只调预算压不下去，所以这里再按「世界书注入预算（字）」做一次硬裁剪。
      if (playTipWorldBookBudgetExplicit && playTipWorldBookBudget > 0) {
        worldKnowledgeTip = worldKnowledgeTip.slice(0, playTipWorldBookBudget);
      }
    } catch (e) {
      console.warn("[play_tip] 世界书加载失败", e);
    }
  }
  const result = await generatePlayerTips({
    userId: currentUserId,
    worldName: String(w.name || "未命名世界"),
    chapterTitle: String(chapter?.title || state.chapterTitle || "未命名章节"),
    globalBackground,
    dynamicGlobalBackground,
    taskTitle: taskTitle || undefined,
    taskObjective: taskObjective || undefined,
    taskProcess: taskProcess || undefined,
    npcCards,
    recentDialogue: dialogueText,
    playerCard,
    playerHandle,
    worldKnowledge: worldKnowledgeTip,
    // ★ 极速模式：play_tip 走「快速角色发言」模型槽位（未绑定时自动回退编排师槽位）。
    modelKey: playTipResolved.fastEnabled ? "storyFastSpeakerModel" : undefined,
    modelFallbackKey: "storyOrchestratorModel",
    // ★ 极速模式：play_tip 的接口超时走本模块自己填的那组值。
    timeoutSeconds: playTipResolved.timeoutSeconds,
  }, options);

  return result;
}

/**
 * 生成编排选项（剧情/任务编排选项生成器）
 * 每次点击 orchestrate-tio-fab 调用一次，refresh=true 为"换一换"。
 */
export async function generateOrchestrateOptionsForSession(
  sessionIdInput: string,
  refresh: boolean,
): Promise<{ options: Array<{ role: string; motive: string }>; source: "ai" | "fallback" | "ai_padded" }> {
  const sessionId = String(sessionIdInput || "").trim();
  if (!sessionId) {
    throw new SessionServiceError(400, "sessionId 不能为空");
  }

  const db = getGameDb();
  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) {
    throw new SessionServiceError(404, "会话不存在");
  }
  const currentUserId = getCurrentUserId(0);
  if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
    throw new SessionServiceError(403, "无权访问该会话");
  }

  const currentChapterId = Number(sessionRow.chapterId || 0) || null;
  const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), Number(sessionRow.worldPublishId || 0));
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const state = normalizeSessionState(
    sessionRow.stateJson,
    Number(sessionRow.worldId || 0),
    currentChapterId,
    rolePair,
    world,
  );
  // ★ BUG 修复：session.worldPublishId=NULL 时 loadPublishedChapter 因前置检查直接 return null。
  //   此时回退查草稿表（按 worldId+id 锁定，避免跨世界）。
  //   storyInfo.ts:162 已有同等 fallback，主编排路径之前漏了。
  const chapter = currentChapterId
    ? (await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), currentChapterId, db))
      ?? normalizeChapterOutput(await db("t_storyChapter").where({ id: currentChapterId, worldId: Number(sessionRow.worldId || 0) }).first())
    : null;

  const rawRecentMessages = await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(10);
  const recentMessages = buildRecentMessages(rawRecentMessages, state);
  const dialogueText = recentMessages
    .map(m => `${m.role || "?"}：${String((m as any).content || "").slice(0, 80)}`)
    .join("\n");
  const latestPlayerMessage = [...recentMessages].reverse().find((m) => String((m as any).roleType || "") === "player");

  // 当前任务（如有）→ 决定走任务版还是剧情版
  const vars = (state.vars || {}) as Record<string, any>;
  const activeTask = vars.activeFreeTask as Record<string, any> | null;
  const taskObjective = String(activeTask?.objective || "").trim();
  const taskProcess = Array.isArray(activeTask?.process)
    ? (activeTask?.process as string[]).join("；")
    : String(activeTask?.process || "").trim();
  const taskMode = Boolean(taskObjective);

  // 角色列表
  const npcList = collectTaskNpcList(world, state);
  const rolesText = npcList.length
    ? npcList.map(n => `- ${n.name}（${n.roleType || "npc"}）：${String(n.card || "").slice(0, 200)}`).join("\n")
    : "（无可用角色）";

  // 全局背景
  const w = (world || {}) as Record<string, any>;
  const wSettings = typeof w.settings === "string" ? parseJsonSafe(w.settings, {}) : (w.settings || {});
  const globalBackground = String(
    wSettings.globalBackground || w.globalBackground || w.intro || w.background || ""
  ).trim();
  const dynamicGlobalBackground = String(state.dynamicWorldGlobalBackground || state.memorySummary || "").trim() || undefined;

  // current_event 摘要
  const currentEvent = (state.currentEvent || {}) as Record<string, any>;
  const currentEventText = [
    currentEvent.index != null ? `index:${currentEvent.index}` : "",
    `status:${currentEvent.status || "active"}`,
    `summary:${currentEvent.summary || "当前事件未命名"}`,
    Array.isArray(currentEvent.facts) && currentEvent.facts.length ? `facts:${currentEvent.facts.join("；")}` : "",
  ].filter(Boolean).join("\n");

  // ★ 世界书注入
  let worldKnowledge = "";
  const worldId = Number(sessionRow.worldId || 0);
  if (worldId) {
    try {
      const scanText = [latestPlayerMessage ? String((latestPlayerMessage as any).content || "") : "", dialogueText].filter(Boolean).join("\n");
      const wbRows = await db("t_worldBook").where({ worldId }).select("*");
      const wbEntries = normalizeWorldBookOutput(wbRows);
      worldKnowledge = buildWorldKnowledgeText(wbEntries, scanText, GLOBAL_WORLD_BOOK_TOKEN_BUDGET, "orchestrate_options");
    } catch (e) {
      console.warn("[orchestrate_options] 世界书加载失败", e);
    }
  }

  const { generateOrchestrateOptions } = await import("@/modules/game-runtime/agents/orchestrateOptions/OrchestrateOptionsAgent");
  const result = await generateOrchestrateOptions({
    userId: currentUserId,
    taskMode,
    refresh: Boolean(refresh),
    worldName: String(w.name || "未命名世界"),
    chapterTitle: String(chapter?.title || state.chapterTitle || "未命名章节"),
    globalBackground,
    dynamicGlobalBackground,
    roles: rolesText,
    recentDialogue: dialogueText,
    latestPlayerMessage: latestPlayerMessage ? String((latestPlayerMessage as any).content || "") : undefined,
    currentEvent: currentEventText,
    taskObjective: taskObjective || undefined,
    taskProcess: taskProcess || undefined,
    worldKnowledge,
  });

  return { options: result.options, source: result.source };
}

/**
 * 应用编排选项：把 { role, motive } 直接构造成 pending narrative plan，
 * 跳过编排师，前端随后走 /streamlines 调角色发言器生成台词。
 */
export async function applyOrchestrateOptionForSession(
  sessionIdInput: string,
  role: string,
  motive: string,
): Promise<SessionNarrativePlanResult | null> {
  const sessionId = String(sessionIdInput || "").trim();
  const pickedRole = String(role || "").trim();
  const pickedMotive = String(motive || "").trim();
  if (!sessionId) {
    throw new SessionServiceError(400, "sessionId 不能为空");
  }
  if (!pickedRole || !pickedMotive) {
    throw new SessionServiceError(400, "role 和 motive 不能为空");
  }

  return withSessionLock(sessionId, async () => {
    const db = getGameDb();
    const sessionRow = await db("t_gameSession").where({ sessionId }).first();
    if (!sessionRow) {
      throw new SessionServiceError(404, "会话不存在");
    }
    const currentUserId = getCurrentUserId(0);
    if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
      throw new SessionServiceError(403, "无权访问该会话");
    }

    const currentChapterId = Number(sessionRow.chapterId || 0) || null;
    const sessionStatus = String(sessionRow.status || "active");
    const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), Number(sessionRow.worldPublishId || 0));
    const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
    const state = normalizeSessionState(
      sessionRow.stateJson,
      Number(sessionRow.worldId || 0),
      currentChapterId,
      rolePair,
      world,
    );

    // 解析选中角色的类型：narrator / npc（system/general 也归到 npc 走发言器）
    const npcList = collectTaskNpcList(world, state);
    const matched = npcList.find((n) => n.name === pickedRole);
    const narratorName = String(state.narrator?.name || "旁白").trim();
    const roleType: "narrator" | "npc" = (pickedRole === narratorName || pickedRole === "旁白")
      ? "narrator"
      : "npc";

    // 构造 plan：直接指定 role + motive，由 streamlines 调发言器落地台词
    const plan = buildTaskNarrativePlan({
      state,
      role: pickedRole,
      roleType,
      motive: pickedMotive,
      eventType: "on_orchestrated_reply",
      presetContent: null,
      taskMeta: { source: "orchestrate-option", matchedRoleId: matched?.id || "" },
    });

    // 设置 turnState：本轮由选中角色发言，不轮到用户
    setRuntimeTurnState(state, world, {
      canPlayerSpeak: false,
      expectedRoleType: roleType,
      expectedRole: pickedRole,
      lastSpeakerRoleType: String(runtimeTurnStateFromState(state).lastSpeakerRoleType || "player"),
      lastSpeaker: String(runtimeTurnStateFromState(state).lastSpeaker || state.player?.name || "用户"),
    });
    setPendingSessionNarrativePlan(state, plan);

    await db("t_gameSession").where({ sessionId }).update({
      stateJson: toJsonText(state, {}),
      chapterId: currentChapterId,
      status: sessionStatus,
      updateTime: nowTs(),
    });

    return buildPublicSessionPlanResult(plan);
  });
}

export async function continueSessionNarrative(sessionIdInput: string): Promise<ContinueSessionNarrativeResult> {
  const db = getGameDb();
  const now = nowTs();
  const sessionId = String(sessionIdInput || "").trim();
  if (!sessionId) {
    throw new SessionServiceError(400, "sessionId 不能为空");
  }

  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) {
    throw new SessionServiceError(404, "会话不存在");
  }
  const currentUserId = getCurrentUserId(0);
  if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
    throw new SessionServiceError(403, "无权访问该会话");
  }

  const prevChapterId = Number(sessionRow.chapterId || 0) || null;
  const prevStatus = String(sessionRow.status || "active");
  const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), Number(sessionRow.worldPublishId || 0));
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const state = normalizeSessionState(
    sessionRow.stateJson,
    Number(sessionRow.worldId || 0),
    prevChapterId,
    rolePair,
    world,
  );
  if (canPlayerSpeakNow(state, world)) {
    throw new SessionServiceError(409, "当前已轮到用户发言");
  }

  const chapter = prevChapterId
    ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), prevChapterId, db)
    : null;
  if (!chapter) {
    throw new SessionServiceError(400, "当前章节不存在");
  }

  const rawRecentMessages = await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(20);
  const recentMessages = buildRecentMessages(rawRecentMessages, state);
  const requestTrace = {
    requestId: `continue_session_${sessionId}_${nowTs()}_${Math.random().toString(36).slice(2, 8)}`,
    route: "/game/continueSessionNarrative",
    branch: "session_continue",
    sessionId,
    worldId: Number(sessionRow.worldId || 0),
    chapterId: prevChapterId || 0,
    userId: currentUserId,
  };
  logSessionOrchestrationKeyNode("session_continue:accepted", requestTrace, {
    recentMessageCount: recentMessages.length,
  });

  // 续写链没有新的用户输入，章节判定必须等待新台词生成后再执行，因此保留串行流程。
  logSessionOrchestrationKeyNode("session_continue:runNarrativeOrchestrator:start", requestTrace);
  const orchestrator = await runNarrativeOrchestrator({
    userId: currentUserId,
    world,
    chapter,
    state,
    recentMessages,
    playerMessage: "",
    maxRetries: 0,
    allowControlHints: false,
    allowStateDelta: false,
    traceMeta: {
      ...requestTrace,
      planMode: "session_continue",
    },
  });
  logSessionOrchestrationKeyNode("session_continue:runNarrativeOrchestrator:done", requestTrace, {
    role: String(orchestrator.role || ""),
    awaitUser: Boolean(orchestrator.awaitUser),
  });
  const narrativePlan = summarizeNarrativePlan(orchestrator);
  applyNarrativeMemoryHintsToState(state, orchestrator.memoryHints);
  const orchestrated = await advanceNarrativeUntilPlayerTurn({
    userId: currentUserId,
    world,
    chapter,
    state,
    recentMessages,
    playerMessage: "",
    initialResult: orchestrator,
    maxAutoTurns: 1,
  });

  const generatedMessages = await insertSessionNarrativeMessages({
    db,
    sessionId,
    state,
    messages: orchestrated.messages,
    now,
    eventTypeFallback: "on_orchestrated_reply",
  });
  const latestGeneratedMessage = generatedMessages[generatedMessages.length - 1];
  logSessionOrchestrationKeyNode("session_continue:chapter_outcome:start", requestTrace, {
    latestEventType: String(latestGeneratedMessage?.eventType || "on_orchestrated_reply"),
  });
  DebugLogUtil.log("story:memory:storyInfo",`continueSessionNarrative nextChapterId: ${prevChapterId}`);
  const mergedOutcome = await evaluateRuntimeOutcome({
    chapter,
    world,
    state,
    messageContent: String(latestGeneratedMessage?.content || ""),
    eventType: String(latestGeneratedMessage?.eventType || "on_orchestrated_reply"),
    meta: {},
    recentMessages,
    fallbackStatus: prevStatus,
    fallbackChapterId: prevChapterId,
    applyToState: true,
    traceMeta: {
      ...requestTrace,
      judgeMode: "session_continue",
    },
  });
  logSessionOrchestrationKeyNode("session_continue:chapter_outcome:done", requestTrace, {
    outcome: mergedOutcome.outcome,
    nextChapterId: mergedOutcome.nextChapterId,
  });
  let sessionStatus = mergedOutcome.sessionStatus;
  let nextChapterId = mergedOutcome.nextChapterId;
  if (sessionStatus === "chapter_completed" && (!nextChapterId || nextChapterId === prevChapterId)) {
    const resolvedNextChapterId = await resolveNextChapterIdByOrder(db, Number(sessionRow.worldId || 0), prevChapterId, Number(sessionRow.worldPublishId || 0));
    if (resolvedNextChapterId && resolvedNextChapterId !== prevChapterId) {
      nextChapterId = resolvedNextChapterId;
      sessionStatus = "active";
    }
  }
  if (nextChapterId && nextChapterId !== prevChapterId) {
    setPendingSessionChapterId(state, nextChapterId);
    setPendingSessionChapterStart(state, false);
    state.chapterId = prevChapterId;
  } else {
    setPendingSessionChapterId(state, null);
    setPendingSessionChapterStart(state, false);
    state.chapterId = nextChapterId;
  }
  initializeChapterProgressForState(chapter, state);
  syncChapterProgressWithRuntime(chapter, state);
  const stateJson = toJsonText(state, {});
  await db("t_gameSession").where({ sessionId }).update({
    stateJson,
    chapterId: state.chapterId || prevChapterId,
    status: sessionStatus,
    updateTime: now,
  });

  const snapshotResult = await persistSnapshotIfNeeded({
    db,
    sessionId,
    stateJson,
    round: Number(state.round || 0),
    now,
    policy: {
      saveSnapshot: true,
      nextChapterId: state.chapterId || prevChapterId,
      prevChapterId,
      sessionStatus,
      prevStatus,
      round: Number(state.round || 0),
    },
  });

  if (orchestrator.triggerMemoryAgent) {
    const recentMessagesForMemory = await loadIncrementalMessagesForMemory(db, sessionId, state);
    const lastMemoryMessageId = recentMessagesForMemory.reduce((max, item) => {
      const currentId = Number(item?.messageId || 0);
      return Number.isFinite(currentId) && currentId > max ? currentId : max;
    }, 0);
    if (recentMessagesForMemory.length) {
      scheduleSessionMemoryRefresh({
        sessionId,
        userId: currentUserId,
        world,
        chapter,
        state,
        recentMessages: recentMessagesForMemory,
        lastMessageId: lastMemoryMessageId,
      });
    }
  }
  scheduleSessionRoleParameterCardRefresh({
    userId: currentUserId,
    world,
  });
  await persistSessionMessageRevisitData({
    db,
    rows: generatedMessages,
    state,
    chapterId: state.chapterId || prevChapterId,
    status: sessionStatus,
    capturedAt: now,
  });

  const eventView = buildEventView(state);
  return {
    sessionId,
    status: sessionStatus,
    chapterId: Number(state.chapterId || prevChapterId || 0) || null,
    chapter: state.chapterId ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), state.chapterId, db) : null,
    state,
    currentEventDigest: eventView.currentEventDigest,
    eventDigestWindow: eventView.eventDigestWindow,
    eventDigestWindowText: eventView.eventDigestWindowText,
    message: null,
    chapterSwitchMessage: null,
    narrativeMessage: generatedMessages[generatedMessages.length - 1] || null,
    generatedMessages,
    narrativePlan,
    triggered: [],
    taskProgress: [],
    deltas: [],
    snapshotSaved: snapshotResult.snapshotSaved,
    snapshotReason: snapshotResult.snapshotReason,
  };
}

export async function orchestrateSessionTurn(
  sessionIdInput: string,
  options: { interruptSpeech?: boolean } = {},
): Promise<SessionOrchestrationResult> {
  const sessionId = String(sessionIdInput || "").trim();
  if (!sessionId) {
    throw new SessionServiceError(400, "sessionId 不能为空");
  }

  return withSessionLock(sessionId, async () => orchestrateSessionTurnInner(sessionId, options));
}

/**
 * 读取 state.player.parameterCardJson.activeTaskId（orchestration 内联用）
 * MiniGameController 中的同名函数未导出，这里复刻一份以避免循环依赖。
 */
function readActiveTaskIdFromStateOrch(state: any): string | null {
  const card = (state?.player?.parameterCardJson as Record<string, unknown>) || {};
  const id = card?.activeTaskId;
  if (id == null) return null;
  const s = String(id).trim();
  return s ? s : null;
}

async function orchestrateSessionTurnInner(
  sessionId: string,
  options: { interruptSpeech?: boolean } = {},
): Promise<SessionOrchestrationResult> {
  const db = getGameDb();
  console.log("[story:orchestrator:entry] orchestrateSessionTurnInner 被调用", { sessionId, timestamp: new Date().toISOString() });

  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) {
    throw new SessionServiceError(404, "会话不存在");
  }
  const currentUserId = getCurrentUserId(0);
  if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
    throw new SessionServiceError(403, "无权访问该会话");
  }

  const currentChapterId = Number(sessionRow.chapterId || 0) || null;
  const sessionStatus = String(sessionRow.status || "active");
  const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), Number(sessionRow.worldPublishId || 0));
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const state = normalizeSessionState(
    sessionRow.stateJson,
    Number(sessionRow.worldId || 0),
    currentChapterId,
    rolePair,
    world,
  );
  // ★ 插嘴：前端在编排请求上携带 interruptSpeech 标记（用户发言后由前端清除）。
  //   这里直接把"连续未涉及用户发言"计数顶到兜底阈值，本轮编排（内存 state）立即生效，
  //   强制编排师安排用户发言，不再依赖插嘴接口落库（会被编排链的 state 落库覆盖）。
  if (options.interruptSpeech === true) {
    const forcedStreak = markForcePlayerTurnNext(state);
    console.log("[session:interrupt] 编排请求携带插嘴标记，本轮强制安排用户发言", { sessionId, forcedStreak });
  }
  // ★ 编排入口：先同步 currentEvent，让所有 agent / 提示词 / 候选 plan 都看到"未完成的当前事件"
  syncRuntimeCurrentEventFromChapterProgress(state);
  const rawRecentMessages = await db("t_sessionMessage").where({ sessionId }).orderBy("id", "desc").limit(20);
  const recentMessages = buildRecentMessages(rawRecentMessages, state);
  const requestTrace = {
    requestId: `orch_session_${sessionId}_${nowTs()}_${Math.random().toString(36).slice(2, 8)}`,
    route: "/game/orchestration",
    branch: "session",
    sessionId,
    worldId: Number(sessionRow.worldId || 0),
    chapterId: currentChapterId || 0,
    userId: currentUserId,
  };
  logSessionOrchestrationKeyNode("session_request:accepted", requestTrace, {
    recentMessageCount: recentMessages.length,
  });
  // ★ 世界时钟推进（P1-a）：仅自由模式 + 本轮真产生叙事时推进 tick。
  // 前端发 orchestrate:false -> addMessage 早返回 -> 真正编排走本函数，
  // 所以前一段在 addMessage 内联编排里写的推进代码是死代码（从未执行）。
  // 这里是唯一真正会被前端 /game/orchestration 命中的推进点。
  // narrativeProducedThisTurn: 仅当本轮真跑了编排/任务开场/章节开场时为 true；
  // 早返回（pendingNarrativePlan 残留、canPlayerSpeakNow、空 plan）传 false，不推进。
  // chapterForClock 由调用方传入（finalizeOrchestrationResult 传 activeChapter），
  // 避免直接闭包外层 chapter（它在下方才赋值，pendingChapterId 早返回路径会触发 TDZ）。
  const applyWorldClockForTurn = (narrativeProducedThisTurn: boolean, resultPlan: any, chapterForClock: any): void => {
    const isFreeMode = isFreeChapterRuntimeMode(chapterForClock);
    if (!isFreeMode || !narrativeProducedThisTurn) {
      DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] turn skip", JSON.stringify({
        isFreeMode,
        narrativeProducedThisTurn,
        reason: !isFreeMode ? "not free mode" : "no narrative produced this turn",
      }));
      return;
    }
    const timeMode = readTimeMode(state);
    const clockBefore = readWorldClock(state);
    DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] enter", JSON.stringify({
      isFreeMode,
      timeMode,
      clockBefore,
      eventIndex: readChapterProgressState(state)?.eventIndex,
    }));
    if (timeMode === "realtime") {
      // 现实同步：不落库，前端用服务器时间本地算
      DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] skip: realtime mode", JSON.stringify({ clockBefore }));
    } else if (timeMode === "narrative") {
      // 剧情推动：三层判定，按优先级从高到低，命中即停
      // ★ 触发1：用户 @旁白: 指令含时间关键词，直接从用户消息解析
      // 注意：recentMessages 是正序（buildRecentMessages 内部 rows.reverse()），
      // 最新消息在数组末尾，不是 [0]。
      const latestUserMsg = recentMessages.length > 0 ? String(recentMessages[recentMessages.length - 1]?.content || "") : "";
      const userMsgMatch = /^@旁白[:：](.+)/.exec(latestUserMsg.trim());
      let jump = 0;
      let weatherOverride: string | null = null;
      let source: string | null = null;

      // ★ 触发2：AI 编排师显式声明 timeAdvance
      if (jump === 0) {
        const explicit = (resultPlan as any)?.timeAdvance;
        const explicitTick = typeof explicit?.tick === "number" && Number.isFinite(explicit.tick) ? explicit.tick : -1;
        const explicitWeather = typeof explicit?.weather === "string" && explicit.weather.trim() ? explicit.weather.trim() : null;
        if (explicitTick !== -1) {
          jump = Math.floor(explicitTick);
          if (explicitWeather) weatherOverride = explicitWeather;
          source = "explicit";
          DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] narrative trigger2(explicit)", JSON.stringify({
            explicitTick,
            explicitWeather,
            jump,
            weatherOverride,
            source,
            motivePreview: String(resultPlan?.motive || "").slice(0, 80),
          }));
        }
        else {
          DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] narrative trigger-1(explicit)", JSON.stringify({
            explicitTick,
            explicitWeather,
            jump,
            weatherOverride,
            source,
            motivePreview: String(resultPlan?.motive || "").slice(0, 80),
          }));
        }
      }
      // ★ 触发3：关键词正则兜底（扫 motive + eventSummary）
      if (jump === 0) {
        const motiveText = String(resultPlan?.motive || "").slice(0, 200);
        const summaryText = String((resultPlan as any)?.eventSummary || "").slice(0, 200);
        const combinedText = `${motiveText}\n${summaryText}`;
        jump = detectNarrativeTimeJump(combinedText);
        if (jump > 0) source = "keyword";
        DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] narrative trigger3(keyword)", JSON.stringify({
          jump,
          source,
          motivePreview: motiveText.slice(0, 80),
        }));
      }
      // 把用户消息里的时间关键词（如"明天"、"后天"）改到最后面
      if (userMsgMatch && jump === 0) {
        const userText = userMsgMatch[1];
        jump = detectNarrativeTimeJump(userText);
        // 尝试从用户消息里解析天气关键词（如"阴天"、"晴天"）
        const weatherKeywords: Array<[RegExp, string]> = [
          [/晴天|晴/i, "晴"],
          [/多云|阴天|阴/i, "阴"],
          [/雨天|下雨|雨/i, "雨"],
          [/雪天|下雪|雪/i, "雪"],
          [/雾天|起雾|雾/i, "雾"],
          [/刮风|大风|风/i, "风"],
        ];
        for (const [regex, w] of weatherKeywords) {
          if (regex.test(userText)) { weatherOverride = w; break; }
        }
        if (jump > 0) source = "user_narrator_cmd";
        DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] narrative trigger1(user_cmd)", JSON.stringify({
          userMsgPreview: userText.slice(0, 80),
          jump,
          weatherOverride,
          source,
        }));
      }

      if (jump > 0) {
        const nextTick = clockBefore.tick + jump;
        const slotIndex = ((nextTick % WORLD_TIME_SLOTS.length) + WORLD_TIME_SLOTS.length) % WORLD_TIME_SLOTS.length;
        const timeOfDay = WORLD_TIME_SLOTS[slotIndex];
        const weather = weatherOverride || getWeatherForSlot(timeOfDay);
        (state as Record<string, any>).vars = (state as any).vars || {};
        (state as any).vars.worldClock = { tick: nextTick, timeOfDay, weather };
        DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] narrative advanced", JSON.stringify({ from: clockBefore, to: { tick: nextTick, timeOfDay, weather }, jump, source }));
      } else {
        DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] narrative no jump", JSON.stringify({ reason: "本轮无时间流逝" }));
      }
    } else if (timeMode === "manual") {
      // 手动模式：worldClock 由前端下拉选择后通过 updateWorldClockMode 写入，后端不自动推进
      DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] skip: manual mode", JSON.stringify({ clockBefore }));
    } else {
      // tick 模式：每轮 +1
      advanceWorldClock(state as any, true);
      const clockAfter = readWorldClock(state);
      DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] tick advanced", JSON.stringify({ from: clockBefore, to: clockAfter }));
    }
    DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] persist before", JSON.stringify({ clockFinal: readWorldClock(state) }));
  };

  const finalizeOrchestrationResult = async (
    result: SessionOrchestrationResultSeed,
    narrativeProducedThisTurn = false,
  ): Promise<SessionOrchestrationResult> => {
    const activeChapter = result.chapterId
      ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), result.chapterId, db)
      : null;
    if (activeChapter) {
      resetSessionChapterRuntimeOnSwitch(
        state,
        Number(activeChapter.id || 0) || null,
        currentChapterId,
        String(activeChapter.title || "").trim(),
      );
      initializeChapterProgressForState(activeChapter, state);
      syncChapterProgressWithRuntime(activeChapter, state);
    }
    const expectedSpeaker = buildSessionExpectedSpeaker(state);
    setPendingSessionNarrativePlan(state, result.plan);
    // ★ 世界时钟推进：在 state 落库前写回 state.vars.worldClock
    // chapterForClock 用 activeChapter（本函数刚按 result.chapterId 加载的完整章节）。
    // 不回退外层 chapter：它在下方才赋值，pendingChapterId 早返回路径会触发 TDZ。
    // activeChapter 为 null（无章节）时 isFreeChapterRuntimeMode(null)=false，自然不推进。
    DebugLogUtil.log("story:orchestrator:runtime", "[worldClock] applyWorldClockForTurn", JSON.stringify({
            plan:result.plan
    }));
    applyWorldClockForTurn(narrativeProducedThisTurn, result.plan, activeChapter);
    // ★ 事件链 v2：编排视图兜底写入。
    //   正常编排落地时由 applyOrchestratorResultToState 写入；
    //   但「等待用户输入」「切章等待」「pendingNarrativePlan 直返」这些早返回路径
    //   不会经过那里，面板就会显示空编排。
    //   finalizeOrchestrationResult 是本轮所有返回路径的汇合点，这里按最终 plan 补齐，
    //   但保留并发仲裁层已经写好的 arbitrationReason / outcome。
    //
    // ★ 修复：plan 为 null 时不能把上一轮真实编排覆盖成空。
    //   小游戏让位分支（pendingPlan 缺失）会走到这里，plan=null，
    //   原实现会写入 {planSource:"",role:"",roleType:"",motive:""}，
    //   把上一轮已经写好的编排内容整个清空，面板于是显示"本轮未产生编排"。
    //   writeOrchestrationViewToState 现在对"整份为空"的写入直接放弃（保留上一轮）。
    writeOrchestrationViewToState(state, {
      planSource: String((result.plan as any)?.planSource || (result.plan as any)?.source || ""),
      role: String((result.plan as any)?.role || ""),
      roleType: String((result.plan as any)?.roleType || ""),
      motive: String((result.plan as any)?.motive || ""),
    });
    await db("t_gameSession").where({ sessionId }).update({
      stateJson: toJsonText(state, {}),
      chapterId: result.chapterId,
      status: result.status,
      updateTime: nowTs(),
    });
    const eventView = buildEventView(state);
    return {
      ...result,
      expectedRole: expectedSpeaker.expectedRole,
      expectedRoleType: expectedSpeaker.expectedRoleType,
      currentEventDigest: eventView.currentEventDigest,
      eventDigestWindow: eventView.eventDigestWindow,
      eventDigestWindowText: eventView.eventDigestWindowText,
      command: result.command || null,
      plan: buildPublicSessionPlanResult(result.plan),
    };
  };

  const buildChapterStartPlan = async (chapter: any): Promise<SessionOrchestrationResult> => {
    resetSessionChapterRuntimeOnSwitch(
      state,
      Number(chapter.id || 0) || null,
      currentChapterId,
      String(chapter.title || "").trim(),
    );
    state.chapterId = Number(chapter.id || 0) || null;
    state.chapterTitle = String(chapter.title || "").trim() || String(state.chapterTitle || "").trim();
    const openingMessage = resolveOpeningMessage(world, chapter);
    setPendingSessionChapterId(state, null);
    setPendingSessionChapterStart(state, false);
    setRuntimeTurnState(state, world, {
      canPlayerSpeak: false,
      expectedRoleType: "narrator",
      expectedRole: String(state.narrator?.name || "旁白"),
      lastSpeakerRoleType: String(openingMessage?.roleType || "narrator"),
      lastSpeaker: String(openingMessage?.role || state.narrator?.name || "旁白"),
    });
    if (openingMessage && String(openingMessage.content || "").trim()) {
      return finalizeOrchestrationResult({
        sessionId,
        status: sessionStatus,
        chapterId: Number(chapter.id || 0) || null,
        expectedRole: "",
        expectedRoleType: "",
        plan: buildSessionPlanResult({
          role: String(openingMessage.role || state.narrator?.name || "旁白"),
          roleType: String(openingMessage.roleType || "narrator"),
          motive: "",
          awaitUser: false,
          nextRole: String(state.narrator?.name || "旁白"),
          nextRoleType: "narrator",
          source: "fallback",
          triggerMemoryAgent: false,
          eventType: String(openingMessage.eventType || "on_enter_chapter"),
          presetContent: String(openingMessage.content || ""),
        }),
      }, true);
    }
    const plan = await runNarrativePlan({
      userId: currentUserId,
      world,
      chapter,
      state,
      // 切章启动同样需要保留最近对话窗口，避免编排师完全丢失上一轮真实上下文。
      recentMessages,
      playerMessage: "",
      maxRetries: 0,
      allowControlHints: false,
      allowStateDelta: false,
      traceMeta: {
        ...requestTrace,
        planMode: "chapter_start",
        chapterId: Number(chapter.id || 0),
      },
    });
    const builtPlan = applySessionNarrativePlanToState({
      userId: currentUserId,
      world,
      chapter,
      state,
      // 角色发言器也要看到相同的最近对话，否则会出现编排师与落地台词上下文不一致。
      recentMessages,
      plan,
    });
    return finalizeOrchestrationResult({
      sessionId,
      status: sessionStatus,
      chapterId: Number(chapter.id || 0) || null,
      expectedRole: "",
      expectedRoleType: "",
      plan: builtPlan,
    }, true);
  };

  const pendingChapterId = getPendingSessionChapterId(state);
  const pendingChapterStart = getPendingSessionChapterStart(state);
  if (pendingChapterId && pendingChapterStart) {
    DebugLogUtil.log("story:orchestrator:runtime", "判断为不走到模型。原因：pendingChapterId_with_pendingChapterStart", JSON.stringify({
      sessionId,
      chapterId: currentChapterId,
      pendingChapterId,
      pendingChapterStart,
    }));
    const nextChapter = await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), pendingChapterId, db);
    if (!nextChapter) {
      setPendingSessionChapterId(state, null);
      setPendingSessionChapterStart(state, false);
      return finalizeOrchestrationResult({
        sessionId,
        status: sessionStatus,
        chapterId: currentChapterId,
        expectedRole: "",
        expectedRoleType: "",
        command: null,
        plan: null,
      });
    }
    return buildChapterStartPlan(nextChapter);
  }
  if (pendingChapterId && !pendingChapterStart) {
    DebugLogUtil.log("story:orchestrator:runtime", "判断为不走到模型。原因：pendingChapterId_without_pendingChapterStart", JSON.stringify({
      sessionId,
      chapterId: currentChapterId,
      pendingChapterId,
      pendingChapterStart,
    }));
    const nextChapter = await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), pendingChapterId, db);
    if (!nextChapter) {
      setPendingSessionChapterId(state, null);
      return finalizeOrchestrationResult({
        sessionId,
        status: sessionStatus,
        chapterId: currentChapterId,
        expectedRole: "",
        expectedRoleType: "",
        command: null,
        plan: null,
      });
    }
    // 对外不再暴露 init_chapter 命令，正式切章改由服务端在下一轮编排时自行消化。
    // 这里把 pendingChapterStart 直接切成 true，随后继续走统一的新章节开场编排。
    setPendingSessionChapterStart(state, true);
    return buildChapterStartPlan(nextChapter);
  }

  let chapter = currentChapterId
    ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), currentChapterId, db)
    : null;
  if (!chapter) {
    // 方向2：回退读发布表首章；无 worldPublishId 再回退草稿（兼容旧 session）。
    const wpId = Number(sessionRow.worldPublishId || 0);
    if (wpId > 0) {
      chapter = await loadPublishedFirstChapter(wpId, db);
    } else {
      chapter = normalizeChapterOutput(
        await db("t_storyChapter")
          .where({ worldId: Number(sessionRow.worldId || 0) })
          .orderBy("sort", "asc")
          .orderBy("id", "asc")
          .first(),
      );
    }
  }
  if (!chapter) {
    throw new SessionServiceError(400, "当前章节不存在");
  }

  // 延迟提升：如果存在 heldNarrativePlan（如陪练回合），在前端主动请求编排时提升为 pendingNarrativePlan。
  // 这确保旁白语音有充足时间播完，陪练回合不会和旁白回合打架。
  if (state.heldNarrativePlan && !state.pendingNarrativePlan) {
    DebugLogUtil.log("story:orchestrator:runtime", "heldNarrativePlan promoted to pendingNarrativePlan", JSON.stringify({
      sessionId,
      role: String(state.heldNarrativePlan.role || ""),
      roleType: String(state.heldNarrativePlan.roleType || ""),
    }));
    setPendingSessionNarrativePlan(state, state.heldNarrativePlan as any);
    delete state.heldNarrativePlan;
  }

  const pendingNarrativePlan = getPendingSessionNarrativePlan(state);
  if (pendingNarrativePlan) {
    // 小游戏已退出但 pendingNarrativePlan 残留时，说明是小游戏退出不干净，
    // 需要清除过期的 plan，否则编排会一直被它挡住不走大模型。
    if (!isMiniGameActiveState(state)) {
      DebugLogUtil.log("story:orchestrator:runtime", "清除过期 pendingNarrativePlan，小游戏已不在 active 状态", JSON.stringify({
        sessionId,
        chapterId: Number(chapter?.id || 0),
        planRole: String(pendingNarrativePlan.role || ""),
        planRoleType: String(pendingNarrativePlan.roleType || ""),
        planAwaitUser: Boolean(pendingNarrativePlan.awaitUser),
        planEventType: String(pendingNarrativePlan.eventType || ""),
      }));
      setPendingSessionNarrativePlan(state, null);
      if (state.heldNarrativePlan) {
        delete state.heldNarrativePlan;
      }
    } else {
      // 任务/小游戏 active 中：检查 plan 是否已过期（用户已发新消息）
      const planEventType = String(pendingNarrativePlan.eventType || "");
      const planRoleType = String(pendingNarrativePlan.roleType || "").toLowerCase();
      const isWaitingInputPlan =
        planEventType === "on_waiting_input"
        || (planRoleType === "player" && Boolean(pendingNarrativePlan.awaitUser));
      const latestMsg = recentMessages[recentMessages.length - 1];
      const latestMsgRoleType = String(latestMsg?.roleType || "").toLowerCase();
      const latestMsgEventType = String(latestMsg?.eventType || "");
      const userJustSpoke = latestMsgRoleType === "player" && latestMsgEventType === "on_message";

      if (isWaitingInputPlan && userJustSpoke) {
        // 用户已发新消息 + plan 是"等待输入"
        // → 清除旧 plan，让编排正常走，让旁白回应用户的任务内行动
        console.log("[story:orchestrator:runtime] 清除过期 waiting_input plan（用户已发新消息）", {
          sessionId,
          planEventType,
          planRoleType,
          latestMsgRoleType,
        });
        setPendingSessionNarrativePlan(state, null);
        if (state.heldNarrativePlan) {
          delete state.heldNarrativePlan;
        }
        // 不 return，继续往下走编排
      } else {
        // 小游戏的旁白播报 / 敌人回合都通过 pendingNarrativePlan 进入正式编排链。
        // 这里必须优先返回，避免再跑普通剧情编排把小游戏回合冲掉。
        DebugLogUtil.log("story:orchestrator:runtime", "判断为不走到模型。原因：pendingNarrativePlan_exists", JSON.stringify({
          sessionId,
          chapterId: Number(chapter?.id || 0),
          planRole: String(pendingNarrativePlan.role || ""),
          planRoleType: String(pendingNarrativePlan.roleType || ""),
          planAwaitUser: Boolean(pendingNarrativePlan.awaitUser),
          planEventType: String(pendingNarrativePlan.eventType || ""),
        }));
        return finalizeOrchestrationResult({
          sessionId,
          status: sessionStatus,
          chapterId: Number(chapter.id || 0) || null,
          expectedRole: "",
          expectedRoleType: "",
          command: null,
          plan: pendingNarrativePlan,
        });
      }
    }
  }

  if (!recentMessages.length) {
    DebugLogUtil.log("story:orchestrator:runtime", "判断为不走到模型。原因：no_recentMessages", JSON.stringify({
      sessionId,
      chapterId: Number(chapter?.id || 0),
    }));
    return buildChapterStartPlan(chapter);
  }
  await applySessionPreOrchestrationEventProgress({
    userId: currentUserId,
    world,
    chapter,
    state,
    recentMessages,
    traceMeta: {
      ...requestTrace,
      route: "/game/orchestration",
    },
  });
  // 小游戏/任务活跃时，必须让编排走到 mini-game 判定器（task-mode-plan / fishing-judge 等），
  // 不能因为旧轮次的 canPlayerSpeak=true 就直接 return waiting_input。
  if (isMiniGameActiveState(state)) {
    setRuntimeTurnState(state, world, {
      canPlayerSpeak: false,
      expectedRoleType: "narrator",
      expectedRole: String(state.narrator?.name || "旁白"),
      lastSpeakerRoleType: "player",
      lastSpeaker: String(state.player?.name || "用户"),
    });
    DebugLogUtil.log("story:orchestrator:runtime", "小游戏活跃，锁定 canPlayerSpeak=false，强制进入编排", JSON.stringify({
      sessionId,
      miniGameStatus: ((state.miniGame as any)?.session?.status) || null,
      miniGameType: ((state.miniGame as any)?.session?.game_type) || null,
    }));
    // 不 return，继续往下走编排
  } else if (canPlayerSpeakNow(state, world)) {
    DebugLogUtil.log("story:orchestrator:runtime", "判断为不走到模型。原因：canPlayerSpeakNow", JSON.stringify({
      sessionId,
      chapterId: Number(chapter?.id || 0),
    }));
    return finalizeOrchestrationResult({
      sessionId,
      status: sessionStatus,
      chapterId: Number(chapter.id || 0) || null,
      expectedRole: "",
      expectedRoleType: "",
      command: null,
      plan: buildWaitingForUserSessionPlan(state),
    });
  }

  const latestRecentMessage = recentMessages[recentMessages.length - 1];

  // ★ B: orchestration 阶段意图分析
  // 用户最新发言若被分类为 create_task，直接调用 createTaskFromUserRequest，
  // 跳过编排，把任务接取消息作为本轮 plan 返回。
  if (latestRecentMessage
      && String(latestRecentMessage.roleType || "").toLowerCase() === "player"
      && String(latestRecentMessage.eventType || "") === "on_message"
      && !isMiniGameActiveState(state)
      && readActiveTaskIdFromStateOrch(state) === null) {
    const playerMsg = String(latestRecentMessage.content || "").trim();
    if (playerMsg) {
      const { analyzeIntent, analyzeIntentWithAiFallback } = await import("@/modules/game-runtime/agents/intentAnalyzer");
      // Fast path: 命令命中
      let intentDescription: string | null = null;
      let intentSource: "command" | "ai" = "command";
      let intentConfidence = 1.0;
      const fastIntent = analyzeIntent({
        userId: currentUserId,
        playerMessage: playerMsg,
        chapterTitle: String(chapter?.title || "") || null,
      });
      if (fastIntent && fastIntent.intent === "create_task") {
        intentDescription = String(fastIntent.params?.task_description || "").trim() || null;
      } else if (!fastIntent) {
        // ★ 意图分类时机（默认 userSpeech=用户说话）：编排阶段默认跳过 AI 分类，
        //   同一条消息的意图分类已在用户说话（addMessage）链路跑过；
        //   只有时机为「编排 / 双重」时才在这里跑。# 命令快路径不受影响（上面已执行）。
        const intentTiming = await resolveIntentAnalysisTiming(currentUserId);
        if (intentTiming === "userSpeech") {
          DebugLogUtil.log("story:intent:analysis", "orchestration 阶段跳过 AI 分类（意图分类时机=用户说话）", {
            messagePreview: playerMsg.slice(0, 60),
          });
        } else {
        // Slow path: AI 分类
        console.log("[story:intent:analysis] orchestration 阶段进入 AI 分类", {
          messagePreview: playerMsg.slice(0, 60),
        });
        const aiResult = await analyzeIntentWithAiFallback({
          userId: currentUserId,
          playerMessage: playerMsg,
          recentMessages,
          chapterTitle: String(chapter?.title || "") || null,
        });
        console.log("[story:intent:analysis] orchestration AI 分类结果", {
          intent: aiResult.intent,
          confidence: aiResult.confidence,
          path: aiResult.path,
          reasoning: String(aiResult.reasoning || "").slice(0, 80),
        });
        if (aiResult.intent === "create_task" && aiResult.confidence >= 0.7) {
          const td = (aiResult.params as any)?.task_description;
          intentDescription = td && String(td).trim() ? String(td).trim() : playerMsg;
          intentSource = "ai";
          intentConfidence = aiResult.confidence;
        }
        } // end else（意图分类时机允许编排阶段才跑 AI 分类）
      }

      if (intentDescription) {
        console.log("[story:mini_game:task] orchestration 触发任务创建", {
          source: intentSource,
          confidence: intentConfidence,
          taskDescription: intentDescription.slice(0, 80),
        });
        const { createTaskFromUserRequest } = await import("@/modules/game-runtime/services/FreeChapterTaskService");
        const created = await createTaskFromUserRequest({
          userId: currentUserId,
          world,
          chapter,
          state,
          userRequest: intentDescription,
          recentMessages,
        });
        if (created) {
          console.log("[story:mini_game:task] orchestration 任务创建成功", {
            taskId: created.task_id,
            title: created.title,
            objective: String(created.objective || "").slice(0, 80),
          });
          // 设置 turn 状态：旁白接管，发开场介绍
          setRuntimeTurnState(state, world, {
            canPlayerSpeak: false,
            expectedRoleType: "narrator",
            expectedRole: String(state.narrator?.name || "旁白"),
            lastSpeakerRoleType: "player",
            lastSpeaker: String(latestRecentMessage.role || state.player?.name || "用户"),
          });
          // 持久化 state
          await db("t_gameSession").where({ sessionId }).update({
            stateJson: toJsonText(state, {}),
            chapterId: Number(chapter.id || 0) || currentChapterId,
            status: sessionStatus,
            updateTime: nowTs(),
          });
          // 返回一个开场 plan，让 streamlines 生成旁白介绍任务
          const openingMotive = `任务【${created.title}】已开启。请简要介绍任务目标：${created.objective}。`;
          return finalizeOrchestrationResult({
            sessionId,
            status: sessionStatus,
            chapterId: Number(chapter.id || 0) || null,
            expectedRole: "",
            expectedRoleType: "",
            command: null,
            plan: buildSessionPlanResult({
              role: String(state.narrator?.name || "旁白"),
              roleType: "narrator",
              motive: openingMotive,
              awaitUser: true,
              nextRole: String(state.player?.name || "用户"),
              nextRoleType: "player",
              source: "task_created",
              triggerMemoryAgent: true,
              eventType: "on_mini_game_start",
              presetContent: "",
            }),
          }, true);
        }
      }
    }
  }

  if (isOpeningRuntimeEventType(latestRecentMessage?.eventType)) {
    resetSessionChapterContentProgressForOpening(chapter, state);
    logSessionOrchestrationKeyNode("session_opening:skip_judge", requestTrace, {
      reason: "opening_is_outside_chapter_event_graph",
      resetEventIndex: Number(state.chapterProgress?.eventIndex || state.currentEvent?.index || 0),
    });
    DebugLogUtil.log("story:orchestrator:runtime", "判断为不走到模型。原因：opening_is_outside_chapter_event_graph", JSON.stringify({
      sessionId,
      chapterId: Number(chapter?.id || 0),
    }));
    const plan = await runNarrativePlan({
      userId: currentUserId,
      world,
      chapter,
      state,
      recentMessages,
      playerMessage: "",
      maxRetries: 0,
      allowControlHints: false,
      allowStateDelta: false,
      traceMeta: {
        ...requestTrace,
        chapterId: Number(chapter.id || 0),
        planMode: "after_opening",
      },
    });
    const builtPlan = applySessionNarrativePlanToState({
      userId: currentUserId,
      world,
      chapter,
      state,
      recentMessages,
      plan,
    });
    return finalizeOrchestrationResult({
      sessionId,
      status: sessionStatus,
      chapterId: Number(chapter.id || 0) || null,
      expectedRole: "",
      expectedRoleType: "",
      command: null,
      plan: builtPlan,
    }, true);
  }
  DebugLogUtil.log("story:orchestrator:runtime", "走大模型编排", JSON.stringify({
    sessionId,
    chapterId: Number(chapter?.id || 0),
    recentMessageCount: recentMessages.length,
    latestEventType: String(latestRecentMessage?.eventType || ""),
  }));

  // ★ 任务模式：直接走 4-Agent 编排（Intent → Progress → Director），跳过主线编排
  // Speaker 由 /game/streamlines 调用（任务模式判断在 streamlines 里）
  const taskPlan = await tryBuildTaskModePlan({
    state,
    sessionId,
    userId: currentUserId,
    world,
    chapter,
    recentMessages,
    latestRecentMessage,
  });
  console.log("[story:orchestrator:runtime] tryBuildTaskModePlan 返回", {
    sessionId,
    hasTaskPlan: !!taskPlan,
    taskPlanRole: taskPlan?.role,
    taskPlanRoleType: taskPlan?.roleType,
    taskPlanEventType: taskPlan?.eventType,
    taskPlanSpeakerReason: taskPlan?.speakerRouteReason,
  });
  if (taskPlan) {
    return finalizeOrchestrationResult({
      sessionId,
      status: sessionStatus,
      chapterId: Number(chapter?.id || 0) || null,
      expectedRole: "",
      expectedRoleType: "",
      command: null,
      plan: taskPlan,
    }, true);
  }
  // fallbackChapterId 的意义是什么？-》当章节判定无法确定下一章时的备用值。
  let realNextChapterId = await resolveNextChapterIdByOrder(db, Number(sessionRow.worldId || 0), currentChapterId, Number(sessionRow.worldPublishId || 0));
  let hasPendingEndingGuide = state.__pendingEndingGuide;
  let hasNextChapterId = true;
  if(realNextChapterId==null || realNextChapterId ==0){
    hasNextChapterId =false;
    DebugLogUtil.log("story:orchestrator:chapter_switch","已经没有下一章了");
    DebugLogUtil.log("story:orchestrator:chapter_switch","如果当前章节是自由章节，没有结束条件的不应该有跳过操作啊",hasPendingEndingGuide);
    realNextChapterId =currentChapterId;
  }
  // ★ 小游戏激活时（task 复用小游戏状态机除外），不要走主线 runConcurrentSessionJudgeAndNarrative，
  //   否则会让编排师/角色发言都在小游戏回合里被错误触发。
  //   真要走编排也应只消费 mini-game step 已经写入的 pendingNarrativePlan。
  const miniGameType = String(((state.miniGame as any)?.session?.game_type) || "");
  if (isMiniGameActiveState(state as any) && miniGameType !== "task") {
    const pendingPlan = getPendingSessionNarrativePlan(state);
    DebugLogUtil.log("story:orchestrator:runtime", "小游戏激活（非 task），让位给小游戏自身的 plan", JSON.stringify({
      sessionId,
      miniGameType,
      hasPendingPlan: !!pendingPlan,
    }));
    // ★ 事件链 v2：小游戏让位时若没有 pendingPlan，plan 会是 null。
    //   finalizeOrchestrationResult 的兜底写入会因此拿到空 plan，
    //   这里先显式把小游戏这一轮的编排写进视图，避免面板被空值覆盖。
    if (!pendingPlan) {
      const miniGameNarration = String(
        ((state.miniGame as any)?.ui?.narration)
        || ((state.miniGame as any)?.session?.public_state?.plugin_response)
        || "",
      ).trim();
      writeOrchestrationViewToState(state, {
        planSource: "mini_game",
        role: String(state.narrator?.name || "旁白"),
        roleType: "narrator",
        motive: miniGameNarration || "小游戏进行中，由旁白播报当前局面。",
      });
    }
    return finalizeOrchestrationResult({
      sessionId,
      status: sessionStatus,
      chapterId: Number(chapter.id || 0) || null,
      expectedRole: "",
      expectedRoleType: "",
      command: null,
      plan: pendingPlan ? buildSessionPlanResult(pendingPlan) : null,
    });
  }

  const arbitration = await runConcurrentSessionJudgeAndNarrative({
    userId: currentUserId,
    world,
    chapter,
    state,
    recentMessages,
    latestRecentMessage,
    sessionStatus,
    fallbackChapterId: realNextChapterId || null,
    // ★ 章节判定交给 /game/orchestration，addMessage 内不再调 MiniMax
    skipChapterJudgeAi: true,
    traceMeta: {
      ...requestTrace,
      chapterId: Number(chapter.id || 0),
    },
  });

  if(!hasNextChapterId){
    DebugLogUtil.log("story:orchestrator:chapter_switch","如果当前章节是自由章节，没有结束条件的不应该有判定为success啊",{arbitration:arbitration});
  }
  const mergedOutcome = arbitration.mergedOutcome;
  const plan = arbitration.plan;

  let nextStatus = mergedOutcome.sessionStatus;
  let nextChapterId = mergedOutcome.nextChapterId;

  let sesionChapterId = currentChapterId;
  let nextChapter = chapter;
  // realSessionStatus： active，chapter_completed,failed
  let realSessionStatus = sessionStatus;
  DebugLogUtil.log("story:orchestrator:chapter_switch"," 编排结果章节判定", {
    sessionId,
    outcome: mergedOutcome.outcome,
    sessionStatus: mergedOutcome.sessionStatus,
    nextChapterId_fromJudge: nextChapterId,
    currentChapterId:currentChapterId,
    nextChapterId: nextChapterId,
    realNextChapterId:realNextChapterId
  });
  // 如果ai 判断为 chapter_completed，则不直接改 sessionStatus，要走尝试切换章节的流程
  if(nextStatus !="chapter_completed"){
    realSessionStatus =nextStatus;
  }
  /**
   * 如果编排结果是 success 或者章节状态是 chapter_completed，则尝试切换章节
   */
  if (mergedOutcome.outcome === "success" || ( nextStatus ==="chapter_completed")) {
    if (mergedOutcome.outcome != "success" && nextStatus ==="chapter_completed") {
      DebugLogUtil.log("story:orchestrator:chapter_switch"," 编排结果章节判定 outcome nextStatus 不一致：", {outcome: mergedOutcome.outcome,nextStatus:nextStatus});
    }
    DebugLogUtil.log("story:orchestrator:chapter_switch"," 编排结果章节判定 outcome", {outcome: mergedOutcome.outcome});
    DebugLogUtil.log("story:orchestrator:chapter_switch"," 编排结果章节判定 outcome resolvedNextChapterId being");
    let resolvedNextChapterId =realNextChapterId;
    try {
       DebugLogUtil.log("story:orchestrator:chapter_switch"," try catch ing resolvedNextChapterId");
       resolvedNextChapterId = Number(mergedOutcome.nextChapterId || 0)
          || await resolveNextChapterIdByOrder(db, Number(sessionRow.worldId || 0), Number(chapter.id || 0), Number(sessionRow.worldPublishId || 0));
    } catch (e) {
      console.error(e)
    }
    DebugLogUtil.log("story:orchestrator:chapter_switch"," try catched resolvedNextChapterId");

    DebugLogUtil.log("story:orchestrator:chapter_switch"," 编排结果章节判定resolvedNextChapterId", {resolvedNextChapterId: resolvedNextChapterId});
    if (resolvedNextChapterId && resolvedNextChapterId !== Number(chapter.id || 0)) {
      let resolvedNextChapter = await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), resolvedNextChapterId, db);
      DebugLogUtil.log("story:orchestrator:chapter_switch"," 编排结果章节判定 resolvedNextChapter (发布表)", {resolvedNextChapter: resolvedNextChapter});
      // ★ BUG 修复：发布表查不到时，尝试从草稿表加载。
      //   本地调试/未发布世界 sessionRow.worldPublishId=0，loadPublishedChapter 直接返回 null，
      //   导致章节切换失败 → plan 为空 → orchestration_failed。
      //   草稿表也查不到时（章节真不存在），才落到编排错误分支。
      if (!resolvedNextChapter && resolvedNextChapterId) {
        const draftChapter = await db("t_storyChapter")
          .where({ id: resolvedNextChapterId, worldId: Number(sessionRow.worldId || 0) })
          .first();
        resolvedNextChapter = draftChapter || null;
        DebugLogUtil.log("story:orchestrator:chapter_switch"," 编排结果章节判定 resolvedNextChapter (草稿表)", {found: resolvedNextChapter !== null});
      }
      if (resolvedNextChapter) {
          if (String(plan?.role || "").trim()) {
            setPendingSessionChapterId(state, resolvedNextChapterId);
            // 当前章的收尾台词还要先落库展示，下一章启动标记延后到下一轮 orchestration 自动消费。
            setPendingSessionChapterStart(state, false);
          }
          nextChapter = chapter;
          nextChapterId = resolvedNextChapterId;  // ← 设置为真正的下一章 ID
          sesionChapterId = nextChapterId;
          realSessionStatus =nextStatus;

          DebugLogUtil.log("story:orchestrator:chapter_switch"," finalizeOrchestrationResult nextChapterId:", {
          nextChapterId: nextChapterId,realNextChapterId:realNextChapterId,realSessionStatus:realSessionStatus
          });
          return finalizeOrchestrationResult({
            sessionId,
            status: "active",  // ← 切换章节后状态改为 active
            chapterId: nextChapterId,  // 真正的下一章 ID
            expectedRole: "",
            expectedRoleType: "",
            plan,
          }, true);
        }
      }
  }
  const eventView = buildEventView(state);
  DebugLogUtil.log("story:orchestrator:chapter_switch"," SessionOrchestrationResult chapterId:", {
     chapterId: nextChapterId,
     oldChapterId:currentChapterId,
    sesionChapterId:sesionChapterId,
    sessionStatus:realSessionStatus,
    nextStatus:nextStatus,
    nextChapter:nextChapterId
  });
  const result: SessionOrchestrationResult = {
    sessionId,
    status: realSessionStatus,
    chapterId: sesionChapterId,
    expectedRole: "",
    expectedRoleType: "",
    command: null,
    currentEventDigest: eventView.currentEventDigest,
    eventDigestWindow: eventView.eventDigestWindow,
    eventDigestWindowText: eventView.eventDigestWindowText,
    plan,
    // ★ 编排错误判定：plan 实质为空且当前没有正在进行的"切下一章"流程时，视为编排失败。
    //   - outcome=continue + 空 plan：本应产出叙事却没产出 → 失败。
    //   - outcome=success + 空 plan + 无 pendingChapterId：章节判定为成功但既没生成收尾台词，
    //     也没切到下一章（卡死态）→ 失败，让前端提示重新编排。
    //   - 合法不标错：success 且已 setPendingSessionChapterId（下一轮会自动开场，本轮空是正常的）；
    //     failed（会话已结束，前端走 endDialog，不需要重试编排）。
    //   注意：success 的切章早返回路径（plan.role 非空）在上方 finalizeOrchestrationResult 已提前 return，
    //   能落到这里且 pendingChapterId 为空，说明确实是没产出任何内容的卡死态。
    orchestrationError:
      (isSessionPlanEffectivelyEmpty(plan)
        && !getPendingSessionChapterId(state)
        && mergedOutcome.outcome !== "failed")
        ? "orchestration_failed"
        : null,
  };
  return finalizeOrchestrationResult(result, true);
}

/**
 * 显式初始化正式会话的下一章节运行态。
 *
 * 用途：
 * - 章节结束后不再在 `/orchestration` 里偷偷切章；
 * - 前端必须先调用 `/initchapter`，把下一章事件图、turnState、pending 标记都准备好；
 * - 随后再次调用 `/orchestration`，才会真正生成下一章的开场编排。
 */
export async function initSessionChapter(sessionIdInput: string, chapterIdInput?: number | null): Promise<InitSessionChapterResult> {
  const db = getGameDb();
  const sessionId = String(sessionIdInput || "").trim();
  if (!sessionId) {
    throw new SessionServiceError(400, "sessionId 不能为空");
  }

  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) {
    throw new SessionServiceError(404, "会话不存在");
  }
  const currentUserId = getCurrentUserId(0);
  if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
    throw new SessionServiceError(403, "无权访问该会话");
  }

  const prevChapterId = Number(sessionRow.chapterId || 0) || null;
  const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), Number(sessionRow.worldPublishId || 0));
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const state = normalizeSessionState(
    sessionRow.stateJson,
    Number(sessionRow.worldId || 0),
    prevChapterId,
    rolePair,
    world,
  );

  const explicitChapterId = Number(chapterIdInput || 0) || null;
  const pendingChapterId = getPendingSessionChapterId(state);
  const targetChapterId = explicitChapterId || pendingChapterId;
  if (!targetChapterId) {
    throw new SessionServiceError(409, "当前没有待初始化的下一章节");
  }

  const chapter = await loadPublishedChapter(
    Number(sessionRow.worldPublishId || 0),
    targetChapterId,
    db,
  ) ?? normalizeChapterOutput(
    // 回退草稿（兼容旧 session 无 worldPublishId）
    await db("t_storyChapter").where({ id: targetChapterId, worldId: Number(sessionRow.worldId || 0) }).first(),
  );
  if (!chapter) {
    throw new SessionServiceError(404, "目标章节不存在");
  }

  resetSessionChapterRuntimeOnSwitch(
    state,
    Number(chapter.id || 0) || null,
    prevChapterId,
    String(chapter.title || "").trim(),
  );
  state.chapterId = Number(chapter.id || 0) || null;
  state.chapterTitle = String(chapter.title || "").trim() || String(state.chapterTitle || "").trim();
  setPendingSessionChapterId(state, Number(chapter.id || 0) || null);
  setPendingSessionChapterStart(state, true);
  setPendingSessionNarrativePlan(state, null);
  initializeChapterProgressForState(chapter, state);
  syncChapterProgressWithRuntime(chapter, state);
  setRuntimeTurnState(state, world, {
    canPlayerSpeak: false,
    expectedRoleType: "narrator",
    expectedRole: String(state.narrator?.name || "旁白"),
    lastSpeakerRoleType: String(state.turnState?.lastSpeakerRoleType || "narrator"),
    lastSpeaker: String(state.turnState?.lastSpeaker || state.narrator?.name || "旁白"),
  });

  const stateJson = toJsonText(state, {});
  await db("t_gameSession").where({ sessionId }).update({
    stateJson,
    chapterId: Number(chapter.id || 0) || null,
    status: String(sessionRow.status || "active").trim() || "active",
    updateTime: nowTs(),
  });

  const eventView = buildEventView(state);
  return {
    sessionId,
    status: String(sessionRow.status || "active").trim() || "active",
    worldId: Number(sessionRow.worldId || 0),
    chapterId: Number(chapter.id || 0) || null,
    chapterTitle: String(chapter.title || ""),
    state,
    chapter,
    currentEventDigest: eventView.currentEventDigest,
    eventDigestWindow: eventView.eventDigestWindow,
    eventDigestWindowText: eventView.eventDigestWindowText,
  };
}

export async function commitSessionNarrativeTurn(input: CommitSessionNarrativeTurnInput): Promise<AddSessionMessageResult> {
  const sessionId = String(input.sessionId || "").trim();
  if (!sessionId) {
    throw new SessionServiceError(400, "sessionId 不能为空");
  }
  return withSessionLock(sessionId, async () => commitSessionNarrativeTurnInner(input));
}

async function commitSessionNarrativeTurnInner(input: CommitSessionNarrativeTurnInput): Promise<AddSessionMessageResult> {
  const db = getGameDb();
  const now = nowTs();
  const sessionId = String(input.sessionId || "").trim();
  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) {
    throw new SessionServiceError(404, "会话不存在");
  }
  const currentUserId = getCurrentUserId(0);
  if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
    throw new SessionServiceError(403, "无权访问该会话");
  }
  const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), Number(sessionRow.worldPublishId || 0));
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const prevChapterId = Number(sessionRow.chapterId || 0) || null;
  const prevStatus = String(sessionRow.status || "active");
  // 正式会话的运行态必须以服务端已落库 stateJson 为准。
  //
  // 用途：
  // - `/orchestration` 已经先把 pendingNarrativePlan / turnState 写回数据库；
  // - 前端在流式台词结束后再调用 `/commitNarrativeTurn` 时，手里的本地 state 可能还是旧快照；
  // - 如果这里继续优先信 input.state，会把刚写好的服务端 turnState 覆盖回旧值，出现
  //   "画面已经显示旁白，但输入框仍提示等待上一位角色继续发言"的卡死现象。
  const state = normalizeSessionState(
    sessionRow.stateJson,
    Number(sessionRow.worldId || 0),
    prevChapterId,
    rolePair,
    world,
  );
  const pendingPlan = getPendingSessionNarrativePlan(state);
  let nextChapterId = Number(input.chapterId || prevChapterId || 0) || null;
  let sessionStatus = String(input.status || prevStatus || "active").trim() || "active";
  const createTime = Number(input.createTime || now) || now;
  const committedEventType = String(input.eventType || pendingPlan?.eventType || "on_orchestrated_reply").trim() || "on_orchestrated_reply";
  const insertedRows = await insertSessionNarrativeMessages({
    db,
    sessionId,
    state,
    messages: [{
      role: String(input.role || pendingPlan?.role || state.narrator?.name || "旁白"),
      roleType: String(input.roleType || pendingPlan?.roleType || "narrator"),
      eventType: committedEventType,
      content: String(input.content || ""),
      createTime,
    }],
    now: createTime,
    eventTypeFallback: committedEventType,
  });
  setPendingSessionNarrativePlan(state, null);
  // 延迟提升：如果 pendingPlan 有 nextNarrativePlan（如陪练回合），
  // 不立即提升为 pendingNarrativePlan，而是存入 heldNarrativePlan。
  // 这样旁白语音有充足时间播完，等前端下次请求编排时再提升。
  if (pendingPlan?.nextNarrativePlan) {
    state.heldNarrativePlan = pendingPlan.nextNarrativePlan;
    DebugLogUtil.log("story:next_plan:stats", "nextNarrativePlan held (delayed promotion)", {
      role: (pendingPlan.nextNarrativePlan as any)?.role,
      roleType: (pendingPlan.nextNarrativePlan as any)?.roleType,
    });
    // 打上陪练回合的 log tag
    const heldRoleType = String((pendingPlan.nextNarrativePlan as any)?.roleType || "");
    if (heldRoleType && !["narrator", "player", "narrator_person"].includes(heldRoleType)) {
      miniGameStateManager.logMiniGameTurn("mentor_turn", {
        gameType: miniGameStateManager.getMiniGameStateInfo(state).gameType,
        displayName: miniGameStateManager.getMiniGameStateInfo(state).displayName,
        phase: miniGameStateManager.getMiniGameStateInfo(state).phase,
        eventType: String((pendingPlan.nextNarrativePlan as any)?.eventType || ""),
      });
    }
  }
  const chapter = nextChapterId
    ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), nextChapterId, db)
    : null;
  if (chapter) {
    const latestGeneratedMessage = insertedRows[insertedRows.length - 1];
    const latestEventType = String(latestGeneratedMessage?.eventType || committedEventType).trim();
    const isOpeningCommit = isOpeningRuntimeEventType(latestEventType);
    // 开场白属于章节外的入场台词，只能落库展示，不能触发章节事件完成、切换或同步推进。
    if (isOpeningCommit) {
      resetSessionChapterContentProgressForOpening(chapter, state);
    } else {
      DebugLogUtil.log("story:memory:storyInfo",`commitSessionNarrativeTurnInner nextChapterId: ${prevChapterId}`);
      const mergedOutcome = await evaluateRuntimeOutcome({
        chapter,
        world,
        state,
        messageContent: String(latestGeneratedMessage?.content || input.content || ""),
        eventType: latestEventType || committedEventType,
        meta: {},
        recentMessages: insertedRows.map((item) => ({
          role: String(item.role || ""),
          roleType: String(item.roleType || ""),
          eventType: String(item.eventType || ""),
          content: String(item.content || ""),
          createTime: Number(item.createTime || 0),
        })),
        fallbackStatus: sessionStatus,
        fallbackChapterId: nextChapterId,
        applyToState: true,
      });
      sessionStatus = mergedOutcome.sessionStatus;
      nextChapterId = mergedOutcome.nextChapterId;
      const outcome = mergedOutcome.outcome;
      // [story:chapter_ending_check:stats] current_chapter
      DebugLogUtil.logCurrentChapter("story:chapter_ending_check:stats", chapter);
      DebugLogUtil.log("story:chapter_ending_check:stats", `sessionStatus: ${sessionStatus}`);
      DebugLogUtil.log("story:chapter_ending_check:stats", `outcome: ${outcome}`);
      DebugLogUtil.log("story:chapter_ending_check:stats", `nextChapterId: ${nextChapterId}`);
      if (sessionStatus === "chapter_completed" && (!nextChapterId || nextChapterId === prevChapterId)) {
        const resolvedNextChapterId = await resolveNextChapterIdByOrder(db, Number(sessionRow.worldId || 0), prevChapterId, Number(sessionRow.worldPublishId || 0));
        if (resolvedNextChapterId && resolvedNextChapterId !== prevChapterId) {
          nextChapterId = resolvedNextChapterId;
          sessionStatus = "active";
        }
      }
      if (nextChapterId && nextChapterId !== prevChapterId) {
        setPendingSessionChapterId(state, nextChapterId);
        setPendingSessionChapterStart(state, false);
        state.chapterId = prevChapterId;
      } else {
        setPendingSessionChapterId(state, null);
        setPendingSessionChapterStart(state, false);
        state.chapterId = nextChapterId;
      }
      initializeChapterProgressForState(chapter, state);
      syncChapterProgressWithRuntime(chapter, state);
    }
  }

  const committedRole = String(input.role || pendingPlan?.role || state.narrator?.name || "旁白");
  const committedRoleType = String(input.roleType || pendingPlan?.roleType || "narrator");
  const hasPendingChapterSwitch = Boolean(
    Number((state as any)?.pendingChapterId || 0) > 0
    && Number((state as any)?.pendingChapterId || 0) !== Number(prevChapterId || 0),
  );
  const isOpeningCommit = isOpeningRuntimeEventType(committedEventType);

  // 台词真正落库后，要立刻把 session turnState 推进到"这句之后"的状态。
  //
  // 用途：
  // - orchestration 只负责预编排，不代表这一句已经真正提交；
  // - 如果 commit 后不显式推进 turnState，storyInfo / listSession 仍可能读到旧 expectedRole；
  // - 前端就会继续显示"等待上一位角色发言"，直到回溯或刷新才恢复。
  const heldPlan = state.heldNarrativePlan
    ? buildSessionPlanResult(state.heldNarrativePlan as any)
    : null;
  if (hasPendingChapterSwitch || isOpeningCommit) {
    setRuntimeTurnState(state, world, {
      canPlayerSpeak: false,
      expectedRoleType: "narrator",
      expectedRole: String(state.narrator?.name || "旁白"),
      lastSpeakerRoleType: committedRoleType,
      lastSpeaker: committedRole,
    });
  } else if (heldPlan) {
    // 有 heldNarrativePlan（如陪练回合），turnState 指向下一轮编排，
    // 但不立即暴露 pendingNarrativePlan，等前端下次请求编排时提升。
    applyPlanTurnStateToSessionState(state, world, heldPlan);
  } else if (pendingPlan?.awaitUser) {
    allowPlayerTurn(state, world, committedRoleType, committedRole);
  } else {
    setRuntimeTurnState(state, world, {
      canPlayerSpeak: false,
      expectedRoleType: String(pendingPlan?.nextRoleType || ""),
      expectedRole: String(pendingPlan?.nextRole || ""),
      lastSpeakerRoleType: committedRoleType,
      lastSpeaker: committedRole,
    });
  }

  const stateJson = toJsonText(state, {});
  await db("t_gameSession").where({ sessionId }).update({
    stateJson,
    chapterId: state.chapterId || prevChapterId,
    status: sessionStatus,
    updateTime: now,
  });
  const snapshotResult = await persistSnapshotIfNeeded({
    db,
    sessionId,
    stateJson,
    round: Number(state.round || 0),
    now,
    policy: {
      saveSnapshot: input.saveSnapshot,
      nextChapterId: state.chapterId || prevChapterId,
      prevChapterId,
      sessionStatus,
      prevStatus,
      round: Number(state.round || 0),
    },
  });
  await persistSessionMessageRevisitData({
    db,
    rows: insertedRows,
    state,
    chapterId: state.chapterId || prevChapterId,
    status: sessionStatus,
    capturedAt: now,
  });
  scheduleSessionRoleParameterCardRefresh({
    userId: currentUserId,
    world,
  });
  const activeChapterId = Number(state.chapterId || prevChapterId || 0) || null;
  const activeChapter = activeChapterId
    ? await loadPublishedChapter(Number(sessionRow.worldPublishId || 0), activeChapterId, db)
    : null;
  const eventView = buildEventView(state);
  return {
    sessionId,
    status: sessionStatus,
    chapterId: activeChapterId,
    chapter: activeChapter,
    state,
    currentEventDigest: eventView.currentEventDigest,
    eventDigestWindow: eventView.eventDigestWindow,
    eventDigestWindowText: eventView.eventDigestWindowText,
    message: null,
    chapterSwitchMessage: null,
    narrativeMessage: insertedRows[insertedRows.length - 1] || null,
    generatedMessages: insertedRows,
    narrativePlan: null,
    triggered: [],
    taskProgress: [],
    deltas: [],
    snapshotSaved: snapshotResult.snapshotSaved,
    snapshotReason: snapshotResult.snapshotReason,
  };
}

/**
 * 方向2：AI 智能对齐（可选增强）。
 *
 * 前端"智能对齐"按钮调用。流程：
 * 1. 加载 session + published world/chapter
 * 2. 执行确定性对齐（得到 base report）
 * 3. 若 hasUnmatchedRename，调 StoryUpdateAlignAgent 做 phase 语义匹配 + 重新生成 eventSummary
 * 4. merge AI 结果进报告，写回 session（stateJson + worldVersion + alignReport）
 *
 * 若 session.worldVersion 已 >= published.version（已对齐），直接返回当前 alignReport。
 */
export async function alignSessionWithAi(sessionIdInput: string, userIdInput: number): Promise<{
  ok: boolean;
  report: ProgressAlignReport | null;
  source: "ai" | "deterministic" | "noop";
  message: string;
}> {
  const sessionId = String(sessionIdInput || "").trim();
  if (!sessionId) {
    return { ok: false, report: null, source: "noop", message: "sessionId 不能为空" };
  }
  const currentUserId = Number(userIdInput || 0);
  const db = getGameDb();
  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) {
    return { ok: false, report: null, source: "noop", message: "会话不存在" };
  }
  if (currentUserId > 0 && Number(sessionRow.userId || 0) !== currentUserId) {
    return { ok: false, report: null, source: "noop", message: "无权访问该会话" };
  }

  const worldPublishId = Number(sessionRow.worldPublishId || 0);
  const world = await loadSessionWorld(db, Number(sessionRow.worldId || 0), worldPublishId);
  const publishedVersion = Number((world as any)?.version || 0);
  const sessionWorldVersion = Number(sessionRow.worldVersion || 0);

  // 已对齐则直接返回现有报告
  if (publishedVersion <= 0 || sessionWorldVersion >= publishedVersion) {
    const stateNow = normalizeSessionState(sessionRow.stateJson, Number(sessionRow.worldId || 0), Number(sessionRow.chapterId || 0) || null, normalizeRolePair(world?.playerRole, world?.narratorRole), world);
    return { ok: true, report: (stateNow as any)?.alignReport || null, source: "noop", message: "已是最新版本，无需对齐" };
  }

  // 1. 确定性对齐
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const state = normalizeSessionState(sessionRow.stateJson, Number(sessionRow.worldId || 0), Number(sessionRow.chapterId || 0) || null, rolePair, world);
  const alignChapterId = Number(state.chapterId || sessionRow.chapterId || 0);
  const alignChapter = alignChapterId > 0
    ? await loadPublishedChapter(worldPublishId, alignChapterId, db)
    : null;
  if (!alignChapter?.runtimeOutline) {
    return { ok: false, report: null, source: "noop", message: "未找到发布章节，无法对齐" };
  }
  const oldPhaseIds = extractOldPhaseIdsFromState(state);
  const { report: baseReport } = alignSessionProgress({
    oldPhaseIds,
    newOutline: alignChapter.runtimeOutline,
    state,
  });

  // 2. 若无改名歧义，确定性对齐已足够，直接落库
  if (!baseReport.hasUnmatchedRename) {
    state.alignReport = baseReport;
    state.worldVersion = publishedVersion;
    await db("t_gameSession").where({ sessionId }).update({
      worldVersion: publishedVersion,
      stateJson: toJsonText(state, {}),
      updateTime: nowTs(),
    });
    return { ok: true, report: baseReport, source: "deterministic", message: "确定性对齐完成" };
  }

  // 3. 调 AI agent 做语义匹配
  const newPhases: Array<{ phaseId: string; phaseIndex: number; kind: string; label: string }> = (alignChapter.runtimeOutline.phases || []).map((p: any, i: number) => ({
    phaseId: String(p?.id || ""),
    phaseIndex: i,
    kind: String(p?.kind || ""),
    label: String(p?.label || ""),
  }));
  // 旧 phase 的 label：phaseId 形如 phase_{idx}_{slug}，取 slug 段作语义提示
  const oldPhases = oldPhaseIds.map((id, i) => {
    const slug = String(id || "").split("_").slice(2).join("_") || id;
    return { phaseId: id, phaseIndex: i, kind: "", label: slug };
  });
  const curPhaseId = String(state?.chapterProgress?.phaseId || oldPhaseIds[0] || "");
  const aiResult = await runStoryUpdateAlignAgent({
    userId: currentUserId || Number(sessionRow.userId || 0),
    worldId: Number(sessionRow.worldId || 0) || undefined,
    oldPhases,
    newPhases,
    currentProgress: {
      phaseId: curPhaseId,
      phaseIndex: Number(state?.chapterProgress?.phaseIndex || 0),
      eventIndex: Number(state?.chapterProgress?.eventIndex || 0),
      eventSummary: String(state?.chapterProgress?.eventSummary || ""),
      eventKind: String(state?.chapterProgress?.eventKind || ""),
      eventStatus: String(state?.chapterProgress?.eventStatus || ""),
    },
  });

  // 4. merge AI 结果：覆盖 phase 映射 + 用 AI 的 newPhaseId/newEventSummary
  const mergedReport = mergeAiAlignIntoReport(baseReport, aiResult, oldPhaseIds);
  if (aiResult.source === "ai" && aiResult.newPhaseId) {
    const newPhaseIds = newPhases.map((p) => p.phaseId);
    if (newPhaseIds.includes(aiResult.newPhaseId)) {
      (state.chapterProgress as any).phaseId = aiResult.newPhaseId;
      (state.chapterProgress as any).phaseIndex = newPhaseIds.indexOf(aiResult.newPhaseId);
    }
  }
  if (aiResult.source === "ai" && String(aiResult.newEventSummary || "").trim()) {
    (state.chapterProgress as any).eventSummary = String(aiResult.newEventSummary).trim();
  }
  // dynamicEvents/completedEvents/recentEvents 的 phaseId 跟随 AI phaseMapping 重新映射
  const aiMap = aiResult.phaseMapping || {};
  if (Array.isArray(state?.dynamicEvents)) {
    for (const ev of state.dynamicEvents) {
      const mapped = aiMap[String(ev.phaseId || "")];
      if (mapped) ev.phaseId = mapped;
    }
  }
  if (Array.isArray(state?.chapterProgress?.completedEvents)) {
    state.chapterProgress.completedEvents = state.chapterProgress.completedEvents
      .map((entry: string) => {
        if (typeof entry === "string" && entry.startsWith("phase:")) {
          const oldId = entry.slice(6);
          const newId = aiMap[oldId];
          return newId ? `phase:${newId}` : (newId === null ? null : entry);
        }
        return entry;
      })
      .filter((e: any) => e !== null);
  }

  state.alignReport = mergedReport;
  state.worldVersion = publishedVersion;
  await db("t_gameSession").where({ sessionId }).update({
    worldVersion: publishedVersion,
    stateJson: toJsonText(state, {}),
    updateTime: nowTs(),
  });

  return {
    ok: true,
    report: mergedReport,
    source: aiResult.source === "ai" ? "ai" : "deterministic",
    message: aiResult.source === "ai" ? "AI 智能对齐完成" : "AI 失败，已回退确定性对齐",
  };
}
