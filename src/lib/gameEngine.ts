import u from "@/utils";
import {
  WORLD_BOOK_ACTIVATED_MAX_ENTRIES,
  WORLD_BOOK_STICKINESS_DEFAULT
} from "@/constants/gobal.const";
import * as WB_CONST from "@/constants/gobal.const";

export interface JsonRecord {
  [key: string]: any;
}

export interface RolePair {
  playerRole: JsonRecord;
  narratorRole: JsonRecord;
}

export interface ConditionContext {
  state: JsonRecord;
  messageContent: string;
  eventType: string;
  meta: JsonRecord;
}

export interface ChapterOpeningParts {
  role: string;
  line: string;
  body: string;
}

export interface ChapterDialogueLine {
  role: string;
  line: string;
}

export interface ChapterProgressState {
  chapterId: number; // 当前章节ID，用于区分不同章节的事件状态
  phaseId: string;
  phaseIndex: number;
  stageIndex: number; // 当前 phase 内的 stage 索引，默认 0
  eventIndex: number;
  eventKind: "opening" | "scene" | "user" | "fixed" | "ending";
  eventSummary: string;
  eventStatus: "idle" | "active" | "waiting_input" | "completed";
  userNodeId: string;
  userNodeIndex: number;
  userNodeStatus: "idle" | "waiting_input" | "completed" | "skipped";
  completedEvents: string[]; // 格式: ["phase:{phaseId}", "userNode:{userNodeId}"]
  pendingGoal: string;
  fixedOutcomeLocked: boolean;
  lastEvaluatedMessageId: number;
  // 当前阶段用户发言计数，用于"用户发言N次后推进"规则
  userSpeakCount?: number;
}

export interface RuntimeCurrentEventState {
  index: number;
  kind: "opening" | "scene" | "user" | "fixed" | "ending";
  summary: string;
  facts: string[];
  status: "idle" | "active" | "waiting_input" | "completed";
}

export interface RuntimeDynamicEventState {
  eventIndex: number;
  phaseId: string;
  kind: "opening" | "scene" | "user" | "fixed" | "ending";
  flowType: "introduction" | "chapter_content" | "chapter_ending_check" | "free_runtime";
  summary: string;
  runtimeFacts: string[];
  summarySource: "phase" | "ai" | "memory" | "system";
  memorySummary: string;
  memoryFacts: string[];
  updateTime: number;
  status: "idle" | "active" | "waiting_input" | "completed";
  allowedRoles: string[];
  userNodeId: string;
}

// Stage 进度状态
export type StageProgressStatus = "" | "i" | "s" | "f";
// "": 未开始
// "i": 进行中
// "s": 完成
// "f": 失败

// Stage 进度项
export interface StageProgressItem {
  index: number;
  label: string;
  status: StageProgressStatus;
}

// Stage 进度列表
export interface StageProgress {
  phaseId: string;
  phaseLabel: string;
  stages: StageProgressItem[];
}

export interface RuntimeEventDigestState {
  eventIndex: number;
  eventKind: RuntimeCurrentEventState["kind"];
  eventFlowType: RuntimeDynamicEventState["flowType"];
  eventSummary: string;
  eventFacts: string[];
  eventStatus: RuntimeCurrentEventState["status"];
  summarySource: RuntimeDynamicEventState["summarySource"];
  memorySummary: string;
  memoryFacts: string[];
  updateTime: number;
  allowedRoles: string[];
  userNodeId: string;
  // Stage 进度信息
  stageProgress: StageProgress | null;
}

export interface RuntimeEventViewState {
  currentEventDigest: RuntimeEventDigestState;
  eventDigestWindow: RuntimeEventDigestState[];
  eventDigestWindowText: string;
  // 包含所有事件的 stage 进度（用于 UI 显示完整事件链）
  allEventStageProgress: StageProgress[];
}

// 根据事件类型和 phase 信息推断运行时事件所属的流程类型，
// 供事件窗口、编排输入和日志展示统一使用。
function resolveRuntimeEventFlowType(input: {
  eventKind: RuntimeCurrentEventState["kind"];
  phaseId?: string | null;
}): RuntimeDynamicEventState["flowType"] {
  if (input.eventKind === "opening") return "introduction";
  if (input.eventKind === "fixed" || input.eventKind === "ending") return "chapter_ending_check";
  if (!String(input.phaseId || "").trim()) return "free_runtime";
  return "chapter_content";
}

export interface RuntimeEventViewOptions {
  windowSize?: number | null;
  includeMemory?: boolean | null;
  summaryLimit?: number | null;
  factLimit?: number | null;
  memoryFactLimit?: number | null;
}

export interface ResolvedRuntimeEventViewOptions {
  windowSize: number;
  includeMemory: boolean;
  summaryLimit: number;
  factLimit: number;
  memoryFactLimit: number;
}

export const DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS: ResolvedRuntimeEventViewOptions = {
  windowSize: 10,
  includeMemory: true,
  summaryLimit: 60,
  factLimit: 2,
  memoryFactLimit: 2,
};

export interface ChapterRuntimeUserNode {
  id: string;
  label: string;
  triggerHint: string;
  promptRole: string;
  promptText: string;
  suggestions: string[];
}

// Phase 内的 stage 定义，逐条线性推进
export interface ChapterRuntimeStage {
  id: string;
  label: string;
  kind: "scene" | "user";
  targetSummary: string;
  userNodeId: string | null;
  body: string;
  // 用户发言次数要求：达到指定次数后推进到下一阶段
  userSpeakRequired?: number | null;
}

export interface ChapterRuntimePhase {
  id: string;
  label: string;
  kind: "opening" | "scene" | "user" | "fixed";
  targetSummary: string;
  stages: ChapterRuntimeStage[]; // phase 内的 stage 列表，逐条线性推进
  userNodeId: string | null;
  allowedSpeakers: string[];
  nextPhaseIds: string[];
  defaultNextPhaseId: string | null;
  requiredEventIds: string[];
  completionEventIds: string[];
  advanceSignals: string[];
  relatedFixedEventIds: string[];
}

export interface ChapterRuntimeOutline {
  openingMessages: Array<{
    role: string;
    roleType: string;
    content: string;
  }>;
  phases: ChapterRuntimePhase[];
  userNodes: ChapterRuntimeUserNode[];
  fixedEvents: Array<{
    id: string;
    label: string;
    requiredBeforeFinish: boolean;
    conditionExpr?: unknown;
  }>;
  endingRules: {
    success: string[];
    failure: string[];
    nextChapterId: number | null;
  };
}

const DEFAULT_PLAYER_ROLE: JsonRecord = {
  id: "player",
  name: "用户",
  roleType: "player",
  description: "用户在故事中的主视角角色",
  avatarImagePrompt: "",
  attributes: {},
};

const DEFAULT_NARRATOR_ROLE: JsonRecord = {
  id: "narrator",
  name: "旁白",
  roleType: "narrator",
  description: "负责环境推进、规则提示与节奏控制",
  attributes: {},
};

// 判断任意 unknown 是否可以安全当作普通对象使用，
// 这是整份文件里所有 JSON 归一化的基础保护。
function isRecord(input: unknown): input is JsonRecord {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

// 将编辑器里可能出现的 string/number/boolean/object 统一压成可比较文本，
// 避免后续章节解析因为输入类型飘忽而出现 undefined/null 干扰。
function normalizeEditorText(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input.replace(/\r\n/g, "\n").trim();
  if (typeof input === "number" || typeof input === "boolean") return String(input).trim();
  try {
    return JSON.stringify(input).trim();
  } catch {
    return "";
  }
}

// 判断一个字符串是否只是 null/undefined 这类“空值文本”，
// 用于区分“真的填了内容”和“只是字符串化的空值”。
function isNullLikeText(input: string): boolean {
  const text = String(input || "").trim().toLowerCase();
  return !text || text === "null" || text === "undefined";
}

// 从章节正文里提取“开场白：角色：台词”结构，
// 兼容编辑器里把开场白直接写在 content 顶部的旧数据。
export function extractOpeningContentParts(input: unknown): ChapterOpeningParts | null {
  const text = normalizeEditorText(input);
  if (!text) return null;
  const match = text.match(/^开场白(?:\[(.+?)\]|([^\[\]:：\r\n]+))\s*[:：]\s*([^\r\n]*)(?:\r?\n)*/);
  if (!match) return null;
  const role = String(match[1] || match[2] || "").trim();
  const line = String(match[3] || "").trim();
  const body = text.slice(match[0].length).replace(/^\s*[\r\n]+/, "");
  if (!role && !line) return null;
  return { role, line, body };
}

// 提取正文里第一条 `@角色: 台词` 结构化对白，
// 主要用于章节解析和自动补齐运行时首个对白事件。
export function extractFirstChapterDialogueLine(input: unknown): ChapterDialogueLine | null {
  const text = normalizeEditorText(input);
  if (!text) return null;
  const paragraphs = splitParagraphs(text);
  for (const paragraph of paragraphs) {
    const lines = String(paragraph || "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((item) => item.trim())
      .filter(Boolean);
    for (const line of lines) {
      const matched = line.match(/^@([^:\n：]+)\s*[:：]\s*(.+)$/);
      if (!matched) continue;
      const role = String(matched[1] || "").trim();
      const content = String(matched[2] || "").trim();
      if (!role || !content) continue;
      return {
        role,
        line: content,
      };
    }
  }
  return null;
}

// 将长文本按空行切成逻辑段落，
// 后续章节提纲、开场白清洗、运行时 section 提取都复用它。
function splitParagraphs(input: string): string[] {
  return String(input || "")
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

// 把任意标题/标签压成稳定 runtime key，
// 便于生成 phase/userNode/fixedEvent 等可复用 ID。
function slugifyRuntimeKey(input: unknown, fallback: string): string {
  const text = normalizeEditorText(input)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return text || fallback;
}

// 解析正文里 `- 建议项` 列表，提取为用户建议数组。
function normalizeSuggestionList(input: string): string[] {
  return String(input || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((item) => item.trim())
    .filter((item) => /^[-*]\s+/.test(item))
    .map((item) => item.replace(/^[-*]\s+/, "").trim())
    .filter(Boolean);
}

// 将一段正文压缩成适合事件摘要展示的短文本。
// 这里不能再把 `@旁白：` 这类显式说话者标记直接删掉，否则运行时 phase/事件摘要会丢失“谁在说”的关键信息。
function normalizeRuntimeSummary(input: string, fallback: string): string {
  const text = String(input || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const dialogueMatched = line.match(/^@([^:\n：]+)\s*[:：]\s*(.+)$/);
      if (dialogueMatched) {
        const speaker = String(dialogueMatched[1] || "").trim();
        const content = String(dialogueMatched[2] || "").trim();
        return speaker && content ? `@${speaker}：${content}` : line;
      }
      return line.replace(/^[-*]\s+/, "").trim();
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, 80) || fallback;
}

// 将单行正文统一格式化。
// 作用：
// 1. 把 `@角色:内容` 统一成稳定的 `@角色：内容` 格式；
// 2. 清掉列表项前缀，避免 phase 摘要里出现多余的 `-` / `*`；
// 3. 供多行 phase 摘要与对白信号复用，保证运行时文本一致。
function formatRuntimeDisplayLine(input: string): string {
  const line = String(input || "").trim();
  if (!line) return "";
  const dialogueMatched = line.match(/^@([^:\n：]+)\s*[:：]\s*(.+)$/);
  if (dialogueMatched) {
    const speaker = String(dialogueMatched[1] || "").trim();
    const content = String(dialogueMatched[2] || "").trim();
    return speaker && content ? `@${speaker}：${content}` : line;
  }
  return line.replace(/^[-*]\s+/, "").trim();
}

// 将正文整理成“保留换行”的运行时摘要。
// phase.targetSummary 需要保留逐行结构，否则像：
// `@旁白 ... @萧炎 ... @某男子 ...`
// 这种多角色串联场景会被压成一整行，后续编排与事件推进无法识别当前到底轮到谁。
function normalizeRuntimeMultilineSummary(input: string, fallback: string): string {
  const lines = String(input || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => formatRuntimeDisplayLine(line))
    .filter(Boolean);
  return lines.join("\n").trim() || fallback;
}

// 去重并截断 phase 的推进信号，
// 防止正文太长时把 advanceSignals 塞爆。
function normalizePhaseSignalList(input: unknown[]): string[] {
  return Array.from(new Set(
    (Array.isArray(input) ? input : [])
      .map((item) => normalizeEditorText(item))
      .filter(Boolean)
      // 纯“旁白/用户/系统”这类角色占位词过宽，
      // 一旦被塞进 advanceSignals，就会在任意发言时误触发 phase 推进。
      .filter((item) => !isOverBroadPhaseSignal(item))
      .map((item) => item.slice(0, 80)),
  ));
}

// 过滤过宽的通用角色名信号，避免“只要旁白说话就进入下一事件”这类误推进。
function isOverBroadPhaseSignal(input: string): boolean {
  const text = normalizeEditorText(input).toLowerCase();
  if (!text) return false;
  return [
    "旁白",
    "用户",
    "系统",
    "narrator",
    "player",
    "system",
  ].includes(text);
}

// 将指令参数按换行、逗号、分号等分隔成数组，
// 供 `@phase_next`、`@allowed_speakers` 这类行内 DSL 复用。
function splitRuntimeDirectiveItems(input: string): string[] {
  return String(input || "")
    .replace(/\r\n/g, "\n")
    .split(/[\n,，;；|]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

// 为用户节点生成统一的运行时完成标记。
function getUserNodeRuntimeMarker(userNodeId: string): string {
  return `user_node:${String(userNodeId || "").trim()}`;
}

// 为 phase 生成统一的运行时完成标记。
function getPhaseRuntimeMarker(phaseId: string): string {
  return `phase:${String(phaseId || "").trim()}`;
}

// 判断 section 标题是否是“用户行动/用户节点”一类交互段，
// 决定该段在运行时应转成 user phase。
function isUserNodeHeading(input: string): boolean {
  const h = String(input || "");
  // ##标题 / ###用户发言 格式也支持
  return /用户行动|用户交互|用户节点|唯一干预机会|用户发言/u.test(h);
}

// 判断 section 标题是否显式声明为“非事件”说明块。
// 这类块允许作者写补充说明、任务备注或编写提示，但不能进入运行时事件系统。
function isNonEventHeading(input: string): boolean {
  const heading = String(input || "").trim();
  if (!heading) return false;
  return /^非事件(?:\s*[:：].*)?$/u.test(heading);
}

// 将 markdown 风格的 `## 标题` 正文切成运行时 section，
// 章节运行时提纲解析完全依赖这个分段结果。
// 改造：### 子标题作为 stage 收集到 phase 内，不再拆成独立 section
function extractRuntimeSections(input: unknown): Array<{ heading: string; body: string; stages: Array<{ heading: string; body: string }> }> {
  const text = normalizeEditorText(input);
  if (!text) return [];
  const sections: Array<{ heading: string; body: string; stages: Array<{ heading: string; body: string }> }> = [];

  // 第一步：识别所有 ## 一级标题
  const h2Regex = /^##(?!#)\s*(.+)$/gm;
  const h2Matches = Array.from(text.matchAll(h2Regex));

  for (let i = 0; i < h2Matches.length; i += 1) {
    const current = h2Matches[i];
    const next = h2Matches[i + 1];
    const bodyStart = (current.index ?? 0) + current[0].length;
    const bodyEnd = next?.index ?? text.length;
    const sectionBody = text.slice(bodyStart, bodyEnd).trim();

    // 第二步：如果 ## 下有 ### 子标题，收集为 stages
    const h3Regex = /^###(?!#)\s*(.+)$/gm;
    const h3Matches = Array.from(sectionBody.matchAll(h3Regex));

    if (h3Matches.length > 0) {
      // 有 ### 子标题：收集为 stages，不再拆成多个 section
      const stages: Array<{ heading: string; body: string }> = [];
      for (let j = 0; j < h3Matches.length; j += 1) {
        const h3Current = h3Matches[j];
        const h3Next = h3Matches[j + 1];
        const h3BodyStart = (h3Current.index ?? 0) + h3Current[0].length;
        const h3BodyEnd = h3Next?.index ?? sectionBody.length;
        stages.push({
          heading: String(h3Current[1] || "").trim(),
          body: sectionBody.slice(h3BodyStart, h3BodyEnd).trim(),
        });
      }
      sections.push({
        heading: String(current[1] || "").trim(),
        body: sectionBody,
        stages,
      });
    } else {
      // 无 ###：整个 ## body 作为一个 section，stages 为空
      sections.push({
        heading: String(current[1] || "").trim(),
        body: sectionBody,
        stages: [],
      });
    }
  }

  return sections;
}

// 解析 section 正文里的运行时指令行，
// 把允许角色、下一阶段、阶段信号等 DSL 从正文里剥离出来。
function parsePhaseDirectiveLines(input: string): {
  cleanedBody: string;
  allowedSpeakers: string[];
  nextPhaseRefs: string[];
  defaultNextPhaseRef: string | null;
  requiredEventIds: string[];
  completionEventIds: string[];
  advanceSignals: string[];
  relatedFixedEventIds: string[];
  userSpeakRequired: number | null;
} {
  const lines = String(input || "").replace(/\r\n/g, "\n").split("\n");
  const cleanedLines: string[] = [];
  const allowedSpeakers: string[] = [];
  const nextPhaseRefs: string[] = [];
  let defaultNextPhaseRef = "";
  const requiredEventIds: string[] = [];
  const completionEventIds: string[] = [];
  const advanceSignals: string[] = [];
  const relatedFixedEventIds: string[] = [];
  let userSpeakRequired: number | null = null;
  for (const rawLine of lines) {
    const line = String(rawLine || "").trim();
    if (!line) {
      cleanedLines.push(rawLine);
      continue;
    }
    let matched = line.match(/^@(?:下一阶段|phase_next)\s*[:：]\s*(.+)$/i);
    if (matched) {
      nextPhaseRefs.push(...splitRuntimeDirectiveItems(String(matched[1] || "")));
      continue;
    }
    matched = line.match(/^@(?:默认下一阶段|default_next_phase)\s*[:：]\s*(.+)$/i);
    if (matched) {
      defaultNextPhaseRef = splitRuntimeDirectiveItems(String(matched[1] || ""))[0] || "";
      continue;
    }
    matched = line.match(/^@(?:允许角色|allowed_speakers)\s*[:：]\s*(.+)$/i);
    if (matched) {
      allowedSpeakers.push(...splitRuntimeDirectiveItems(String(matched[1] || "")));
      continue;
    }
    matched = line.match(/^@(?:阶段前置|phase_requires)\s*[:：]\s*(.+)$/i);
    if (matched) {
      requiredEventIds.push(...splitRuntimeDirectiveItems(String(matched[1] || "")));
      continue;
    }
    matched = line.match(/^@(?:阶段完成|phase_completion)\s*[:：]\s*(.+)$/i);
    if (matched) {
      completionEventIds.push(...splitRuntimeDirectiveItems(String(matched[1] || "")));
      continue;
    }
    matched = line.match(/^@(?:阶段信号|phase_signals)\s*[:：]\s*(.+)$/i);
    if (matched) {
      advanceSignals.push(...splitRuntimeDirectiveItems(String(matched[1] || "")));
      continue;
    }
    matched = line.match(/^@(?:关联结果|phase_fixed_events)\s*[:：]\s*(.+)$/i);
    if (matched) {
      relatedFixedEventIds.push(...splitRuntimeDirectiveItems(String(matched[1] || "")));
      continue;
    }
    // 解析 "用户发言N次" 规则
    matched = line.match(/用户发言\s*(\d+)\s*次/i);
    if (matched) {
      userSpeakRequired = parseInt(matched[1], 10);
      // 从 cleanedBody 中移除这行指令
      continue;
    }
    cleanedLines.push(rawLine);
  }
  return {
    cleanedBody: cleanedLines.join("\n").trim(),
    allowedSpeakers: Array.from(new Set(allowedSpeakers)),
    nextPhaseRefs: Array.from(new Set(nextPhaseRefs)),
    defaultNextPhaseRef: defaultNextPhaseRef.trim() || null,
    requiredEventIds: Array.from(new Set(requiredEventIds)),
    completionEventIds: Array.from(new Set(completionEventIds)),
    advanceSignals: normalizePhaseSignalList(advanceSignals),
    relatedFixedEventIds: Array.from(new Set(relatedFixedEventIds)),
    userSpeakRequired,
  };
}

// 将“阶段标题/slug/id”这类引用解析成真实 phaseId，
// 让正文里写的人类可读名称能正确指向运行时 phase。
function resolvePhaseReference(
  input: unknown,
  phases: Array<{ id: string; label: string }>,
): string | null {
  const raw = normalizeEditorText(input);
  if (!raw) return null;
  const normalizedRaw = raw.toLowerCase();
  const slug = slugifyRuntimeKey(raw, "");
  const matched = phases.find((item) => {
    const id = String(item.id || "").trim();
    const label = String(item.label || "").trim();
    return id === raw
      || id.toLowerCase() === normalizedRaw
      || label === raw
      || label.toLowerCase() === normalizedRaw
      || slugifyRuntimeKey(label, "") === slug;
  });
  return matched?.id || null;
}

// 从正文 section 中抽取用户节点定义，
// 用户节点会被挂到对应 user phase，用于后续等待输入和完成判定。
function extractRuntimeUserNodesFromContent(input: unknown): ChapterRuntimeUserNode[] {
  return extractRuntimeSections(input)
    // `## 非事件` 只作为章节编写说明存在，不能被识别成可交互用户节点。
    .filter((section) => !isNonEventHeading(section.heading))
    .filter((section) => isUserNodeHeading(section.heading))
    .map((section, index) => {
      const phaseDirectives = parsePhaseDirectiveLines(section.body);
      const promptRoleMatch = phaseDirectives.cleanedBody.match(/@([^:\n：]+)\s*[:：]/);
      return {
        id: `user_node_${index + 1}_${slugifyRuntimeKey(section.heading, String(index + 1))}`,
        label: section.heading,
        triggerHint: section.heading,
        promptRole: String(promptRoleMatch?.[1] || "系统").trim() || "系统",
        promptText: phaseDirectives.cleanedBody,
        suggestions: normalizeSuggestionList(phaseDirectives.cleanedBody),
      };
    });
}

// 从正文 section 的对白里提取角色和短句信号，
// 用于自动补足 phase 的推进信号，减少章节作者显式配置成本。
function extractDialogueSignalsFromSectionBody(input: string): string[] {
  const lines = String(input || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((item) => formatRuntimeDisplayLine(item))
    .filter(Boolean);
  const signals: string[] = [];
  for (const line of lines) {
    const matched = line.match(/^@([^:\n：]+)\s*[:：]\s*(.+)$/);
    if (!matched) continue;
    // phase 自动信号必须保留完整“角色 + 台词”结构，
    // 否则多角色开场被压成一段宽文本后，会让事件判断无法分辨谁已经发言。
    signals.push(line);
  }
  return normalizePhaseSignalList(signals);
}

// 为 phase 生成自动推进信号。
// 优先使用“事件标题 + 逐条对白”这种窄信号；只有正文没有对白时，
// 才回退到“事件标题 + 多行摘要”，避免再把整段内容压成一个宽匹配字符串。
function buildPhaseAdvanceSignals(input: {
  heading: string;
  body: string;
  explicitSignals: string[];
}): string[] {
  const heading = String(input.heading || "").trim();
  const titleSignal = heading ? `事件标题：${heading}` : "";
  const dialogueSignals = extractDialogueSignalsFromSectionBody(input.body);
  if (dialogueSignals.length > 0) {
    return normalizePhaseSignalList([
      titleSignal,
      ...input.explicitSignals,
      ...dialogueSignals,
    ]);
  }
  return normalizePhaseSignalList([
    titleSignal,
    normalizeRuntimeMultilineSummary(input.body, heading || "阶段"),
    ...input.explicitSignals,
  ]);
}

// 用 section 文本去猜测和哪些固定结果事件相关，
// 这是旧章节没有显式 `relatedFixedEventIds` 时的兜底关联策略。
function collectRelatedFixedEventIds(
  section: { heading: string; body: string },
  fixedEvents: ChapterRuntimeOutline["fixedEvents"],
): string[] {
  const sectionText = normalizeRuntimeSummary(`${section.heading}\n${section.body}`, section.heading);
  return fixedEvents
    .filter((item) => {
      const label = String(item.label || "").trim();
      if (!label) return false;
      return sectionText.includes(label) || label.includes(section.heading) || section.heading.includes(label);
    })
    .map((item) => item.id);
}

// 将章节正文解析成运行时 phase 列表。
// 如果章节作者没有显式写 runtimeOutline.phases，这里会根据 section 自动生成。
// 改造：### 子标题作为 stage 收集到 phase.stages 中
function extractRuntimePhasesFromContent(
  input: unknown,
  userNodes: ChapterRuntimeUserNode[],
  fixedEvents: ChapterRuntimeOutline["fixedEvents"],
): ChapterRuntimePhase[] {
  const sections = extractRuntimeSections(input)
    // `## 非事件` 是纯说明块，不参与 phase 生成，也不应该进入事件推进链。
    .filter((section) => !isNonEventHeading(section.heading));
  if (!sections.length) return [];
  const phaseDrafts: Array<ChapterRuntimePhase & {
    nextPhaseRefs: string[];
    defaultNextPhaseRef: string | null;
  }> = [];
  let userNodeCursor = 0;
  let previousPhaseId = "";
  sections.forEach((section, index) => {
    const phaseDirectives = parsePhaseDirectiveLines(section.body);
    const isUserPhase = isUserNodeHeading(section.heading);
    const userNode = isUserPhase ? userNodes[userNodeCursor] || null : null;
    if (isUserPhase) {
      userNodeCursor += 1;
    }
    const phaseId = `phase_${index + 1}_${slugifyRuntimeKey(section.heading, String(index + 1))}`;
    const relatedFixedEventIds = phaseDirectives.relatedFixedEventIds.length
      ? phaseDirectives.relatedFixedEventIds
      : collectRelatedFixedEventIds({
        heading: section.heading,
        body: phaseDirectives.cleanedBody,
      }, fixedEvents);

    // 构建 stages 列表
    const stages: ChapterRuntimeStage[] = [];
    if (section.stages.length > 0) {
      // 有 stages：逐个构建
      section.stages.forEach((stage, stageIndex) => {
        const stageDirectives = parsePhaseDirectiveLines(stage.body);
        const isUserStage = isUserNodeHeading(stage.heading);
        const stageUserNode = isUserStage ? userNodes[userNodeCursor] || null : null;
        if (isUserStage) {
          userNodeCursor += 1;
        }
        stages.push({
          id: `${phaseId}_stage_${stageIndex + 1}_${slugifyRuntimeKey(stage.heading, String(stageIndex + 1))}`,
          label: stage.heading || `步骤 ${stageIndex + 1}`,
          kind: isUserStage ? "user" : "scene",
          targetSummary: normalizeRuntimeMultilineSummary(
            stageDirectives.cleanedBody,
            stage.heading || `步骤 ${stageIndex + 1}`,
          ),
          userNodeId: stageUserNode?.id || null,
          body: stageDirectives.cleanedBody,
          // B 修复：用户发言阶段若作者未显式配置 userSpeakRequired，默认要求 1 次发言。
          // 兜底逻辑：仅当 (1) 阶段是 user 阶段 且 (2) 作者未配置 (null) 且 (3) 标题含"用户/发言"字样 才生效。
          // 作者显式设为 0/null/具体数字 时不受影响。
          userSpeakRequired: (() => {
            if (stageDirectives.userSpeakRequired !== null && stageDirectives.userSpeakRequired !== undefined) {
              return stageDirectives.userSpeakRequired;
            }
            const headingLower = String(stage.heading || "").toLowerCase();
            if (isUserStage && (headingLower.includes("用户") || headingLower.includes("发言"))) {
              return 1;
            }
            return stageDirectives.userSpeakRequired;
          })(),
        });
      });
    }

    // phase 的 kind 保持 "scene"，因为 stage 推进由事件进度检测器决定
    // user phase 的判断由 advanceChapterProgressAfterNarrative 中的 stage.kind === "user" 处理
    const phaseKind = isUserPhase && stages.length === 0 ? "user" : "scene";

    // phase 的 targetSummary 汇总所有 stage 的摘要
    const phaseTargetSummary = stages.length > 0
      ? stages.map((s) => s.label).join(" → ")
      : normalizeRuntimeMultilineSummary(
          phaseDirectives.cleanedBody,
          section.heading || `阶段 ${index + 1}`,
        );

    // phase 的 userNodeId 取最后一个 user stage 的 userNodeId
    const lastUserStage = stages.length > 0
      ? [...stages].reverse().find((s) => s.kind === "user")
      : null;
    const phaseUserNodeId = lastUserStage?.userNodeId || userNode?.id || null;

    phaseDrafts.push({
      id: phaseId,
      label: section.heading || `阶段 ${index + 1}`,
      kind: phaseKind,
      targetSummary: phaseTargetSummary,
      stages,
      userNodeId: phaseUserNodeId,
      allowedSpeakers: Array.from(new Set([
        ...phaseDirectives.allowedSpeakers,
        ...(isUserPhase ? [userNode?.promptRole || "系统"] : []),
      ].filter(Boolean))),
      nextPhaseIds: [],
      defaultNextPhaseId: null,
    // 没有显式前置时，默认顺序串联上一个 phase，
    // 这样普通章节只写正文也能形成线性推进链。
      requiredEventIds: phaseDirectives.requiredEventIds.length
        ? phaseDirectives.requiredEventIds
        : (previousPhaseId ? [getPhaseRuntimeMarker(previousPhaseId)] : []),
      // user phase 默认由对应 userNode 完成；scene phase 默认由关联 fixedEvent/信号推进。
      completionEventIds: phaseDirectives.completionEventIds.length
        ? phaseDirectives.completionEventIds
        : (isUserPhase
          ? (userNode?.id ? [getUserNodeRuntimeMarker(userNode.id)] : [])
          : relatedFixedEventIds),
      advanceSignals: buildPhaseAdvanceSignals({
        heading: section.heading || `阶段 ${index + 1}`,
        body: phaseDirectives.cleanedBody,
        explicitSignals: phaseDirectives.advanceSignals,
      }),
      relatedFixedEventIds,
      nextPhaseRefs: phaseDirectives.nextPhaseRefs,
      defaultNextPhaseRef: phaseDirectives.defaultNextPhaseRef,
    });
    previousPhaseId = phaseId;
  });
  return phaseDrafts.map((draft, index) => {
    const sequentialNextId = phaseDrafts[index + 1]?.id || null;
    const nextPhaseIds = draft.nextPhaseRefs
      .map((item) => resolvePhaseReference(item, phaseDrafts))
      .filter((item): item is string => Boolean(item));
    // 没写下一阶段时，按正文顺序串成默认流程，保证运行时不会断链。
    const defaultNextPhaseId = resolvePhaseReference(draft.defaultNextPhaseRef, phaseDrafts)
      || nextPhaseIds[0]
      || sequentialNextId;
    return {
      id: draft.id,
      label: draft.label,
      kind: draft.kind,
      targetSummary: draft.targetSummary,
      stages: draft.stages,
      userNodeId: draft.userNodeId,
      allowedSpeakers: draft.allowedSpeakers,
      nextPhaseIds: nextPhaseIds.length ? Array.from(new Set(nextPhaseIds)) : (sequentialNextId ? [sequentialNextId] : []),
      defaultNextPhaseId,
      requiredEventIds: draft.requiredEventIds,
      completionEventIds: draft.completionEventIds,
      advanceSignals: draft.advanceSignals,
      relatedFixedEventIds: draft.relatedFixedEventIds,
    };
  });
}

interface CompletionConditionArtifacts {
  fixedEvents: ChapterRuntimeOutline["fixedEvents"];
  successEventIds: string[];
  failureEventIds: string[];
}

// 将“成功条件（失败条件）”这种一行写法拆成 success/failure 两段，
// 兼容编辑器里常见的自然语言配置。
function splitCompletionConditionText(input: string): {
  successText: string;
  failureText: string;
} {
  const rawText = String(input || "").trim();
  if (!rawText) {
    return {
      successText: "",
      failureText: "",
    };
  }
  const matched = rawText.match(/^(.*?)[（(]\s*([^()（）]+?)\s*[)）]\s*$/);
  if (!matched) {
    return {
      successText: rawText,
      failureText: "",
    };
  }
  const successText = String(matched[1] || "").trim();
  const failureText = String(matched[2] || "").trim();
  if (!successText || !failureText || !/失败|fail|failed|failure/iu.test(failureText)) {
    return {
      successText: rawText,
      failureText: "",
    };
  }
  return {
    successText,
    failureText,
  };
}

// 将中文数字/阿拉伯数字的“几次”解析成 number，
// 主要服务于“输入不符合要求 3 次即失败”这类章节规则。
function parseChineseCountToken(input: string): number | null {
  const text = String(input || "").trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  const digits: Record<string, number> = {
    "零": 0,
    "一": 1,
    "二": 2,
    "两": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
    "十": 10,
  };
  if (text === "十") return 10;
  if (/^十[一二三四五六七八九]$/.test(text)) {
    return 10 + (digits[text.slice(1)] || 0);
  }
  if (/^[一二三四五六七八九]十$/.test(text)) {
    return (digits[text[0]] || 0) * 10;
  }
  if (/^[一二三四五六七八九]十[一二三四五六七八九]$/.test(text)) {
    return (digits[text[0]] || 0) * 10 + (digits[text[2]] || 0);
  }
  return digits[text] ?? null;
}

// 从自然语言结束条件中推断出隐式结构化条件表达式，
// 让“姓名/性别/年龄输入完成”与“失败 N 次”能落到状态字段上，而不是纯文本猜测。
function buildImplicitConditionExprFromText(input: unknown): unknown | null {
  const normalized = normalizeConditionText(input);
  if (!normalized) return null;
  const asksIdentity =
    (normalized.includes("输入") || normalized.includes("填写") || normalized.includes("提供") || normalized.includes("告知") || normalized.includes("绑定"))
    && (normalized.includes("姓名") || normalized.includes("名称") || normalized.includes("名字"))
    && normalized.includes("性别")
    && normalized.includes("年龄");
  const mentionsIdentityBound =
    (normalized.includes("身份绑定") || normalized.includes("绑定身份") || normalized.includes("完成绑定"))
    && (normalized.includes("姓名") || normalized.includes("名称") || normalized.includes("性别") || normalized.includes("年龄"));
  if (asksIdentity || mentionsIdentityBound) {
    return {
      type: "equals",
      field: "state.player.identity_bound",
      value: true,
    };
  }
  const asksIdentityFailure =
    (normalized.includes("失败") || normalized.includes("错误"))
    && /([0-9一二三四五六七八九十两]+)次/.test(normalized)
    && (normalized.includes("姓名") || normalized.includes("名称") || normalized.includes("性别") || normalized.includes("年龄") || normalized.includes("角色创建"));
  if (asksIdentityFailure) {
    const countToken = normalized.match(/([0-9一二三四五六七八九十两]+)次/)?.[1] || "";
    const requiredAttempts = parseChineseCountToken(countToken);
    if (requiredAttempts != null) {
      return {
        type: "gte",
        field: "state.player.identity_invalid_attempts",
        value: requiredAttempts,
      };
    }
    return {
      type: "state_text_contains_all",
      value: ["失败", "名称", "性别", "年龄"],
    };
  }
  return null;
}

// 把 completionCondition 归一化成 fixedEvents + success/failure 事件集合，
// 这是把自然语言章节结局桥接到运行时事件系统的关键入口。
function normalizeCompletionConditionArtifacts(input: unknown): CompletionConditionArtifacts {
  const condition = tryParseCondition(input);
  const fixedEvents: ChapterRuntimeOutline["fixedEvents"] = [];
  const successEventIds: string[] = [];
  const failureEventIds: string[] = [];
  const appendFixedEvent = (label: unknown, requiredBeforeFinish: boolean, bucket: string[]) => {
    const text = String(label || "").trim();
    if (!text) return;
    const id = `fixed_event_${slugifyRuntimeKey(text, requiredBeforeFinish ? "success" : "failure")}`;
    const conditionExpr = buildImplicitConditionExprFromText(text);
    if (!bucket.includes(id)) {
      bucket.push(id);
    }
    // 每条自然语言结束条件都会转成固定事件，
    // 后续运行时只需要判断 fixedEvent 是否命中即可。
    if (!fixedEvents.some((item) => item.id === id)) {
      fixedEvents.push({
        id,
        label: text,
        requiredBeforeFinish,
        conditionExpr,
      });
    }
  };

  if (typeof condition === "string" && condition.trim()) {
    const branches = splitCompletionConditionText(condition);
    appendFixedEvent(branches.successText, true, successEventIds);
    appendFixedEvent(branches.failureText, false, failureEventIds);
    return {
      fixedEvents,
      successEventIds,
      failureEventIds,
    };
  }

  if (isRecord(condition)) {
    const successCondition = condition.success ?? condition.pass ?? condition.result ?? condition.outcome;
    const failureCondition = condition.failure ?? condition.failed ?? condition.fail;
    if (typeof successCondition === "string" && successCondition.trim()) {
      const branches = splitCompletionConditionText(successCondition);
      appendFixedEvent(branches.successText, true, successEventIds);
      appendFixedEvent(branches.failureText, false, failureEventIds);
    }
    if (typeof failureCondition === "string" && failureCondition.trim()) {
      appendFixedEvent(failureCondition, false, failureEventIds);
    }
  }

  return {
    fixedEvents,
    successEventIds,
    failureEventIds,
  };
}

// 从 completionCondition 直接生成固定事件列表，
// 供旧代码需要 fixedEvents 但不关心 success/failure 细节时使用。
function buildFixedEventsFromCompletionCondition(input: unknown): ChapterRuntimeOutline["fixedEvents"] {
  return normalizeCompletionConditionArtifacts(input).fixedEvents;
}

// 合并章节已有 fixedEvents 与 completionCondition 推导出的 fixedEvents，
// 既保留作者手写配置，也补齐自然语言转换出的规则。
function mergeRuntimeFixedEvents(
  existingFixedEvents: ChapterRuntimeOutline["fixedEvents"],
  generatedFixedEvents: ChapterRuntimeOutline["fixedEvents"],
): ChapterRuntimeOutline["fixedEvents"] {
  const merged: ChapterRuntimeOutline["fixedEvents"] = [];
  const append = (item: ChapterRuntimeOutline["fixedEvents"][number]) => {
    const label = String(item.label || "").trim();
    const id = String(item.id || "").trim();
    if (!label || !id) return;
    const existingIndex = merged.findIndex((entry) => entry.id === id);
    if (existingIndex >= 0) {
      merged[existingIndex] = {
        ...merged[existingIndex],
        ...item,
        requiredBeforeFinish: merged[existingIndex].requiredBeforeFinish || item.requiredBeforeFinish,
      };
      return;
    }
    merged.push({
      id,
      label,
      requiredBeforeFinish: item.requiredBeforeFinish !== false,
      conditionExpr: item.conditionExpr,
    });
  };
  existingFixedEvents.forEach(append);
  generatedFixedEvents.forEach(append);
  return merged;
}

// 将任意 runtimeOutline 输入压成标准运行时结构，
// 供数据库读取、接口输出、章节初始化统一复用。
export function normalizeChapterRuntimeOutline(input: unknown): ChapterRuntimeOutline {
  const base = parseJsonSafe<JsonRecord>(input, {});
  const openingMessages = Array.isArray(base.openingMessages)
    ? base.openingMessages
      .map((item) => ({
        role: String((item as any)?.role || "").trim(),
        roleType: String((item as any)?.roleType || "narrator").trim() || "narrator",
        content: String((item as any)?.content || "").trim(),
      }))
      .filter((item) => item.role && item.content)
    : [];
  const phases = Array.isArray(base.phases)
    ? base.phases.map((item, index) => {
      const rawStages = Array.isArray((item as any)?.stages) ? (item as any).stages : [];
      const stages: ChapterRuntimeStage[] = rawStages.map((stage: any, stageIndex: number) => ({
        id: String(stage?.id || `stage_${index + 1}_${stageIndex + 1}`).trim() || `stage_${index + 1}_${stageIndex + 1}`,
        label: String(stage?.label || `步骤 ${stageIndex + 1}`).trim() || `步骤 ${stageIndex + 1}`,
        kind: ["scene", "user"].includes(String(stage?.kind || "").trim())
          ? String(stage?.kind || "").trim() as ChapterRuntimeStage["kind"]
          : "scene",
        targetSummary: String(stage?.targetSummary || "").trim(),
        userNodeId: String(stage?.userNodeId || "").trim() || null,
        body: String(stage?.body || "").trim(),
      }));
      return {
        id: String((item as any)?.id || `phase_${index + 1}`).trim() || `phase_${index + 1}`,
        label: String((item as any)?.label || `阶段 ${index + 1}`).trim() || `阶段 ${index + 1}`,
        kind: ["opening", "scene", "user", "fixed"].includes(String((item as any)?.kind || "").trim())
          ? String((item as any)?.kind || "").trim() as ChapterRuntimePhase["kind"]
          : "scene",
        targetSummary: String((item as any)?.targetSummary || "").trim(),
        stages,
        userNodeId: String((item as any)?.userNodeId || "").trim() || null,
        allowedSpeakers: Array.isArray((item as any)?.allowedSpeakers)
          ? (item as any).allowedSpeakers.map((entry: unknown) => String(entry || "").trim()).filter(Boolean)
          : [],
        nextPhaseIds: Array.isArray((item as any)?.nextPhaseIds)
          ? (item as any).nextPhaseIds.map((entry: unknown) => String(entry || "").trim()).filter(Boolean)
          : [],
        defaultNextPhaseId: String((item as any)?.defaultNextPhaseId || "").trim() || null,
        requiredEventIds: Array.isArray((item as any)?.requiredEventIds)
          ? (item as any).requiredEventIds.map((entry: unknown) => String(entry || "").trim()).filter(Boolean)
          : [],
        completionEventIds: Array.isArray((item as any)?.completionEventIds)
          ? (item as any).completionEventIds.map((entry: unknown) => String(entry || "").trim()).filter(Boolean)
          : [],
        advanceSignals: Array.isArray((item as any)?.advanceSignals)
          ? (item as any).advanceSignals.map((entry: unknown) => String(entry || "").trim()).filter(Boolean)
          : [],
        relatedFixedEventIds: Array.isArray((item as any)?.relatedFixedEventIds)
          ? (item as any).relatedFixedEventIds.map((entry: unknown) => String(entry || "").trim()).filter(Boolean)
          : [],
      };
    })
    : [];
  const userNodes = Array.isArray(base.userNodes)
    ? base.userNodes.map((item, index) => ({
      id: String((item as any)?.id || `user_node_${index + 1}`).trim() || `user_node_${index + 1}`,
      label: String((item as any)?.label || "").trim(),
      triggerHint: String((item as any)?.triggerHint || "").trim(),
      promptRole: String((item as any)?.promptRole || "系统").trim() || "系统",
      promptText: String((item as any)?.promptText || "").trim(),
      suggestions: Array.isArray((item as any)?.suggestions)
        ? (item as any).suggestions.map((entry: unknown) => String(entry || "").trim()).filter(Boolean)
        : [],
    }))
    : [];
  const fixedEvents = Array.isArray(base.fixedEvents)
    ? base.fixedEvents.map((item, index) => ({
      id: String((item as any)?.id || `fixed_event_${index + 1}`).trim() || `fixed_event_${index + 1}`,
      label: String((item as any)?.label || "").trim(),
      requiredBeforeFinish: (item as any)?.requiredBeforeFinish !== false,
      conditionExpr: (() => {
        const rawExpr = tryParseCondition((item as any)?.conditionExpr);
        return rawExpr == null ? undefined : rawExpr;
      })(),
    })).filter((item) => item.label)
    : [];
  const endingRulesRaw = isRecord(base.endingRules) ? base.endingRules : {};
  const success = Array.isArray(endingRulesRaw.success)
    ? endingRulesRaw.success.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const failure = Array.isArray(endingRulesRaw.failure)
    ? endingRulesRaw.failure.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const nextChapterId = Number(endingRulesRaw.nextChapterId || 0);
  return {
    openingMessages,
    phases,
    userNodes,
    fixedEvents,
    endingRules: {
      success,
      failure,
      nextChapterId: Number.isFinite(nextChapterId) && nextChapterId > 0 ? nextChapterId : null,
    },
  };
}

// 自由章节没有结束条件，也不依赖 endingRules 切章。
// 这类章节在静态事件耗尽后，允许继续生成新的动态事件。
//
// ★ 概念边界（重要）：
// 「自由章节」是**章节属性**——只说明这一章没有完成条件/切章规则，
// 并不代表这一章的静态事件链不需要推进。
// 「自由模式」是**运行态**——只有静态事件链耗尽后才成立（见 isFreeRuntimeFlowState）。
// 两者不能混用：用章节属性去判断"要不要推进事件"，会让带静态事件链的自由章节
// 永远停在第一个事件上（事件进度判定被跳过 → 事件不推进）。
export function isFreeChapterRuntimeMode(chapter: any): boolean {
  if (!chapter) return false;
  const outline = normalizeChapterRuntimeOutline(chapter?.runtimeOutline);
  const normalizedFields = normalizeChapterFields({
    completionCondition: chapter?.completionCondition,
  });
  const hasCompletionCondition = normalizedFields.completionCondition != null;
  const hasEndingRules = Boolean(
    outline.endingRules.success.length
    || outline.endingRules.failure.length
    || Number(outline.endingRules.nextChapterId || 0) > 0,
  );
  return !hasCompletionCondition && !hasEndingRules;
}

/**
 * 判断运行态是否真正进入了「自由模式」。
 *
 * 判定依据（运行态，而不是章节属性）：
 * - 当前事件的 flowType 已是 `free_runtime`（事件链耗尽后由编排/任务系统写入）；或
 * - 章节没有静态 phase（天然没有事件链可推进）。
 *
 * 用法：凡是问"现在是不是自由模式"的都应该用这个；
 * `isFreeChapterRuntimeMode` 只回答"这一章有没有完成条件/切章规则"。
 *
 * @param state 会话运行态
 * @param chapter 当前章节（用于判断是否根本没有静态事件链）
 */
export function isFreeRuntimeFlowState(state: unknown, chapter?: any): boolean {
  if (!isRecord(state)) return false;
  const progress = readChapterProgressState(state);
  // ★ 运行态 flowType 的权威来源是 dynamicEvents 里当前事件那条记录
  //   （digest 是派生视图，state 里不一定有 currentEventDigest 字段）。
  const dynamicEvents = normalizeRuntimeDynamicEventList(state.dynamicEvents);
  const currentEventIndex = Number(progress.eventIndex || 0);
  const currentDynamicEvent = currentEventIndex > 0
    ? dynamicEvents.find((item) => Number(item.eventIndex) === currentEventIndex) || null
    : null;
  const flowType = String(
    currentDynamicEvent?.flowType
    || (isRecord(state.currentEventDigest) ? state.currentEventDigest.eventFlowType : "")
    || "",
  ).trim();
  if (flowType !== "free_runtime") {
    // 章节根本没有静态 phase 时，运行时也就没有事件链可推进，等价于自由模式。
    if (chapter) {
      const outline = normalizeChapterRuntimeOutline(chapter?.runtimeOutline);
      if (!outline.phases.length) return true;
    }
    return false;
  }
  // ★ 已经标成 free_runtime，还要确认静态事件链真的走完了。
  //   否则就是"提前进入自由模式"（例如历史会话里 phaseId 被清空、
  //   或者事件索引越界导致误判），此时应该回到静态链继续推进，而不是双轨停摆。
  if (chapter) {
    const outline = normalizeChapterRuntimeOutline(chapter?.runtimeOutline);
    if (outline.phases.length) {
      const completedEvents = Array.isArray(progress.completedEvents)
        ? progress.completedEvents.map((item) => String(item || "").trim())
        : [];
      const allPhasesCompleted = outline.phases.every((phase) => {
        const phaseId = String(phase?.id || "").trim();
        if (!phaseId) return true;
        return completedEvents.includes(`phase:${phaseId}`);
      });
      if (!allPhasesCompleted) return false;
    }
  }
  return true;
}

// ============================================================================
// P1-a 世界时钟（自由模式确定性时间推进）
//
// 设计目的：替代 P0 的 worldBreathing 从记忆文本关键词匹配时间的做法。
// 记忆文本每轮被记忆管理器重写，时间会倒流/凝固；改用 state.vars.worldClock
// 的确定性 tick 推进，时间单调循环，根除倒流。
//
// 边界（与叙事驱动力.md 一致）：
// - 仅自由模式推进 tick（isFreeChapterRuntimeMode）；章节模式时间由章节提纲控制。
// - 8 段时间循环：清晨/上午/正午/下午/黄昏/夜晚/深夜/午夜。
// - 纯机械 tick++，不做"过夜/几天后"关键词加速（待观察后再加）。
// - 天气按时段确定性映射，不用 Math.random，保证存档可复现。
// ============================================================================

/** 8 段时间槽，tick % 8 取下标 */
export const WORLD_TIME_SLOTS = [
  "清晨", "上午", "正午", "下午", "黄昏", "夜晚", "深夜", "午夜",
] as const;

/** 每个时段的默认天气，确定性映射 */
export const DEFAULT_WEATHER_BY_SLOT: Record<string, string> = {
  清晨: "晴",
  上午: "晴",
  正午: "晴",
  下午: "多云",
  黄昏: "多云",
  夜晚: "晴",
  深夜: "阴",
  午夜: "阴",
};

/** 公开的 weather 查表函数（3 模式共用） */
export function getWeatherForSlot(timeOfDay: string): string {
  return DEFAULT_WEATHER_BY_SLOT[timeOfDay] || "晴";
}

/** 把 0-23 小时映射到 8 段时间之一。现实同步模式用。 */
export function realHourToSlot(hour: number): string {
  const h = Number.isFinite(hour) ? Math.max(0, Math.min(23, Math.floor(hour))) : 12;
  if (h < 5) return "午夜";
  if (h < 7) return "清晨";
  if (h < 11) return "上午";
  if (h < 14) return "正午";
  if (h < 17) return "下午";
  if (h < 19) return "黄昏";
  if (h < 22) return "夜晚";
  return "深夜";
}

/** 时间模式：tick（轮转）| narrative（剧情推动）| realtime（现实同步） */
export type TimeMode = "tick" | "narrative" | "realtime" | "manual";

/** 天气模式：slot（按时段默认）| narrative（从剧情推断，留扩展位）| manual（手动覆盖，留扩展位） */
export type WeatherMode = "slot" | "narrative" | "manual";

/** 读 timeMode，默认 "narrative" */
export function readTimeMode(state: unknown): TimeMode {
  const root = isRecord(state) ? state : null;
  const vars = root && isRecord(root.vars) ? root.vars : null;
  const value = vars ? String(vars.timeMode || "").trim() : "";
  if (value === "tick" || value === "narrative" || value === "realtime" || value === "manual") return value as TimeMode;
  return "narrative";
}

/** 读 weatherMode，默认 "slot" */
export function readWeatherMode(state: unknown): WeatherMode {
  const root = isRecord(state) ? state : null;
  const vars = root && isRecord(root.vars) ? root.vars : null;
  const value = vars ? String(vars.weatherMode || "").trim() : "";
  if (value === "narrative" || value === "manual") return value;
  return "slot";
}

/**
 * 剧情推动模式：从最近文本里检测时间跳跃关键词，返回 tick 增量。
 * - +1：过夜/第二天/次日/翌日/睡了一觉
 * - +8*N：几天后/数日后/一周后（按数字 N 算）
 * - 命中多个取最大
 */
export function detectNarrativeTimeJump(text: string): number {
  const source = String(text || "");
  if (!source) return 0;
  let maxJump = 0;
  // 单时段跳跃（含各种"睡了X才醒来"变体）
  if (/(过夜|睡了一觉|次日|翌日|第二天|醒来时|睡了一夜|一夜后|才醒来)/.test(source)) {
    maxJump = Math.max(maxJump, 1);
  }
  // 多日跳跃（含 "X天后" / "X天才" / "X天才才" 等变体）
  const multiDayMatch = source.match(/((\d+|几|数)\s*)天\s*(后|才才|才|后才)/);
  if (multiDayMatch) {
    const numStr = multiDayMatch[2];
    let days = 1;
    if (/\d+/.test(numStr)) {
      days = parseInt(numStr, 10) || 1;
    } else if (numStr === "数") {
      days = 3;
    } else if (numStr === "几") {
      days = 2;
    }
    // 匹配 "X天后" 或 "X天才" 或 "X天才才" -> 多日跳跃
    maxJump = Math.max(maxJump, 8 * days);
  }
  // 多时段跳跃（不含 "后/才" 的 "X天" 靠得太近，如 "三天三夜"）
  const multiSlotMatch = source.match(/((\d+|几|数)\s*)天\s*(夜|早|午|昏|暮)/);
  if (multiSlotMatch) {
    maxJump = Math.max(maxJump, 1);
  }
  return maxJump;
}

/** 世界时钟状态结构 */
export interface WorldClockState {
  tick: number;
  timeOfDay: string;
  weather: string;
}

/**
 * 惰性读取世界时钟。老存档无 worldClock 时返回默认值（tick:0 / 清晨 / 晴），
 * 不写回 state（写回由 advanceWorldClock 负责）。
 */
export function readWorldClock(state: unknown): WorldClockState {
  const vars = (state && typeof state === "object")
    ? (state as Record<string, any>).vars
    : null;
  const clock = vars && typeof vars === "object"
    ? (vars as Record<string, any>).worldClock
    : null;
  const tick = Number.isFinite(Number(clock?.tick)) ? Number(clock.tick) : 0;
  const slotIndex = ((tick % WORLD_TIME_SLOTS.length) + WORLD_TIME_SLOTS.length) % WORLD_TIME_SLOTS.length;
  const rawTimeOfDay = String(clock?.timeOfDay || "").trim();
  const timeOfDay = rawTimeOfDay || WORLD_TIME_SLOTS[slotIndex];
  const rawWeather = String(clock?.weather || "").trim();
  const weather = rawWeather || DEFAULT_WEATHER_BY_SLOT[timeOfDay] || "晴";
  return { tick, timeOfDay, weather };
}

/**
 * 推进世界时钟 tick。仅自由模式生效；章节模式直接返回，不碰 state（零回归）。
 * 在编排完成、state 落库前调用（见 SessionService）。
 *
 * isFreeMode 由调用方基于 currentEvent.eventFlowType === "free_runtime" 计算传入，
 * 不依赖 chapter 字段完整性（playChapter 加载的字段可能不全，但编排层
 * 已经能确认 flow=free_runtime 时本轮就是自由模式）。
 */
export function advanceWorldClock(state: JsonRecord, isFreeMode: boolean): WorldClockState | null {
  if (!isFreeMode) return null;
  const clock = readWorldClock(state);
  const nextTick = clock.tick + 1;
  const slotIndex = ((nextTick % WORLD_TIME_SLOTS.length) + WORLD_TIME_SLOTS.length) % WORLD_TIME_SLOTS.length;
  const timeOfDay = WORLD_TIME_SLOTS[slotIndex];
  const weather = DEFAULT_WEATHER_BY_SLOT[timeOfDay] || "晴";
  const nextClock: WorldClockState = { tick: nextTick, timeOfDay, weather };
  if (!state.vars || typeof state.vars !== "object") {
    (state as Record<string, any>).vars = {};
  }
  (state.vars as Record<string, any>).worldClock = nextClock;
  return nextClock;
}

// ============================================================================
// P2-b 叙事钩子确定性计数（自由模式）
//
// 设计目的：P0 提示词写了"每 2-3 轮植入叙事钩子"，但 AI 自行计数不可靠（可能每轮都
// 钩或从不钩）。改用 state.vars.lastHookTick 做确定性计数，路线 C：主流程控计数。
//
// 机制：
// - shouldEmitHook：仅自由模式，currentTick - lastHookTick >= HOOK_INTERVAL 时返回 true
// - 标志注入 payload 让 AI 主动配合；主流程同时强制给 motive 追加钩子要求兜底
// - markHookEmitted：编排师本轮返回后，把 lastHookTick 更新为当前 tick，锁定计数
// - 章节模式不触发（isFreeChapterRuntimeMode 判断），零回归
// ============================================================================

/** 钩子触发间隔（距上次钩子的 tick 数） */
export const HOOK_INTERVAL = 3;

/** 读取上次植钩子的 tick，无记录返回 -1（表示从未植过） */
export function readLastHookTick(state: unknown): number {
  const vars = (state && typeof state === "object")
    ? (state as Record<string, any>).vars
    : null;
  const lastHookTick = vars && typeof vars === "object"
    ? (vars as Record<string, any>).lastHookTick
    : null;
  const tick = Number(lastHookTick);
  return Number.isFinite(tick) ? tick : -1;
}

/**
 * 判断本轮是否应植入叙事钩子。仅自由模式生效。
 * currentTick 来自 worldClock.tick（P1-a），lastHookTick 来自 state.vars。
 *
 * isFreeMode 由调用方基于 currentEvent.eventFlowType === "free_runtime" 计算传入。
 */
export function shouldEmitHook(state: unknown, isFreeMode: boolean): boolean {
  if (!isFreeMode) return false;
  const clock = readWorldClock(state);
  const lastHookTick = readLastHookTick(state);
  return clock.tick - lastHookTick >= HOOK_INTERVAL;
}

/**
 * 标记本轮已植入钩子，更新 lastHookTick 为当前 tick。
 * 在编排师返回后调用，无论后续发言器成败都锁定计数，避免钩子永不计数。
 */
export function markHookEmitted(state: JsonRecord): void {
  const clock = readWorldClock(state);
  if (!state.vars || typeof state.vars !== "object") {
    (state as Record<string, any>).vars = {};
  }
  (state.vars as Record<string, any>).lastHookTick = clock.tick;
}

// 组合章节运行时提纲。
// 优先使用作者显式配置的 runtimeOutline；缺失时再从章节字段自动补全 opening/userNodes/phases/fixedEvents。
export function buildChapterRuntimeOutline(input: {
  openingRole?: unknown;
  openingText?: unknown;
  content?: unknown;
  completionCondition?: unknown;
  runtimeOutline?: unknown;
}): ChapterRuntimeOutline {
  const normalizedExisting = normalizeChapterRuntimeOutline(input.runtimeOutline);
  const completionArtifacts = normalizeCompletionConditionArtifacts(input.completionCondition);
  const openingMessages = normalizedExisting.openingMessages.length
    ? normalizedExisting.openingMessages
    : (() => {
      const role = normalizeEditorText(input.openingRole) || "旁白";
      const content = normalizeEditorText(input.openingText);
      if (!content) return [];
      return [{
        role,
        roleType: role === "旁白" ? "narrator" : "npc",
        content,
      }];
    })();
  const userNodes = normalizedExisting.userNodes.length
    ? normalizedExisting.userNodes
    : extractRuntimeUserNodesFromContent(input.content);
  const fixedEvents = mergeRuntimeFixedEvents(
    normalizedExisting.fixedEvents,
    completionArtifacts.fixedEvents,
  );
  const phases = normalizedExisting.phases.length
    ? normalizedExisting.phases
    : extractRuntimePhasesFromContent(input.content, userNodes, fixedEvents);
  // success 事件默认会并入 requiredBeforeFinish 的 fixedEvents，
  // 保证“必须先完成的固定条件”能自动反映到 endingRules.success。
  const normalizedSuccessIds = Array.from(new Set([
    ...normalizedExisting.endingRules.success,
    ...completionArtifacts.successEventIds,
    ...fixedEvents.filter((item) => item.requiredBeforeFinish).map((item) => item.id),
  ].filter(Boolean)));
  const normalizedFailureIds = Array.from(new Set([
    ...normalizedExisting.endingRules.failure,
    ...completionArtifacts.failureEventIds,
  ].filter(Boolean)));
  return {
    openingMessages,
    phases,
    userNodes,
    fixedEvents,
    endingRules: {
      success: normalizedSuccessIds,
      failure: normalizedFailureIds,
      nextChapterId: normalizedExisting.endingRules.nextChapterId,
    },
  };
}

// 章节标题归一化：优先保留用户可读标题，兜底按 sort 生成“第 N 章”。
function normalizeChapterTitle(input: unknown, sort: unknown): string {
  const raw = normalizeEditorText(input);
  if (raw && !/^章节\s*\d{10,}$/u.test(raw)) {
    return raw;
  }
  const chapterSort = Number(sort || 0);
  if (Number.isFinite(chapterSort) && chapterSort > 0) {
    return `第 ${chapterSort} 章`;
  }
  return raw;
}

// 正则转义工具，供开场白头部清洗构造动态正则时使用。
function escapeRegExp(input: string): string {
  return String(input || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 去除正文前缀中的“开场白: ...”头部。
function stripOpeningHeader(input: string, openingRole?: unknown): string {
  const text = String(input || "").trimStart();
  if (!text) return "";
  const role = normalizeEditorText(openingRole);
  const header = role
    ? new RegExp(`^开场白(?:\\[${escapeRegExp(role)}\\]|${escapeRegExp(role)})?\\s*[:：]\\s*`)
    : /^开场白(?:\[(.+?)\]|([^\[\]:：\r\n]+))?\s*[:：]\s*/;
  return text.replace(header, "").replace(/^\s*[\r\n]+/, "");
}

// 从正文头部剔除已经抽到 openingText 里的段落，
// 防止开场白既显示在 opening，又重复残留在正文 content。
function stripLeadingOpeningParagraphs(input: string, openingText: string): string {
  const openingParagraphs = splitParagraphs(openingText);
  if (!openingParagraphs.length) {
    return input.trim();
  }
  const openingSet = new Set(openingParagraphs);
  const contentParagraphs = splitParagraphs(input);
  while (contentParagraphs.length && openingSet.has(contentParagraphs[0])) {
    contentParagraphs.shift();
  }
  return contentParagraphs.join("\n\n").trim();
}

// 清洗章节正文里前置的开场白痕迹，
// 兼容多轮编辑后正文/开场字段混写的旧数据。
export function stripLeadingOpeningArtifacts(input: unknown, openingRole?: unknown, openingText?: unknown): string {
  let text = normalizeEditorText(input);
  if (!text) return "";
  const expectedRole = normalizeEditorText(openingRole);
  const expectedText = normalizeEditorText(openingText);
  const expectedParagraphs = splitParagraphs(expectedText).sort((a, b) => b.length - a.length);

// 这里循环多次是为了兼容“开场白头 + 开场白段落 + 提取后的残留空行”多种混合情况，
// 每轮都尝试剥离一层，直到文本稳定为止。
  for (let i = 0; i < 64; i += 1) {
    const before = text;
    text = stripOpeningHeader(text, expectedRole);
    const extracted = extractOpeningContentParts(text);
    if (extracted) {
      const roleMatches = !expectedRole || !extracted.role || extracted.role === expectedRole;
      const lineMatches = !expectedText || !extracted.line || expectedText.startsWith(extracted.line) || extracted.line === expectedText;
      if (roleMatches && lineMatches) {
        text = extracted.body.replace(/^\s*[\r\n]+/, "");
      }
    }
    if (expectedText && text.startsWith(expectedText)) {
      text = text.slice(expectedText.length).replace(/^\s*[\r\n]+/, "");
    }
    const paragraphMatch = expectedParagraphs.find((item) => item && text.startsWith(item));
    if (paragraphMatch) {
      text = text.slice(paragraphMatch.length).replace(/^\s*[\r\n]+/, "");
    }
    if (text === before) break;
  }
  if (expectedText) {
    text = stripLeadingOpeningParagraphs(text, expectedText);
  }
  return text.trim();
}

// 将章节字段压成编辑器/运行时都能接受的标准结构，
// 包括开场白剥离、entry/completionCondition 的 JSON/文本兼容解析。
export function normalizeChapterFields(input: {
  content?: unknown;
  openingRole?: unknown;
  openingText?: unknown;
  entryCondition?: unknown;
  completionCondition?: unknown;
}): {
  content: string;
  openingRole: string;
  openingText: string;
  entryCondition: unknown;
  completionCondition: unknown;
} {
  const extracted = extractOpeningContentParts(input.content);
  const openingRole = normalizeEditorText(input.openingRole) || extracted?.role || "";
  let openingText = normalizeEditorText(input.openingText) || extracted?.line || "";
  let content = stripLeadingOpeningArtifacts(input.content, openingRole, openingText);
  const openingParagraphs = splitParagraphs(openingText);
  if (openingParagraphs.length > 1) {
    openingText = openingParagraphs[0];
    const remainder = openingParagraphs.slice(1).join("\n\n").trim();
    if (remainder) {
      const remainderParagraphs = splitParagraphs(remainder);
      const contentParagraphs = splitParagraphs(content);
      const alreadyPrefixed = remainderParagraphs.every((item, index) => contentParagraphs[index] === item);
      if (!alreadyPrefixed) {
        content = [remainder, content].filter(Boolean).join("\n\n").trim();
      }
    }
  }
  const rawEntry = tryParseCondition(input.entryCondition);
  const rawCompletion = tryParseCondition(input.completionCondition);
  const entryCondition = typeof rawEntry === "string" && isNullLikeText(rawEntry) ? null : rawEntry;
  const completionCondition = typeof rawCompletion === "string" && isNullLikeText(rawCompletion) ? null : rawCompletion;
  return {
    content,
    openingRole,
    openingText,
    entryCondition,
    completionCondition,
  };
}

// 获取游戏库实例，统一收敛对 `u.db` 的访问入口。
export function getGameDb(): any {
  return u.db as any;
}

// 安全 JSON 解析。
// 字符串会尝试 JSON.parse，对象直接透传，其他类型返回 fallback。
export function parseJsonSafe<T>(input: unknown, fallback: T): T {
  if (input === null || input === undefined) return fallback;
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) return fallback;
    try {
      return JSON.parse(text) as T;
    } catch {
      return fallback;
    }
  }
  if (typeof input === "object") {
    return input as T;
  }
  return fallback;
}

// 将任意值稳定序列化成 JSON 文本，
// 失败时退回 fallback，避免接口输出直接炸掉。
export function toJsonText(input: unknown, fallback: unknown = {}): string {
  try {
    return JSON.stringify(input ?? fallback);
  } catch {
    return JSON.stringify(fallback);
  }
}

// 解析可选数字字段，仅接受有限数字或纯数字文本。
function normalizeOptionalNumber(input: unknown): number | null {
  if (typeof input === "number" && Number.isFinite(input)) return input;
  const text = normalizeEditorText(input);
  if (!text) return null;
  const matched = text.match(/^\d{1,6}$/);
  if (!matched) return null;
  const value = Number(matched[0]);
  return Number.isFinite(value) ? value : null;
}

// 将数组压成非空字符串列表，并限制长度，避免角色参数卡过大。
function normalizeStringList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => normalizeEditorText(item))
    .filter(Boolean)
    .slice(0, 64);
}

// 从角色描述中按正则提取参数卡字段文本。
function extractParameterCardText(source: string, patterns: RegExp[]): string {
  for (const pattern of patterns) {
    const matched = source.match(pattern);
    const value = normalizeEditorText(matched?.[1]);
    if (value) return value;
  }
  return "";
}

// 从自然语言描述里推断性别，供缺省参数卡补全。
function inferGenderFromText(source: string): string {
  const explicit = extractParameterCardText(source, [
    /性别\s*[:：]\s*(男|女)/i,
  ]);
  if (explicit === "男" || explicit === "女") return explicit;
  if (/(少女|女子|女性|女人|女孩|女生|御姐|她\b|女主)/.test(source)) return "女";
  if (/(少年|男子|男性|男人|男孩|男生|他\b|男主)/.test(source)) return "男";
  return "";
}

// 从自然语言描述里推断年龄，供缺省参数卡补全。
function inferAgeFromText(source: string): number | null {
  const matched = source.match(/(\d{1,3})\s*岁/);
  if (!matched) return null;
  const value = Number(matched[1]);
  return Number.isFinite(value) ? value : null;
}

// 为缺省角色生成最基础的参数卡。
// 这层不是为了精确建模，而是保证后续展示/语音/编排输入至少有稳定字段。
function createBasicParameterCard(input: {
  existing?: unknown;
  name?: unknown;
  description?: unknown;
  voice?: unknown;
}): JsonRecord | null {
  const hasExisting = input.existing !== null
    && input.existing !== undefined
    && !(typeof input.existing === "string" && !String(input.existing).trim());
  if (!hasExisting) {
    return null;
  }
  const existing = parseJsonSafe<JsonRecord>(input.existing, {});
  const name = normalizeEditorText(existing.name ?? input.name);
  const rawSetting = normalizeEditorText((existing as any).raw_setting ?? (existing as any).rawSetting ?? input.description);
  const voice = normalizeEditorText(existing.voice ?? input.voice);
  const inferredGender = inferGenderFromText(rawSetting);
  const inferredAge = inferAgeFromText(rawSetting);
  const gender = normalizeEditorText(existing.gender) || inferredGender;
  const age = normalizeOptionalNumber(existing.age) ?? inferredAge;
  const level = normalizeOptionalNumber(existing.level) ?? 1;
  const levelDesc = normalizeEditorText(existing.level_desc ?? (existing as any).levelDesc)
    || extractParameterCardText(rawSetting, [/境界\s*[:：]\s*([^\n，。；;]+)/, /等级(?:称号)?\s*[:：]\s*([^\n，。；;]+)/, /修为\s*[:：]\s*([^\n，。；;]+)/]);
  const hp = normalizeOptionalNumber(existing.hp);
  const mp = normalizeOptionalNumber(existing.mp);
  const money = normalizeOptionalNumber(existing.money);
  const exp = normalizeOptionalNumber((existing as any).exp) ?? 0;
  const nextLevelExp = normalizeOptionalNumber((existing as any).next_level_exp ?? (existing as any).nextLevelExp)
    ?? (level * 100);
  const next: JsonRecord = {
    ...existing,
    name: name || "",
    raw_setting: rawSetting || "",
    gender: gender || "",
    age,
    level,
    level_desc: levelDesc || "初入此界",
    personality: normalizeEditorText(existing.personality)
      || extractParameterCardText(rawSetting, [/性格\s*[:：]\s*([^\n]+)/, /特点\s*[:：]\s*([^\n]+)/]),
    appearance: normalizeEditorText(existing.appearance)
      || extractParameterCardText(rawSetting, [/外貌\s*[:：]\s*([^\n]+)/, /形象\s*[:：]\s*([^\n]+)/, /长相\s*[:：]\s*([^\n]+)/]),
    voice: voice || "",
    skills: normalizeStringList(existing.skills),
    items: normalizeStringList(existing.items),
    equipment: normalizeStringList(existing.equipment),
    exp,
    next_level_exp: Math.max(level * 100, nextLevelExp),
    hp: hp ?? 100,
    mp: mp ?? 0,
    money: money ?? 0,
    other: Array.isArray(existing.other) ? normalizeStringList(existing.other) : [],
    // 角色关键信息：记录角色身份备注、编排限制、发现限制等，由记忆管理器维护
    // 同时保留 information 和 role_key_information 字段，避免前后端字段名不一致
    information: normalizeEditorText(existing.information || existing.role_key_information) || "",
    role_key_information: normalizeEditorText(existing.role_key_information || existing.information) || "",
  };

  delete (next as any).rawSetting;
  delete (next as any).levelDesc;
  delete (next as any).nextLevelExp;
  return next;
}

// 将 story role 归一化成运行时可直接使用的角色对象。
function normalizeStoryRole(roleRaw: unknown, defaults: JsonRecord): JsonRecord {
  const raw = parseJsonSafe<JsonRecord>(roleRaw, {});
  const normalized: JsonRecord = {
    ...defaults,
    ...raw,
    // 优先取 raw.roleType，再取 defaults.roleType兜底（raw.roleType 为空时才用 defaults）
    roleType: String(raw.roleType || defaults.roleType || "").trim() || String(defaults.roleType || ""),
    attributes: {
      ...parseJsonSafe<JsonRecord>(defaults.attributes, {}),
      ...parseJsonSafe<JsonRecord>(raw.attributes, {}),
    },
  };
  normalized.parameterCardJson = createBasicParameterCard({
    existing: raw.parameterCardJson,
    name: normalized.name,
    description: normalized.description,
    voice: normalized.voice,
  });
  return normalized;
}

// 判断参数卡是否真的包含有效信息，而不是空壳对象。
function hasUsableParameterCard(input: unknown): boolean {
  if (!isRecord(input)) return false;
  return Object.values(input).some((value) => {
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "number") return Number.isFinite(value);
    return !isNullLikeText(normalizeEditorText(value));
  });
}

// 合并故事静态角色与运行时角色覆盖层，
// 保证运行态能继承到静态角色的完整描述和参数卡。
function mergeRuntimeRoleWithStoryRole(storyRole: JsonRecord, runtimeRoleRaw: unknown, fallbackName?: string): JsonRecord {
  const runtimeRole = parseJsonSafe<JsonRecord>(runtimeRoleRaw, {});
  const runtimeAttributes = parseJsonSafe<JsonRecord>(runtimeRole.attributes, {});
  const latestStoryAvatarPath = normalizeEditorText(storyRole.avatarPath);
  const latestStoryAvatarBgPath = normalizeEditorText(storyRole.avatarBgPath);
  const runtimeAvatarPath = normalizeEditorText(runtimeRole.avatarPath);
  const runtimeAvatarBgPath = normalizeEditorText(runtimeRole.avatarBgPath);
  const merged: JsonRecord = {
    ...storyRole,
    ...runtimeRole,
    name: normalizeEditorText(runtimeRole.name) || normalizeEditorText(storyRole.name) || fallbackName || "",
    roleType: normalizeEditorText(runtimeRole.roleType) || normalizeEditorText(storyRole.roleType),
    // 角色头像属于故事静态资源，重新发布后应该优先吃最新故事配置，
    // 不能继续被旧 session state 里的 runtime 快照反向覆盖成历史头像。
    avatarPath: latestStoryAvatarPath || runtimeAvatarPath,
    avatarBgPath: latestStoryAvatarBgPath || runtimeAvatarBgPath,
    attributes: {
      ...parseJsonSafe<JsonRecord>(storyRole.attributes, {}),
      ...runtimeAttributes,
    },
  };
  merged.parameterCardJson = hasUsableParameterCard(runtimeRole.parameterCardJson)
    ? runtimeRole.parameterCardJson
    : (hasUsableParameterCard(storyRole.parameterCardJson) ? storyRole.parameterCardJson : null);
  return merged;
}

// 归一化 settings.roles，确保每个角色都有稳定 id/roleType/name。
function normalizeSettingsRoles(input: unknown): JsonRecord[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((item): item is JsonRecord => isRecord(item))
    .map((item, index) => normalizeStoryRole(item, {
      id: String(item.id || `npc_${index + 1}`),
      roleType: String(item.roleType || "npc") || "npc",
      name: String(item.name || `角色${index + 1}`),
      description: String(item.description || ""),
      avatarImagePrompt: String(item.avatarImagePrompt || ""),
      attributes: {},
    }));
}

// 统一获取故事里的“用户/旁白”角色对。
export function normalizeRolePair(playerRoleRaw: unknown, narratorRoleRaw: unknown): RolePair {
  return {
    playerRole: normalizeStoryRole(playerRoleRaw, DEFAULT_PLAYER_ROLE),
    narratorRole: normalizeStoryRole(narratorRoleRaw, DEFAULT_NARRATOR_ROLE),
  };
}

// 从运行时 npc 覆盖层里找到与静态角色对应的覆盖对象。
function findNpcRuntimeOverlay(source: JsonRecord, role: JsonRecord): JsonRecord {
  const candidates = [
    source[String(role.id || "").trim()],
    source[String(role.name || "").trim()],
  ];
  for (const item of candidates) {
    if (isRecord(item)) return item;
  }
  const matchedEntry = Object.values(source).find((item) => {
    if (!isRecord(item)) return false;
    return String(item.id || "").trim() === String(role.id || "").trim()
      || String(item.name || "").trim() === String(role.name || "").trim();
  });
  return isRecord(matchedEntry) ? matchedEntry : {};
}

// 合并运行时 NPC Map 与世界静态角色列表，
// 既支持已有静态角色，也兼容运行时新增/补录的 NPC。
// 注意：不过滤 roleType，所有类型（npc/system/general）都要参与 merge。
function normalizeRuntimeNpcMap(rawNpcs: unknown, npcRolesRaw: unknown): JsonRecord {
  const source = parseJsonSafe<JsonRecord>(rawNpcs, {});
  const defaults = normalizeSettingsRoles(npcRolesRaw).filter((item) => {
    const rt = String(item.roleType || "npc").trim().toLowerCase();
    return rt !== "player" && rt !== "narrator";
  });
  const normalized: JsonRecord = {};
  const consumedKeys = new Set<string>();

  defaults.forEach((role) => {
    const runtimeOverlay = findNpcRuntimeOverlay(source, role);
    const normalizedRole = mergeRuntimeRoleWithStoryRole(role, runtimeOverlay, String(role.name || role.id || ""));
    const roleId = String(normalizedRole.id || role.id || normalizedRole.name || "").trim();
    if (!roleId) return;
    normalized[roleId] = normalizedRole;
    consumedKeys.add(String(role.id || "").trim());
    consumedKeys.add(String(role.name || "").trim());
  });

  Object.entries(source).forEach(([key, value]) => {
    if (consumedKeys.has(String(key || "").trim()) || !isRecord(value)) return;
    const fallbackDefaults: JsonRecord = {
      id: String(value.id || key || "").trim() || key,
      roleType: String(value.roleType || "npc").trim() || "npc",
      name: String(value.name || key || "").trim() || key,
      description: String(value.description || "").trim(),
      attributes: {},
    };
    const normalizedFallback = normalizeStoryRole(value, fallbackDefaults);
    const normalizedRole = mergeRuntimeRoleWithStoryRole(normalizedFallback, value, String(fallbackDefaults.name || key || ""));
    const roleId = String(normalizedRole.id || key || normalizedRole.name || "").trim();
    if (!roleId) return;
    normalized[roleId] = normalizedRole;
  });

  return normalized;
}

const DEFAULT_CHAPTER_PROGRESS_STATE: ChapterProgressState = {
  chapterId: 0,
  phaseId: "",
  phaseIndex: 0,
  stageIndex: 0,
  eventIndex: 1,
  eventKind: "scene",
  eventSummary: "",
  eventStatus: "idle",
  userNodeId: "",
  userNodeIndex: -1,
  userNodeStatus: "idle",
  completedEvents: [],
  pendingGoal: "",
  fixedOutcomeLocked: false,
  lastEvaluatedMessageId: 0,
};

const DEFAULT_RUNTIME_CURRENT_EVENT_STATE: RuntimeCurrentEventState = {
  index: 1,
  kind: "scene",
  summary: "",
  facts: [],
  status: "idle",
};

const DEFAULT_RUNTIME_DYNAMIC_EVENT_STATE: RuntimeDynamicEventState = {
  eventIndex: 1,
  phaseId: "",
  kind: "scene",
  flowType: "chapter_content",
  summary: "",
  runtimeFacts: [],
  summarySource: "phase",
  memorySummary: "",
  memoryFacts: [],
  updateTime: 0,
  status: "idle",
  allowedRoles: [],
  userNodeId: "",
};

// 将章节里的用户节点状态归一化成有限枚举。
function normalizeChapterProgressStatus(input: unknown): ChapterProgressState["userNodeStatus"] {
  const status = String(input || "").trim().toLowerCase();
  if (status === "waiting_input") return "waiting_input";
  if (status === "completed") return "completed";
  if (status === "skipped") return "skipped";
  return "idle";
}

// 将章节事件状态归一化成有限枚举。
function normalizeChapterEventStatus(input: unknown): ChapterProgressState["eventStatus"] {
  const status = String(input || "").trim().toLowerCase();
  if (status === "active") return "active";
  if (status === "waiting_input") return "waiting_input";
  if (status === "completed") return "completed";
  return "idle";
}

// 将运行时事件 kind 归一化成受控枚举。
function normalizeRuntimeEventKind(input: unknown): RuntimeCurrentEventState["kind"] {
  const kind = String(input || "").trim();
  if (kind === "opening" || kind === "scene" || kind === "user" || kind === "fixed" || kind === "ending") {
    return kind;
  }
  return DEFAULT_RUNTIME_CURRENT_EVENT_STATE.kind;
}

// 归一化 `currentEvent`，并在缺字段时用 fallback 兜底。
export function normalizeRuntimeCurrentEventState(
    raw: unknown,
    fallback?: { index: number; kind: string; summary: string; facts: string[] | any[]; status: any },
): RuntimeCurrentEventState {
  const base = parseJsonSafe<JsonRecord>(raw, {});
  // ★ 合并顺序：raw（已有 state.currentEvent）在前，fallback（算出来的新值）在后
  //   这样新算出来的 index/kind/summary/status/status 会覆盖旧值。
  //   修复 sync 之前 currentEvent 还是旧值的"鬼打墙"问题。
  const merged = {
    ...(base || {}),
    ...(fallback || {}),
  } as JsonRecord;
  return {
    index: Number.isFinite(Number(merged.index))
      ? Math.max(1, Number(merged.index))
      : DEFAULT_RUNTIME_CURRENT_EVENT_STATE.index,
    kind: normalizeRuntimeEventKind(merged.kind),
    summary: String(merged.summary || "").trim(),
    facts: Array.isArray(merged.facts)
      ? merged.facts.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    status: normalizeChapterEventStatus(merged.status),
  };
}

// 归一化动态事件对象。
// flowType 会优先尊重已有值，否则按 eventKind + phaseId 自动推断。
export function normalizeRuntimeDynamicEventState(raw: unknown): RuntimeDynamicEventState {
  const base = parseJsonSafe<JsonRecord>(raw, {});
  const phaseId = String(base.phaseId || "").trim();
  const kind = normalizeRuntimeEventKind(base.kind);
  return {
    eventIndex: Number.isFinite(Number(base.eventIndex))
      ? Math.max(1, Number(base.eventIndex))
      : DEFAULT_RUNTIME_DYNAMIC_EVENT_STATE.eventIndex,
    phaseId,
    kind,
    flowType: ["introduction", "chapter_content", "chapter_ending_check", "free_runtime"].includes(String(base.flowType || "").trim())
      ? String(base.flowType || "").trim() as RuntimeDynamicEventState["flowType"]
      : resolveRuntimeEventFlowType({ eventKind: kind, phaseId }),
    summary: String(base.summary || "").trim(),
    runtimeFacts: Array.isArray(base.runtimeFacts)
      ? base.runtimeFacts.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    summarySource: base.summarySource === "ai"
      ? "ai"
      : base.summarySource === "memory"
        ? "memory"
        : base.summarySource === "system"
          ? "system"
          : "phase",
    memorySummary: String(base.memorySummary || "").trim(),
    memoryFacts: Array.isArray(base.memoryFacts)
      ? base.memoryFacts.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    updateTime: Number.isFinite(Number(base.updateTime))
      ? Math.max(0, Number(base.updateTime))
      : 0,
    status: normalizeChapterEventStatus(base.status),
    allowedRoles: Array.isArray(base.allowedRoles)
      ? base.allowedRoles.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    userNodeId: String(base.userNodeId || "").trim(),
  };
}

// 归一化动态事件列表，并过滤掉完全没有信息的空事件。
export function normalizeRuntimeDynamicEventList(raw: unknown): RuntimeDynamicEventState[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => normalizeRuntimeDynamicEventState(item))
    .filter((item) => item.phaseId || item.summary);
}

// 按 eventIndex 读取指定动态事件。
export function readRuntimeDynamicEventByIndex(state: unknown, eventIndex: number): RuntimeDynamicEventState | null {
  if (!isRecord(state)) return null;
  const normalizedEventIndex = Number.isFinite(Number(eventIndex)) ? Math.max(1, Number(eventIndex)) : 0;
  if (!normalizedEventIndex) return null;
  const dynamicEvents = normalizeRuntimeDynamicEventList(state.dynamicEvents);
  return dynamicEvents.find((item) => item.eventIndex === normalizedEventIndex) || null;
}

// 读取当前 chapterProgress 指向的动态事件。
export function readRuntimeCurrentDynamicEventState(state: unknown): RuntimeDynamicEventState | null {
  if (!isRecord(state)) return null;
  const progress = readChapterProgressState(state);
  return readRuntimeDynamicEventByIndex(state, progress.eventIndex);
}

// 将动态事件/当前事件信息映射成 digest 结构，
// 供 UI 事件窗口、编排输入和日志视图复用。
function buildRuntimeEventDigestState(input: {
  eventIndex: number;
  eventKind: RuntimeCurrentEventState["kind"];
  eventFlowType?: RuntimeDynamicEventState["flowType"] | null;
  eventSummary: string;
  eventFacts: string[];
  eventStatus: RuntimeCurrentEventState["status"];
  summarySource?: RuntimeDynamicEventState["summarySource"] | null;
  memorySummary?: string | null;
  memoryFacts?: string[] | null;
  updateTime?: number | null;
  allowedRoles?: string[] | null;
  userNodeId?: string | null;
  stageProgress?: StageProgress | null;
}): RuntimeEventDigestState {
  return {
    eventIndex: Number.isFinite(Number(input.eventIndex)) ? Math.max(1, Number(input.eventIndex)) : 1,
    eventKind: input.eventKind,
    eventFlowType: input.eventFlowType || resolveRuntimeEventFlowType({ eventKind: input.eventKind }),
    eventSummary: String(input.eventSummary || "").trim(),
    eventFacts: Array.isArray(input.eventFacts)
      ? input.eventFacts.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    eventStatus: input.eventStatus,
    summarySource: input.summarySource || "system",
    memorySummary: String(input.memorySummary || "").trim(),
    memoryFacts: Array.isArray(input.memoryFacts)
      ? input.memoryFacts.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    updateTime: Number.isFinite(Number(input.updateTime)) ? Math.max(0, Number(input.updateTime)) : 0,
    allowedRoles: Array.isArray(input.allowedRoles)
      ? input.allowedRoles.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    userNodeId: String(input.userNodeId || "").trim(),
    stageProgress: input.stageProgress || null,
  };
}

/**
 * 根据章节 runtimeOutline 和当前进度，构建 stage 进度列表。
 * 用于 UI 显示事件链进度。
 */
export function buildStageProgressList(
  chapter: any,
  state: unknown,
): StageProgress[] {
  const outline = normalizeChapterRuntimeOutline(chapter?.runtimeOutline);
  const phases = Array.isArray(outline.phases) ? outline.phases : [];
  if (!phases.length) {
    console.log("[buildStageProgressList] no phases found, outline:", JSON.stringify(outline).slice(0, 500));
    return [];
  }

  const progress = readChapterProgressState(state);
  const completedEvents = Array.isArray(progress.completedEvents) ? progress.completedEvents : [];
  const result: StageProgress[] = [];

  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i];
    if (!phase.stages || phase.stages.length === 0) {
      // 没有 stages 的 phase，跳过
      continue;
    }

    const stages: StageProgressItem[] = [];
    const currentPhaseId = progress.phaseId;
    const currentStageIndex = progress.stageIndex || 0;
    const isCurrentPhase = phase.id === currentPhaseId;
    const isPhaseCompleted = completedEvents.some((e) => e === `phase:${phase.id}`);

    for (let j = 0; j < phase.stages.length; j++) {
      const stage = phase.stages[j];
      let status: StageProgressStatus = "";

      if (isPhaseCompleted) {
        // phase 已完成，所有 stages 都标记为完成
        status = "s";
      } else if (isCurrentPhase) {
        // 当前 phase
        if (j < currentStageIndex) {
          status = "s"; // 已完成
        } else if (j === currentStageIndex) {
          // 当前 stage，根据 eventStatus 判断
          if (progress.eventStatus === "waiting_input") {
            status = "i"; // 等待用户输入，进行中
          } else if (progress.eventStatus === "active") {
            status = "i"; // 进行中
          } else if (progress.eventStatus === "completed") {
            status = "s"; // 已完成
          } else {
            status = "i"; // 默认进行中
          }
        } else {
          status = ""; // 未开始
        }
      } else if (completedEvents.some((e) => e === `phase:${phase.id}`)) {
        status = "s"; // phase 已完成
      } else {
        status = ""; // 未开始
      }

      stages.push({
        index: j,
        label: stage.label,
        status,
      });
    }

    result.push({
      phaseId: phase.id,
      phaseLabel: phase.label,
      stages,
    });
  }

  return result;
}

/**
 * 根据 phaseId 和当前进度，获取当前 stage 进度。
 */
export function buildCurrentStageProgress(
  chapter: any,
  state: unknown,
): StageProgress | null {
  const allProgress = buildStageProgressList(chapter, state);
  const progress = readChapterProgressState(state);
  return allProgress.find((p) => p.phaseId === progress.phaseId) || null;
}

// 根据 phaseId 和当前进度，获取指定 phase 的 stage 进度。
export function buildStageProgressForPhase(
  chapter: any,
  state: unknown,
  phaseId: string,
): StageProgress | null {
  const allProgress = buildStageProgressList(chapter, state);
  return allProgress.find((p) => p.phaseId === phaseId) || null;
}

// 读取指定索引的事件 digest。
// 优先使用动态事件；没有时再退到 currentEvent + chapterProgress。
export function readRuntimeEventDigestByIndexState(state: unknown, eventIndex: number, chapter?: any): RuntimeEventDigestState | null {
  if (!isRecord(state)) return null;
  const normalizedEventIndex = Number.isFinite(Number(eventIndex)) ? Math.max(1, Number(eventIndex)) : 0;
  if (!normalizedEventIndex) return null;
  const dynamicEvent = readRuntimeDynamicEventByIndex(state, normalizedEventIndex);
  if (dynamicEvent) {
    const stageProgress = chapter && dynamicEvent.phaseId
      ? buildStageProgressForPhase(chapter, state, dynamicEvent.phaseId)
      : null;

    // 生成带状态的 summary
    let eventSummary = dynamicEvent.summary;
    if (stageProgress && stageProgress.stages.length > 0) {
      eventSummary = stageProgress.stages.map((s) => `[${s.status}]${s.label}`).join(" → ");
    }

    return buildRuntimeEventDigestState({
      eventIndex: dynamicEvent.eventIndex,
      eventKind: dynamicEvent.kind,
      eventFlowType: dynamicEvent.flowType,
      eventSummary,
      eventFacts: dynamicEvent.runtimeFacts,
      eventStatus: dynamicEvent.status,
      summarySource: dynamicEvent.summarySource,
      memorySummary: dynamicEvent.memorySummary,
      memoryFacts: dynamicEvent.memoryFacts,
      updateTime: dynamicEvent.updateTime,
      allowedRoles: dynamicEvent.allowedRoles,
      userNodeId: dynamicEvent.userNodeId,
      stageProgress,
    });
  }
  const currentEvent = readRuntimeCurrentEventState(state);
  if (currentEvent.index !== normalizedEventIndex) {
    return null;
  }
  return buildRuntimeEventDigestState({
    eventIndex: currentEvent.index,
    eventKind: currentEvent.kind,
    eventFlowType: resolveRuntimeEventFlowType({
      eventKind: currentEvent.kind,
      phaseId: readChapterProgressState(state).phaseId,
    }),
    eventSummary: currentEvent.summary,
    eventFacts: currentEvent.facts,
    eventStatus: currentEvent.status,
  });
}

// 读取当前事件 digest。
export function readRuntimeCurrentEventDigestState(state: unknown, chapter?: any): RuntimeEventDigestState {
  const currentEvent = readRuntimeCurrentEventState(state);
  return readRuntimeEventDigestByIndexState(state, currentEvent.index, chapter)
    || buildRuntimeEventDigestState({
      eventIndex: currentEvent.index,
      eventKind: currentEvent.kind,
      eventFlowType: resolveRuntimeEventFlowType({
        eventKind: currentEvent.kind,
        phaseId: readChapterProgressState(state).phaseId,
      }),
      eventSummary: currentEvent.summary,
      eventFacts: currentEvent.facts,
      eventStatus: currentEvent.status,
    });
}

// 按当前章节 phaseId 校正“当前事件”的读取结果。
//
// 用途：
// 1. 事件进度检测已经把 phase 从事件1推进到事件2，但旧 digest 仍残留事件1时，
//    不能再让后续编排/判章继续读取到旧事件。
// 2. 当 chapterProgress.eventIndex 与 phaseId 暂时不一致时，优先相信 phaseId，
//    因为 phaseId 才是章节状态机真正切换成功后的稳定锚点。
export function readPhaseAwareRuntimeCurrentEventDigestState(chapter: any, state: unknown): RuntimeEventDigestState {
  const progress = readChapterProgressState(state);
  const currentEvent = readRuntimeCurrentEventState(state);
  const currentDigest = readRuntimeCurrentEventDigestState(state);
  const outline = normalizeChapterRuntimeOutline(chapter?.runtimeOutline);
  const phases = Array.isArray(outline.phases) ? outline.phases : [];
  const phaseIndex = progress.phaseId
    ? phases.findIndex((item) => item.id === progress.phaseId)
    : -1;
  const phaseDerivedEventIndex = phaseIndex >= 0 ? phaseIndex + 1 : 0;
  // 优先用 phaseId 推导的 index（静态事件）
  // 如果 phaseId 为空，用 progress.eventIndex（动态事件的正确索引）
  // 不要用 currentDigest.eventIndex 作为 fallback，它可能是旧数据
  const effectiveEventIndex = phaseDerivedEventIndex > 0
    ? phaseDerivedEventIndex
    : (Number(progress.eventIndex) || Number(currentEvent.index) || 1);
  const exactDigest = readRuntimeEventDigestByIndexState(state, effectiveEventIndex);
  if (exactDigest) return exactDigest;

  const phase = phaseIndex >= 0 ? phases[phaseIndex] : null;
  const dynamicEvent = readRuntimeDynamicEventByIndex(state, effectiveEventIndex);
  const eventKind = dynamicEvent?.kind
    || phase?.kind
    || progress.eventKind
    || currentEvent.kind;
  const fallbackDigest = buildRuntimeEventDigestState({
    eventIndex: effectiveEventIndex,
    eventKind,
    eventFlowType: dynamicEvent?.flowType || resolveRuntimeEventFlowType({
      eventKind,
      phaseId: dynamicEvent?.phaseId || progress.phaseId,
    }),
    eventSummary: dynamicEvent?.summary
      || currentEvent.summary
      || progress.eventSummary
      || phase?.targetSummary
      || phase?.label
      || currentDigest.eventSummary,
    eventFacts: dynamicEvent?.runtimeFacts?.length
      ? dynamicEvent.runtimeFacts
      : Array.isArray(currentEvent.facts) && currentEvent.facts.length
        ? currentEvent.facts
        : currentDigest.eventFacts,
    eventStatus: dynamicEvent?.status
      || progress.eventStatus
      || currentEvent.status,
  });
  return {
    ...fallbackDigest,
    summarySource: dynamicEvent?.summarySource || currentDigest.summarySource,
    memorySummary: dynamicEvent?.memorySummary || currentDigest.memorySummary,
    memoryFacts: dynamicEvent?.memoryFacts?.length ? dynamicEvent.memoryFacts : currentDigest.memoryFacts,
    updateTime: dynamicEvent?.updateTime || currentDigest.updateTime,
    allowedRoles: dynamicEvent?.allowedRoles?.length ? dynamicEvent.allowedRoles : currentDigest.allowedRoles,
    userNodeId: dynamicEvent?.userNodeId || currentDigest.userNodeId,
  };
}

// 读取当前事件附近的事件窗口。
// 这是事件时间线视图的核心数据源。
export function readRuntimeEventDigestWindowState(state: unknown, windowSize = 10, chapter?: any): RuntimeEventDigestState[] {
  if (!isRecord(state)) return [];
  const currentEvent = readRuntimeCurrentEventState(state);
  const dynamicEvents = normalizeRuntimeDynamicEventList(state.dynamicEvents);
  const normalizedWindowSize = Number.isFinite(Number(windowSize)) ? Math.max(1, Number(windowSize)) : 10;
  const currentIndex = dynamicEvents.findIndex((item) => Number(item.eventIndex || 0) === Number(currentEvent.index || 0));
  if (currentIndex < 0) {
    return [readRuntimeCurrentEventDigestState(state, chapter)];
  }
  const beforeCount = Math.floor((normalizedWindowSize - 1) / 2);
  let start = Math.max(0, currentIndex - beforeCount);
  let end = Math.min(dynamicEvents.length, start + normalizedWindowSize);
  if (end - start < normalizedWindowSize) {
    start = Math.max(0, end - normalizedWindowSize);
  }
  const items = dynamicEvents.slice(start, end);
  if (!items.length) {
    return [readRuntimeCurrentEventDigestState(state, chapter)];
  }
  return items
    .map((item) => readRuntimeEventDigestByIndexState(state, item.eventIndex, chapter))
    .filter((item): item is RuntimeEventDigestState => Boolean(item));
}

// 将事件窗口压成文本摘要，
// 供提示词、日志、兜底展示等文本场景复用。
export function readRuntimeEventDigestWindowTextState(state: unknown, options?: RuntimeEventViewOptions): string {
  const windowSize = Number.isFinite(Number(options?.windowSize))
    ? Math.max(1, Number(options?.windowSize))
    : DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS.windowSize;
  const includeMemory = options?.includeMemory == null
    ? DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS.includeMemory
    : options.includeMemory !== false;
  const summaryLimit = Number.isFinite(Number(options?.summaryLimit))
    ? Math.max(12, Number(options?.summaryLimit))
    : DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS.summaryLimit;
  const factLimit = Number.isFinite(Number(options?.factLimit))
    ? Math.max(1, Number(options?.factLimit))
    : DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS.factLimit;
  const memoryFactLimit = Number.isFinite(Number(options?.memoryFactLimit))
    ? Math.max(1, Number(options?.memoryFactLimit))
    : DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS.memoryFactLimit;
  const items = readRuntimeEventDigestWindowState(state, windowSize);
  if (!items.length) return "";
  const shortText = (input: unknown, limit: number): string => {
    const text = String(input || "").trim();
    if (!text) return "";
    return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
  };
  return items
    .map((item) => {
      const status = item.eventStatus === "waiting_input"
        ? "等待输入"
        : item.eventStatus === "completed"
          ? "已完成"
          : item.eventStatus === "active"
            ? "进行中"
            : "未开始";
      const flowType = String(item.eventFlowType || "").trim() || "chapter_content";
      const parts = [`${item.eventIndex}. [${flowType}/${item.eventKind}/${status}] ${shortText(item.eventSummary, summaryLimit)}`];
      const factsText = Array.isArray(item.eventFacts)
        ? item.eventFacts.map((fact) => String(fact || "").trim()).filter(Boolean).slice(0, factLimit).join("；")
        : "";
      if (factsText) {
        parts.push(`事实:${factsText}`);
      }
      if (includeMemory) {
        const memorySummary = String(item.memorySummary || "").trim();
        const memoryFactsText = Array.isArray(item.memoryFacts)
          ? item.memoryFacts.map((fact) => String(fact || "").trim()).filter(Boolean).slice(0, memoryFactLimit).join("；")
          : "";
        if (memorySummary) {
          parts.push(`记忆:${shortText(memorySummary, 36)}`);
        }
        if (memoryFactsText) {
          parts.push(`记忆事实:${memoryFactsText}`);
        }
      }
      return parts.join(" | ");
    })
    .join("\n");
}

// 构造完整的事件视图对象。
// 如果传入 chapter，会包含 stage 进度信息。
export function readRuntimeEventViewState(
  state: unknown,
  options?: RuntimeEventViewOptions,
  chapter?: any,
): RuntimeEventViewState {
  const allEventStageProgress = chapter ? buildStageProgressList(chapter, state) : [];
  return {
    currentEventDigest: readRuntimeCurrentEventDigestState(state, chapter),
    eventDigestWindow: readRuntimeEventDigestWindowState(
      state,
      Number.isFinite(Number(options?.windowSize))
        ? Math.max(1, Number(options?.windowSize))
        : DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS.windowSize,
      chapter,
    ),
    eventDigestWindowText: readRuntimeEventDigestWindowTextState(state, options),
    allEventStageProgress,
  };
}

// 使用默认窗口配置读取事件视图。
export function readDefaultRuntimeEventViewState(state: unknown, chapter?: any): RuntimeEventViewState {
  return readRuntimeEventViewState(state, DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS, chapter);
}

// 使用默认窗口配置读取事件窗口文本。
export function readDefaultRuntimeEventDigestWindowTextState(state: unknown): string {
  return readRuntimeEventDigestWindowTextState(state, DEFAULT_RUNTIME_EVENT_VIEW_OPTIONS);
}

// 归一化 chapterProgress，保证运行态状态字段始终可读。
export function normalizeChapterProgressState(raw: unknown): ChapterProgressState {
  const base = parseJsonSafe<JsonRecord>(raw, {});
  const completedEvents = Array.isArray(base.completedEvents)
    ? base.completedEvents.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  return {
    chapterId: Number.isFinite(Number(base.chapterId)) ? Math.max(0, Number(base.chapterId)) : DEFAULT_CHAPTER_PROGRESS_STATE.chapterId,
    phaseId: String(base.phaseId || "").trim(),
    phaseIndex: Number.isFinite(Number(base.phaseIndex)) ? Math.max(0, Number(base.phaseIndex)) : DEFAULT_CHAPTER_PROGRESS_STATE.phaseIndex,
    stageIndex: Number.isFinite(Number(base.stageIndex)) ? Math.max(0, Number(base.stageIndex)) : DEFAULT_CHAPTER_PROGRESS_STATE.stageIndex,
    eventIndex: Number.isFinite(Number(base.eventIndex)) ? Math.max(1, Number(base.eventIndex)) : DEFAULT_CHAPTER_PROGRESS_STATE.eventIndex,
    eventKind: ["opening", "scene", "user", "fixed", "ending"].includes(String(base.eventKind || "").trim())
      ? String(base.eventKind || "").trim() as ChapterProgressState["eventKind"]
      : DEFAULT_CHAPTER_PROGRESS_STATE.eventKind,
    eventSummary: String(base.eventSummary || "").trim(),
    eventStatus: normalizeChapterEventStatus(base.eventStatus),
    userNodeId: String(base.userNodeId || "").trim(),
    userNodeIndex: Number.isFinite(Number(base.userNodeIndex)) ? Number(base.userNodeIndex) : DEFAULT_CHAPTER_PROGRESS_STATE.userNodeIndex,
    userNodeStatus: normalizeChapterProgressStatus(base.userNodeStatus),
    completedEvents: Array.from(new Set(completedEvents)),
    pendingGoal: String(base.pendingGoal || "").trim(),
    fixedOutcomeLocked: base.fixedOutcomeLocked === true,
    lastEvaluatedMessageId: Number.isFinite(Number(base.lastEvaluatedMessageId))
      ? Math.max(0, Number(base.lastEvaluatedMessageId))
      : DEFAULT_CHAPTER_PROGRESS_STATE.lastEvaluatedMessageId,
  };
}

// 从 state 中安全读取 chapterProgress。
export function readChapterProgressState(state: unknown): ChapterProgressState {
  if (!isRecord(state)) return normalizeChapterProgressState(undefined);
  return normalizeChapterProgressState(state.chapterProgress);
}

/**
 * 把本轮编排结果写入 state.lastOrchestrationView。
 *
 * 作用（事件链 v2）：
 * - 让前端「编排」tab 能感知"这轮是谁说、动机是什么、走了哪条仲裁分支"；
 * - 只写 state（JSON），不改数据库表结构，老会话没有该字段时面板按空态展示；
 * - 每次覆盖上一轮，保证面板展示的永远是最新一轮。
 *
 * 为什么放在这里：
 * - 编排落地有两条路径（applyOrchestratorResultToState 汇合点 + finalizeOrchestrationResult 兜底），
 *   两边都要写同一份结构，放在工具层避免两处实现漂移；
 * - arbitrationReason / outcome 由并发仲裁层先写，这里只补 role/roleType/motive/planSource，
 *   不会把仲裁原因覆盖掉。
 *
 * ★ 事件链 v2 修复：写入必须是"非破坏性"的。
 *   - 早返回路径（小游戏让位、切章等待）会带着**空 plan** 走到这里，
 *     如果照单全收地把四个字段写成空串，就会把上一轮的真实编排清空，
 *     面板于是显示"本轮未产生编排"——而上一轮明明有编排。
 *     所以：整份视图都为空时直接不写，保留上一轮的真实编排。
 *   - "编排用户说话"（AI 把回合交还给用户）天然没有 role/motive，
 *     这里补上用户身份与等待说明，保证面板在用户回合也有内容可看。
 *
 * @param state 会话运行态
 * @param view 本轮编排的关键字段
 */
export function writeOrchestrationViewToState(
  state: JsonRecord,
  view: { planSource?: string; role?: string; roleType?: string; motive?: string },
): void {
  if (!isRecord(state)) return;
  const previous = isRecord(state.lastOrchestrationView) ? state.lastOrchestrationView : {};
  const nextPlanSource = String(view?.planSource || "").trim();
  const nextRole = String(view?.role || "").trim();
  const nextRoleType = String(view?.roleType || "").trim().toLowerCase();
  const nextMotive = String(view?.motive || "").trim();

  // 整份视图都为空 → 本轮没有编排信息，直接放弃写入，保留上一轮的真实编排。
  if (!nextPlanSource && !nextRole && !nextRoleType && !nextMotive) {
    return;
  }

  // 编排用户说话：AI 编排师决定把回合交还给用户时 role/motive 天然为空。
  // 这里补上用户身份与"等待输入"的说明，让「编排」tab 在用户回合也有内容。
  //
  // ★ 口径对齐：role 用字面量「用户」，motive 里才带玩家角色真名。
  //   这与 SessionService.buildWaitingForUserSessionPlan（rule 路径）保持一致，
  //   否则同一个会话里 AI 回合显示「陈野」、rule 回合显示「用户」，面板角色会来回跳。
  const playerName = String((state.player as any)?.name || "用户").trim() || "用户";
  const isPlayerTurn = nextRoleType === "player";
  const resolvedRole = nextRole || (isPlayerTurn ? "用户" : "");
  const resolvedMotive = nextMotive || (isPlayerTurn ? `等待${playerName}输入下一步行动` : "");

  state.lastOrchestrationView = {
    planSource: nextPlanSource || String(previous.planSource || ""),
    role: resolvedRole,
    roleType: nextRoleType || String(previous.roleType || ""),
    motive: resolvedMotive,
    // 仲裁原因与判章结论由并发仲裁层写入，这里只补展示字段，不覆盖。
    arbitrationReason: String(previous.arbitrationReason || ""),
    outcome: String(previous.outcome || ""),
    updatedAt: Date.now(),
  };
}

// 从 state 中读取当前事件，
// 并优先用当前 eventIndex 命中的动态事件来补足 summary/facts/status。
//
// ★ 关键规则：如果 chapterProgress 指向的事件已经是 completed，
//   不允许把"已完成事件"当成 current 暴露给后续 agent，
//   而是自动跳到下一个 idle/active/waiting_input 的事件。
export function readRuntimeCurrentEventState(state: unknown): RuntimeCurrentEventState {
  if (!isRecord(state)) {
    return normalizeRuntimeCurrentEventState(undefined);
  }
  const progress = readChapterProgressState(state);
  const dynamicEvents = normalizeRuntimeDynamicEventList(state.dynamicEvents);
  const matchedDynamicEvent = dynamicEvents.find((item) => item.eventIndex === progress.eventIndex) || null;

  // 如果 progress 指向的事件已 completed，向后找第一个未完成事件
  const isCompleted = (status: string): boolean => String(status || "").trim().toLowerCase() === "completed";
  if (isCompleted(progress.eventStatus) || (matchedDynamicEvent && isCompleted(matchedDynamicEvent.status))) {
    const nextEvent = dynamicEvents
      .slice()
      .sort((a, b) => Number(a.eventIndex || 0) - Number(b.eventIndex || 0))
      .find((item) => Number(item.eventIndex || 0) > Number(progress.eventIndex || 0)
        && !isCompleted(String(item.status || "")));
    if (nextEvent) {
      return normalizeRuntimeCurrentEventState(state.currentEvent, {
        index: Number(nextEvent.eventIndex || 1),
        kind: String(nextEvent.kind || progress.eventKind || "scene"),
        summary: String(nextEvent.summary || ""),
        facts: Array.isArray(nextEvent.runtimeFacts) ? nextEvent.runtimeFacts : [],
        status: String(nextEvent.status || "active") as any,
      });
    }
  }

  return normalizeRuntimeCurrentEventState(state.currentEvent, {
    index: progress.eventIndex,
    kind: progress.eventKind,
    summary: matchedDynamicEvent?.summary || progress.eventSummary,
    facts: matchedDynamicEvent?.runtimeFacts || [],
    status: progress.eventStatus,
  });
}

// 将 chapterProgress 当前指向的事件同步回 `state.currentEvent`，
// 避免 UI/提示词继续读取到过期 currentEvent。
//
// 复用 readRuntimeCurrentEventState 的"completed → 自动跳到下一个未完成事件"规则，
// 防止 storyInfo / 编排师 prompt 还在引用已经标记 completed 的旧事件。
//
// 注意：必须把 state.currentEvent 临时清空再调 readRuntimeCurrentEventState，
// 否则 normalizeRuntimeCurrentEventState 会用旧值覆盖新算出的 index/summary/status。
export function syncRuntimeCurrentEventFromChapterProgress(state: JsonRecord): RuntimeCurrentEventState {
  const previous = state.currentEvent;
  delete state.currentEvent;
  try {
    const next = readRuntimeCurrentEventState(state);
    state.currentEvent = next;
    return next;
  } catch (err) {
    // 兜底：算出不来也要保留旧值
    if (previous !== undefined) state.currentEvent = previous;
    throw err;
  }
}

// 整体覆盖动态事件列表，同时统一做归一化。
export function setRuntimeDynamicEventList(state: JsonRecord, list: RuntimeDynamicEventState[]): RuntimeDynamicEventState[] {
  const next = normalizeRuntimeDynamicEventList(list);
  state.dynamicEvents = next;
  return next;
}

// 按 eventIndex 插入或更新一条动态事件，
// 并在更新当前事件时同步刷新 `state.currentEvent`。
export function upsertRuntimeDynamicEventState(
  state: JsonRecord,
  patch: Partial<RuntimeDynamicEventState> & { eventIndex: number },
): RuntimeDynamicEventState {
  const progress = readChapterProgressState(state);
  const eventIndex = Number.isFinite(Number(patch.eventIndex)) ? Math.max(1, Number(patch.eventIndex)) : progress.eventIndex;
  const currentEvent = readRuntimeCurrentEventState(state);
  const dynamicEvents = normalizeRuntimeDynamicEventList(state.dynamicEvents);
  const matchedIndex = dynamicEvents.findIndex((item) => item.eventIndex === eventIndex);
  console.log("[upsertRuntimeDynamicEventState]", {
    eventIndex,
    matchedIndex,
    patchStatus: patch.status,
    hasStatusInPatch: patch.status !== undefined,
  });
  // 新建事件时优先继承当前 chapterProgress 指向的 phase/kind/summary，
  // 这样调用方只传少数字段也能得到完整事件对象。
  const base = matchedIndex >= 0
    ? dynamicEvents[matchedIndex]
    : normalizeRuntimeDynamicEventState({
      eventIndex,
      phaseId: eventIndex === progress.eventIndex ? progress.phaseId : "",
      kind: eventIndex === progress.eventIndex ? progress.eventKind : currentEvent.kind,
      flowType: resolveRuntimeEventFlowType({
        eventKind: eventIndex === progress.eventIndex ? progress.eventKind : currentEvent.kind,
        phaseId: eventIndex === progress.eventIndex ? progress.phaseId : "",
      }),
      summary: eventIndex === progress.eventIndex ? progress.eventSummary : currentEvent.summary,
      runtimeFacts: eventIndex === progress.eventIndex ? currentEvent.facts : [],
      status: eventIndex === progress.eventIndex ? progress.eventStatus : "idle",
      allowedRoles: [],
      userNodeId: eventIndex === progress.eventIndex ? progress.userNodeId : "",
      summarySource: "system",
      memorySummary: "",
      memoryFacts: [],
      updateTime: 0,
    });
  const next = normalizeRuntimeDynamicEventState({
    ...base,
    ...patch,
    eventIndex,
  });
  if (matchedIndex >= 0) {
    dynamicEvents[matchedIndex] = next;
  } else {
    dynamicEvents.push(next);
    dynamicEvents.sort((a, b) => a.eventIndex - b.eventIndex);
  }
  setRuntimeDynamicEventList(state, dynamicEvents);
  if (eventIndex === progress.eventIndex) {
    syncRuntimeCurrentEventFromChapterProgress(state);
  }
  return next;
}

// 用 digest 级字段统一回写动态事件，避免各处重复手拼 summary/runtimeFacts/memoryFacts。
export function upsertRuntimeEventDigestState(
  state: JsonRecord,
  patch: Partial<RuntimeEventDigestState> & { eventIndex?: number | null },
): RuntimeEventDigestState {
  const currentDigest = readRuntimeCurrentEventDigestState(state);
  const targetEventIndex = Number.isFinite(Number(patch.eventIndex))
    ? Math.max(1, Number(patch.eventIndex))
    : currentDigest.eventIndex;
  const baseDigest = readRuntimeEventDigestByIndexState(state, targetEventIndex) || currentDigest;
  upsertRuntimeDynamicEventState(state, {
    eventIndex: targetEventIndex,
    kind: patch.eventKind || baseDigest.eventKind,
    flowType: patch.eventFlowType || baseDigest.eventFlowType,
    summary: patch.eventSummary == null
      ? baseDigest.eventSummary
      : String(patch.eventSummary || "").trim(),
    runtimeFacts: Array.isArray(patch.eventFacts)
      ? patch.eventFacts.map((item) => String(item || "").trim()).filter(Boolean)
      : baseDigest.eventFacts,
    summarySource: patch.summarySource || baseDigest.summarySource,
    memorySummary: patch.memorySummary == null
      ? baseDigest.memorySummary
      : String(patch.memorySummary || "").trim(),
    memoryFacts: Array.isArray(patch.memoryFacts)
      ? patch.memoryFacts.map((item) => String(item || "").trim()).filter(Boolean)
      : baseDigest.memoryFacts,
    updateTime: Number.isFinite(Number(patch.updateTime))
      ? Math.max(0, Number(patch.updateTime))
      : baseDigest.updateTime,
    status: patch.eventStatus || baseDigest.eventStatus,
    allowedRoles: Array.isArray(patch.allowedRoles)
      ? patch.allowedRoles.map((item) => String(item || "").trim()).filter(Boolean)
      : baseDigest.allowedRoles,
    userNodeId: patch.userNodeId == null
      ? baseDigest.userNodeId
      : String(patch.userNodeId || "").trim(),
  });
  return readRuntimeEventDigestByIndexState(state, targetEventIndex) || baseDigest;
}

// 更新 chapterProgress，并同步刷新 `currentEvent` 的基础索引/摘要/状态。
export function setChapterProgressState(state: JsonRecord, patch: Partial<ChapterProgressState>): ChapterProgressState {
  const current = readChapterProgressState(state);
  const next = normalizeChapterProgressState({
    ...current,
    ...patch,
  });
  state.chapterProgress = next;
  state.currentEvent = normalizeRuntimeCurrentEventState(state.currentEvent, {
    index: next.eventIndex,
    kind: next.eventKind,
    summary: next.eventSummary,
    facts: [],
    status: next.eventStatus,
  });
  return next;
}

// 生成正式会话 id。
export function createGameSessionId(): string {
  return `gs_${Date.now()}_${u.uuid().replace(/-/g, "").slice(0, 10)}`;
}

// 统一当前时间戳入口，便于后续替换或 mock。
export function nowTs(): number {
  return Date.now();
}

// 归一化整份 session state。
// 这里会把 world/chapter/player/narrator/npcs/chapterProgress/currentEvent 全部补齐成运行态标准格式。
export function normalizeSessionState(
  raw: unknown,
  worldId: number,
  chapterId: number | null,
  rolePair: RolePair,
  worldRaw?: unknown,
): JsonRecord {
  const base = parseJsonSafe<JsonRecord>(raw, {});
  const player = isRecord(base.player) ? base.player : {};
  const narrator = isRecord(base.narrator) ? base.narrator : {};
  const rawTurnState = isRecord(base.turnState) ? base.turnState : {};
  const chapterProgress = normalizeChapterProgressState({
    ...base.chapterProgress,
    chapterId: Number(base.chapterProgress?.chapterId || chapterId || 0),
  });
  const currentEvent = normalizeRuntimeCurrentEventState(base.currentEvent, {
    index: chapterProgress.eventIndex,
    kind: chapterProgress.eventKind,
    summary: chapterProgress.eventSummary,
    facts: [],
    status: chapterProgress.eventStatus,
  });
  const dynamicEvents = normalizeRuntimeDynamicEventList(base.dynamicEvents);
  const world = parseJsonSafe<JsonRecord>(worldRaw, {});
  const settings = normalizeWorldSettings(world.settings, {
    coverPath: world.coverPath,
    publishStatus: world.publishStatus,
  });
  const mergedPlayer = mergeRuntimeRoleWithStoryRole(rolePair.playerRole, player, "用户");
  const mergedNarrator = mergeRuntimeRoleWithStoryRole(rolePair.narratorRole, narrator, "旁白");
  const normalizedPlayerName = String(mergedPlayer.name || rolePair.playerRole.name || "用户").trim() || "用户";
  const expectedRoleType = String(rawTurnState.expectedRoleType || "player").trim() || "player";
  const normalizedChapterId = Number.isFinite(Number(chapterId)) ? Math.max(0, Number(chapterId || 0)) : 0;
  const normalizedBaseChapterId = Number.isFinite(Number(base.chapterId || base.chapterProgress?.chapterId || 0))
    ? Math.max(0, Number(base.chapterId || base.chapterProgress?.chapterId || 0))
    : 0;
  const normalizedChapterTitle = normalizedChapterId > 0 && normalizedBaseChapterId !== normalizedChapterId
    ? ""
    : String(base.chapterTitle || "").trim();

  return {
    ...base,
    // 运行态归一化要以本次调用显式传入的世界/章节为准。
    // 旧快照里的 version/worldId/round/chapterId 只能当补充，不能反向覆盖这次请求的权威值。
    version: 1,
    worldId,
    round: Number.isFinite(Number(base.round)) ? Number(base.round) : 0,
    // 外部已经明确传入当前章节时，运行态必须强制对齐这次请求的章节，
    // 不能再让旧快照里的 chapterId 反向覆盖回来，否则会把别的章节状态串进当前链路。
    chapterId: normalizedChapterId,
    // 章节标题只在章节 ID 未发生冲突时才允许沿用旧值；
    // 一旦旧快照里的章节 ID 和当前章节不一致，这里先清空，后续由章节行数据回填权威标题。
    chapterTitle: normalizedChapterTitle,
    player: {
      ...mergedPlayer,
      roleType: "player",
      name: normalizedPlayerName,
    },
    narrator: {
      ...mergedNarrator,
      roleType: "narrator",
      name: String(mergedNarrator.name || rolePair.narratorRole.name || "旁白").trim() || "旁白",
    },
    flags: isRecord(base.flags) ? base.flags : {},
    vars: isRecord(base.vars) ? base.vars : {},
    npcs: normalizeRuntimeNpcMap(base.npcs, settings.roles),
    inventory: Array.isArray(base.inventory) ? base.inventory : [],
    unlockedRoles: Array.isArray(base.unlockedRoles) ? base.unlockedRoles : [],
    recentEvents: Array.isArray(base.recentEvents) ? base.recentEvents : [],
    chapterProgress,
    currentEvent,
    dynamicEvents,
    // 显式保留小游戏状态，避免 ...base 展开时丢失 miniGame 字段。
    // 小游戏状态由 handleMiniGameTurn 写入 state.miniGame，
    // normalizeSessionState 必须保留该字段，否则下次 addSessionMessage 调用时
    // isMiniGameActiveState(state) 会返回 false，导致小游戏输入不被拦截。
    miniGame: (() => {
      const root = isRecord(base.miniGame) ? base.miniGame : {};
      // 确保必要的子字段存在，避免后续读取时出错
      if (!root.rulebook || typeof root.rulebook !== "object") root.rulebook = {};
      if (!root.session || typeof root.session !== "object") root.session = {};
      if (!root.writeback || typeof root.writeback !== "object") root.writeback = {};
      if (!root.ui || typeof root.ui !== "object") root.ui = {};
      if (!Array.isArray(root.actionLog)) root.actionLog = [];
      if (typeof root.memorySummary !== "string") root.memorySummary = "";
      if (typeof root.passiveReentrySuppressed !== "boolean") root.passiveReentrySuppressed = false;
      return root;
    })(),
    // turnState 默认交给用户发言；如果已有明确 expectedRoleType，则保留原状态。
    turnState: {
      canPlayerSpeak: typeof rawTurnState.canPlayerSpeak === "boolean" ? rawTurnState.canPlayerSpeak : true,
      expectedRoleType,
      expectedRole: expectedRoleType === "player"
        ? normalizedPlayerName
        : String(rawTurnState.expectedRole || normalizedPlayerName).trim() || normalizedPlayerName,
      lastSpeakerRoleType: String(rawTurnState.lastSpeakerRoleType || "").trim(),
      lastSpeaker: String(rawTurnState.lastSpeaker || "").trim(),
      // ★ 编排师兜底计数（连续未涉及用户发言的编排轮数）必须显式保留，
      //   否则每次读 session 重建 turnState 时都会丢，导致兜底永远无法累计。
      nonUserOrchestrateStreak: Math.max(0, Math.floor(Number(rawTurnState.nonUserOrchestrateStreak) || 0)),
    },
  };
}

// 将 `a.b.c` 这类路径切成键数组，
// 供通用状态访问/写入函数复用。
function splitPath(path: string): string[] {
  return String(path || "")
    .trim()
    .split(".")
    .map((item) => item.trim())
    .filter(Boolean);
}

// 通过点路径读取嵌套值。
export function getValueByPath(source: unknown, path: string): unknown {
  if (!path) return source;
  const keys = splitPath(path);
  let current: unknown = source;
  for (const key of keys) {
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as any)[key];
  }
  return current;
}

// 通过点路径写入嵌套值；中间节点不存在时自动补对象。
export function setValueByPath(target: JsonRecord, path: string, value: unknown): void {
  const keys = splitPath(path);
  if (!keys.length) return;

  let current: JsonRecord = target;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const key = keys[i];
    const next = current[key];
    if (!isRecord(next)) {
      current[key] = {};
    }
    current = current[key] as JsonRecord;
  }
  current[keys[keys.length - 1]] = value;
}

// 条件表达式允许直接传 JSON 文本，因此这里先做一次轻量解析。
function tryParseCondition(input: unknown): unknown {
  if (typeof input !== "string") return input;
  const text = input.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// 比较两个值，支持 equals/contains/in/gt/gte/lt/lte 等基础操作。
function compareValue(left: unknown, right: unknown, op: string): boolean {
  if (op === "equals") return left === right;
  if (op === "filled" || op === "present") {
    if (left === null || left === undefined) return false;
    if (typeof left === "string") return left.trim().length > 0;
    if (Array.isArray(left)) return left.length > 0;
    return true;
  }
  if (op === "contains") {
    if (Array.isArray(left)) return left.some((item) => item === right);
    return String(left ?? "").includes(String(right ?? ""));
  }
  if (op === "in") {
    if (!Array.isArray(right)) return false;
    return right.some((item) => item === left);
  }

  const leftNum = Number(left);
  const rightNum = Number(right);
  if (!Number.isFinite(leftNum) || !Number.isFinite(rightNum)) return false;

  if (op === "gt") return leftNum > rightNum;
  if (op === "gte") return leftNum >= rightNum;
  if (op === "lt") return leftNum < rightNum;
  if (op === "lte") return leftNum <= rightNum;
  return false;
}

// 将自然语言条件文本清洗成便于模糊匹配的规范文本。
function normalizeConditionText(input: unknown): string {
  return String(input || "")
    .replace(/[\s，。、“”"'‘’：:；;（）()【】\[\]\-—_·•・⋯…,.!?！？]/g, "")
    .trim()
    .toLowerCase();
}

// 收集 state 中会影响自然语言条件判定的文本池，
// 包括 memory/currentEvent/chapterProgress/dynamicEvents 等摘要与事实。
function collectStateConditionTexts(state: JsonRecord): string[] {
  const currentEvent = isRecord(state.currentEvent) ? state.currentEvent : {};
  const currentEventDigest = isRecord(state.currentEventDigest) ? state.currentEventDigest : {};
  const chapterProgress = isRecord(state.chapterProgress) ? state.chapterProgress : {};
  const dynamicEvents = Array.isArray(state.dynamicEvents) ? state.dynamicEvents : [];
  const values: string[] = [
    String(state.memorySummary || ""),
    ...(Array.isArray(state.memoryFacts) ? state.memoryFacts.map((item) => String(item || "")) : []),
    ...(Array.isArray(state.memoryTags) ? state.memoryTags.map((item) => String(item || "")) : []),
    String(currentEvent.summary || ""),
    ...(Array.isArray(currentEvent.facts) ? currentEvent.facts.map((item) => String(item || "")) : []),
    String(currentEventDigest.eventSummary || ""),
    ...(Array.isArray(currentEventDigest.eventFacts) ? currentEventDigest.eventFacts.map((item) => String(item || "")) : []),
    String(chapterProgress.eventSummary || ""),
    String(chapterProgress.pendingGoal || ""),
    ...dynamicEvents.flatMap((item) => {
      if (!isRecord(item)) return [];
      return [
        String(item.summary || ""),
        ...(Array.isArray(item.runtimeFacts) ? item.runtimeFacts.map((entry) => String(entry || "")) : []),
        String(item.memorySummary || ""),
        ...(Array.isArray(item.memoryFacts) ? item.memoryFacts.map((entry) => String(entry || "")) : []),
      ];
    }),
  ];
  return values
    .map((item) => normalizeConditionText(item))
    .filter(Boolean);
}

// 用自然语言做一次“软判定”。
// 命中时直接返回 true；无法确定时返回 null，交由结构化条件或 message includes 继续处理。
function evaluateNaturalLanguageCondition(text: string, ctx: ConditionContext): boolean | null {
  const normalized = normalizeConditionText(text);
  if (!normalized) return true;
  const normalizedMessage = normalizeConditionText(ctx.messageContent);
  if (normalizedMessage && (normalizedMessage.includes(normalized) || normalized.includes(normalizedMessage))) {
    return true;
  }
  return null;
}

// 从 ConditionContext 里读取 left operand，
// 支持 `state.xxx`、`meta.xxx`、`message.content`、`eventType` 等路径。
function readContextValue(ctx: ConditionContext, fieldRaw: unknown): unknown {
  const field = String(fieldRaw || "").trim();
  if (!field) return undefined;

  if (field === "message" || field === "message.content") return ctx.messageContent;
  if (field === "event" || field === "eventType") return ctx.eventType;
  if (field.startsWith("state.")) return getValueByPath(ctx.state, field.replace(/^state\./, ""));
  if (field.startsWith("meta.")) return getValueByPath(ctx.meta, field.replace(/^meta\./, ""));

  return getValueByPath(ctx.state, field);
}

// 通用条件引擎。
// 支持：
// - 字符串自然语言条件
// - 结构化条件对象
// - and/or/not 组合条件
// - state_text_contains_all 等运行时扩展操作符
export function evaluateCondition(input: unknown, ctx: ConditionContext): boolean {
  const condition = tryParseCondition(input);

  if (condition === null || condition === undefined) return true;
  if (typeof condition === "boolean") return condition;
  if (typeof condition === "string") {
    const text = condition.trim();
    if (!text) return true;
    // 先尝试自然语言软判定，
    // 失败后再退回最原始的 messageContent includes。
    const semanticMatched = evaluateNaturalLanguageCondition(text, ctx);
    if (semanticMatched !== null) {
      return semanticMatched;
    }
    return ctx.messageContent.includes(text);
  }

  if (Array.isArray(condition)) {
    return condition.every((item) => evaluateCondition(item, ctx));
  }

  if (!isRecord(condition)) return false;

  const op = String(condition.type || condition.op || "equals").trim().toLowerCase();

  if (op === "always") return true;
  if (op === "and") {
    const list = Array.isArray(condition.conditions) ? condition.conditions : [];
    return list.every((item) => evaluateCondition(item, ctx));
  }
  if (op === "or") {
    const list = Array.isArray(condition.conditions) ? condition.conditions : [];
    return list.some((item) => evaluateCondition(item, ctx));
  }
  if (op === "not") {
    const child = condition.condition ?? (Array.isArray(condition.conditions) ? condition.conditions[0] : null);
    return !evaluateCondition(child, ctx);
  }
  // 这个操作符会在整个运行态文本池里查找多个关键 token，
  // 适合“已累计 3 次失败”“已绑定姓名+性别+年龄”这类隐式状态判断。
  if (op === "state_text_contains_all") {
    const values = Array.isArray(condition.value)
      ? condition.value
      : Array.isArray(condition.values)
        ? condition.values
        : [condition.value ?? condition.right];
    const tokens = values.map((item) => normalizeConditionText(item)).filter(Boolean);
    if (!tokens.length) return false;
    const textPool = collectStateConditionTexts(ctx.state).join("\n");
    return tokens.every((token) => textPool.includes(token));
  }

  const left = readContextValue(ctx, condition.field ?? condition.left);
  const right = condition.value ?? condition.right;
  if (["equals", "contains", "in", "gt", "gte", "lt", "lte"].includes(op)) {
    return compareValue(left, right, op);
  }

  return false;
}

// 将 action 列表统一归一化成对象数组。
export function normalizeActionList(input: unknown): JsonRecord[] {
  const raw = tryParseCondition(input);
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.filter((item): item is JsonRecord => isRecord(item));
  }
  if (isRecord(raw) && Array.isArray(raw.actions)) {
    return raw.actions.filter((item): item is JsonRecord => isRecord(item));
  }
  if (isRecord(raw)) return [raw];
  return [];
}

// 归一化世界 settings，顺手把顶层封面/发布状态并回 settings，便于前端直接消费。
export function normalizeWorldSettings(settingsRaw: unknown, topLevel: { coverPath?: unknown; publishStatus?: unknown }): JsonRecord {
  const settings = parseJsonSafe<JsonRecord>(settingsRaw, {});
  const coverPath = String(topLevel.coverPath || "").trim();
  const publishStatus = String(topLevel.publishStatus || "").trim();
  settings.roles = normalizeSettingsRoles(settings.roles);
  if (coverPath) {
    settings.coverPath = coverPath;
  }
  if (publishStatus) {
    settings.publishStatus = publishStatus;
  }
  return settings;
}

// 归一化世界输出，补齐 settings / 用户角色 / 旁白角色。
export function normalizeWorldOutput(row: any, options?: { minimal?: boolean }): JsonRecord | null {
  if (!row) return null;
  if (options?.minimal) {
    // list 场景：只返回轻量字段，settings/roles 等大字段全部省略
    return {
      id: row.id,
      projectId: row.projectId,
      name: String(row.name || ""),
      intro: String(row.intro || ""),
      coverPath: String(row.coverPath || ""),
      coverBgPath: String(row.coverBgPath || ""),
      publishStatus: String(row.publishStatus || ""),
      playerRole: row.playerRole,
      narratorRole: row.narratorRole,
      // 显式置空，防止 ...row 把巨大的 settings 字段带进来
      settings: {},
    };
  }
  const rolePair = normalizeRolePair(row.playerRole, row.narratorRole);
  const settings = normalizeWorldSettings(row.settings, {
    coverPath: row.coverPath,
    publishStatus: row.publishStatus,
  });
  return {
    ...row,
    name: String(row.name || ""),
    intro: String(row.intro || ""),
    coverPath: String(row.coverPath || ""),
    coverBgPath: String(row.coverBgPath || ""),
    publishStatus: String(row.publishStatus || ""),
    settings,
    playerRole: rolePair.playerRole,
    narratorRole: rolePair.narratorRole,
  };
}

// ============================================================================
// 世界书条目归一化（阶段1：存储 + CRUD）
//
// t_worldBook 表里 keys/selectiveKeys 存 JSON 数组文本，constant 存 0/1 整数。
// 这里负责把数据库行归一化成前端直接消费的条目对象（布尔/数组/数字都转好）。
// 导入 worldbook.json 时也复用同一套归一化，保证字段容错（缺字段给默认值）。
// ============================================================================

/** 世界书条目（前端消费的归一化形态） */
export interface WorldBookEntry {
  id?: number;
  worldId?: number;
  entryId: string;
  title: string;
  category: string;
  keys: string[];
  constant: boolean;
  probability: number;
  order: number;
  group: string;
  selectiveLogic: string;
  selectiveKeys: string[];
  content: string;
  sort: number;
  createTime?: number;
  updateTime?: number;
  /** 允许注入的 Agent Key 列表；空或含 "all" 表示全部 Agent */
  agentList?: string[];
  /**
   * 粘性轮数（被命中后保持激活的编排轮数）。
   * - 默认 3（非常驻条目）；也可显式 0（命中即用、不粘）
   * - 范围 [0, 99]，超出会被 normalizeWorldBookEntry 截到合法范围
   * - 缺失或 null/undefined 时回退到 WORLD_BOOK_STICKINESS_DEFAULT
   */
  stickiness?: number;
}

/** 合法类目白名单（导入时容错：非法值归到 "world"） */
const WORLD_BOOK_CATEGORIES = ["constants", "locations", "characters", "factions", "items", "events", "world", "random"];

/** 合法 selectiveLogic 枚举（空串表示无） */
const WORLD_BOOK_LOGIC_VALUES = ["AND ANY", "AND ALL", "NOT ANY", "NOT ALL"];

/** 把单个条目（数据库行 或 导入 JSON）归一化成 WorldBookEntry */
export function normalizeWorldBookEntry(raw: any): WorldBookEntry {
  const obj = parseJsonSafe<JsonRecord>(raw, {});
  const source = (raw && typeof raw === "object") ? raw : obj;
  const parseKeys = (value: unknown): string[] => {
    if (Array.isArray(value)) {
      return value.map((item) => String(item || "").trim()).filter(Boolean);
    }
    const parsed = parseJsonSafe<string[]>(value, []);
    return Array.isArray(parsed) ? parsed.map((item) => String(item || "").trim()).filter(Boolean) : [];
  };
  const categoryRaw = String(source.category || source.type || "world").trim();
  const category = WORLD_BOOK_CATEGORIES.includes(categoryRaw) ? categoryRaw : "world";
  const logicRaw = String(source.selectiveLogic || source.selective_logic || "").trim();
  const selectiveLogic = WORLD_BOOK_LOGIC_VALUES.includes(logicRaw) ? logicRaw : "";
  const probability = Number.isFinite(Number(source.probability)) ? Math.max(0, Math.min(100, Math.floor(Number(source.probability)))) : 100;
  const order = Number.isFinite(Number(source.order)) ? Math.floor(Number(source.order)) : 100;
  const sort = Number.isFinite(Number(source.sort)) ? Math.floor(Number(source.sort)) : 0;
  return {
    id: Number.isFinite(Number(source.id)) ? Number(source.id) : undefined,
    worldId: Number.isFinite(Number(source.worldId)) ? Number(source.worldId) : undefined,
    entryId: String(source.entryId || source.entry_id || source.id || "").trim(),
    title: String(source.title || source.name || "").trim(),
    category,
    keys: parseKeys(source.keys),
    constant: Boolean(source.constant) || Number(source.constant) === 1,
    probability,
    order,
    group: String(source.group || "").trim(),
    selectiveLogic,
    selectiveKeys: parseKeys(source.selectiveKeys || source.selective_keys),
    content: String(source.content || source.text || "").trim(),
    sort,
    createTime: Number.isFinite(Number(source.createTime)) ? Number(source.createTime) : undefined,
    updateTime: Number.isFinite(Number(source.updateTime)) ? Number(source.updateTime) : undefined,
    agentList: parseKeys(source.agentList),
    stickiness: (() => {
      const raw = source.stickiness;
      if (raw === null || raw === undefined || raw === "") return WORLD_BOOK_STICKINESS_DEFAULT;
      const n = Math.floor(Number(raw));
      if (!Number.isFinite(n)) return WORLD_BOOK_STICKINESS_DEFAULT;
      return Math.max(0, Math.min(99, n));
    })(),
  };
}

/** 把数据库行数组归一化成条目数组（按 sort 升序、id 升序） */
export function normalizeWorldBookOutput(rows: any[]): WorldBookEntry[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => normalizeWorldBookEntry(row))
    .filter((entry) => entry.title || entry.content)
    .sort((a, b) => {
      if (a.sort !== b.sort) return a.sort - b.sort;
      return (a.id || 0) - (b.id || 0);
    });
}

/** 把前端条目对象序列化成数据库写入 payload（keys/selectiveKeys 转 JSON 文本，constant 转 0/1） */
export function serializeWorldBookEntry(entry: Partial<WorldBookEntry>, worldId: number): JsonRecord {
  const normalized = normalizeWorldBookEntry(entry);
  return {
    worldId,
    entryId: normalized.entryId,
    title: normalized.title,
    category: normalized.category,
    keys: JSON.stringify(normalized.keys || []),
    constant: normalized.constant ? 1 : 0,
    probability: normalized.probability,
    order: normalized.order,
    group: normalized.group,
    selectiveLogic: normalized.selectiveLogic,
    selectiveKeys: JSON.stringify(normalized.selectiveKeys || []),
    content: normalized.content,
    sort: normalized.sort,
    agentList: JSON.stringify(normalized.agentList || []),
    stickiness: typeof normalized.stickiness === "number"
      ? normalized.stickiness
      : WORLD_BOOK_STICKINESS_DEFAULT,
  };
}

// ============================================================================
// 世界书注入引擎（阶段2）
//
// 自由模式下，世界书条目按关键词匹配注入编排师上下文。
// - constant 条目（世界宪法层，如"主角核心规则"）始终注入，不分 category
// - 非 constant 条目仅 locations/events/world/random 四类参与注入
//   （characters/factions/items 走参数卡，不重复注入）
// - keys 匹配 scanText：纯文本 includes，/regex/ 包裹的按正则（try-catch 容错）
// - 按 order 升序排序，按 token 预算（chars/4 估算）截断低优先级
// ============================================================================

/** 注入允许的非 constant 类目（characters/factions/items 走参数卡） */
const WORLD_BOOK_INJECTABLE_CATEGORIES = new Set(["locations", "events", "world", "random"]);

/** token 估算：与 NarrativeOrchestrator.estimatePromptTokens 一致（chars/4） */
function estimateWorldBookTokens(text: string): number {
  const chars = String(text || "").length;
  return chars ? Math.max(1, Math.ceil(chars / 4)) : 0;
}

/** 检查单个 key 是否命中扫描文本。支持 /regex/ 正则（容错降级为纯文本） */
function matchWorldBookKey(key: string, scanText: string): boolean {
  const k = String(key || "").trim();
  if (!k) return false;
  // /pattern/flags 包裹视为正则
  const regexMatch = k.match(/^\/(.+)\/([gimsuy]*)$/);
  if (regexMatch) {
    try {
      return new RegExp(regexMatch[1], regexMatch[2]).test(scanText);
    } catch {
      // 非法正则降级为纯文本包含
      return scanText.includes(k);
    }
  }
  return scanText.includes(k);
}

/**
 * 从世界书条目里选出本轮要注入的条目。
 *
 * @param entries 全部世界书条目（已归一化）
 * @param scanText 扫描文本（latestPlayerMessage + recentDialogue content 拼接）
 * @param tokenBudget token 预算上限（compact 800 / advanced 2000）
 * @returns 按 order 排序、预算内的条目列表
 */
/**
 * 判断某条目是否对指定 Agent 可见。
 * - agentList 为空或含 "all" → 对全部 Agent 可见
 * - 否则只在 agentList 包含 agentKey 时注入
 */
function worldBookEntryVisibleToAgent(entry: WorldBookEntry, agentKey: string): boolean {
  const list = entry.agentList;
  if (!Array.isArray(list) || !list.length) return true;
  if (list.includes("all")) return true;
  return list.includes(agentKey);
}



/** 按上限截断单个条目的 content（仅做安全网；正常条目应在编辑时控长度） */
function truncateEntryContent(content: string): string {
  const text = String(content || "");
  if (text.length <= WB_CONST.WORLD_BOOK_ENTRY_MAX_CHARS) return text;
  return text.slice(0, WB_CONST.WORLD_BOOK_ENTRY_MAX_CHARS);
}

export function selectWorldBookForInjection(
  entries: WorldBookEntry[],
  scanText: string,
  tokenBudget: number,
  agentKey?: string,
  /**
   * 上轮激活粘性表 {entryId -> 剩余轮数}。用于在 keys 不命中时仍保持条目激活。
   * - 命中（constant 或 keys 匹配）的条目：粘性重置为 WORLD_BOOK_STICKINESS_DEFAULT
   * - 仅靠粘性撑住、未在本轮 keys 命中的条目：粘性 -1，归零则本轮不返回
   * - 本轮未出现、但粘性 > 0 的条目：不返回（粘性只在前一轮 active 集合上递减）
   */
  stickyMap?: WorldBookStickyMap,
): { entries: WorldBookEntry[]; stickyMap: WorldBookStickyMap } {
  if (!Array.isArray(entries) || !entries.length) {
    return { entries: [], stickyMap: {} };
  }
  const text = String(scanText || "");

  // 1. 筛选：分两层 ——
  //    (a) 本轮 keys 命中 / constant：刷新粘性，进入"本轮匹配"集合
  //    (b) sticky > 0 且本轮 keys 未命中：粘性 -1，归零丢弃；未归零仍保留
  const sticky = stickyMap && typeof stickyMap === "object" ? stickyMap : {};
  const matched: WorldBookEntry[] = [];
  const hitIds = new Set<string>();
  const nextSticky: Record<string, number> = {};

  for (const entry of entries) {
    if (!entry || !entry.content) continue;
    const entryId = String(entry.entryId || entry.id || entry.title || "").trim();
    if (!entryId) continue;

    const isConstant = !!entry.constant;

    // 常驻条目：先过 agentKey 可见性过滤，再无条件注入（豁免 token 预算 / 条目数上限）
    if (isConstant) {
      if (agentKey && !worldBookEntryVisibleToAgent(entry, agentKey)) continue;
      matched.push({ ...entry, content: truncateEntryContent(entry.content) });
      hitIds.add(entryId);
      nextSticky[entryId] = typeof entry.stickiness === "number"
        ? entry.stickiness
        : WORLD_BOOK_STICKINESS_DEFAULT;
      continue;
    }

    if (agentKey && !worldBookEntryVisibleToAgent(entry, agentKey)) continue;

    const keyHit = WORLD_BOOK_INJECTABLE_CATEGORIES.has(entry.category)
      && Array.isArray(entry.keys)
      && entry.keys.length > 0
      && entry.keys.some((key) => matchWorldBookKey(key, text));

    if (keyHit) {
      matched.push({ ...entry, content: truncateEntryContent(entry.content) });
      hitIds.add(entryId);
      nextSticky[entryId] = typeof entry.stickiness === "number"
        ? entry.stickiness
        : WORLD_BOOK_STICKINESS_DEFAULT;
      continue;
    }

    // (b) sticky 撑住：本轮 keys 未命中，但上轮激活粘性 > 0，递减后保留
    const prior = Number(sticky[entryId] || 0);
    if (prior > 0) {
      const remaining = prior - 1;
      nextSticky[entryId] = remaining;
      // 仅当 remaining > 0 时本轮保留；归零就丢弃（不再激活）
      if (remaining > 0) {
        matched.push({ ...entry, content: truncateEntryContent(entry.content) });
      }
    }
  }

  // 2. 按 order 升序排序（order 大的靠后）
  matched.sort((a, b) => (a.order || 0) - (b.order || 0));

  // 3. 分类：
  //    - constants：永远保留，豁免 token 预算和条目数上限
  //    - stickyEntries：仅靠粘性撑住的条目（keyHit=false 且 prior>0），也豁免 token 预算
  //    - nonStickyNonConst：普通 keyHit 条目，才受 token 预算截断
  const constants = matched.filter((e) => e.constant);
  const stickyEntries = matched.filter((e) => !e.constant && (sticky[String(e.entryId || e.id || e.title || "")] || 0) > 0);
  const nonStickyNonConst = matched.filter((e) => !e.constant && (sticky[String(e.entryId || e.id || e.title || "")] || 0) <= 0);

  let used = [...constants, ...stickyEntries].reduce((acc, e) => acc + estimateWorldBookTokens(e.content), 0);
  const keptNonSticky: WorldBookEntry[] = [];
  for (const entry of nonStickyNonConst) {
    const cost = estimateWorldBookTokens(entry.content);
    if (used + cost > tokenBudget && keptNonSticky.length > 0) {
      continue;
    }
    keptNonSticky.push(entry);
    used += cost;
  }
  // 常驻 > 粘性条目 > 普通条目
  const kept = [...constants, ...stickyEntries, ...keptNonSticky];

  // 4. 条目数上限（最大 30 条）。常驻和粘性条目优先保留，超出部分截掉普通条目。
  const capped = kept.slice(0, WORLD_BOOK_ACTIVATED_MAX_ENTRIES);

  // 5. 清理粘性表：仅保留本轮还在用（命中或粘性仍 > 0）的 entryId，
  //    归零/未参与的条目直接删除，避免 state 无限增长。
  for (const id of Object.keys(nextSticky)) {
    const stillActive = hitIds.has(id) || capped.some((e) => String(e.entryId || e.id || e.title || "") === id);
    if (!stillActive || nextSticky[id] <= 0) {
      delete nextSticky[id];
    }
  }

  return { entries: capped, stickyMap: nextSticky };
}

/**
 * 读取/写入激活世界书粘性表的辅助类型。
 *
 * 调用方模式：
 * - 调用前：getStickyMap(state.vars.worldBookSticky)
 * - 调用后：state.vars.worldBookSticky = updatedMap
 *
 * 这样 sticky 跨编排轮次保留在 state 里，常驻/命中条目"保持激活"WORLD_BOOK_STICKINESS_DEFAULT 轮。
 */
export type WorldBookStickyMap = Record<string, number>;
export function getWorldBookStickyMap(vars: unknown): WorldBookStickyMap {
  if (!vars || typeof vars !== "object") return {};
  const raw = (vars as Record<string, unknown>).worldBookSticky;
  if (!raw || typeof raw !== "object") return {};
  const result: WorldBookStickyMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) result[k] = Math.floor(n);
  }
  return result;
}

/**
 * 便捷函数：匹配世界书条目并直接返回拼好的世界知识文本（条目 content 用双换行拼接）。
 *
 * 给任务模式那种"字符串拼 prompt"的 agent 用（TaskDirector/TaskSpeaker），
 * 避免每个 agent 重复 selectWorldBookForInjection + map + join。
 * 无匹配或无条目时返回空串。
 */
export function buildWorldKnowledgeText(
  entries: WorldBookEntry[] | null | undefined,
  scanText: string,
  tokenBudget: number,
  agentKey?: string,
  stickyMap?: WorldBookStickyMap,
): string {
  const { text } = buildWorldKnowledgeTextWithSticky(entries, scanText, tokenBudget, agentKey, stickyMap);
  return text;
}

/**
 * 与 buildWorldKnowledgeText 相同，但额外返回本轮更新后的粘性表。
 *
 * 用途：
 * - 调用方应把返回的 stickyMap 写回 state.vars.worldBookSticky，供下一轮编排沿用；
 * - 这样常驻条目在 keys 不命中时仍能在 WORLD_BOOK_STICKINESS_DEFAULT 轮编排里保持激活。
 */
export function buildWorldKnowledgeTextWithSticky(
  entries: WorldBookEntry[] | null | undefined,
  scanText: string,
  tokenBudget: number,
  agentKey?: string,
  stickyMap?: WorldBookStickyMap,
): { text: string; matched: WorldBookEntry[]; stickyMap: WorldBookStickyMap } {
  if (!Array.isArray(entries) || !entries.length) {
    return { text: "", matched: [], stickyMap: {} };
  }
  const { entries: matched, stickyMap: nextSticky } = selectWorldBookForInjection(
    entries, scanText, tokenBudget, agentKey, stickyMap,
  );
  if (!matched.length) {
    return { text: "", matched: [], stickyMap: nextSticky };
  }
  const text = matched.map((entry) => entry.content).filter(Boolean).join("\n\n");


  return { text, matched, stickyMap: nextSticky };
}
// 归一化章节输出，并同步构建 runtimeOutline。
export function normalizeChapterOutput(row: any): JsonRecord | null {
  if (!row) return null;
  const normalized = normalizeChapterFields({
    content: row.content,
    openingRole: row.openingRole,
    openingText: row.openingText,
    entryCondition: row.entryCondition,
    completionCondition: row.completionCondition,
  });
  const runtimeOutline = buildChapterRuntimeOutline({
    openingRole: normalized.openingRole,
    openingText: normalized.openingText,
    content: normalized.content,
    completionCondition: normalized.completionCondition,
    runtimeOutline: row.runtimeOutline,
  });
  return {
    ...row,
    title: normalizeChapterTitle(row.title, row.sort),
    content: normalized.content,
    openingRole: normalized.openingRole,
    openingText: normalized.openingText,
    // 老章节没有显式配置该字段时仍然默认播放背景音乐。
    bgmAutoPlay: row.bgmAutoPlay === undefined || row.bgmAutoPlay === null
      ? true
      : Number(row.bgmAutoPlay) !== 0,
    showCompletionCondition: Boolean(Number(row.showCompletionCondition || 0)),
    entryCondition: normalized.entryCondition,
    completionCondition: normalized.completionCondition,
    runtimeOutline,
  };
}

// 归一化任务输出，把条件和奖励动作转成对象。
export function normalizeTaskOutput(row: any): JsonRecord | null {
  if (!row) return null;
  return {
    ...row,
    successCondition: parseJsonSafe(row.successCondition, null),
    failCondition: parseJsonSafe(row.failCondition, null),
    rewardAction: parseJsonSafe(row.rewardAction, null),
  };
}

// 归一化触发器输出，把条件和动作表达式转成对象。
export function normalizeTriggerOutput(row: any): JsonRecord | null {
  if (!row) return null;
  return {
    ...row,
    conditionExpr: parseJsonSafe(row.conditionExpr, null),
    actionExpr: parseJsonSafe(row.actionExpr, null),
  };
}

// 归一化消息输出，把 meta / revisitData 从 JSON 文本转成对象。
export function normalizeMessageOutput(row: any): JsonRecord | null {
  if (!row) return null;
  return {
    ...row,
    meta: parseJsonSafe(row.meta, {}),
    revisitData: parseJsonSafe(row.revisitData, null),
  };
}
