import { db } from "./db";
import { getCurrentUserId } from "@/lib/requestContext";
import { parseStoryRuntimeSettingsBlob, resolvePublicContextSpeed } from "@/lib/storyRuntimeSettings";
interface AiConfig {
  model?: string;
  apiKey: string;
  baseURL?: string;
  manufacturer: string;
  payloadMode?: "compact" | "advanced";
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  temperature?: number;
  topP?: number;
  /** 文本模型接口超时（毫秒）。0 / 未设置 = 不限制 */
  timeoutMs?: number;
}

const STRICT_MODEL_KEYS = new Set([
  "storyOrchestratorModel",
  "storyChapterJudgeModel",
  "storyFastSpeakerModel",
  "storySpeakerModel",
  "storyMemoryModel",
  "storyMiniGameModel",
  "storyImageModel",
  "storyAvatarMattingModel",
  "storyVoiceModel",
  "storyAsrModel",
  "storyVoiceDesignModel",
  "storyVoiceCloneModel",
  "intentClassifierModel",
]);

export default async function getPromptAi(key: string, userId?: number): Promise<AiConfig | {}> {
  const resolvedUserId = Number.isFinite(Number(userId)) && Number(userId) > 0 ? Number(userId) : getCurrentUserId(0);
  if (!resolvedUserId) {
    return {};
  }
  const strictMode = STRICT_MODEL_KEYS.has(String(key || "").trim());
  const setting = await db("t_setting").where({ userId: resolvedUserId }).select("languageModel").first();
  const runtimeSettings = parseStoryRuntimeSettingsBlob(setting?.languageModel);
  let selectedConfigId = 0;
  try {
    const parsed = JSON.parse(String(setting?.languageModel || "{}"));
    selectedConfigId = Number((parsed as Record<string, any>)?.[key] || 0);
  } catch {
    selectedConfigId = 0;
  }

  let aiConfigData: any = null;
  if (selectedConfigId > 0) {
    aiConfigData = await db("t_config")
      .where({ id: selectedConfigId, userId: resolvedUserId })
      .select("model", "apiKey", "baseUrl as baseURL", "manufacturer", "reasoningEffort", "temperature", "topP")
      .first();
  }

  const appendStoryRuntimeConfig = (input: any): AiConfig | {} => {
    if (!input || typeof input !== "object") return {};
    // ★ AI 提示参数覆盖（提示词配置页「模型调整」标签页）。
    // - null 表示跟随模型配置 / 程序代码默认值，所以这里只覆盖"用户显式设置过"的项。
    const aiOverrides: Partial<AiConfig> = {
      ...(runtimeSettings.aiTemperature != null ? { temperature: runtimeSettings.aiTemperature } : {}),
      ...(runtimeSettings.aiTopP != null ? { topP: runtimeSettings.aiTopP } : {}),
      ...(runtimeSettings.aiReasoningEffort ? { reasoningEffort: runtimeSettings.aiReasoningEffort } : {}),
    };
    const base: AiConfig = { ...(input as AiConfig), ...aiOverrides };
    // ★ 接口超时（提示词配置页「模型调整」→ 公共上下文与接口速度）。
    // - 只有勾选了「使用公共配置」才走公共的超时，否则不注入超时；
    // - 值为 0 或未设置时不加超时，保持原来的"无限等待"行为。
    // 说明：play_tip 专属的超时由 PlayTipAgent 自己覆盖（见 resolveAiContextSpeed）。
    const timeoutSeconds = Number(resolvePublicContextSpeed(runtimeSettings).timeoutSeconds ?? 0);
    if (timeoutSeconds > 0) {
      (base as AiConfig).timeoutMs = Math.round(timeoutSeconds * 1000);
    }
    if (key === "storyOrchestratorModel") {
      return {
        ...base,
        payloadMode: runtimeSettings.storyOrchestratorPayloadMode,
      };
    }
    if (key === "storyMemoryModel") {
      return {
        ...base,
        payloadMode: runtimeSettings.storyMemoryPayloadMode,
      };
    }
    return base;
  };

  if (strictMode || selectedConfigId > 0) {
    return aiConfigData ? appendStoryRuntimeConfig(aiConfigData) : {};
  }

  if (!aiConfigData) {
    // 兼容旧映射逻辑：当 languageModel 未配置时回退到 t_aiModelMap.configId
    aiConfigData = await db("t_aiModelMap")
      .leftJoin("t_config", "t_config.id", "t_aiModelMap.configId")
      .where("t_aiModelMap.key", key)
      .where("t_config.userId", resolvedUserId)
      .select("t_config.model", "t_config.apiKey", "t_config.baseUrl as baseURL", "t_config.manufacturer")
      .select("t_config.reasoningEffort", "t_config.temperature", "t_config.topP")
      .first();
  }

  if (!aiConfigData) {
    const fallbackTypeMap: Record<string, string> = {
      storyOrchestratorModel: "text",
      storyChapterJudgeModel: "text",
      storyFastSpeakerModel: "text",
      storySpeakerModel: "text",
      storyMemoryModel: "text",
      storyMiniGameModel: "text",
      storyImageModel: "image",
      storyAvatarMattingModel: "image",
      storyVoiceModel: "voice",
      storyAsrModel: "asr",
      storyVoiceDesignModel: "voice",
      storyVoiceCloneModel: "voice",
    };
    const fallbackType = fallbackTypeMap[key];
    if (fallbackType) {
      const query = db("t_config")
        .where({ userId: resolvedUserId })
        .modify((qb: any) => {
          if (fallbackType === "text") {
            qb.where("type", "text");
          } else if (fallbackType === "image") {
            qb.whereIn("type", ["image", "t2i", "i2i"]);
          } else if (fallbackType === "voice" || fallbackType === "asr") {
            qb.where("type", "voice");
            if (fallbackType === "asr") {
              qb.where("modelType", "asr");
            }
          }
        })
        .orderByRaw("case when manufacturer in ('t8star','openai') then 0 else 1 end")
        .orderBy("id", "desc")
        .select("model", "apiKey", "baseUrl as baseURL", "manufacturer", "reasoningEffort", "temperature", "topP");
      aiConfigData = await query.first();
    }
  }

  if (aiConfigData) {
    return appendStoryRuntimeConfig(aiConfigData);
  } else return {};
}
