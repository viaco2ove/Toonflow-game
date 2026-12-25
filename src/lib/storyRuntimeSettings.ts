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
   * - ctxWorldBookBudget：世界书注入的字符预算（程序默认 2000）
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

export async function getStoryRuntimeSettings(userId?: number): Promise<StoryRuntimeSettings> {
  const resolvedUserId = normalizeUserId(userId);
  if (!resolvedUserId) {
    return { ...DEFAULT_STORY_RUNTIME_SETTINGS };
  }
  const setting = await db("t_setting").where({ userId: resolvedUserId }).select("languageModel").first();
  return parseStoryRuntimeSettingsBlob(setting?.languageModel) ?? { ...DEFAULT_STORY_RUNTIME_SETTINGS };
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
  return parseStoryRuntimeSettingsBlob(languageModel);
}
