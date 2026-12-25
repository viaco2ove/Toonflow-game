import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import { error, success } from "@/lib/responseFormat";
import {
  addSessionMessage,
  isSessionServiceError,
} from "@/modules/game-runtime/services/SessionService";
import {
  resolveAgentWarnings,
  runWithAgentDiagnostics,
} from "@/modules/game-runtime/services/agentDiagnostics";
import u from "@/utils";

const router = express.Router();

export default router.post(
  "/",
  validateFields({
    sessionId: z.string(),
    roleType: z.enum(["player", "narrator", "npc", "system"]).optional().nullable(),
    role: z.string().optional().nullable(),
    content: z.string(),
    eventType: z.string().optional().nullable(),
    meta: z.any().optional().nullable(),
    attrChanges: z
      .array(
        z.object({
          entityType: z.string().optional().nullable(),
          entityId: z.string().optional().nullable(),
          field: z.string().optional().nullable(),
          value: z.any().optional(),
          source: z.string().optional().nullable(),
        }),
      )
      .optional()
      .nullable(),
    saveSnapshot: z.boolean().optional().nullable(),
    orchestrate: z.boolean().optional().nullable(),
  }),
  async (req, res) => {
    try {
      // ★ 中间 Agent 异常诊断：
      //   意图分析（以及小游戏链上的事件进度判定）跑在这条链上，
      //   同样要按「中间 agent 异常静默」开关决定要不要透出给前端。
      const { result, diagnostics } = await runWithAgentDiagnostics(() => addSessionMessage({
        sessionId: req.body.sessionId,
        roleType: req.body.roleType,
        role: req.body.role,
        content: req.body.content,
        eventType: req.body.eventType,
        meta: req.body.meta,
        attrChanges: req.body.attrChanges,
        saveSnapshot: req.body.saveSnapshot,
        orchestrate: req.body.orchestrate,
      }));
      const agentWarnings = await resolveAgentWarnings(diagnostics, Number((req as any)?.user?.id || 0));
      if (agentWarnings.length) {
        (result as unknown as Record<string, unknown>).agentWarnings = agentWarnings;
      }
      res.status(200).send(success(result));
    } catch (err) {
      if (isSessionServiceError(err)) {
        return res.status(err.status).send(error(err.message));
      }
      res.status(500).send(error(u.error(err).message));
    }
  },
);
