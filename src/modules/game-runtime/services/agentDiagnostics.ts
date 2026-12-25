/**
 * ★ 中间 Agent 异常诊断收集器。
 *
 * 背景（设计文档 V3）：
 * 事件进度 / 编排阶段意图分析 / 章节判定 / 编排师 这四个中间环节，
 * 失败时原本只会走各自的兜底分支，用户完全感知不到。
 * 本模块把它们的失败原因收集起来，随编排响应一起返回给前端，
 * 让用户能看见「哪个环节出的问题」；勾选了「中间 agent 异常静默」则不返回。
 *
 * 实现方式：用 AsyncLocalStorage 承载「本次编排请求」的诊断集合，
 * 这样四个 Agent 分布在不同模块/不同 await 分支里也能共享同一份收集器，
 * 且并发请求之间互不污染。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { getStoryRuntimeSettings } from "@/lib/storyRuntimeSettings";

/** 单条中间 Agent 异常诊断。 */
export interface AgentDiagnostic {
  /** 环节标识：eventProgress / intentAnalysis / chapterJudge / orchestrator */
  stage: string;
  /** 失败原因（已截断，避免把整段堆栈塞给前端） */
  message: string;
  /** 发生时间戳（毫秒） */
  at: number;
}

const diagnosticsStore = new AsyncLocalStorage<AgentDiagnostic[]>();

/**
 * 在给定的异步上下文里收集中间 Agent 异常。
 *
 * 回调返回的诊断数组就是本次请求收集到的全部异常。
 *
 * @param callback 需要在诊断收集上下文中执行的异步逻辑
 */
export async function runWithAgentDiagnostics<T>(
  callback: () => Promise<T>,
): Promise<{ result: T; diagnostics: AgentDiagnostic[] }> {
  const diagnostics: AgentDiagnostic[] = [];
  const result = await diagnosticsStore.run(diagnostics, callback);
  return { result, diagnostics };
}

/**
 * 记录一条中间 Agent 异常。
 *
 * 不在收集上下文里时（例如后台任务独立调用）静默忽略，不影响主流程。
 *
 * @param stage   环节标识
 * @param message 失败原因
 */
export function recordAgentDiagnostic(stage: string, message: string): void {
  const diagnostics = diagnosticsStore.getStore();
  if (!diagnostics) return;
  const text = String(message || "").trim();
  if (!text) return;
  diagnostics.push({
    stage: String(stage || "unknown"),
    message: text.length > 200 ? `${text.slice(0, 200)}…` : text,
    at: Date.now(),
  });
}

/**
 * 把诊断数组转成前端可展示的提示文案。
 *
 * @param diagnostics 诊断数组
 */
export function formatAgentDiagnostics(diagnostics: AgentDiagnostic[]): string[] {
  if (!Array.isArray(diagnostics)) return [];
  const stageNames: Record<string, string> = {
    eventProgress: "事件进度检测",
    intentAnalysis: "编排阶段意图分析",
    chapterJudge: "章节判定",
    orchestrator: "编排师",
  };
  return diagnostics
    .filter((item) => item && item.stage)
    .map((item) => {
      const name = stageNames[item.stage] || item.stage;
      // 文案里带「失败」：前端 App.vue 的 isImportantNotice 认这个词，
      // 命中后提示会一直留着等用户关闭，不会 1.2 秒后自动消失。
      return `${name}失败：${item.message}`;
    });
}

/**
 * ★ 把诊断转成给前端的提示文案，并遵守「中间 agent 异常静默」开关。
 *
 * - 勾选了静默 → 返回空数组（前端什么也看不到，与改动前行为一致）；
 * - 没勾静默（默认）→ 返回每条异常的中文提示。
 *
 * @param diagnostics 本次编排收集到的诊断
 * @param userId      当前用户 id（用于读取该用户的静默开关）
 */
export async function resolveAgentWarnings(
  diagnostics: AgentDiagnostic[],
  userId?: number,
): Promise<string[]> {
  if (!Array.isArray(diagnostics) || !diagnostics.length) return [];
  try {
    const settings = await getStoryRuntimeSettings(userId);
    if (settings.silentAgentErrors === true) return [];
  } catch {
    // 读配置失败时按「不静默」处理：宁可多提示，也不要把用户的错误藏起来。
  }
  return formatAgentDiagnostics(diagnostics);
}
