import express from "express";
import u from "@/utils";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
import { normalizeExternalModelConfig, normalizeVoiceCallMode, normalizeVoiceSegmentFields } from "@/lib/modelConfigType";
const router = express.Router();

export default router.post(
  "/",
  validateFields({
    type: z.enum(["text", "video", "image", "voice", "voice_design", "voice_clone", "embedding"]),
    model: z.string(),
    baseUrl: z.string(),
    apiKey: z.string(),
    modelType: z.string(),
    manufacturer: z.string(),
    // 向量模型维度（仅 type=embedding 有意义；非法值由 normalizeExternalModelConfig 落 null）
    dim: z.union([z.number(), z.string()]).nullable().optional(),
    inputPricePer1M: z.union([z.number(), z.string()]).optional(),
    outputPricePer1M: z.union([z.number(), z.string()]).optional(),
    cacheReadPricePer1M: z.union([z.number(), z.string()]).optional(),
    currency: z.string().optional(),
    reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high"]).optional(),
    temperature: z.union([z.number(), z.string()]).optional(),
    topP: z.union([z.number(), z.string()]).optional(),
    remark: z.string().optional(),
    // 语音合成「分段」配置：punctuation=按标点符号 / chars=按字数；仅 tts 类型有意义
    segmentMode: z.enum(["punctuation", "chars"]).nullable().optional(),
    segmentChars: z.number().int().nullable().optional(),
    // 语音合成「调用模式」：stream=流式（边合成边返回音频）/ non_stream=非流式；仅 tts 类型有意义
    callMode: z.enum(["stream", "non_stream"]).nullable().optional(),
  }),
  async (req, res) => {
    const { type, model, baseUrl, apiKey, manufacturer, modelType, inputPricePer1M, outputPricePer1M, cacheReadPricePer1M, currency, reasoningEffort, temperature, topP, remark, segmentMode, segmentChars, callMode, dim } = req.body;
    const userId = Number((req as any)?.user?.id || 0);
    const normalized = normalizeExternalModelConfig({
      type,
      model,
      baseUrl,
      apiKey,
      manufacturer,
      modelType,
      inputPricePer1M,
      outputPricePer1M,
      cacheReadPricePer1M,
      currency,
      reasoningEffort,
      temperature,
      topP,
      dim,
    });
    // 分段配置规范化：非法值落 null，前端按默认（按标点符号/100字）兜底
    const segment = normalizeVoiceSegmentFields(segmentMode, segmentChars);
    // 调用模式规范化：非法值落 null，读取侧按非流式处理
    const normalizedCallMode = normalizeVoiceCallMode(callMode);

    await u.db("t_config").insert({
      type: normalized.persistedType,
      model: normalized.model,
      baseUrl: normalized.baseUrl,
      apiKey: normalized.apiKey,
      manufacturer: normalized.manufacturer,
      modelType: normalized.modelType,
      inputPricePer1M: normalized.inputPricePer1M,
      outputPricePer1M: normalized.outputPricePer1M,
      cacheReadPricePer1M: normalized.cacheReadPricePer1M,
      currency: normalized.currency,
      reasoningEffort: normalized.persistedType === "text" ? normalized.reasoningEffort : null,
      temperature: normalized.persistedType === "text" ? normalized.temperature : null,
      topP: normalized.persistedType === "text" ? normalized.topP : null,
      remark: remark || null,
      segmentMode: segment.segmentMode,
      segmentChars: segment.segmentChars,
      callMode: normalizedCallMode,
      // 向量模型维度：非 embedding 类型恒为 null
      dim: normalized.dim,
      createTime: Date.now(),
      userId,
    });
    console.log("[addModel] 新增配置", {
      inputType: type,
      inputModelType: modelType,
      inputManufacturer: manufacturer,
      persistedType: normalized.persistedType,
      modelType_result: normalized.modelType,
      dim: normalized.dim,
    });
    res.status(200).send(success("新增成功"));
  },
);
