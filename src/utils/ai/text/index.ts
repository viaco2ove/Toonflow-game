import u from "@/utils";
import { generateText, streamText, Output, stepCountIs, ModelMessage, LanguageModel, Tool, GenerateTextResult } from "ai";
import { wrapLanguageModel } from "ai";
import { devToolsMiddleware } from "@ai-sdk/devtools";
import { parse } from "best-effort-json-parser";
import { parseModelJsonObject, parseModelJsonArray } from "../jsonParserUtils";
import { getModelList, normalizeTextModelName, createResponsesProtocolFetch, VOLCENGINE_TEXT_MANUFACTURERS } from "./modelList";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { z } from "zod";
import { writeAiTokenUsageLog } from "@/lib/aiTokenUsageLog";
import { dumpAiHttpRequest, reqDumpEnabled } from "@/utils/ai/debugReqDump";
import type { LanguageModelUsage } from "ai";
interface AIInput<T extends Record<string, z.ZodTypeAny> | undefined = undefined> {
  system?: string;
  tools?: Record<string, Tool>;
  maxStep?: number;
  maxRetries?: number;
  output?: T;
  plainTextOutput?: boolean;
  prompt?: string;
  messages?: Array<ModelMessage>;
  usageType?: string;
  usageRemark?: string;
  usageChannel?: string;
  usageMeta?: Record<string, unknown>;
}

interface AIConfig {
  model?: string;
  apiKey?: string;
  baseURL?: string;
  manufacturer?: string;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  cacheReadPricePer1M?: number;
  currency?: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  temperature?: number;
  topP?: number;
  /** 接口超时（毫秒）。0 / 未设置 = 不限制 */
  timeoutMs?: number;
}

const LOG_LEVEL = (process.env.LOG_LEVEL || "").trim().toUpperCase();
const TEXT_DEBUG = LOG_LEVEL === "DEBUG" || (process.env.DEBUG_AI_TEXT || "").trim() === "1";
const TEXT_DEBUG_VERBOSE = (process.env.DEBUG_AI_TEXT_VERBOSE || "").trim() === "1";
const TEXT_DEBUG_HTTP =
  (process.env.AI_TEXT_DEBUG_HTTP || "").trim() === "1" || (TEXT_DEBUG && (process.env.AI_TEXT_DEBUG_HTTP_AUTO || "1").trim() === "1");
const TEXT_DEBUG_HTTP_VERBOSE = (process.env.AI_TEXT_DEBUG_HTTP_VERBOSE || "").trim() === "1";

function maskKey(input?: string): string {
  const value = String(input || "").trim();
  if (!value) return "";
  if (value.length <= 8) return `${value.slice(0, 2)}***${value.slice(-2)}`;
  return `${value.slice(0, 4)}***${value.slice(-4)}`;
}

function trimPreview(input: unknown, size = 200): string {
  const text = String(input ?? "");
  return text.length > size ? `${text.slice(0, size)}...` : text;
}

function debugLog(step: string, payload?: Record<string, unknown>) {
  if (!TEXT_DEBUG) return;
  if (payload) {
    console.log("[ai:text]", step, payload);
  } else {
    console.log("[ai:text]", step);
  }
}

function normalizeMessageContentSnapshot(input: unknown): string {
  if (typeof input === "string") return input;
  if (input == null) return "";
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function buildUsageAuditMeta(
  input: AIInput<any>,
  config: AIConfig,
  usage: LanguageModelUsage | null | undefined,
  extra?: Record<string, unknown> | null,
) {
  const baseMeta = input.usageMeta && typeof input.usageMeta === "object" ? { ...input.usageMeta } : {};
  const usageBreakdown = {
    inputTokens: Number(usage?.inputTokens || 0),
    outputTokens: Number(usage?.outputTokens || 0),
    reasoningTokens: Number(usage?.outputTokenDetails?.reasoningTokens || usage?.reasoningTokens || 0),
    cacheReadTokens: Number(usage?.inputTokenDetails?.cacheReadTokens || usage?.cachedInputTokens || 0),
    totalTokens: Number(usage?.totalTokens || 0),
  };
  return {
    ...baseMeta,
    reasoningEffort: String(config?.reasoningEffort || "").trim() || "未指定",
    request: input.prompt
      ? { prompt: String(input.prompt || "") }
      : {
        system: String(input.system || ""),
        messages: Array.isArray(input.messages)
          ? input.messages.map((msg) => ({
            role: String(msg.role || ""),
            content: normalizeMessageContentSnapshot((msg as any).content),
          }))
          : [],
      },
    usage: usageBreakdown,
    ...(extra || {}),
  };
}

async function logTokenUsageByUsage(
  input: AIInput<any>,
  config: AIConfig,
  usage: LanguageModelUsage | null | undefined,
  extraMeta?: Record<string, unknown> | null,
) {
  try {
    if (!usage) return;
    const auditMeta = buildUsageAuditMeta(input, config, usage, extraMeta);
    const usagePayload = {
      type: input.usageType || "通用文本",
      manufacturer: config?.manufacturer || "",
      model: config?.model || "",
      channel: input.usageChannel || config?.manufacturer || "",
      inputTokens: Number(usage?.inputTokens || 0),
      outputTokens: Number(usage?.outputTokens || 0),
      reasoningTokens: Number(usage?.outputTokenDetails?.reasoningTokens || usage?.reasoningTokens || 0),
      cacheReadTokens: Number(usage?.inputTokenDetails?.cacheReadTokens || usage?.cachedInputTokens || 0),
      totalTokens: Number(usage?.totalTokens || 0),
      reasoningEffort: String(config?.reasoningEffort || "").trim() || "未指定",
      remark: input.usageRemark || "",
    };
    if (TEXT_DEBUG) {
      console.log("[ai:text:usage]", usagePayload);
    }
    await writeAiTokenUsageLog({
      type: usagePayload.type,
      manufacturer: usagePayload.manufacturer,
      model: usagePayload.model,
      channel: usagePayload.channel,
      inputTokens: usagePayload.inputTokens,
      outputTokens: usagePayload.outputTokens,
      reasoningTokens: usagePayload.reasoningTokens,
      cacheReadTokens: usagePayload.cacheReadTokens,
      totalTokens: usagePayload.totalTokens,
      inputPricePer1M: Number(config?.inputPricePer1M || 0),
      outputPricePer1M: Number(config?.outputPricePer1M || 0),
      cacheReadPricePer1M: Number(config?.cacheReadPricePer1M || 0),
      currency: String(config?.currency || "").trim() || "CNY",
      remark: usagePayload.remark,
      meta: auditMeta,
    });
  } catch (err) {
    console.warn("[ai:text] token usage log failed", {
      manufacturer: config?.manufacturer || "",
      model: config?.model || "",
      message: (err as any)?.message || String(err),
    });
  }
}

async function logTokenUsage(input: AIInput<any>, config: AIConfig, result: GenerateTextResult<Record<string, Tool>, any>) {
  await logTokenUsageByUsage(input, config, (result as any)?.usage, {
    response: {
      text: String((result as any)?.text || ""),
      finishReason: String((result as any)?.finishReason || (result as any)?.finish_reason || ""),
      warningsCount: Array.isArray((result as any)?.warnings) ? (result as any).warnings.length : 0,
    },
  });
}

function headersToObject(headers?: HeadersInit): Record<string, string> {
  if (!headers) return {};
  try {
    const result: Record<string, string> = {};
    const source = new Headers(headers as any);
    source.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  } catch {
    return {};
  }
}

function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = { ...headers };
  const authKey = Object.keys(sanitized).find((key) => key.toLowerCase() === "authorization");
  if (authKey) {
    const raw = sanitized[authKey] || "";
    sanitized[authKey] = raw.replace(/Bearer\s+(.+)/i, (_, token) => `Bearer ${maskKey(token)}`);
  }
  return sanitized;
}

function getBodyPreview(body: BodyInit | null | undefined): string {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(body)) return body.toString("utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString("utf8");
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer).toString("utf8");
  return `[${Object.prototype.toString.call(body)}]`;
}

function createDebugFetch(label: string, agentName?: string): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const requestMethod =
      init?.method || (typeof input !== "string" && !(input instanceof URL) ? (input as Request).method : undefined) || "GET";
    const requestHeaders = sanitizeHeaders(
      headersToObject(init?.headers || (typeof input !== "string" && !(input instanceof URL) ? (input as Request).headers : undefined)),
    );
    const requestBody = getBodyPreview(init?.body);

    // AI_TEXT_DEBUG_HTTP_REQ=1 时，dump 真实 HTTP 请求体到文件（包含 URL/headers/body）
    if (reqDumpEnabled()) {
      dumpAiHttpRequest(`${label}${agentName ? `_${agentName}` : ""}`, {
        method: requestMethod,
        url: requestUrl,
        headers: requestHeaders,
        body: init?.body ?? (typeof input !== "string" && !(input instanceof URL) ? (input as Request).body : undefined),
      });
    }

    if (TEXT_DEBUG_HTTP) {
      console.log("[ai:text:http] request", {
        label,
        method: requestMethod,
        url: requestUrl,
        headers: requestHeaders,
        body: TEXT_DEBUG_HTTP_VERBOSE ? requestBody : trimPreview(requestBody, 2000),
      });
    }

    const startedAt = Date.now();
    const response = await fetch(input as any, init);
    const responseHeaders = headersToObject(response.headers as any);
    // ★ 流式响应（SSE）绝对不能读 body。
    //
    // 原因：await response.clone().text() 会把整个事件流读干净才返回，
    // 调用方拿到的就是"一次性到齐"的完整内容，流式彻底失效（而且日志里会塞进整个 SSE body）。
    // 这里只对非流式响应读 body，且仅在需要打 debug 日志时才读。
    const contentType = String((response.headers as any)?.get?.("content-type") || "").toLowerCase();
    const isStreamingResponse = contentType.includes("text/event-stream")
      || contentType.includes("x-ndjson")
      || contentType.includes("stream");
    let responseBody = "";
    if (isStreamingResponse) {
      responseBody = "[流式响应：正文不读取，避免缓冲破坏流式]";
    } else if (TEXT_DEBUG_HTTP) {
      try {
        responseBody = await response.clone().text();
      } catch (err) {
        responseBody = `[读取响应体失败: ${(err as any)?.message || "unknown"}]`;
      }
    }

    if (TEXT_DEBUG_HTTP) {
      console.log("[ai:text:http] response", {
        label,
        method: requestMethod,
        url: requestUrl,
        status: response.status,
        costMs: Date.now() - startedAt,
        headers: responseHeaders,
        body: TEXT_DEBUG_HTTP_VERBOSE ? responseBody : trimPreview(responseBody, 4000),
      });
    }

    return response;
  };
}

/**
 * 判断当前厂商是否走 OpenAI 兼容聊天接口。
 * 这类厂商最终都会复用 @ai-sdk/openai 的 chat 实现，因此 providerOptions 必须挂在 openai 键下。
 */
function isOpenAICompatibleManufacturer(manufacturer?: string): boolean {
  const normalizedManufacturer = String(manufacturer || "").trim();
  return ["volcengine", "doubao", "other", "openai", "modelScope", "grsai", "t8star", "lmstudio", "autodl_chat", "autodl", "minimax"].includes(
    normalizedManufacturer,
  );
}

const buildOptions = async (input: AIInput<any>, config: AIConfig = {}) => {
  // 本地模型（lmstudio）不需要 apiKey
  const isLocalModel = config?.manufacturer === "lmstudio";
  if (!config || !config?.model || !config?.manufacturer) throw new Error("请检查模型配置是否正确");
  if (!isLocalModel && !config?.apiKey) throw new Error("请检查模型配置是否正确");
  const { apiKey, baseURL, manufacturer } = { ...config };
  const requestedModel = String(config?.model || "").trim();
  const model = normalizeTextModelName(manufacturer, requestedModel);
  let owned;
  const modelList = await getModelList();
  // ★ 透传厂商：不限制模型名，用户填什么就调什么（OpenAI 兼容协议），
  //   只要服务端（含各种代理/网关）能接受即可。查表仅用于拿默认配置（responseFormat 等）。
  //   ★ 2026-11-15：火山系列（volcengine/doubao）纳入透传——方舟平台模型 ID 众多
  //   （deepseek / kimi / qwen / 各种 flash-economy 等），不再逐一注册，未注册的模型名直接透传给 ark API。
  const manufacturerKey = String(manufacturer || "").trim().toLowerCase();
  const isPassthroughManufacturer =
    manufacturerKey === "other"
    || manufacturerKey === "openai"
    || VOLCENGINE_TEXT_MANUFACTURERS.has(manufacturerKey);
  if (isPassthroughManufacturer) {
    // 大小写不敏感地找该厂商任意条目作模板，用于拿 instance / responseFormat 等默认配置
    owned = modelList.find((m) => String(m.manufacturer || "").trim().toLowerCase() === manufacturerKey);
    // 透传厂商遇到未注册的模型名，responseFormat 降级为 "object"（json_object 模式），
    // 相比 "schema"（structured outputs）兼容性更好，绝大多数 OpenAI 兼容网关都支持
    if (owned && !modelList.some((m) => String(m.manufacturer || "").trim().toLowerCase() === manufacturerKey && m.model === model)) {
      owned = { ...owned, model, responseFormat: "object" };
    }
  } else {
    owned = modelList.find((m) => m.model === model && m.manufacturer === manufacturer);
  }
  if (!owned) {
    if (manufacturerKey === "autodl_chat" || manufacturerKey === "autodl") {
      const fallback = modelList.find((item) => String(item.manufacturer || "").trim().toLowerCase() === manufacturerKey);
      if (fallback) {
        owned = {
          ...fallback,
          model,
          responseFormat: "object",
        };
      }
    }
    if (!owned) {
      throw new Error(`模型 ${model} 与厂商 ${manufacturer} 不匹配或未注册`);
    }
  }

  const openAICompatible = isOpenAICompatibleManufacturer(owned.manufacturer);
  // MiniMax-M3 走 /v1/responses 接口，通过 reasoning.effort 控制思考
  // none / minimal = effort:none（关闭），low / medium / high = 对应 effort 值
  const isMinimaxManufacturer = String(owned.manufacturer || "").trim().toLowerCase() === "minimax";
  // MiniMax 有思考能力，必须给默认值。空字符串时用 "low" 兜底，不要让 SDK 默认 "none"
  // 映射规则: none=关闭思考, minimal/low/medium/high=对应思考深度
  const minimaxReasoning = isMinimaxManufacturer
    ? { reasoning: { effort: config?.reasoningEffort || "low" } }
    : {};
  // ★ openai 透传厂商：baseURL 以 /responses 结尾时复刻 MiniMax 的做法
  //   （createOpenAICompatible + responses 协议 fetch 改写），绕过条目自带的 createOpenAI
  const isOpenaiResponsesProtocol = String(manufacturer || "").trim().toLowerCase() === "openai"
    && /\/responses\/?$/.test(String(baseURL || "").trim());
  const instanceOptions: any = {
    apiKey,
    baseURL: baseURL!,
    name: "xixixi",
    ...minimaxReasoning,
    ...(
      /* ★ 2026-10-20：reqDump（AI_TEXT_DEBUG_HTTP_REQ=1）开启时对**所有厂商**注入 debug fetch —
         插件 agent（地图/任务/商店/对话）即便配了非 openai 兼容厂商（gemini/anthropic 等原生 SDK）
         也必须落盘请求体；TEXT_DEBUG_HTTP 的 console 日志维持原 openai 兼容范围不变。 */
      reqDumpEnabled() || (TEXT_DEBUG_HTTP && openAICompatible)
        ? { fetch: createDebugFetch(`${owned.manufacturer}:${model}`, (input as any)?.usageType || (input as any)?.usageRemark || undefined) }
        : {}
    ),
  };
  const modelInstance = isOpenaiResponsesProtocol
    ? createOpenAICompatible({
        ...instanceOptions,
        fetch: createResponsesProtocolFetch(undefined, instanceOptions.fetch),
      })
    : owned.instance(instanceOptions);

  const maxStep = input.maxStep ?? (input.tools ? Object.keys(input.tools).length * 5 : undefined);
  const outputBuilders: Record<string, (schema: any) => any> = {
    schema: (s) => {
      return Output.object({ schema: z.object(s) });
    },
    object: () => {
      const jsonSchemaPrompt = `\n请按照以下 JSON Schema 格式返回结果:\n${JSON.stringify(
        z.toJSONSchema(z.object(input.output)),
        null,
        2,
      )}\n只返回结果，不要将Schema返回。`;
      if (isMinimaxManufacturer) {
        // MiniMax: system prompt 在 messages[role=system].content 里，不是 input.system
        const systemMsg = (input.messages as any[])?.find((m: any) => m.role === "system");
        if (systemMsg) {
          systemMsg.content = (systemMsg.content || "") + jsonSchemaPrompt;
        }
        return;
      }
      input.system = (input.system ?? "") + jsonSchemaPrompt;
    },
  };

  const output = input.output && !input.plainTextOutput
    ? (outputBuilders[owned.responseFormat]?.(input.output) ?? null)
    : null;
  const chatModelManufacturer = ["volcengine", "doubao", "other", "openai", "modelScope", "grsai", "t8star", "lmstudio", "autodl_chat", "autodl", "minimax"];
  const modelFactory =
    typeof (modelInstance as any).chatModel === "function"
      ? (modelId: string) => (modelInstance as any).chatModel(modelId)
      : typeof (modelInstance as any).chat === "function"
        ? (modelId: string) => (modelInstance as any).chat(modelId)
        : (modelId: string) => modelInstance(modelId);
  const modelFn = chatModelManufacturer.includes(owned.manufacturer) ? modelFactory(model!) : modelInstance(model!);

  const outputKeys = input.output ? Object.keys(input.output) : [];
  const messageCount = Array.isArray(input.messages) ? input.messages.length : 0;
  debugLog("buildOptions", {
    manufacturer,
    model,
    ...(requestedModel && requestedModel !== model ? { requestedModel } : {}),
    baseURL: baseURL || "",
    apiKey: maskKey(apiKey),
    ownedManufacturer: owned.manufacturer,
    responseFormat: owned.responseFormat,
    toolEnabled: Boolean(input.tools && owned.tool),
    toolCount: input.tools ? Object.keys(input.tools).length : 0,
    maxStep: maxStep ?? 0,
    outputKeys,
    plainTextOutput: Boolean(input.plainTextOutput),
    reasoningEffort: config?.reasoningEffort || "",
    temperature: config?.temperature ?? "未指定",
    topP: config?.topP ?? "未指定",
    messageCount,
    promptPreview: trimPreview(input.prompt || ""),
  });
  if (TEXT_DEBUG_VERBOSE && messageCount > 0) {
    const messages = (input.messages || []).slice(-3).map((msg) => ({
      role: msg.role,
      contentPreview: trimPreview(JSON.stringify(msg.content || "")),
    }));
    debugLog("messagesPreview", { messages });
  }

  return {
    config: {
      model: modelFn as LanguageModel,
      ...(input.system && { system: input.system }),
      ...(input.prompt ? { prompt: input.prompt } : { messages: input.messages! }),
      ...(input.tools && owned.tool && { tools: input.tools }),
      ...(maxStep && { stopWhen: stepCountIs(maxStep) }),
      ...(input.maxRetries !== undefined && { maxRetries: input.maxRetries }),
      ...(output && { output }),
      ...(
        config?.reasoningEffort && openAICompatible && !isMinimaxManufacturer
          ? {
            // 这里必须使用 openai 键，而不是自定义的 openaiCompatible。
            // @ai-sdk/openai 的 chat provider 会把 reasoningEffort 映射成请求体里的 reasoning_effort。
            // 之前写成 openaiCompatible 后，SDK 会直接忽略这段配置，最终不会把参数发给火山/豆包。
            // 注意：MiniMax 不走这条路径，它的思考控制通过 thinking 字段在实例创建时注入。
            providerOptions: {
              openai: {
                reasoningEffort: config.reasoningEffort,
              },
            },
          }
          : {}
      ),
      ...(config?.temperature != null && config.temperature !== 0 ? { temperature: config.temperature } : { temperature: 0.3 }),
      ...(config?.topP != null && config.topP !== 0 ? { topP: config.topP } : { topP: 0.5 }),
      // ★ 接口超时（提示词配置页「模型调整」→ 上下文与速度）。
      // - 只有用户显式设置秒数（>0）时才注入 abortSignal，否则保持原来的"不限时"行为；
      // - 流式调用同样生效：超时后 stream 被中断，调用方会拿到 AbortError。
      ...(config?.timeoutMs && Number(config.timeoutMs) > 0
        ? { abortSignal: AbortSignal.timeout(Number(config.timeoutMs)) }
        : {}),
    },
    responseFormat: owned.responseFormat,
  };
};

type InferOutput<T> = T extends Record<string, z.ZodTypeAny> ? z.infer<z.ZodObject<T>> : GenerateTextResult<Record<string, Tool>, never>;

const ai = Object.create({}) as {
  invoke<T extends Record<string, z.ZodTypeAny> | undefined = undefined>(input: AIInput<T>, config?: AIConfig): Promise<InferOutput<T>>;
  stream(input: AIInput, config?: AIConfig): Promise<ReturnType<typeof streamText>>;
};

ai.invoke = async (input: AIInput<any>, config: AIConfig) => {
  const startedAt = Date.now();
  debugLog("invoke:start", {
    manufacturer: config?.manufacturer || "",
    model: config?.model || "",
    promptPreview: trimPreview(input.prompt || ""),
    messageCount: Array.isArray(input.messages) ? input.messages.length : 0,
  });
  const options = await buildOptions(input, config);

  try {
    const result = await generateText(options.config);
    await logTokenUsage(input, config, result as any);
    debugLog("invoke:success", {
      manufacturer: config?.manufacturer || "",
      model: config?.model || "",
      costMs: Date.now() - startedAt,
      textLength: (result?.text || "").length,
      textPreview: trimPreview(result?.text || ""),
      hasObject: Boolean((result as any)?.object),
      warningsCount: Array.isArray((result as any)?.warnings) ? (result as any).warnings.length : 0,
    });
    if (!input.plainTextOutput && options.responseFormat === "object" && input.output) {
      const pattern = /{[^{}]*}|{(?:[^{}]*|{[^{}]*})*}/g;
      const jsonLikeTexts = Array.from(result.text.matchAll(pattern), (m) => m[0]);

      const res = jsonLikeTexts.map((jsonText) => parse(jsonText));
      debugLog("invoke:parsedObject", {
        candidateCount: jsonLikeTexts.length,
        hasResult: Boolean(res[0]),
      });
      // 兜底：豆包 260428 等新版模型会忽略 system 里的 JSON Schema 指令，直接返回纯文本。
      // 当 output 只有一个 string 字段时，把整段文本当作该字段的值，避免业务拿到 undefined。
      if (!res[0]) {
        const outputKeys = Object.keys(input.output);
        const rawText = String(result.text || "").trim();
        if (outputKeys.length === 1 && rawText) {
          const onlyKey = outputKeys[0];
          const schema = (input.output as Record<string, z.ZodTypeAny>)[onlyKey];
          const isStringField = schema instanceof z.ZodString;
          if (isStringField) {
            debugLog("invoke:parsedObject:fallback", {
              reason: "plainTextToSingleStringField",
              field: onlyKey,
              textPreview: trimPreview(rawText),
            });
            return { [onlyKey]: rawText };
          }
        }
      }
      return res[0];
    }
    if (!input.plainTextOutput && options.responseFormat === "schema" && input.output) {
      const objectResult =
        (result as any)?.object ??
        (result as any)?.output ??
        (result as any)?.experimental_output ??
        (result as any)?.experimental_outputObject ??
        null;
      if (objectResult && typeof objectResult === "object") {
        debugLog("invoke:parsedSchema", {
          source: "object",
          keys: Object.keys(objectResult),
        });
        return objectResult;
      }

      const rawText = String((result as any)?.text || "").trim();
      if (!rawText) {
        throw new Error("模型返回为空，无法解析结构化结果（text/object 均为空）");
      }
      // 优先解析为对象，失败时尝试数组（schema 可能要求 array 类型）
      const parsed = parseModelJsonObject(rawText)
        ?? parseModelJsonArray(rawText)
        ?? JSON.parse(rawText);
      debugLog("invoke:parsedSchema", {
        source: "text",
        keys: parsed && typeof parsed === "object" ? Object.keys(parsed as object) : [],
      });
      return parsed;
    }
    return result;
  } catch (err) {
    const costMs = Date.now() - startedAt;
    debugLog("invoke:failed", {
      manufacturer: config?.manufacturer || "",
      model: config?.model || "",
      costMs,
      errorName: (err as any)?.name || "",
      errorCode: (err as any)?.code || "",
      message: (err as any)?.message || "",
    });
    if (TEXT_DEBUG && (err as any)?.stack) {
      console.error("[ai:text] invoke stack", (err as any).stack);
    }
    throw err;
  }
};

ai.stream = async (input: AIInput, config: AIConfig) => {
  const startedAt = Date.now();
  debugLog("stream:start", {
    manufacturer: config?.manufacturer || "",
    model: config?.model || "",
    promptPreview: trimPreview(input.prompt || ""),
    messageCount: Array.isArray(input.messages) ? input.messages.length : 0,
  });
  const options = await buildOptions(input, config);

  try {
    const stream = streamText(options.config);
    Promise.resolve((stream as any)?.usage)
      .then((usage) => logTokenUsageByUsage(input, config, usage as LanguageModelUsage))
      .catch((err) => {
        console.warn("[ai:text] stream token usage log failed", {
          manufacturer: config?.manufacturer || "",
          model: config?.model || "",
          message: (err as any)?.message || String(err),
        });
      });
    debugLog("stream:created", {
      manufacturer: config?.manufacturer || "",
      model: config?.model || "",
      costMs: Date.now() - startedAt,
    });
    return stream;
  } catch (err) {
    debugLog("stream:failed", {
      manufacturer: config?.manufacturer || "",
      model: config?.model || "",
      costMs: Date.now() - startedAt,
      errorName: (err as any)?.name || "",
      errorCode: (err as any)?.code || "",
      message: (err as any)?.message || "",
    });
    if (TEXT_DEBUG && (err as any)?.stack) {
      console.error("[ai:text] stream stack", (err as any).stack);
    }
    throw err;
  }
};

export default ai;
