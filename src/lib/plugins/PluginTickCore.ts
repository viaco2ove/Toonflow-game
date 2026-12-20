/**
 * PluginTickCore —— 插件 tick 执行核心（2026-11-14，网络通信机制 v3.1 §5.1）
 *
 * 从 tick.ts 原样抽出的「一次插件动作执行」全流程：
 *   会话加载 + 指针自愈 → entry.handle_action（经 PluginStateExecutor，内存态权威）→
 *   writeback/结算消费（hostState）→ sessionNode 同步 → stateJson 写回 → 响应构造。
 *
 * 为什么抽：v3.1 的 WS TickDriver（PluginRealtimeHub）与 HTTP /plugin/tick 必须共用
 * 这**同一段**逻辑——只换「谁在什么时候调它」，不改任何语义。
 *  - HTTP 路由（回退通道 / dev-host / 回归测试）：调本函数，status+payload 原样回给客户端；
 *  - TickDriver（服务端权威循环）：每 100ms 调一次 action="tick"；
 *  - WS 动作（玩家技能/普攻）：动作到达即调一次（与会话锁天然串行）。
 *
 * ⚠️ 行为不变性是硬性要求：改本文件 = 同时改 HTTP 与 WS 两条通道，回归脚本照跑。
 */
import { error, success } from "@/lib/responseFormat";
import { getGameDb, toJsonText } from "@/lib/gameEngine";
import {
  executePluginActionWithState,
  withSessionLock,
  withSlowLock,
  PLUGIN_STATE_KEY,
  getQueueMetrics,
} from "@/lib/plugins/PluginStateExecutor";
import {
  preparePluginExecutionContext,
  PluginSessionMissingError,
  type CachedStoryRow,
} from "@/lib/plugins/PluginExecutionContext";
import {
  getPluginData,
  // ★ BUG-2 修复（2026-11-12）：plugin_state 内存态（权威）——DB 退化为快照。
  getHotPluginState,
} from "@/lib/plugins/PluginSessionDataService";
import { getPluginActionProtocol } from "@/lib/pluginRegistry";

/* ── ★ 2026-12-13 动作通道埋点（动作延迟阻塞·无阻塞方案）─────────────────────
 *   目的：量化「玩家实际在等谁」——等锁多久、执行多久、走的是 fast 还是 slow 锁、
 *   受理型命令的 opId。排查「动作延迟」「特效不回收」时先看这组数据。
 *   暴露方式：globalThis.__pluginActionMetrics（devtools 直接取），环形缓冲 300 条。
 *   ─────────────────────────────────────────────────────────────────────── */
const pluginActionMetrics: Array<Record<string, any>> = [];
const PLUGIN_ACTION_METRICS_MAX = 300;
function recordPluginActionMetric(m: Record<string, any>): void {
  try {
    pluginActionMetrics.push({ ...m, at: Date.now() });
    if (pluginActionMetrics.length > PLUGIN_ACTION_METRICS_MAX) pluginActionMetrics.shift();
    (globalThis as any).__pluginActionMetrics = pluginActionMetrics;
  } catch {
    /* ignore */
  }
}

/**
 * ★ 2026-11-21 故事行影子缓存 + 脏写门闸（修「一卡一卡」主矛盾，授权改造）。
 *
 * 实测（部署机 ARM 盒，2026-11-21）：单拍 tick 150~280ms，其中 entry 结算只占
 * ~0.1ms（本地基准 40 怪 0.14ms），其余 99.9% 是 t_gameSession 351KB 故事行的
 * SELECT+parse+serialize+UPDATE——而普通 tick 对该行**逐字节无改动**（插件真实
 * 状态早已外置 t_plugin_session_data：内存权威 + 2s 节流落盘 + 304 回传去重；
 * 行里只剩 writeback 补丁 / over 结算 / phase·status·指针这些罕见事件）。
 *
 * 读：每拍先 cheap 探测列（只取 updateTime/worldId，不读 blob 溢出页）——
 *     与影子一致 → 复用已解析对象（跳过 SELECT+parse+worldName 两次查询+manifest
 *     读盘）；失配（故事轮次/记忆 worker/MCP tool 都带 updateTime）→ 全量重读对齐。
 * 写：仅当本拍真的改了行内容（writeback 消费 / over 结算 / 指针自愈 / 玩家卡清洗 /
 *     phase·status 变化 / 非 tick 命令）才 serialize+UPDATE；普通拍直接跳过。
 *
 * 一致性论证：全部读写都在既有会话锁内（并发安全）；自写后把 updateTime 记入影子
 * （下拍探测命中快路径）；任何外部写入方都带 updateTime（SessionMemoryWorker 原本
 * 漏带，已补）→ 探测必然失配 → 全量重读，不会用脏缓存覆盖别人。今天每拍写的也是
 * 相同内容，跳过写对外部读取方（getSession 等）零差异。
 */
interface StoryRowShadow {
  updateTime: number;
  worldId: number | null;
  state: Record<string, any>;
  worldName: string;
  /** ★ 2026-11-22：故事全局背景（快路径复用） */
  globalBackground: string;
  /** ★ 2026-11-23：故事动态背景（快路径复用） */
  dynamicGlobalBackground: string;
  lastDiagAt: number;
  /** ★ 第三轮 probe 节流：上次探测列时刻——新鲜期内沿用影子（0 查询） */
  lastProbeAt: number;
}
const storyRowShadow = new Map<string, StoryRowShadow>();
/** 影子新鲜期（ms）：期内跳过 updateTime 探测。500ms = driver 10Hz 下每 5 拍才真正探测一次
 *  （部署机每查询 ~100ms → 平均每拍摊 ~20ms）；外部写入方（故事轮次/记忆 worker/MCP，
 *  秒~分钟级低频）的写最多延迟一个新鲜期被发现。 */
const SHADOW_PROBE_FRESH_MS = 500;

/** 一次 tick/动作执行的完整结果（HTTP 语义字段原样保留，WS 侧按需取用） */
export interface PluginTickCoreResult {
  /** 建议的 HTTP status（WS 侧仅用于区分成功/失败日志） */
  status: number;
  /** 建议的响应体（success()/error() 信封；WS 侧取其中的 state/actions/response） */
  payload: any;
  /** O1 304 语义：true 时 state 为 null（前端已有同内容快照） */
  stateUnchanged: boolean;
  /** 执行后的权威状态（stateUnchanged 时为 null，与 payload.state 一致） */
  state: Record<string, any> | null;
  /** entry 回执文案（用于 WS ack） */
  response: string;
  /** entry 业务 code */
  code: number;
}

export interface PluginTickCoreOptions {
  userId: number;
  sessionId: string;
  pluginId: string;
  action?: string;
  params?: Record<string, any>;
}

/**
 * 执行一次插件动作（= 原.HTTP /plugin/tick handler 全流程，含锁）。
 * 永不抛错——失败通过 { status:4xx/5xx, payload: error(...) } 表达。
 */
export async function performPluginTickCore(opts: PluginTickCoreOptions): Promise<PluginTickCoreResult> {
  const sessionId = String(opts.sessionId || "").trim();
  const userId = Number(opts.userId || 0);
  const pluginId = String(opts.pluginId || "").trim();
  const action = String(opts.action || "tick").trim() || "tick";
  const params = (opts.params && typeof opts.params === "object") ? opts.params : {};

  if (!Number.isFinite(userId) || userId <= 0) {
    return { status: 401, payload: error("用户未登录"), stateUnchanged: false, state: null, response: "用户未登录", code: -1 };
  }
  if (!sessionId || !pluginId) {
    return { status: 400, payload: error("缺少 sessionId 或 pluginId"), stateUnchanged: false, state: null, response: "缺少参数", code: -1 };
  }

  try {
    // ★ 通用能力（2026-12-13）：锁策略由**插件 manifest 声明**决定。
    //   插件在 contributes.minigame.protocol.slowActions 里声明哪些动作是慢的（LLM/生图等）；
    //   命中 → 走独立慢锁（不与 10Hz 帧 tick 抢锁，AI 决策期间游戏帧照常推进）。
    //   宿主**不硬编码任何插件的业务 action 名**。
    //   插件未声明时回退兼容规则（action 以 "sys_" 开头视为慢命令）→ 老插件行为不变。
    const actionProtocol = await getPluginActionProtocol(userId, pluginId);
    const slowActions = actionProtocol?.slowActions || [];
    const isSlowCmd = slowActions.length ? slowActions.includes(action) : action.startsWith("sys_");
    const lockFn = isSlowCmd ? withSlowLock : withSessionLock;

    // ★ 2026-12-13（动作延迟阻塞·无阻塞方案）：锁等待/执行耗时埋点。
    //   用途：看清「玩家实际在等谁」——排队深度、锁等待、执行耗时、opId。
    const _lockReqAt = Date.now();
    const _opId = String((params as any)?.opId || "");
    let _lockWaitMs = 0;
    let _rev = 0;
    let _conflict = false;

    // 串行化同一 session 的 tick 请求，防止并发读写 plugin_state 覆盖
    const outcome = await lockFn(sessionId, async (): Promise<{ status: number; body: any; stateUnchanged: boolean; state: Record<string, any> | null; response: string; code: number }> => {
      _lockWaitMs = Date.now() - _lockReqAt;
      const _execStart = Date.now();
      const db = getGameDb();

      // ── 会话加载 + 插件执行上下文（与 MCP 共用）──
      // ★ 2026-11-21 第三轮：probe 节流——部署机实测**每次 SQLite 查询净开销 ≈ 45~130ms**
      //   （listSession 轻查询 74~235ms − 401 基线 29~106ms），每拍一次 probe 就是 ~100ms。
      //   影子新鲜期（SHADOW_PROBE_FRESH_MS）内跳过 probe：绝大多数拍 0 次查询。
      //   外部写入方（故事轮次/记忆 worker/MCP）的写最多延迟一个新鲜期被发现；脏写覆盖
      //   外部写的风险窗口与旧行为同级（升级前每拍写、覆盖窗口 100ms），可接受。
      const scopeKey = `${userId}:${sessionId}`;
      // ★ 临时分段计时（诊断构建，用完即删）：_seg0=锁内起点
      const _seg0 = performance.now();
      let shadow = storyRowShadow.get(scopeKey) || null;
      const probeFresh = !!shadow && (Date.now() - shadow.lastProbeAt) < SHADOW_PROBE_FRESH_MS;
      let probeTime = 0;
      let probeWorldId: number | null = null;
      if (probeFresh) {
        // 新鲜期内：沿用影子（不查库）
        probeTime = shadow!.updateTime;
        probeWorldId = shadow!.worldId;
      } else {
        const probe = await db("t_gameSession").where({ sessionId, userId }).first("updateTime", "worldId");
        if (!probe) {
          const msg404 = "会话不存在";
          storyRowShadow.delete(scopeKey);
          return { status: 404, body: error(msg404), stateUnchanged: false, state: null, response: msg404, code: -1 };
        }
        probeTime = Number((probe as any).updateTime) || 0;
        probeWorldId = (probe as any).worldId != null ? Number((probe as any).worldId) : null;
        if (shadow) shadow.lastProbeAt = Date.now();
      }
      let cachedRow: CachedStoryRow | undefined;
      if (shadow && shadow.updateTime === probeTime && shadow.worldId === probeWorldId) {
        cachedRow = {
          state: shadow.state,
          worldId: shadow.worldId,
          worldName: shadow.worldName,
          globalBackground: shadow.globalBackground,
          dynamicGlobalBackground: shadow.dynamicGlobalBackground,
        };
      }
      let boot;
      try {
        boot = await preparePluginExecutionContext({ userId, sessionId, pluginId, db, cachedRow });
      } catch (e) {
        if (e instanceof PluginSessionMissingError) {
          return { status: 404, body: error(e.message), stateUnchanged: false, state: null, response: e.message, code: -1 };
        }
        throw e;
      }
      const { state, root, sessionNode, publicState, session } = boot;
      const ctx = boot.ctx;
      if (!cachedRow) {
        // 全量重读（首拍 / 外部写入方动过行）→ 影子对齐新行
        shadow = {
          updateTime: Number(boot.rowUpdateTime) || probeTime,
          worldId: boot.rowWorldId ?? probeWorldId,
          state,
          worldName: boot.worldName,
          globalBackground: String(boot.ctx.globalBackground || ""),
          dynamicGlobalBackground: String(boot.ctx.dynamicGlobalBackground || ""),
          lastDiagAt: shadow?.lastDiagAt || 0,
          lastProbeAt: Date.now(),
        };
        storyRowShadow.set(scopeKey, shadow);
        if (storyRowShadow.size > 16) {
          // 防泄漏：只缓存在玩会话（典型并发 1~3 个），超限逐出最旧
          const oldest = storyRowShadow.keys().next().value;
          if (oldest !== undefined) storyRowShadow.delete(oldest);
        }
      } else {
        shadow!.worldName = boot.worldName || shadow!.worldName;
      }

      // ★ 诊断日志降频（原每拍一条 stdout，慢盘盒子上也是每拍开销）：同会话 60s 一条
      if (Date.now() - shadow!.lastDiagAt > 60_000) {
        shadow!.lastDiagAt = Date.now();
        console.log(
          `[plugin/tick] [map-diag] action=${action} sessionId=${sessionId} worldId=${session?.worldId} worldName=${JSON.stringify(boot.worldName)}`,
        );
      }

      // ★ 2026-11-21 脏写门闸：本拍是否真的改了故事行内容（见上方影子缓存注释）
      let rowDirty = !!boot.playerCardCleaned;
      const statePluginId = boot.statePluginId;
      if (!statePluginId || statePluginId !== pluginId) {
        // ★ 自愈（v5.1）：编排器复写 stateJson 可能丢掉 miniGame.session.public_state.plugin_id
        //   指针（AI 故事轮次整体重建 miniGame 节点），但插件真实状态在 t_plugin_session_data
        //   里完好。若该插件在此会话有活跃状态 → 判定「游戏仍在进行，只是指针被 clobber」，
        //   就地重建指针继续 tick，而不是 409。over 仍不放行（防僵尸局复活）。
        const healScope = { userId, sessionId, pluginId };
        const hotHeal = getHotPluginState(healScope);
        // ★ 内存态优先、DB 兜底（进程重启后内存态空，指针自愈仍要能读到 DB 快照）
        const heal = hotHeal ? { dataValue: hotHeal.dataValue } : await getPluginData(healScope, PLUGIN_STATE_KEY);
        const healState = heal?.dataValue;
        const healPhase = String((healState as any)?.phase || "");
        // ★ 2026-11-15 修正：healState 完全缺失（legacy 老会话从未落 plugin_state /
        //   数据丢失）→ 放行。此前一律 409 会让老会话刷新页面后连开局都被挡死
        //   （「当前没有进行中的小游戏」）。entry 自身有 phase 门闸：select 阶段
        //   tick 直接空响应不推进，sys_party/ai_command 等操作在选人界面合法；
        //   start 可全新开局（restoreSys 会找回背包/技能/队伍等库数据）。
        //   仅 phase=over 的残留局仍 409（防僵尸局复活）。
        const healActive = !healState
          || (typeof healState === "object" && healPhase !== "over");
        if (!healActive) {
          return {
            status: 409,
            body: error(`当前没有进行中的该插件小游戏,statePluginId:${statePluginId},pluginId:${pluginId}`),
            stateUnchanged: false,
            state: null,
            response: "当前没有进行中的小游戏",
            code: -1,
          };
        }
        // 重建指针（本次请求内生效；落库见下方脏写门闸）
        publicState.plugin_id = pluginId;
        publicState.plugin_type = publicState.plugin_type || "plugin";
        sessionNode.public_state = publicState;
        root.session = sessionNode;
        state.miniGame = root;
        rowDirty = true;
        console.log(`[plugin/tick] 指针自愈：session=${sessionId} plugin=${pluginId}（stateJson 指针丢失但插件状态活跃）`);
      }

      const scope = { userId, sessionId, pluginId };
      // ★ 临时分段计时（诊断构建，用完即删）
      const _seg1 = performance.now();

      // ── 执行 + 状态读写统一（M2）：本函数已持会话锁（须覆盖下方 stateJson 写回）→ lock:"none"
      const { result, resultState, stateUnchanged, hostStateMutated, rev, conflict } = await executePluginActionWithState({
        ctx: ctx as any,
        scope,
        action,
        params,
        legacyState: (publicState.plugin_state && typeof publicState.plugin_state === "object")
          ? (publicState.plugin_state as Record<string, any>)
          : undefined,
        hostState: state,
        lock: "none",
      });
      const _seg2 = performance.now();
      // ★ 2026-12-13（批次5）：状态修订号 / 并发写冲突（观测用）
      if (rev != null) _rev = rev;
      if (conflict) _conflict = true;
      // ★ writeback 补丁 / over 结算写回动了 state.player/npcs → 行必须落库
      if (hostStateMutated) rowDirty = true;

      // ★ 始终写 session 节点：让前端 hasActiveMiniGameInRuntimeState() 能感知游戏进行中
      const nextPhase = (resultState?.phase ?? "playing") as string;
      if (!sessionNode.status || sessionNode.status === "preparing") {
        sessionNode.status = "active";
        rowDirty = true;
      }
      if (sessionNode.phase !== nextPhase) rowDirty = true;
      sessionNode.phase = nextPhase;
      // canonical game_type = "plugin"（#退出 拦截依赖）
      if (!sessionNode.game_type) {
        sessionNode.game_type = "plugin";
        rowDirty = true;
      }

      // stateJson 只在「状态引用变更」时同步完整 public_state（指针语义）
      const needSync = action !== "tick" || resultState?.phase === "over";
      if (needSync) {
        if (resultState?.phase === "over") {
          publicState.plugin_phase_over = true;
          sessionNode.status = "finished";
        }
        publicState.plugin_state = null; // 指针语义
        if (Array.isArray(result?.actions)) publicState.plugin_actions = result.actions;
        if (typeof result?.response === "string") publicState.plugin_response = result.response;
        rowDirty = true;   // 非 tick 命令 / over：指针与回执有变化，必须落库
      }
      sessionNode.public_state = publicState;
      root.session = sessionNode;
      state.miniGame = root;

      // ★ 2026-11-21 脏写门闸：普通 tick 行内容逐字节无变化 → 跳过 351KB serialize+UPDATE
      //（今天每拍写的也是相同内容+递增 updateTime，对外部读取方零差异；自写后影子对齐，
      // 外部写入方仍会被 updateTime 探测发现）
      if (rowDirty) {
        const newUpdateTime = Date.now();
        await db("t_gameSession")
          .where({ sessionId, userId })
          .update({ stateJson: toJsonText(state, {}), updateTime: newUpdateTime });
        if (shadow) {
          shadow.updateTime = newUpdateTime;
          shadow.state = state;
          shadow.worldName = boot.worldName || shadow.worldName;
          shadow.dynamicGlobalBackground = String(boot.ctx.dynamicGlobalBackground || shadow.dynamicGlobalBackground || "");
        }
      }

      const response = publicState.plugin_response || String(result?.response || "");
      const code = Number(result?.code ?? 0);
      // ★ 临时分段计时（诊断构建，用完即删）
      const g = globalThis as any;
      if (!g.__segLogged || Date.now() - g.__segLogged > 2000) {
        g.__segLogged = Date.now();
        console.log(
          `[tick-seg] probe+prepare=${(_seg1 - _seg0).toFixed(0)}ms exec=${(_seg2 - _seg1).toFixed(0)}ms tail=${(performance.now() - _seg2).toFixed(0)}ms` +
          ` dirty=${rowDirty ? 1 : 0} unchanged=${stateUnchanged ? 1 : 0} action=${action}`,
        );
      }
      return {
        status: 200,
        body: success({
          state: stateUnchanged ? null : resultState,
          actions: Array.isArray(result?.actions) ? result.actions : (publicState.plugin_actions || []),
          response: publicState.plugin_response || "",
          code: result?.code ?? 0,
          message: result?.message ?? "",
          // ★ 2026-12-13（无阻塞方案 批次4.1）：受理型命令的 op 信息透传
          //   （opId / accepted / op）。慢命令改成「受理即回执 + 后台执行」后，
          //   response 只是「已受理：xxx」，真实结论走 state.pendingOps[opId]。
          op: (result as any)?.data || undefined,
          // ★ 2026-12-20：**动作队列积压指标**（通用运行时能力）——
          //   waitMs 排队等待 / execMs 执行 / depth 队列深度。
          //   前端 HUD 在网络延迟旁显示「积压」（用户 2026-12-20 要求）。
          __rt: getQueueMetrics(sessionId) || undefined,
        }),
        stateUnchanged,
        state: stateUnchanged ? null : (resultState as Record<string, any>),
        response,
        code,
      };
    });

    // ★ 2026-12-13（批次4.5）：动作通道埋点（锁等待 / 总耗时 / 锁模式 / opId）
    recordPluginActionMetric({
      action,
      lockMode: isSlowCmd ? "slow" : "fast",
      lockWaitMs: _lockWaitMs,
      totalMs: Date.now() - _lockReqAt,
      opId: _opId || undefined,
      rev: _rev || undefined,
      conflict: _conflict || undefined,
      status: outcome.status,
    });

    return {
      status: outcome.status,
      payload: outcome.body,
      stateUnchanged: outcome.stateUnchanged,
      state: outcome.state,
      response: outcome.response,
      code: outcome.code,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err || "插件推进失败");
    console.error(`[plugin/tick-core] 执行失败 action=${action} session=${sessionId}:`, message);
    return { status: 500, payload: error(message), stateUnchanged: false, state: null, response: message, code: -1 };
  }
}
