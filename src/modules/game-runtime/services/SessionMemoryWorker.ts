import {
  getGameDb,
  normalizeChapterOutput,
  normalizeRolePair,
  normalizeSessionState,
  nowTs,
  parseJsonSafe,
  toJsonText,
} from "@/lib/gameEngine";
import { refreshStoryMemoryBestEffort } from "@/modules/game-runtime/engines/NarrativeOrchestrator";
import { loadPublishedChapter, loadPublishedWorld } from "@/modules/game-runtime/services/publishedRuntime";

type JsonRecord = Record<string, any>;

const POLL_INTERVAL_MS = 30_000;
const RETRY_INTERVAL_MS = 60_000;
const ACTIVE_STATUSES = ["active", "chapter_completed"];

let workerTimer: ReturnType<typeof setInterval> | null = null;
let workerRunning = false;
let currentPollInterval = POLL_INTERVAL_MS;
let lastPollSuccess = true;

function asRecord(input: unknown): JsonRecord {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  return { ...(input as JsonRecord) };
}

function buildRecentMessages(rows: any[]) {
  return rows
    .slice()
    .reverse()
    .map((item: any) => ({
      role: String(item.role || ""),
      roleType: String(item.roleType || ""),
      eventType: String(item.eventType || ""),
      content: String(item.content || ""),
      createTime: Number(item.createTime || 0),
    }));
}

async function loadWorldForSession(db: any, worldId: number, userId: number, worldPublishId?: number) {
  // 方向2：优先读发布表快照（与 runtime 一致）；无 worldPublishId 回退草稿（兼容旧 session）。
  if (Number.isFinite(worldPublishId) && worldPublishId && worldPublishId > 0) {
    const published = await loadPublishedWorld(worldId, db);
    if (published) {
      return { world: published, ownerUserId: 0 };
    }
  }
  let world = await db("t_storyWorld as w")
    .leftJoin("t_project as p", "w.projectId", "p.id")
    .where("w.id", worldId)
    .select("w.*", "p.userId as ownerUserId")
    .first();
  if (!world) return null;
  return {
    world,
    ownerUserId: Number(world.ownerUserId || 0),
  };
}

/**
 * ★ 只回写 memoryWorker 字段（2026-12-20 修「小游戏插件态被整行回滚」竞态）：
 *
 * processSessionMemory 在 LLM 调用（秒级~分钟级）**之前**读的 row 是旧快照；
 * 窗口期内 PluginTickCore（tick / sys_* 动作）可能已把更新的 stateJson 落行。
 * 旧实现把旧 state 整行写回并 bump updateTime → 两层破坏：
 *   ① 小游戏插件态（miniGame.session 下 entry.js 的内存权威字段，如实体图库
 *      spriteGallery、副本进度）被整体回滚；
 *   ② updateTime 变更让 tick 影子缓存判定「外部写入」→ 从这份过期行重建影子，
 *      内存权威态被丢弃 → 后续落库再把过期态固化。
 *   （实测 2026-12-20：sys_sprite_generate 刚生成的图库条目在 LLM 窗口后消失。）
 *
 * 修法：写前重读行 → 只把 memoryWorker 合并进**新鲜** stateJson → 带 updateTime
 * 条件的守门 UPDATE → 写后校验；没命中（期间又有写入者）则重读重试（≤3 次）。
 * LLM 结果已在手，无需重跑；竞态窗口从「LLM 全程」缩到「读-写毫秒级」。
 */
export async function writeMemoryWorkerOnly(db: any, sessionId: string, memoryWorker: JsonRecord): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await db("t_gameSession").where({ sessionId }).first();
    if (!cur) return;
    const freshState = parseJsonSafe<JsonRecord>(cur.stateJson, {} as JsonRecord);
    // 行内容解析不出对象 → 不动它（宁可丢本次记忆进度，也不冒整行覆盖风险）
    if (!freshState || typeof freshState !== "object" || Array.isArray(freshState) || !Object.keys(freshState).length) return;
    freshState.memoryWorker = memoryWorker;
    const touched = nowTs();
    await db("t_gameSession")
      .where({ sessionId, updateTime: Number(cur.updateTime || 0) })
      .update({ stateJson: toJsonText(freshState, {}), updateTime: touched });
    // 写后校验（不依赖各驱动 update() 返回值语义）：updateTime 是我们写的 → 命中完成
    const after = await db("t_gameSession").where({ sessionId }).first();
    if (after && Number(after.updateTime || 0) === touched) return;
  }
}

async function processSessionMemory(row: any) {
  const db = getGameDb();
  const sessionId = String(row?.sessionId || "").trim();
  if (!sessionId) return;

  const sessionUserId = Number(row?.userId || 0);
  const worldId = Number(row?.worldId || 0);
  if (!Number.isFinite(sessionUserId) || sessionUserId <= 0 || !Number.isFinite(worldId) || worldId <= 0) {
    return;
  }

  const worldResult = await loadWorldForSession(db, worldId, sessionUserId, Number(row?.worldPublishId || 0));
  if (!worldResult?.world) return;

  const rolePair = normalizeRolePair(worldResult.world.playerRole, worldResult.world.narratorRole);
  const provisionalChapterId = Number(row.chapterId || 0) || null;
  const state = normalizeSessionState(
    row.stateJson,
    worldId,
    provisionalChapterId,
    rolePair,
    worldResult.world,
  );
  const chapterId = Number(state.chapterId || provisionalChapterId || 0) || null;
  if (!chapterId) return;

  // 方向2：runtime 读发布章节快照；无 worldPublishId 回退草稿（兼容旧 session）。
  const worldPublishId = Number(row?.worldPublishId || 0);
  const chapter = worldPublishId > 0
    ? await loadPublishedChapter(worldPublishId, chapterId, db)
    : normalizeChapterOutput(await db("t_storyChapter").where({ id: chapterId }).first());
  if (!chapter) return;

  const rawRecentMessages = await db("t_sessionMessage")
    .where({ sessionId })
    .orderBy("id", "desc")
    .limit(20);
  if (!rawRecentMessages.length) return;

  const latestMessage = rawRecentMessages[0];
  const latestMessageId = Number(latestMessage?.id || 0);
  const latestMessageTime = Number(latestMessage?.createTime || 0);
  const workerState = asRecord(state.memoryWorker);
  const lastProcessedMessageId = Number(workerState.lastProcessedMessageId || 0);
  if (latestMessageId > 0 && latestMessageId <= lastProcessedMessageId) {
    return;
  }

  const recentMessages = buildRecentMessages(rawRecentMessages);
  try {
    const memory = await refreshStoryMemoryBestEffort({
      userId: worldResult.ownerUserId > 0 ? worldResult.ownerUserId : sessionUserId,
      world: worldResult.world,
      chapter,
      state,
      recentMessages,
    });

    // ★ t_role_memory 的写入由 refreshStoryMemoryBestEffort 内部统一负责
    //   （NarrativeOrchestrator.scheduleRoleMemoryPersist），这里不重复写。

    // ★ 2026-12-20：不再整行回写旧 state（见 writeMemoryWorkerOnly 注释）——
    //   只把 memoryWorker 字段合并进行内**新鲜** state。
    await writeMemoryWorkerOnly(db, sessionId, {
      ...workerState,
      lastProcessedMessageId: latestMessageId,
      lastProcessedMessageCreateTime: latestMessageTime,
      lastRunTime: nowTs(),
      lastError: "",
      lastResultSummary: String(memory?.summary || "").trim(),
    });
  } catch (err) {
    await writeMemoryWorkerOnly(db, sessionId, {
      ...workerState,
      lastProcessedMessageId,
      lastProcessedMessageCreateTime: Number(workerState.lastProcessedMessageCreateTime || 0),
      lastRunTime: nowTs(),
      lastError: (err as any)?.message || String(err),
    });
  }
}

async function pollSessionMemory() {
  if (workerRunning) return;
  workerRunning = true;
  try {
    const db = getGameDb();
    const rows = await db("t_gameSession")
      .whereIn("status", ACTIVE_STATUSES)
      .orderBy("updateTime", "desc")
      .limit(48);
    for (const row of rows) {
      await processSessionMemory(row);
    }
    if (!lastPollSuccess) {
      console.log("[session-memory-worker] poll recovered");
    }
    lastPollSuccess = true;
    if (currentPollInterval !== POLL_INTERVAL_MS) {
      currentPollInterval = POLL_INTERVAL_MS;
      restartWorkerTimer();
    }
  } catch (err) {
    if (lastPollSuccess) {
      console.warn("[session-memory-worker] poll failed (will retry slower)", {
        message: (err as any)?.message || String(err),
      });
    }
    lastPollSuccess = false;
    if (currentPollInterval < RETRY_INTERVAL_MS) {
      currentPollInterval = RETRY_INTERVAL_MS;
      restartWorkerTimer();
    }
  } finally {
    workerRunning = false;
  }
}

function restartWorkerTimer() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
  workerTimer = setInterval(() => {
    void pollSessionMemory();
  }, currentPollInterval);
}

export function startSessionMemoryWorker() {
  if (workerTimer) return;
  currentPollInterval = POLL_INTERVAL_MS;
  lastPollSuccess = true;
  restartWorkerTimer();
  void pollSessionMemory();
}

export function stopSessionMemoryWorker() {
  if (!workerTimer) return;
  clearInterval(workerTimer);
  workerTimer = null;
}
