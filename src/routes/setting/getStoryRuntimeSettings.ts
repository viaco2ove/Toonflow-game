import express from "express";
import { success } from "@/lib/responseFormat";
import { getStoryRuntimeSettings } from "@/lib/storyRuntimeSettings";

const router = express.Router();

/**
 * 读取故事运行时配置（提示词配置页「模型调整」标签页使用）。
 *
 * 返回值里所有 AI 提示参数为 null 时表示"跟随模型配置 / 程序代码默认值"，
 * 前端据此显示占位提示，而不是当成 0 处理。
 */
export default router.post("/", async (req, res) => {
  const userId = Number((req as any)?.user?.id || 0);
  const settings = await getStoryRuntimeSettings(userId);
  res.status(200).send(success(settings));
});
