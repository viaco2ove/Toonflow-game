/**
 * 意图分析 Agent — 主入口
 *
 * 流程：
 *  1) fast path: detectCommand() 正则匹配 (T1.1, < 5ms)
 *  2) slow path: AI 分类 (analyzeIntentWithAi, T3.x)
 *
 * T1 阶段只实现 fast path。T3 阶段补 AI 兜底链。
 */

import { detectCommand, INTENT_PATTERNS, type IntentLabel } from "./commandPatterns";
import { analyzeIntentWithAi, type IntentContext, type IntentResult, type IntentType } from "./IntentClassifier";

// 重新导出便于上层使用
export { detectCommand, INTENT_PATTERNS } from "./commandPatterns";
export type { IntentLabel } from "./commandPatterns";
export { analyzeIntentWithAi } from "./IntentClassifier";
export type { IntentContext, IntentResult, IntentType };

/**
 * 意图分析的统一入参。
 * 第一阶段只用 playerMessage，其他字段留作 AI 兜底阶段使用。
 */
export interface IntentAnalyzerContext extends IntentContext {}

/**
 * 意图分析统一返回。
 * 第一阶段只可能返回 confidence = 1.0（命令命中）；AI 兜底阶段会返回 0~1 的置信度。
 */
export interface IntentAnalyzerResult {
  intent: IntentLabel | IntentType;
  confidence: number;
  params: Record<string, string | null | unknown>;
  reasoning?: string;
  path: "command" | "embed" | "ai" | "fallback";
}

/**
 * 第一阶段实现的 fast path 意图分析。
 *
 * 命中命令：返回 { intent, confidence: 1.0, params }
 * 未命中命令：返回 null（第二阶段会接 AI 兜底链）
 */
export function analyzeIntent(ctx: IntentAnalyzerContext): IntentAnalyzerResult | null {
  const message = String(ctx.playerMessage || "").trim();
  if (!message) return null;
  const result = detectCommand(message);
  if (result) {
    return {
      intent: result.intent as IntentLabel,
      confidence: result.confidence,
      params: result.params,
      path: "command",
    };
  }
  return null;
}

/**
 * T3 阶段实现的 slow path 意图分析（AI 兜底）。
 *
 * 命令未命中 → 先检查是否走快路径（"." 或 ≤2 字非 # 开头 → normal_dialog，不调 AI）
 * → 否则 analyzeIntentWithAi → 用户配置的模型 → normal_dialog 兜底
 */
export async function analyzeIntentWithAiFallback(
  ctx: IntentAnalyzerContext,
): Promise<IntentAnalyzerResult> {
  const message = String(ctx.playerMessage || "").trim();
  // ★ 快路径: "." 或 ≤2 字且非 # 开头 → 不可能是游戏/任务指令，直接当普通对话
  if (!message || (message === ".") || (message.length <= 2 && !message.startsWith("#"))) {
    return {
      intent: "normal_dialog",
      confidence: 1.0,
      params: {},
      reasoning: `快路径: 消息 "${message || "(空)"}" 无实质内容，跳过意图分类 AI`,
      path: "fallback",
    };
  }
  // ★ 显式 # 命令保护：能走到这里说明快路径 detectCommand() 没命中任何任务命令
  //   （如插件/小游戏命令 #末日车队、#退出 等）。这类 "#xxx" 绝不能再交给 AI 分类，
  //   否则 AI 会把 "#xxx" 当成用户要创建的任务名，返回 create_task 误建自由任务。
  if (message.startsWith("#")) {
    return {
      intent: "normal_dialog",
      confidence: 1.0,
      params: {},
      reasoning: `快路径: "#" 开头命令未命中任务命令，跳过 AI 意图分类`,
      path: "fallback",
    };
  }
  const result = await analyzeIntentWithAi(ctx);
  return {
    intent: result.intent as IntentLabel | IntentType,
    confidence: result.confidence,
    reasoning: result.reasoning,
    params: result.params as Record<string, string | null>,
    path: result.path,
  };
}