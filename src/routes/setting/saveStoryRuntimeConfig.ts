import express from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
import { saveStoryRuntimeSettings } from "@/lib/storyRuntimeSettings";

const router = express.Router();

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
    }, userId);
    res.status(200).send(success(result));
  },
);
