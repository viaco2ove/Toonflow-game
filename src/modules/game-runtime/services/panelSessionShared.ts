/**
 * 事件链 v2 —— 面板只读接口的公共会话态加载器。
 *
 * 背景：
 * - 事件链 v2 把「事件 / 章节 / 编排 / 记忆」四块后台黑盒数据拆成独立只读接口，
 *   让前端可以单独按需拉取，不必每次都拉整个 storyInfo。
 * - 三个接口都只是"读 state → 组装视图"，不触发 AI、不写 state，
 *   因此可以安全地被前端并发调用，不会与主链抢写。
 */
import {
  getGameDb,
  normalizeChapterOutput,
  normalizeRolePair,
  normalizeSessionState,
} from "@/lib/gameEngine";
import {
  loadPublishedChapter,
  loadPublishedWorld,
} from "@/modules/game-runtime/services/publishedRuntime";

/**
 * 面板接口加载出来的会话上下文。
 */
export interface PanelSessionContext {
  sessionId: string;
  userId: number;
  state: Record<string, any>;
  chapter: any;
  world: any;
  sessionStatus: string;
}

/**
 * 按 sessionId 加载面板所需的会话上下文（state + 章节 + 世界）。
 *
 * 作用：
 * - 三个面板只读接口共用同一份加载逻辑，避免各写一遍导致口径不一致；
 * - 这里刻意不做写操作，只读 DB 里的 stateJson，避免与主链并发时互相覆盖。
 *
 * @param sessionId 会话 ID
 * @param userId 当前登录用户 ID（用于归属校验）
 * @returns 加载结果；会话不存在或无权访问时返回 null
 */
export async function loadPanelSessionContext(
  sessionId: string,
  userId: number,
): Promise<PanelSessionContext | null> {
  const db = getGameDb();
  const sessionRow = await db("t_gameSession").where({ sessionId }).first();
  if (!sessionRow) return null;
  // 归属校验：非管理员只能读自己的会话
  if (userId > 0 && Number(sessionRow.userId || 0) !== userId) return null;

  const worldId = Number(sessionRow.worldId || 0);
  const worldPublishId = Number(sessionRow.worldPublishId || 0);
  // 方向2：优先读发布表快照；无 worldPublishId 回退草稿（兼容旧 session）
  let world: any = worldPublishId > 0 ? await loadPublishedWorld(worldPublishId, db) : null;
  if (!world) {
    world = await db("t_storyWorld as w")
      .leftJoin("t_project as p", "w.projectId", "p.id")
      .where("w.id", worldId)
      .select("w.*", "p.userId as ownerUserId")
      .first();
  }
  const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
  const state = normalizeSessionState(
    sessionRow.stateJson,
    worldId,
    Number(sessionRow.chapterId || 0) || null,
    rolePair,
    world,
  );
  // pendingChapterId 优先：切章两段式期间，面板要显示"下一章"的视角
  const effectiveChapterId = state.pendingChapterId
    ? Number(state.pendingChapterId)
    : Number(state.chapterId || sessionRow.chapterId || 0);
  const chapter = effectiveChapterId > 0
    ? (worldPublishId > 0
      ? await loadPublishedChapter(worldPublishId, effectiveChapterId, db)
      : normalizeChapterOutput(await db("t_storyChapter").where({ id: effectiveChapterId }).first()))
    : null;

  return {
    sessionId,
    userId,
    state,
    chapter,
    world,
    sessionStatus: String(sessionRow.status || "active").trim() || "active",
  };
}
