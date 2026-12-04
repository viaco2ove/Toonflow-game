/**
 * POST /plugin/agentRun — 插件 agent 调试运行接口
 *
 * 用途：dev-host 拟真宿主桩（`npm run debug -- --story xxx --conn`）跑在浏览器里，
 *   自身没有 LLM 通道，必须让后端代跑插件 agent，才能验证「安装后由插件 entry.ts
 *   通过 ctx.tsApi.agent.run 直连大模型」的同一条链路。
 *   整改后走通用 PluginAiChannel（按 input 契约路由 text/image，宿主不认识插件业务）。
 *
 * 入参：{ agentName, input, aiConfigKey? }   // agentName 仅日志标识
 * 出参：{ code:200, data:{ ok, output, error } }
 */
import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import { error, success } from "@/lib/responseFormat";
import { runPluginAiChannel } from "@/lib/plugins/PluginAiChannel";

const router = express.Router();

export default router.post(
  "/",
  validateFields({
    agentName: z.string().min(1),
    input: z.record(z.string(), z.any()).optional(),
    aiConfigKey: z.string().optional(),
  }),
  async (req, res) => {
    const { agentName, input, aiConfigKey } = req.body as {
      agentName: string;
      input?: Record<string, unknown>;
      aiConfigKey?: string;
    };
    try {
      const r = await runPluginAiChannel(
        (input || {}) as any,
        aiConfigKey || "storyMiniGameModel",
        agentName,
      );
      res.status(200).send(success(r));
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(500).send(error(`插件 agent 运行失败：${msg}`));
    }
  }
);
