import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import { error, success } from "@/lib/responseFormat";
import { getGameDb } from "@/lib/gameEngine";
import { getEmbeddingProvider } from "@/lib/embedding";

const router = express.Router();

/**
 * 角色记忆「重新向量化」任务。
 *
 * 用途：
 * - mode="missing"：只补 vec 为空的行（老数据 backfill，模型没变时用）；
 * - mode="all"：全量重算。★ 换了向量模型【必须】全量重算 ——
 *   不同模型的向量空间不通用，旧向量和新 query 向量算余弦毫无意义。
 *
 * 为什么是后台任务：全量重算要按批跑 Python 推理，几千行可能几十秒到几分钟，
 * 同步等会直接把 HTTP 请求挂到超时。
 *
 * 鉴权：只要求已登录（表里没有 userId 维度，按 storyId 归属到具体故事）。
 */

/** 每批编码的文本条数（太大一次推理内存峰值高，太小 Python 往返次数多） */
const BATCH_SIZE = 32;

/** 同一时刻只允许一个任务，避免两个任务互相覆盖 vec */
interface BackfillJobState {
  running: boolean;
  mode: "missing" | "all";
  storyId: string | null;
  total: number;
  done: number;
  failed: number;
  provider: string;
  dim: number;
  startedAt: number;
  finishedAt: number | null;
  lastError: string | null;
}

let job: BackfillJobState | null = null;

/** 把 provider 异常/维度异常转成可读信息，前端直接展示 */
function toReadableError(err: unknown): string {
  return (err as any)?.message || String(err);
}

router.post("/", validateFields({
  mode: z.enum(["missing", "all"]),
  storyId: z.union([z.string(), z.number()]).optional(),
}), async (req: any, res: any) => {
  try {
    const currentUserId = Number(req?.user?.id || 0);
    if (!Number.isFinite(currentUserId) || currentUserId <= 0) {
      return res.status(401).send(error("用户未登录"));
    }
    if (job?.running) {
      return res.status(409).send(error("已有重新向量化任务在跑，请等它结束"));
    }

    const mode = req.body.mode as "missing" | "all";
    const storyId = req.body.storyId != null ? String(req.body.storyId).trim() : "";

    // 先确认向量模型可用：不可用就直接报错，不要起一个注定失败的后台任务
    const provider = await getEmbeddingProvider(currentUserId);

    const db = getGameDb();
    const countQuery = db("t_role_memory");
    if (storyId) countQuery.where("storyId", storyId);
    if (mode === "missing") countQuery.whereNull("vec");
    const total = Number(await countQuery.count("id as c").first().then((r: any) => r?.c || 0));

    job = {
      running: true,
      mode,
      storyId: storyId || null,
      total,
      done: 0,
      failed: 0,
      provider: provider.name,
      dim: provider.dim,
      startedAt: Date.now(),
      finishedAt: null,
      lastError: null,
    };

    // 后台跑，不阻塞 HTTP 响应
    void runBackfill(provider, mode, storyId);

    res.send(success({
      started: true,
      mode,
      storyId: storyId || null,
      total,
      provider: provider.name,
      dim: provider.dim,
    }));
  } catch (err) {
    res.status(500).send(error(toReadableError(err)));
  }
});

router.post("/status", async (_req: any, res: any) => {
  res.send(success(job || {
    running: false,
    mode: null,
    storyId: null,
    total: 0,
    done: 0,
    failed: 0,
    provider: "",
    dim: 0,
    startedAt: 0,
    finishedAt: null,
    lastError: null,
  }));
});

/**
 * 后台执行重新向量化。
 *
 * 流程：按 id 升序分页拉取待处理行 → 每批 provider.encode → 逐行 update vec。
 * 任何一批失败只记 failed + lastError，继续下一批（不能因为一行失败就整任务中断）。
 */
async function runBackfill(
  provider: { name: string; dim: number; encode(texts: string[]): Promise<number[][]> },
  mode: "missing" | "all",
  storyId: string,
): Promise<void> {
  const current = job;
  if (!current) return;
  const db = getGameDb();
  try {
    let lastId = 0;
    for (;;) {
      const query = db("t_role_memory")
        .where("id", ">", lastId)
        .orderBy("id", "asc")
        .limit(BATCH_SIZE)
        .select("id", "content", "vec");
      if (storyId) query.where("storyId", storyId);
      if (mode === "missing") query.whereNull("vec");
      const rows: Array<{ id: number; content: string }> = await query;
      if (!rows.length) break;
      lastId = Number(rows[rows.length - 1].id);

      const texts = rows.map((r) => String(r.content || ""));
      try {
        const vectors = await provider.encode(texts);
        for (let i = 0; i < rows.length; i++) {
          const vec = vectors[i];
          if (!vec || vec.length !== provider.dim) {
            current.failed += 1;
            continue;
          }
          const buf = Buffer.alloc(provider.dim * 4);
          for (let k = 0; k < provider.dim; k++) {
            buf.writeFloatLE(vec[k], k * 4);
          }
          await db("t_role_memory").where({ id: rows[i].id }).update({ vec: buf });
          current.done += 1;
        }
      } catch (err) {
        // 整批失败：记数 + 记原因，继续下一批
        current.failed += rows.length;
        current.lastError = toReadableError(err);
        console.warn("[role-memory][backfill] batch failed:", current.lastError);
      }
    }
  } catch (err) {
    current.lastError = toReadableError(err);
    console.warn("[role-memory][backfill] aborted:", current.lastError);
  } finally {
    current.running = false;
    current.finishedAt = Date.now();
    console.log("[role-memory][backfill] finished", JSON.stringify(current));
  }
}

export default router;
