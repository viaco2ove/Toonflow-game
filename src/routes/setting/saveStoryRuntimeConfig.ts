import express from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
import { saveStoryRuntimeSettings } from "@/lib/storyRuntimeSettings";

const router = express.Router();

/**
 * 单个编排 Agent 的「上下文与接口速度」参数校验形状。
 *
 * 全部字段可传 null（表示"未设置"，沿用程序代码里的原始默认值）。
 */
const agentRequestParamsShape = z.object({
  ctxWorldBookBudget: z.number().min(0).max(200000).nullable().optional(),
  ctxRecentTurns: z.number().min(1).max(50).nullable().optional(),
  speedTimeoutSeconds: z.number().min(0).max(600).nullable().optional(),
  speedMaxRetries: z.number().min(0).max(5).nullable().optional(),
});

/**
 * 角色发言「上下文与接口速度」参数校验形状。
 *
 * 与编排 Agent 的四字段不同：角色发言的最近对话是「条数 + 字符上限」双控，
 * 另外多出「其他角色关键信息条数」与「深度回忆召回预算档位」两项。
 */
const speakerRequestParamsShape = z.object({
  ctxSpeakerTurns: z.number().min(1).max(20).nullable().optional(),
  ctxSpeakerChars: z.number().min(0).max(8000).nullable().optional(),
  ctxOtherRoleCount: z.number().min(0).max(20).nullable().optional(),
  ctxOtherRoleKeyInfoCount: z.number().min(0).max(20).nullable().optional(),
  ctxWorldBookBudget: z.number().min(0).max(20000).nullable().optional(),
  speakerRecallBudget: z.enum(["off", "onCompact", "onStandard"]).nullable().optional(),
  speedTimeoutSeconds: z.number().min(0).max(600).nullable().optional(),
  speedMaxRetries: z.number().min(0).max(5).nullable().optional(),
});

/**
 * 保存故事运行时配置（提示词配置页「模型调整」标签页使用）。
 *
 * 字段：
 * - storyOrchestratorPayloadMode / storyMemoryPayloadMode：编排师、记忆管理的载荷模式
 * - aiParamMode：上下文与接口速度的参数模式（unset 不设置 / fast 极速 / personalized 个性化）
 * - aiTemperature / aiTopP / aiReasoningEffort：AI 提示参数，传 null 表示跟随模型配置
 * - aiMaxRetries：角色发言失败重试次数，null 表示沿用程序默认（0）
 */
export default router.post(
  "/",
  validateFields({
    storyOrchestratorPayloadMode: z.enum(["compact", "advanced"]).optional(),
    storyMemoryPayloadMode: z.enum(["compact", "advanced"]).optional(),
    aiParamMode: z.enum(["unset", "fast", "personalized"]).optional(),
    usePublicContextSpeed: z.boolean().optional(),
    aiTemperature: z.number().min(0).max(2).nullable().optional(),
    aiTopP: z.number().min(0).max(1).nullable().optional(),
    aiReasoningEffort: z.enum(["none", "minimal", "low", "medium", "high"]).nullable().optional(),
    aiMaxRetries: z.number().min(0).max(5).nullable().optional(),
    ctxSpeakerTurns: z.number().min(1).max(20).nullable().optional(),
    ctxSpeakerChars: z.number().min(0).max(8000).nullable().optional(),
    ctxOtherRoleCount: z.number().min(0).max(20).nullable().optional(),
    ctxWorldBookBudget: z.number().min(0).max(20000).nullable().optional(),
    speedTimeoutSeconds: z.number().min(0).max(600).nullable().optional(),
    speedChunkSize: z.number().min(1).max(200).nullable().optional(),
    speedChunkDelayMs: z.number().min(0).max(2000).nullable().optional(),
    fastCtxSpeakerTurns: z.number().min(1).max(20).nullable().optional(),
    fastCtxSpeakerChars: z.number().min(0).max(8000).nullable().optional(),
    fastCtxOtherRoleCount: z.number().min(0).max(20).nullable().optional(),
    fastCtxWorldBookBudget: z.number().min(0).max(20000).nullable().optional(),
    fastSpeedTimeoutSeconds: z.number().min(0).max(600).nullable().optional(),
    fastSpeedChunkSize: z.number().min(1).max(200).nullable().optional(),
    fastSpeedChunkDelayMs: z.number().min(0).max(2000).nullable().optional(),
    // ★ 编排请求参数：四个编排 Agent 各自的参数模式与「上下文与接口速度」。
    eventProgressParamMode: z.enum(["unset", "fast", "balanced", "custom"]).optional(),
    eventProgressParams: agentRequestParamsShape.optional(),
    intentAnalysisParamMode: z.enum(["unset", "fast", "balanced", "custom"]).optional(),
    intentAnalysisParams: agentRequestParamsShape.optional(),
    // ★ 意图分类时机：userSpeech 用户说话（默认）/ orchestration 编排 / both 双重
    intentAnalysisTiming: z.enum(["userSpeech", "orchestration", "both"]).optional(),
    chapterJudgeParamMode: z.enum(["unset", "fast", "balanced", "custom"]).optional(),
    chapterJudgeParams: agentRequestParamsShape.optional(),
    orchestratorParamMode: z.enum(["unset", "fast", "balanced", "custom"]).optional(),
    orchestratorParams: agentRequestParamsShape.optional(),
    // ★ 角色发言请求参数：第 5 组，字段结构与四个编排 Agent 不同，单独一套形状
    speakerParamMode: z.enum(["unset", "fast", "balanced", "custom"]).optional(),
    speakerParams: speakerRequestParamsShape.optional(),
    // ★ 中间 agent 异常静默（默认 false = 不静默，出错时前端可见）
    silentAgentErrors: z.boolean().optional(),
  }),
  async (req, res) => {
    const userId = Number((req as any)?.user?.id || 0);
    const result = await saveStoryRuntimeSettings({
      storyOrchestratorPayloadMode: req.body.storyOrchestratorPayloadMode,
      storyMemoryPayloadMode: req.body.storyMemoryPayloadMode,
      aiParamMode: req.body.aiParamMode,
      usePublicContextSpeed: req.body.usePublicContextSpeed,
      aiTemperature: req.body.aiTemperature,
      aiTopP: req.body.aiTopP,
      aiReasoningEffort: req.body.aiReasoningEffort,
      aiMaxRetries: req.body.aiMaxRetries,
      ctxSpeakerTurns: req.body.ctxSpeakerTurns,
      ctxSpeakerChars: req.body.ctxSpeakerChars,
      ctxOtherRoleCount: req.body.ctxOtherRoleCount,
      ctxWorldBookBudget: req.body.ctxWorldBookBudget,
      speedTimeoutSeconds: req.body.speedTimeoutSeconds,
      speedChunkSize: req.body.speedChunkSize,
      speedChunkDelayMs: req.body.speedChunkDelayMs,
      fastCtxSpeakerTurns: req.body.fastCtxSpeakerTurns,
      fastCtxSpeakerChars: req.body.fastCtxSpeakerChars,
      fastCtxOtherRoleCount: req.body.fastCtxOtherRoleCount,
      fastCtxWorldBookBudget: req.body.fastCtxWorldBookBudget,
      fastSpeedTimeoutSeconds: req.body.fastSpeedTimeoutSeconds,
      fastSpeedChunkSize: req.body.fastSpeedChunkSize,
      fastSpeedChunkDelayMs: req.body.fastSpeedChunkDelayMs,
      eventProgressParamMode: req.body.eventProgressParamMode,
      eventProgressParams: req.body.eventProgressParams,
      intentAnalysisParamMode: req.body.intentAnalysisParamMode,
      intentAnalysisParams: req.body.intentAnalysisParams,
      intentAnalysisTiming: req.body.intentAnalysisTiming,
      chapterJudgeParamMode: req.body.chapterJudgeParamMode,
      chapterJudgeParams: req.body.chapterJudgeParams,
      orchestratorParamMode: req.body.orchestratorParamMode,
      orchestratorParams: req.body.orchestratorParams,
      speakerParamMode: req.body.speakerParamMode,
      speakerParams: req.body.speakerParams,
      silentAgentErrors: req.body.silentAgentErrors,
    }, userId);
    res.status(200).send(success(result));
  },
);
