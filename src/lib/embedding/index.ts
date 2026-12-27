/**
 * 向量模型（embedding）provider 抽象。
 *
 * # 为什么要有这一层
 *
 * 角色记忆的语义召回、意图分析的向量通道，都只关心两件事：
 *   1. 把文本变成向量（encode）；
 *   2. 这个向量是多少维（dim）—— t_role_memory.vec 是裸 float32 BLOB，
 *      没有自带维度信息，读取侧只能靠「字节数 === dim * 4」判断这一行是不是当前模型产出的。
 *
 * 以前这两件事写死在 localEmbed（m3e-small / 512 维）里，换模型就得改代码。
 * 现在由本模块按「模型配置」解析出当前生效的 provider：
 *   - 有 type=embedding 配置 → 按配置走（现阶段只支持本地模型）；
 *   - 没有配置 → 回退 m3e-small + 512，保证老用户零回归。
 *
 * # 铁律
 *
 * encode 失败【必须抛异常】。历史坑：localEmbed.encodeTexts 失败时静默返回空数组，
 * 调用方带着全 -Infinity 的 queryVec 继续算余弦，得到 Infinity/NaN 分数、
 * 排序退化成随机，日志却还打着 source:"vec"，让人以为做了语义召回。
 * 调用方（RoleMemoryService）捕获异常后统一降级到 SQL 排序。
 */

import { db } from "@/utils/db";
import { getCurrentUserId } from "@/lib/requestContext";

/** 模型配置里的向量模型槽位 key（与前端 GAME_MODEL_SLOTS 对齐） */
export const EMBEDDING_SLOT_KEY = "embeddingModel";

/** 无任何向量模型配置时的兜底：本地 m3e-small，512 维 */
export const DEFAULT_LOCAL_EMBEDDING_MODEL = "moka-ai/m3e-small";
export const DEFAULT_LOCAL_EMBEDDING_DIM = 512;

/** 厂商：本地 sentence-transformers 模型（走 localEmbed） */
const LOCAL_MANUFACTURER = "moka_m3e_small";

export interface EmbeddingProvider {
  /** 模型名（HuggingFace repo id 或在线模型名） */
  name: string;
  /** 输出维度 */
  dim: number;
  /** 本地 / 在线 */
  source: "local" | "remote";
  /** 命中的 t_config.id；走默认兜底时为 null */
  configId: number | null;
  /** 厂商标识 */
  manufacturer: string;
  /**
   * 编码文本为向量。
   * ★ 失败必须抛异常，禁止返回空数组（见文件头「铁律」）。
   */
  encode(texts: string[]): Promise<number[][]>;
}

/** 解析出来的向量模型配置（未包装成 provider） */
export interface ResolvedEmbeddingConfig {
  configId: number | null;
  model: string;
  dim: number;
  manufacturer: string;
  source: "local" | "remote";
  baseUrl: string;
  apiKey: string;
  /** 是否来自默认兜底（无任何 embedding 配置） */
  isDefault: boolean;
}

function trimText(input: unknown): string {
  return String(input || "").trim();
}

/**
 * 解析当前生效的向量模型配置。
 *
 * 优先级：
 *   1. 设置页「向量模型」槽位（t_setting.languageModel.embeddingModel）绑定的配置；
 *   2. 该用户最新一条 type=embedding 的配置（没绑槽位时的兜底，避免必须绑槽位才能用）；
 *   3. 默认本地 m3e-small + 512（老用户零回归）。
 *
 * @param userId 用户 ID；不传则取请求上下文里的当前用户
 */
export async function resolveEmbeddingConfig(userId?: number): Promise<ResolvedEmbeddingConfig> {
  const resolvedUserId = Number.isFinite(Number(userId)) && Number(userId) > 0
    ? Number(userId)
    : getCurrentUserId(0);

  const fallback: ResolvedEmbeddingConfig = {
    configId: null,
    model: DEFAULT_LOCAL_EMBEDDING_MODEL,
    dim: DEFAULT_LOCAL_EMBEDDING_DIM,
    manufacturer: LOCAL_MANUFACTURER,
    source: "local",
    baseUrl: "",
    apiKey: "",
    isDefault: true,
  };
  if (!resolvedUserId) return fallback;

  let row: any = null;
  try {
    // 1. 槽位绑定优先
    const setting = await db("t_setting")
      .where({ userId: resolvedUserId })
      .select("languageModel")
      .first();
    let slotConfigId = 0;
    try {
      const parsed = JSON.parse(String(setting?.languageModel || "{}")) as Record<string, any>;
      slotConfigId = Number(parsed?.[EMBEDDING_SLOT_KEY] || 0);
    } catch {
      slotConfigId = 0;
    }
    if (slotConfigId > 0) {
      row = await db("t_config")
        .where({ id: slotConfigId, userId: resolvedUserId })
        .select("id", "type", "model", "manufacturer", "baseUrl", "apiKey", "dim")
        .first();
    }
    // 2. 槽位没绑 / 绑的配置已删除 → 取最新一条 embedding 配置
    if (!row) {
      row = await db("t_config")
        .where({ userId: resolvedUserId, type: "embedding" })
        .orderBy("id", "desc")
        .select("id", "type", "model", "manufacturer", "baseUrl", "apiKey", "dim")
        .first();
    }
  } catch (err) {
    // 读配置失败（库表异常等）一律回退默认本地模型，不让召回链路整体挂掉
    console.warn("[embedding] 读取向量模型配置失败，回退默认本地模型:", (err as any)?.message || String(err));
    return fallback;
  }

  if (!row) return fallback;

  const model = trimText(row.model) || fallback.model;
  const dim = Number(row.dim) > 0 ? Math.round(Number(row.dim)) : fallback.dim;
  const manufacturer = trimText(row.manufacturer);
  // 现阶段只有本地向量模型真正实现了；在线 provider 属于后续阶段，显式标记为 remote
  const source: "local" | "remote" = manufacturer === LOCAL_MANUFACTURER ? "local" : "remote";

  return {
    configId: Number(row.id) || null,
    model,
    dim,
    manufacturer,
    source,
    baseUrl: trimText(row.baseUrl),
    apiKey: trimText(row.apiKey),
    isDefault: false,
  };
}

/**
 * 取当前生效的向量 provider。
 *
 * @param userId 用户 ID；不传则取请求上下文里的当前用户
 * @throws 在线向量模型尚未接入时抛错（调用方负责降级），不做静默回退
 */
export async function getEmbeddingProvider(userId?: number): Promise<EmbeddingProvider> {
  const config = await resolveEmbeddingConfig(userId);

  if (config.source === "remote") {
    throw new Error(
      `在线向量模型尚未接入（厂商=${config.manufacturer || "未知"}，模型=${config.model}）。`
      + "请在「模型配置 → 向量模型」里改用本地模型。",
    );
  }

  // 动态导入：localEmbed 依赖 Python 子进程，导入成本高且可能与调用方形成循环依赖
  const localEmbed = await import("@/lib/localEmbed");

  // 按配置切换本地模型（同名模型是幂等的，不会重启 Python 子进程）
  await localEmbed.setActiveEmbedModel(config.model);

  const modelInfo = localEmbed.getActiveEmbedModel();
  if (modelInfo.dim !== config.dim) {
    throw new Error(
      `向量维度配置与模型不符：配置 dim=${config.dim}，模型 ${modelInfo.name} 实际 dim=${modelInfo.dim}。`
      + "请修正配置里的维度，否则已写入的向量会变成读取侧解不出来的脏数据。",
    );
  }

  return {
    name: modelInfo.name,
    dim: modelInfo.dim,
    source: "local",
    configId: config.configId,
    manufacturer: config.manufacturer || LOCAL_MANUFACTURER,
    async encode(texts: string[]): Promise<number[][]> {
      if (!texts || texts.length === 0) return [];
      // 严格版：失败抛异常（见文件头「铁律」）
      return localEmbed.encodeTextsStrict(texts);
    },
  };
}
