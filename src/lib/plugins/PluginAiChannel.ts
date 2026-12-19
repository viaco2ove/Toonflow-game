/**
 * PluginAiChannel — 插件通用 AI 通道（整改后唯一宿主侧 AI 能力）
 *
 * ★ 整改（2026-12-04）：原 PluginAgentRunner 按插件业务 agent 名硬编码白名单分发
 *   （field-survival-* 五个名字 + 各自的 prompt 拼装 / JSON 解析 / sanitize / fallback
 *   全写在宿主里）——插件私有业务污染宿主仓，已整体删除。
 *   本文件是宿主保留的**唯一**插件 AI 能力：按 input 契约路由的通用 text / image 通道。
 *   宿主不认识任何插件业务：提示词、编排规则、入参组装、输出解析、业务校验、
 *   兜底策略全部在插件仓（各插件的 src/agents/pluginAgentClient.ts）。
 *
 * 调用链：
 *   插件 entry.ts（宿主进程内）
 *     → ctx.tsApi.agent.run(agentName, input)   // agentName 仅作日志标识，不参与路由
 *     → 本通道：channel=text → u.ai.text.invoke；channel=image → u.ai.image
 *     → 输出直通返回（text 可按 parseJson 契约做**通用** JSON 提取，业务校验在插件）
 */

import u from "@/utils";
import sharp from "sharp";
import { DebugLogUtil } from "@/utils/debugLogUtil";
import { getPromptByCode } from "@/lib/promptHelper";
import { separateGeneratedSpriteBackground } from "@/routes/game/separateRoleAvatar";

/* ============================================================
   输入契约（插件 → 宿主）
   ============================================================ */

export interface PluginAiInput {
  /** 通道：text = 文本 LLM（缺省）；image = 图片模型（t2i / 带参考图 i2i） */
  channel?: "text" | "image";

  /** 系统提示词：插件自带，宿主不持有任何插件提示词。与 promptCode 二选一。 */
  systemPrompt?: string;

  /**
   * 宿主通用提示词注册表 code（可选）：systemPrompt 为空时按 code 从
   * getPromptByCode 注册表取。仅限**宿主自身持有**的通用提示词
   * （如任务模式 speaker 提示词）；插件私有提示词必须走 systemPrompt 自带。
   */
  promptCode?: string;

  /* ---- text 通道 ---- */
  /** 用户消息（插件自己拼装业务上下文） */
  userPrompt?: string;
  /**
   * 通用 JSON 提取（可选，宿主只做**通用**语法提取，不做业务校验）：
   *   "object" = 提取 {...}；"any" = {...} 或 [...]；缺省/其他 = 不解析，原文 { text }
   */
  parseJson?: "object" | "any";

  /* ---- image 通道 ---- */
  /** 画面描述（必填） */
  prompt?: string;
  /** 参考图：data:URL / http(s)，≤3 张；带图失败自动降级文生图并在 output.note 说明 */
  refImages?: string[];
  /** ★ 2026-12-12：参考图的另一种字段名（宿主内部语义，与 u.ai.image 一致）——插件侧传这个 */
  imageBase64?: string[];
  /** 画风提示（拼进 prompt，如 "2.5d-topdown-pixel"） */
  style?: string;
  /** 图片尺寸 1K / 2K / 4K（缺省 1K） */
  size?: "1K" | "2K" | "4K";
  /** 长宽比（缺省 1:1） */
  aspectRatio?: string;
  /**
   * 生成后是否做背景分离（可选）：调宿主持有的通用抠图能力
   * （storyAvatarMattingModel 槽位）。未配置 / 分离失败 → 保留原图，
   * output.matting="skipped"，永不阻断生成。是否抠图由插件按业务决定。
   */
  matting?: boolean;

  /** 超时毫秒（缺省：text 60s / image 150s；插件可自定） */
  timeoutMs?: number;
}

export interface PluginAiResult {
  ok: boolean;
  output?: Record<string, any>;
  error?: string;
}

/* ============================================================
   内部工具（通用，无业务）
   ============================================================ */

const TEXT_DEFAULT_TIMEOUT_MS = 60000;
const IMAGE_DEFAULT_TIMEOUT_MS = 150000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise.finally(() => { if (timer) clearTimeout(timer); }),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(msg)), timeoutMs);
    }),
  ]);
}

/** 通用 JSON 提取：容忍 markdown 围栏 / 前后废话；只认语法，不做业务校验 */
function extractJsonGeneric(text: string, allowArray: boolean): Record<string, any> | any[] | null {
  if (!text) return null;
  let t = String(text).trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const trySlice = (s: number, e: number): any | null => {
    if (s < 0 || e <= s) return null;
    try { return JSON.parse(t.slice(s, e + 1)); } catch { return null; }
  };
  if (allowArray) {
    const iObj = t.indexOf("{");
    const iArr = t.indexOf("[");
    if (iArr >= 0 && (iObj < 0 || iArr < iObj)) {
      const arr = trySlice(iArr, t.lastIndexOf("]"));
      if (arr) return arr;
    }
  }
  const obj = trySlice(t.indexOf("{"), t.lastIndexOf("}"));
  if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  return null;
}

/** 参考图统一转 png（webp/动图部分模型不认）；失败由调用方保留原图 */
async function refImageToPng(ref: string): Promise<string> {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(ref.trim());
  let buffer: Buffer;
  if (m) {
    if (/^image\/png$/i.test(m[1])) return ref;
    buffer = Buffer.from(m[2], "base64");
  } else if (/^https?:/i.test(ref)) {
    const res = await fetch(ref);
    if (!res.ok) throw new Error(`参考图下载失败 ${res.status}`);
    buffer = Buffer.from(await res.arrayBuffer());
  } else {
    buffer = Buffer.from(ref, "base64");
  }
  const png = await sharp(buffer).png().toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

/* ============================================================
   主入口：按契约路由，业务无关
   ============================================================ */

/**
 * ★ 生图结果压缩（通用能力，2026-12-17）：1K PNG base64 常有 1~3MB，
 *   插件把它经 pluginData 通道带回前端时会超时（dev-host 桩 localStorage 配额 +
 *   后端往返）→ 插件生成链卡死。压成 JPEG（质量 0.9、最长边 1600）体积通常降到 1/10。
 *   压不动就原样返回，不阻断任何流程。
 */
async function compressGeneratedImage(dataUrl: string): Promise<string> {
  try {
    if (!/^data:image\//i.test(dataUrl)) return dataUrl;
    const m = /^data:image\/[a-zA-Z+.-]+;base64,(.*)$/s.exec(dataUrl);
    if (!m) return dataUrl;
    const buf = Buffer.from(m[1], "base64");
    // 已经是小图就不折腾
    if (buf.length <= 300 * 1024) return dataUrl;
    const out = await sharp(buf)
      .rotate()
      .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();
    if (out.length >= buf.length) return dataUrl;
    return `data:image/jpeg;base64,${out.toString("base64")}`;
  } catch {
    return dataUrl;
  }
}

export async function runPluginAiChannel(
  input: PluginAiInput,
  aiConfigKey = "storyMiniGameModel",
  /** 通道调用方（如 agent 名）仅用于日志 */
  _caller = "",
): Promise<PluginAiResult> {
  let sys = String(input?.systemPrompt || "").trim();
  if (!sys && input?.promptCode) {
    try {
      sys = String(await getPromptByCode(String(input.promptCode)) || "").trim();
    } catch { /* 保持为空走报错 */ }
  }
  if (!sys) {
    return { ok: false, error: "systemPrompt 缺失：宿主不持有插件提示词，插件必须自带（或传宿主持有的 promptCode）" };
  }
  const channel = input.channel === "image" ? "image" : "text";
  const timeoutMs = Math.max(3000, Math.round(input.timeoutMs || (channel === "image" ? IMAGE_DEFAULT_TIMEOUT_MS : TEXT_DEFAULT_TIMEOUT_MS)));

  try {
    /* ---- image 通道 ---- */
    if (channel === "image") {
      const prompt = String(input.prompt || "").trim();
      if (!prompt) return { ok: false, error: "image 通道缺 prompt" };
      const size = input.size === "2K" || input.size === "4K" ? input.size : "1K";
      const aspectRatio = String(input.aspectRatio || "1:1").trim() || "1:1";
      const style = String(input.style || "").trim();
      const sysClause = `（${sys.length > 600 ? sys.slice(0, 600) + "…" : sys}）`;
      const userText = `${prompt}，${style}${sysClause}`;
      // ★ 2026-12-12 参考图来源兼容：插件侧（convoy-doomsday / field-survival 的
      //   image agent）传的是 **imageBase64**（宿主内部语义，与 u.ai.image 一致），
      //   旧实现只读 refImages → 参考图被静默丢弃（勾了参考图也等于没勾）。
      //   两种字段名都收，imageBase64 优先。
      const refCandidates = [
        ...(Array.isArray(input.imageBase64) ? input.imageBase64 : []),
        ...(Array.isArray(input.refImages) ? input.refImages : []),
      ];
      const refs = refCandidates
        .filter((x) => typeof x === "string" && x)
        .slice(0, 3);
      const pngRefs = await Promise.all(refs.map((r) => refImageToPng(r).catch(() => r)));

      const cfg = await u.getPromptAi("storyImageModel");
      const cfgAny = (cfg && (cfg as any).manufacturer) ? cfg : await u.getPromptAi(aiConfigKey);
      if (!cfgAny || !(cfgAny as any).manufacturer) {
        return { ok: false, error: "未配置图片模型，请在设置中配置 storyImageModel" };
      }
      DebugLogUtil.log("plugins", `[PluginAiChannel:image] ${_caller} userText=${userText.slice(0, 200)}`);

      let content: string;
      let refDropped = false;
      try {
        content = await withTimeout(
          (u as any).ai.image({ prompt: userText, imageBase64: pngRefs, size, aspectRatio, resType: "b64" }, cfgAny),
          timeoutMs,
          `图片生成超时（>${timeoutMs}ms）`,
        );
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        // 带参考图失败（部分厂商 i2i 端点无权限）→ 去图按文生图重试一次
        if (pngRefs.length > 0) {
          console.warn("[PluginAiChannel] 带参考图生图失败，降级为文生图重试:", msg.slice(0, 200));
          try {
            content = await withTimeout(
              (u as any).ai.image({ prompt: userText, imageBase64: [], size, aspectRatio, resType: "b64" }, cfgAny),
              timeoutMs,
              `图片生成超时（>${timeoutMs}ms）`,
            );
            refDropped = true;
          } catch {
            return { ok: false, error: "生图失败：" + msg };
          }
        } else {
          return { ok: false, error: "生图失败：" + msg };
        }
      }
      const dataUrl = String(content || "").trim();
      if (!dataUrl) return { ok: false, error: "生图返回空内容" };
      let image = /^data:/i.test(dataUrl) ? dataUrl : `data:image/png;base64,${dataUrl}`;
      // ★ 2026-12-17：大图压缩（通用能力，与插件业务无关）。
      //   1K PNG base64 常有 1~3MB —— 插件要把图经 pluginData 通道带回前端时，
      //   dev-host 桩（localStorage 5MB 配额）与后端往返都会超时（实测读回 10s
      //   「宿主未响应」）→ 插件侧的生成链直接卡死。这里统一压成 JPEG（质量 0.9、
      //   最长边 1600），体积通常降到 1/10，通道与落库都轻。
      //   压不动（无 sharp/异常）就原样返回，不阻断。
      image = await compressGeneratedImage(image);
      // 背景分离（宿主通用抠图能力，与业务无关）：成功换透明前景，失败保留原图不阻断
      let matting = "skipped";
      let finalImage = image;
      if (input.matting === true) {
        try {
          const sep = await separateGeneratedSpriteBackground(image);
          if (sep?.image) {
            finalImage = sep.image;
            matting = String(sep.manufacturer || "applied");
          }
        } catch { /* 保留原图 */ }
      }
      return {
        ok: true,
        output: {
          image: finalImage,
          prompt,
          source: "ai",
          matting,
          ...(refDropped ? { refDropped: true, note: "参考图已忽略：当前生图模型不支持图生图，已按文生图生成" } : {}),
        },
      };
    }

    /* ---- text 通道 ---- */
    const userPrompt = String(input.userPrompt || "").trim();
    if (!userPrompt) return { ok: false, error: "text 通道缺 userPrompt" };
    const aiConfig = await u.getPromptAi(aiConfigKey);
    const result = await withTimeout(
      u.ai.text.invoke(
        {
          plainTextOutput: true, // 拿原始文本自行提取（responseFormat=object 时 SDK 会吞 text）
          messages: [
            { role: "system", content: sys },
            { role: "user", content: userPrompt },
          ],
        } as any,
        aiConfig,
      ),
      timeoutMs,
      `插件 AI 通道调用超时（>${timeoutMs}ms）`,
    );
    const content = String((result as any)?.text ?? (result as any)?.content ?? "").trim();
    if (!content) return { ok: false, error: "LLM 输出为空" };
    if (input.parseJson === "object" || input.parseJson === "any") {
      const parsed = extractJsonGeneric(content, input.parseJson === "any");
      if (!parsed) {
        return { ok: false, error: "LLM 输出 JSON 解析失败", output: { text: content } };
      }
      return { ok: true, output: parsed as Record<string, any> };
    }
    // 缺省：原文直通（插件自己解析业务 JSON / 校验）
    return { ok: true, output: { text: content } };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}
