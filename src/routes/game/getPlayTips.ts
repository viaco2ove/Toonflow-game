import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import {
  setupNdjsonResponseHeaders,
  writeStreamLine,
} from "@/lib/streamResponse";
import {
  generatePlayTips,
  isSessionServiceError,
} from "@/modules/game-runtime/services/SessionService";

const router = express.Router();

/**
 * 玩家行动提示器接口（流式）。
 *
 * 每次点击 play-tip-fab 都会调用一次，返回 3 条第一人称的可执行行动提示。
 * 失败时由 service 层兜底返回 3 条中性文案，前端永远拿得到非空数组。
 *
 * 入参：{ sessionId: string }
 *
 * NDJSON 事件：
 * - start：{ count: number }            流开始
 * - tip：  { index: number, text: string } 某条提示已生成（模型边写边推）
 * - done： { tips: string[], source: "ai" | "fallback", latencyMs: number } 最终结果（权威值）
 * - error：{ message: string }          失败
 *
 * 说明：done 里的 tips 是权威结果，前端应以它为准覆盖已经收到的增量 tip。
 */
export default router.post(
  "/",
  validateFields({
    sessionId: z.string().min(1),
  }),
  async (req, res) => {
    setupNdjsonResponseHeaders(res);

    const sessionId = String(req.body.sessionId || "").trim();
    if (!sessionId) {
      writeStreamLine(res, { type: "error", data: { message: "sessionId 不能为空" } });
      res.end();
      return;
    }
    try {
      writeStreamLine(res, { type: "start", data: { count: 3 } });
      const result = await generatePlayTips(sessionId, {
        onTip: (tip: string, index: number) => {
          writeStreamLine(res, { type: "tip", data: { index, text: tip } });
        },
      });
      writeStreamLine(res, {
        type: "done",
        data: {
          tips: result.tips,
          source: result.source,
          latencyMs: result.latencyMs,
        },
      });
    } catch (err) {
      if (isSessionServiceError(err)) {
        writeStreamLine(res, { type: "error", data: { message: err.message, status: err.status } });
      } else {
        console.error("[getPlayTips] 失败", err);
        writeStreamLine(res, {
          type: "error",
          data: { message: String((err as Error)?.message || "获取提示失败") },
        });
      }
    } finally {
      res.end();
    }
  },
);
