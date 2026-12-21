import "./env";
import "./logger";
import "./err";
import express, { Request, Response, NextFunction } from "express";
import expressWs from "express-ws";
import logger from "morgan";
import cors from "cors";
import compression from "compression";
import buildRoute from "@/core";
import fs from "fs";
import u from "@/utils";
import jwt from "jsonwebtoken";
import { getUploadRootDir } from "@/lib/runtimePaths";
import { runWithRequestContext } from "@/lib/requestContext";
import { jsonGzipMiddleware } from "@/middleware/jsonGzip";
import { enforceResourceIsolation } from "@/middleware/resourceIsolation";
import { startSessionMemoryWorker, stopSessionMemoryWorker } from "@/modules/game-runtime/services/SessionMemoryWorker";
import { syncBundledVoicePresetSeeds } from "@/lib/voicePresetSeeds";
import { dbBootstrapReady } from "@/utils/db";
import { DebugLogUtil } from "@/utils/debugLogUtil";
import { startMossTtsServe, isMossTtsServeEnabled, stopMossTtsServe } from "@/lib/localMossTts";
import { startQwen060OnBoot, isQwen060BootEnabled } from "@/lib/localQwen060";
import { startEmbedOnBoot, isEmbedBootEnabled } from "@/lib/localEmbed";

function ensureNoProxyForLocalhost() {
  const localHosts = ["127.0.0.1", "localhost", "::1"];
  const split = (v: string) =>
    v
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);

  const merged = new Set<string>([...split(process.env.NO_PROXY || ""), ...split(process.env.no_proxy || "")]);
  let changed = false;
  for (const host of localHosts) {
    if (!merged.has(host)) {
      merged.add(host);
      changed = true;
    }
  }
  if (changed || !process.env.NO_PROXY || !process.env.no_proxy) {
    const value = Array.from(merged).join(",");
    process.env.NO_PROXY = value;
    process.env.no_proxy = value;
  }
}

ensureNoProxyForLocalhost();

const app = express();
let server: ReturnType<typeof app.listen> | null = null;

export default async function startServe(randomPort: Boolean = false) {
  if (["dev", "local"].includes((process.env.NODE_ENV || "").toLowerCase())) await buildRoute();

  // ★ v3.1（2026-11-14）：开启 WS permessage-deflate——插件实时通道（/plugin/realtime）
  //   的 state 推送为 JSON 文本（12~50KB/帧），deflate 压缩率 ~80%；threshold 2KB 以下不压。
  //   ARM 盒 CPU 考量：zlib level 3（12KB JSON < 3ms）；如压测吃紧可整体关掉 perMessageDeflate。
  expressWs(app, undefined, {
    wsOptions: {
      perMessageDeflate: {
        threshold: 2048,
        zlibDeflateOptions: { level: 3 },
      },
    },
  } as any);

  app.use(logger("dev"));
  app.use(cors({ origin: "*" }));
  // ★ 响应 gzip 压缩（2026-11-14，修局域网/弱网下 tick 全量 state 打满带宽 →
  //   技能点击排队超时）：JSON state 压缩率 ~70-90%，map_visual 大包 9.2MB → ~2-3MB。
  //   流式响应（NDJSON / event-stream）必须跳过——compression 会缓冲破坏流语义。
  app.use(
    compression({
      filter: (req, res) => {
        const ct = String(res.getHeader("Content-Type") || "");
        if (/event-stream|ndjson|octet-stream/i.test(ct)) return false;
        // 分块流式响应不压
        if (res.getHeader("Transfer-Encoding") === "chunked" && req.path.includes("stream")) return false;
        return compression.filter(req, res);
      },
      threshold: 1024,
    }),
  );
  // JSON 请求体上限可通过 JSON_BODY_LIMIT 配置（默认 100mb）；
  // 显式声明 inflate: true 允许 body-parser 自动解压 gzip/deflate 请求体
  // （配合客户端 Content-Encoding: gzip）；注意该项默认为 true，
  // 与 inflate: false 时对压缩体直接回 415 的行为不同。limit 作用于解压后的字节数。
  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || "100mb", inflate: true }));
  app.use(express.urlencoded({ extended: true, limit: "100mb" }));
  app.use(jsonGzipMiddleware);

  const rootDir = getUploadRootDir();

  // 确保 uploads 目录存在
  if (!fs.existsSync(rootDir)) {
    fs.mkdirSync(rootDir, { recursive: true });
  }
  console.log("Upload dir:", rootDir);
  // 先完成 SQLite 初始化和建表，再启动依赖数据库的后台 worker 与 HTTP 服务。
  await dbBootstrapReady;
  const syncedVoicePresetSeeds = await syncBundledVoicePresetSeeds();
  if (syncedVoicePresetSeeds > 0) {
    console.log(`[voice] synced bundled preset seeds: ${syncedVoicePresetSeeds}`);
  }
  // 调试回溯需要跨热更新/重启保留临时文件，这里不再启动即清空。

  startSessionMemoryWorker();

  // MOSS-TTS-Nano：程序启动时尝试一次启动 serve，启动失败则回退到 CLI，后续不再重试
  if (isMossTtsServeEnabled()) {
    startMossTtsServe()
      .then(() => {
        console.log("[MOSS-TTS-Nano] 常驻服务已启动");
      })
      .catch((err) => {
        console.log("[MOSS-TTS-Nano] serve 启动失败，后续将使用 CLI 模式:", err instanceof Error ? err.message : String(err));
      });
  }

  // 本地大模型 Qwen3-0.6B：程序启动时自动安装并预热（LOCAL_CHAT_MODEL_RUN_START=true）
  if (isQwen060BootEnabled()) {
    console.log("[qwen3-0.6b] LOCAL_CHAT_MODEL_RUN_START=true，启动自动安装/加载流程");
    void startQwen060OnBoot();
  }

  // 本地向量模型 m3e-small：程序启动时预热（LOCAL_EMBED_MODEL_RUN_START=true）
  if (isEmbedBootEnabled()) {
    console.log("[m3e-small] LOCAL_EMBED_MODEL_RUN_START=true，启动预热流程");
    void startEmbedOnBoot();
  }

  app.use(express.static(rootDir));

  app.use(async (req, res, next) => {
    // 白名单路径：/other/* 全部放行（这些接口本身就不需要 token）
    // ★ 2026-12-21：原来**每个请求**都打一行（一天 17,119 行 / 1.4MB），生产 LOG_LEVEL=INFO 也照打。
    //   只保留「命中白名单」这个有诊断价值的场景，并按 DEBUG 开关输出。
    if (req.path.startsWith("/other/")) {
      if (DebugLogUtil.isDebugLogEnabled()) {
        console.debug("[auth-debug] 白名单放行:", req.method, req.path);
      }
      return next();
    }

    // 从 header 或 query 参数获取 token
    const rawToken = req.headers.authorization || (req.query.token as string) || "";
    const token = String(rawToken || "").replace("Bearer ", "").trim();
    if (!token) return res.status(401).send({ message: "未提供token" });

    try {
      const decodedPayload = jwt.decode(token) as any;
      const tokenUserId = Number(decodedPayload?.id);
      if (!Number.isFinite(tokenUserId) || tokenUserId <= 0) {
        return res.status(401).send({ message: "无效的token" });
      }

      const setting = await u.db("t_setting").where("userId", tokenUserId).select("tokenKey").first();
      const tokenKey = String(setting?.tokenKey || "").trim();
      if (!tokenKey) {
        return res.status(401).send({ message: "无效的token" });
      }

      const verified = jwt.verify(token, tokenKey);
      (req as any).user = verified;
      return runWithRequestContext({ userId: tokenUserId }, () => next());
    } catch (err) {
      return res.status(401).send({ message: "无效的token" });
    }
  });
   console.log("服务已启动", new Date());
  //Express 中间件/路由的执行顺序：Express 是按 app.use / app.get / app.post 的注册顺序依次匹配请求的，一旦某个 handler return res.status(...) 后面的就不跑了。
  // 版本号接口必须在所有中间件之前注册（包括 enforceResourceIsolation）,避免401 问题
  app.get("/other/version", (_req, res) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require("../package.json") as { version?: string };
    res.json({ version: pkg.version || "" });
  });

  app.use(enforceResourceIsolation);

  const router = await import("@/router");
  await router.default(app);

  // 404 处理
  app.use((_, res, next: NextFunction) => {
    return res.status(404).send({ message: "Not Found" });
  });

  // 错误处理
  app.use((err: any, _: Request, res: Response, __: NextFunction) => {
    res.locals.message = err?.message;
    res.locals.error = err;
    console.error(err);

    // 防止 double-send：若响应头已发出（比如路由里已 res.send() 后异常泄漏到这里），直接跳过。
    if (res.headersSent) return;

    // ★ M1-9（2026-11-12，网络通信机制 v3）：MCP endpoint 的请求体 JSON 语法错误
    //   在 app 级 express.json 就抛出（到不了路由内），这里按协议要求回 JSON-RPC -32700。
    if (_.path === "/plugin/mcp" && err?.type === "entity.parse.failed") {
      return res.status(400).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "请求体不是合法 JSON（parse error）" },
      });
    }

    const status = err?.status || err?.statusCode || 500;
    // Express will serialize native Error objects to `{}`; return a stable JSON payload instead.
    if (err instanceof Error) {
      return res.status(status).send({
        message: err.message || "Internal Server Error",
        name: err.name,
        ...(["dev", "local"].includes((process.env.NODE_ENV || "").toLowerCase()) ? { stack: err.stack } : {}),
      });
    }
    if (typeof err === "string") return res.status(status).send({ message: err });
    return res.status(status).send(err);
  });

  const configuredPort = Number.parseInt((process.env.PORT || "").trim(), 10);
  const port = randomPort ? 0 : Number.isFinite(configuredPort) ? configuredPort : 60002;
  return await new Promise((resolve, reject) => {
    server = app.listen(port, async (v) => {
      const address = server?.address();
      const realPort = typeof address === "string" ? address : address?.port;
      console.log(`[server] started at http://localhost:${realPort}`);
      resolve(realPort);
    });
  });
}

// 支持await关闭
export function closeServe(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (server) {
      server.close((err?: Error) => {
        if (err) return reject(err);
        stopSessionMemoryWorker();
        console.log("[server] closed");
        resolve();
      });
    } else {
      resolve();
    }
  });
}

// 进程退出不再删除调试回溯文件，避免热更新/重启后回溯点全部丢失。
function onProcessExit() {
  try { stopMossTtsServe(); } catch { /* ignore */ }
  try { stopSessionMemoryWorker(); } catch { /* ignore */ }
}
process.on("exit", onProcessExit);
process.on("SIGINT", () => { onProcessExit(); process.exit(0); });
process.on("SIGTERM", () => { onProcessExit(); process.exit(0); });

const isElectron = typeof process.versions?.electron !== "undefined";
if (!isElectron) startServe();
