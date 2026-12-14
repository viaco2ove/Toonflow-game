/**
 * 插件注册中心
 *
 * 职责：
 * 1. 插件安装（接收 base64 的 .tpg/zip 包 → 校验 manifest → 解压到插件目录 → 写 t_plugin 表）
 * 2. 卸载（删目录 + 删表记录）
 * 3. 启用/禁用（仅改表状态，不动文件）
 * 4. 列表查询（按用户）
 * 5. 静态资源读取（entry.js / ui/*.html / locales 等，带路径穿越防护）
 *
 * 插件目录约定：
 *   <数据根>/Toonflow-game/plugins/<userId>/<pluginId>/
 * 与 tavo 插件保持相同的包结构（manifest.json + entry.js + ui/ + locales/ [+ entry.py]）
 */

import path from "path";
import fs from "fs";
import fsp from "fs/promises";
import { pipeline } from "stream/promises";
import { randomUUID } from "crypto";
import { getCurrentUserId } from "@/lib/requestContext";
import u from "@/utils";

export interface PluginManifest {
  specVersion: number;
  id: string;
  name?: { $t?: string; fallback?: string } | string;
  version?: string;
  author?: string;
  description?: { $t?: string; fallback?: string } | string;
  minAppVersion?: string;
  entry?: string;
  backendEntry?: string;
  cover?: string;
  permissions?: string[];
  contributes?: Record<string, any>;
  dependencies?: Record<string, string>;
}

export interface PluginRecord {
  id: number;
  userId: number;
  pluginId: string;
  name: string | null;
  version: string | null;
  author: string | null;
  description: string | null;
  dir: string;
  entry: string | null;
  backendEntry: string | null;
  manifestJson: string;
  enabled: number;
  status: string | null;
  installedAt: number | null;
  updatedAt: number | null;
}

/* ------------------------------------------------------------------ */
/* 路径                                                                */
/* ------------------------------------------------------------------ */

/** 插件根目录：<数据根>/Toonflow-game/plugins */
export function getPluginsRootDir(): string {
  // 与 getUploadRootDir 同源：<cwd>/Toonflow-game 或 Electron userData 下
  const { getUploadRootDir } = require("@/lib/runtimePaths");
  const uploadRoot = getUploadRootDir();
  // uploadRoot = <数据根>/Toonflow-game/uploads → plugins 目录与 uploads 平级
  return path.join(path.dirname(uploadRoot), "plugins");
}

/** 某用户的插件目录 */
export function getUserPluginsDir(userId: number): string {
  return path.join(getPluginsRootDir(), String(userId));
}

/** 某用户某插件的完整目录 */
export function getPluginDir(userId: number, pluginDirName: string): string {
  return path.join(getUserPluginsDir(userId), pluginDirName);
}

/* ------------------------------------------------------------------ */
/* manifest 解析                                                       */
/* ------------------------------------------------------------------ */

function readI18nText(value: PluginManifest["name"], manifestDir: string): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value || null;
  const fallback = String(value.fallback || "").trim();
  if (fallback) return fallback;
  // $t key 翻译暂不实现，直接用 fallback
  void manifestDir;
  return null;
}

export function parseManifest(raw: string, manifestDir: string): PluginManifest {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("manifest.json 不是合法 JSON");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("manifest.json 结构无效");
  if (!String(parsed.id || "").trim()) throw new Error("manifest.json 缺少 id");
  if (!String(parsed.entry || "").trim()) throw new Error("manifest.json 缺少 entry（前端入口）");
  const pluginId = String(parsed.id).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(pluginId)) {
    throw new Error(`插件 id 不合法: ${pluginId}（仅允许字母数字 . _ -）`);
  }
  const entry = String(parsed.entry || "").trim();
  if (/[\\/]/.test(entry.split("/").pop() || "")) {
    throw new Error("entry 不能包含路径分隔符之外的非法字符");
  }
  return {
    specVersion: Number(parsed.specVersion || 1),
    id: pluginId,
    name: parsed.name ?? undefined,
    version: String(parsed.version || "0.0.1"),
    author: String(parsed.author || ""),
    description: parsed.description ?? undefined,
    minAppVersion: String(parsed.minAppVersion || ""),
    entry,
    backendEntry: parsed.backendEntry ? String(parsed.backendEntry).trim() : undefined,
    cover: parsed.cover ? String(parsed.cover).trim() : undefined,
    permissions: Array.isArray(parsed.permissions) ? parsed.permissions.map(String) : [],
    contributes: parsed.contributes ?? undefined,
    dependencies: parsed.dependencies ?? {},
  };
}

/* ------------------------------------------------------------------ */
/* 安装                                                                */
/* ------------------------------------------------------------------ */

/** 插件包体积上限缺省值：1GB */
const DEFAULT_PLUGIN_PACKAGE_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * 插件包体积上限（字节）。
 * 优先读环境变量 PLUGIN_PACKAGE_MAX_BYTES；缺失 / 非法（非正数）时回退 1GB。
 */
export function getPluginPackageMaxBytes(): number {
  const raw = Number(process.env.PLUGIN_PACKAGE_MAX_BYTES);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PLUGIN_PACKAGE_MAX_BYTES;
  return Math.floor(raw);
}

/** 把上限字节数换算为整数 MB，用于报错文案 */
function formatMaxMb(maxBytes: number): number {
  return Math.floor(maxBytes / (1024 * 1024));
}

function extractBase64(raw: string): Buffer {
  const value = String(raw || "").trim();
  const match = value.match(/base64,([A-Za-z0-9+/=]+)/);
  return Buffer.from(match && match[1] ? match[1] : value, "base64");
}

/** zip 内部路径安全检查：拒绝绝对路径 / 盘符 / .. 穿越 */
function isSafeEntryName(name: string): boolean {
  const normalized = name.replace(/\\/g, "/").trim();
  if (!normalized || normalized.startsWith("/") || normalized.includes("..")) return false;
  if (/^[a-zA-Z]:/.test(normalized)) return false;
  return true;
}

export interface InstallPluginResult {
  pluginId: string;
  version: string;
  dirName: string;
  upgraded: boolean;
}

/**
 * 从磁盘 zip 文件安装插件（核心实现）。
 *
 * 解压 / 安全校验 / 落库逻辑与旧 installPluginPackage 完全一致，
 * 差别仅在于 zip 来源是磁盘文件：直接解压该文件，不再先读成 Buffer 再写一遍。
 */
/**
 * 安装包瘦身：解压后剔除包内不应进入安装目录的冗余内容。
 *
 * 背景（2026-10-21）：用户从手机上传整个插件工作目录（394M / 3264 文件，
 * 含 vue/node_modules 226M）导致 install-raw 耗时 58s。这里做纵深防御——
 * 即使上传的是 fat 包，落到磁盘的安装目录也只保留运行时必需内容。
 * entry.js 是 esbuild 单文件 bundle，不依赖 node_modules；vue/ 源码仅作参考。
 *
 * 保守原则：只删确定性垃圾（依赖目录 / VCS / 缓存 / 备份文件），
 * ui/images 等资源一律保留（插件可能在运行时引用）。
 */
const STRIP_DIRS = new Set([
  "node_modules", ".git", "__pycache__", ".venv", "venv",
  ".idea", ".vscode", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".cache", "dist", "test_data",
]);
const STRIP_FILE_RE = /(?:\.bak(?:[._-].*)?|~|\.tmp|\.pyc)$/i;
const STRIP_FILE_NAMES = new Set([".ds_store", "thumbs.db"]);

async function stripPackageJunk(rootDir: string): Promise<{ dirs: number; files: number }> {
  let dirs = 0;
  let files = 0;
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop() as string;
    let entries: import("fs").Dirent[];
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (STRIP_DIRS.has(e.name.toLowerCase())) {
          await fsp.rm(full, { recursive: true, force: true }).catch(() => undefined);
          dirs++;
        } else {
          stack.push(full);
        }
      } else if (STRIP_FILE_NAMES.has(e.name.toLowerCase()) || STRIP_FILE_RE.test(e.name)) {
        await fsp.rm(full, { force: true }).catch(() => undefined);
        files++;
      }
    }
  }
  return { dirs, files };
}

export async function installFromZipFile(
  userId: number,
  zipFilePath: string,
  fileName?: string | null,
): Promise<InstallPluginResult> {
  void fileName;
  const extract = require("extract-zip");
  const tmpDir = path.join(getPluginsRootDir(), ".tmp", `${Date.now()}-${randomUUID().slice(0, 8)}`);
  await fsp.mkdir(tmpDir, { recursive: true });

  try {
    await extract(zipFilePath, { dir: tmpDir, onEntry: (entry: any) => {
      if (!isSafeEntryName(entry.fileName)) throw new Error(`插件包包含不安全路径: ${entry.fileName}`);
    } });

    // 定位 manifest.json：根目录优先，其次唯一子目录（zip 打包时常见的外层文件夹）
    let manifestDir = tmpDir;
    if (!fs.existsSync(path.join(manifestDir, "manifest.json"))) {
      const children = await fsp.readdir(manifestDir, { withFileTypes: true });
      const dirs = children.filter((c) => c.isDirectory());
      const subManifestDirs = dirs
        .map((d) => path.join(tmpDir, d.name))
        .filter((p) => fs.existsSync(path.join(p, "manifest.json")));
      if (subManifestDirs.length === 1) {
        manifestDir = subManifestDirs[0];
      } else {
        throw new Error("插件包根目录（或唯一子目录）缺少 manifest.json");
      }
    }

    // ★ 安装包瘦身：剔除 node_modules / .git / .bak 等冗余，防止 fat 包拖垮安装
    const stripped = await stripPackageJunk(manifestDir);
    if (stripped.dirs || stripped.files) {
      console.log(
        `[plugin] 安装包瘦身: 删除目录 ${stripped.dirs} 个 / 文件 ${stripped.files} 个`
      );
    }

    const manifestRaw = await fsp.readFile(path.join(manifestDir, "manifest.json"), "utf8");
    const manifest = parseManifest(manifestRaw, manifestDir);

    // 校验前端入口文件存在
    const entryAbs = path.join(manifestDir, manifest.entry || "entry.js");
    if (!fs.existsSync(entryAbs)) throw new Error(`插件入口文件不存在: ${manifest.entry}`);

    // 计算目录占用，供前端展示
    // 目标目录：<pluginsRoot>/<userId>/<pluginId>
    const targetDir = getPluginDir(userId, manifest.id);
    const upgraded = await u.db("t_plugin").where({ userId, pluginId: manifest.id }).first();
    let upgradedFrom: string | null = null;
    // 无论是否 DB 有记录，只要 targetDir 存在就先清理（避免 Windows rename 覆盖非空目录报错）
    if (fs.existsSync(targetDir)) {
      const trashDir = targetDir + ".old-" + Date.now();
      await fsp.rename(targetDir, trashDir);
      await fsp.rm(trashDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (upgraded) {
      upgradedFrom = String(upgraded.version || "");
    }
    await fsp.mkdir(path.dirname(targetDir), { recursive: true });
    await fsp.rename(manifestDir, targetDir);
    // ★ 本地运行目录同步：开发环境下宿主从项目内置 plugins/1/<id> 加载，
    //   install 默认只解包到数据根，需把新插件同步过去并清 require.cache，
    //   否则 install 后 PC 仍跑旧版本（"装了个寂寞"）。
    await deployToRuntimePluginDir(manifest.id, targetDir, manifest.entry || "entry.js");
    // Windows rename 失败时退回 copy+delete
    if (!fs.existsSync(path.join(targetDir, "manifest.json"))) {
      await fsp.cp(manifestDir, targetDir, { recursive: true }).catch(async () => {
        await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
        throw new Error("插件文件复制失败");
      });
    }

    const now = Date.now();
    const name = readI18nText(manifest.name, targetDir);
    const description = readI18nText(manifest.description, targetDir);
    if (upgraded) {
      await u.db("t_plugin").where({ userId, pluginId: manifest.id }).update({
        name, version: manifest.version, author: manifest.author,
        description, dir: manifest.id, entry: manifest.entry,
        backendEntry: manifest.backendEntry || null,
        manifestJson: manifestRaw, enabled: 1, status: "installed",
        updatedAt: now,
      });
    } else {
      await u.db("t_plugin").insert({
        userId, pluginId: manifest.id, name, version: manifest.version,
        author: manifest.author, description, dir: manifest.id,
        entry: manifest.entry, backendEntry: manifest.backendEntry || null,
        manifestJson: manifestRaw, enabled: 1, status: "installed",
        installedAt: now, updatedAt: now,
      });
    }

    // ★ 通用能力（2026-12-13）：预热「动作协议声明」缓存（安装/升级后立即生效，运行期不必查库）
    primeActionProtocolCache(userId, manifest.id, manifest);

    return { pluginId: manifest.id, version: String(manifest.version || "0.0.1"), dirName: manifest.id, upgraded: !!upgraded && !!upgradedFrom };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function installPluginPackage(
  userId: number,
  base64Data: string,
  fileName?: string | null,
): Promise<InstallPluginResult> {
  const buffer = extractBase64(base64Data);
  if (!buffer.length) throw new Error("插件包内容为空");
  const maxBytes = getPluginPackageMaxBytes();
  if (buffer.length > maxBytes) throw new Error(`插件包超过 ${formatMaxMb(maxBytes)}MB 限制`);

  // 落盘为临时 zip 后交给统一文件入口（对外行为保持不变）
  const stagingDir = path.join(getPluginsRootDir(), ".tmp");
  await fsp.mkdir(stagingDir, { recursive: true });
  const stagedZip = path.join(stagingDir, `upload-${Date.now()}-${randomUUID().slice(0, 8)}.zip`);
  try {
    await fsp.writeFile(stagedZip, buffer);
    return await installFromZipFile(userId, stagedZip, fileName);
  } finally {
    await fsp.rm(stagedZip, { force: true }).catch(() => undefined);
  }
}

/** 从磁盘 zip 安装插件（供 raw 流式上传路由复用）。 */
export async function installPluginPackageFromFile(
  userId: number,
  zipFilePath: string,
  fileName?: string | null,
): Promise<InstallPluginResult> {
  const stat = await fsp.stat(zipFilePath);
  if (!stat.isFile() || stat.size === 0) throw new Error("插件包内容为空");
  const maxBytes = getPluginPackageMaxBytes();
  if (stat.size > maxBytes) throw new Error(`插件包超过 ${formatMaxMb(maxBytes)}MB 限制`);
  return installFromZipFile(userId, zipFilePath, fileName);
}

/**
 * 把刚解包的插件同步到「本地运行目录」，让宿主（dev 环境）立刻加载到新版。
 *
 * 运行目录可由 env TOONFLOW_RUNTIME_PLUGIN_DIR 覆盖；默认取
 * <项目根>/Toonflow-game/plugins/1/<pluginId>。仅当该目录已存在时才同步
 * （不存在说明不是本地 dev 部署，跳过，不影响安装成功）。
 *
 * 同步后清 require.cache 中该 entry.js（仅对 CJS 加载有效；若宿主用 ESM
 * 动态 import，则需重启进程 —— 但文件已就位，重启即生效，无需手动 cp）。
 */
async function deployToRuntimePluginDir(
  pluginId: string,
  srcDir: string,
  entryFile: string,
): Promise<void> {
  try {
    const envDir = process.env.TOONFLOW_RUNTIME_PLUGIN_DIR;
    const runtimeDir = envDir
      ? path.join(envDir, pluginId)
      : path.resolve(__dirname, "..", "..", "Toonflow-game", "plugins", "1", pluginId);
    if (!fs.existsSync(runtimeDir)) return; // 非本地 dev 部署，跳过
    await fsp.rm(runtimeDir, { recursive: true, force: true });
    await fsp.mkdir(runtimeDir, { recursive: true });
    await fsp.cp(srcDir, runtimeDir, { recursive: true });
    // 清 require.cache（对 CJS 加载热重载有效）
    try {
      delete require.cache[require.resolve(path.join(runtimeDir, entryFile))];
    } catch { /* ESM / 未加载则忽略 */ }
    console.log(`[plugin] 已同步插件到运行目录: ${runtimeDir}`);
  } catch (e: any) {
    console.warn(`[plugin] 同步运行目录失败（不阻塞安装）: ${e?.message ?? e}`);
  }
}

/* ------------------------------------------------------------------ */
/* 卸载 / 启停                                                         */
/* ------------------------------------------------------------------ */

export async function uninstallPlugin(userId: number, pluginId: string): Promise<void> {
  const record = await u.db("t_plugin").where({ userId, pluginId }).first();
  if (!record) throw new Error("插件未安装");
  const targetDir = getPluginDir(userId, record.dir || pluginId);
  if (fs.existsSync(targetDir)) {
    // Windows 下可能有句柄未释放，改名再删，删不掉也不阻塞卸载（残留目录下次安装会被覆盖）
    const trashDir = targetDir + ".trash-" + Date.now();
    try {
      await fsp.rename(targetDir, trashDir);
      await fsp.rm(trashDir, { recursive: true, force: true });
    } catch {
      console.warn(`[plugin] 卸载清理目录失败（不阻塞）: ${targetDir}`);
    }
  }
  await u.db("t_plugin").where({ userId, pluginId }).del();
}

export async function setPluginEnabled(userId: number, pluginId: string, enabled: boolean): Promise<PluginRecord> {
  const record = await u.db("t_plugin").where({ userId, pluginId }).first();
  if (!record) throw new Error("插件未安装");
  const now = Date.now();
  await u.db("t_plugin").where({ userId, pluginId }).update({
    enabled: enabled ? 1 : 0,
    status: enabled ? "installed" : "disabled",
    updatedAt: now,
  });
  const updated = await u.db("t_plugin").where({ userId, pluginId }).first();
  return updated as PluginRecord;
}

/* ------------------------------------------------------------------ */
/* 查询                                                                */
/* ------------------------------------------------------------------ */

export interface PluginListItem {
  id: number;
  pluginId: string;
  name: string;
  version: string;
  author: string;
  description: string;
  enabled: boolean;
  status: string;
  installedAt: number | null;
  updatedAt: number | null;
  entry: string | null;
  backendEntry: string | null;
  manifest: PluginManifest | null;
  hasUpdateInfo?: boolean;
}

export async function listPlugins(userId: number): Promise<PluginListItem[]> {
  const rows = await u.db("t_plugin").where({ userId }).select("*");
  return rows.map((row: any) => {
    let manifest: PluginManifest | null = null;
    try {
      manifest = parseManifest(row.manifestJson || "{}", "");
    } catch {
      manifest = null;
    }
    return {
      id: row.id,
      pluginId: row.pluginId,
      name: String(row.name || row.pluginId),
      version: String(row.version || ""),
      author: String(row.author || ""),
      description: String(row.description || ""),
      enabled: Number(row.enabled) === 1,
      status: String(row.status || "installed"),
      installedAt: row.installedAt || null,
      updatedAt: row.updatedAt || null,
      entry: row.entry || null,
      backendEntry: row.backendEntry || null,
      manifest,
    };
  });
}

/** 取某用户已启用插件（后续游戏运行时挂载用） */
export async function listEnabledPlugins(userId: number): Promise<PluginListItem[]> {
  const all = await listPlugins(userId);
  return all.filter((p) => p.enabled && p.status === "installed");
}

/* ------------------------------------------------------------------ */
/* 静态资源                                                            */
/* ------------------------------------------------------------------ */

const MIME_MAP: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".py": "text/x-python; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * 读取插件内相对路径文件（安全）。
 * 仅允许该用户已安装插件目录内的文件；目录不存在/穿越时抛错。
 */
export async function readPluginAsset(userId: number, pluginId: string, relPath: string): Promise<{ data: Buffer; mime: string } | null> {
  const record = await u.db("t_plugin").where({ userId, pluginId }).first();
  if (!record) return null;
  const baseDir = getPluginDir(userId, record.dir || pluginId);
  const target = path.resolve(baseDir, "." + path.sep + relPath);
  // 路径穿越防护
  if (path.relative(baseDir, target).startsWith("..") || path.isAbsolute(path.relative(baseDir, target))) {
    return null;
  }
  try {
    const stat = await fsp.stat(target);
    if (!stat.isFile()) return null;
    const data = await fsp.readFile(target);
    const ext = path.extname(target).toLowerCase();
    return { data, mime: MIME_MAP[ext] || "application/octet-stream" };
  } catch {
    return null;
  }
}

/**
 * 供运行时直接读取插件 manifest（读文件版本，含最新改动）。
 */
export async function loadPluginManifestFromFile(userId: number, pluginId: string): Promise<PluginManifest | null> {
  const record = await u.db("t_plugin").where({ userId, pluginId }).first();
  if (!record) return null;
  const manifestPath = path.join(getPluginDir(userId, record.dir || pluginId), "manifest.json");
  try {
    const raw = await fsp.readFile(manifestPath, "utf8");
    return parseManifest(raw, path.dirname(manifestPath));
  } catch {
    return null;
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * ★ 通用能力（2026-12-13）：插件的**动作协议声明**。
 *
 *   插件在 manifest 里自己声明动作类别：
 *     contributes.minigame.protocol.immediateActions —— 即时类（纯表现/输入，当帧响应）
 *     contributes.minigame.protocol.slowActions      —— 慢动作（LLM / 生图等耗时命令）
 *
 *   宿主（后端锁策略、网页端排队策略）据此分流，
 *   **不硬编码任何插件的业务 action 名** —— 那是通用能力，不是入侵。
 *   插件未声明时，宿主走保守默认（全部保序 / 旧规则），行为不变。
 *
 *   读取带进程内缓存（TTL 60s）+ 安装时预热，避免每拍查库。
 * ══════════════════════════════════════════════════════════════════════════ */
export interface PluginActionProtocol {
  /** 即时类动作：宿主直发不排队，后端走 fast 锁 */
  immediateActions: string[];
  /** 慢动作：宿主排队保序，后端走 slow 锁（不与帧 tick 抢锁） */
  slowActions: string[];
}

const protocolCache = new Map<string, { protocol: PluginActionProtocol; at: number }>();
const PROTOCOL_CACHE_TTL_MS = 60_000;

/** 从 manifest 对象里抽取协议声明（安装时预热用） */
export function extractActionProtocol(manifest: any): PluginActionProtocol {
  const p = manifest?.contributes?.minigame?.protocol;
  return {
    immediateActions: Array.isArray(p?.immediateActions) ? p.immediateActions.map(String) : [],
    slowActions: Array.isArray(p?.slowActions) ? p.slowActions.map(String) : [],
  };
}

/** 安装/更新后预热协议缓存（避免运行期首次查库） */
export function primeActionProtocolCache(userId: number, pluginId: string, manifest: any): void {
  protocolCache.set(`${userId}:${pluginId}`, {
    protocol: extractActionProtocol(manifest),
    at: Date.now(),
  });
}

/** 读取插件的动作协议声明（未声明时返回空声明，宿主按保守默认处理） */
export async function getPluginActionProtocol(
  userId: number,
  pluginId: string,
): Promise<PluginActionProtocol> {
  const key = `${userId}:${pluginId}`;
  const hit = protocolCache.get(key);
  if (hit && Date.now() - hit.at < PROTOCOL_CACHE_TTL_MS) return hit.protocol;
  let protocol: PluginActionProtocol = { immediateActions: [], slowActions: [] };
  try {
    const record = await u.db("t_plugin").where({ userId, pluginId }).first();
    const raw = record?.manifestJson ? String(record.manifestJson) : "";
    if (raw) protocol = extractActionProtocol(JSON.parse(raw));
  } catch {
    /* 读不到 → 保守默认 */
  }
  protocolCache.set(key, { protocol, at: Date.now() });
  return protocol;
}

/* 消除未用变量告警 */
void pipeline;
void getCurrentUserId;