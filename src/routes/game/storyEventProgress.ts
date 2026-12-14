/**
 * 事件链 v2 —— 事件进度只读接口。
 *
 * 用途：
 * - 让前端能单独拉取「当前事件 + 事件链窗口」，而不必拉整个 storyInfo；
 * - 事件链 v2 的展开面板需要显示 5 行记录（当前事件为倒数第 3 条，
 *   倒数 4、5 是将要发生的事件），本接口直接返回这个窗口。
 *
 * 重要约定：
 * - 本接口**只读**，不调用 AI#2 事件进度检测，也不写 state。
 * - 事件判定仍由主链（addMessage / 编排前置校准）触发，
 *   本接口只负责把「已经算好的结果」暴露给前端，保证前端可感知而不重复消耗 AI。
 */
import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import { error, success } from "@/lib/responseFormat";
import { buildEventChainPanel } from "@/modules/game-runtime/services/StoryPanelService";
import { loadPanelSessionContext } from "@/modules/game-runtime/services/panelSessionShared";

const router = express.Router();

/**
 * POST /game/story_event_progress
 *
 * 入参：{ sessionId: string }
 * 出参：{ current, window, progress, generatedAt }
 *   - current：当前事件（未完成的事件）
 *   - window：事件链窗口（当前事件为倒数第 3 条，后 2 条为将要发生的事件）
 *   - progress：{ current, total } 用于显示 i/n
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
      const panel = buildEventChainPanel(context.state, context.chapter);
      return res.status(200).send(success({
        ...panel,
        generatedAt: Date.now(),
      }));
    } catch (err) {
      console.error("[story_event_progress] 失败", err);
      return res.status(500).send(error(String((err as Error)?.message || "获取事件进度失败")));
    }
  },
);
