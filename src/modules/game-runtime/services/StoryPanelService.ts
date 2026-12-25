/**
 * 事件链 v2 —— 前端「事件状态面板」数据构造器。
 *
 * 背景：
 * - 事件链 v2 要求把后台黑盒的事件判定 / 章节判定 / 记忆整理 / 角色编排结果，
 *   变成前端可感知的面板数据（事件 / 章节 / 编排 / 记忆 四个 tab）。
 * - 本模块是**纯读取**的视图层：只从 state 与章节大纲里推导面板视图，
 *   不触发任何 AI 调用，也不写 state，因此对主链时序零影响。
 *
 * 设计要点：
 * - 状态三态换算集中在 `resolveEventDisplayStatus`，前端不再自行判断 i/s/f；
 * - 「将要发生的事件」从章节大纲的未开始事件里推导，保证展开面板能看到未来 2 条；
 * - 所有构造器都做了空值兜底，老会话（没有新字段）也能返回空态而不是报错。
 */
import {
  RuntimeEventDigestState,
  isFreeChapterRuntimeMode,
  isFreeRuntimeFlowState,
  readChapterProgressState,
  readDefaultRuntimeEventViewState,
} from "@/lib/gameEngine";

/**
 * 事件在面板上的显示状态。
 * - "i"：进行中（idle / active / waiting_input）
 * - "s"：已完成（completed）
 * - "f"：已失败（章节失败或事件被判定为不可推进）
 * - "u"：待发生（序号在当前事件之后，尚未开始）
 */
export type EventDisplayStatus = "i" | "s" | "f" | "u";

/**
 * 面板上的单个事件条目。
 */
export interface EventChainPanelItem {
  /** 事件序号（1 起） */
  index: number;
  /** 事件摘要 */
  summary: string;
  /** 事件类型：opening / scene / user / fixed / ending */
  kind: string;
  /** 流程类型：introduction / chapter_content / chapter_ending_check / free_runtime */
  flowType: string;
  /** 显示状态：i 进行中 / s 已完成 / f 已失败 / u 待发生 */
  displayStatus: EventDisplayStatus;
  /** 事件事实（最多 3 条，供面板单行展示） */
  facts: string[];
  /** 是否是当前正在推进的事件 */
  isCurrent: boolean;
  /** 是否是尚未发生（预览）事件 */
  isUpcoming: boolean;
}

/**
 * 事件链面板数据。
 */
export interface EventChainPanelState {
  /** 当前事件（未完成的事件） */
  current: EventChainPanelItem | null;
  /** 展示窗口：倒数第 3 条为当前事件，倒数 4、5 为将要发生的事件 */
  window: EventChainPanelItem[];
  /** 当前事件在整体事件链中的位置（用于显示 i/n） */
  progress: { current: number; total: number };
  /**
   * 是否处于自由模式。
   *
   * 自由模式（章节无完成条件，或当前事件已切到 free_runtime）没有静态事件链：
   * - 不调用章节判定，也不调用事件进度判定；
   * - 事件推进完全由编排 AI 负责，事实通过编排结果持续写入 digest；
   * - 面板需要据此隐藏「章节判定」相关内容，并展示自由模式的事实流。
   */
  isFreeMode: boolean;
  /**
   * 自由模式下由编排 AI 持续产生的事实（仅自由模式非空）。
   */
  freeModeFacts: string[];
}

/**
 * 把运行态的 eventStatus 换算成面板三态。
 *
 * 作用：
 * - 事件链 v2 的 UI 约定用 i/s/f 三态标记事件状态；
 * - 代码里的 eventStatus 实际取值是 idle / active / waiting_input / completed，
 *   与 UI 约定不一致，必须在后端统一换算，避免前端散落判断逻辑。
 *
 * @param eventStatus 运行态事件状态
 * @param chapterFailed 章节是否已失败（失败时该事件标记为 f）
 */
export function resolveEventDisplayStatus(
  eventStatus: string,
  chapterFailed?: boolean,
): EventDisplayStatus {
  if (chapterFailed === true) return "f";
  const status = String(eventStatus || "").trim().toLowerCase();
  if (status === "completed" || status === "success" || status === "finished") return "s";
  if (status === "failed" || status === "fail") return "f";
  // idle / active / waiting_input / 空值统一视为进行中
  return "i";
}

/**
 * 把事件的 flowType 归一化成面板展示用的「剧情 / 自由」标识。
 *
 * @param flowType 运行态流程类型
 * @returns "自由" 表示自由模式动态事件；"剧情" 表示章节内事件
 */
export function resolveEventFlowLabel(flowType: string): string {
  return String(flowType || "").trim() === "free_runtime" ? "自由" : "剧情";
}

/**
 * 裁剪单个事件的展示事实，最多保留 3 条、每条 60 字。
 *
 * @param facts 原始事实数组
 */
function normalizePanelFacts(facts: unknown): string[] {
  if (!Array.isArray(facts)) return [];
  return facts
    .map((item: unknown) => String(item ?? "").trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((item: string) => (item.length > 60 ? `${item.slice(0,  60)}…` : item));
}

/**
 * 把运行态 digest 转换为面板事件条目。
 *
 * ★ 序号在当前事件之后的，判定为「待发生」：
 *   章节大纲里已经排好、但还没轮到的事件，digest 的 eventStatus 是空的，
 *   如果直接按"空值 → 进行中"处理，界面上会把还没发生的事件显示成 (i) 进行中，
 *   与"倒数 4、5 是将要发生的事件"的语义冲突。
 *
 * @param digest 运行态事件摘要
 * @param options 当前事件序号、章节失败标记
 */
function toEventChainPanelItem(
  digest: RuntimeEventDigestState,
  options: { currentIndex: number; chapterFailed: boolean },
): EventChainPanelItem {
  const index = Number(digest?.eventIndex || 0);
  // 序号大于当前事件 → 还没开始，属于「将要发生」
  const isUpcoming = index > options.currentIndex;
  return {
    index,
    summary: String(digest?.eventSummary || "").trim(),
    kind: String(digest?.eventKind || "scene"),
    flowType: String(digest?.eventFlowType || "chapter_content"),
    displayStatus: isUpcoming
      ? "u"
      : resolveEventDisplayStatus(String(digest?.eventStatus || ""), options.chapterFailed),
    facts: normalizePanelFacts(digest?.eventFacts),
    isCurrent: index === options.currentIndex,
    isUpcoming,
  };
}

/**
 * 从章节大纲里推导「将要发生的事件」（尚未开始的静态事件）。
 *
 * 作用：
 * - 事件链 v2 的展开面板要显示 5 行，其中倒数第 4、5 条是**将要发生**的事件；
 * - 这些事件尚未产生运行态 digest，只能从章节 runtimeOutline 的 phase/stage 里推导；
 * - 自由模式没有静态大纲，返回空数组，面板对应位置显示占位符。
 *
 * @param chapter 章节数据
 * @param currentIndex 当前事件序号（1 起）
 * @param limit 最多返回多少条预览
 */
export function buildUpcomingEventPreviews(
  chapter: any,
  currentIndex: number,
  limit = 2,
): EventChainPanelItem[] {
  const outline = chapter?.runtimeOutline;
  const phases = Array.isArray(outline?.phases) ? outline.phases : [];
  const previews: EventChainPanelItem[] = [];
  for (const phase of phases) {
    const phaseId = String(phase?.id || "").trim();
    const stages = Array.isArray(phase?.stages) ? phase.stages : [];
    for (const stage of stages) {
      const index = previews.length + 1;
      // phaseId 才是事件序号的权威锚点（与 readPhaseAwareRuntimeCurrentEventDigestState 一致）
      const phaseIndex = phases.findIndex((item: any) => String(item?.id || "").trim() === phaseId);
      const eventIndex = phaseIndex >= 0 ? phaseIndex + 1 : index;
      if (eventIndex <= currentIndex) continue;
      const summary = String(stage?.targetSummary || stage?.label || "").trim();
      if (!summary) continue;
      previews.push({
        index: eventIndex,
        summary,
        kind: String(stage?.kind || "scene"),
        flowType: "chapter_content",
        // 预览事件尚未开始，状态是「待发生」而不是「进行中」
        displayStatus: "u",
        facts: [],
        isCurrent: false,
        isUpcoming: true,
      });
      if (previews.length >= limit) return previews;
    }
  }
  return previews;
}

/**
 * 判断会话当前是否处于自由模式。
 *
 * 判定维度（运行态，与后端 AI#2 门控保持一致）：
 * - 当前事件的 flowType 已是 `free_runtime` —— 静态事件链已耗尽，进入自由剧情；
 * - 章节根本没有静态 phase —— 天然没有事件链可推进。
 *
 * ★ 注意：「自由章节」（章节没有完成条件/endingRules）只是**章节属性**，
 *   表示这一章不判章结束、不按 endingRules 切章；
 *   它不代表事件链不用推进，因此不能用来判定自由模式。
 *   否则带静态事件链的自由章节会被整个显示成自由模式，事件进度判定也被跳过，
 *   结果就是事件永远停在第一个事件上。
 *
 * @param state 会话运行态
 * @param chapter 当前章节数据
 */
export function resolveIsFreeMode(state: Record<string, any>, chapter: any): boolean {
  return isFreeRuntimeFlowState(state, chapter);
}

/**
 * 提取自由模式下由编排 AI 持续产生的事实。
 *
 * 背景：
 * - 自由模式不调用事件进度判定（AI#2），因此事件事实不再由判定结果回填；
 * - 事实改由编排 AI 的 `eventFacts` 持续写入 digest（见 applyOrchestratorResultToState）；
 * - 这些事实存在 `state.dynamicEvents[].runtimeFacts` 里，面板需要把它们汇总出来展示。
 *
 * @param state 会话运行态
 * @param limit 最多返回多少条
 */
export function collectFreeModeFacts(state: Record<string, any>, limit = 12): string[] {
  const dynamicEvents = Array.isArray((state as any)?.dynamicEvents)
    ? (state as any).dynamicEvents as any[]
    : [];
  const progress = readChapterProgressState(state);
  const currentIndex = Number(progress.eventIndex || 0);

  // 优先展示当前事件的事实，其余按事件序号倒序补充（最近发生的事实更有参考价值）。
  const ordered = dynamicEvents
    .slice()
    .sort((a, b) => Number(b?.eventIndex || 0) - Number(a?.eventIndex || 0));
  const current = ordered.find((item) => Number(item?.eventIndex || 0) === currentIndex);
  const rest = ordered.filter((item) => Number(item?.eventIndex || 0) !== currentIndex);

  const collected: string[] = [];
  const push = (facts: unknown) => {
    if (!Array.isArray(facts)) return;
    for (const item of facts) {
      const text = String(item ?? "").trim();
      if (!text) continue;
      if (collected.includes(text)) continue;
      collected.push(text);
      if (collected.length >= limit) return;
    }
  };

  push(current?.runtimeFacts);
  for (const item of rest) {
    if (collected.length >= limit) break;
    push(item?.runtimeFacts);
  }
  return collected;
}

/**
 * 构造「事件」tab 的完整面板数据。
 *
 * @param state 会话运行态
 * @param chapter 当前章节数据
 * @returns 事件链面板数据；没有可用事件时返回空态而不是抛错
 */
export function buildEventChainPanel(
  state: Record<string, any>,
  chapter: any,
): EventChainPanelState {
  const progress = readChapterProgressState(state);
  const chapterFailed = Boolean((state as any)?.flags?.chapterFailed);
  const currentIndex = Number(progress.eventIndex || 1);
  const view = readDefaultRuntimeEventViewState(state, chapter);

  // 运行态窗口 → 面板条目
  const runtimeItems = (Array.isArray(view.eventDigestWindow) ? view.eventDigestWindow : [])
    .filter((item: any) => item && Number(item.eventIndex || 0) > 0)
    .map((item: any) => toEventChainPanelItem(item, { currentIndex, chapterFailed }));

  // 当前事件单独取一份，保证它一定在窗口里（窗口可能因上限截断掉当前事件）
  const currentDigest = view.currentEventDigest;
  const currentItem = currentDigest && Number(currentDigest.eventIndex || 0) > 0
    ? toEventChainPanelItem(currentDigest, { currentIndex, chapterFailed })
    : null;

  // 合并去重：运行态优先（它带真实事实），同序号以运行态覆盖
  const mergedMap = new Map<number, EventChainPanelItem>();
  for (const item of runtimeItems) mergedMap.set(item.index, item);
  if (currentItem) mergedMap.set(currentItem.index, currentItem);

  // 追加「将要发生的事件」预览（运行态没有的序号）
  const upcoming = buildUpcomingEventPreviews(chapter, currentIndex, 2);
  for (const item of upcoming) {
    if (!mergedMap.has(item.index)) mergedMap.set(item.index, item);
  }

  const all = Array.from(mergedMap.values()).sort((a, b) => a.index - b.index);

  // 取以当前事件结尾的 5 条窗口：当前事件必须是倒数第 3 条
  // 找不到当前事件时退化为取尾部 5 条。
  const currentPos = all.findIndex((item) => item.isCurrent);
  let windowItems: EventChainPanelItem[];
  if (currentPos >= 0) {
    const start = Math.max(0, currentPos - 2);
    windowItems = all.slice(start, start + 5);
  } else {
    windowItems = all.slice(-5);
  }

  const total = Math.max(all.length, Number(progress.eventIndex || 0));
  const isFreeMode = resolveIsFreeMode(state, chapter);

  return {
    current: currentItem || (all.length ? all[all.length - 1] : null),
    window: windowItems,
    progress: { current: currentIndex, total },
    isFreeMode,
    // 自由模式的事实由编排 AI 持续写入 dynamicEvents，这里单独汇总出来给面板展示。
    freeModeFacts: isFreeMode ? collectFreeModeFacts(state, 12) : [],
  };
}

/**
 * 构造「章节」tab 的面板数据。
 *
 * 数据来源：state.lastChapterJudgeView（由章节判定写入，见 writeChapterJudgeViewToState）。
 *
 * @param state 会话运行态
 * @param chapter 当前章节数据（用于识别自由模式）
 */
export function buildChapterJudgePanel(state: Record<string, any>, chapter?: any): Record<string, any> {
  // ★ 章节判定是否适用，是**章节属性**问题：章节没有完成条件/endingRules 就无从判定。
  //   这一点与「运行态是否已进入自由模式」是两个维度，需要同时考虑：
  //   - 自由章节（无完成条件）：章节判定永远不适用；
  //   - 运行态已进入自由模式（事件链耗尽）：章节判定同样不再适用。
  const isRuntimeFreeMode = resolveIsFreeMode(state, chapter);
  const isFreeChapter = isFreeChapterRuntimeMode(chapter);
  const isFreeMode = isFreeChapter || isRuntimeFreeMode;
  const view = (state as any)?.lastChapterJudgeView;

  // 自由模式：没有章节结束条件，不调用章节判定，也就谈不上预测。
  // ★ 但"发生了什么事实"仍然要有：事实由编排 AI 每轮写入 dynamicEvents[].runtimeFacts，
  //   与事件面板的自由模式事实共用同一份数据源，不能因为不做判定就留空。
  if (isFreeMode) {
    return {
      outcome: "free_mode",
      notApplicable: true,
      notApplicableReason: isRuntimeFreeMode
        ? "已进入自由模式（静态事件链已耗尽），不再进行章节判定，因此没有成功/失败/缓和预测；以下事实由编排结果累积产生"
        : "本章节没有完成条件，不进行章节判定，因此没有成功/失败/缓和预测；以下事实由编排结果累积产生",
      reason: "",
      matchedRule: "",
      nextChapterId: null,
      facts: collectFreeModeFacts(state, 12),
      failurePrediction: "",
      successPrediction: "",
      neutralPrediction: "",
      guideSummary: "",
      guideFacts: [],
      judgedAt: 0,
    };
  }

  if (!view || typeof view !== "object") {
    return {
      outcome: "unknown",
      notApplicable: false,
      reason: "",
      matchedRule: "",
      nextChapterId: null,
      facts: [],
      failurePrediction: "",
      successPrediction: "",
      neutralPrediction: "",
      guideSummary: "",
      guideFacts: [],
      judgedAt: 0,
    };
  }
  return {
    outcome: String(view.outcome || "unknown"),
    notApplicable: false,
    reason: String(view.reason || ""),
    matchedRule: String(view.matchedRule || ""),
    nextChapterId: Number(view.nextChapterId) > 0 ? Number(view.nextChapterId) : null,
    facts: Array.isArray(view.facts) ? view.facts : [],
    failurePrediction: String(view.failurePrediction || ""),
    successPrediction: String(view.successPrediction || ""),
    neutralPrediction: String(view.neutralPrediction || ""),
    guideSummary: String(view.guideSummary || ""),
    guideFacts: Array.isArray(view.guideFacts) ? view.guideFacts : [],
    judgedAt: Number(view.judgedAt || 0),
  };
}

/**
 * 构造「编排」tab 的面板数据。
 *
 * 数据来源：state.lastOrchestrationView（由编排落地时写入）。
 *
 * ★ 事件链 v2 修复：不存在"本轮未产生编排"这种正常情况。
 *   - 编排角色说话 → 有 role/roleType/motive；
 *   - 编排用户说话（把回合交还给用户）→ 同样是一次编排，由写入层补上用户身份与等待说明；
 *   - 小游戏旁白播报 → 也是一种角色说话，由小游戏分支写入。
 *   所以只要会话跑过编排，视图必然有内容；
 *   真的为空只可能是老会话（没有该字段）或写入链路异常，必须显式暴露成异常态，
 *   不能用"本轮未产生编排"这种中性文案把问题盖过去。
 *
 * ★ 但"老会话"和"链路异常"要分开：
 *   - `lastOrchestrationView` 整个字段不存在 → 这个会话从 v2 上线后就没跑过编排，
 *     数据不适用，属于中性提示（旧会话数据），下一次编排后会自动补上；
 *   - 字段存在但四个内容字段全空 → 写入链路把真实编排清空了，这是**异常**，
 *     必须标红暴露。
 *   这两种在库里的签名完全不同：后者 updatedAt 有值而内容全空，前者连字段都没有。
 *
 * @param state 会话运行态
 */
export function buildOrchestrationPanel(state: Record<string, any>): Record<string, any> {
  const view = (state as any)?.lastOrchestrationView;
  const hasField = view !== undefined && view !== null && typeof view === "object";
  const role = String(view?.role || "").trim();
  const roleType = String(view?.roleType || "").trim();
  const motive = String(view?.motive || "").trim();
  const planSource = String(view?.planSource || "").trim();
  const hasContent = Boolean(role || motive || planSource);
  if (!hasContent) {
    // 没有编排内容：区分"老会话没这字段"与"链路把内容清空"。
    const turnState = (state as any)?.turnState;
    const waitingUser = Boolean((turnState as any)?.canPlayerSpeak);
    // 字段都不存在 → 老会话数据不适用，中性提示即可，不算链路异常。
    if (!hasField) {
      return {
        planSource: "",
        role: "",
        roleType: "",
        motive: "",
        outcome: "",
        arbitrationReason: "",
        hasContent: false,
        waitingUser,
        abnormal: false,
        legacy: true,
        idleReason: waitingUser
          ? "等待用户输入（该会话尚无编排记录，进行一次编排后即可显示）"
          : "该会话尚无编排记录（进行一次编排后即可显示）",
        updatedAt: 0,
      };
    }
    // 字段存在但内容全空 → 写入链路把真实编排清空了，这是异常。
    return {
      planSource: "",
      role: "",
      roleType: "",
      motive: "",
      outcome: String(view?.outcome || ""),
      arbitrationReason: String(view?.arbitrationReason || ""),
      hasContent: false,
      waitingUser,
      abnormal: true,
      legacy: false,
      idleReason: waitingUser
        ? "异常：等待用户输入，但没有记录到编排信息"
        : "异常：没有记录到编排信息",
      updatedAt: Number(view?.updatedAt || 0),
    };
  }
  return {
    planSource,
    role,
    roleType,
    motive,
    outcome: String(view?.outcome || ""),
    arbitrationReason: String(view?.arbitrationReason || ""),
    hasContent: true,
    waitingUser: false,
    abnormal: false,
    legacy: false,
    idleReason: "",
    updatedAt: Number(view?.updatedAt || 0),
  };
}

/**
 * 构造「记忆」tab 的面板数据。
 *
 * 数据来源：state.memorySummary / memoryFacts / memoryCursor。
 *
 * @param state 会话运行态
 * @param latestMessageId 会话最新消息 id（用于判断记忆是否落后）
 */
export function buildMemoryPanel(
  state: Record<string, any>,
  latestMessageId = 0,
): Record<string, any> {
  const cursor = (state as any)?.memoryCursor;
  const cursorLastId = Number(cursor?.lastMessageId || 0);
  const summary = String((state as any)?.memorySummary || "").trim();
  const facts = Array.isArray((state as any)?.memoryFacts)
    ? (state as any).memoryFacts.map((item: unknown) => String(item ?? "").trim()).filter(Boolean).slice(0, 8)
    : [];
  return {
    summary,
    facts,
    lastMessageId: cursorLastId,
    updateTime: Number(cursor?.updateTime || 0),
    // 记忆整理是后台异步的，cursor 落后最新消息说明还有一轮没整理完
    pending: latestMessageId > 0 && cursorLastId > 0 && cursorLastId < latestMessageId,
  };
}
