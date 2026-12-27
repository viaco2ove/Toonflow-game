import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import { error, success } from "@/lib/responseFormat";
import { getGameDb, nowTs, parseJsonSafe, toJsonText } from "@/lib/gameEngine";

const router = express.Router();

/**
 * 会话级"深度回忆"开关（角色发言时是否翻查更早的角色专属记忆）。
 *
 * 存放位置：`state.vars.speakerRecall = { enabled, updatedAt }`
 *   - 放 state.vars 而不是新增列：零迁移，和 timeMode / weatherMode 同一套读写习惯，
 *     会话导出/导入天然带上；
 *   - 只影响"查多深"（配额、候选上限），不影响"查不查"的权限与可见性。
 *
 * 鉴权：currentUserId 必须匹配 t_gameSession.userId。
 *
 * 注意：回溯（revisitMessage）会用旧快照整块覆盖 stateJson，
 * 那里已显式保留本开关，避免"回溯一步、开关自己关了"。
 */
router.post("/", validateFields({
  sessionId: z.string().min(1),
  enabled: z.boolean(),
}), async (req: any, res: any) => {
  try {
    const { sessionId, enabled } = req.body;
    const db = getGameDb();
    const currentUserId = Number(req?.user?.id || 0);
    if (!Number.isFinite(currentUserId) || currentUserId <= 0) {
      return res.status(401).send(error("用户未登录"));
    }
    const sessionIdValue = String(sessionId || "").trim();
    const row = await db("t_gameSession")
      .where({ sessionId: sessionIdValue, userId: currentUserId })
      .first();
    if (!row) {
      return res.status(404).send(error("会话不存在"));
    }

    const state = parseJsonSafe<Record<string, any>>(row.stateJson, {}) || {};
    // vars 是运行态杂项的公共容器，缺失时补一个空对象，避免往下取属性抛错
    if (!state.vars || typeof state.vars !== "object") {
      state.vars = {};
    }
    const updatedAt = nowTs();
    state.vars.speakerRecall = {
      enabled: Boolean(enabled),
      updatedAt,
    };

    await db("t_gameSession")
      .where({ sessionId: sessionIdValue, userId: currentUserId })
      .update({
        stateJson: toJsonText(state, {}),
        updateTime: nowTs(),
      });

    res.send(success({
      enabled: Boolean(enabled),
      updatedAt,
    }));
  } catch (err: any) {
    res.status(500).send(error(err?.message || String(err)));
  }
});

export default router;
