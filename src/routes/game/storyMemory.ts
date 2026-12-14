/**
 * 事件链 v2 —— 记忆快照只读接口。
 *
 * 用途：
 * - 让前端能单独拉取「记忆」tab：记忆摘要、记忆事实、最后一次整理的消息游标；
 * - 记忆整理在主链里是后台异步的（scheduleSessionMemoryRefresh），
 *   前端需要知道"这一轮整理完了没有"（pending 标记）。
 *
 * 重要约定：
 * - 本接口**只读**，不触发记忆整理 AI，也不写 state。
 */
import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import { error, success } from "@/lib/responseFormat";
import { getGameDb } from "@/lib/gameEngine";
import { buildMemoryPanel } from "@/modules/game-runtime/services/StoryPanelService";
import { loadPanelSessionContext } from "@/modules/game-runtime/services/panelSessionShared";

const router = express.Router();

/**
 * POST /game/story_memory
 *
 * 入参：{ sessionId: string }
 * 出参：{ summary, facts[], lastMessageId, updateTime, pending, generatedAt }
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
      // 取最新消息 id：记忆游标落后于它，说明还有一轮没整理完
      const latestMessageRow = await getGameDb()("t_sessionMessage")
        .where({ sessionId })
        .orderBy("id", "desc")
        .first();
      const latestMessageId = Number(latestMessageRow?.id || 0);
      const panel = buildMemoryPanel(context.state, latestMessageId);
      return res.status(200).send(success({
        ...panel,
        generatedAt: Date.now(),
      }));
    } catch (err) {
      console.error("[story_memory] 失败", err);
      return res.status(500).send(error(String((err as Error)?.message || "获取记忆快照失败")));
    }
  },
);
