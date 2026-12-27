/**
 * ★ 编排请求参数 —— 四个编排 Agent 的「上下文与接口速度」下发入口。
 *
 * 覆盖的四个 Agent（对应设置页「模型调整 → 编排请求参数」里的四组）：
 * - eventProgress：事件进度检测
 * - intentAnalysis：编排阶段意图分析
 * - chapterJudge：章节判定
 * - orchestrator：编排师
 *
 * 关键约束（贯穿本模块）：
 * 1. 默认（参数模式「不设置」且没勾「使用公共配置」）时，
 *    解析出来的全是 null，调用方据此走程序代码里的原始默认值，
 *    保证各 Agent 行为与本功能改动前完全一致。
 * 2. 极速 / 均衡档由程序内置，保证「加速的同时功能是正常的」：
 *    失败仍走各 Agent 原有的兜底分支，不会让主流程断掉。
 */
import {
  getStoryRuntimeSettings,
  normalizeIntentAnalysisTiming,
  resolveAgentRequestParams,
  type OrchestrationAgentKey,
  type ResolvedAgentRequestParams,
  type StoryAgentParamMode,
  type StoryIntentAnalysisTiming,
  type StoryRuntimeSettings,
} from "@/lib/storyRuntimeSettings";

/**
 * ★ 「接口超时覆盖」所需的最小参数形状。
 *
 * 编排 Agent（ResolvedAgentRequestParams）与角色发言（ResolvedSpeakerRequestParams）
 * 都满足这个形状，所以超时覆盖逻辑可以共用同一份实现，不必复制两套。
 */
export interface AgentTimeoutOverride {
  /** 当前参数模式（决定 custom 档没填超时要不要清掉公共组注入的值） */
  mode: StoryAgentParamMode;
  /** 接口超时秒数（null / 0 = 不覆盖） */
  speedTimeoutSeconds: number | null;
}

/**
 * 解析失败重试次数所需的最小参数形状（同上，供角色发言复用）。
 */
export interface AgentMaxRetriesOverride {
  /** 失败重试次数（null = 沿用调用点原值） */
  speedMaxRetries: number | null;
}

/**
 * 读取某个编排 Agent 最终生效的「上下文与接口速度」参数。
 *
 * @param userId 当前用户 id
 * @param agent  编排 Agent 标识
 */
export async function resolveAgentParams(
  userId: number | undefined,
  agent: OrchestrationAgentKey,
): Promise<ResolvedAgentRequestParams> {
  const settings = await getStoryRuntimeSettings(userId);
  return resolveAgentRequestParams(settings, agent);
}

/**
 * 把编排 Agent 的接口超时覆盖到模型配置上。
 *
 * - resolved.speedTimeoutSeconds 为 null / 0 时不动配置（沿用公共组或不限时）；
 * - 大于 0 时写入 timeoutMs（毫秒），由 ai.text 层转成 AbortSignal。
 *
 * 注意：getPromptAi 已经按公共组写过一次 timeoutMs，
 * 这里是对「该 Agent 自己的档位」的覆盖，未设置时不覆盖。
 *
 * ★ 「自定义」档的例外：用户没填超时 = 回到程序原始默认值（不限时），
 *   此时要把公共组注入的 timeoutMs 去掉，否则该 Agent 仍被公共组钳住，
 *   与「完全由用户填的值决定」不符。
 *
 * @param config   模型配置（可为空）
 * @param resolved 该 Agent 解析后的参数
 */
export function applyAgentTimeout(
  config: Record<string, unknown> | null | undefined,
  resolved: AgentTimeoutOverride,
): Record<string, unknown> | null | undefined {
  if (!config) return config;
  const timeoutSeconds = Number(resolved?.speedTimeoutSeconds ?? 0);
  if (resolved?.mode === "custom" && !(timeoutSeconds > 0)) {
    delete config.timeoutMs;
    return config;
  }
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    return config;
  }
  config.timeoutMs = Math.round(timeoutSeconds * 1000);
  return config;
}

/**
 * 解析该 Agent 最终生效的失败重试次数。
 *
 * - resolved.speedMaxRetries 为 null 时沿用调用点原本写死的值；
 * - 大于等于 0 时以解析值为准。
 *
 * ★ 这一项对「编排阶段意图分析」尤其关键：
 *   该调用点原本没有传 maxRetries，AI SDK 默认会重试 2 次（共 3 次请求），
 *   厂商不可用时就会白等十几秒。这里显式给出 0 即可关掉重试。
 *
 * @param resolved 该 Agent 解析后的参数
 * @param fallback 调用点原本写死的重试次数
 */
export function resolveAgentMaxRetries(
  resolved: AgentMaxRetriesOverride,
  fallback: number,
): number {
  const value = resolved?.speedMaxRetries;
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return fallback;
  }
  return Math.max(0, Math.round(Number(value)));
}

/**
 * 解析该 Agent 最终生效的世界书注入预算。
 *
 * - resolved.ctxWorldBookBudget 为 null 时沿用调用点原本的默认值；
 * - 大于等于 0 时以解析值为准。
 *
 * @param resolved 该 Agent 解析后的参数
 * @param fallback 调用点原本写死的世界书预算
 */
export function resolveAgentWorldBookBudget(
  resolved: ResolvedAgentRequestParams,
  fallback: number,
): number {
  const value = resolved?.ctxWorldBookBudget;
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return fallback;
  }
  return Math.max(0, Math.round(Number(value)));
}

/**
 * 解析该 Agent 最终生效的「最近对话条数」上限。
 *
 * - resolved.ctxRecentTurns 为 null 时沿用调用点原本的条数；
 * - 大于等于 1 时以解析值为准。
 *
 * @param resolved 该 Agent 解析后的参数
 * @param fallback 调用点原本写死的条数
 */
export function resolveAgentRecentTurns(
  resolved: ResolvedAgentRequestParams,
  fallback: number,
): number {
  const value = resolved?.ctxRecentTurns;
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return fallback;
  }
  return Math.max(1, Math.round(Number(value)));
}

/**
 * 读取当前用户的完整运行时配置（供需要多个字段的场景直接使用）。
 *
 * @param userId 当前用户 id
 */
export function getRuntimeSettings(userId: number | undefined): Promise<StoryRuntimeSettings> {
  return getStoryRuntimeSettings(userId);
}

/**
 * 读取「意图分类时机」的最终生效值。
 *
 * - userSpeech（用户说话，默认）：只在 addMessage 链路跑 AI 意图分类，编排链路跳过；
 * - orchestration（编排）：只在编排链路跑，addMessage 链路跳过；
 * - both（双重）：两条链路都跑（与该配置新增前的行为一致）。
 *
 * 两条链路的 # 命令快路径不受本开关影响（不调模型，零成本，始终执行）。
 *
 * @param userId 当前用户 id
 */
export async function resolveIntentAnalysisTiming(
  userId: number | undefined,
): Promise<StoryIntentAnalysisTiming> {
  const settings = await getStoryRuntimeSettings(userId);
  return normalizeIntentAnalysisTiming(settings.intentAnalysisTiming);
}
