import express from "express";
import axios from "axios";
import { createHash } from "node:crypto";
import u from "@/utils";
import { success, error } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
import { z } from "zod";
import {
  defaultAliyunDirectVoiceId,
  directAliyunVoicePresets,
  fetchVoicePresets,
  filterVoicePresetsByManufacturer,
  getRuntimeStoryVoiceConfig,
  isAliyunVoiceManufacturer,
  isAliyunDirectCosyVoiceModel,
  isAliyunDirectQwenVoiceCloneModel,
  isAliyunDirectQwenVoiceDesignModel,
  isDirectAliyunManufacturer,
  isMiniMaxVoiceManufacturer,
  normalizeAliyunDirectTtsModel,
  normalizePersistedVoiceConfig,
  normalizeVoiceBaseUrl,
  resolveAliyunDirectTtsEndpoint,
  resolveUnsupportedVoiceModeReason,
  voiceSupplierFromManufacturer,
} from "@/lib/voiceGateway";
import {
  buildGeneratedReferencePath,
  BUSINESS_VOICE_PRESET_SEED_TEXT,
  ensureBusinessVoicePresets,
  fallbackBusinessVoiceId,
  findBusinessVoicePreset,
  inferVoiceGenderHint,
} from "@/lib/businessVoicePresets";
import { ensureBundledVoicePresetSeed } from "@/lib/voicePresetSeeds";
import { getStoryVoiceCloneConfig, getStoryVoiceDesignConfig, synthesizeVoiceDesignBuffer, type VoiceDesignConfig } from "@/lib/voiceDesign";
import FormData from "form-data";
import { synthesizeAliyunDirectCosyVoiceBuffer } from "@/lib/aliyunCosyVoice";
import { mixPcmWavBuffers } from "@/lib/wavMix";
import { normalizeAudioBufferToPcmWav } from "@/lib/audioNormalize";
import { v4 as uuidv4 } from "uuid";
import { DebugLogUtil } from "@/utils/debugLogUtil";
import { summarizeAxiosError, payloadSize } from "@/utils/logSummary";
import { DiskKvCache, defaultDiskCachePath } from "@/lib/diskKvCache";
import { resolveReferenceAudioIdentity } from "@/lib/voiceCloneCache";

const router = express.Router();

export type VoiceMode = "text" | "clone" | "mix" | "prompt_voice";
type DirectAliyunCustomVoiceMode = Extract<VoiceMode, "clone" | "mix" | "prompt_voice">;

const DIRECT_ALIYUN_CUSTOM_VOICE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
/**
 * 阿里专属音色缓存（voice_id）。
 *
 * ★ 2026-12-21：原来只是**进程内存** Map，后端一重启缓存就空
 *   → 下一次预览要把参考音频（几百 KB base64）重新上传给上游建一遍音色，
 *   既浪费又容易触发上游限流。现在落盘，跨重启复用（见 lib/diskKvCache.ts）。
 */
const DIRECT_ALIYUN_CUSTOM_VOICE_CACHE = new DiskKvCache<string>(
  defaultDiskCachePath("aliyun-custom-voice-cache.json"),
  DIRECT_ALIYUN_CUSTOM_VOICE_CACHE_TTL_MS,
);
const DIRECT_ALIYUN_CUSTOM_VOICE_READY_RETRY_DELAYS_MS = [1500, 2500, 4000];
const DIRECT_ALIYUN_SUPPORTED_SAMPLE_RATES = new Set([8000, 16000, 22050, 24000, 44100, 48000]);
const DIRECT_AUDIO_CONTENT_TYPE_MAP: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  webm: "audio/webm",
  mp4: "audio/mp4",
  aac: "audio/aac",
};

function trimText(input?: unknown): string {
  return String(input || "").trim();
}

/**
 * 只在 DEBUG 日志级别打印阿里参考音频直链诊断，方便排查 clone 为什么解码失败。
 */
function isVoicePreviewDebugEnabled(): boolean {
  return String(process.env.LOG_LEVEL || "").trim().toUpperCase() === "DEBUG";
}

/**
 * 把错误压成可读摘要。
 *
 * ★ 2026-12-21：这里原来直接 `console.error("[voice] preview failed", { err })`，
 *   而 err 是 AxiosError —— 经 logger.ts 的 JSON.stringify 后，
 *   config.data（base64 参考音频）与 response.data（base64 音频）会被整段写进日志，
 *   单行近 1MB，一天几十行就能把日志撑到几十 MB（实测占总日志 64%）。
 *
 *   现在默认只打摘要：保留排障真正要看的字段（错误码 / HTTP 状态 / requestId / URL /
 *   载荷体积），需要看完整报文时打开大载荷开关
 *   （见 DebugLogUtil.isVerbosePayloadEnabled：写 <日志目录>/.verbose_payload 即可即时生效）。
 */
function summarizePreviewError(err: unknown): Record<string, unknown> {
  return summarizeAxiosError(err, (e) => axios.isAxiosError(e));
}

function normalizePreviewFormat(input?: unknown): string {
  const raw = String(input || "").trim().toLowerCase();
  if (["wav", "mp3", "pcm"].includes(raw)) return raw;
  return "wav";
}

function normalizePreviewSampleRate(input?: unknown): number | null {
  const value = Number(input || 0);
  if (!Number.isFinite(value)) return null;
  return DIRECT_ALIYUN_SUPPORTED_SAMPLE_RATES.has(value) ? value : null;
}

function sha1(input: string): string {
  return createHash("sha1").update(input).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeAliyunCustomizationEndpoint(baseURL?: string | null): string {
  const base = trimText(baseURL);
  if (!base) return "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization";
  if (/\/api\/v1\/services\/audio\/tts\/customization$/i.test(base)) {
    return base;
  }
  if (/\/api\/v1\/services\/aigc\/multimodal-generation\/generation$/i.test(base)) {
    return base.replace(/\/api\/v1\/services\/aigc\/multimodal-generation\/generation$/i, "/api/v1/services/audio/tts/customization");
  }
  const normalized = base
    .replace(/\/compatible-mode\/v1$/i, "")
    .replace(/\/compatible-mode$/i, "")
    .replace(/\/api\/v1$/i, "")
    .replace(/\/v1$/i, "")
    .replace(/\/+$/, "");
  return `${normalized}/api/v1/services/audio/tts/customization`;
}

function isLocalOrPrivateHostname(hostname?: string | null): boolean {
  const normalized = trimText(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return true;
  if (normalized === "localhost" || normalized === "::1" || normalized.endsWith(".local")) return true;
  const ipv4 = normalized.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function isPublicHttpUrl(url?: string | null): boolean {
  const raw = trimText(url);
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (!/^https?:$/i.test(parsed.protocol)) return false;
    return !isLocalOrPrivateHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * 轻量校验公网参考音频直链是否真的返回音频内容。
 * 这里的目的是在把 URL 交给阿里 clone 前，先拦掉返回 HTML 落地页/跳转页的坏链接。
 *
 * 注意：不使用 Range 头，因为 OSS 签名 URL 需要把所有请求头纳入签名，
 * 而 Range 头不在签名范围内会导致 403 签名验证失败。
 */
async function assertDirectAliyunReferenceAudioUrlUsable(url: string): Promise<void> {
  let response: axios.AxiosResponse | null = null;
  try {
    // 不带 Range 头，避免 OSS 签名 URL 验证失败
    response = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 15000,
      maxRedirects: 5,
      // 不设置 Range 头，避免签名不匹配
      validateStatus: (status) => status >= 200 && status < 400,
    });
  } catch (err) {
    const axiosErr = axios.isAxiosError(err) ? err : null;
    const status = axiosErr?.response?.status;
    const statusText = axiosErr?.response?.statusText;
    const responseUrl = axiosErr?.response?.request?.res?.responseUrl || url;
    const message = axiosErr instanceof Error ? axiosErr.message : String(err);
    const ossHeaders = axiosErr?.response?.headers ? Object.fromEntries(
      Object.entries(axiosErr.response.headers as Record<string, string>)
        .filter(([k]) => /content-type|content-length|x-oss|x-dr|etag/i.test(k))
    ) : null;
    console.error(`[voice:preview:ref_check] failed: ${url}`, JSON.stringify({
      httpStatus: status,
      statusText,
      finalUrl: responseUrl,
      message,
      code: axiosErr?.code,
      errno: axiosErr?.errno,
      headers: ossHeaders,
    }));
    throw new Error(`参考音频公网地址不可访问 (HTTP ${status || "?"}): ${url}`);
  }

  const contentType = String(response.headers["content-type"] || "").toLowerCase();
  const probe = Buffer.from(response.data || []).slice(0, 128);
  const probeText = probe.toString("utf8").replace(/\0/g, ".").trim();
  const isWave = probe.slice(0, 4).toString("ascii") === "RIFF" && probe.slice(8, 12).toString("ascii") === "WAVE";
  const isMp3 = probe.slice(0, 3).toString("ascii") === "ID3"
    || (probe.length >= 2 && probe[0] === 0xff && (probe[1]! & 0xe0) === 0xe0);
  const isHtml = contentType.includes("text/html") || probeText.startsWith("<!doctype html") || probeText.startsWith("<html");
  const isAudioType = contentType.startsWith("audio/") || contentType.includes("octet-stream");

  // 始终打印诊断信息（不只是 DEBUG 模式）
  console.log("[voice:preview:ref_check]", JSON.stringify({
    url,
    httpStatus: response.status,
    contentType,
    isWave,
    isMp3,
    isHtml,
    isAudioType,
    probeLength: probe.length,
    probePreview: probeText.slice(0, 80),
  }));

  if (isHtml || (!isAudioType && !isWave && !isMp3)) {
    console.error(`[voice:preview:ref_check] rejected: ${url}`, JSON.stringify({
      reason: isHtml ? "html_content" : "non_audio_binary",
      contentType,
      probePreview: probeText.slice(0, 80),
    }));
    throw new Error(`参考音频公网地址不是原始音频直链: ${url}`);
  }
}

function buildDirectAliyunVoiceName(seed: string, maxLength: number): string {
  const normalized = trimText(seed).toLowerCase().replace(/[^a-z0-9]+/g, "");
  const fallback = "voice";
  const raw = normalized || fallback;
  if (raw.length <= maxLength) return raw;
  const hash = sha1(raw).slice(0, 6);
  const headLength = Math.max(1, maxLength - hash.length);
  return `${raw.slice(0, headLength)}${hash}`.slice(0, maxLength);
}

async function getDirectAliyunCustomVoiceCache(cacheKey: string): Promise<string> {
  const cached = await DIRECT_ALIYUN_CUSTOM_VOICE_CACHE.get(cacheKey);
  return trimText(cached || "");
}

async function setDirectAliyunCustomVoiceCache(cacheKey: string, voiceId: string) {
  await DIRECT_ALIYUN_CUSTOM_VOICE_CACHE.set(cacheKey, trimText(voiceId));
}

/**
 * 删除阿里直连专属音色的本地缓存。
 * 当上游已经回收或拒绝旧 voice_id 时，需要主动丢掉本地缓存，避免反复复用失效值。
 */
function deleteDirectAliyunCustomVoiceCache(cacheKey: string) {
  if (!trimText(cacheKey)) return;
  DIRECT_ALIYUN_CUSTOM_VOICE_CACHE.delete(cacheKey);
}

/**
 * 判断 voiceId 是否与当前目标模型兼容。
 * 阿里云的 voiceId 是按模型绑定的，Qwen 模型创建的专属音色不能在 CosyVoice 上使用，反之亦然。
 * 例如 qwen-tts-vd-xxx 不能用于 cosyvoice-v3-flash，longanxxx_v3 不能用于 qwen3-tts。
 */
function isVoiceIdCompatibleWithModel(voiceId: string, targetModel: string): boolean {
  if (!voiceId || !targetModel) return true;
  const model = targetModel.toLowerCase();
  const id = voiceId.toLowerCase();
  if (isAliyunDirectCosyVoiceModel(model)) {
    // MiniMax voice_id 格式（如 sv_mpttpwds）不能用于阿里 CosyVoice
    if (id.startsWith("sv_")) return false;
    return !id.startsWith("qwen-tts-vd-") && !id.startsWith("qwen-tts-enrollment-");
  }
  if (isAliyunDirectQwenVoiceCloneModel(model) || isAliyunDirectQwenVoiceDesignModel(model)) {
    return !id.startsWith("cosyvoice-");
  }
  return true;
}

/**
 * 判断当前错误是否属于 CosyVoice 的 InvalidParameter。
 * 这类错误大概率表示复用的 voice_id 已失效、尚未就绪，或与当前模型不再兼容。
 */
function isCosyVoiceInvalidParameterError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err || "");
  return /CosyVoice 任务失败\(InvalidParameter\)|InvalidParameter/i.test(message);
}

/**
 * 把内部 OSS/上游返回的音频地址转换成前端可直接访问的代理地址。
 * 生成音色文件、试听和正式运行时都复用这条代理链，避免设备直连内网地址失败。
 */
export function buildProxyAudioUrl(req: express.Request, configId: number | null | undefined, source: string): string {
  const rawSource = String(source || "").trim();
  if (!rawSource) return "";
  const configuredBase = String(process.env.OSSURL || "").trim().replace(/\/+$/, "");
  const requestProtocol = String(req.headers["x-forwarded-proto"] || req.protocol || "http")
    .split(",")[0]
    .trim();
  const requestHost = String(req.headers["x-forwarded-host"] || req.get("host") || "127.0.0.1:60002")
    .split(",")[0]
    .trim();
  const requestBase = requestHost ? `${requestProtocol}://${requestHost}` : "";
  // OSSURL 在本地开发时常是 127.0.0.1，这对安卓设备不可达；此时优先回落到当前请求来源地址。
  const publicBase = isPublicHttpUrl(configuredBase)
    ? configuredBase
    : (requestBase || configuredBase || "http://127.0.0.1:60002");
  const rawToken = String(req.headers.authorization || req.query.token || "").replace(/^Bearer\s+/i, "").trim();
  const params = new URLSearchParams();
  if (configId) params.set("configId", String(configId));
  params.set("source", rawSource);
  if (rawToken) params.set("token", rawToken);
  return `${publicBase}/voice/audioProxy?${params.toString()}`;
}

/**
 * 混合音色只有本地/代理语音网关才需要通过 `/voices` 推断 provider。
 * 阿里百炼没有这个预设列表接口，不能再去请求 `${baseUrl}/voices`。
 */
async function resolveMixProviderForPreview(options: {
  directAliyun: boolean;
  mixVoiceIds: string[];
  baseUrl: string;
  headers: Record<string, string>;
  manufacturer: string;
}): Promise<string> {
  if (options.directAliyun || !options.mixVoiceIds.length) {
    return "";
  }
  const mixProviders = Array.from(
    new Set(
      filterVoicePresetsByManufacturer(await fetchVoicePresets(options.baseUrl, options.headers, options.manufacturer), options.manufacturer)
        .filter((item: { voiceId: string; provider: string }) => options.mixVoiceIds.includes(item.voiceId) && item.provider)
        .map((item: { provider: string }) => item.provider),
    ),
  );
  return mixProviders.length === 1 ? String(mixProviders[0] || "").trim() : "";
}

function normalizeBase64(input?: string | null): string {
  if (!input) return "";
  const match = input.match(/^data:([^;]+);base64,(.+)$/);
  return match ? match[2] || "" : input;
}

function inferAudioExt(source?: string | null): string {
  const raw = String(source || "").trim();
  if (!raw) return "wav";
  const dataUriMatch = raw.match(/^data:([^;]+);base64,/i);
  if (dataUriMatch) {
    const mime = String(dataUriMatch[1] || "").trim().toLowerCase();
    if (mime.includes("mpeg") || mime.endsWith("/mp3")) return "mp3";
    if (mime.endsWith("/ogg")) return "ogg";
    if (mime.endsWith("/webm")) return "webm";
    if (mime.endsWith("/mp4")) return "mp4";
    if (mime.endsWith("/aac")) return "aac";
    return "wav";
  }
  try {
    if (/^https?:\/\//i.test(raw)) {
      const url = new URL(raw);
      const ext = String(url.pathname.split(".").pop() || "").replace(/[^a-zA-Z0-9]/g, "");
      return ext || "wav";
    }
  } catch {}
  const ext = String(raw.split(".").pop() || "").replace(/[^a-zA-Z0-9]/g, "");
  return ext || "wav";
}

function inferAudioMimeType(source?: string | null): string {
  const ext = inferAudioExt(source).toLowerCase();
  return DIRECT_AUDIO_CONTENT_TYPE_MAP[ext] || "audio/wav";
}

/**
 * 读取参考音频的原始 Buffer。
 * 支持 data url、http(s) 链接以及 OSS 相对路径，供 clone/生成音色文件复用。
 */
export async function loadReferenceAudioBuffer(referenceAudioPath: string): Promise<Buffer> {
  const raw = String(referenceAudioPath || "").trim();
  if (!raw) {
    throw new Error("克隆模式需要参考音频");
  }

  if (/^data:/i.test(raw)) {
    return Buffer.from(normalizeBase64(raw), "base64");
  }

  if (/^https?:\/\//i.test(raw)) {
    const response = await axios.get(raw, {
      responseType: "arraybuffer",
      timeout: 30000,
    });
    return Buffer.from(response.data);
  }

  const maybeSeedName = raw.split("/").pop() || "";
  if (/^\/system\/voice-presets\/[^/]+\.wav$/i.test(raw) && maybeSeedName) {
    await ensureBundledVoicePresetSeed(maybeSeedName);
  }

  return u.oss.getFile(raw);
}

function toReferenceAudioSource(referenceAudioPath?: string | null, referenceAudioBase64?: string | null): string {
  const rawPath = String(referenceAudioPath || "").trim();
  if (rawPath) return rawPath;
  const base64 = normalizeBase64(referenceAudioBase64);
  if (!base64) return "";
  return `data:audio/wav;base64,${base64}`;
}

function resolveSourceUrl(data: Record<string, any>, baseUrl: string): string {
  const fullUrl = String(data.audio_url_full || "").trim();
  if (fullUrl) return fullUrl;
  const relativeUrl = String(data.audio_url || "").trim();
  if (!relativeUrl) return "";
  return `${baseUrl}${relativeUrl.startsWith("/") ? "" : "/"}${relativeUrl}`;
}

function normalizeMixVoiceItems(
  mixVoices: Array<{ voiceId: string; weight?: number | null }> | null | undefined,
): Array<{ voiceId: string; weight: number }> {
  const normalized: Array<{ voiceId: string; weight: number }> = [];
  const seen = new Set<string>();
  for (const item of mixVoices || []) {
    const rawVoiceId = String(item?.voiceId || "").trim();
    if (!rawVoiceId) continue;
    const businessPreset = findBusinessVoicePreset(rawVoiceId);
    const resolvedVoiceId = String(businessPreset?.baseVoiceId || rawVoiceId).trim();
    if (!resolvedVoiceId || seen.has(resolvedVoiceId)) continue;
    seen.add(resolvedVoiceId);
    normalized.push({
      voiceId: resolvedVoiceId,
      weight: typeof item?.weight === "number" ? item.weight : 1,
    });
  }
  return normalized;
}

function resolveDirectAliyunBusinessPresetVoiceId(config: { model?: string | null }, preset: ReturnType<typeof findBusinessVoicePreset>): string {
  if (!preset) return "";
  const model = normalizeAliyunDirectTtsModel(String(config.model || "").trim());
  const availablePresetIds = new Set(directAliyunVoicePresets(model).map((item) => String(item.voiceId || "").trim()).filter(Boolean));
  const defaultVoiceId = defaultAliyunDirectVoiceId(model);
  const normalizedModel = String(model || "").trim().toLowerCase();

  let candidates: string[] = [];
  if (normalizedModel.includes("qwen3-tts") || normalizedModel === "qwen-tts" || normalizedModel === "qwen-tts-latest") {
    switch (preset.voiceId) {
      case "story_std_male":
        candidates = ["Ethan", "Ryan", "Marcus", "Peter"];
        break;
      case "story_steady_male":
        candidates = ["Marcus", "Ethan", "Ryan", "Peter"];
        break;
      case "story_std_female":
        candidates = ["Cherry", "Chelsie", "Serena", "Jada"];
        break;
      case "story_gentle_female":
        candidates = ["Chelsie", "Cherry", "Serena", "Katerina"];
        break;
      case "story_lively_female":
        candidates = ["Serena", "Sunny", "Cherry", "Chelsie"];
        break;
      case "story_narrator":
        candidates = ["Elias", "Cherry", "Katerina", "Jada"];
        break;
      default:
        candidates = preset.fallbackGender === "male" ? ["Ethan", "Marcus", "Ryan"] : ["Cherry", "Chelsie", "Serena"];
        break;
    }
  } else if (isAliyunDirectCosyVoiceModel(model)) {
    switch (preset.voiceId) {
      case "story_std_male":
        candidates = ["longanshuo_v3", "longanyang", "longanwen_v3"];
        break;
      case "story_steady_male":
        candidates = ["longanzhi_v3", "longanwen_v3", "longanshuo_v3"];
        break;
      case "story_std_female":
        candidates = ["longanya_v3", "longanling_v3", "longanqin_v3"];
        break;
      case "story_gentle_female":
        candidates = ["longanya_v3", "longanqin_v3", "longanling_v3"];
        break;
      case "story_lively_female":
        candidates = ["longanhuan", "longanling_v3", "longfeifei_v3"];
        break;
      case "story_narrator":
        candidates = ["longanqin_v3", "longanwen_v3", "longanya_v3"];
        break;
      default:
        candidates = preset.fallbackGender === "male"
          ? ["longanyang", "longanshuo_v3", "longanwen_v3"]
          : ["longanya_v3", "longanling_v3", "longanqin_v3"];
        break;
    }
  }

  for (const candidate of candidates) {
    if (availablePresetIds.has(candidate)) {
      return candidate;
    }
  }
  return defaultVoiceId;
}

async function synthesizeWithLocalClone(
  req: express.Request,
  userId: number,
  text: string,
  referenceAudioPath: string,
  referenceText: string,
  format: string,
  speed?: number | null,
) {
  // 用调用方通过 req.localCloneConfigId 传入的配置 id 精确锁定配置，
  // 避免之前写死查 manufacturer: "ai_voice_tts" 导致 baseUrl 变成 undefined 的崩溃。
  const voiceConfigId = Number((req as any).localCloneConfigId ?? 0);
  const row = voiceConfigId > 0
    ? await u.db("t_config").where({ id: voiceConfigId }).first()
    : await u.db("t_config").where({ type: "voice", userId }).orderBy("id", "desc").first();
  const baseUrl = normalizeVoiceBaseUrl(String(row?.baseUrl ?? ""));
  const apiKey = String(row?.apiKey ?? "").trim();
  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const cloneForm = new FormData();
  cloneForm.append("text", text);
  cloneForm.append("format", format || "wav");
  cloneForm.append("use_cache", "true");
  cloneForm.append("suppliers", "local");
  if (typeof speed === "number") {
    cloneForm.append("speed", String(speed));
  }
  if (String(referenceText || "").trim()) {
    cloneForm.append("reference_text", String(referenceText || "").trim());
  }
  const fileBuffer = await loadReferenceAudioBuffer(referenceAudioPath);
  const fileExt = inferAudioExt(referenceAudioPath);
  const fileContentTypeMap: Record<string, string> = {
    wav: "audio/wav",
    mp3: "audio/mpeg",
    ogg: "audio/ogg",
    webm: "audio/webm",
    mp4: "audio/mp4",
    aac: "audio/aac",
  };
  cloneForm.append("reference_audio", fileBuffer, {
    filename: `reference.${fileExt}`,
    contentType: fileContentTypeMap[fileExt] || "audio/wav",
  });
  const cloneResponse = await axios.post(`${baseUrl}/v1/tts/clone_upload`, cloneForm, {
    headers: {
      ...headers,
      ...cloneForm.getHeaders(),
    },
    timeout: 120000,
  });
  const cloneData = cloneResponse.data || {};
  const cloneSourceUrl = resolveSourceUrl(cloneData, baseUrl);
  const cloneAudioUrl = buildProxyAudioUrl(req, null, cloneSourceUrl);
  return {
    audioUrl: cloneAudioUrl,
    data: cloneData,
    sourceUrl: cloneSourceUrl,
  };
}

async function synthesizeWithMiniMaxClone(
  req: express.Request,
  config: any,
  userId: number,
  text: string,
  referenceAudioPath: string,
  referenceText: string,
  format: string,
  speed: number | null,
  voiceId?: string,
): Promise<{ sourceUrl: string; data: Record<string, any> }> {
  const { cloneMiniMaxVoice } = await import("@/lib/miniMaxVoice");
  const baseUrl = normalizeVoiceBaseUrl(config.baseUrl);
  const apiKey = String(config.apiKey || "").trim();
  const model = String(config.model || "speech-02-hd").trim();

  // 1. 上传参考音频到 minimax
  // 如果是 business_preset（如 story_std_male），用预设的 referencePath
  const { findBusinessVoicePreset } = await import("@/lib/businessVoicePresets");
  const bizPreset = findBusinessVoicePreset(trimText(voiceId));
  const actualRefPath = bizPreset?.referencePath || referenceAudioPath;
  const audioBuffer = await loadReferenceAudioBuffer(actualRefPath);
  const fileExt = inferAudioExt(actualRefPath) || "wav";
  const formData = new FormData();
  formData.append("file", audioBuffer, `clone_${Date.now()}.${fileExt}`);
  formData.append("purpose", "voice_clone");

  const uploadResponse = await axios.post(`${baseUrl}/v1/files/upload`, formData, {
    headers: { Authorization: `Bearer ${apiKey}` },
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    timeout: 60000,
  });
  const fileId = Number(uploadResponse.data?.file?.file_id);
  if (!fileId) {
    throw new Error("minimax 克隆：上传参考音频失败");
  }

  // 2. 调 voice_clone 创建克隆音色（file_id 已含参考音频，clone_prompt 留空）
  // voice_id 必须以英文字母开头（不能以数字开头）
  const timestamp = String(Date.now()).slice(-10);
  const preferredName = `cv_${timestamp}_u${userId || 0}`;
  const cloneResult = await cloneMiniMaxVoice({
    apiKey,
    fileId,
    voiceId: preferredName,
    clonePrompt: undefined,
    text: BUSINESS_VOICE_PRESET_SEED_TEXT,
    model,
    needNoiseReduction: true,
    needVolumeNormalization: true,
  });

  // 3. 用克隆出来的 voiceId 调 TTS 合成试听文本
  const { synthesizeMiniMaxTtsBuffer, MINIMAX_VOICE_ID_MALE } = await import("@/lib/miniMaxVoice");
  const ttsBuffer = await synthesizeMiniMaxTtsBuffer({
    apiKey,
    model,
    voiceId: cloneResult.voiceId || preferredName,
    text: String(text || "").trim(),
    speed: speed || 1.0,
  });

  const outFormat = String(format || "mp3").trim().toLowerCase() || "mp3";
  const sourceUrl = await persistPreviewAudioBuffer(userId, ttsBuffer.buffer, outFormat);
  return {
    sourceUrl,
    data: {
      localGenerated: true,
      mode: "minimax_clone",
      voice: cloneResult.voiceId,
      model,
    },
  };
}

async function synthesizeWithMossTtsClone(
  req: express.Request,
  userId: number,
  text: string,
  referenceAudioPath: string,
  referenceText: string,
  format: string,
  speed: number | null,
): Promise<{ audioUrl: string; data: Record<string, any> }> {
  const { synthesizeMossTts } = await import("@/lib/localMossTts");
  const outFormat = String(format || "wav").trim().toLowerCase() || "wav";
  const savePath = `/user/${userId}/game/voice-preview/${uuidv4()}.${outFormat}`;
  await synthesizeMossTts({
    text: String(text || "").trim(),
    outputPath: savePath,
    promptSpeech: referenceAudioPath,
    speed: speed || 1.0,
  });
  const audioUrl = buildProxyAudioUrl(req, null, savePath);
  return {
    audioUrl,
    data: {
      localGenerated: true,
      mode: "moss_tts_nano_clone",
      model: "moss-tts-nano-100m",
    },
  };
}

async function synthesizeWithSiliconFlowClone(
  req: express.Request,
  config: any,
  userId: number,
  text: string,
  referenceAudioPath: string,
  referenceText: string,
  format: string,
  speed: number | null,
): Promise<{ audioUrl: string; data: Record<string, any> }> {
  const { synthesizeSiliconFlowCloneBuffer } = await import("@/lib/siliconflowVoice");
  const apiKey = String(config.apiKey || "").trim();
  const model = String(config.model || "").trim();
  const audioBuffer = await loadReferenceAudioBuffer(referenceAudioPath);
  const fileExt = inferAudioExt(referenceAudioPath) || "wav";

  const result = await synthesizeSiliconFlowCloneBuffer({
    apiKey,
    model,
    uploadModel: "nlp/MOSS-TTSD-v0.5",
    text: String(text || "").trim(),
    referenceAudioBuffer: audioBuffer,
    referenceAudioFilename: `clone_${Date.now()}.${fileExt}`,
    responseFormat: String(format || "mp3").trim().toLowerCase() || "mp3",
  });

  const outFormat = String(format || "mp3").trim().toLowerCase() || "mp3";
  const sourceUrl = await persistPreviewAudioBuffer(userId, result.buffer, outFormat);
  return {
    audioUrl: buildProxyAudioUrl(req, config?.id, sourceUrl),
    data: {
      localGenerated: true,
      mode: "siliconflow_clone",
      model,
    },
  };
}

async function persistDerivedReferenceAudio(
  savePath: string,
  sourceUrl: string,
): Promise<string> {
  if (await u.oss.fileExists(savePath)) return savePath;
  const response = await axios.get(sourceUrl, {
    responseType: "arraybuffer",
    timeout: 120000,
  });
  await u.oss.writeFile(savePath, Buffer.from(response.data));
  return savePath;
}

async function persistPreviewAudioBuffer(userId: number, input: Buffer, format = "wav"): Promise<string> {
  const ext = inferAudioExt(`.${String(format || "wav").trim().toLowerCase()}`) || "wav";
  const savePath = `/user/${userId}/game/voice-preview/${uuidv4()}.${ext}`;
  await u.oss.writeFile(savePath, input);
  return savePath;
}

async function resolveDirectAliyunReferenceAudioUrl(referenceAudioSource: string): Promise<string> {
  const source = trimText(referenceAudioSource);
  if (!source) {
    throw new Error("克隆模式需要参考音频");
  }
  if (/^https?:\/\//i.test(source) && isPublicHttpUrl(source)) {
    return source;
  }
  if (!/^https?:\/\//i.test(source) && !/^data:/i.test(source)) {
    const externalUrl = await u.oss.getExternalUrl(source);
    const isPublic = isPublicHttpUrl(externalUrl);
    if (isVoicePreviewDebugEnabled()) {
      console.log("[voice:preview:aliyun_ref_url]", JSON.stringify({
        stage: "getExternalUrl",
        source,
        externalUrl,
        isPublic,
      }));
    }
    if (isPublic) {
      await assertDirectAliyunReferenceAudioUrlUsable(externalUrl);
      return externalUrl;
    }
    // 非公网 URL 时的错误信息
    console.error(`[voice:preview:aliyun_ref_url] not public URL: ${externalUrl}`);
  }

  const buffer = await loadReferenceAudioBuffer(source);
  const ext = inferAudioExt(source);
  const uploadedUrl = await u.oss.uploadTemp(buffer, `aliyun-direct-ref-${sha1(source).slice(0, 12)}.${ext}`);
  const isPublic = isPublicHttpUrl(uploadedUrl);
  if (isVoicePreviewDebugEnabled()) {
    console.log("[voice:preview:aliyun_ref_url]", JSON.stringify({
      stage: "uploadTemp",
      source,
      uploadedUrl: trimText(uploadedUrl || ""),
      isPublic,
    }));
  }
  if (isPublic) {
    await assertDirectAliyunReferenceAudioUrlUsable(trimText(uploadedUrl));
    return trimText(uploadedUrl);
  }
  // 上传后仍然不是公网 URL 时的错误信息
  console.error(`[voice:preview:aliyun_ref_url] uploadTemp returned non-public URL: ${uploadedUrl || "(null)"}`);

  throw new Error("阿里云官方声音复刻需要公网可访问的参考音频，请配置 TEMP_OSS 或使用公网音频地址");
}

async function resolveDirectAliyunReferenceAudioDataUri(referenceAudioSource: string): Promise<string> {
  const source = trimText(referenceAudioSource);
  if (!source) {
    throw new Error("克隆模式需要参考音频");
  }
  if (/^data:/i.test(source)) {
    return source;
  }
  const buffer = await loadReferenceAudioBuffer(source);
  return `data:${inferAudioMimeType(source)};base64,${buffer.toString("base64")}`;
}

function extractDirectAliyunCustomVoiceId(data: Record<string, any> | null | undefined): string {
  return trimText(
    data?.output?.voice_id
    || data?.output?.voiceID
    || data?.output?.voiceId
    || data?.output?.voice
    || data?.voice_id
    || data?.voiceID
    || data?.voiceId
    || data?.voice,
  );
}

type GeneratedReferenceMeta = {
  customVoiceId?: string;
  requestModel?: string;
  targetModel?: string;
  generatedBy?: string;
  roleId?: string;
  createdAt?: number;
};

type SynthesizedReferenceAudioResult = {
  audioPath: string;
  customVoiceId?: string;
  customVoiceFresh?: boolean;
  requestModel?: string;
  targetModel?: string;
};

/**
 * 构造参考音频缓存种子。
 *
 * 用途：
 * - 让缓存命中只依赖真正影响生成结果的字段；
 * - `prompt_voice` 不再受无关的 `voiceId/mixVoices` 漂移影响；
 * - 把目标模型并入缓存键，避免同一 configId 改模型后继续复用旧缓存。
 */
function buildReferenceAudioCacheSeed(options: {
  manufacturer: string;
  configId: number;
  targetModel: string;
  mode: VoiceMode;
  voiceId: string;
  textSeed: string;
  promptText: string;
  mixVoices: Array<{ voiceId: string; weight?: number | null }>;
}): Record<string, unknown> {
  const baseSeed: Record<string, unknown> = {
    manufacturer: options.manufacturer,
    configId: options.configId,
    targetModel: trimText(options.targetModel),
    mode: options.mode,
    textSeed: options.textSeed,
  };
  if (options.mode === "prompt_voice") {
    baseSeed.promptText = trimText(options.promptText);
    return baseSeed;
  }
  if (options.mode === "mix") {
    baseSeed.mixVoices = normalizeMixVoiceItems(options.mixVoices);
    return baseSeed;
  }
  baseSeed.voiceId = trimText(options.voiceId);
  return baseSeed;
}

/**
 * 为生成参考音频构造 sidecar 元数据路径。
 * 这份元数据主要记录阿里第一次"创建专属音色"时返回的 voice_id，后续同模型试听时可直接复用。
 */
function buildGeneratedReferenceMetaPath(audioPath: string): string {
  const rawPath = trimText(audioPath);
  if (!rawPath) return "";
  return rawPath.replace(/\.[^.\/\\]+$/, ".meta.json");
}

/**
 * 读取参考音频 sidecar 元数据。
 * sidecar 仅用于优化试听链路；读不到时直接回退旧 clone 路径，不阻塞主流程。
 */
export async function readGeneratedReferenceMeta(audioPath: string): Promise<GeneratedReferenceMeta | null> {
  const metaPath = buildGeneratedReferenceMetaPath(audioPath);
  if (!metaPath || !(await u.oss.fileExists(metaPath))) return null;
  try {
    const buffer = await u.oss.getFile(metaPath);
    const parsed = JSON.parse(buffer.toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as GeneratedReferenceMeta) : null;
  } catch {
    return null;
  }
}

/**
 * 写入参考音频 sidecar 元数据。
 * 这里把"第一次创建专属音色"的结果和参考音频文件绑定起来，避免后续又拿这份音频去二次复刻。
 */
export async function writeGeneratedReferenceMeta(audioPath: string, meta: GeneratedReferenceMeta): Promise<void> {
  const metaPath = buildGeneratedReferenceMetaPath(audioPath);
  if (!metaPath) return;
  try {
    await u.oss.writeFile(metaPath, Buffer.from(JSON.stringify(meta), "utf8"));
  } catch (err) {
    console.warn("[voice] persist generated reference meta failed:", err instanceof Error ? err.message : String(err));
  }
}

function isDirectAliyunPromptVoiceConfigCompatible(targetModel: string, voiceDesignConfig?: VoiceDesignConfig | null): boolean {
  const designModel = trimText(voiceDesignConfig?.model).toLowerCase();
  if (!designModel) return false;
  if (isAliyunDirectCosyVoiceModel(targetModel)) {
    return designModel === "voice-enrollment" || designModel.startsWith("cosyvoice-v3");
  }
  if (isAliyunDirectQwenVoiceDesignModel(targetModel)) {
    return designModel === "qwen-voice-design" || designModel.startsWith("qwen3-tts-vd");
  }
  return false;
}

function buildDirectAliyunCustomVoiceCacheKey(options: {
  configId: number;
  targetModel: string;
  mode: DirectAliyunCustomVoiceMode;
  referenceAudioSource?: string;
  /**
   * 参考音频身份指纹（路径+大小+mtime / URL / data URI 的 sha1）。
   * ★ 2026-12-21：没有它时，缓存键里塞的是**整段 base64 data URI**（几百 KB），
   *   每次请求都要 JSON.stringify 出一大块再 sha1，白白吃 CPU 和内存。
   */
  referenceAudioIdentity?: string;
  promptText?: string;
  mixVoices?: Array<{ voiceId: string; weight?: number | null }>;
}): string {
  return sha1(JSON.stringify({
    configId: options.configId,
    targetModel: trimText(options.targetModel),
    mode: options.mode,
    referenceAudioSource: trimText(options.referenceAudioIdentity) || trimText(options.referenceAudioSource),
    promptText: trimText(options.promptText),
    mixVoices: normalizeMixVoiceItems(options.mixVoices),
  }));
}

/**
 * 创建或复用阿里百炼专属音色。
 * 这里统一封装 prompt_voice / clone / mix 三类入口，必要时允许显式跳过缓存重建 voice_id。
 */
export async function createDirectAliyunCustomVoice(options: {
  config: any;
  mode: DirectAliyunCustomVoiceMode;
  referenceAudioSource?: string;
  promptText?: string;
  sampleRate?: number | null;
  mixVoices?: Array<{ voiceId: string; weight?: number | null }>;
  voiceDesignConfig?: VoiceDesignConfig | null;
  bypassCache?: boolean;
  /** 指定的 TTS 模型，当 config.model 被克隆 API 模型覆盖时使用（如 config.model="voice-enrollment" 但实际 TTS 模型是 "cosyvoice-v3-flash"） */
  ttsModel?: string;
}): Promise<{ voiceId: string; fresh: boolean; responseData: Record<string, any> | null }> {
  // 优先使用指定的 ttsModel，否则使用 config.model
  const rawModel = options.ttsModel || options.config?.model;
  const targetModel = normalizeAliyunDirectTtsModel(trimText(rawModel));
  const requestedSampleRate = normalizePreviewSampleRate(options.sampleRate) || 24000;
  // ★ 2026-12-21：缓存键改用「参考音频身份指纹」，不再把整段 base64 塞进去做 sha1。
  const referenceAudioIdentity = await resolveReferenceAudioIdentity(options.referenceAudioSource);
  const cacheKey = buildDirectAliyunCustomVoiceCacheKey({
    configId: Number(options.config?.id || 0),
    targetModel,
    mode: options.mode,
    referenceAudioSource: options.referenceAudioSource,
    referenceAudioIdentity,
    promptText: options.promptText,
    mixVoices: options.mixVoices,
  });
  const cachedVoiceId = !options.bypassCache ? await getDirectAliyunCustomVoiceCache(cacheKey) : "";
  if (cachedVoiceId) {
    return { voiceId: cachedVoiceId, fresh: false, responseData: null };
  }

  let endpoint = normalizeAliyunCustomizationEndpoint(options.config?.baseUrl);
  let apiKey = trimText(options.config?.apiKey);
  let payload: Record<string, any> | null = null;
  const preferredName = buildDirectAliyunVoiceName(`${targetModel}_${options.mode}_${cacheKey.slice(0, 8)}`, 16);

  if (options.mode === "prompt_voice") {
    if (!trimText(options.promptText)) {
      throw new Error("提示词模式需要填写提示词");
    }
    if (!isDirectAliyunPromptVoiceConfigCompatible(targetModel, options.voiceDesignConfig)) {
      throw new Error("当前语音设计模型与所选故事语音模型不兼容");
    }
    endpoint = normalizeAliyunCustomizationEndpoint(options.voiceDesignConfig?.baseURL || options.config?.baseUrl);
    apiKey = trimText(options.voiceDesignConfig?.apiKey) || apiKey;
    if (isAliyunDirectCosyVoiceModel(targetModel)) {
      payload = {
        model: "voice-enrollment",
        input: {
          action: "create_voice",
          target_model: targetModel,
          voice_prompt: trimText(options.promptText),
          preview_text: BUSINESS_VOICE_PRESET_SEED_TEXT,
          prefix: buildDirectAliyunVoiceName(preferredName, 10),
        },
        parameters: {
          sample_rate: requestedSampleRate,
          response_format: "wav",
        },
      };
    } else if (isAliyunDirectQwenVoiceDesignModel(targetModel)) {
      payload = {
        model: "qwen-voice-design",
        input: {
          action: "create",
          target_model: targetModel,
          voice_prompt: trimText(options.promptText),
          preview_text: BUSINESS_VOICE_PRESET_SEED_TEXT,
          preferred_name: preferredName,
          language: "zh",
        },
        parameters: {
          sample_rate: requestedSampleRate,
          response_format: "wav",
        },
      };
    }
  } else if (isAliyunDirectCosyVoiceModel(targetModel)) {
    // targetModel 是 cosyvoice 模型，API 用 voice-enrollment 创建音色
    const publicReferenceUrl = await resolveDirectAliyunReferenceAudioUrl(trimText(options.referenceAudioSource));
    payload = {
      model: "voice-enrollment",
      input: {
        action: "create_voice",
        target_model: targetModel,
        url: publicReferenceUrl,
        prefix: buildDirectAliyunVoiceName(preferredName, 10),
      },
      parameters: {
        sample_rate: requestedSampleRate,
        response_format: "wav",
      },
    };
  } else if (isAliyunDirectQwenVoiceCloneModel(targetModel)) {
    const dataUri = await resolveDirectAliyunReferenceAudioDataUri(trimText(options.referenceAudioSource));
    payload = {
      model: "qwen-voice-enrollment",
      input: {
        action: "create",
        target_model: targetModel,
        preferred_name: preferredName,
        audio: {
          data: dataUri,
        },
      },
      parameters: {
        sample_rate: requestedSampleRate,
        response_format: "wav",
      },
    };
  }

  if (!payload) {
    throw new Error("当前阿里百炼模型不支持该绑定模式");
  }
  if (!apiKey) {
    throw new Error("当前阿里百炼模型缺少 API Key");
  }

  if (isVoicePreviewDebugEnabled()) {
    console.log("[voice:preview:custom_voice] creating/updating custom voice", JSON.stringify({
      mode: options.mode,
      targetModel,
      endpoint: endpoint.slice(0, 80),
      apiKeyPrefix: apiKey.slice(0, 8) + "***",
      payloadKeys: Object.keys(payload),
      inputKeys: Object.keys(payload?.input || {}),
      hasUrl: Boolean(payload?.input?.url),
      hasAudioData: Boolean(payload?.input?.audio?.data),
      preferredName,
      sampleRate: requestedSampleRate,
      cacheHit: Boolean(cachedVoiceId),
    }));
  }

  const response = await axios.post(endpoint, payload, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    timeout: 120000,
  }).catch((err) => {
    const axiosErr = axios.isAxiosError(err) ? err : null;
    console.error("[voice:preview:custom_voice] API call failed", JSON.stringify({
      mode: options.mode,
      targetModel,
      status: axiosErr?.response?.status,
      statusText: axiosErr?.response?.statusText,
      code: axiosErr?.code,
      errorCode: axiosErr?.response?.data?.code,
      errorMessage: axiosErr?.response?.data?.message,
      requestId: axiosErr?.response?.headers?.["x-acs-request-id"] || axiosErr?.response?.headers?.["x-request-id"],
      endpoint: endpoint.slice(0, 80),
      responseBody: axiosErr?.response?.data,
    }));
    throw err;
  });
  // 成功时的日志（方便追踪 voice_id 返回）
  if (isVoicePreviewDebugEnabled()) {
    console.log("[voice:preview:custom_voice] success", JSON.stringify({
      mode: options.mode,
      targetModel,
      voiceId: extractDirectAliyunCustomVoiceId(response.data),
      responseKeys: Object.keys(response.data || {}),
      requestId: response.headers?.["x-acs-request-id"] || response.headers?.["x-request-id"],
    }));
  }
  const responseData = response.data && typeof response.data === "object" ? response.data : null;
  const voiceId = extractDirectAliyunCustomVoiceId(responseData);
  if (!voiceId) {
    throw new Error("阿里云官方复刻/设计接口未返回 voice_id");
  }
  await setDirectAliyunCustomVoiceCache(cacheKey, voiceId);
  return {
    voiceId,
    fresh: true,
    responseData,
  };
}

async function synthesizeDirectAliyunPreviewAudio(options: {
  config: any;
  headers: Record<string, string>;
  userId: number;
  text: string;
  voiceId: string;
  format: string;
  sampleRate?: number | null;
  speed?: number | null;
  /** 指定的 TTS 模型，当 config.model 被克隆 API 模型覆盖时使用 */
  ttsModel?: string;
}): Promise<{ sourceUrl: string; data: Record<string, any> }> {
  const directModel = normalizeAliyunDirectTtsModel(trimText(options.ttsModel || options.config?.model));
  if (isAliyunDirectCosyVoiceModel(directModel)) {
    const buffer = await synthesizeAliyunDirectCosyVoiceBuffer({
      apiKey: trimText(options.config?.apiKey),
      baseUrl: options.config?.baseUrl,
      model: directModel,
      voiceId: trimText(options.voiceId),
      text: trimText(options.text),
      format: options.format,
      sampleRate: options.sampleRate,
      speed: options.speed,
    });
    return {
      sourceUrl: await persistPreviewAudioBuffer(options.userId, buffer, options.format),
      data: {
        localGenerated: true,
        mode: "websocket",
        voice: trimText(options.voiceId),
        model: directModel,
        customVoice: true,
      },
    };
  }

  const response = await axios.post(
    resolveAliyunDirectTtsEndpoint(options.config?.baseUrl),
    {
      model: directModel,
      input: {
        text: trimText(options.text),
        language_type: "Chinese",
        voice: trimText(options.voiceId),
      },
    },
    {
      headers: options.headers,
      timeout: 120000,
    },
  );
  const responseData = response.data && typeof response.data === "object" ? response.data : {};
  const sourceUrl = trimText(responseData?.output?.audio?.url);
  if (!sourceUrl) {
    throw new Error("阿里百炼语音合成未返回可用音频地址");
  }
  return {
    sourceUrl,
    data: {
      ...responseData,
      customVoice: true,
    },
  };
}

async function synthesizeDirectAliyunPreviewAudioWithRetry(options: {
  config: any;
  headers: Record<string, string>;
  userId: number;
  text: string;
  voiceId: string;
  format: string;
  sampleRate?: number | null;
  speed?: number | null;
  fresh?: boolean;
  /** 指定的 TTS 模型，当 config.model 被克隆 API 模型覆盖时使用 */
  ttsModel?: string;
}): Promise<{ sourceUrl: string; data: Record<string, any> }> {
  let lastError: unknown = null;
  const maxAttempts = options.fresh ? DIRECT_ALIYUN_CUSTOM_VOICE_READY_RETRY_DELAYS_MS.length + 1 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await synthesizeDirectAliyunPreviewAudio({ ...options, ttsModel: options.ttsModel });
    } catch (err) {
      lastError = err;
      if (attempt >= maxAttempts - 1) {
        break;
      }
      await sleep(DIRECT_ALIYUN_CUSTOM_VOICE_READY_RETRY_DELAYS_MS[attempt] || 1000);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("阿里百炼语音合成失败");
}

async function synthesizeDirectAliyunReferenceBuffer(options: {
  config: any;
  headers: Record<string, string>;
  model: string;
  voiceId: string;
  text: string;
  sampleRate?: number | null;
}): Promise<Buffer> {
  const { config, headers, model, voiceId, text, sampleRate } = options;
  if (isAliyunDirectCosyVoiceModel(model)) {
    return synthesizeAliyunDirectCosyVoiceBuffer({
      apiKey: String(config.apiKey || "").trim(),
      baseUrl: config.baseUrl,
      model,
      voiceId,
      text,
      format: "wav",
      sampleRate,
    });
  }

  const endpoint = resolveAliyunDirectTtsEndpoint(config.baseUrl);
  const response = await axios.post(
    endpoint,
    {
      model,
      input: {
        text,
        language_type: "Chinese",
        ...(voiceId ? { voice: voiceId } : {}),
      },
    },
    { headers, timeout: 120000 },
  );
  const sourceUrl = String(response.data?.output?.audio?.url || "").trim();
  if (!sourceUrl) {
    throw new Error("未能生成参考音色");
  }
  const audioResponse = await axios.get(sourceUrl, {
    responseType: "arraybuffer",
    timeout: 120000,
  });
  return Buffer.from(audioResponse.data);
}

/**
 * 按当前绑定模式生成"可复用参考音频文件"。
 * text/mix/prompt_voice 最终都会落成一个 wav 文件，供后续统一走 clone 通道。
 */
export async function synthesizeReferenceAudioFromMode(options: {
  config: any;
  manufacturer: string;
  baseUrl: string;
  headers: Record<string, string>;
  mode: VoiceMode;
  voiceId: string;
  promptText: string;
  mixVoices: Array<{ voiceId: string; weight?: number | null }>;
  sampleRate?: number | null;
  resolvedProvider: string;
  textSeed?: string;
  userId: number;
  voiceDesignConfig?: VoiceDesignConfig | null;
  roleId?: string | null;
}): Promise<SynthesizedReferenceAudioResult> {
  const {
    config,
    manufacturer,
    baseUrl,
    headers,
    mode,
    voiceId,
    promptText,
    mixVoices,
    sampleRate,
    resolvedProvider,
    textSeed = BUSINESS_VOICE_PRESET_SEED_TEXT,
    userId,
    voiceDesignConfig = null,
    roleId = "",
  } = options;
  const normalizedRoleId = trimText(roleId) || "";
  const currentTargetModel = normalizeAliyunDirectTtsModel(trimText(config?.model));

  const cachePath = buildGeneratedReferencePath(buildReferenceAudioCacheSeed({
    manufacturer,
    configId: Number(config?.id || 0),
    targetModel: currentTargetModel,
    mode,
    voiceId,
    textSeed,
    promptText,
    mixVoices,
  }), normalizedRoleId);
  if (await u.oss.fileExists(cachePath)) {
    const cachedMeta = await readGeneratedReferenceMeta(cachePath);
    const cachedTargetModel = normalizeAliyunDirectTtsModel(trimText(cachedMeta?.targetModel));
    if (!cachedTargetModel || cachedTargetModel === currentTargetModel) {
      return {
        audioPath: cachePath,
        customVoiceId: trimText(cachedMeta?.customVoiceId) || undefined,
        customVoiceFresh: false,
        requestModel: trimText(cachedMeta?.requestModel) || undefined,
        targetModel: trimText(cachedMeta?.targetModel) || undefined,
      };
    }
  }

  /**
   * 参考音频最终会进入 clone 通道，因此这里统一把落盘格式收成阿里可稳定解码的 PCM WAV。
   * 否则语音设计模型返回的 float wav / 其它封装格式会在下一步 clone 时直接报 DecoderError。
   */
  async function writeCloneReadyReference(buffer: Buffer, sourceExt?: string | null) {
    const normalizedBuffer = await normalizeAudioBufferToPcmWav({
      buffer,
      sourceExt,
      sampleRate: 24000,
    });
    await u.oss.writeFile(cachePath, normalizedBuffer);
    return cachePath;
  }

  if (mode === "prompt_voice") {
    const designed = await synthesizeVoiceDesignBuffer({
      userId,
      config: voiceDesignConfig,
      promptText,
      previewText: textSeed,
      preferredName: voiceId || "story_prompt_voice",
      format: "wav",
    });
    const audioPath = await writeCloneReadyReference(designed.buffer, inferAudioExt(designed.sourceUrl || "preview.wav"));
    const customVoiceId = extractDirectAliyunCustomVoiceId(designed.responseData);
    if (customVoiceId) {
      await writeGeneratedReferenceMeta(audioPath, {
        customVoiceId,
        requestModel: designed.requestModel,
        targetModel: designed.targetModel,
        generatedBy: mode,
        roleId: normalizedRoleId || undefined,
        createdAt: Date.now(),
      });
    }
    return {
      audioPath,
      customVoiceId: customVoiceId || undefined,
      customVoiceFresh: Boolean(customVoiceId),
      requestModel: designed.requestModel,
      targetModel: designed.targetModel,
    };
  }

  let sourceUrl = "";

  if (isDirectAliyunManufacturer(manufacturer)) {
    const directModel = normalizeAliyunDirectTtsModel(String(config.model || "").trim());
    const directVoiceId = String(voiceId || "").trim() || defaultAliyunDirectVoiceId(directModel);
    if (mode === "mix") {
      const normalizedMixVoices = normalizeMixVoiceItems(mixVoices);
      if (!normalizedMixVoices.length) {
        throw new Error("混合模式需要选择音色");
      }
      const buffers = await Promise.all(
        normalizedMixVoices.map(async (item) => ({
          buffer: await synthesizeDirectAliyunReferenceBuffer({
            config,
            headers,
            model: directModel,
            voiceId: item.voiceId,
            text: textSeed,
            sampleRate,
          }),
          weight: item.weight,
        })),
      );
      const mixedBuffer = mixPcmWavBuffers(buffers);
      return { audioPath: await writeCloneReadyReference(mixedBuffer, "wav") };
    }
    if (mode !== "text") {
      throw new Error("当前语音模型不支持该绑定模式");
    }
    if (isAliyunDirectCosyVoiceModel(directModel)) {
      const buffer = await synthesizeAliyunDirectCosyVoiceBuffer({
        apiKey: String(config.apiKey || "").trim(),
        baseUrl: config.baseUrl,
        model: directModel,
        voiceId: directVoiceId,
        text: textSeed,
        format: "wav",
        sampleRate,
      });
      return { audioPath: await writeCloneReadyReference(buffer, "wav") };
    }
    const buffer = await synthesizeDirectAliyunReferenceBuffer({
      config,
      headers,
      model: directModel,
      voiceId: directVoiceId,
      text: textSeed,
      sampleRate,
    });
    return { audioPath: await writeCloneReadyReference(buffer, "wav") };
  } else if (isMiniMaxVoiceManufacturer(manufacturer)) {
    // MiniMax TTS
    const { synthesizeMiniMaxTtsBuffer } = await import("@/lib/miniMaxVoice");
    const minimaxVoiceId = String(voiceId || "Chinese_Male_Qn").trim();
    const minimaxSpeed = Number(options.config?.speed || 1.0);
    const minimaxEmotion = String(options.config?.emotion || "happy").trim();
    const result = await synthesizeMiniMaxTtsBuffer({
      apiKey: String(config.apiKey || "").trim(),
      model: String(config.model || "speech-02-hd").trim(),
      text: textSeed,
      voiceId: minimaxVoiceId,
      speed: minimaxSpeed,
      emotion: minimaxEmotion,
      outputFormat: "hex",
      sampleRate: sampleRate || 32000,
    });
    return { audioPath: await writeCloneReadyReference(result.buffer, "mp3") };
  } else if (manufacturer === "moss_tts_nano") {
    // MOSS-TTS-Nano 本地推理（text / clone 模式）
    const { synthesizeMossTts, getMossTtsInstallStatus } = await import("@/lib/localMossTts");
    const status = await getMossTtsInstallStatus();
    if (status.status !== "installed") {
      throw new Error(`MOSS-TTS-Nano 未安装: ${status.message}`);
    }
    // 对于 text 模式：用 voiceId 作为 base voice 生成
    // 对于 clone 模式：需要在外部先通过 referenceAudioPath 指定参考音频
    // 这里只负责把 textSeed 转成 wav 存档（实际合成在 preview 处理函数里调用 synthesizeMossTts）
    // synthesizeReferenceAudioFromMode 仅生成 seed wav 存档，供 clone 通道复用
    const seedAudioPath = await synthesizeMossTts({
      text: textSeed,
      outputPath: cachePath,
    });
    return { audioPath: seedAudioPath.audioPath };
  } else if (manufacturer === "xiaomimimo") {
    const { synthesizeXiaomiMimoTtsBuffer } = await import("@/lib/xiaomiMimoVoice");
    const result = await synthesizeXiaomiMimoTtsBuffer({
      apiKey: String(config.apiKey || "").trim(),
      baseUrl: String(config.baseUrl || "").trim(),
      model: String(config.model || "mimo-v2.5-tts").trim(),
      text: textSeed,
      voice: String(voiceId || "").trim() || "mimo_default",
      format: "wav",
    });
    return { audioPath: await writeCloneReadyReference(result.buffer, "wav") };
  } else {
    const payload: Record<string, any> = {
      text: textSeed,
      mode,
      format: "wav",
      use_cache: true,
    };
    const supplier = voiceSupplierFromManufacturer(manufacturer);
    if (supplier) payload.suppliers = supplier;
    if (isAliyunVoiceManufacturer(manufacturer) && String(config.model || "").trim()) {
      payload.model = String(config.model || "").trim();
    }
    if (voiceId) payload.voice_id = voiceId;
    if (resolvedProvider) payload.provider = resolvedProvider;
    if (mode === "mix") {
      payload.mix_voices = normalizeMixVoiceItems(mixVoices).map((item) => ({
        voice_id: item.voiceId,
        weight: item.weight,
      }));
    }
    const response = await axios.post(`${baseUrl}/v1/tts`, payload, { headers, timeout: 120000 });
    sourceUrl = resolveSourceUrl(response.data || {}, baseUrl);
  }

  if (!String(sourceUrl || "").trim()) {
    throw new Error("未能生成参考音色");
  }
  const persistedPath = await persistDerivedReferenceAudio(cachePath, sourceUrl);
  const persistedBuffer = await loadReferenceAudioBuffer(persistedPath);
  return { audioPath: await writeCloneReadyReference(persistedBuffer, inferAudioExt(sourceUrl || persistedPath)) };
}

// 流式语音预览（裸 PCM 流）
/**
 * 流式语音合成通道：边合成边把 PCM 推给前端
 *
 * 用途：语音模型「调用模式」选为「流式」时，前端不再等后端把整段音频落盘成 URL，
 * 而是直接 POST 到这里，每收到一块 PCM 就丢进播放队列 —— 首包即出声。
 *
 * 约束（与上游能力对齐）：
 * - 只有小米 mimo-v2.5-tts（预置音色）支持真流式；
 *   voicedesign / voiceclone 官方流式尚未上线（推理完一次性返回），这里直接拒绝，
 *   让前端自动回落非流式通道；
 * - 流式音频规格固定 PCM16LE / 24kHz / 单声道，响应头会把采样率告诉前端；
 * - 客户端断开（用户打断）时通过 AbortController 终止上游请求，避免白算。
 */
router.post(
  "/previewStream",
  validateFields({
    configId: z.number().optional().nullable(),
    text: z.string(),
    mode: z.enum(["text", "clone", "mix", "prompt_voice"]).optional(),
    voiceId: z.string().optional().nullable(),
  }),
  async (req, res) => {
    const { configId, text, mode = "text", voiceId } = req.body;
    try {
      const userId = Number((req as any)?.user?.id || 0);
      const persistedConfig = await getRuntimeStoryVoiceConfig(userId, configId);
      if (!persistedConfig) {
        return res.status(400).send(error("语音模型配置不存在"));
      }
      const normalizedConfig = normalizePersistedVoiceConfig({
        manufacturer: persistedConfig.manufacturer,
        modelType: persistedConfig.modelType,
        model: persistedConfig.model,
        baseUrl: persistedConfig.baseUrl,
      });
      const config = { ...persistedConfig, ...normalizedConfig };
      const manufacturer = String(config.manufacturer || "").trim().toLowerCase();
      const model = String(config.model || "").trim();
      const voice = String(voiceId || "").trim() || "mimo_default";
      const textValue = String(text || "").trim();

      if (manufacturer !== "xiaomimimo") {
        return res.status(400).send(error("当前语音模型不支持流式调用，请改用非流式"));
      }
      if (model !== "mimo-v2.5-tts") {
        // 音色设计 / 音色复刻的官方流式未上线，stream 只是"推理完一次性返回"，没有收益
        return res.status(400).send(error("该模型暂不支持真正的流式输出，请改用非流式"));
      }
      if (mode !== "text") {
        return res.status(400).send(error("流式调用仅支持预置音色（文本模式）"));
      }
      if (!textValue) {
        return res.status(400).send(error("待合成文本不能为空"));
      }

      // 先回响应头，前端拿到 200 就可以建播放队列，不必等第一块音频
      res.status(200);
      res.setHeader("Content-Type", "audio/L16;rate=24000;channels=1");
      res.setHeader("X-Audio-Format", "pcm16");
      res.setHeader("X-Audio-Sample-Rate", "24000");
      res.setHeader("X-Audio-Channels", "1");
      res.setHeader("Cache-Control", "no-store");
      // 反向代理（nginx 等）默认会攒包，显式关闭缓冲才能真正边收边播
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      // 客户端断开（用户打断播放）时终止上游，避免继续计费/占带宽
      const controller = new AbortController();
      let finished = false;
      req.on("close", () => {
        if (!finished) controller.abort();
      });

      const { synthesizeXiaomiMimoTtsStream } = await import("@/lib/xiaomiMimoVoice");
      const result = await synthesizeXiaomiMimoTtsStream({
        apiKey: String(config.apiKey || "").trim(),
        baseUrl: String(config.baseUrl || "").trim(),
        model,
        text: textValue,
        voice,
        signal: controller.signal,
        // 每收到一块就直接写进响应体，Node 会按 chunked 立刻发给浏览器
        onChunk: (chunk) => {
          if (!finished && !res.writableEnded) res.write(chunk);
        },
      });
      finished = true;
      console.log("[voice] previewStream 完成", {
        configId: Number(config.id || 0),
        model,
        voice,
        textLength: textValue.length,
        chunkCount: result.chunkCount,
        pcmBytes: result.pcmBuffer.length,
      });
      res.end();
    } catch (err) {
      const message = summarizePreviewError(err);
      console.error("[voice] previewStream failed", message);
      if (res.headersSent) {
        // 已经开始推流：只能中断连接，让前端识别为"流异常"并回落非流式
        res.end();
      } else {
        res.status(500).send(error(u.error(err).message || "流式语音合成失败"));
      }
    }
  },
);

// 语音预览
router.post(
  "/",
  validateFields({
    configId: z.number().optional().nullable(),
    roleId: z.string().optional().nullable(),
    text: z.string(),
    mode: z.enum(["text", "clone", "mix", "prompt_voice"]).optional(),
    voiceId: z.string().optional().nullable(),
    speed: z.number().optional().nullable(),
    format: z.string().optional().nullable(),
    sampleRate: z.number().optional().nullable(),
    referenceText: z.string().optional().nullable(),
    referenceAudioBase64: z.string().optional().nullable(),
    referenceAudioPath: z.string().optional().nullable(),
    promptText: z.string().optional().nullable(),
    mixVoices: z
      .array(
        z.object({
          voiceId: z.string(),
          weight: z.number().optional().nullable(),
        }),
      )
      .optional()
      .nullable(),
  }),
  async (req, res) => {
    const debugContext: Record<string, unknown> = {
      route: "/voice/preview",
    };
    try {
      const {
        configId,
        roleId,
        text,
        mode = "text",
        voiceId,
        speed,
        format,
        sampleRate,
        referenceText,
        referenceAudioBase64,
        referenceAudioPath,
        promptText,
        mixVoices,
      } = req.body;
      debugContext.request = {
        configId: configId ?? null,
        mode,
        voiceId: String(voiceId || "").trim() || null,
        textLength: String(text || "").length,
        hasReferenceText: !!String(referenceText || "").trim(),
        hasReferenceAudioBase64: !!String(referenceAudioBase64 || "").trim(),
        hasReferenceAudioPath: !!String(referenceAudioPath || "").trim(),
        promptTextLength: String(promptText || "").trim().length,
        mixVoiceCount: Array.isArray(mixVoices) ? mixVoices.length : 0,
        roleId: String(roleId || "").trim() || null,
      };

      const userId = Number((req as any)?.user?.id || 0);
      const persistedConfig = await getRuntimeStoryVoiceConfig(userId, configId);
      if (!persistedConfig) {
        return res.status(400).send(error("语音模型配置不存在"));
      }
      const normalizedConfig = normalizePersistedVoiceConfig({
        manufacturer: persistedConfig.manufacturer,
        modelType: persistedConfig.modelType,
        model: persistedConfig.model,
        baseUrl: persistedConfig.baseUrl,
      });
      const config = {
        ...persistedConfig,
        ...normalizedConfig,
      };
      debugContext.userId = userId;
      debugContext.config = {
        id: Number(config.id || 0),
        manufacturer: String(config.manufacturer || "").trim(),
        model: String(config.model || "").trim(),
        modelType: String(config.modelType || "").trim(),
        baseUrl: String(config.baseUrl || "").trim(),
      };
      debugContext.requestedConfigId = configId ?? null;
      debugContext.resolvedConfigId = Number(config.id || 0);

      let baseUrl = normalizeVoiceBaseUrl(config.baseUrl);
      console.error("[voice] preview /voice/preview ", {baseUrl:config.baseUrl,
        manufacturer:persistedConfig.manufacturer,
        model:persistedConfig.model
      });
      let manufacturer = String(config.manufacturer || "").trim();
      const voiceDesignConfig = mode === "prompt_voice" ? await getStoryVoiceDesignConfig(userId) : null;
      const voiceCloneConfig = mode === "clone" ? await getStoryVoiceCloneConfig(userId) : null;
      // 不同模式应该用对应的模型槽位来判断兼容性：
      // - prompt_voice → 用 语音设计模型 (voiceDesignConfig)
      // - clone → 用 语音克隆模型 (voiceCloneConfig)
      // - text / mix → 用 语音合成 TTS (config)
      const compatibilityConfig = mode === "prompt_voice"
        ? voiceDesignConfig
        : mode === "clone"
          ? voiceCloneConfig
          : null;
      const unsupportedModeReason = resolveUnsupportedVoiceModeReason({
        manufacturer: compatibilityConfig
          ? String(compatibilityConfig.manufacturer || "").trim()
          : manufacturer,
        modelType: compatibilityConfig
          ? String((compatibilityConfig as any)?.modelType || "").trim()
          : config.modelType,
        model: compatibilityConfig
          ? String(compatibilityConfig.model || "").trim()
          : config.model,
        mode,
      });
      if (unsupportedModeReason) {
        console.error("[preview] 模式不支持", {
          unsupportedModeReason,
          mode,
          manufacturer: compatibilityConfig
            ? compatibilityConfig.manufacturer
            : manufacturer,
          model: compatibilityConfig
            ? compatibilityConfig.model
            : config.model,
        });
        return res.status(400).send(error(unsupportedModeReason));
      }
      if (mode === "prompt_voice" && !voiceDesignConfig) {
        return res.status(400).send(error("请先在设置里配置语音设计模型"));
      }
      if (mode === "clone" && !voiceCloneConfig) {
        return res.status(400).send(error("请先在设置里配置语音克隆模型"));
      }
      // clone 模式下，用 语音克隆模型的 config 覆盖当前 TTS config，确保下游合成使用正确的模型/密钥
      // 注意：保存原始 TTS model，用于 createDirectAliyunCustomVoice 的音色创建
      const originalTtsModel = config.model;
      if (mode === "clone" && voiceCloneConfig) {
        config.model = voiceCloneConfig.model;
        config.apiKey = voiceCloneConfig.apiKey;
        config.baseUrl = voiceCloneConfig.baseURL;
        config.manufacturer = voiceCloneConfig.manufacturer;
        // 重新计算 baseUrl/manufacturer 等派生变量
        baseUrl = normalizeVoiceBaseUrl(config.baseUrl);
        manufacturer = String(config.manufacturer || "").trim();
      }
      const suppliers = voiceSupplierFromManufacturer(manufacturer);
      const directAliyun = isDirectAliyunManufacturer(manufacturer);
      const headers: Record<string, string> = {};
      if (config.apiKey) {
        headers.Authorization = `Bearer ${config.apiKey}`;
      }

      const payload: Record<string, any> = {
        text,
        mode,
        format: normalizePreviewFormat(format),
        use_cache: true,
      };
      const normalizedSampleRate = normalizePreviewSampleRate(sampleRate);
      if (suppliers) {
        payload.suppliers = suppliers;
      }
      if (typeof speed === "number") {
        payload.speed = speed;
      }
      if (isAliyunVoiceManufacturer(manufacturer) && String(config.model || "").trim()) {
        payload.model = String(config.model || "").trim();
      }

      let resolvedProvider = "";
      const businessPresets = await ensureBusinessVoicePresets(userId);
      const isMossLocal = manufacturer === "moss_tts_nano";
      const isSiliconFlow = manufacturer === "siliconflow";
      const isXiaomiMimo = manufacturer === "xiaomimimo";
      let providerPresetPool: any[] = [];
      if (isMossLocal || isSiliconFlow || isXiaomiMimo) {
        // 这些厂商没有 /voices 系统音色接口（或只支持业务预设/克隆），直接跳过远程拉取
        providerPresetPool = [];
      } else if (directAliyun) {
        providerPresetPool = directAliyunVoicePresets(String(config.model || "").trim());
      } else {
        try {
          providerPresetPool = filterVoicePresetsByManufacturer(await fetchVoicePresets(baseUrl, headers, manufacturer), manufacturer);
        } catch (err) {
          console.warn(`[preview] fetch voice presets failed, fallback to business presets only: manufacturer=${manufacturer} baseUrl=${baseUrl} error=${(err as Error)?.message || String(err)}`);
          providerPresetPool = [];
        }
      }
      const mergedPresetPool = [...businessPresets, ...providerPresetPool].filter(
        (item, index, list) => list.findIndex((row) => row.voiceId === item.voiceId) === index,
      );
      const rawVoiceId = String(voiceId || "").trim();
      if (DebugLogUtil.isDebugLogEnabled()) { console.log("[voice-preview]", JSON.stringify({ mode, voiceId: rawVoiceId, refPath: referenceAudioPath, directAliyun, configId, model: config.model })); }
      let effectiveVoiceId = rawVoiceId;
      let presetProvider = "";
      let businessPreset = findBusinessVoicePreset(effectiveVoiceId);
      let preset = effectiveVoiceId ? mergedPresetPool.find((item: { voiceId: string }) => item.voiceId === effectiveVoiceId) : null;
      const resolvedReferenceAudioSource = toReferenceAudioSource(referenceAudioPath, referenceAudioBase64);

      if (!preset && effectiveVoiceId) {
        const fallbackId = fallbackBusinessVoiceId(inferVoiceGenderHint(effectiveVoiceId));
        if (fallbackId) {
          effectiveVoiceId = fallbackId;
          businessPreset = findBusinessVoicePreset(fallbackId);
          preset = mergedPresetPool.find((item: { voiceId: string }) => item.voiceId === fallbackId) || businessPreset;
        }
      }
      presetProvider = String(preset?.provider || "").trim();

      if (presetProvider && !directAliyun) resolvedProvider = presetProvider;

      let compatibilityPresetId = "";
      if (businessPreset) {
        compatibilityPresetId = businessPreset.voiceId;
        if (
          String(text || "").trim() === String(businessPreset.referenceText || "").trim()
          && (!speed || Number(speed) === 1)
        ) {
          const seedAudioUrl = buildProxyAudioUrl(req, null, businessPreset.referencePath);
          return res.status(200).send(success({
            audioUrl: seedAudioUrl,
            data: {
              compatibilityPreset: businessPreset.voiceId,
              compatibilitySeed: true,
            },
          }));
        }
        // 只有在没有传入参考音频时，才走系统音色 fallback
        // 如果传入了参考音频（referenceAudioPath 或 referenceAudioBase64），应该用这个音频做克隆
        const hasReferenceAudio = resolvedReferenceAudioSource || normalizeBase64(referenceAudioBase64);
        if (directAliyun && !hasReferenceAudio) {
          const directFallbackVoiceId = resolveDirectAliyunBusinessPresetVoiceId(config, businessPreset);
          if (directFallbackVoiceId) {
            effectiveVoiceId = directFallbackVoiceId;
            preset = providerPresetPool.find((item: { voiceId: string }) => item.voiceId === directFallbackVoiceId) || null;
            businessPreset = null;
            presetProvider = String(preset?.provider || "").trim();
          }
        }
      }

      // 业务预设场景：直接走各自厂商的 clone 通道，不再统一走本地网关。
      if (businessPreset) {
        if (DebugLogUtil.isDebugLogEnabled()) {
          console.log("[voice-preview] businessPreset", JSON.stringify({
            voiceId: businessPreset.voiceId,
            directAliyun,
            resolvedRef: resolvedReferenceAudioSource,
            effectiveRefPath: resolvedReferenceAudioSource || businessPreset.referencePath,
          }));
        }
        if (directAliyun) {
          // 走 direct Aliyun clone 通道 - 直接用参考音频创建 custom voice
          const effectiveRefPath = resolvedReferenceAudioSource || businessPreset.referencePath;
          if (DebugLogUtil.isDebugLogEnabled()) {
            console.log("[voice-preview] directAliyun businessPreset clone", JSON.stringify({
              effectiveRefPath,
              refSource: resolvedReferenceAudioSource,
              presetRef: businessPreset.referencePath,
              voiceId: businessPreset.voiceId,
            }));
          }
          let customVoice = await createDirectAliyunCustomVoice({
            config,
            mode: "clone",
            referenceAudioSource: effectiveRefPath,
            sampleRate: normalizedSampleRate,
            ttsModel: originalTtsModel,
          });
          if (DebugLogUtil.isDebugLogEnabled()) { console.log("[voice-preview] customVoice", JSON.stringify({ voiceId: customVoice.voiceId, fresh: customVoice.fresh })); }
          const synthesized = await synthesizeDirectAliyunPreviewAudioWithRetry({
            config,
            headers,
            userId,
            text,
            voiceId: customVoice.voiceId,
            format: payload.format,
            sampleRate: normalizedSampleRate,
            speed,
            fresh: customVoice.fresh,
            ttsModel: originalTtsModel,
          });
          const audioUrl = buildProxyAudioUrl(req, config?.id, synthesized.sourceUrl);
          return res.status(200).send(success({
            audioUrl,
            data: {
              ...synthesized.data,
              customVoiceId: customVoice.voiceId,
              customVoiceMode: "clone",
              compatibilityPreset: businessPreset.voiceId,
            },
          }));
        } else if (isMiniMaxVoiceManufacturer(manufacturer)) {
          // MiniMax 厂商走自己的 TTS 接口
          // 业务预设的 voiceId 不是 minimax 的系统音色，需要 fallback
          const { synthesizeMiniMaxTtsBuffer, MINIMAX_VOICE_ID_MALE, MINIMAX_VOICE_ID_FEMALE } = await import("@/lib/miniMaxVoice");
          const minimaxVoiceId = businessPreset.fallbackGender === "female"
            ? MINIMAX_VOICE_ID_FEMALE
            : MINIMAX_VOICE_ID_MALE;
          const result = await synthesizeMiniMaxTtsBuffer({
            apiKey: String(config.apiKey || "").trim(),
            model: String(config.model || "speech-02-hd").trim(),
            voiceId: minimaxVoiceId,
            text: String(text || "").trim(),
            speed,
          });
          const format = String(payload.format || "mp3").trim().toLowerCase() || "mp3";
          const sourceUrl = await persistPreviewAudioBuffer(userId, result.buffer, format);
          const audioUrl = buildProxyAudioUrl(req, config?.id, sourceUrl);
          return res.status(200).send(success({
            audioUrl,
            data: {
              localGenerated: true,
              model: String(config.model || "speech-02-hd").trim(),
              voice: businessPreset.voiceId,
              compatibilityPreset: businessPreset.voiceId,
            },
          }));
        } else if (manufacturer === "siliconflow") {
          const { synthesizeSiliconFlowCloneBuffer, SILICONFLOW_DEFAULT_VOICE } = await import("@/lib/siliconflowVoice");
          const apiKey = String(config.apiKey || "").trim();
          const model = String(config.model || "").trim();
          const refPath = resolvedReferenceAudioSource || businessPreset.referencePath;
          const refBuffer = await loadReferenceAudioBuffer(refPath);
          const refExt = inferAudioExt(refPath) || "wav";
          const sfCloneResult = await synthesizeSiliconFlowCloneBuffer({
            apiKey,
            model,
            uploadModel: "nlp/MOSS-TTSD-v0.5",
            text: String(text || "").trim(),
            referenceAudioBuffer: refBuffer,
            referenceAudioFilename: `clone_${Date.now()}.${refExt}`,
            responseFormat: String(payload.format || "mp3").trim().toLowerCase() || "mp3",
          });
          const sfFormat = String(payload.format || "mp3").trim().toLowerCase() || "mp3";
          const sfSourceUrl = await persistPreviewAudioBuffer(userId, sfCloneResult.buffer, sfFormat);
          return res.status(200).send(success({
            audioUrl: buildProxyAudioUrl(req, config?.id, sfSourceUrl),
            data: {
              localGenerated: true,
              model,
              voice: effectiveVoiceId || SILICONFLOW_DEFAULT_VOICE,
              compatibilityPreset: businessPreset.voiceId,
            },
          }));
        } else if (manufacturer === "moss_tts_nano") {
          // MOSS-TTS-Nano 本地克隆模式
          const { synthesizeMossTts } = await import("@/lib/localMossTts");
          const outFormat = String(payload.format || "wav").trim().toLowerCase() || "wav";
          const cloneSavePath = `/user/${userId}/game/voice-preview/${uuidv4()}.${outFormat}`;
          await synthesizeMossTts({
            text: String(text || "").trim(),
            outputPath: cloneSavePath,
            promptSpeech: resolvedReferenceAudioSource || businessPreset.referencePath,
            speed: speed || 1.0,
          });
          return res.status(200).send(success({
            audioUrl: buildProxyAudioUrl(req, config?.id, cloneSavePath),
            data: {
              localGenerated: true,
              model: "moss-tts-nano-100m",
              voice: effectiveVoiceId || "default",
            },
          }));
        } else if (manufacturer === "xiaomimimo") {
          // xiaomimimo 克隆模式
          const { synthesizeXiaomiMimoVoiceCloneBuffer } = await import("@/lib/xiaomiMimoVoice");
          const outFormat = String(payload.format || "mp3").trim().toLowerCase() || "mp3";
          const refPath = resolvedReferenceAudioSource || businessPreset.referencePath;
          const refBuffer = await loadReferenceAudioBuffer(refPath);
          const result = await synthesizeXiaomiMimoVoiceCloneBuffer({
            apiKey: String(config.apiKey || "").trim(),
            baseUrl: String(config.baseUrl || "").trim(),
            model: String(config.model || "mimo-v2.5-tts-voiceclone").trim(),
            text: String(text || "").trim(),
            referenceAudioBuffer: refBuffer,
            referenceAudioMime: "audio/mpeg",
            format: outFormat,
          });
          const sourceUrl = await persistPreviewAudioBuffer(userId, result.buffer, outFormat);
          console.log("[voice-preview] xiaomimimo clone path", {
            sourceUrl,
            bufferBytes: result.buffer?.length || 0,
            model: String(config.model || "mimo-v2.5-tts-voiceclone").trim(),
            configId: config?.id,
            configManufacturer: String(config.manufacturer || "").trim(),
            configBaseUrl: String(config.baseUrl || "").trim(),
            textLength: String(text || "").length,
            refPath: refPath,
          });
          return res.status(200).send(success({
            audioUrl: buildProxyAudioUrl(req, config?.id, sourceUrl),
            data: {
              localGenerated: true,
              model: String(config.model || "mimo-v2.5-tts-voiceclone").trim(),
              voice: effectiveVoiceId || "mimo_default",
              compatibilityPreset: businessPreset.voiceId,
            },
          }));
        } else {
          // 没有匹配的克隆通道，不再兜底走 local CosyVoice (127.0.0.1:8000)。
          return res.status(400).send(error(`当前 TTS 厂商 "${manufacturer || "unknown"}" 不支持克隆通道。请在设置里配置"语音克隆模型"槽位。`));
        }
      }

      if (mode === "text") {
        if (effectiveVoiceId) payload.voice_id = effectiveVoiceId;
        if (resolvedProvider) payload.provider = resolvedProvider;
      } else if (mode === "clone") {
        if (DebugLogUtil.isDebugLogEnabled()) { console.log("[voice-preview] clone mode", JSON.stringify({ refSource: resolvedReferenceAudioSource, directAliyun })); }
        if (resolvedReferenceAudioSource) {
          if (directAliyun) {
            console.log("[voice-preview] aliyun clone path", { refSource: resolvedReferenceAudioSource, model: config.model });
            const explicitCustomVoiceId = trimText(effectiveVoiceId);
            const generatedMeta = !/^https?:\/\//i.test(resolvedReferenceAudioSource) && !/^data:/i.test(resolvedReferenceAudioSource)
              ? await readGeneratedReferenceMeta(resolvedReferenceAudioSource)
              : null;
            console.log("[voice-preview] generatedMeta", { path: resolvedReferenceAudioSource, meta: generatedMeta });
            // 如果这份参考音频本身就是阿里"提示词设计/官方设计"第一次返回的结果，
            // 并且目标模型一致，就直接复用当时返回的专属 voice_id，不再把同一份音频拿去二次复刻。
            // 但如果是 MiniMax 等第三方厂商的 voice_design 生成的参考音频，不能跨厂商复用。
            const reusableCustomVoiceId = trimText(generatedMeta?.customVoiceId);
            const reusableTargetModel = normalizeAliyunDirectTtsModel(trimText(generatedMeta?.targetModel));
            const currentTargetModel = normalizeAliyunDirectTtsModel(String(config.model || "").trim());
            const explicitVoiceIdMatchesCurrentModel = isVoiceIdCompatibleWithModel(explicitCustomVoiceId, currentTargetModel);
            // MiniMax 等第三方 voice_design 生成的参考音频，generatedBy === "prompt_voice"
            // 不能复用跨厂商的 voice_id，必须基于参考音频重新创建当前厂商的 clone voice
            const generatedByPromptVoice = trimText(generatedMeta?.generatedBy) === "prompt_voice";
            let customVoice: { voiceId: string; fresh: boolean; responseData: Record<string, any> | null };
            if (explicitVoiceIdMatchesCurrentModel && !generatedByPromptVoice && explicitCustomVoiceId) {
              customVoice = { voiceId: explicitCustomVoiceId, fresh: false, responseData: null };
            } else if (reusableCustomVoiceId && reusableTargetModel === currentTargetModel && !generatedByPromptVoice) {
              customVoice = { voiceId: reusableCustomVoiceId, fresh: false, responseData: null };
            } else {
              // 绕过缓存，确保拿到有效的 voiceId
              customVoice = await createDirectAliyunCustomVoice({
                config,
                mode,
                referenceAudioSource: resolvedReferenceAudioSource,
                sampleRate: normalizedSampleRate,
                bypassCache: true,
                ttsModel: originalTtsModel,
              });
              // 写入元数据，方便后续复用
              if (customVoice.voiceId) {
                await writeGeneratedReferenceMeta(resolvedReferenceAudioSource, {
                  customVoiceId: customVoice.voiceId,
                  targetModel: currentTargetModel,
                  generatedBy: "clone",
                  createdAt: Date.now(),
                });
              }
            }
            // 最终防御：确保 voiceId 有效
            if (!trimText(customVoice.voiceId)) {
              throw new Error("阿里云克隆音色创建失败：未返回有效的音色ID");
            }
            const synthesized = await synthesizeDirectAliyunPreviewAudioWithRetry({
              config,
              headers,
              userId,
              text,
              voiceId: customVoice.voiceId,
              format: payload.format,
              sampleRate: normalizedSampleRate,
              speed,
              fresh: customVoice.fresh,
              ttsModel: originalTtsModel,
            });
            const audioUrl = buildProxyAudioUrl(req, config?.id, synthesized.sourceUrl);
            return res.status(200).send(success({
              audioUrl,
              data: {
                ...synthesized.data,
                customVoiceId: customVoice.voiceId,
                customVoiceMode: mode,
              },
            }));
          }
          let cloned;
          if (isMiniMaxVoiceManufacturer(manufacturer)) {
            cloned = await synthesizeWithMiniMaxClone(
              req,
              config,
              userId,
              text,
              resolvedReferenceAudioSource,
              String(referenceText || "").trim(),
              payload.format,
              speed,
              effectiveVoiceId,
            );
          } else if (manufacturer === "siliconflow") {
            cloned = await synthesizeWithSiliconFlowClone(req, config, userId, text, resolvedReferenceAudioSource, String(referenceText || "").trim(), payload.format, speed);
          } else if (manufacturer === "moss_tts_nano") {
            cloned = await synthesizeWithMossTtsClone(req, userId, text, resolvedReferenceAudioSource, String(referenceText || "").trim(), payload.format, speed);
          } else if (manufacturer === "xiaomimimo") {
            const { synthesizeXiaomiMimoVoiceCloneBuffer } = await import("@/lib/xiaomiMimoVoice");
            const outFormat = String(payload.format || "mp3").trim().toLowerCase() || "mp3";
            const refBuffer = await loadReferenceAudioBuffer(resolvedReferenceAudioSource);
            const result = await synthesizeXiaomiMimoVoiceCloneBuffer({
              apiKey: String(config.apiKey || "").trim(),
              baseUrl: String(config.baseUrl || "").trim(),
              model: String(config.model || "mimo-v2.5-tts-voiceclone").trim(),
              text: String(text || "").trim(),
              referenceAudioBuffer: refBuffer,
              referenceAudioMime: "audio/mpeg",
              format: outFormat,
            });
            const sourceUrl = await persistPreviewAudioBuffer(userId, result.buffer, outFormat);
            cloned = {
              audioUrl: buildProxyAudioUrl(req, config?.id, sourceUrl),
              data: {
                localGenerated: true,
                model: String(config.model || "mimo-v2.5-tts-voiceclone").trim(),
                voice: effectiveVoiceId || "mimo_default",
                mode: "xiaomimimo_clone",
              },
            };
          } else {
            // 没有匹配的克隆通道，不再兜底走 local CosyVoice (127.0.0.1:8000)。
            // 直接报错，让用户在设置里配置正确的"语音克隆模型"。
            return res.status(400).send(error(`当前 TTS 厂商 "${manufacturer || "unknown"}" 不支持克隆通道。请在设置里配置"语音克隆模型"槽位，或换用支持 clone 的 TTS 模型（如 xiaomimimo / minimax / siliconflow / aliyun_direct / moss_tts_nano）。`));
          }
          return res.status(200).send(success({ audioUrl: cloned.audioUrl, data: cloned.data }));
        }
        return res.status(400).send(error("克隆模式需要参考音频"));
      } else if (mode === "mix") {
        const normalizedMixVoices = normalizeMixVoiceItems((mixVoices || []) as Array<{ voiceId: string; weight?: number | null }>);
        const mixList = normalizedMixVoices.map((item) => ({
          voice_id: item.voiceId,
          weight: item.weight,
        }));
        if (!mixList.length) {
          return res.status(400).send(error("混合模式需要选择音色"));
        }
        const mixIds = mixList.map((item: { voice_id: string }) => String(item.voice_id || "").trim()).filter(Boolean);
        const mixProvider = await resolveMixProviderForPreview({
          directAliyun,
          mixVoiceIds: mixIds,
          baseUrl,
          headers,
          manufacturer,
        });
        if (mixProvider) {
          payload.provider = mixProvider;
        }
        const generatedReference = await synthesizeReferenceAudioFromMode({
          config,
          manufacturer,
          baseUrl,
          headers,
          mode,
          voiceId: effectiveVoiceId,
          promptText: String(promptText || "").trim(),
          mixVoices: normalizedMixVoices,
          sampleRate: normalizedSampleRate,
          resolvedProvider: String(payload.provider || ""),
          userId,
          roleId: String(roleId || "").trim(),
        });
        if (directAliyun) {
          const customVoice = await createDirectAliyunCustomVoice({
            config,
            mode,
            referenceAudioSource: generatedReference.audioPath,
            sampleRate: normalizedSampleRate,
            mixVoices: normalizedMixVoices,
          });
          const synthesized = await synthesizeDirectAliyunPreviewAudioWithRetry({
            config,
            headers,
            userId,
            text,
            voiceId: customVoice.voiceId,
            format: payload.format,
            sampleRate: normalizedSampleRate,
            speed,
            fresh: customVoice.fresh,
          });
          const audioUrl = buildProxyAudioUrl(req, config?.id, synthesized.sourceUrl);
          return res.status(200).send(success({
            audioUrl,
            data: {
              ...synthesized.data,
              customVoiceId: customVoice.voiceId,
              customVoiceMode: mode,
              compatibilityReferencePath: generatedReference.audioPath,
            },
          }));
        }
        if (manufacturer === "xiaomimimo") {
          // xiaomimimo 的 prompt_voice 设计结果本身就是一段专属音色音频，
          // 官方接口没有 /v1/tts/clone_upload 这种上传通道。
          // 正确做法：用设计生成的 wav 作为参考音频，调用 voiceclone 接口合成目标文本。
          const { synthesizeXiaomiMimoVoiceCloneBuffer } = await import("@/lib/xiaomiMimoVoice");
          const outFormat = String(payload.format || "wav").trim().toLowerCase() || "wav";
          const refBuffer = await loadReferenceAudioBuffer(generatedReference.audioPath);
          const refExt = inferAudioExt(generatedReference.audioPath);
          const refMime = refExt === "mp3" ? "audio/mpeg" : "audio/wav";
          const cloneResult = await synthesizeXiaomiMimoVoiceCloneBuffer({
            apiKey: String(config.apiKey || "").trim(),
            baseUrl: String(config.baseUrl || "").trim(),
            model: "mimo-v2.5-tts-voiceclone",
            text: String(text || "").trim(),
            referenceAudioBuffer: refBuffer,
            referenceAudioMime: refMime,
            format: outFormat,
          });
          const sourceUrl = await persistPreviewAudioBuffer(userId, cloneResult.buffer, outFormat);
          const audioUrl = buildProxyAudioUrl(req, config?.id, sourceUrl);
          return res.status(200).send(success({
            audioUrl,
            data: {
              localGenerated: true,
              model: "mimo-v2.5-tts-voiceclone",
              voice: "mimo_default",
              compatibilityReferencePath: generatedReference.audioPath,
            },
          }));
        }
        (req as any).localCloneConfigId = config?.id ?? 0;
        const cloned = await synthesizeWithLocalClone(
          req,
          userId,
          text,
          generatedReference.audioPath,
          BUSINESS_VOICE_PRESET_SEED_TEXT,
          payload.format,
          speed,
        );
        return res.status(200).send(success({ audioUrl: cloned.audioUrl, data: { ...cloned.data, compatibilityReferencePath: generatedReference.audioPath } }));
      } else if (mode === "prompt_voice") {
        if (!promptText) {
          return res.status(400).send(error("提示词模式需要填写提示词"));
        }
        // 诊断日志
        console.log("[voice-preview:prompt_voice] 诊断日志", {
          userId,
          voiceDesignConfig: voiceDesignConfig
            ? {
                manufacturer: String(voiceDesignConfig.manufacturer || "").trim(),
                model: String(voiceDesignConfig.model || "").trim(),
                baseURL: String(voiceDesignConfig.baseURL || "").trim(),
                hasApiKey: Boolean(voiceDesignConfig.apiKey),
              }
            : null,
        });
        const normalizedRoleId = String(roleId || "").trim();
        const generatedReference = await synthesizeReferenceAudioFromMode({
          config,
          manufacturer,
          baseUrl,
          headers,
          mode,
          voiceId: effectiveVoiceId,
          promptText: String(promptText || "").trim(),
          mixVoices: [],
          sampleRate: normalizedSampleRate,
          resolvedProvider,
          userId,
          voiceDesignConfig,
          roleId: normalizedRoleId,
        });
        if (directAliyun) {
          // 阿里官方提示词设计第一次返回的就是专属音色。
          // 这里优先直接复用这个 voice_id，避免生成后又把 preview_audio 拿去二次复刻。
          let customVoice = generatedReference.customVoiceId
            ? {
                voiceId: generatedReference.customVoiceId,
                fresh: Boolean(generatedReference.customVoiceFresh),
                responseData: null,
              }
            : await createDirectAliyunCustomVoice({
                config,
                mode: "clone",
                referenceAudioSource: generatedReference.audioPath,
                sampleRate: normalizedSampleRate,
              });
          let customVoiceMode = generatedReference.customVoiceId ? "prompt_voice" : "clone";
          let synthesized: { sourceUrl: string; data: Record<string, any> };
          try {
            synthesized = await synthesizeDirectAliyunPreviewAudioWithRetry({
              config,
              headers,
              userId,
              text,
              voiceId: customVoice.voiceId,
              format: payload.format,
              sampleRate: normalizedSampleRate,
              speed,
              fresh: customVoice.fresh,
            });
          } catch (err) {
            if (!isCosyVoiceInvalidParameterError(err)) {
              throw err;
            }
            // 这里说明复用到的旧 voice_id 已经被 CosyVoice 拒绝。
            // 直接基于当前参考音频重新创建一份 clone 专属音色，再重试一次正式试听。
            const staleVoiceCacheKey = buildDirectAliyunCustomVoiceCacheKey({
              configId: Number(config?.id || 0),
              targetModel: normalizeAliyunDirectTtsModel(trimText(config?.model)),
              mode: "clone",
              referenceAudioSource: generatedReference.audioPath,
            });
            deleteDirectAliyunCustomVoiceCache(staleVoiceCacheKey);
            customVoice = await createDirectAliyunCustomVoice({
              config,
              mode: "clone",
              referenceAudioSource: generatedReference.audioPath,
              sampleRate: normalizedSampleRate,
              bypassCache: true,
            });
            customVoiceMode = "clone";
            await writeGeneratedReferenceMeta(generatedReference.audioPath, {
              customVoiceId: customVoice.voiceId,
              requestModel: generatedReference.requestModel,
              targetModel: generatedReference.targetModel || normalizeAliyunDirectTtsModel(trimText(config?.model)),
              generatedBy: "clone",
              roleId: normalizedRoleId || undefined,
              createdAt: Date.now(),
            });
            synthesized = await synthesizeDirectAliyunPreviewAudioWithRetry({
              config,
              headers,
              userId,
              text,
              voiceId: customVoice.voiceId,
              format: payload.format,
              sampleRate: normalizedSampleRate,
              speed,
              fresh: customVoice.fresh,
            });
          }
          const audioUrl = buildProxyAudioUrl(req, config?.id, synthesized.sourceUrl);
          return res.status(200).send(success({
            audioUrl,
            data: {
              ...synthesized.data,
              customVoiceId: customVoice.voiceId,
              customVoiceMode,
              compatibilityReferencePath: generatedReference.audioPath,
            },
          }));
        }
        if (manufacturer === "xiaomimimo") {
          // xiaomimimo 的 prompt_voice 设计结果本身就是一段专属音色音频，
          // 官方接口没有 /v1/tts/clone_upload 这种上传通道。
          // 正确做法：用设计生成的 wav 作为参考音频，调用 voiceclone 接口合成目标文本。
          const { synthesizeXiaomiMimoVoiceCloneBuffer } = await import("@/lib/xiaomiMimoVoice");
          const outFormat = String(payload.format || "wav").trim().toLowerCase() || "wav";
          const refBuffer = await loadReferenceAudioBuffer(generatedReference.audioPath);
          const refExt = inferAudioExt(generatedReference.audioPath);
          const refMime = refExt === "mp3" ? "audio/mpeg" : "audio/wav";
          const cloneResult = await synthesizeXiaomiMimoVoiceCloneBuffer({
            apiKey: String(config.apiKey || "").trim(),
            baseUrl: String(config.baseUrl || "").trim(),
            model: "mimo-v2.5-tts-voiceclone",
            text: String(text || "").trim(),
            referenceAudioBuffer: refBuffer,
            referenceAudioMime: refMime,
            format: outFormat,
          });
          const sourceUrl = await persistPreviewAudioBuffer(userId, cloneResult.buffer, outFormat);
          const audioUrl = buildProxyAudioUrl(req, config?.id, sourceUrl);
          return res.status(200).send(success({
            audioUrl,
            data: {
              localGenerated: true,
              model: "mimo-v2.5-tts-voiceclone",
              voice: "mimo_default",
              compatibilityReferencePath: generatedReference.audioPath,
            },
          }));
        }
        (req as any).localCloneConfigId = config?.id ?? 0;
        const cloned = await synthesizeWithLocalClone(
          req,
          userId,
          text,
          generatedReference.audioPath,
          BUSINESS_VOICE_PRESET_SEED_TEXT,
          payload.format,
          speed,
        );
        return res.status(200).send(success({ audioUrl: cloned.audioUrl, data: { ...cloned.data, compatibilityReferencePath: generatedReference.audioPath } }));
      }

      let data: Record<string, any> = {};
      let sourceUrl = "";

      if (directAliyun) {
        const directModel = normalizeAliyunDirectTtsModel(String(config.model || "").trim());
        const directVoiceId = effectiveVoiceId || defaultAliyunDirectVoiceId(directModel);
        if (isAliyunDirectCosyVoiceModel(directModel)) {
          const buffer = await synthesizeAliyunDirectCosyVoiceBuffer({
            apiKey: String(config.apiKey || "").trim(),
            baseUrl: config.baseUrl,
            model: directModel,
            voiceId: directVoiceId,
            text: String(text || ""),
            format: payload.format,
            sampleRate: normalizedSampleRate,
            speed,
          });
          sourceUrl = await persistPreviewAudioBuffer(userId, buffer, payload.format);
          data = {
            localGenerated: true,
            mode: "websocket",
            voice: directVoiceId,
            model: directModel,
          };
        } else {
          const endpoint = resolveAliyunDirectTtsEndpoint(config.baseUrl);
          const directInput: Record<string, any> = {
            text,
            language_type: "Chinese",
          };
          if (directVoiceId) {
            directInput.voice = directVoiceId;
          }
          const response = await axios.post(
            endpoint,
            {
              model: directModel,
              input: directInput,
            },
            { headers, timeout: 120000 },
          );
          data = response.data || {};
          sourceUrl = String(data?.output?.audio?.url || "").trim();
        }
      } else if (isMiniMaxVoiceManufacturer(manufacturer)) {
        const { synthesizeMiniMaxTtsBuffer, MINIMAX_VOICE_ID_MALE, MINIMAX_VOICE_ID_FEMALE,MINIMAX_VOICE_ID_DEF } = await import("@/lib/miniMaxVoice");
        const minimaxVoiceId = effectiveVoiceId || MINIMAX_VOICE_ID_DEF;
        const minimaxBuffer = await synthesizeMiniMaxTtsBuffer({
          apiKey: String(config.apiKey || "").trim(),
          model: String(config.model || "speech-02-hd").trim(),
          voiceId: minimaxVoiceId,
          text: String(text || "").trim(),
          speed,
        });
        sourceUrl = await persistPreviewAudioBuffer(userId, minimaxBuffer.buffer, String(payload.format || "mp3"));
        data = {
          localGenerated: true,
          model: String(config.model || "speech-02-hd").trim(),
          voice: minimaxVoiceId,
        };
      } else if (manufacturer === "moss_tts_nano") {
        // MOSS-TTS-Nano 本地合成（text 模式预览）
        const { synthesizeMossTts } = await import("@/lib/localMossTts");
        const outFormat = String(payload.format || "wav").trim().toLowerCase() || "wav";
        sourceUrl = `/user/${userId}/game/voice-preview/${uuidv4()}.${outFormat}`;
        await synthesizeMossTts({
          text: String(text || "").trim(),
          outputPath: sourceUrl,
        });
        data = {
          localGenerated: true,
          model: "moss-tts-nano-100m",
          voice: effectiveVoiceId || "default",
        };
      } else if (manufacturer === "xiaomimimo") {
        const { synthesizeXiaomiMimoTtsBuffer, synthesizeXiaomiMimoVoiceCloneBuffer } = await import("@/lib/xiaomiMimoVoice");
        const { resolveReferenceAudioIdentity, buildVoiceCloneCacheKey, readVoiceCloneCache, writeVoiceCloneCache } =
          await import("@/lib/voiceCloneCache");
        const outFormat = String(payload.format || "mp3").trim().toLowerCase() || "mp3";
        if (mode === "clone") {
          // ★ 2026-12-21：合成结果落盘缓存（详见 lib/voiceCloneCache.ts）。
          //   小米 voiceclone 是无状态接口：每次合成都必须带完整参考音频（实测 ~827KB base64），
          //   单次 17+ 秒且容易触发上游 429；失败时错误日志还会把这份请求体整份 dump 出来。
          //   这里把「同一份参考音频 + 同一段文本」的合成结果缓存到磁盘：
          //     命中 → 连参考音频都不读、不做 base64 编码、**完全不产生上游请求**；
          //     未命中 → 合成一次并写盘，下次直接命中。
          const cloneModel = String(config.model || "mimo-v2.5-tts-voiceclone").trim();
          const cloneText = String(text || "").trim();
          const cloneApiKey = String(config.apiKey || "").trim();
          const cloneBaseUrl = String(config.baseUrl || "").trim();
          const refIdentity = await resolveReferenceAudioIdentity(resolvedReferenceAudioSource);
          const cacheKey = buildVoiceCloneCacheKey({
            model: cloneModel,
            refIdentity,
            format: outFormat,
            text: cloneText,
            // 区分不同上游账号/接入点，避免换账号后复用旧账号生成的音频
            apiScope: sha1(`${cloneBaseUrl}|${cloneApiKey}`).slice(0, 16),
          });
          const cachedClone = await readVoiceCloneCache(userId, cacheKey, outFormat);
          if (cachedClone) {
            sourceUrl = cachedClone.filePath;
            console.info(
              `[voice] xiaomimimo clone 命中落盘缓存：${cachedClone.bytes} 字节（跳过上游请求）`,
            );
          } else {
            const result = await synthesizeXiaomiMimoVoiceCloneBuffer({
              apiKey: cloneApiKey,
              baseUrl: cloneBaseUrl,
              model: cloneModel,
              text: cloneText,
              // 懒加载：内存缓存命中时不会真的去读盘
              referenceAudioBuffer: () => loadReferenceAudioBuffer(resolvedReferenceAudioSource),
              referenceAudioIdentity: refIdentity,
              referenceAudioMime: "audio/mpeg",
              format: outFormat,
            });
            sourceUrl = await writeVoiceCloneCache(userId, cacheKey, outFormat, result.buffer);
          }
        } else {
          const result = await synthesizeXiaomiMimoTtsBuffer({
            apiKey: String(config.apiKey || "").trim(),
            baseUrl: String(config.baseUrl || "").trim(),
            model: String(config.model || "mimo-v2.5-tts").trim(),
            text: String(text || "").trim(),
            voice: effectiveVoiceId || "mimo_default",
            format: outFormat,
          });
          sourceUrl = await persistPreviewAudioBuffer(userId, result.buffer, outFormat);
        }
        data = { localGenerated: true, model: String(config.model || "").trim(), voice: effectiveVoiceId || "mimo_default", mode: "xiaomimimo" };
      } else if (manufacturer === "siliconflow") {
        // 区分 SiliconFlow 内置音色 vs business preset（克隆参考预设）
        const sfBp = findBusinessVoicePreset(effectiveVoiceId);
        if (sfBp) {
          // business preset → 用预设的参考音频走克隆合成
          const { synthesizeSiliconFlowCloneBuffer } = await import("@/lib/siliconflowVoice");
          const refPath = resolvedReferenceAudioSource || sfBp.referencePath;
          const refBuffer = await loadReferenceAudioBuffer(refPath);
          const sfCloneResult = await synthesizeSiliconFlowCloneBuffer({
            apiKey: String(config.apiKey || "").trim(),
            model: String(config.model || "").trim(),
            uploadModel: "nlp/MOSS-TTSD-v0.5",
            text: String(text || "").trim(),
            referenceAudioBuffer: refBuffer,
            referenceAudioFilename: `clone_${Date.now()}.wav`,
            responseFormat: String(payload.format || "mp3").trim().toLowerCase() || "mp3",
          });
          sourceUrl = await persistPreviewAudioBuffer(userId, sfCloneResult.buffer, String(payload.format || "mp3"));
          data = {
            localGenerated: true,
            model: String(config.model || "").trim(),
            voice: effectiveVoiceId,
            mode: "siliconflow_clone",
          };
        } else {
          // SiliconFlow 内置/克隆音色 → 直接 TTS 合成
          const { synthesizeSiliconFlowTtsBuffer } = await import("@/lib/siliconflowVoice");
          const sfResult = await synthesizeSiliconFlowTtsBuffer({
            apiKey: String(config.apiKey || "").trim(),
            model: String(config.model || "").trim(),
            text: String(text || "").trim(),
            voice: effectiveVoiceId || "",
            responseFormat: String(payload.format || "mp3").trim().toLowerCase() || "mp3",
          });
          sourceUrl = await persistPreviewAudioBuffer(userId, sfResult.buffer, String(payload.format || "mp3"));
          data = {
            localGenerated: true,
            model: String(config.model || "").trim(),
            voice: effectiveVoiceId,
          };
        }
      } else {
        const response = await axios.post(`${baseUrl}/v1/tts`, payload, { headers });
        data = response.data || {};
        sourceUrl =
          data.audio_url_full ||
          (data.audio_url ? `${baseUrl}${String(data.audio_url).startsWith("/") ? "" : "/"}${data.audio_url}` : "");
      }

      if (!String(sourceUrl || "").trim()) {
        console.error("[voice] preview failed", "未返回可用音频地址");
        return res.status(500).send(error("未返回可用音频地址"));
      }
      const audioUrl = buildProxyAudioUrl(req, config?.id, sourceUrl);
      if (compatibilityPresetId) {
        data = {
          ...data,
          compatibilityPreset: compatibilityPresetId,
          compatibilityVoiceId: effectiveVoiceId || null,
        };
      }
      debugContext.result = {
        sourceUrl,
        proxied: audioUrl,
      };

      res.status(200).send(success({ audioUrl, data }));
    } catch (err) {
      // ★ 2026-12-21：只打摘要，不再整份 dump AxiosError（单行近 1MB，日志暴涨主因）。
      console.error("[voice] preview failed", summarizePreviewError(err));
      const axiosErr = axios.isAxiosError(err) ? err : null;
      const upstreamCode = trimText(axiosErr?.response?.data?.code);
      const upstreamMessage = trimText(axiosErr?.response?.data?.message);
      let responseStatus = 500;
      let responseMessage = u.error(err).message;
      if (
        upstreamCode === "Audio.DecoderError"
        || /detect audio failed/i.test(responseMessage)
        || /detect audio failed/i.test(upstreamMessage)
      ) {
        responseStatus = 400;
        responseMessage = "参考音频无法被阿里云解码，请使用采样率大于 16kHz 的 16bit WAV/MP3/M4A/AAC 音频，并确保音频中有清晰有效的人声";
      } else if (
        /当前语音设计模型与所选故事语音模型不兼容|请先在设置里配置语音设计模型|当前语音模型不支持该绑定模式|克隆模式需要参考音频|提示词模式需要填写提示词|混合模式需要选择音色|语音模型配置不存在|当前阿里百炼模型不支持该绑定模式|当前阿里百炼模型缺少 API Key|参考音频需要提供公网可访问的 http|CosyVoice 不支持仅标点、编号或空白的短文本/i.test(responseMessage)
      ) {
        responseStatus = 400;
      } else if (axiosErr?.response?.status && axiosErr.response.status >= 400 && axiosErr.response.status < 500) {
        responseStatus = 400;
        responseMessage = responseMessage || upstreamMessage || "语音预览请求无效";
      }
      // 打印更详细的错误信息
      // ★ 2026-12-21：requestBody / responseData 里是 base64 音频，整份写入会让单行涨到近 1MB
      //   （实测这两条 dump 占全天日志 64%）。这里默认只报体积，
      //   完整报文交给大载荷开关按需打印（写 <日志目录>/.verbose_payload 即时生效，无需重启）。
      console.error("[voice] preview failed", {
        ...debugContext,
        message: responseMessage,
        stack: err instanceof Error ? err.stack : undefined,
        upstream: axiosErr
          ? {
              code: axiosErr.code,
              status: axiosErr.response?.status,
              statusText: axiosErr.response?.statusText,
              method: axiosErr.config?.method,
              url: axiosErr.config?.url,
              requestBytes: payloadSize(axiosErr.config?.data),
              responseBytes: payloadSize(axiosErr.response?.data),
              requestId: axiosErr.response?.headers?.["x-acs-request-id"] || axiosErr.response?.headers?.["x-request-id"],
            }
          : null,
      });
      // 完整报文（含 base64 音频）：仅在打开大载荷开关时输出
      if (DebugLogUtil.isVerbosePayloadEnabled()) {
        console.error("[voice] preview failed (verbose)", {
          err,
          requestBody: axiosErr?.config?.data,
          responseData: axiosErr?.response?.data,
        });
      }
      res.status(responseStatus).send(error(responseMessage));
    }
  },
);

// 语音模型测试接口（只接受 configId，用安全的测试文本）
router.post(
  "/preview_test",
  validateFields({
    configId: z.number(),
  }),
  async (req, res) => {
    try {
      const userId = Number((req as any)?.user?.id || 0);
      const { configId } = req.body;
      const config = await getRuntimeStoryVoiceConfig(userId, configId);
      if (!config) {
        return res.status(400).send(error("语音模型配置不存在"));
      }

      // 直接调当前 router 的 / 路由，用安全的测试参数
      const previewResponse = await new Promise<any>((resolve, reject) => {
        const http = require("http");
        const testReq = http.request({
          hostname: "127.0.0.1",
          port: process.env.PORT || 60002,
          path: "/voice/preview",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: req.headers.authorization || "",
          },
          timeout: 30000,
        }, (testRes: any) => {
          let data = "";
          testRes.on("data", (chunk: Buffer) => { data += chunk; });
          testRes.on("end", () => {
            try { resolve(JSON.parse(data)); }
            catch { reject(new Error("测试返回数据解析失败")); }
          });
        });
        testReq.on("error", reject);
        testReq.write(JSON.stringify({
          configId,
          mode: "text",
          text: "这是语音模型测试。",
          voiceId: "",
        }));
        testReq.end();
      });
      return res.status(200).send(previewResponse);
    } catch (err) {
      const msg = (err as any)?.response?.data?.message || (err as any)?.message || "语音测试失败";
      return res.status(500).send(error(msg));
    }
  },
);

export default router;
