import { db } from "@/utils/db";
import { getCurrentUserId } from "@/lib/requestContext";

export type StoryOrchestratorPayloadMode = "compact" | "advanced";

/** AI 思考强度（与模型配置里的 reasoningEffort 同一套取值） */
export type StoryAiReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

/**
 * ★ AI 提示参数-上下文与接口速度 的「参数模式」。
 *
 * - unset：跟随「公共上下文与接口速度」里的「使用公共配置」勾选状态；
 *   没勾选时完全走程序代码里的原始默认值（与本功能改动前完全一致）。
 * - fast：极速模式，角色发言强制走快模型槽位 + 最紧凑裁剪，
 *   并使用本模块自己填的那组参数（未填时沿用程序快档默认值）；
 *   此时采样参数（温度/topP/思考强度/重试）不生效。
 * - personalized：个性化，模型与采样参数照常，但上下文与接口速度
 *   使用本模块自己填的那组参数（未填时沿用程序原始默认值）。
 */
export type StoryAiParamMode = "unset" | "fast" | "personalized";

/**
 * ★ 编排请求参数的「参数模式」（每个编排 Agent 一组）。
 *
 * 与上面的 StoryAiParamMode 是**两套独立的东西**：
 * - StoryAiParamMode 只作用于玩家行动提示器 (play_tip)；
 * - 本类型作用于「编排请求参数」里的四个编排 Agent：
 *   事件进度检测 / 编排阶段意图分析 / 章节判定 / 编排师。
 *
 * 取值：
 * - unset（不设置）：跟随公共组的「使用公共配置」勾选状态；
 *   没勾选时完全走程序代码里的原始默认值（与本功能改动前完全一致）。
 * - fast（极速）：使用程序内置的「极速档」上下文与接口速度，
 *   用户在该组填的自定义值可覆盖档位里的对应项。
 * - balanced（均衡）：使用程序内置的「均衡档」，同样可被自定义值覆盖。
 * - custom（自定义）：完全由用户在该组填的值决定；没填的项沿用程序原始默认值。
 */
export type StoryAgentParamMode = "unset" | "fast" | "balanced" | "custom";

/**
 * ★ 意图分类时机：同一条用户消息的 AI 意图分类在哪些链路上跑。
 *
 * 背景：用户发言后，addMessage 链（小游戏拦截器内）和 orchestration 链
 * 都会对同一条消息各跑一次「AI 意图分类」（用于识别 create_task 等任务意图），
 * 模型慢 / 厂商异常时白等两遍。
 *
 * 取值：
 * - userSpeech（用户说话，默认）：只在用户说话（addMessage）链路分类，
 *   编排链路跳过 AI 分类（# 命令快路径不受影响，仍然免费执行）；
 * - orchestration（编排）：只在编排（/game/orchestration）链路分类，
 *   用户说话链路跳过 AI 分类；
 * - both（双重）：两条链路都跑（与新增本配置之前的行为一致）。
 */
export type StoryIntentAnalysisTiming = "userSpeech" | "orchestration" | "both";

/**
 * ★ 单个编排 Agent 的「上下文与接口速度」参数。
 *
 * 字段（null = 未设置，由调用方沿用程序代码里的原始默认值）：
 * - ctxWorldBookBudget：世界书注入预算（token 预算，常驻/粘性条目不计入）
 * - ctxRecentTurns：带进 prompt 的最近对话条数（null = 沿用程序默认，可能是不限制）
 * - speedTimeoutSeconds：文本模型接口超时秒数（null / 0 = 不限制）
 * - speedMaxRetries：失败重试次数（null = 沿用调用点原值）
 */
export interface StoryAgentRequestParams {
  ctxWorldBookBudget: number | null;
  ctxRecentTurns: number | null;
  speedTimeoutSeconds: number | null;
  speedMaxRetries: number | null;
}

/** 编排请求参数涉及的四个 Agent（key 同时用于前端分组标识）。 */
export const ORCHESTRATION_AGENT_KEYS = [
  "eventProgress",
  "intentAnalysis",
  "chapterJudge",
  "orchestrator",
] as const;

export type OrchestrationAgentKey = (typeof ORCHESTRATION_AGENT_KEYS)[number];

export interface StoryRuntimeSettings {
  storyOrchestratorPayloadMode: StoryOrchestratorPayloadMode;
  storyMemoryPayloadMode: StoryOrchestratorPayloadMode;
  /**
   * ★ AI 提示参数-上下文与接口速度 的参数模式。
   *
   * - unset（默认）：跟随「使用公共配置」勾选状态；没勾选时各 Agent 完全走代码原始默认值。
   * - fast：极速模式（快模型槽位 + 最紧凑裁剪），使用本模块自己填的那组参数。
   * - personalized：个性化，模型与采样参数照常，但上下文与接口速度使用本模块自己填的那组参数。
   */
  aiParamMode: StoryAiParamMode;
  /**
   * ★ AI 提示参数（null = 未设置，跟随模型配置 / 程序代码里的默认值）。
   *
   * - aiTemperature：默认跟随模型配置，模型没配时程序用 0.3
   * - aiTopP：默认跟随模型配置，模型没配时程序用 0.5
   * - aiReasoningEffort：默认跟随模型配置
   * - aiMaxRetries：默认 0（不重试）
   */
  aiTemperature: number | null;
  aiTopP: number | null;
  aiReasoningEffort: StoryAiReasoningEffort | null;
  aiMaxRetries: number | null;
  /**
   * ★ 是否启用「公共上下文与接口速度」这组配置。
   *
   * 默认 false：各 Agent 一律沿用程序代码里的原始默认值，
   * 公共组里的数值只在用户明确勾选本开关后才会真正下发到 Agent。
   */
  usePublicContextSpeed: boolean;
  /**
   * ★ 上下文参数（null = 未设置，沿用程序代码里的默认值）。
   *
   * - ctxSpeakerTurns：角色发言带进 prompt 的最近对话条数（程序默认 5）
   * - ctxSpeakerChars：角色发言上下文字符上限（程序默认 520）
   * - ctxOtherRoleCount：同场其他角色的数量上限（程序默认 4）
   * - ctxWorldBookBudget：世界书注入的 token 预算（程序默认 2000）
   *
   * 这组参数只在参数模式为「不设置」且勾选了「使用公共配置」时生效。
   */
  ctxSpeakerTurns: number | null;
  ctxSpeakerChars: number | null;
  ctxOtherRoleCount: number | null;
  ctxWorldBookBudget: number | null;
  /**
   * ★ 接口速度参数（null = 未设置，沿用程序代码里的默认值）。
   *
   * - speedTimeoutSeconds：文本模型接口超时秒数（程序默认 0 = 不限制）
   * - speedChunkSize：流式输出的分片字数（程序默认 12）
   * - speedChunkDelayMs：流式输出分片之间的间隔毫秒（程序默认 30）
   *
   * 这组参数只在参数模式为「不设置」且勾选了「使用公共配置」时生效。
   */
  speedTimeoutSeconds: number | null;
  speedChunkSize: number | null;
  speedChunkDelayMs: number | null;
  /**
   * ★ 「AI 提示参数-上下文与接口速度」模块自己的一组参数（null = 未设置，沿用程序默认值）。
   *
   * 参数模式为「极速」或「个性化」时，这组值生效；未填时：
   * - 极速模式沿用程序里快档的默认值（2 条 / 180 字 / 不带其他角色 / 世界书 800 字）；
   * - 个性化模式沿用程序原始默认值（紧凑档 3 条 / 240 字 / 3 个角色，紧凑档世界书 800）。
   *
   * 字段沿用历史的 fast 前缀存储，保持向后兼容。
   */
  fastCtxSpeakerTurns: number | null;
  fastCtxSpeakerChars: number | null;
  fastCtxOtherRoleCount: number | null;
  fastCtxWorldBookBudget: number | null;
  fastSpeedTimeoutSeconds: number | null;
  fastSpeedChunkSize: number | null;
  fastSpeedChunkDelayMs: number | null;
  /**
   * ★ 「编排请求参数」——四个编排 Agent 各自的参数模式。
   *
   * - unset（不设置，默认）：跟随公共组的「使用公共配置」勾选状态；
   *   没勾选时该 Agent 完全走程序代码里的原始默认值（与本功能改动前完全一致）。
   * - fast（极速）：使用程序内置的极速档上下文与接口速度（用户填的自定义值可覆盖对应项）。
   * - balanced（均衡）：使用程序内置的均衡档（同上，可被自定义值覆盖）。
   * - custom（自定义）：完全由用户在该组填的值决定；没填的项沿用程序原始默认值。
   */
  eventProgressParamMode: StoryAgentParamMode;
  eventProgressParams: StoryAgentRequestParams;
  intentAnalysisParamMode: StoryAgentParamMode;
  intentAnalysisParams: StoryAgentRequestParams;
  /**
   * ★ 意图分类时机（默认 userSpeech = 用户说话）。
   *
   * 控制「AI 意图分类」在用户说话（addMessage）链路 / 编排（orchestration）链路
   * 哪里执行，避免同一条消息被分类两遍。# 命令快路径两条链路都保留（不调模型，零成本）。
   */
  intentAnalysisTiming: StoryIntentAnalysisTiming;
  chapterJudgeParamMode: StoryAgentParamMode;
  chapterJudgeParams: StoryAgentRequestParams;
  orchestratorParamMode: StoryAgentParamMode;
  orchestratorParams: StoryAgentRequestParams;
  /**
   * ★ 「角色发言请求参数」——角色发言器自己的一组参数模式与「上下文与接口速度」。
   *
   * 与上面四个编排 Agent 是并列的第 5 组，但不进 ORCHESTRATION_AGENT_KEYS：
   * 它的参数字段结构与 StoryAgentRequestParams 不同（8 个字段 vs 4 个）。
   *
   * 取值同 StoryAgentParamMode：
   * - unset（不设置，默认）：角色发言器继续走「公共组 ?? 程序默认」，行为与改动前逐字节一致；
   * - fast / balanced：内置档位（见 SPEAKER_PRESET_FAST / SPEAKER_PRESET_BALANCED）；
   * - custom：完全由用户填的值决定。
   */
  speakerParamMode: StoryAgentParamMode;
  speakerParams: StorySpeakerRequestParams;
  /**
   * ★ 「中间 agent 异常静默」开关（默认 false = 不静默）。
   *
   * 默认不静默：事件进度 / 编排阶段意图分析 / 章节判定 / 编排师 任一环节出问题，
   * 前端都能看见提示（编排失败走既有 HTTP 500 提示，其余走 agentWarnings 提示）。
   *
   * 勾选后：这些中间环节的异常一律静默吞掉，不打扰用户。
   */
  silentAgentErrors: boolean;
}

const DEFAULT_STORY_RUNTIME_SETTINGS: StoryRuntimeSettings = {
  storyOrchestratorPayloadMode: "compact",
  storyMemoryPayloadMode: "compact",
  aiParamMode: "unset",
  usePublicContextSpeed: false,
  aiTemperature: null,
  aiTopP: null,
  aiReasoningEffort: null,
  aiMaxRetries: null,
  ctxSpeakerTurns: null,
  ctxSpeakerChars: null,
  ctxOtherRoleCount: null,
  ctxWorldBookBudget: null,
  speedTimeoutSeconds: null,
  speedChunkSize: null,
  speedChunkDelayMs: null,
  fastCtxSpeakerTurns: null,
  fastCtxSpeakerChars: null,
  fastCtxOtherRoleCount: null,
  fastCtxWorldBookBudget: null,
  fastSpeedTimeoutSeconds: null,
  fastSpeedChunkSize: null,
  fastSpeedChunkDelayMs: null,
  eventProgressParamMode: "unset",
  eventProgressParams: createDefaultAgentRequestParams(),
  intentAnalysisParamMode: "unset",
  intentAnalysisParams: createDefaultAgentRequestParams(),
  intentAnalysisTiming: "userSpeech",
  chapterJudgeParamMode: "unset",
  chapterJudgeParams: createDefaultAgentRequestParams(),
  orchestratorParamMode: "unset",
  orchestratorParams: createDefaultAgentRequestParams(),
  speakerParamMode: "unset",
  speakerParams: createDefaultSpeakerRequestParams(),
  silentAgentErrors: false,
};

const STORY_RUNTIME_SETTINGS_KEY = "__storyRuntimeSettings";

function normalizePayloadMode(input: unknown): StoryOrchestratorPayloadMode {
  return String(input || "").trim().toLowerCase() === "advanced" ? "advanced" : "compact";
}

/**
 * 归一化「参数模式」：unset（不设置）/ fast（极速）/ personalized（个性化）。
 *
 * 非法值一律回落到「不设置」，保证默认行为与改动前完全一致。
 */
function normalizeAiParamMode(input: unknown): StoryAiParamMode {
  const value = String(input || "").trim().toLowerCase();
  if (value === "fast") return "fast";
  if (value === "personalized") return "personalized";
  return "unset";
}

/**
 * 归一化「温度」：null 表示跟随模型配置；数值 clamp 到 0~2。
 *
 * 注意：0 视为"未设置"，因为程序里对 temperature=0 的处理是回落到默认值 0.3，
 * 与其存 0 让界面显示一个实际不生效的值，不如直接当作没配。
 */
function normalizeTemperature(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const value = Number(input);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(2, Math.max(0, Math.round(value * 100) / 100));
}

/**
 * 归一化「topP」：null 表示跟随模型配置；数值 clamp 到 0~1。
 *
 * 同 temperature：0 视为未设置（程序里 topP=0 会回落到默认值 0.5）。
 */
function normalizeTopP(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const value = Number(input);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(1, Math.max(0, Math.round(value * 100) / 100));
}

/**
 * 归一化「思考强度」：null 表示跟随模型配置；非法值一律丢弃（回 null）。
 */
function normalizeReasoningEffort(input: unknown): StoryAiReasoningEffort | null {
  if (input === null || input === undefined || input === "") return null;
  const value = String(input).trim().toLowerCase();
  const allowed: StoryAiReasoningEffort[] = ["none", "minimal", "low", "medium", "high"];
  return allowed.includes(value as StoryAiReasoningEffort) ? (value as StoryAiReasoningEffort) : null;
}

/**
 * 归一化「失败重试次数」：null 表示不覆盖（沿用调用点写死的值）；数值 clamp 到 0~5。
 */
function normalizeMaxRetries(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const value = Number(input);
  if (!Number.isFinite(value)) return null;
  return Math.min(5, Math.max(0, Math.round(value)));
}

/**
 * 归一化「整数型上下/速度参数」：null 表示沿用程序默认值；数值 clamp 到 [min, max]。
 *
 * @param input 原始值
 * @param min 允许的最小值
 * @param max 允许的最大值
 */
function normalizeIntRange(input: unknown, min: number, max: number): number | null {
  if (input === null || input === undefined || input === "") return null;
  const value = Number(input);
  if (!Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeUserId(userId?: number): number {
  const resolvedUserId = Number.isFinite(Number(userId)) && Number(userId) > 0 ? Number(userId) : getCurrentUserId(0);
  return Number.isFinite(resolvedUserId) && resolvedUserId > 0 ? resolvedUserId : 0;
}

/**
 * 归一化「编排请求参数」的参数模式：unset / fast / balanced / custom。
 *
 * 非法值一律回落到「不设置」，保证默认行为与改动前完全一致。
 */
function normalizeAgentParamMode(input: unknown): StoryAgentParamMode {
  const value = String(input || "").trim().toLowerCase();
  if (value === "fast") return "fast";
  if (value === "balanced") return "balanced";
  if (value === "custom") return "custom";
  return "unset";
}

/** 构造一份「全部未设置」的编排 Agent 参数。 */
function createDefaultAgentRequestParams(): StoryAgentRequestParams {
  return {
    ctxWorldBookBudget: null,
    ctxRecentTurns: null,
    speedTimeoutSeconds: null,
    speedMaxRetries: null,
  };
}

/**
 * 归一化「意图分类时机」：userSpeech（用户说话）/ orchestration（编排）/ both（双重）。
 *
 * 非法值一律回落到默认的「用户说话」，保证编排链路默认不再重复跑 AI 意图分类。
 */
export function normalizeIntentAnalysisTiming(input: unknown): StoryIntentAnalysisTiming {
  const value = String(input || "").trim();
  if (value === "orchestration") return "orchestration";
  if (value === "both") return "both";
  return "userSpeech";
}

/**
 * 归一化单个编排 Agent 的「上下文与接口速度」参数组。
 *
 * @param input 原始值（可能是 undefined / null / 对象）
 */
function normalizeAgentRequestParams(input: unknown): StoryAgentRequestParams {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  return {
    ctxWorldBookBudget: normalizeIntRange(raw.ctxWorldBookBudget, 0, 200000),
    ctxRecentTurns: normalizeIntRange(raw.ctxRecentTurns, 1, 50),
    speedTimeoutSeconds: normalizeIntRange(raw.speedTimeoutSeconds, 0, 600),
    speedMaxRetries: normalizeMaxRetries(raw.speedMaxRetries),
  };
}

/**
 * ★ 角色发言「深度回忆」召回预算档位。
 *
 * 直接对应 RoleMemoryService 的 ROLE_MEMORY_RECALL_MATRIX 的三个键：
 * - off：矩阵最小档（3 条 / 200 字 / 候选 500）
 * - onCompact：紧凑档（3 条 / 200 字 / 候选 400）
 * - onStandard：标准档（5 条 / 300 字 / 候选 500）
 *
 * 注意：这里的 off **不是「关闭召回」**。是否召回由会话级开关
 * state.vars.speakerRecall.enabled 决定（见 NarrativeOrchestrator.readSpeakerRecallEnabled），
 * 本参数只决定「召回多少」，不参与开关判定 —— 避免「设置页关掉就等于把会话开关也关了」
 * 这种跨层覆盖。
 */
export type StorySpeakerRecallBudget = "off" | "onCompact" | "onStandard";

/**
 * ★「角色发言请求参数」——角色发言器自己的一组「上下文与接口速度」。
 *
 * 为什么不复用 StoryAgentRequestParams：
 * 1. 角色发言的最近对话是「条数 + 字符上限」双控（ctxSpeakerTurns + ctxSpeakerChars），
 *    单个 ctxRecentTurns 表达不了；
 * 2. 多出两项角色发言独有的能力：ctxOtherRoleKeyInfoCount（把历史上硬编码的
 *    `.slice(0, 8)` 变成可配）、speakerRecallBudget（召回预算档位）；
 * 3. 少一个 ctxRecentTurns（用 ctxSpeakerTurns 代替）。
 *
 * 全部字段为 null 表示「沿用程序代码里的原始默认值」，保证「不设置」档逐字节不变。
 */
export interface StorySpeakerRequestParams {
  /** 带进 prompt 的最近对话条数（null = 沿用程序默认） */
  ctxSpeakerTurns: number | null;
  /** 最近对话总字符上限（null = 沿用程序默认） */
  ctxSpeakerChars: number | null;
  /** [其他可见角色] 条数上限（null = 沿用程序默认） */
  ctxOtherRoleCount: number | null;
  /** [其他角色关键信息] 条数上限（null = 沿用程序默认 8） */
  ctxOtherRoleKeyInfoCount: number | null;
  /** 世界书注入预算（null = 沿用程序默认） */
  ctxWorldBookBudget: number | null;
  /** 深度回忆召回预算档位（null = 沿用程序默认档位） */
  speakerRecallBudget: StorySpeakerRecallBudget | null;
  /** 接口超时秒数（null / 0 = 不限制） */
  speedTimeoutSeconds: number | null;
  /** 失败重试次数（null = 沿用调用点原值） */
  speedMaxRetries: number | null;
}

/** 构造一份「全部未设置」的角色发言参数。 */
function createDefaultSpeakerRequestParams(): StorySpeakerRequestParams {
  return {
    ctxSpeakerTurns: null,
    ctxSpeakerChars: null,
    ctxOtherRoleCount: null,
    ctxOtherRoleKeyInfoCount: null,
    ctxWorldBookBudget: null,
    speakerRecallBudget: null,
    speedTimeoutSeconds: null,
    speedMaxRetries: null,
  };
}

/**
 * 归一化「深度回忆召回预算档位」：非法值一律回落到 null（沿用程序默认档位）。
 */
function normalizeSpeakerRecallBudget(input: unknown): StorySpeakerRecallBudget | null {
  const value = String(input || "").trim();
  if (value === "off") return "off";
  if (value === "onCompact") return "onCompact";
  if (value === "onStandard") return "onStandard";
  return null;
}

/**
 * 归一化角色发言的一组「上下文与接口速度」参数。
 *
 * @param input 原始值（可能是 undefined / null / 对象）
 */
function normalizeSpeakerRequestParams(input: unknown): StorySpeakerRequestParams {
  const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  return {
    ctxSpeakerTurns: normalizeIntRange(raw.ctxSpeakerTurns, 1, 20),
    ctxSpeakerChars: normalizeIntRange(raw.ctxSpeakerChars, 0, 8000),
    ctxOtherRoleCount: normalizeIntRange(raw.ctxOtherRoleCount, 0, 20),
    ctxOtherRoleKeyInfoCount: normalizeIntRange(raw.ctxOtherRoleKeyInfoCount, 0, 20),
    ctxWorldBookBudget: normalizeIntRange(raw.ctxWorldBookBudget, 0, 20000),
    speakerRecallBudget: normalizeSpeakerRecallBudget(raw.speakerRecallBudget),
    speedTimeoutSeconds: normalizeIntRange(raw.speedTimeoutSeconds, 0, 600),
    speedMaxRetries: normalizeMaxRetries(raw.speedMaxRetries),
  };
}

/**
 * ★ 角色发言「极速档 / 均衡档」内置参数。
 *
 * 与四个编排 Agent 的档位设计同源（超时不压、失败不重试），差异在于
 * 角色发言有自己的一套裁剪语义（对话条数+字符双控、其他角色关键信息条数、召回预算）。
 *
 * - 极速档：上下文最紧、不带其他可见角色、其他角色关键信息只给 3 条、召回走矩阵最小档；
 * - 均衡档：上下文取中间值、其他角色关键信息保持现状 8 条（不砍信息）、召回走紧凑档。
 *
 * ★ ctxWorldBookBudget 目前对角色发言器实测不生效（抓包里没有 [世界知识] 块，见设计文档 §1.3），
 *   保留字段只是为了语义完整，不当作提速手段。
 */
const SPEAKER_PRESET_FAST: StorySpeakerRequestParams = {
  ctxSpeakerTurns: 2,
  ctxSpeakerChars: 180,
  ctxOtherRoleCount: 0,
  ctxOtherRoleKeyInfoCount: 3,
  ctxWorldBookBudget: 400,
  speakerRecallBudget: "off",
  speedTimeoutSeconds: 20,
  speedMaxRetries: 0,
};

const SPEAKER_PRESET_BALANCED: StorySpeakerRequestParams = {
  ctxSpeakerTurns: 4,
  ctxSpeakerChars: 320,
  ctxOtherRoleCount: 3,
  ctxOtherRoleKeyInfoCount: 8,
  ctxWorldBookBudget: 1200,
  speakerRecallBudget: "onCompact",
  speedTimeoutSeconds: 25,
  speedMaxRetries: 0,
};

/**
 * 角色发言器最终生效的「上下文与接口速度」参数。
 *
 * 与 ResolvedAgentRequestParams 一样带 mode，调用方以 mode 作为唯一隔离入口；
 * 所有字段为 null 表示「沿用程序原始默认值」。
 */
export interface ResolvedSpeakerRequestParams extends StorySpeakerRequestParams {
  /** 当前参数模式（unset / fast / balanced / custom） */
  mode: StoryAgentParamMode;
}

/**
 * ★ 解析角色发言器最终生效的参数。
 *
 * 规则与 resolveAgentRequestParams 保持完全一致：
 * - unset（不设置）：全部返回 null → 调用方继续走「公共组 ?? 程序默认」的老路径，
 *   保证本功能新增前后角色发言逐字节不变；
 * - fast / balanced：内置档位 + 用户在该组填的自定义值（自定义值优先）；
 * - custom：只用用户填的值；没填的项为 null（沿用程序原始默认值）。
 *
 * @param settings 当前用户的运行时配置
 */
export function resolveSpeakerRequestParams(settings: StoryRuntimeSettings): ResolvedSpeakerRequestParams {
  const mode = normalizeAgentParamMode(settings.speakerParamMode);
  const custom = normalizeSpeakerRequestParams(settings.speakerParams);
  if (mode === "unset") {
    // 不设置 = 完全沿用改动前的行为：公共组（勾选后才生效）+ 程序默认值。
    return { mode, ...createDefaultSpeakerRequestParams() };
  }
  if (mode === "fast" || mode === "balanced") {
    const preset = mode === "fast" ? SPEAKER_PRESET_FAST : SPEAKER_PRESET_BALANCED;
    return {
      mode,
      ctxSpeakerTurns: custom.ctxSpeakerTurns ?? preset.ctxSpeakerTurns,
      ctxSpeakerChars: custom.ctxSpeakerChars ?? preset.ctxSpeakerChars,
      ctxOtherRoleCount: custom.ctxOtherRoleCount ?? preset.ctxOtherRoleCount,
      ctxOtherRoleKeyInfoCount: custom.ctxOtherRoleKeyInfoCount ?? preset.ctxOtherRoleKeyInfoCount,
      ctxWorldBookBudget: custom.ctxWorldBookBudget ?? preset.ctxWorldBookBudget,
      speakerRecallBudget: custom.speakerRecallBudget ?? preset.speakerRecallBudget,
      speedTimeoutSeconds: custom.speedTimeoutSeconds ?? preset.speedTimeoutSeconds,
      speedMaxRetries: custom.speedMaxRetries ?? preset.speedMaxRetries,
    };
  }
  // custom：只用用户填的值，没填的项 null（沿用程序原始默认值）。
  return { mode, ...custom };
}

/**
 * 合并角色发言的「上下文与接口速度」参数组。
 *
 * 逐项合并：patch 里没给的项保留 current 的值，避免前端只提交部分字段时被清空。
 *
 * @param current 当前已保存的参数组
 * @param patch 本次提交的参数组（可能是 undefined / 部分字段）
 */
function mergeSpeakerRequestParams(
  current: StorySpeakerRequestParams,
  patch: Partial<StorySpeakerRequestParams> | undefined,
): StorySpeakerRequestParams {
  const base = normalizeSpeakerRequestParams(current);
  if (!patch || typeof patch !== "object") return base;
  const raw = patch as Record<string, unknown>;
  return {
    ctxSpeakerTurns: raw.ctxSpeakerTurns === undefined
      ? base.ctxSpeakerTurns
      : normalizeIntRange(raw.ctxSpeakerTurns, 1, 20),
    ctxSpeakerChars: raw.ctxSpeakerChars === undefined
      ? base.ctxSpeakerChars
      : normalizeIntRange(raw.ctxSpeakerChars, 0, 8000),
    ctxOtherRoleCount: raw.ctxOtherRoleCount === undefined
      ? base.ctxOtherRoleCount
      : normalizeIntRange(raw.ctxOtherRoleCount, 0, 20),
    ctxOtherRoleKeyInfoCount: raw.ctxOtherRoleKeyInfoCount === undefined
      ? base.ctxOtherRoleKeyInfoCount
      : normalizeIntRange(raw.ctxOtherRoleKeyInfoCount, 0, 20),
    ctxWorldBookBudget: raw.ctxWorldBookBudget === undefined
      ? base.ctxWorldBookBudget
      : normalizeIntRange(raw.ctxWorldBookBudget, 0, 20000),
    speakerRecallBudget: raw.speakerRecallBudget === undefined
      ? base.speakerRecallBudget
      : normalizeSpeakerRecallBudget(raw.speakerRecallBudget),
    speedTimeoutSeconds: raw.speedTimeoutSeconds === undefined
      ? base.speedTimeoutSeconds
      : normalizeIntRange(raw.speedTimeoutSeconds, 0, 600),
    speedMaxRetries: raw.speedMaxRetries === undefined
      ? base.speedMaxRetries
      : normalizeMaxRetries(raw.speedMaxRetries),
  };
}

/**
 * ★ 四个编排 Agent 的「极速档 / 均衡档」内置参数。
 *
 * 设计原则（对应设计文档「极速/均衡 在加速的同时要保证功能是正常的」）：
 * - 极速档：上下文裁到最小、失败不重试 → 最快拿到结果；
 *   失败时走原有的兜底分支（不影响主流程）。
 * - 均衡档：上下文取中间值，失败仍不重试 → 比极速稳、比原版快。
 *
 * ★ 接口超时不是提速手段，只是「模型慢时最多等多久」的防卡死上限：
 *   超时设短不会让正常请求变快，只会在厂商抖动时把本来能拿到的结果
 *   直接判成失败（吃兜底）。所以极速档的超时保持宽松（章节判定 / 编排师 20s），
 *   提速主要来自「上下文裁剪 + 失败不重试」。
 *
 * ctxRecentTurns 为 null 表示该 Agent 的程序默认值本身已经是紧的
 * （例如意图分析只带 1 条用户输入），不需要额外裁剪。
 */
const AGENT_PRESET_FAST: Record<OrchestrationAgentKey, StoryAgentRequestParams> = {
  eventProgress: { ctxWorldBookBudget: 2000, ctxRecentTurns: 3, speedTimeoutSeconds: 10, speedMaxRetries: 0 },
  intentAnalysis: { ctxWorldBookBudget: 2000, ctxRecentTurns: null, speedTimeoutSeconds: 8, speedMaxRetries: 0 },
  chapterJudge: { ctxWorldBookBudget: 2000, ctxRecentTurns: 3, speedTimeoutSeconds: 20, speedMaxRetries: 0 },
  orchestrator: { ctxWorldBookBudget: 800, ctxRecentTurns: 6, speedTimeoutSeconds: 20, speedMaxRetries: 0 },
};

const AGENT_PRESET_BALANCED: Record<OrchestrationAgentKey, StoryAgentRequestParams> = {
  eventProgress: { ctxWorldBookBudget: 8000, ctxRecentTurns: 6, speedTimeoutSeconds: 20, speedMaxRetries: 0 },
  intentAnalysis: { ctxWorldBookBudget: 8000, ctxRecentTurns: null, speedTimeoutSeconds: 15, speedMaxRetries: 0 },
  chapterJudge: { ctxWorldBookBudget: 8000, ctxRecentTurns: 6, speedTimeoutSeconds: 25, speedMaxRetries: 0 },
  orchestrator: { ctxWorldBookBudget: 1600, ctxRecentTurns: 10, speedTimeoutSeconds: 30, speedMaxRetries: 0 },
};

/**
 * ★ 解析单个编排 Agent 最终生效的「上下文与接口速度」参数。
 *
 * 规则：
 * - unset（不设置）：跟随公共组的「使用公共配置」勾选状态；
 *   没勾选时全部返回 null（= 沿用程序代码里的原始默认值）。
 * - fast（极速）：内置极速档 + 用户在该组填的自定义值（自定义值优先）。
 * - balanced（均衡）：内置均衡档 + 用户在该组填的自定义值（自定义值优先）。
 * - custom（自定义）：只用用户填的值；没填的项返回 null（沿用程序原始默认值）。
 */
/**
 * 最近对话的取法。
 *
 * - turns：按条数取（读 ctxRecentTurns），与本功能改动前的行为完全一致；
 * - stage：按 stage 边界取（当前 stage 内全部台词 + 上一 stage 末 2 条），
 *          只有「极速档且用户没填条数」时才会出现。
 *
 * 注：均衡档刻意不使用 stage 边界 —— 实测当 maxCount 与 minCount 相等时，
 *     按 stage 边界取值在数学上恒等于「取最后 N 条」（3000 组随机形态零差异），
 *     对均衡档是无效改动，因此均衡档固定走 "turns"。
 */
export type AgentRecentScope = "turns" | "stage";

export interface ResolvedAgentRequestParams {
  /** 当前参数模式 */
  mode: StoryAgentParamMode;
  /** 世界书注入预算（null = 沿用程序默认） */
  ctxWorldBookBudget: number | null;
  /** 带进 prompt 的最近对话条数（null = 沿用程序默认） */
  ctxRecentTurns: number | null;
  /** 接口超时秒数（null = 不限制 / 沿用程序默认） */
  speedTimeoutSeconds: number | null;
  /** 失败重试次数（null = 沿用调用点原值） */
  speedMaxRetries: number | null;
  /**
   * ★ 最近对话取法（只读派生字段）。
   *
   * 为什么需要它：
   * - 「极速档按 stage 边界取对话」和「用户按条数取对话」是两种不同的切法，
   *   而 ctxRecentTurns 一个数字无法表达来源（是预设给的还是用户填的）；
   * - 这里把判定结果摊开成独立字段，调用方无需再关心来源。
   *
   * 约束：
   * - 不持久化（不进 StoryAgentRequestParams、不进 normalize/merge、前端不感知）；
   * - 不设置 / 自定义两档恒为 "turns"，保证这两档行为逐字节不变。
   */
  ctxRecentScope: AgentRecentScope;
}

export function resolveAgentRequestParams(
  settings: StoryRuntimeSettings,
  agent: OrchestrationAgentKey,
): ResolvedAgentRequestParams {
  const modeMap: Record<OrchestrationAgentKey, StoryAgentParamMode> = {
    eventProgress: settings.eventProgressParamMode,
    intentAnalysis: settings.intentAnalysisParamMode,
    chapterJudge: settings.chapterJudgeParamMode,
    orchestrator: settings.orchestratorParamMode,
  };
  const customMap: Record<OrchestrationAgentKey, StoryAgentRequestParams> = {
    eventProgress: settings.eventProgressParams,
    intentAnalysis: settings.intentAnalysisParams,
    chapterJudge: settings.chapterJudgeParams,
    orchestrator: settings.orchestratorParams,
  };
  const mode = normalizeAgentParamMode(modeMap[agent]);
  const custom = customMap[agent] || createDefaultAgentRequestParams();
  if (mode === "unset") {
    // 不设置 = 该 Agent 沿用**改动前**的原始设置：
    // - 世界书预算：只有编排师原本就跟随公共组（见 NarrativeOrchestrator），
    //   事件进度 / 章节判定 / 意图分析原本用的是全局 GLOBAL 预算，
    //   这里保持 null，避免用户勾了「使用公共配置」后悄悄改掉这三个 Agent 的行为。
    // - 最近对话条数 / 重试次数：原本就是各调用点写死的值，保持 null。
    // - 接口超时：原本由 getPromptAi 按公共组统一注入，这里不覆盖（沿用公共组）。
    const publicResolved = resolvePublicContextSpeed(settings);
    return {
      mode,
      ctxWorldBookBudget: agent === "orchestrator" ? publicResolved.ctxWorldBookBudget : null,
      ctxRecentTurns: null,
      speedTimeoutSeconds: null,
      speedMaxRetries: null,
      // 不设置档永远按条数取，保证与本功能改动前完全一致。
      ctxRecentScope: "turns",
    };
  }
  if (mode === "fast" || mode === "balanced") {
    const preset = mode === "fast" ? AGENT_PRESET_FAST[agent] : AGENT_PRESET_BALANCED[agent];
    // ★ 只有「极速档 + 用户没自己填条数」才切换成按 stage 边界取；
    //   用户主动填了条数就尊重用户值（按条数取），均衡档固定按条数取。
    //   - 极速档 → "stage"：当前 stage 全部 + 2 条衔接，硬上限 12 条；
    //   - 均衡档 → "turns"：深度优化空间在「给模型看什么」而不是「砍对话条数」，
    //     且 stage 边界在 min==max 时数学上等价于取最后 N 条（见 AgentRecentScope 注释）。
    //   注：目前只有章节判定（ChapterRuntimeService）消费这个字段，其余三个 Agent 不读。
    const userDidNotFillTurns = custom.ctxRecentTurns == null;
    const recentScope: AgentRecentScope = userDidNotFillTurns && mode === "fast" ? "stage" : "turns";
    return {
      mode,
      ctxWorldBookBudget: custom.ctxWorldBookBudget ?? preset.ctxWorldBookBudget,
      ctxRecentTurns: custom.ctxRecentTurns ?? preset.ctxRecentTurns,
      speedTimeoutSeconds: custom.speedTimeoutSeconds ?? preset.speedTimeoutSeconds,
      speedMaxRetries: custom.speedMaxRetries ?? preset.speedMaxRetries,
      ctxRecentScope: recentScope,
    };
  }
  // custom：只用用户填的值；没填的项 null（沿用程序原始默认值）。
  return {
    mode,
    ctxWorldBookBudget: custom.ctxWorldBookBudget,
    ctxRecentTurns: custom.ctxRecentTurns,
    speedTimeoutSeconds: custom.speedTimeoutSeconds,
    speedMaxRetries: custom.speedMaxRetries,
    // 自定义档永远按条数取。
    ctxRecentScope: "turns",
  };
}

/**
 * 合并单个编排 Agent 的「上下文与接口速度」参数组。
 *
 * 逐项合并：patch 里没给的项保留 current 的值（而不是整组覆盖），
 * 这样前端只提交某一组时不会把其它组清空。
 *
 * @param current 当前已保存的参数组
 * @param patch 本次提交的参数组（可能是 undefined / 部分字段）
 */
function mergeAgentRequestParams(
  current: StoryAgentRequestParams,
  patch: Partial<StoryAgentRequestParams> | undefined,
): StoryAgentRequestParams {
  const base = normalizeAgentRequestParams(current);
  if (!patch || typeof patch !== "object") return base;
  const raw = patch as Record<string, unknown>;
  return {
    ctxWorldBookBudget: raw.ctxWorldBookBudget === undefined
      ? base.ctxWorldBookBudget
      : normalizeIntRange(raw.ctxWorldBookBudget, 0, 200000),
    ctxRecentTurns: raw.ctxRecentTurns === undefined
      ? base.ctxRecentTurns
      : normalizeIntRange(raw.ctxRecentTurns, 1, 50),
    speedTimeoutSeconds: raw.speedTimeoutSeconds === undefined
      ? base.speedTimeoutSeconds
      : normalizeIntRange(raw.speedTimeoutSeconds, 0, 600),
    speedMaxRetries: raw.speedMaxRetries === undefined
      ? base.speedMaxRetries
      : normalizeMaxRetries(raw.speedMaxRetries),
  };
}

export function parseStoryRuntimeSettingsBlob(input: unknown): StoryRuntimeSettings {
  let parsed: any = {};
  try {
    parsed = JSON.parse(String(input || "{}"));
  } catch {
    parsed = {};
  }
  const root = parsed && typeof parsed === "object" ? parsed : {};
  const settings = root[STORY_RUNTIME_SETTINGS_KEY] && typeof root[STORY_RUNTIME_SETTINGS_KEY] === "object"
    ? root[STORY_RUNTIME_SETTINGS_KEY]
    : {};
  return {
    storyOrchestratorPayloadMode: normalizePayloadMode(settings.storyOrchestratorPayloadMode),
    storyMemoryPayloadMode: normalizePayloadMode(settings.storyMemoryPayloadMode),
    aiParamMode: normalizeAiParamMode(settings.aiParamMode),
    usePublicContextSpeed: Boolean(settings.usePublicContextSpeed),
    aiTemperature: normalizeTemperature(settings.aiTemperature),
    aiTopP: normalizeTopP(settings.aiTopP),
    aiReasoningEffort: normalizeReasoningEffort(settings.aiReasoningEffort),
    aiMaxRetries: normalizeMaxRetries(settings.aiMaxRetries),
    ctxSpeakerTurns: normalizeIntRange(settings.ctxSpeakerTurns, 1, 20),
    ctxSpeakerChars: normalizeIntRange(settings.ctxSpeakerChars, 0, 8000),
    ctxOtherRoleCount: normalizeIntRange(settings.ctxOtherRoleCount, 0, 20),
    ctxWorldBookBudget: normalizeIntRange(settings.ctxWorldBookBudget, 0, 20000),
    speedTimeoutSeconds: normalizeIntRange(settings.speedTimeoutSeconds, 0, 600),
    speedChunkSize: normalizeIntRange(settings.speedChunkSize, 1, 200),
    speedChunkDelayMs: normalizeIntRange(settings.speedChunkDelayMs, 0, 2000),
    fastCtxSpeakerTurns: normalizeIntRange(settings.fastCtxSpeakerTurns, 1, 20),
    fastCtxSpeakerChars: normalizeIntRange(settings.fastCtxSpeakerChars, 0, 8000),
    fastCtxOtherRoleCount: normalizeIntRange(settings.fastCtxOtherRoleCount, 0, 20),
    fastCtxWorldBookBudget: normalizeIntRange(settings.fastCtxWorldBookBudget, 0, 20000),
    fastSpeedTimeoutSeconds: normalizeIntRange(settings.fastSpeedTimeoutSeconds, 0, 600),
    fastSpeedChunkSize: normalizeIntRange(settings.fastSpeedChunkSize, 1, 200),
    fastSpeedChunkDelayMs: normalizeIntRange(settings.fastSpeedChunkDelayMs, 0, 2000),
    eventProgressParamMode: normalizeAgentParamMode(settings.eventProgressParamMode),
    eventProgressParams: normalizeAgentRequestParams(settings.eventProgressParams),
    intentAnalysisParamMode: normalizeAgentParamMode(settings.intentAnalysisParamMode),
    intentAnalysisParams: normalizeAgentRequestParams(settings.intentAnalysisParams),
    intentAnalysisTiming: normalizeIntentAnalysisTiming(settings.intentAnalysisTiming),
    chapterJudgeParamMode: normalizeAgentParamMode(settings.chapterJudgeParamMode),
    chapterJudgeParams: normalizeAgentRequestParams(settings.chapterJudgeParams),
    orchestratorParamMode: normalizeAgentParamMode(settings.orchestratorParamMode),
    orchestratorParams: normalizeAgentRequestParams(settings.orchestratorParams),
    speakerParamMode: normalizeAgentParamMode(settings.speakerParamMode),
    speakerParams: normalizeSpeakerRequestParams(settings.speakerParams),
    // ★ 静默开关只认真正的布尔值：非布尔（字符串 / 数字等）一律视为 false（不静默），
    //   避免脏数据把「出错可见」悄悄变成「出错不可见」。
    silentAgentErrors: settings.silentAgentErrors === true,
  };
}

export function mergeStoryRuntimeSettingsBlob(input: unknown, patch: Partial<StoryRuntimeSettings>): string {
  let parsed: any = {};
  try {
    parsed = JSON.parse(String(input || "{}"));
  } catch {
    parsed = {};
  }
  const root = parsed && typeof parsed === "object" ? parsed : {};
  const current = parseStoryRuntimeSettingsBlob(input);
  root[STORY_RUNTIME_SETTINGS_KEY] = {
    storyOrchestratorPayloadMode: normalizePayloadMode(
      patch.storyOrchestratorPayloadMode ?? current.storyOrchestratorPayloadMode,
    ),
    storyMemoryPayloadMode: normalizePayloadMode(
      patch.storyMemoryPayloadMode ?? current.storyMemoryPayloadMode,
    ),
    aiParamMode: normalizeAiParamMode(patch.aiParamMode ?? current.aiParamMode),
    usePublicContextSpeed: typeof patch.usePublicContextSpeed === "boolean"
      ? patch.usePublicContextSpeed
      : current.usePublicContextSpeed,
    aiTemperature: normalizeTemperature(
      patch.aiTemperature === undefined ? current.aiTemperature : patch.aiTemperature,
    ),
    aiTopP: normalizeTopP(
      patch.aiTopP === undefined ? current.aiTopP : patch.aiTopP,
    ),
    aiReasoningEffort: normalizeReasoningEffort(
      patch.aiReasoningEffort === undefined ? current.aiReasoningEffort : patch.aiReasoningEffort,
    ),
    aiMaxRetries: normalizeMaxRetries(
      patch.aiMaxRetries === undefined ? current.aiMaxRetries : patch.aiMaxRetries,
    ),
    ctxSpeakerTurns: normalizeIntRange(
      patch.ctxSpeakerTurns === undefined ? current.ctxSpeakerTurns : patch.ctxSpeakerTurns,
      1, 20,
    ),
    ctxSpeakerChars: normalizeIntRange(
      patch.ctxSpeakerChars === undefined ? current.ctxSpeakerChars : patch.ctxSpeakerChars,
      0, 8000,
    ),
    ctxOtherRoleCount: normalizeIntRange(
      patch.ctxOtherRoleCount === undefined ? current.ctxOtherRoleCount : patch.ctxOtherRoleCount,
      0, 20,
    ),
    ctxWorldBookBudget: normalizeIntRange(
      patch.ctxWorldBookBudget === undefined ? current.ctxWorldBookBudget : patch.ctxWorldBookBudget,
      0, 20000,
    ),
    speedTimeoutSeconds: normalizeIntRange(
      patch.speedTimeoutSeconds === undefined ? current.speedTimeoutSeconds : patch.speedTimeoutSeconds,
      0, 600,
    ),
    speedChunkSize: normalizeIntRange(
      patch.speedChunkSize === undefined ? current.speedChunkSize : patch.speedChunkSize,
      1, 200,
    ),
    speedChunkDelayMs: normalizeIntRange(
      patch.speedChunkDelayMs === undefined ? current.speedChunkDelayMs : patch.speedChunkDelayMs,
      0, 2000,
    ),
    fastCtxSpeakerTurns: normalizeIntRange(
      patch.fastCtxSpeakerTurns === undefined ? current.fastCtxSpeakerTurns : patch.fastCtxSpeakerTurns,
      1, 20,
    ),
    fastCtxSpeakerChars: normalizeIntRange(
      patch.fastCtxSpeakerChars === undefined ? current.fastCtxSpeakerChars : patch.fastCtxSpeakerChars,
      0, 8000,
    ),
    fastCtxOtherRoleCount: normalizeIntRange(
      patch.fastCtxOtherRoleCount === undefined ? current.fastCtxOtherRoleCount : patch.fastCtxOtherRoleCount,
      0, 20,
    ),
    fastCtxWorldBookBudget: normalizeIntRange(
      patch.fastCtxWorldBookBudget === undefined ? current.fastCtxWorldBookBudget : patch.fastCtxWorldBookBudget,
      0, 20000,
    ),
    fastSpeedTimeoutSeconds: normalizeIntRange(
      patch.fastSpeedTimeoutSeconds === undefined ? current.fastSpeedTimeoutSeconds : patch.fastSpeedTimeoutSeconds,
      0, 600,
    ),
    fastSpeedChunkSize: normalizeIntRange(
      patch.fastSpeedChunkSize === undefined ? current.fastSpeedChunkSize : patch.fastSpeedChunkSize,
      1, 200,
    ),
    fastSpeedChunkDelayMs: normalizeIntRange(
      patch.fastSpeedChunkDelayMs === undefined ? current.fastSpeedChunkDelayMs : patch.fastSpeedChunkDelayMs,
      0, 2000,
    ),
    eventProgressParamMode: normalizeAgentParamMode(
      patch.eventProgressParamMode === undefined ? current.eventProgressParamMode : patch.eventProgressParamMode,
    ),
    eventProgressParams: mergeAgentRequestParams(current.eventProgressParams, patch.eventProgressParams),
    intentAnalysisParamMode: normalizeAgentParamMode(
      patch.intentAnalysisParamMode === undefined ? current.intentAnalysisParamMode : patch.intentAnalysisParamMode,
    ),
    intentAnalysisParams: mergeAgentRequestParams(current.intentAnalysisParams, patch.intentAnalysisParams),
    intentAnalysisTiming: normalizeIntentAnalysisTiming(
      patch.intentAnalysisTiming === undefined ? current.intentAnalysisTiming : patch.intentAnalysisTiming,
    ),
    chapterJudgeParamMode: normalizeAgentParamMode(
      patch.chapterJudgeParamMode === undefined ? current.chapterJudgeParamMode : patch.chapterJudgeParamMode,
    ),
    chapterJudgeParams: mergeAgentRequestParams(current.chapterJudgeParams, patch.chapterJudgeParams),
    orchestratorParamMode: normalizeAgentParamMode(
      patch.orchestratorParamMode === undefined ? current.orchestratorParamMode : patch.orchestratorParamMode,
    ),
    orchestratorParams: mergeAgentRequestParams(current.orchestratorParams, patch.orchestratorParams),
    speakerParamMode: normalizeAgentParamMode(
      patch.speakerParamMode === undefined ? current.speakerParamMode : patch.speakerParamMode,
    ),
    speakerParams: mergeSpeakerRequestParams(current.speakerParams, patch.speakerParams),
    silentAgentErrors: typeof patch.silentAgentErrors === "boolean"
      ? patch.silentAgentErrors
      : current.silentAgentErrors,
  };
  return JSON.stringify(root);
}

/**
 * ★ 解析「公共上下文与接口速度」这组参数最终生效的值。
 *
 * 作用范围：角色发言器（上下文裁剪）、编排师与记忆管理（世界书预算）、
 * 全部文本模型调用（接口超时）、角色发言流式输出（分片）。
 *
 * 规则：只有勾选了「使用公共配置」才生效；没勾选时一律 null，
 * 保证各 Agent 行为与本功能改动前完全一致。
 */
export interface ResolvedPublicContextSpeed {
  /** 发言上下文条数（null = 沿用程序默认） */
  ctxSpeakerTurns: number | null;
  /** 发言上下文字符上限（null = 沿用程序默认） */
  ctxSpeakerChars: number | null;
  /** 同场角色数量上限（null = 沿用程序默认） */
  ctxOtherRoleCount: number | null;
  /** 世界书注入预算（null = 沿用程序默认） */
  ctxWorldBookBudget: number | null;
  /** 接口超时秒数（null / 0 = 不限制） */
  timeoutSeconds: number | null;
  /** 流式分片字数（null = 沿用程序默认） */
  chunkSize: number | null;
  /** 流式分片间隔毫秒（null = 沿用程序默认） */
  chunkDelayMs: number | null;
}

/**
 * 解析公共组参数（仅在勾选「使用公共配置」时有值）。
 *
 * @param settings 当前用户的运行时配置
 */
export function resolvePublicContextSpeed(settings: StoryRuntimeSettings): ResolvedPublicContextSpeed {
  const enabled = settings.usePublicContextSpeed === true;
  return {
    ctxSpeakerTurns: enabled ? settings.ctxSpeakerTurns : null,
    ctxSpeakerChars: enabled ? settings.ctxSpeakerChars : null,
    ctxOtherRoleCount: enabled ? settings.ctxOtherRoleCount : null,
    ctxWorldBookBudget: enabled ? settings.ctxWorldBookBudget : null,
    timeoutSeconds: enabled ? settings.speedTimeoutSeconds : null,
    chunkSize: enabled ? settings.speedChunkSize : null,
    chunkDelayMs: enabled ? settings.speedChunkDelayMs : null,
  };
}

/**
 * ★ 解析「AI 提示参数-上下文与接口速度」这组参数最终生效的值。
 *
 * 这组参数只作用于「玩家行动提示器」(play_tip)：
 * - 模式 unset（不设置）：跟随「使用公共配置」勾选状态；
 *   勾选 → 用公共组那组值；没勾 → 一律 null（play_tip 走代码原始默认值）。
 * - 模式 fast（极速）：用本模块自己填的那组，并让 play_tip 走快模型槽位。
 * - 模式 personalized（个性化）：用本模块自己填的那组，模型槽位照常。
 *
 * 返回值里的 null 表示"该项未设置，由调用方沿用程序代码里的默认值"。
 */
export interface ResolvedAiContextSpeed {
  /** 当前参数模式 */
  mode: StoryAiParamMode;
  /** 是否启用极速（play_tip 走快模型槽位 + 紧凑裁剪） */
  fastEnabled: boolean;
  /** 发言上下文条数（null = 沿用程序默认） */
  ctxSpeakerTurns: number | null;
  /** 发言上下文字符上限（null = 沿用程序默认） */
  ctxSpeakerChars: number | null;
  /** 同场角色数量上限（null = 沿用程序默认） */
  ctxOtherRoleCount: number | null;
  /** 世界书注入预算（null = 沿用程序默认） */
  ctxWorldBookBudget: number | null;
  /** 接口超时秒数（null / 0 = 不限制） */
  timeoutSeconds: number | null;
}

/**
 * 解析 play_tip 专属的上下文 / 接口速度参数。
 *
 * @param settings 当前用户的运行时配置
 */
export function resolveAiContextSpeed(settings: StoryRuntimeSettings): ResolvedAiContextSpeed {
  const mode = normalizeAiParamMode(settings.aiParamMode);
  const fastEnabled = mode === "fast";
  const useModuleValues = mode === "fast" || mode === "personalized";
  const publicResolved = resolvePublicContextSpeed(settings);
  return {
    mode,
    fastEnabled,
    ctxSpeakerTurns: useModuleValues ? settings.fastCtxSpeakerTurns : publicResolved.ctxSpeakerTurns,
    ctxSpeakerChars: useModuleValues ? settings.fastCtxSpeakerChars : publicResolved.ctxSpeakerChars,
    ctxOtherRoleCount: useModuleValues ? settings.fastCtxOtherRoleCount : publicResolved.ctxOtherRoleCount,
    ctxWorldBookBudget: useModuleValues ? settings.fastCtxWorldBookBudget : publicResolved.ctxWorldBookBudget,
    timeoutSeconds: useModuleValues ? settings.fastSpeedTimeoutSeconds : publicResolved.timeoutSeconds,
  };
}

/**
 * ★ 运行时配置的短时缓存。
 *
 * 一轮编排里四个编排 Agent 都会读一次配置，全读 DB 会多出 4 次查询。
 * 这里按用户缓存 3 秒：同一轮内多次读取只打一次 DB，
 * 保存配置时（saveStoryRuntimeSettings）会主动清掉缓存，保证改动立刻生效。
 */
const SETTINGS_CACHE_TTL_MS = 3000;
const settingsCache = new Map<number, { at: number; settings: StoryRuntimeSettings }>();

export async function getStoryRuntimeSettings(userId?: number): Promise<StoryRuntimeSettings> {
  const resolvedUserId = normalizeUserId(userId);
  if (!resolvedUserId) {
    return { ...DEFAULT_STORY_RUNTIME_SETTINGS };
  }
  const cached = settingsCache.get(resolvedUserId);
  if (cached && Date.now() - cached.at < SETTINGS_CACHE_TTL_MS) {
    return cached.settings;
  }
  const setting = await db("t_setting").where({ userId: resolvedUserId }).select("languageModel").first();
  const settings = parseStoryRuntimeSettingsBlob(setting?.languageModel) ?? { ...DEFAULT_STORY_RUNTIME_SETTINGS };
  settingsCache.set(resolvedUserId, { at: Date.now(), settings });
  return settings;
}

export async function saveStoryRuntimeSettings(
  patch: Partial<StoryRuntimeSettings>,
  userId?: number,
): Promise<StoryRuntimeSettings> {
  const resolvedUserId = normalizeUserId(userId);
  if (!resolvedUserId) {
    return { ...DEFAULT_STORY_RUNTIME_SETTINGS };
  }
  const setting = await db("t_setting").where({ userId: resolvedUserId }).first("id", "languageModel");
  const languageModel = mergeStoryRuntimeSettingsBlob(setting?.languageModel, patch);
  if (setting?.id) {
    await db("t_setting").where({ id: Number(setting.id) }).update({ languageModel });
  } else {
    const maxRow = await db("t_setting").max({ maxId: "id" }).first();
    const nextId = Number((maxRow as any)?.maxId || 0) + 1;
    await db("t_setting").insert({
      id: nextId,
      userId: resolvedUserId,
      tokenKey: "",
      imageModel: "{}",
      languageModel,
      projectId: null,
    });
  }
  // ★ 保存后立刻失效缓存：用户改完设置，下一次编排必须用新值。
  settingsCache.delete(resolvedUserId);
  return parseStoryRuntimeSettingsBlob(languageModel);
}
