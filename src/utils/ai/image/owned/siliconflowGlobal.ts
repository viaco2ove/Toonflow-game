import "../type";
import axios from "axios";

/**
 * 硅基流动国际版（SiliconFlow Global）生图
 * 文档: https://docs.siliconflow.com/cn/api-reference/images/images-generations
 * API: POST https://api.siliconflow.com/v1/images/generations
 *
 * 与国内版（owned/siliconflow.ts，api.siliconflow.cn）的差异：
 *   - 域名不同：国际版 .com，国内版 .cn，账号/Key 互不通用；
 *   - 模型清单不同：国际版以 FLUX.2 / Qwen-Image / Z-Image / FLUX.1 系列为主；
 *   - image_size 档位不同：FLUX.2 系列仅支持
 *     512x512 / 768x1024 / 1024x768 / 576x1024 / 1024x576，
 *     没有 2K/4K 大图档（Qwen-Image 系列例外，接受任意 WxH 字符串）。
 *
 * 响应格式与国内版一致：URL 在 images[0].url（兜底 data[0].url）。
 */

const SILICONFLOW_GLOBAL_DEFAULT_ENDPOINT = "https://api.siliconflow.com/v1/images/generations";

/**
 * 归一化 baseURL（透传厂商惯例，参照 owned/agnes.ts）：
 * 允许两种填法 —— 根路径（…/v1）或完整端点（…/v1/images/generations），自动补齐路径。
 */
const normalizeEndpoint = (baseURL?: string): string => {
  let u = String(baseURL || SILICONFLOW_GLOBAL_DEFAULT_ENDPOINT).trim().replace(/\/+$/g, "");
  if (!u) u = SILICONFLOW_GLOBAL_DEFAULT_ENDPOINT;
  // 只填了根路径/v1：补上 images/generations
  if (!/\/images\/generations$/.test(u)) {
    u = `${u}/images/generations`.replace(/\/v1\/v1\//, "/v1/");
  }
  return u;
};

/**
 * 硅基流动国际版生图入口
 * @param input 宿主内部图像语义（prompt/systemPrompt/size/imageBase64 等）
 * @param config 模型配置（model/apiKey/baseURL），透传厂商不限制模型名
 * @returns 生图结果 URL（宿主侧按 resType 决定是否转 base64）
 */
export default async (input: ImageConfig, config: AIConfig): Promise<string> => {
  if (!config.model) throw new Error("缺少Model名称");
  if (!config.apiKey) throw new Error("缺少API Key");

  const apiKey = config.apiKey.replace("Bearer ", "").trim();

  // size 映射：宿主预设 1K 对应 1024x1024（国际版各模型最稳妥的公共档位）。
  // 2K/4K 原样透传：Qwen-Image 系接受任意 WxH；FLUX 系不支持会返回明确报错，
  // 不做钳制是为了不挡住 Qwen-Image 用户的大图需求。
  const sizeMap: Record<string, string> = {
    "1K": "1024x1024",
    "2K": "2048x2048",
    "4K": "4096x4096",
  };
  const size = sizeMap[input.size ?? "1K"] ?? String(input.size ?? "1024x1024");

  const requestBody: Record<string, any> = {
    model: config.model,
    prompt: input.systemPrompt ? `${input.systemPrompt}\n\n${input.prompt}` : input.prompt,
    image_size: size,
  };

  // 图生图：参考图放 image 字段（data:image/...;base64 完整串）。
  // ★ 注意：国际版只有 Qwen/Qwen-Image-Edit、FLUX.1-Kontext-dev 等模型接受 image 参数，
  //   纯文生图模型（如 FLUX.2-pro）传 image 会 400 —— i2i 请搭配支持编辑的模型。
  if (input.imageBase64 && input.imageBase64.length > 0) {
    requestBody.image = input.imageBase64[0]!.startsWith("data:")
      ? input.imageBase64[0]
      : `data:image/png;base64,${input.imageBase64[0]}`;
  }

  const response = await axios.post(normalizeEndpoint(config.baseURL), requestBody, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    timeout: 120000,
  });

  // 国际版响应：{ images: [{ url }], timings: { inference }, seed }
  const images = response.data?.images;
  if (Array.isArray(images) && images.length > 0 && images[0]?.url) {
    return images[0].url;
  }

  // 兜底 data 字段（OpenAI 兼容形态）
  const data = response.data?.data;
  if (Array.isArray(data) && data.length > 0 && data[0]?.url) {
    return data[0].url;
  }

  throw new Error(`硅基流动国际版生图返回格式异常：${JSON.stringify(response.data).slice(0, 200)}`);
};
