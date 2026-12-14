/**
 * 事件链 v2 —— 章节判定只读接口。
 *
 * 用途：
 * - 让前端能单独拉取「章节判定」面板：已发生的事实（最多 3 条）+
 *   失败预测 / 成功预测 / 缓和预测；
 * - 事件链 v2 明确要求章节判定把这三种预测暴露出来，让玩家能感知
 *   "接下来怎么做会导致失败/成功/继续推进"。
 *
 * 重要约定：
 * - 本接口**只读**，不调用 AI#3 章节判定，也不写 state。
 * - 章节判定仍由主链（/game/orchestration 的并发仲裁）触发，
 *   本接口只负责把「已经算好的结论」暴露给前端。
 */
import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import { error, success } from "@/lib/responseFormat";
import { buildChapterJudgePanel } from "@/modules/game-runtime/services/StoryPanelService";
import { loadPanelSessionContext } from "@/modules/game-runtime/services/panelSessionShared";

const router = express.Router();

/**
 * POST /game/story_chapter
 *
 * 入参：{ sessionId: string }
 * 出参：{
 *   outcome, reason, matchedRule, nextChapterId,
 *   facts[], failurePrediction, successPrediction, neutralPrediction,
 *   guideSummary, guideFacts[], judgedAt
 * }
 */
export default router.post(
  "/",
  validateFields({
    sessionId: z.string().min(1),
  }),
  async (req, res) => {
    const sessionId = String(req.body.sessionId || "").trim();
    if (!sessionId) {
      return res.status(400).send(error("sessionId 不能为空"));
    }
    try {
      const userId = Number((req as any)?.user?.id || 0);
      if (!Number.isFinite(userId) || userId <= 0) {
        return res.status(401).send(error("用户未登录"));
      }
      const context = await loadPanelSessionContext(sessionId, userId);
      if (!context) {
        return res.status(404).send(error("会话不存在或无权访问"));
      }
      const panel = buildChapterJudgePanel(context.state, context.chapter);
      return res.status(200).send(success({
        ...panel,
        // 章节状态一并返回，前端可据此显示"本章已完结/失败"提示
        sessionStatus: context.sessionStatus,
        generatedAt: Date.now(),
      }));
    } catch (err) {
      console.error("[story_chapter] 失败", err);
      return res.status(500).send(error(String((err as Error)?.message || "获取章节判定失败")));
    }
  },
);
