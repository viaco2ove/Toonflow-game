import express from "express";
import u from "@/utils";
import { z } from "zod";
import { error, success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
const router = express.Router();

const DEDICATED_AVATAR_MATTING_MANUFACTURERS = new Set(["bria", "aliyun_imageseg", "tencent_ci", "local_birefnet", "local_modnet"]);

const SLOT_CONFIG_RULES: Record<string, { type: "text" | "image" | "voice" | "voice_design" | "voice_clone" | "embedding"; modelType?: "asr" | "tts"; manufacturer?: string | string[] }> = {
  storyboardAgent: { type: "text" },
  outlineScriptAgent: { type: "text" },
  assetsPrompt: { type: "text" },
  generateScript: { type: "text" },
  videoPrompt: { type: "text" },
  storyOrchestratorModel: { type: "text" },
  storyFastSpeakerModel: { type: "text" },
  storySpeakerModel: { type: "text" },
  storyMemoryModel: { type: "text" },
  storyboardImage: { type: "image" },
  assetsImage: { type: "image" },
  editImage: { type: "image" },
  storyImageModel: { type: "image" },
  // 头像分离允许绑定专用抠图厂商，也允许绑定火山图像模型做角色前景/背景重建。
  storyAvatarMattingModel: { type: "image", manufacturer: ["bria", "aliyun_imageseg", "tencent_ci", "local_birefnet", "local_modnet", "volcengine"] },
  storyVoiceDesignModel: { type: "voice_design" },
  storyVoiceCloneModel: { type: "voice_clone" },
  storyVoiceModel: { type: "voice", modelType: "tts" },
  storyAsrModel: { type: "voice", modelType: "asr" },
  // 向量模型槽位：只允许绑定 type=embedding 的配置，避免把文本/图像模型绑进来
  embeddingModel: { type: "embedding" },
};

function configMatchesSlotRule(
  key: string,
  config: { type?: string | null; modelType?: string | null; manufacturer?: string | null; model?: string | null },
): boolean {
  const rule = SLOT_CONFIG_RULES[String(key || "").trim()];
  if (!rule) return true;

  const type = String(config.type || "").trim().toLowerCase();
  const modelType = String(config.modelType || "").trim().toLowerCase();
  const manufacturer = String(config.manufacturer || "").trim().toLowerCase();
  const manufacturerMatched = !rule.manufacturer
    || (Array.isArray(rule.manufacturer) ? rule.manufacturer.includes(manufacturer) : manufacturer === rule.manufacturer);

  if (rule.type !== "image" && DEDICATED_AVATAR_MATTING_MANUFACTURERS.has(manufacturer)) {
    return false;
  }
  if (rule.type === "image" && key !== "storyAvatarMattingModel" && DEDICATED_AVATAR_MATTING_MANUFACTURERS.has(manufacturer)) {
    return false;
  }

  if (rule.type === "voice_design") {
    return modelType === "voice_design" && manufacturerMatched;
  }
  if (rule.type === "voice_clone") {
    return modelType === "voice_clone" && manufacturerMatched;
  }
  if (rule.type === "text") {
    return type === "text" && modelType !== "voice_design" && modelType !== "voice_clone" && manufacturerMatched;
  }
  if (rule.type === "image") {
    return type === "image" && manufacturerMatched;
  }
  if (rule.type === "voice") {
    if (type !== "voice") return false;
    if (rule.modelType === "asr") return modelType === "asr" && manufacturerMatched;
    return modelType !== "asr" && manufacturerMatched;
  }
  if (rule.type === "embedding") {
    // 向量模型槽位只认 type=embedding（文本/图像/语音配置一律拒绝）
    return type === "embedding" && manufacturerMatched;
  }
  return true;
}

export default router.post(
  "/",
  validateFields({
    id: z.number(),
    configId: z.number(),
  }),
  async (req, res) => {
    const { id, configId } = req.body;
    const userId = Number((req as any)?.user?.id || 0);
    const mapRow = await u.db("t_aiModelMap").where({ id }).first("id", "key");
    if (!mapRow) {
      return res.status(404).send(error("映射项不存在"));
    }

    const config = await u.db("t_config").where({ id: configId, userId }).first("id", "type", "modelType", "manufacturer", "model");
    if (!config) {
      return res.status(403).send(error("无权绑定该模型配置"));
    }
    if (!configMatchesSlotRule(String(mapRow.key || ""), config)) {
      return res.status(400).send(error("所选模型配置类型与当前槽位不匹配"));
    }

    const setting = await u.db("t_setting").where({ userId }).first("id", "languageModel");
    let mapping: Record<string, number> = {};
    try {
      const parsed = JSON.parse(String(setting?.languageModel || "{}"));
      if (parsed && typeof parsed === "object") {
        mapping = parsed as Record<string, number>;
      }
    } catch {
      mapping = {};
    }
    mapping[String(mapRow.key)] = Number(configId);
    const languageModel = JSON.stringify(mapping);

    if (setting?.id) {
      await u.db("t_setting").where({ id: Number(setting.id) }).update({ languageModel });
    } else {
      const maxRow = await u.db("t_setting").max({ maxId: "id" }).first();
      const nextId = Number((maxRow as any)?.maxId || 0) + 1;
      await u.db("t_setting").insert({
        id: nextId,
        userId,
        tokenKey: u.uuid().slice(0, 8),
        imageModel: "{}",
        languageModel,
        projectId: null,
      });
    }

    res.status(200).send(success("配置成功"));
  },
);
