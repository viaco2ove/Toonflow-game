import express from "express";
import u from "@/utils";
import { error, success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
import { z } from "zod";
import { clearTaskPromptCache } from "@/modules/game-runtime/agents/taskMode/loadTaskPrompt";
const router = express.Router();

// 更新提示词
export default router.post(
  "/",
  validateFields({
    id: z.number(),
    customValue: z.string(),
    code: z.string(),
  }),
  async (req, res) => {
    const { id, customValue, code } = req.body;
    const userId = Number((req as any)?.user?.id || 0);
    const storyPromptCodes = new Set([
      "story-main",
      "story-orchestrator",
      "story-orchestrator-compact",
      "story-orchestrator-advanced",
      // 极速 / 均衡档专用正文（迁移 20261227_000002 补进表里，与上面几条同权：仅管理员可改）
      "story-orchestrator-fast",
      "story-orchestrator-balanced",
      "story-speaker",
      "story-speaker-fast",
      "story-speaker-balanced",
      "story-memory",
      "story-chapter",
      "story-event-progress",
      "story-mini-game",
      "story-mini-game-battle",
      "story-mini-game-fishing",
      "story-mini-game-werewolf",
      "story-mini-game-cultivation",
      "story-mini-game-mining",
      "story-mini-game-research-skill",
      "story-mini-game-alchemy",
      "story-mini-game-upgrade-equipment",
      "story-safety",
      "intent-analyzer",
      "task-progress-agent",
      "task-director-agent",
      "task-speaker-agent",
      "task-completion-agent",
    ]);

    if (storyPromptCodes.has(String(code || "")) && userId !== 1) {
      return res.status(403).send(error("仅管理员可编辑 AI 故事提示词"));
    }

    await u
      .db("t_prompts")
      .update({
        customValue: customValue,
      })
      .where("id", id);

    // 清除任务模式 prompt 缓存，确保下次调用读取最新版本
    clearTaskPromptCache();

    res.status(200).send(success({ message: "更新提示词成功" }));
  },
);
