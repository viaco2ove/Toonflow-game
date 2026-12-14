import express from "express";
import { z } from "zod";
import { validateFields } from "@/middleware/middleware";
import { error, success } from "@/lib/responseFormat";
import {
  getGameDb,
  normalizeChapterOutput,
  normalizeRolePair,
  normalizeSessionState,
  normalizeWorldOutput,
  readDefaultRuntimeEventViewState,
  syncRuntimeCurrentEventFromChapterProgress,
} from "@/lib/gameEngine";
import {
  buildEffectiveDebugChapter,
  cacheAndBuildDebugStateSnapshot,
  getPendingDebugChapterId,
  isDebugFreePlotActive,
  loadCachedDebugRuntimeState,
  syncDebugChapterRuntime,
} from "./debugRuntimeShared";
import u from "@/utils";
import {
  buildChapterJudgePanel,
  buildEventChainPanel,
  buildMemoryPanel,
  buildOrchestrationPanel,
} from "@/modules/game-runtime/services/StoryPanelService";
import {
  loadPublishedChapter,
  loadPublishedWorld,
} from "@/modules/game-runtime/services/publishedRuntime";
import {DebugLogUtil} from "@/utils/debugLogUtil";

const router = express.Router();

/**
 * 从 state.vars 读取本轮编排激活的世界书条目。
 *
 * 编排时（applySessionNarrativePlanToState / applyDebugNarrativePlanToState）把
 * plan.activatedWorldBook 写入 state.vars.activatedWorldBook，storyInfo 读取返回前端。
 * 这样 /game/orchestration 响应保持最小（只 role/roleType/motive），世界书激活数据走 storyInfo。
 */
function readActivatedWorldBookFromState(state: Record<string, any>): { title: string; category: string; constant: boolean; content: string }[] {
  const vars = (state && typeof state === "object") ? state.vars : null;
  const list = (vars && typeof vars === "object") ? (vars as Record<string, any>).activatedWorldBook : null;
  if (!Array.isArray(list)) return [];
  return list.map((item: any) => ({
    title: String(item?.title || "").trim(),
    category: String(item?.category || "").trim(),
    constant: Boolean(item?.constant),
    content: String(item?.content || "").trim(),
    sticky: typeof item?.sticky === "number" ? item.sticky : undefined,
  })).filter((item: { title: string; content: string }) => item.title || item.content);
}

/**
 * 读取会话最新消息 id。
 *
 * 用途：
 * - 事件链 v2 的记忆面板用它判断「记忆整理是否落后于最新对话」；
 * - 记忆整理是后台异步的，cursor 的 lastMessageId 小于最新消息 id 时说明还有一轮没整理完。
 *
 * @param sessionId 会话 ID
 * @returns 最新消息 id；无消息或读取失败时返回 0
 */
async function readLatestMessageId(sessionId: string): Promise<number> {
  try {
    const row = await u.db("t_gameMessage")
      .where({ sessionId })
      .orderBy("id", "desc")
      .first("id");
    return Number(row?.id || 0);
  } catch {
    // 读取失败不影响主流程，面板记忆 tab 退化为不显示 pending
    return 0;
  }
}

/**
 * 根据正式会话状态构造结束弹窗标题。
 *
 * 用途：
 * - 正式游玩和二次进入会话时，都统一由服务端给出"是否需要弹窗"的权威结论；
 * - 前端只负责展示，不再自行猜测失败状态对应的提示文案。
 */
function buildSessionEndDialog(status: string): string | null {
  const normalized = String(status || "").trim().toLowerCase();
  if (["failed", "dead", "lose", "loss"].includes(normalized)) return "结束条件失败";
  return null;
}

/**
 * 判断"chapter_completed"是否已是最后一章完成。
 * 如果是最后一章，弹框提示"已完结"而非默默切章。
 */
async function isLastChapterCompleted(status: string, worldId: number, chapter: any): Promise<boolean> {
  if (String(status || "").trim().toLowerCase() !== "chapter_completed") return false;
  if (!chapter || !worldId) return false;
  // 按 sort 升序找比当前章节更大的章节
  const db = getGameDb();
  const nextChapter = await db("t_storyChapter")
    .where("worldId", worldId)
    .where("sort", ">", Number(chapter.sort || 0))
    .orderBy("sort", "asc")
    .first();
  return !nextChapter;
}

/**
 * 根据正式会话状态构造结束弹窗详情。
 *
 * 用途：
 * - 让"章节失败"在首次失败和再次进入会话时看到相同说明；
 * - 避免前端因为缺少细节，只能显示一句空泛的"当前故事已失败"。
 */
function buildSessionEndDialogDetail(status: string, chapterTitle?: string | null): string {
  const endDialog = buildSessionEndDialog(status);
  if (!endDialog) return "";
  const normalizedChapterTitle = String(chapterTitle || "当前章节").trim() || "当前章节";
  return `章节《${normalizedChapterTitle}》结束条件失败。当前故事已结束，可继续查看当前记录，或返回历史重新开始。`;
}

/**
 * 统一返回故事运行态信息。
 * 该接口专门承载故事设定、当前章节事件和调试锚点等非台词数据，
 * 用来替代 /streamlines和/orchestration 里原先的大杂烩响应。
 */
export default router.post(
  "/",
  validateFields({
    sessionId: z.string().optional().nullable(),
    worldId: z.number().optional().nullable(),
    chapterId: z.number().optional().nullable(),
    state: z.any().optional().nullable(),
  }),
  async (req, res) => {
    try {
      const db = getGameDb();
      const userId = Number((req as any)?.user?.id || 0);
      if (!Number.isFinite(userId) || userId <= 0) {
        return res.status(401).send(error("用户未登录"));
      }

      const sessionId = String(req.body.sessionId || "").trim();
      const worldId = Number(req.body.worldId || 0);
      const chapterId = Number(req.body.chapterId || 0);

      if (sessionId) {
        const sessionRow = await db("t_gameSession").where({ sessionId, userId }).first();
        if (!sessionRow) {
          return res.status(404).send(error("会话不存在"));
        }
        // 方向2：优先读发布表快照；无 worldPublishId 回退草稿（兼容旧 session）。
        const wpId = Number(sessionRow.worldPublishId || 0);
        let world: any = wpId > 0 ? await loadPublishedWorld(wpId, db) : null;
        if (!world) {
          world = await db("t_storyWorld as w")
            .leftJoin("t_project as p", "w.projectId", "p.id")
            .where("w.id", Number(sessionRow.worldId || 0))
            .select("w.*", "p.userId as ownerUserId")
            .first();
        }
        const rolePair = normalizeRolePair(world?.playerRole, world?.narratorRole);
        const activeState = normalizeSessionState(
          sessionRow.stateJson,
          Number(sessionRow.worldId || 0),
          Number(sessionRow.chapterId || 0) || null,
          rolePair,
          world,
        );
        const activeChapterId = Number(activeState.chapterId || sessionRow.chapterId || 0) || null;
        DebugLogUtil.log("story:memory:storyInfo","pendingChapterId检查", {
          sessionId,
          activeChapterId,
          statePendingChapterId: activeState.pendingChapterId,
          sessionRowChapterId: sessionRow.chapterId,
        });
        // ★ 如果有 pendingChapterId，应该用 pendingChapterId 而不是 sessionRow.chapterId
        const effectiveChapterId = activeState.pendingChapterId
          ? Number(activeState.pendingChapterId) || 0
          : Number(activeChapterId || 0);
        DebugLogUtil.log("story:memory:storyInfo","effectiveChapterId计算", {
          sessionId,
          pendingChapterId: activeState.pendingChapterId,
          sessionRowChapterId: sessionRow.chapterId,
          effectiveChapterId,
        });
        const chapter = effectiveChapterId > 0
          ? (wpId > 0
            ? await loadPublishedChapter(wpId, effectiveChapterId, db)
            : normalizeChapterOutput(await db("t_storyChapter").where({ id: effectiveChapterId }).first()))
          : null;
        const sessionStatus = String(sessionRow.status || "active").trim() || "active";
        // storyInfo 是前端故事设定/事件面板的权威来源。
        // 这里必须用章节行数据回填标题，防止旧 state.chapterTitle 残留为别的章节名。
        activeState.chapterId = activeChapterId || 0;
        activeState.chapterTitle = String(chapter?.title || "").trim() || String(activeState.chapterTitle || "").trim();
        // ★ 关键：返回前把 state.currentEvent 同步到"最新且未完成"的事件，
        //   防止前端 / 后端编排师拿到 completed 的旧事件（例如事件 1 被错误显示为 active）。
        DebugLogUtil.log("story:memory:storyInfo","[story:memory:storyInfo] sync_before", JSON.stringify({
          chapterProgress: activeState.chapterProgress,
          currentEventBeforeSync: activeState.currentEvent,
          dynamicEventsSnapshot: (Array.isArray(activeState.dynamicEvents) ? activeState.dynamicEvents : []).map((item: any) => ({
            eventIndex: item.eventIndex,
            status: item.status,
            summaryPreview: String(item.summary || "").slice(0, 50),
          })),
        }));
        syncRuntimeCurrentEventFromChapterProgress(activeState);
        DebugLogUtil.log("story:memory:storyInfo"," sync_after", JSON.stringify({
          currentEventAfterSync: activeState.currentEvent,
        }));
        const eventView = readDefaultRuntimeEventViewState(activeState, chapter);
        console.log("[storyInfo] chapter phases count:", chapter?.runtimeOutline?.phases?.length, "allEventStageProgress:", JSON.stringify(eventView.allEventStageProgress || []).slice(0, 500));
        let sessionEndDialog = buildSessionEndDialog(sessionStatus);
        let endDialogDetail = buildSessionEndDialogDetail(sessionStatus, chapter?.title || activeState.chapterTitle);
        console.log("[storyInfo] endDialog判断", {
          sessionStatus,
          chapterId: activeChapterId,
          chapterTitle: chapter?.title,
          chapterSort: chapter?.sort,
          sessionEndDialog_before: sessionEndDialog,
        });
        // ★ 检测最后一章完成：没有下一章时弹"已完结"提示
        if (!sessionEndDialog && chapter && await isLastChapterCompleted(sessionStatus, Number(sessionRow.worldId || 0), chapter)) {
          sessionEndDialog = "已完结";
          endDialogDetail = `章节《${chapter?.title || activeState.chapterTitle}》完成，故事已完结。可进入自由模式继续游玩，或返回历史重新开始。`;
        }
        console.log("[storyInfo] 最终endDialog", { sessionEndDialog, endDialogDetail });
        // ★ 阶段2 debug:从 state.vars 读取本轮编排激活的世界书条目，供前端"激活的世界书"面板展示。
        //   编排时写入 state，storyInfo 读取返回，避免 /game/orchestration 响应夹带编排过程数据。
        const activatedWorldBook = readActivatedWorldBookFromState(activeState);
        // ★ 事件链 v2：一次性返回四块面板数据（事件 / 章节 / 编排 / 记忆）。
        //   这些数据全部来自 state 的只读推导，不触发 AI、不写 state，
        //   前端可直接用现有 2s 检测器刷新，不需要新增请求。
        const latestMessageId = await readLatestMessageId(sessionRow.sessionId);
        return res.status(200).send(success({
          worldId: Number(sessionRow.worldId || 0),
          status: sessionStatus,
          chapterId: activeChapterId,
          chapterTitle: String(chapter?.title || activeState.chapterTitle || ""),
          state: activeState,
          // 记忆管理器维护的动态全局背景（顶层字段，方便前端快速访问）
          // 优先用 activeState.dynamicWorldGlobalBackground，兼容旧记录回退到 memorySummary
          dynamicGlobalBackground: String(
            (activeState as Record<string, any>)?.dynamicWorldGlobalBackground
            || (activeState as Record<string, any>)?.memorySummary
            || ""
          ).trim(),
          world: normalizeWorldOutput(world),
          chapter: normalizeChapterOutput(chapter),
          currentEventDigest: eventView.currentEventDigest,
          eventDigestWindow: eventView.eventDigestWindow,
          eventDigestWindowText: eventView.eventDigestWindowText,
          allEventStageProgress: eventView.allEventStageProgress,
          endDialog: sessionEndDialog,
          endDialogDetail: endDialogDetail,
          activatedWorldBook,
          // ★ 事件链 v2：面板数据（事件链 / 章节判定 / 角色编排 / 记忆）
          eventChainPanel: buildEventChainPanel(activeState, chapter),
          chapterJudgePanel: buildChapterJudgePanel(activeState, chapter),
          orchestrationPanel: buildOrchestrationPanel(activeState),
          memoryPanel: buildMemoryPanel(activeState, latestMessageId),
          // 小游戏配置：前端根据此配置决定语音等待时间
          // AUDIO_PROXY_MIN_SEC 默认3秒，可通过环境变量配置
          miniGameConfig: {
            audioProxyMinSec: Number(process.env.AUDIO_PROXY_MIN_SEC || 3),
          },
        }));
      }

      if (!worldId) {
        return res.status(400).send(error("worldId 不能为空"));
      }

      const world = await db("t_storyWorld as w")
        .leftJoin("t_project as p", "w.projectId", "p.id")
        .where("w.id", worldId)
        .where("p.userId", userId)
        .select("w.*")
        .first();
      if (!world) {
        return res.status(404).send(error("未找到故事"));
      }

      let chapter = null;
      if (chapterId > 0) {
        chapter = await db("t_storyChapter").where({ id: chapterId, worldId }).first();
      }
      if (!chapter) {
        chapter = await db("t_storyChapter").where({ worldId }).orderBy("sort", "asc").orderBy("id", "asc").first();
      }
      chapter = normalizeChapterOutput(chapter);
      if (!chapter) {
        return res.status(404).send(error("当前没有章节可调试"));
      }

      const rolePair = normalizeRolePair(world.playerRole, world.narratorRole);
      const cachedRuntimeState = loadCachedDebugRuntimeState(req.body.state, userId, worldId);
      const activeState = normalizeSessionState(
        cachedRuntimeState || req.body.state,
        worldId,
        Number(chapter.id || 0),
        rolePair,
        world,
      );
      // 调试 storyInfo 必须优先信"待进入下一章"的运行态标记。
      // 当上一章刚成功、下一句确认台词已经落地，但前端仍带着旧 chapterId 拉取 storyInfo 时，
      // 如果继续只信旧请求参数，就会让标题和事件面板永远停在上一章。
      const pendingChapterId = getPendingDebugChapterId(activeState);
      const runtimeChapterId = Number(activeState.chapterId || 0);
      const effectiveChapterId = Number.isFinite(pendingChapterId || 0) && Number(pendingChapterId || 0) > 0
        ? Number(pendingChapterId || 0)
        : Number.isFinite(runtimeChapterId) && runtimeChapterId > 0
          ? runtimeChapterId
          : Number(chapter.id || 0);
      if (effectiveChapterId > 0 && effectiveChapterId !== Number(chapter.id || 0)) {
        const runtimeChapterRow = await db("t_storyChapter").where({ id: effectiveChapterId, worldId }).first();
        if (runtimeChapterRow) {
          chapter = normalizeChapterOutput(runtimeChapterRow);
        }
      }
      if (!chapter) {
        return res.status(404).send(error("当前没有章节可调试"));
      }
      const effectiveChapter = buildEffectiveDebugChapter(chapter, isDebugFreePlotActive(activeState));
      // 调试 storyInfo 返回前，必须先把缓存态同步回当前章节。
      // 否则前端会读到旧章节遗留的 phase/title，出现"标题还是第1章，面板像第2章"的混合态。
      syncDebugChapterRuntime(effectiveChapter, activeState);
      activeState.chapterId = Number(chapter.id || 0) || 0;
      activeState.chapterTitle = String(chapter.title || "").trim() || String(activeState.chapterTitle || "").trim();
      const snapshot = cacheAndBuildDebugStateSnapshot({
        userId,
        worldId,
        state: activeState,
        chapter: effectiveChapter,
      });

      // 获取 stage 进度信息（带上 chapter 才能给每个 digest 正确挂 stageProgress）
      const stageProgressView = readDefaultRuntimeEventViewState(activeState, effectiveChapter);

      return res.status(200).send(success({
        worldId,
        chapterId: Number(chapter.id || 0),
        chapterTitle: String(chapter.title || activeState.chapterTitle || ""),
        state: snapshot,
        // 记忆管理器维护的动态全局背景（顶层字段）
        dynamicGlobalBackground: String(
          (activeState as Record<string, any>)?.dynamicWorldGlobalBackground
          || (activeState as Record<string, any>)?.memorySummary
          || ""
        ).trim(),
        world: normalizeWorldOutput(world),
        chapter: effectiveChapter,
        // 调试模式下必须用 stageProgressView 的结果，保证每个 digest 有正确的 stageProgress
        currentEventDigest: stageProgressView.currentEventDigest || null,
        eventDigestWindow: stageProgressView.eventDigestWindow || [],
        eventDigestWindowText: stageProgressView.eventDigestWindowText || String(snapshot.eventDigestWindowText || ""),
        allEventStageProgress: stageProgressView.allEventStageProgress,
        // ★ 阶段2 debug:从 state.vars 读取本轮编排激活的世界书条目
        activatedWorldBook: readActivatedWorldBookFromState(activeState),
        // ★ 事件链 v2：调试分支同样返回四块面板数据，与正式分支保持一致
        eventChainPanel: buildEventChainPanel(activeState, effectiveChapter),
        chapterJudgePanel: buildChapterJudgePanel(activeState, effectiveChapter),
        orchestrationPanel: buildOrchestrationPanel(activeState),
        memoryPanel: buildMemoryPanel(activeState),
      }));
    } catch (err) {
      return res.status(500).send(error(u.error(err).message));
    }
  },
);
