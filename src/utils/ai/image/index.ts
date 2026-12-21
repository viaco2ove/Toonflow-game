import "./type";
import u from "@/utils";
import modelList from "./modelList";
import axios from "axios";
import { dumpAiHttpRequest, reqDumpEnabled } from "@/utils/ai/debugReqDump";

import volcengine from "./owned/volcengine";
import kling from "./owned/kling";
import vidu from "./owned/vidu";
import runninghub from "./owned/runninghub";
import apimart from "./owned/apimart";
import other from "./owned/other";
import gemini from "./owned/gemini";
import t8star from "./owned/t8star";
import siliconflow from "./owned/siliconflow";
import siliconflowGlobal from "./owned/siliconflowGlobal";
import agnes from "./owned/agnes";

const QUOTA_ERROR_PATTERNS = [
  /token quota exhausted/i,
  /insufficient(?:\s+\w+)?\s+quota/i,
  /quota(?:\s+\w+)?\s+exhausted/i,
  /余额不足|配额不足|额度不足|欠费|信用点不足|令牌不足/i,
];

const isQuotaErrorMessage = (message: string): boolean => QUOTA_ERROR_PATTERNS.some((pattern) => pattern.test(message));

const normalizeImageErrorMessage = (message: string): string => {
  const normalized = message?.trim() || "图片生成失败";
  if (!isQuotaErrorMessage(normalized)) return normalized;
  if (normalized.includes("图片生成额度不足")) return normalized;
  return `图片生成额度不足，请更换可用 API Key 或充值后重试。${normalized}`;
};

const urlToBase64 = async (url: string): Promise<string> => {
  // ★ 2026-12-12 韧性：厂商（agnes 等）response_format:url 时，这是生图成功后的必经下载环节。
  //   此前无 timeout、无重试 —— COS 大图（1~2MB）网络瞬断/慢响应 = 整单生图判失败走兜底，
  //   出现「厂商明明生成成功，游戏却显示兜底图」。加 30s 超时 + 2 次重试。
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await axios.get(url, { responseType: "arraybuffer", timeout: 30000 });
      const base64 = Buffer.from(res.data).toString("base64");
      const mimeType = res.headers["content-type"] || "image/png";
      return `data:${mimeType};base64,${base64}`;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("生图结果下载失败");
};

const modelInstance = {
  gemini: gemini,
  t8star: t8star,
  volcengine: volcengine,
  kling: kling,
  vidu: vidu,
  runninghub: runninghub,
  // apimart: apimart,
  other,
  openai: other, // openai 走透传，复用 other（createOpenAICompatible）
  siliconflow, // 硅基流动专用处理器，响应格式与 OpenAI 不同
  siliconflowGlobal, // 硅基流动国际版（api.siliconflow.com，2026-12-22）：FLUX.2/Qwen-Image 系，账号与国内版不互通
  agnes, // agnes 专用处理器（2026-11-14）：图生图走 generations extra_body.image，不碰 /images/edits
} as const;

const uniqueManufacturers = (ownedList: typeof modelList): string[] =>
  Array.from(new Set(ownedList.map((item) => item.manufacturer).filter(Boolean)));

export default async (input: ImageConfig, config: AIConfig) => {
  const debugImageLog = process.env.DEBUG_AI_IMAGE === "1";
  // Avoid leaking API keys in logs.
  const redacted =
    config?.apiKey && config.apiKey.trim().length > 12
      ? `${config.apiKey.trim().slice(0, 6)}***${config.apiKey.trim().slice(-4)}`
      : config?.apiKey
      ? "***"
      : config?.apiKey;
  if (debugImageLog) {
    console.log("%c Line:32 🥪 config", "background:#33a5ff", { ...config, apiKey: redacted });
  }
  const { model, apiKey, baseURL, manufacturer } = { ...config };
  if (!config || !config?.model || !config?.apiKey || !config?.manufacturer) throw new Error("请检查模型配置是否正确");

  const manufacturerFn = modelInstance[manufacturer as keyof typeof modelInstance];
  if (!manufacturerFn) throw new Error("不支持的图片厂商");

  // ★ openai / siliconflow / siliconflowGlobal / agnes 是透传厂商：不限制模型名，用户填什么就调什么（平台自有协议），
  //   只要 baseURL + apiKey 能调通即可。
  const isPassthroughManufacturer =
    manufacturer === "openai" || manufacturer === "siliconflow" || manufacturer === "siliconflowGlobal" || manufacturer === "agnes";
  if (!isPassthroughManufacturer) {
    const ownedCandidates = modelList.filter((item) => item.model === model);
    const owned = ownedCandidates.find((item) => item.manufacturer === manufacturer);
    if (manufacturer === "other") {
      const matchedManufacturers = uniqueManufacturers(ownedCandidates.filter((item) => item.manufacturer !== "other"));
      if (matchedManufacturers.length === 1) {
        throw new Error(`模型 ${model} 属于 ${matchedManufacturers[0]} 厂商，请将厂商设置为 ${matchedManufacturers[0]}`);
      }
      if (matchedManufacturers.length > 1) {
        throw new Error(`模型 ${model} 已被内置厂商占用，请将厂商设置为 ${matchedManufacturers.join(" / ")}`);
      }
    } else {
      if (!owned) {
        const matchedManufacturers = uniqueManufacturers(ownedCandidates);
        if (!matchedManufacturers.length) throw new Error("不支持的模型");
        throw new Error(`模型 ${model} 与厂商 ${manufacturer} 不匹配，可用厂商：${matchedManufacturers.join(" / ")}`);
      }
    }
  }

  // 补充图片的 base64 内容类型字符串
  if (input.imageBase64 && input.imageBase64.length > 0) {
    input.imageBase64 = input.imageBase64.map((img) => {
      if (img.startsWith("data:image/")) {
        return img;
      }
      // 根据 base64 头部判断图片类型
      if (img.startsWith("/9j/")) {
        return `data:image/jpeg;base64,${img}`;
      }
      if (img.startsWith("iVBORw")) {
        return `data:image/png;base64,${img}`;
      }
      if (img.startsWith("R0lGOD")) {
        return `data:image/gif;base64,${img}`;
      }
      if (img.startsWith("UklGR")) {
        return `data:image/webp;base64,${img}`;
      }
      // 默认使用 png
      return `data:image/png;base64,${img}`;
    });
  }

  // ★ AI_TEXT_DEBUG_HTTP_REQ=1：落盘本次生图的「**宿主内部语义快照**」。
  //   ⚠ 重要（2026-12-12 用户踩坑澄清）：**这不是发给厂商的 HTTP body**！
  //     它是宿主内部 ImageConfig 的展开（model/prompt/systemPrompt/size/aspectRatio/
  //     resType/imageBase64），其中 imageBase64/aspectRatio/resType/systemPrompt 都是
  //     **宿主内部字段**，厂商不认识（如 agnes 一律 400「X 不是文生图队列支持的字段」）。
  //     拿这份文件当请求体重放必然失败 —— 真正的线上 body 由各 owned/*.ts 自己构造。
  //   精确线上 body 请看各厂商的独立 dump：owned/volcengine → image_volcengine_*，
  //     owned/agnes → image_agnes_*（2026-12-12 新增）。
  //   语义级 dump 覆盖全部厂商（含未单独落盘精确 body 的），文件落在 AI_TEXT_DEBUG_HTTP_REQ_LOG_PATH。
  if (reqDumpEnabled()) {
    dumpAiHttpRequest(`u.ai.image_${String(manufacturer)}_${String(model)}`, {
      method: "PROVIDER",
      url: baseURL || `(provider default: ${String(manufacturer)})`,
      headers: { Authorization: "Bearer ***" },
      body: {
        model,
        prompt: input.prompt,
        systemPrompt: input.systemPrompt ?? null,
        size: input.size,
        aspectRatio: input.aspectRatio,
        resType: input.resType,
        imageBase64: input.imageBase64 ?? null,
      },
      extra: {
        via: "u.ai.image",
        manufacturer,
        model,
        note: "★ 宿主内部语义快照，非厂商 HTTP body（imageBase64/aspectRatio/resType/systemPrompt 均为宿主内部字段）；" +
          "厂商真 body 落盘后会自动并入本文件的 body 字段（internalBody 保留内部语义），两份文件也会各存一份",
      },
    });
  }

  try {
    let imageUrl = await manufacturerFn(input, { model, apiKey, baseURL });
    if (debugImageLog) {
      console.log("%c Line:68 🍷 imageUrl", "background:#4fff4B", imageUrl);
    }
    if (!input.resType) input.resType = "b64";
    if (input.resType === "b64" && imageUrl.startsWith("http")) imageUrl = await urlToBase64(imageUrl);
    return imageUrl;
  } catch (error) {
    const rawMessage = u.error(error).message || "图片生成失败";
    throw new Error(normalizeImageErrorMessage(rawMessage));
  }
};
