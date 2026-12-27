/**
 * m3e-small 本地向量模型管理（sentence-transformers / Python subprocess）
 *
 * 流程：
 * 1. 安装：pip install sentence-transformers + 下载模型
 * 2. 调用：启动 Python subprocess，发送 encode 请求，解析返回的向量
 *
 * 参考：localQwen060.ts 的管理模式
 */

import fsp from "node:fs/promises";
import path from "path";
import { spawn, type ChildProcess } from "node:child_process";
import { getLocalToolRootDir } from "@/lib/runtimePaths";
import { DebugLogUtil } from "@/utils/debugLogUtil";

const ROOT_DIR = getLocalToolRootDir();

/**
 * 慢环境判定：安卓 PRoot Ubuntu 上 `import torch` 实测要 90 秒左右（PRoot 做 syscall 翻译），
 * Windows 只要几秒。所有「等 Python 就绪」的超时都按此放大，否则会被误判成依赖没装，
 * 进而去 pip 下载几百 MB 的 torch（实测手机 50KB/s，30 分钟也装不完）。
 */
const EMBED_SLOW_PLATFORM = process.platform !== "win32";
/** 依赖检查（import sentence_transformers）超时 */
const TIMEOUT_DEP_CHECK_MS = EMBED_SLOW_PLATFORM ? 300000 : 120000;
/** Python 子进程启动 + 模型加载超时 */
const TIMEOUT_PY_START_MS = EMBED_SLOW_PLATFORM ? 300000 : 20000;
/** 已有子进程但尚未 ready 时的等待上限 */
const TIMEOUT_PY_WAIT_MS = EMBED_SLOW_PLATFORM ? 300000 : 5000;

/**
 * 本地向量模型注册表。
 *
 * 用途：允许在「模型配置 → 向量模型」里切换本地向量模型，
 * 而不是把 m3e-small 写死。每个模型独立一个安装目录（ROOT_DIR/<dir>），
 * 互不覆盖，切换时只卸载/重载 Python 子进程。
 *
 * ★ dim 必须写死而不是运行时探测：t_role_memory.vec 是裸 float32 BLOB，
 *   读取侧只能靠「字节数 === dim * 4」判断这一行是不是当前模型产出的。
 */
export interface LocalEmbedModelInfo {
  /** HuggingFace repo id，同时也是模型配置里的 model 值 */
  name: string;
  /** 本地安装目录名（位于 ROOT_DIR 下） */
  dir: string;
  /** 输出向量维度 */
  dim: number;
  /** 界面展示名 */
  label: string;
  /** 体积/用途备注，仅用于界面提示 */
  note: string;
}

export const LOCAL_EMBED_MODELS: LocalEmbedModelInfo[] = [
  {
    name: "moka-ai/m3e-small",
    dir: "m3e-small",
    dim: 512,
    label: "m3e-small（默认）",
    note: "512 维，约 400MB，老用户已装",
  },
  {
    name: "thenlper/gte-small-zh",
    dir: "gte-small-zh",
    dim: 512,
    label: "gte-small-zh",
    note: "512 维，约 100MB，中文检索更准",
  },
  {
    name: "BAAI/bge-small-zh-v1.5",
    dir: "bge-small-zh-v1.5",
    dim: 512,
    label: "bge-small-zh-v1.5",
    note: "512 维，约 100MB，中文检索常用",
  },
];

/** 默认本地向量模型（无任何向量模型配置时的兜底，保证老用户零回归） */
const DEFAULT_LOCAL_EMBED_MODEL = LOCAL_EMBED_MODELS[0];

/** 当前生效的本地向量模型名（可被 setActiveEmbedModel 切换） */
let activeModelName = DEFAULT_LOCAL_EMBED_MODEL.name;

/** 取当前生效模型的注册信息；未注册的名字一律回退默认模型 */
function activeModel(): LocalEmbedModelInfo {
  return LOCAL_EMBED_MODELS.find((m) => m.name === activeModelName) || DEFAULT_LOCAL_EMBED_MODEL;
}

/** 当前模型的安装根目录 */
function embedRoot(): string {
  return path.join(ROOT_DIR, activeModel().dir);
}

/** 当前模型的安装状态文件 */
function stateFile(): string {
  return path.join(embedRoot(), "install-state.json");
}

/** 当前模型的模型文件目录 */
function modelsDir(): string {
  return path.join(embedRoot(), "models");
}

/**
 * 向量模型专用 Python 虚拟环境目录（所有本地向量模型共用一套依赖）。
 *
 * 为什么不直接用系统 Python：
 * - 系统 Python 可能是 conda base / 受保护目录，pip 写入 site-packages 需要管理员权限
 *   （实测 `WinError 5 拒绝访问: ...\miniconda3\Lib\site-packages\mpmath`），安装必然失败；
 * - 依赖只有 sentence-transformers / torch 这一套，多个向量模型可共用；
 * - 放在用户可写目录下，与 avatar-matting / moss-tts-nano 的 venv 做法一致。
 */
function embedVenvDir(): string {
  return path.join(ROOT_DIR, "embed-venv");
}

/** 专用 venv 里的 python 可执行文件路径 */
function embedVenvPython(): string {
  return process.platform === "win32"
    ? path.join(embedVenvDir(), "Scripts", "python.exe")
    : path.join(embedVenvDir(), "bin", "python3");
}

/** 专用 venv 是否已创建 */
async function hasEmbedVenv(): Promise<boolean> {
  return fileExists(embedVenvPython());
}

// 6 类意图 exemplar（与 litter_llama/__main__.py:223-270 一致）
const INTENT_EXEMPLARS: Array<{ intent: string; exemplars: string[] }> = [
  { intent: "create_task", exemplars: ["创建任务 护送物资","任务为：找到舍友", "接受任务：去探索地图", "我来帮你做这个任务", "没问题，我去做", "开启任务：收集材料", "开任务：打boss"] },
  { intent: "exit_task", exemplars: ["算了不做了", "退出任务", "放弃这个任务", "不做了", "取消任务"] },
  { intent: "query_progress", exemplars: ["任务进度怎么样了", "完成了多少", "还差什么", "任务进展如何", "现在什么进展"] },
  { intent: "game_action", exemplars: ["攻击怪物", "打开背包", "使用道具", "和NPC对话", "查看装备"] },
  { intent: "memory_update", exemplars: ["@记忆管理 我到达了宗门","@记忆管理 更新记忆/更新物品/领取任务奖励","@记忆管理 更新所有人的当前行为","@记忆管理 睡觉恢复","@记忆管理 睡觉恢复","把物品放入物品栏", "记录在记忆中", "加入背包", "装备上这把剑", "学会了技能", "升级到10级", "获得物品：钥匙"] },
  { intent: "normal_dialog", exemplars: ["老板你好", "今天天气真好", "你好啊", "早上好", "最近怎么样", "嗨"] },
];

type EmbedStatusKind = "not_installed" | "installing" | "installed" | "failed";

interface InstallState {
  status: EmbedStatusKind;
  message?: string;
  version?: string;
  startedAt?: number;
  lastError?: string;
  progressPercent?: number;
}

let cachedState: InstallState | null = null;
let pythonProc: ChildProcess | null = null;
let exemplarVectors: number[][] | null = null;
let exemplarIntentMap: string[] = [];
let embeddingReady = false;

function dlog(...args: unknown[]): void {
  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[m3e-small]", ...args);
  }
}

async function readState(): Promise<InstallState | null> {
  if (cachedState) return cachedState;
  try {
    const content = await fsp.readFile(stateFile(), "utf8");
    cachedState = JSON.parse(content) as InstallState;
    return cachedState;
  } catch {
    return null;
  }
}

async function writeState(state: InstallState): Promise<void> {
  cachedState = state;
  await fsp.mkdir(embedRoot(), { recursive: true });
  await fsp.writeFile(stateFile(), JSON.stringify(state, null, 2), "utf8");
}

async function fileExists(p: string): Promise<boolean> {
  try { await fsp.access(p); return true; } catch { return false; }
}

// ============================================================================
// 状态查询
// ============================================================================

export async function getEmbedInstallStatus(): Promise<{
  status: EmbedStatusKind;
  installed: boolean;
  canInstall: boolean;
  message: string;
  model: string;
  /** 当前生效模型的向量维度（读取侧按它解码 BLOB） */
  dim: number;
  /** 当前生效模型的展示名 */
  label: string;
  progressPercent?: number;
}> {
  const state = await readState();
  const modelDir = await findModelDir();
  const venvReady = await hasEmbedVenv();
  const model = activeModel();

  if (state?.status === "installing") {
    const elapsed = state.startedAt ? Date.now() - state.startedAt : 0;
    const elapsedSec = Math.floor(elapsed / 1000);
    /**
     * 状态写着 installing 但本进程里没有任何在跑的安装任务 → 上次安装随进程退出/崩溃中断了
     * （安装是纯进程内异步任务，没有跨进程的守护）。此时必须报 failed 并放开 canInstall，
     * 否则状态文件会把用户锁死：不能重装、也不能当已安装用。
     */
    if (!activeInstallPromise) {
      return {
        status: "failed",
        installed: false,
        canInstall: true,
        message: `上次安装已中断（约 ${Math.max(1, Math.round(elapsedSec / 60))} 分钟前开始，后端进程重启或退出），可重新安装`,
        model: model.name,
        dim: model.dim,
        label: model.label,
      };
    }
    return {
      status: "installing",
      installed: false,
      canInstall: false,
      message: state.message
        ? `${state.message}（已进行 ${elapsedSec} 秒${state.progressPercent != null ? `，${state.progressPercent}%` : ""}）`
        : `正在安装中...（已进行 ${elapsedSec} 秒）`,
      model: model.name,
      dim: model.dim,
      label: model.label,
      progressPercent: state.progressPercent,
    };
  }

  if (state?.status === "failed") {
    return {
      status: "failed",
      installed: false,
      canInstall: true,
      message: state.lastError || state.message || "安装失败，请重试",
      model: model.name,
      dim: model.dim,
      label: model.label,
    };
  }

  if (state?.status === "installed" && modelDir) {
    // 模型文件到位但 Python 依赖（venv + sentence-transformers）缺失时不能报「已安装」，
    // 否则用户看到已安装、点测试却报 No module named 'sentence_transformers'。
    if (!venvReady) {
      return {
        status: "not_installed",
        installed: false,
        canInstall: true,
        message: `${model.label} 模型文件已下载，但 Python 依赖未就绪（缺少 sentence-transformers），点击「安装」会创建独立 venv 并安装依赖`,
        model: model.name,
        dim: model.dim,
        label: model.label,
      };
    }
    return {
      status: "installed",
      installed: true,
      canInstall: true,
      message: `${model.label} 已安装，可以使用`,
      model: model.name,
      dim: model.dim,
      label: model.label,
    };
  }

  return {
    status: "not_installed",
    installed: false,
    canInstall: true,
    message: `${model.label} 尚未安装，点击安装（sentence-transformers + 向量模型，${model.note}）`,
    model: model.name,
    dim: model.dim,
    label: model.label,
  };
}

/** 查找模型目录（支持子目录结构） */
async function findModelDir(): Promise<string | null> {
  if (await fileExists(modelsDir())) {
    // 优先在 models/ 下找含 pytorch_model.bin / model.safetensors 的子目录
    // sentence-transformers 的 snapshot_download 会创建 1_Pooling 子目录，
    // 其 config.json 不含 model_type，会导致模型加载失败
    const subs = await fsp.readdir(modelsDir());
    for (const sub of subs) {
      const subPath = path.join(modelsDir(), sub);
      const stat = await fsp.stat(subPath).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const subFiles: string[] = await fsp.readdir(subPath).catch(() => []);
      if (
        subFiles.some(f => f === "pytorch_model.bin" || f === "model.safetensors" || f === "modules.json")
        && subFiles.includes("config.json")
      ) {
        return subPath;
      }
    }
    // models/ 下直接是模型文件
    if (subs.some(f => f.endsWith(".bin") || f.endsWith(".safetensors"))) {
      return modelsDir();
    }
  }
  // 根目录 fallback
  if (await fileExists(embedRoot())) {
    const files = await fsp.readdir(embedRoot());
    if (files.some(f => f.endsWith(".bin") || f.endsWith(".safetensors"))) {
      return embedRoot();
    }
  }
  return null;
}

// ============================================================================
// Python subprocess 管理
// ============================================================================

/**
 * 解析 env/pyvenv.cfg（可选，格式同 venv 的 pyvenv.cfg）：
 *   home = D:\ProgramData\miniconda3          ← Python 安装根目录
 *   executable = D:\ProgramData\miniconda3\python.exe
 *
 * Windows 用 env/pyvenv.cfg，Linux 用 env/pyvenv.cfg.ubuntu（参考 pyvenv.cfg.ubuntu.example）。
 * home 提供后：python = <home>/python.exe（win）或 <home>/bin/python3（linux）。
 * 文件缺失或解析失败时回退 PATH 上的 python/python3。
 */
async function resolveConfiguredPython(): Promise<string | null> {
  const cfgName = process.platform === "win32" ? "pyvenv.cfg" : "pyvenv.cfg.ubuntu";
  const cfgPath = path.join(process.cwd(), "env", cfgName);
  try {
    const content = await fsp.readFile(cfgPath, "utf8");
    const entries: Record<string, string> = {};
    for (const line of content.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      entries[key] = line.slice(idx + 1).trim();
    }
    const executable = entries["executable"];
    if (executable && await fileExists(executable)) return executable;
    const home = entries["home"];
    if (home) {
      const candidate = process.platform === "win32"
        ? path.join(home, "python.exe")
        : path.join(home, "bin", "python3");
      if (await fileExists(candidate)) return candidate;
    }
  } catch { /* 配置缺失或解析失败，走 fallback */ }
  return null;
}

async function getPythonCmd(): Promise<string> {
  // 优先用向量模型专用 venv（装了 sentence-transformers 的那套解释器）
  if (await hasEmbedVenv()) return embedVenvPython();
  // 没有 venv 时回退系统 Python（仅用于「创建 venv」这种引导动作）
  const configured = await resolveConfiguredPython();
  if (configured) return configured;
  return process.platform === "win32" ? "python" : "python3";
}

/** 取创建 venv 用的系统 Python（不受 venv 存在与否影响） */
async function getBasePythonCmd(): Promise<string> {
  const configured = await resolveConfiguredPython();
  if (configured) return configured;
  return process.platform === "win32" ? "python" : "python3";
}

async function getPipCmd(): Promise<string> {
  // pip 优先用 python -m pip 形式（跨平台一致，避免 PATH 上 pip 缺失）
  const python = await getPythonCmd();
  return python; // 调用方统一用 [pipPath, "-m", "pip", ...] 的形式
}

/**
 * 确保向量模型专用 venv 存在，必要时用系统 Python 创建。
 *
 * 为什么必须独立 venv：直接 pip install 到系统/conda Python 时，
 * 写入 site-packages 常常需要管理员权限（实测 WinError 5 拒绝访问 mpmath），
 * 安装会整体失败。venv 建在用户可写的 tools 目录下，绕开权限问题。
 *
 * @param onProgress 进度回调（消息, 百分比），用于安装接口向前端回显
 * @returns venv 是否可用
 */
async function ensureEmbedVenv(onProgress?: (msg: string, percent?: number) => void): Promise<boolean> {
  if (await hasEmbedVenv()) return true;

  const venvDir = embedVenvDir();
  onProgress?.("创建向量模型专用 Python 环境...", 10);
  await fsp.mkdir(ROOT_DIR, { recursive: true });

  const basePython = await getBasePythonCmd();
  console.log(`[m3e-small] 创建 venv：${basePython} -m venv ${venvDir}`);
  const created = await runCommandAsync(basePython, ["-m", "venv", "--system-site-packages", venvDir], 300000);
  if (!created || !(await hasEmbedVenv())) {
    console.error(`[m3e-small] venv 创建失败（base python = ${basePython}）`);
    return false;
  }

  // venv 自带 pip 版本可能偏旧，装 torch 这类大依赖时解析更稳：先升级一次（失败不阻断）
  onProgress?.("升级 venv 内的 pip...", 20);
  await runCommandAsync(embedVenvPython(), ["-m", "pip", "install", "--upgrade", "pip", "--quiet"], 300000);
  return await hasEmbedVenv();
}

let requestId = 0;
const pendingRequests = new Map<number, { resolve: (v: number[][]) => void; reject: (e: Error) => void }>();

/** 启动 Python subprocess（懒加载，按需启动） */
async function ensurePythonReady(): Promise<void> {
  if (pythonProc && embeddingReady) return;

  const modelDir = await findModelDir();
  if (!modelDir) {
    throw new Error(`${activeModel().label} 模型未安装，请先安装`);
  }

  if (pythonProc) {
    // 已启动但未就绪，等待
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (embeddingReady) { clearInterval(check); resolve(); }
      }, 100);
      setTimeout(() => { clearInterval(check); resolve(); }, TIMEOUT_PY_WAIT_MS);
    });
    return;
  }

  // 构建 Python 脚本
  const scriptContent = `
import sys
import io
import json
import threading

# Windows 下 stdin/stdout 默认 GBK，必须强制 UTF-8，否则中文变乱码
sys.stdin = io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8")
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")

try:
    from sentence_transformers import SentenceTransformer
    import numpy as np
except ImportError as e:
    print(json.dumps({"type": "error", "msg": str(e)}), flush=True)
    sys.exit(1)

model = None
model_dir = sys.argv[1] if len(sys.argv) > 1 else "."
model_lock = threading.Lock()

def cosine_similarity(a, b):
    norm_a = np.linalg.norm(a)
    norm_b = np.linalg.norm(b)
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return float(np.dot(a, b) / (norm_a * norm_b))

def handle_request(data):
    req_id = data.get("id", 0)
    action = data.get("action", "")
    try:
        if action == "encode":
            texts = data.get("texts", [])
            with model_lock:
                vectors = model.encode(texts, show_progress_bar=False).tolist()
            print(json.dumps({"type": "result", "id": req_id, "vectors": vectors}), flush=True)
        elif action == "warmup":
            with model_lock:
                _ = model.encode(["warmup"], show_progress_bar=False)
            print(json.dumps({"type": "result", "id": req_id, "vectors": []}), flush=True)
        elif action == "ready":
            print(json.dumps({"type": "result", "id": req_id, "vectors": []}), flush=True)
        else:
            print(json.dumps({"type": "error", "id": req_id, "msg": f"未知 action: {action}"}), flush=True)
    except Exception as e:
        # 带 id 的错误必须走 stdout，Node 端按 id 路由到挂起的请求
        print(json.dumps({"type": "error", "id": req_id, "msg": str(e)}), flush=True)

# 加载模型
try:
    print(json.dumps({"type": "status", "msg": "loading"}), flush=True)
    model = SentenceTransformer(model_dir, device="cpu")
    print(json.dumps({"type": "ready", "msg": "loaded"}), flush=True)
except Exception as e:
    print(json.dumps({"type": "error", "msg": f"load failed: {e}"}), flush=True)
    sys.exit(1)

# 逐行读取请求
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        data = json.loads(line)
        handle_request(data)
    except json.JSONDecodeError:
        continue
`;

  const scriptPath = path.join(embedRoot(), "_encode_server.py");
  await fsp.mkdir(embedRoot(), { recursive: true });
  await fsp.writeFile(scriptPath, scriptContent, "utf8");

  dlog("[m3e-small] 启动 Python subprocess...");
  pythonProc = spawn(await getPythonCmd(), [scriptPath, modelDir], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

let initDone = false;
  let initResolve: (() => void) | null = null;
  let initReject: ((e: Error) => void) | null = null;
  const initPromise = new Promise<void>((resolve, reject) => {
    initResolve = resolve;
    initReject = reject;
  });

  // 统一行缓冲：stdout 可能一个 chunk 里有多行或半行
  let stdoutBuffer = "";
  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      dlog("[m3e-small][stdout:raw]", trimmed.slice(0, 200));
      return;
    }
    if (msg.type === "ready") {
      initDone = true;
      embeddingReady = true;
      initResolve?.();
    } else if (msg.type === "error" && msg.id === undefined) {
      // 无 id 的 error 是加载期错误
      console.error("[m3e-small] Python 进程错误:", msg.msg);
      if (!initDone) initReject?.(new Error(msg.msg));
    } else if (msg.type === "error" && msg.id !== undefined) {
      // 带 id 的 error 对应挂起的请求
      const pending = pendingRequests.get(Number(msg.id));
      if (pending) {
        pendingRequests.delete(Number(msg.id));
        pending.reject(new Error(String(msg.msg || "encode 失败")));
      }
    } else if (msg.type === "result" && msg.id !== undefined) {
      const pending = pendingRequests.get(Number(msg.id));
      if (pending) {
        pendingRequests.delete(Number(msg.id));
        pending.resolve(Array.isArray(msg.vectors) ? msg.vectors : []);
      }
    }
  };

  pythonProc!.stdout!.setEncoding("utf8");
  pythonProc!.stdout!.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() || "";
    for (const line of lines) handleLine(line);
  });
  pythonProc!.stderr!.setEncoding("utf8");
  pythonProc!.stderr!.on("data", (chunk: string) => {
    const txt = chunk.trim();
    if (txt) dlog("[m3e-small][stderr]", txt.slice(0, 300));
  });
  pythonProc!.on("error", (err) => {
    console.error("[m3e-small] subprocess error:", err.message);
    if (!initDone) initReject?.(err);
    // 进程级错误：拒绝所有挂起请求
    for (const [, pending] of pendingRequests) pending.reject(err);
    pendingRequests.clear();
  });
  pythonProc!.on("close", (code) => {
    console.log(`[m3e-small] subprocess exited with code ${code}`);
    pythonProc = null;
    embeddingReady = false;
    if (!initDone) initReject?.(new Error(`Python 进程退出（code=${code}）`));
    for (const [, pending] of pendingRequests) pending.reject(new Error("Python 进程已退出"));
    pendingRequests.clear();
  });

  // 20s 启动超时：超过 20s 说明 sentence-transformers 没装好 / 模型路径不对
  await Promise.race([
    initPromise,
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error("Python subprocess 启动超时（慢环境放宽）")), TIMEOUT_PY_START_MS)),
  ]);
  dlog("[m3e-small] 模型已加载，向量引擎就绪");
}

/** 发送请求到 Python subprocess */
function pythonRequest(action: string, texts?: string[]): Promise<number[][]> {
  return new Promise((resolve, reject) => {
    if (!pythonProc || !pythonProc.stdin) {
      reject(new Error("Python 进程未启动"));
      return;
    }
    const id = ++requestId;
    pendingRequests.set(id, { resolve, reject });
    const payload = { id, action, texts: texts || [] };
    pythonProc.stdin.write(JSON.stringify(payload) + "\n", (err) => {
      if (err) {
        pendingRequests.delete(id);
        reject(err);
      }
    });
    // 超时 30s
    setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        reject(new Error(`请求 ${id} 超时`));
      }
    }, 30000);
  });
}

// ============================================================================
// 纯向量编码（P2 角色记忆向量召回用）
// ============================================================================

/**
 * 将文本列表编码为当前本地模型的向量列表。
 * 失败时返回空数组，绝不抛异常（保留旧行为：意图分析等旧调用点依赖它不炸）。
 * 注意：必须先确保模型已安装（调用前检查 getEmbedInstallStatus）。
 */
export async function encodeTexts(texts: string[]): Promise<number[][]> {
  if (!texts || texts.length === 0) return [];
  try {
    await ensurePythonReady();
    return await pythonRequest("encode", texts);
  } catch (err) {
    console.warn("[m3e-small] encodeTexts failed:", (err as Error).message);
    return [];
  }
}

/**
 * 严格版编码：失败【必须抛异常】，绝不静默返回空数组。
 *
 * 用途：角色记忆向量化 / 召回这类「拿不到向量就必须降级」的场景。
 * 历史坑：encodeTexts 失败时返回 []，调用方带着全 -Infinity 的 queryVec 继续算余弦，
 * 得到 Infinity/NaN 分数、排序退化成随机，日志却还打着 source:"vec"。
 *
 * 校验项：
 * - 条数必须与入参一致；
 * - 每条向量维度必须等于当前模型注册的 dim（维度不符说明模型与配置不匹配，
 *   写进 vec 会变成读取侧解不出来的脏数据）。
 */
export async function encodeTextsStrict(texts: string[]): Promise<number[][]> {
  if (!texts || texts.length === 0) return [];
  await ensurePythonReady();
  const vectors = await pythonRequest("encode", texts);
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(`向量编码条数不符：期望 ${texts.length} 条，实际 ${Array.isArray(vectors) ? vectors.length : 0} 条`);
  }
  const dim = activeModel().dim;
  for (let i = 0; i < vectors.length; i++) {
    const vec = vectors[i];
    if (!Array.isArray(vec) || vec.length !== dim) {
      throw new Error(`向量维度不符（第 ${i} 条）：期望 ${dim}，实际 ${Array.isArray(vec) ? vec.length : 0}`);
    }
  }
  return vectors;
}

/** 列出所有可选本地向量模型（供设置页下拉） */
export function listLocalEmbedModels(): LocalEmbedModelInfo[] {
  return LOCAL_EMBED_MODELS.map((m) => ({ ...m }));
}

/** 取当前生效的本地向量模型信息 */
export function getActiveEmbedModel(): LocalEmbedModelInfo {
  return { ...activeModel() };
}

/**
 * 切换当前生效的本地向量模型。
 *
 * 行为：卸载已加载的 Python 子进程 + 清空安装状态缓存 + 清空意图 exemplar 向量，
 * 让下一次 encode 重新按新模型加载。未注册的模型名直接抛错（不做静默回退，
 * 否则用户以为换了模型，实际还在用老模型算向量）。
 */
export async function setActiveEmbedModel(modelName: string): Promise<LocalEmbedModelInfo> {
  const target = String(modelName || "").trim();
  if (!target) {
    throw new Error("向量模型名不能为空");
  }
  if (!LOCAL_EMBED_MODELS.some((m) => m.name === target)) {
    throw new Error(`未注册的本地向量模型：${target}`);
  }
  if (target === activeModelName) {
    return { ...activeModel() };
  }
  // 先卸载旧模型进程，避免两个模型的 Python 子进程同时占内存
  await unloadEmbed();
  activeModelName = target;
  cachedState = null;
  exemplarVectors = null;
  exemplarIntentMap = [];
  dlog(`[m3e-small] 已切换本地向量模型 → ${target}（dim=${activeModel().dim}）`);
  return { ...activeModel() };
}

// ============================================================================
// 向量意图分析
// ============================================================================

/** 优先级映射（与 IntentClassifier.ts 一致：数字越小优先级越高） */
const INTENT_PRIORITY: Record<string, number> = {
  exit_task: 0,
  memory_update: 1,
  create_task: 2,
  query_progress: 3,
  game_action: 4,
  normal_dialog: 5,
};

/** cosine similarity */
function cosineScore(a: number[], b: number[]): number {
  const dot = a.reduce((s, v, i) => s + v * b[i], 0);
  const normA = Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  const normB = Math.sqrt(b.reduce((s, v) => s + v * v, 0));
  if (normA === 0 || normB === 0) return 0;
  return dot / (normA * normB);
}

/** 预缓存 exemplar 向量（每类取一条代表向量即可） */
async function ensureExemplarVectors(): Promise<void> {
  if (exemplarVectors !== null) return;

  // 预热 Python 进程
  await ensurePythonReady();

  // 每类取一条代表性 exemplar 做 encode
  const texts = INTENT_EXEMPLARS.map((g) => g.exemplars[0]);
  exemplarIntentMap = INTENT_EXEMPLARS.map((g) => g.intent);

  dlog("[m3e-small] 预计算 exemplar 向量...", texts);
  exemplarVectors = await pythonRequest("encode", texts);
  dlog(`[m3e-small] exemplar 向量预计算完成，shape=${exemplarVectors.length}x${exemplarVectors[0]?.length ?? 0}`);
}

/** 向量意图分析主入口（~100ms） */
export async function classifyIntentByEmbedding(text: string): Promise<{
  intent: string;
  confidence: number;
  reasoning: string;
} | null> {
  try {
    await ensureExemplarVectors();
    if (!exemplarVectors || exemplarVectors.length === 0) return null;

    const t0 = Date.now();
    // encode 用户消息
    const userVectors = await pythonRequest("encode", [text]);
    const encodeMs = Date.now() - t0;
    if (!userVectors || userVectors.length === 0) return null;

    const userVec = userVectors[0];

    // cosine similarity：每类取最高分
    const bestPerIntent: Record<string, number> = {};
    for (const g of INTENT_EXEMPLARS) bestPerIntent[g.intent] = 0;

    for (let i = 0; i < exemplarVectors.length; i++) {
      const score = cosineScore(userVec, exemplarVectors[i]);
      const intent = exemplarIntentMap[i];
      if (score > bestPerIntent[intent]) bestPerIntent[intent] = score;
    }

    // 按优先级排序
    const sorted = Object.entries(bestPerIntent)
      .sort(([a, kA], [b, kB]) => {
        const pA = INTENT_PRIORITY[a] ?? 99;
        const pB = INTENT_PRIORITY[b] ?? 99;
        if (pA !== pB) return pA - pB;
        return kB - kA; // 同优先级取高分
      });

    const [topIntent, topScore] = sorted[0];

    dlog(`[m3e-small] 分类结果 intent=${topIntent} score=${topScore.toFixed(4)} encode_ms=${encodeMs}`);

    return {
      intent: topIntent,
      confidence: Math.round(topScore * 10000) / 10000,
      reasoning: `向量相似度最高（${topScore.toFixed(3)}）`,
    };
  } catch (err) {
    console.warn("[m3e-small] 向量意图分析失败:", (err as Error).message);
    return null;
  }
}

// ============================================================================
// 安装流程
// ============================================================================

let installAbortFlag = false;
let activeInstallPromise: Promise<void> | null = null;

export async function cancelInstall(): Promise<void> {
  installAbortFlag = true;
}

export async function resetInstallState(): Promise<void> {
  installAbortFlag = false;
  cachedState = null;
  activeInstallPromise = null;
  try {
    await fsp.unlink(stateFile());
  } catch { /* ignore */ }
}

/** 安装当前生效的本地向量模型（sentence-transformers + 模型文件） */
export async function installEmbed(onProgress: (msg: string, percent?: number) => void): Promise<void> {
  if (activeInstallPromise) return activeInstallPromise;
  // 结束后清掉句柄：否则「installing 状态 + 无在跑任务」无法被判定为上次安装中断
  activeInstallPromise = _installEmbed(onProgress).finally(() => {
    activeInstallPromise = null;
  });
  return activeInstallPromise;
}

async function _installEmbed(onProgress: (msg: string, percent?: number) => void): Promise<void> {
  installAbortFlag = false;
  const model = activeModel();
  const startedAt = Date.now();
  /** 进入终态（installed / failed）后置 true：终态写盘优先级最高，report 不许再把它改回 installing */
  let stateFinished = false;
  /**
   * 上报进度的同时写盘。
   * /status 只读状态文件，如果进度只喂给前端回调不落盘，安装期间查状态永远只能看到
   * 「开始安装 ...」那一句，用户无法判断是卡住了还是在装（本次就是被这个坑到）。
   */
  const report = (msg: string, percent?: number): void => {
    onProgress(msg, percent);
    if (stateFinished) return;
    void writeState({ status: "installing", startedAt, message: msg, progressPercent: percent }).catch(() => {
      /* 进度写盘失败不影响安装本身，下次进度会再写一遍 */
    });
  };
  await writeState({ status: "installing", startedAt, message: `开始安装 ${model.label}...`, progressPercent: 0 });
  report(`开始安装 ${model.label}...`, 0);

  try {
    // 步骤 1: 准备专用 venv（不要装进系统 Python：conda base / 受保护目录会因权限失败）
    const venvOk = await ensureEmbedVenv((msg, percent) => report(msg, percent));
    if (installAbortFlag) throw new Error("INSTALL_ABORTED");
    if (!venvOk) throw new Error(`创建/准备向量模型 venv 失败：${embedVenvDir()}`);

    // 步骤 2: venv 里检查 sentence-transformers，缺失则安装
    report("检查 sentence-transformers...", 30);
    const stOk = await runPythonAsync(
      ["-c", "from sentence_transformers import SentenceTransformer; print('ok')"],
      TIMEOUT_DEP_CHECK_MS,
    );
    if (installAbortFlag) throw new Error("INSTALL_ABORTED");

    if (!stOk) {
      report("正在安装 sentence-transformers（含 torch，首次约数百 MB）...", 35);
      // venv 内不需要 --break-system-packages；仍保留一次不带参数的严格形态，
      // 便于在 Debian/Ubuntu 这类把 venv 也当「外部管理」的镜像里兜底。
      const pipBase = await getPipCmd();
      let pipOk = await runCommandAsync(
        pipBase,
        ["-m", "pip", "install", "sentence-transformers", "--quiet"],
        1800000,
        onProgress,
      );
      if (!pipOk) {
        pipOk = await runCommandAsync(
          pipBase,
          ["-m", "pip", "install", "sentence-transformers", "--quiet", "--break-system-packages"],
          1800000,
          onProgress,
        );
      }
      if (!pipOk) throw new Error("pip install sentence-transformers 失败（详见后端日志）");
      // 装完再验证一次，避免 pip 报成功但 import 失败
      const verifyOk = await runPythonAsync(
        ["-c", "from sentence_transformers import SentenceTransformer; print('ok')"],
        TIMEOUT_DEP_CHECK_MS,
      );
      if (!verifyOk) throw new Error("sentence-transformers 已安装但 import 失败，请检查 Python 环境");
    }
    report("sentence-transformers 已就绪", 40);

    // 步骤 3: 下载当前生效的本地向量模型
    await fsp.mkdir(modelsDir(), { recursive: true });
    report(`正在下载 ${model.label} 模型（${model.note}）...`, 50);

    // 国内网络优先走 hf-mirror 镜像（env/.env.local 已有 HF_ENDPOINT 配置）
    const hfEndpoint = String(process.env.HF_ENDPOINT || "https://hf-mirror.com").trim() || "https://hf-mirror.com";
    const dlScript = `
import os
import sys
if not os.environ.get("HF_ENDPOINT"):
    os.environ["HF_ENDPOINT"] = "${hfEndpoint}"
from huggingface_hub import snapshot_download

dest = r"${modelsDir().replace(/\\/g, "\\\\")}"
os.makedirs(dest, exist_ok=True)

try:
    snapshot_download(
        repo_id="${activeModel().name}",
        local_dir=dest,
        local_dir_use_symlinks=False,
        allow_patterns=["*"],
    )
    print("DOWNLOAD_OK")
except Exception as e:
    print(f"DOWNLOAD_ERROR: {e}", file=sys.stderr)
    sys.exit(1)
`;
    const dlScriptPath = path.join(embedRoot(), "_download.py");
    await fsp.writeFile(dlScriptPath, dlScript, "utf8");

    const dlOk = await runPythonAsync([dlScriptPath], 600000);
    if (installAbortFlag) throw new Error("INSTALL_ABORTED");
    if (!dlOk) {
      // 降级：用镜像源（HF_ENDPOINT）重试
      report("主源下载失败，尝试镜像...", 60);
      const altScript = dlScript.replace(
        'local_dir=dest,',
        `cache_dir=dest,`,
      );
      await fsp.writeFile(dlScriptPath, altScript, "utf8");
      const altOk = await runPythonAsync([dlScriptPath], 600000);
      if (!altOk) throw new Error("模型下载失败，请检查网络或手动放置模型到 " + modelsDir());
    }
    report("模型下载完成", 80);

    // 验证模型
    const modelDir = await findModelDir();
    if (!modelDir) {
      throw new Error("模型文件未找到，下载可能不完整");
    }

    await writeState({ status: "installed", version: model.name, message: `${model.label} 安装完成` });
    stateFinished = true;
    report(`安装完成！${model.label} 已就绪`, 100);
    dlog("[m3e-small] 安装完成，模型目录:", modelDir);
  } catch (err) {
    const msg = (err as Error).message;
    await writeState({ status: "failed", lastError: msg, message: "安装失败" });
    stateFinished = true;
    console.error("[m3e-small] 安装失败:", msg);
    throw err;
  } finally {
    activeInstallPromise = null;
  }
}

/** 异步执行 python 命令（带超时），返回 exit code 是否为 0 */
async function runPythonAsync(args: string[], timeoutMs: number): Promise<boolean> {
  return runCommandAsync(await getPythonCmd(), args, timeoutMs);
}

/** 异步执行命令，收集 stdout/stderr 到日志，timeout 超时则 kill。 */
function runCommandAsync(
  cmd: string,
  args: string[],
  timeoutMs: number,
  onProgress?: (msg: string) => void,
): Promise<boolean> {
  return new Promise((resolve) => {
    let proc: ChildProcess;
    try {
      proc = spawn(cmd, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (e) {
      console.error(`[m3e-small] 无法启动命令 ${cmd}:`, (e as Error).message);
      resolve(false);
      return;
    }

    let stderrBuf = "";
    let killed = false;

    proc.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (onProgress) onProgress(text.trim().slice(-200));
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrBuf += text;
      if (onProgress) onProgress(text.trim().slice(-200));
    });

    const timer = setTimeout(() => {
      killed = true;
      try { proc.kill(); } catch { /* ignore */ }
      console.error(`[m3e-small] 命令超时 ${cmd}（${timeoutMs}ms）`);
    }, timeoutMs);

    proc.on("error", (err) => {
      clearTimeout(timer);
      console.error(`[m3e-small] 命令错误 ${cmd}: ${err.message}`);
      resolve(false);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (killed) { resolve(false); return; }
      if (code === 0) { resolve(true); }
      else {
        console.error(`[m3e-small] 命令退出码 ${code}（${cmd}）: ${stderrBuf.slice(-500)}`);
        resolve(false);
      }
    });
  });
}

/** 卸载模型（释放内存） */
export async function unloadEmbed(): Promise<void> {
  if (pythonProc) {
    pythonProc.kill();
    pythonProc = null;
  }
  embeddingReady = false;
  exemplarVectors = null;
  dlog("[m3e-small] 模型已卸载");
}

/** 是否启用"程序启动时自动加载本地向量模型" */
export function isEmbedBootEnabled(): boolean {
  return String(process.env.LOCAL_EMBED_MODEL_RUN_START || "").trim().toLowerCase() === "true";
}

/** 程序启动时自动加载 */
export async function startEmbedOnBoot(): Promise<void> {
  const status = await getEmbedInstallStatus();
  if (!status.installed) {
    console.log("[m3e-small][boot] 未安装，跳过");
    return;
  }
  console.log("[m3e-small][boot] 启动预热...");
  try {
    await ensureExemplarVectors();
    console.log("[m3e-small][boot] 预热完成，向量引擎就绪");
  } catch (err) {
    console.warn("[m3e-small][boot] 预热失败:", (err as Error).message);
  }
}
