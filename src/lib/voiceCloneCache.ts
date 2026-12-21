/**
 * 语音克隆「合成结果」落盘缓存（2026-12-21）。
 *
 * ## 为什么要落盘
 *
 * `mimo-v2.5-tts-voiceclone` 是**无状态**接口：每次合成都必须把完整参考音频以
 * base64 data URI 带上（实测 827KB/次；官方上限 10MB，且**只接受 data URI、不接受 URL**）。
 * 也就是说「把参考音频缓存起来」并不能让请求体变小 —— 协议就要求每次都带。
 *
 * 真正能省掉 827KB 的办法只有一个：**把「合成结果」缓存住**——
 * 同一份参考音频 + 同一段文本，命中缓存就完全不产生上游请求，请求体自然就不存在了。
 *
 * ## 原先为什么不够
 *
 * 原先只有「进程内 Map + 5 分钟 TTL」的内存缓存（lib/xiaomiMimoVoice.ts）：
 * - 后端一重启缓存全空 → 第一波请求又要各传一遍 827KB；
 * - 5 分钟 TTL 太短 → 同一段台词反复预览就反复重传（单次 17+ 秒，还容易触发上游 429）；
 * - 429 一失败，错误日志还会把整份 827KB 请求体 dump 出来（见 md/code/日志tag.md）。
 *
 * ## 这里的做法
 *
 * - 缓存落在 uploads 目录（OSS 根）下的 `user/<id>/game/voice-clone-cache/`，
 *   文件名 = 内容键（sha1），**不是随机 uuid** → 天然幂等，命中即可直接当播放地址用；
 * - 缓存键 = `sha1(model | 参考音频身份 | 格式 | 文本)`，与请求顺序无关；
 * - 参考音频「身份」用 `路径 + 大小 + mtime`（磁盘文件）或 URL 本身（http）或
 *   `sha1(data URI)`（base64）——**不读内容**，所以命中时连参考音频都不用读盘；
 * - TTL 默认 7 天（`VOICE_CLONE_CACHE_TTL_MS`），容量上限默认 512MB
 *   （`VOICE_CLONE_CACHE_MAX_BYTES`），超限按最旧淘汰。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import oss from "@/utils/oss";

/** 缓存目录（相对 OSS 根）。 */
const CACHE_SUBDIR = "game/voice-clone-cache";

/** 默认缓存有效期：7 天。 */
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 默认容量上限：512MB。 */
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
/** 两次全量清理之间的最小间隔：60 秒。 */
const PRUNE_MIN_INTERVAL_MS = 60 * 1000;

function trimText(input: unknown): string {
  return String(input || "").trim();
}

function sha1(input: string | Buffer): string {
  return createHash("sha1").update(input).digest("hex");
}

function readEnvNumber(name: string, fallback: number): number {
  const raw = trimText(process.env[name]);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 缓存有效期（毫秒）；0 = 永不过期。 */
export function getVoiceCloneCacheTtlMs(): number {
  return readEnvNumber("VOICE_CLONE_CACHE_TTL_MS", DEFAULT_TTL_MS);
}

/** 缓存容量上限（字节）；0 = 不限制。 */
export function getVoiceCloneCacheMaxBytes(): number {
  return readEnvNumber("VOICE_CLONE_CACHE_MAX_BYTES", DEFAULT_MAX_BYTES);
}

/** 某个用户的缓存目录（OSS 相对路径）。 */
export function getVoiceCloneCacheDir(userId: number): string {
  return `/user/${Number(userId || 0)}/${CACHE_SUBDIR}`;
}

/**
 * 计算参考音频的「身份指纹」。
 *
 * 目的：**不读音频内容**就能判断「是不是同一份参考音频」，从而在缓存命中时
 * 跳过读盘 + 跳过 base64 编码 + 跳过 827KB 的上游请求体。
 *
 * - 磁盘文件（OSS 相对路径）：`path + size + mtimeMs`
 *   → 用户换掉参考音频（重新上传覆盖）时 mtime/size 变化，指纹自然失效；
 * - http(s) 链接：URL 本身（不探测内容；内容变了但 URL 不变的情况按「同一份」处理）；
 * - data URI：`sha1(uri)` 前 32 位（客户端直接传 base64 的场景，字符串本来就在内存里）。
 */
export async function resolveReferenceAudioIdentity(source?: string | null): Promise<string> {
  const raw = trimText(source);
  if (!raw) return "";
  if (/^data:/i.test(raw)) {
    return `data:${sha1(raw).slice(0, 32)}`;
  }
  if (/^https?:\/\//i.test(raw)) {
    return `url:${raw}`;
  }
  try {
    const abs = oss.getLocalFilePath(raw);
    const stat = await fs.stat(abs);
    if (stat.isFile()) {
      return `file:${raw}|${stat.size}|${Math.floor(stat.mtimeMs)}`;
    }
  } catch {
    /* 取不到就退化成按路径本身识别 */
  }
  return `path:${raw}`;
}

/**
 * 合成结果缓存键：模型 + 参考音频身份 + 输出格式 + 文本。
 *
 * 只由「内容」决定 → 同样的输入永远命中同一个文件，与请求顺序、进程重启都无关。
 */
export function buildVoiceCloneCacheKey(options: {
  model?: string | null;
  refIdentity?: string | null;
  format?: string | null;
  text?: string | null;
  /** 上游账号/接入点的区分标识（baseUrl + apiKey 的哈希），避免换账号后复用旧音频。 */
  apiScope?: string | null;
}): string {
  return sha1(
    JSON.stringify({
      model: trimText(options.model),
      ref: trimText(options.refIdentity),
      format: trimText(options.format).toLowerCase(),
      text: trimText(options.text),
      apiScope: trimText(options.apiScope),
    }),
  );
}

function cacheFileName(cacheKey: string, ext: string): string {
  const safeExt = (trimText(ext).replace(/[^a-z0-9]/gi, "") || "wav").toLowerCase();
  return `${cacheKey}.${safeExt}`;
}

/** 缓存文件的 OSS 相对路径。 */
export function getVoiceCloneCacheFilePath(userId: number, cacheKey: string, ext: string): string {
  return `${getVoiceCloneCacheDir(userId)}/${cacheFileName(cacheKey, ext)}`;
}

/**
 * 查缓存。
 *
 * 只 stat 不读内容 —— 命中时调用方要的只是「可直接播放的路径」，
 * 没必要把几百 KB 的音频再读进内存。
 *
 * @returns 命中返回 { filePath, bytes, mtimeMs }；未命中 / 已过期 / 读失败返回 null。
 */
export async function readVoiceCloneCache(
  userId: number,
  cacheKey: string,
  ext: string,
): Promise<{ filePath: string; bytes: number; mtimeMs: number } | null> {
  const filePath = getVoiceCloneCacheFilePath(userId, cacheKey, ext);
  try {
    const abs = oss.getLocalFilePath(filePath);
    const stat = await fs.stat(abs);
    if (!stat.isFile()) return null;
    const ttl = getVoiceCloneCacheTtlMs();
    if (ttl > 0 && Date.now() - stat.mtimeMs > ttl) {
      // 过期：顺手删掉，避免占着磁盘
      await fs.unlink(abs).catch(() => { /* ignore */ });
      return null;
    }
    return { filePath, bytes: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * 写缓存并返回它的 OSS 相对路径（这个路径同时就是给前端播放的地址）。
 */
export async function writeVoiceCloneCache(
  userId: number,
  cacheKey: string,
  ext: string,
  buffer: Buffer,
): Promise<string> {
  const filePath = getVoiceCloneCacheFilePath(userId, cacheKey, ext);
  await oss.writeFile(filePath, buffer);
  void pruneVoiceCloneCache(userId);
  return filePath;
}

/** 最近一次全量清理的时间戳（按用户维度）。 */
const lastPruneAt = new Map<number, number>();

/**
 * 清理缓存：先删过期文件，仍超容量则按最旧淘汰。
 *
 * 频率控制：同一用户最多 60 秒做一次，避免每次写入都全量 stat 目录。
 * @param force 忽略频率限制（手动/测试触发时用）。
 */
export async function pruneVoiceCloneCache(userId: number, force = false): Promise<{ removed: number; bytes: number }> {
  const now = Date.now();
  const last = lastPruneAt.get(userId) || 0;
  if (!force && now - last < PRUNE_MIN_INTERVAL_MS) return { removed: 0, bytes: 0 };
  lastPruneAt.set(userId, now);

  const dirAbs = oss.getLocalFilePath(`/${getVoiceCloneCacheDir(userId)}`);
  const entries: { path: string; size: number; mtimeMs: number }[] = [];
  try {
    const names = await fs.readdir(dirAbs);
    for (const name of names) {
      if (!name.includes(".")) continue;
      const abs = path.join(dirAbs, name);
      try {
        const stat = await fs.stat(abs);
        if (stat.isFile()) entries.push({ path: abs, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch { /* ignore */ }
    }
  } catch {
    return { removed: 0, bytes: 0 };
  }

  const ttl = getVoiceCloneCacheTtlMs();
  const maxBytes = getVoiceCloneCacheMaxBytes();
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  let removed = 0;
  const alive: typeof entries = [];

  // 1) 过期文件先删
  for (const entry of entries) {
    if (ttl > 0 && now - entry.mtimeMs > ttl) {
      await fs.unlink(entry.path).catch(() => { /* ignore */ });
      total -= entry.size;
      removed++;
      continue;
    }
    alive.push(entry);
  }

  // 2) 仍超容量 → 按最旧淘汰
  if (maxBytes > 0 && total > maxBytes) {
    const sorted = alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of sorted) {
      if (total <= maxBytes) break;
      await fs.unlink(entry.path).catch(() => { /* ignore */ });
      total -= entry.size;
      removed++;
    }
  }

  return { removed, bytes: total };
}
