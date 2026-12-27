import axios from "axios";
import { createHash } from "node:crypto";

function trimText(input: unknown): string {
  return String(input || "").trim();
}

function normalizeBaseUrl(input?: string | null): string {
  const raw = trimText(input) || "https://api.xiaomimimo.com";
  return raw.replace(/\/+$/, "");
}

function normalizeMime(filenameOrMime?: string | null): string {
  const raw = trimText(filenameOrMime).toLowerCase();
  if (raw.includes("wav") || raw.endsWith(".wav")) return "audio/wav";
  return "audio/mpeg";
}

function parseAudioData(data: unknown): Buffer {
  const raw = trimText(data);
  if (!raw) throw new Error("xiaomimimo 未返回音频数据");
  const base64 = raw.includes(",") ? raw.split(",").pop() || "" : raw;
  return Buffer.from(base64, "base64");
}

async function postChatCompletions(options: {
  apiKey: string;
  baseUrl?: string | null;
  payload: Record<string, unknown>;
}) {
  const apiKey = trimText(options.apiKey);
  if (!apiKey) throw new Error("xiaomimimo 缺少 API Key");
  const response = await axios.post(`${normalizeBaseUrl(options.baseUrl)}/v1/chat/completions`, options.payload, {
    headers: {
      "api-key": apiKey,
      "Content-Type": "application/json",
    },
    timeout: 120000,
  });
  return response.data || {};
}

function extractAudioBuffer(data: any): { buffer: Buffer; transcript?: string } {
  const message = data?.choices?.[0]?.message || {};
  const audio = message.audio || {};
  return {
    buffer: parseAudioData(audio.data),
    transcript: trimText(audio.transcript || message.final_text_preview || "") || undefined,
  };
}

export async function synthesizeXiaomiMimoTtsBuffer(options: {
  apiKey: string;
  baseUrl?: string | null;
  model?: string | null;
  text: string;
  voice?: string | null;
  prompt?: string | null;
  format?: "wav" | "mp3" | string;
}): Promise<{ buffer: Buffer; model: string; voice?: string }> {
  const model = trimText(options.model) || "mimo-v2.5-tts";
  const text = trimText(options.text);
  if (!text) throw new Error("xiaomimimo TTS 文本不能为空");
  const format = trimText(options.format) || "wav";
  const messages: any[] = [];
  if (trimText(options.prompt)) messages.push({ role: "user", content: trimText(options.prompt) });
  messages.push({ role: "assistant", content: text });
  const payload: Record<string, unknown> = {
    model,
    messages,
    audio: {
      format,
      voice: trimText(options.voice) || "mimo_default",
    },
  };
  const data = await postChatCompletions({ apiKey: options.apiKey, baseUrl: options.baseUrl, payload });
  const { buffer } = extractAudioBuffer(data);
  return { buffer, model, voice: trimText(options.voice) || "mimo_default" };
}

/** mimo 流式合成输出的音频规格：PCM16LE、24kHz、单声道（官方文档固定值） */
export const XIAOMI_MIMO_STREAM_SAMPLE_RATE = 24000;

/**
 * 流式合成 mimo-v2.5-tts 音频（SSE 逐块返回 PCM 片段）
 *
 * 用途：mimo-v2.5-tts 支持 `stream: true` 的低延迟流式输出，音频按块陆续返回。
 * 与 synthesizeXiaomiMimoTtsBuffer（非流式，一次性拿完整 wav/mp3）相比，
 * 这个函数可以**边收边交给调用方**（onChunk），实现"收到第一块就开始播"。
 *
 * 注意：
 * - 流式时官方要求 format 必须为 pcm16（wav/mp3 无法逐块拼接），采样率固定 24000；
 * - 只有预置音色模型 mimo-v2.5-tts 支持真流式，voicedesign/voiceclone 的流式是
 *   "推理完一次性返回"的兼容模式，调用方应避免对它们走本函数；
 * - 返回值仍会把全部 PCM 拼成一份 Buffer，便于调用方落盘存 wav。
 */
export async function synthesizeXiaomiMimoTtsStream(options: {
  apiKey: string;
  baseUrl?: string | null;
  model?: string | null;
  text: string;
  voice?: string | null;
  /** 风格/语气指令（对应 role=user），可选 */
  prompt?: string | null;
  /** 每收到一个 PCM 片段回调一次（用于直接写 HTTP 响应体，边收边推给前端） */
  onChunk?: (chunk: Buffer) => void;
  /** 中断信号：客户端断开或用户打断时终止上游请求 */
  signal?: AbortSignal;
}): Promise<{ pcmBuffer: Buffer; sampleRate: number; chunkCount: number }> {
  const apiKey = trimText(options.apiKey);
  if (!apiKey) throw new Error("xiaomimimo 缺少 API Key");
  const model = trimText(options.model) || "mimo-v2.5-tts";
  const text = trimText(options.text);
  if (!text) throw new Error("xiaomimimo TTS 文本不能为空");
  const messages: any[] = [];
  if (trimText(options.prompt)) messages.push({ role: "user", content: trimText(options.prompt) });
  messages.push({ role: "assistant", content: text });

  const response = await axios.post(
    `${normalizeBaseUrl(options.baseUrl)}/v1/chat/completions`,
    {
      model,
      messages,
      // 流式必须用 pcm16：wav/mp3 带容器头，逐块拼接会坏
      audio: { format: "pcm16", voice: trimText(options.voice) || "mimo_default" },
      stream: true,
    },
    {
      headers: { "api-key": apiKey, "Content-Type": "application/json" },
      responseType: "stream",
      // 长文本 + 慢网络：给足总时长，避免中途被 axios 掐断
      timeout: 300000,
      signal: options.signal,
    },
  );

  const stream = response.data as NodeJS.ReadableStream;
  const pcmParts: Buffer[] = [];
  let pending = "";
  let chunkCount = 0;

  // 逐行解析 SSE：每一行形如 `data: {"choices":[{"delta":{"audio":{"data":"<base64>"}}}]}`
  const handleLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith("data:")) return;
    const payloadText = line.slice(5).trim();
    if (!payloadText || payloadText === "[DONE]") return;
    let payload: any;
    try {
      payload = JSON.parse(payloadText);
    } catch {
      // 半包/非 JSON 行直接跳过，不打断整体合成
      return;
    }
    if (payload?.error) {
      throw new Error(trimText(payload.error?.message) || "xiaomimimo 流式合成失败");
    }
    const audio = payload?.choices?.[0]?.delta?.audio;
    const base64 = trimText(audio?.data);
    if (!base64) return;
    const chunk = Buffer.from(base64, "base64");
    if (!chunk.length) return;
    pcmParts.push(chunk);
    chunkCount += 1;
    options.onChunk?.(chunk);
  };

  await new Promise<void>((resolve, reject) => {
    stream.on("data", (buf: Buffer) => {
      pending += buf.toString("utf8");
      const lines = pending.split("\n");
      // 最后一段可能是半行，留到下一次 data 事件再拼
      pending = lines.pop() ?? "";
      try {
        for (const line of lines) handleLine(line);
      } catch (err) {
        reject(err);
      }
    });
    stream.on("end", () => {
      try {
        if (pending) handleLine(pending);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    stream.on("error", (err: Error) => reject(err));
  });

  const pcmBuffer = Buffer.concat(pcmParts);
  if (!pcmBuffer.length) throw new Error("xiaomimimo 流式合成未返回音频数据");
  return { pcmBuffer, sampleRate: XIAOMI_MIMO_STREAM_SAMPLE_RATE, chunkCount };
}

/**
 * 把裸 PCM16LE 数据封装成标准 WAV 文件（44 字节头）
 *
 * 用途：流式拿到的音频是裸 PCM，落盘/给浏览器 <audio> 播放需要容器头。
 */
export function pcm16ToWav(pcm: Buffer, sampleRate: number, channels = 1): Buffer {
  const byteRate = sampleRate * channels * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // fmt 块长度
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function synthesizeXiaomiMimoVoiceDesignBuffer(options: {
  apiKey: string;
  baseUrl?: string | null;
  model?: string | null;
  promptText: string;
  text: string;
  format?: "wav" | "mp3" | string;
}): Promise<{ buffer: Buffer; requestModel: string; targetModel: string }> {
  const model = trimText(options.model) || "mimo-v2.5-tts-voicedesign";
  const promptText = trimText(options.promptText);
  const text = trimText(options.text);
  if (!promptText) throw new Error("xiaomimimo 音色设计提示词不能为空");
  if (!text) throw new Error("xiaomimimo TTS 文本不能为空");
  const data = await postChatCompletions({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    payload: {
      model,
      messages: [
        { role: "user", content: promptText },
        { role: "assistant", content: text },
      ],
      audio: {
        format: trimText(options.format) || "wav",
        optimize_text_preview: true,
      },
    },
  });
  const { buffer } = extractAudioBuffer(data);
  return { buffer, requestModel: model, targetModel: model };
}

export async function synthesizeXiaomiMimoVoiceCloneBuffer(options: {
  apiKey: string;
  baseUrl?: string | null;
  model?: string | null;
  text: string;
  /**
   * 参考音频内容。
   * 传函数则**懒加载**：内存缓存命中时根本不会去读盘 / 下载 / base64 编码。
   */
  referenceAudioBuffer?: Buffer | (() => Promise<Buffer>);
  /**
   * 参考音频身份指纹（路径+大小+mtime / URL / data URI 的 sha1）。
   *
   * 有了它就不必对音频内容做 sha1（几百 KB 一次哈希），缓存键也能跨进程稳定；
   * 详见 lib/voiceCloneCache.ts 的 resolveReferenceAudioIdentity。
   */
  referenceAudioIdentity?: string;
  referenceAudioMime?: string | null;
  format?: "wav" | "mp3" | string;
  /**
   * 跳过 5 分钟内存缓存与 inflight 去重，强制真实打一次上游。
   *
   * 用途：设置页「测试」按钮。测试文本固定，若不跳过缓存，
   * 5 分钟内重复点测试会直接命中缓存、拿旧音频冒充"测试通过"，
   * 换 Key 或换模型后也验证不出来。
   */
  bypassCache?: boolean;
}): Promise<{ buffer: Buffer; model: string }> {
  const model = trimText(options.model) || "mimo-v2.5-tts-voiceclone";
  const text = trimText(options.text);
  if (!text) throw new Error("xiaomimimo TTS 文本不能为空");
  const format = trimText(options.format) || "wav";

  // 参考音频按需加载：缓存命中时一次都不读盘
  let loadedBuffer: Buffer | null = null;
  const loadReferenceBuffer = async (): Promise<Buffer> => {
    if (loadedBuffer) return loadedBuffer;
    const src = options.referenceAudioBuffer;
    const buf = typeof src === "function" ? await src() : src;
    if (!buf?.length) throw new Error("xiaomimimo 克隆需要参考音频");
    loadedBuffer = buf;
    return buf;
  };
  if (!options.referenceAudioBuffer) throw new Error("xiaomimimo 克隆需要参考音频");

  // 缓存键：以参考音频身份 + 模型 + 文本 + 格式 唯一标识一次合成
  // xiaomimimo voiceclone API 是无状态的，每次合成都要带完整参考音频（实测 ~827KB base64），
  // 单次 17+ 秒且容易触发 429。同一段台词 + 同一参考音频在 5 分钟内复用上次合成结果，
  // 避免重复 API 调用；更长时间的复用交给 lib/voiceCloneCache.ts 的落盘缓存。
  let refKey = trimText(options.referenceAudioIdentity);
  if (!refKey) {
    // 没给身份指纹时退回按内容哈希（需要先拿到 buffer）
    refKey = createHash("sha1").update(await loadReferenceBuffer()).digest("hex").slice(0, 16);
  }
  // 缓存键：模型 + 参考音频身份 + 上游账号 + 格式 + 文本
  // （带上上游账号指纹，避免换账号后复用旧账号生成的音频）
  const apiScope = createHash("sha1").update(trimText(options.apiKey)).digest("hex").slice(0, 8);
  const cacheKey = `${model}|${refKey}|${apiScope}|${format}|${text}`;

  // 合成任务本体：既给下面的"正常缓存路径"用，也给"强制刷新"路径用
  const runSynthesis = async () => {
    const referenceBuffer = await loadReferenceBuffer();
    const voiceData = `data:${normalizeMime(options.referenceAudioMime)};base64,${referenceBuffer.toString("base64")}`;
    const data = await postChatCompletions({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      payload: {
        model,
        messages: [
          { role: "user", content: "" },
          { role: "assistant", content: text },
        ],
        audio: {
          format,
          voice: voiceData,
        },
      },
    });
    const { buffer } = extractAudioBuffer(data);
    XIAOMI_CLONE_CACHE.set(cacheKey, { buffer, expiresAt: Date.now() + XIAOMI_CLONE_CACHE_TTL_MS });
    return { buffer, model };
  };

  // 强制刷新（设置页测试）：不读缓存、不参与 inflight 去重，但结果仍写回缓存
  if (options.bypassCache) {
    console.log("[xiaomimimo clone] bypass cache, force request", { model, textLength: text.length });
    return runSynthesis();
  }

  const cached = XIAOMI_CLONE_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    console.log("[xiaomimimo clone] cache hit", { model, refKey, textLength: text.length, bufferBytes: cached.buffer.length });
    return { buffer: cached.buffer, model };
  }

  // inflight 去重：同一缓存键的并发请求复用同一个 Promise，避免前端 retry 时多次打 API
  const inflight = XIAOMI_CLONE_INFLIGHT.get(cacheKey);
  if (inflight) {
    console.log("[xiaomimimo clone] inflight hit, await existing request", { model, refKey, textLength: text.length });
    return inflight;
  }

  // 正常路径：包成 Promise 放进 inflight 表，让同一缓存键的并发请求共享这一次上游调用
  const task = runSynthesis();
  XIAOMI_CLONE_INFLIGHT.set(cacheKey, task);
  try {
    return await task;
  } finally {
    XIAOMI_CLONE_INFLIGHT.delete(cacheKey);
  }
}

// xiaomimimo voiceclone 合成结果缓存（5 分钟）+ 并发去重
const XIAOMI_CLONE_CACHE_TTL_MS = 5 * 60 * 1000;
const XIAOMI_CLONE_CACHE = new Map<string, { buffer: Buffer; expiresAt: number }>();
const XIAOMI_CLONE_INFLIGHT = new Map<string, Promise<{ buffer: Buffer; model: string }>>();

export async function transcribeXiaomiMimoAudio(options: {
  apiKey: string;
  baseUrl?: string | null;
  model?: string | null;
  audioBuffer: Buffer;
  mime?: string | null;
  language?: string | null;
}): Promise<string> {
  const model = trimText(options.model) || "mimo-v2.5-asr";
  const dataUrl = `data:${normalizeMime(options.mime)};base64,${options.audioBuffer.toString("base64")}`;
  const data = await postChatCompletions({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    payload: {
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "input_audio", input_audio: { data: dataUrl } },
          ],
        },
      ],
      asr_options: { language: trimText(options.language) || "zh" },
    },
  });
  return trimText(data?.choices?.[0]?.message?.content);
}
