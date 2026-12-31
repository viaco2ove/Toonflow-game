import { z } from "zod";
import u from "@/utils";
import {
  JsonRecord,
  buildWorldKnowledgeText,
  getGameDb,
  normalizeWorldBookOutput,
  nowTs,
  parseJsonSafe,
} from "@/lib/gameEngine";
import { worldRoles } from "@/modules/game-runtime/engines/NarrativeOrchestrator";
import { DebugLogUtil } from "@/utils/debugLogUtil";
import {
  resolveMiniGameIntentByAi,
  resolveMiniGameModel,
  type MiniGameIntentLogMeta,
} from "@/modules/game-runtime/services/MiniGameIntentService";
import { resolveSellIntent, resolveShopIntent } from "@/modules/game-runtime/services/MiniGameSellService";
import { getPromptByCode } from "@/lib/promptHelper";
import { scanPluginCommands, findPluginByCommand, executePluginAction, getAllPluginCommands } from "@/lib/PluginExecutor";
import { getPluginDir, loadPluginManifestFromFile } from "@/lib/pluginRegistry";
import { applyFieldSurvivalWriteback } from "@/lib/pluginWriteback";
import { removePluginData, setPluginData, setHotPluginState } from "@/lib/plugins/PluginSessionDataService";
import { abandonActiveFreeChapterTaskEvent, createTaskFromUserRequest, ensureFreeTaskMiniGameState, isActiveFreeTaskDoing, readActiveFreeTaskState } from "@/modules/game-runtime/services/FreeChapterTaskService";
import { analyzeIntent, analyzeIntentWithAiFallback, type IntentResult } from "@/modules/game-runtime/agents/intentAnalyzer";
import { resolveIntentAnalysisTiming } from "@/modules/game-runtime/services/agentRuntimeParams";
import {GLOBAL_WORLD_BOOK_TOKEN_BUDGET} from "@/constants/gobal.const";
// 任务模式 Agent 由 SessionService.orchestrateSessionTurn / streamlines 调用，
// 本文件只需导出 readActiveTaskStateFromState、collectNpcListForTask 给上层使用。

export interface MiniGameActionOption {
  action_id: string;
  label: string;
  desc: string;
  aliases?: string[];
}

export interface MiniGameControllerInput {
  userId: number;
  sessionId?: string; // 生产路径（orchestration）必传；debug 路径可选（无数据库 session）
  world: any;
  chapter: any;
  state: JsonRecord;
  recentMessages: Array<Record<string, any>>;
  playerMessage: string;
  mode: "session" | "debug";
}

export interface MiniGameControllerResult {
  intercepted: boolean;
  runtime: JsonRecord | null;
  message: {
    role: string;
    roleType: string;
    eventType: string;
    content: string;
    meta: JsonRecord;
  } | null;
  messages?: Array<{
    role: string;
    roleType: string;
    eventType: string;
    content: string;
    meta: JsonRecord;
  }>;
  /** 小游戏动作产生的编排计划（旁白播报/敌方回合等） */
  pendingNarrativePlan?: MiniGameStepResult["pendingNarrativePlan"];
}

type MiniGameStatus = "idle" | "preparing" | "active" | "settling" | "finished" | "aborted" | "suspended";

interface MiniGameRulebook {
  gameType: string;
  displayName: string;
  version: string;
  goal: string;
  phaseOrder: string[];
  triggerTags: string[];
  passivePatterns: RegExp[];
  ruleSummary: string;
  rulebookNarration?: string;
  setup: (ctx: MiniGameControllerInput, sessionId: string, entrySource: string) => JsonRecord | Promise<JsonRecord>;
  options: (session: JsonRecord) => MiniGameActionOption[];
  applyAction: (session: JsonRecord, actionId: string, ctx: MiniGameControllerInput) => MiniGameStepResult | Promise<MiniGameStepResult>;
}

interface MiniGameStepResult {
  narration?: string;  /** 保留，用于日志/调试；走编排通道后不再直接插入消息 */
  speakerRole?: string;
  speakerRoleType?: string;
  mentorSpeech?: MiniGameMentorSpeechRequest;
  messages?: Array<{
    role: string;
    roleType: string;
    eventType: string;
    content: string;
  }>;
  resultTags?: string[];
  rngUsed?: number[];
  rewardSummary?: JsonRecord;
  writeback?: JsonRecord;
  memorySummary?: string;
  /** 旁白播报/敌方回合的编排计划，走 orchestration → streamlines → streamvoice */
  pendingNarrativePlan?: {
    role: string;
    roleType: string;
    motive: string;
    presetContent?: string;
    awaitUser: boolean;
    nextRole?: string;
    nextRoleType?: string;
    eventType?: string;
    source?: string;
    triggerMemoryAgent?: boolean;
    eventAdjustMode?: string;
    eventStatus?: string;
    nextNarrativePlan?: any;  /** 链式计划 */
  };
}

interface MiniGameMentorSpeechRequest {
  mentor: string;
  gameType: string;
  target: string;
  direction: string;
  narration: string;
}

const CONTROL_ALIASES: Record<string, string[]> = {
  view_status: ["查看状态", "状态", "局势", "看看状态", "查看局势"],
  view_rules: ["查看规则", "规则", "看看规则"],
  resume: ["继续", "继续钓鱼", "恢复小游戏", "恢复", "接着来"],
  suspend: ["暂停", "暂停小游戏", "先暂停"],
};

const TEXT_INPUT_GAME_TYPES = new Set(["research_skill", "alchemy", "upgrade_equipment", "battle", "shop", "plugin"]);

function isTextInputMiniGame(gameType: string) {
  return TEXT_INPUT_GAME_TYPES.has(scalarText(gameType));
}

/**
 * 判断当前小游戏是否是战斗玩法。
 * 这样可以在多个展示和状态同步函数里统一走战斗专用分支。
 */
function isBattleMiniGame(gameType: string) {
  return scalarText(gameType) === "battle";
}

function uniqueTexts(items: string[]) {
  return Array.from(new Set(items.map((item) => scalarText(item)).filter(Boolean)));
}

const PASSIVE_CONFIRM_PATTERNS = [
  /^(好|好的|好啊|好吧)$/,
  /^(开始|开始吧)$/,
  /^(来吧|来)$/,
  /^(可以|可以了|可以吧)$/,
  /^(行|行啊|行吧)$/,
  /^(同意|我同意)$/,
  /^(参加|我参加)$/,
  /^(试试|试一下|那就试试)$/,
  /^(那就|那就来吧)$/,
  /^(一起|一起吧)$/,
  /^(继续|继续吧)$/,
];

function asRecord(input: unknown): JsonRecord {
  return parseJsonSafe<JsonRecord>(input, {});
}

function asArray<T = unknown>(input: unknown): T[] {
  return Array.isArray(input) ? (input as T[]) : [];
}

function deepCloneRecord(input: JsonRecord): JsonRecord {
  try {
    return JSON.parse(JSON.stringify(input || {})) as JsonRecord;
  } catch {
    return { ...input };
  }
}

function scalarText(input: unknown): string {
  const text = String(input ?? "").trim();
  if (!text) return "";
  if (text === "null" || text === "undefined") return "";
  return text;
}

/**
 * 截断发送给模型或日志的长文本。
 *
 * 用途：
 * - 保留足够上下文让模型判断角色语气；
 * - 避免把整章内容、完整参数卡无限制塞进一次请求。
 */
function limitText(input: unknown, maxLength: number): string {
  const text = scalarText(input);
  if (!text) return "";
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

function gameSessionId(gameType: string) {
  return `mg_${gameType}_${Date.now()}_${u.uuid().replace(/-/g, "").slice(0, 8)}`;
}

function hashSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function buildRngQueue(seed: string, size = 64): number[] {
  let state = hashSeed(seed) || 1;
  const queue: number[] = [];
  for (let i = 0; i < size; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    queue.push(state % 100);
  }
  return queue;
}

function takeRng(session: JsonRecord, min = 0, max = 99): number {
  const rngState = asRecord(session.rng_state);
  const queue = asArray<number>(rngState.queue);
  let cursor = Number(rngState.cursor || 0);
  if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
  let raw: number;
  if (queue.length > 0) {
    raw = Number(queue[cursor % queue.length] || 0);
  } else {
    raw = cursor % 100;
  }
  rngState.cursor = cursor + 1;
  session.rng_state = rngState;
  const lower = Math.min(min, max);
  const upper = Math.max(min, max);
  const span = upper - lower + 1;
  return lower + (Math.abs(raw) % span);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function ensureMiniGameRoot(state: JsonRecord): JsonRecord {
  const root = asRecord(state.miniGame);
  root.rulebook = asRecord(root.rulebook);
  root.session = asRecord(root.session);
  root.writeback = asRecord(root.writeback);
  root.ui = asRecord(root.ui);
  root.actionLog = asArray<JsonRecord>(root.actionLog);
  root.memorySummary = scalarText(root.memorySummary);
  root.passiveReentrySuppressed = Boolean(root.passiveReentrySuppressed);
  state.miniGame = root;
  return root;
}

function activeStatuses() {
  return new Set<MiniGameStatus>(["preparing", "active", "settling", "suspended"]);
}

export function isMiniGameActiveState(state: JsonRecord): boolean {
  const session = asRecord(asRecord(state.miniGame).session);
  const status = scalarText(session.status) as MiniGameStatus;
  return activeStatuses().has(status);
}

/**
 * 读取当前活跃任务 id（如果有）。T1.3 意图分析 context aware 用。
 */
function readActiveTaskIdFromState(state: JsonRecord): string | null {
  const card = asRecord(asRecord(state.player).parameterCardJson);
  return scalarText(card.activeTaskId) || null;
}

/**
 * 读取当前活跃任务的完整状态（供 TaskModeOrchestrator 使用）
 *
 * ★ 两个必须做的健壮性处理：
 * 1) status 必须是 "doing"：历史会话里任务结束后 vars.activeFreeTask 可能残留（status=completed/aborted），
 *    只看 title 会让「任务已结束」的会话继续被当成任务模式，任务链无限空转；
 * 2) process 归一成数组：process 曾被 AI 的 processItem 写成一整段字符串，
 *    Array.isArray 判定失败后任务链每轮都认为"推进过程为空"，于是每轮重建阶段、上下文反复膨胀。
 */
export function readActiveTaskStateFromState(state: JsonRecord): {
  title?: string;
  objective?: string;
  process?: string[];
} | null {
  const vars = asRecord(state.vars);
  const activeFreeTask = asRecord(vars.activeFreeTask);
  const status = scalarText(activeFreeTask.status);
  if (scalarText(activeFreeTask.title) && (!status || status === "doing")) {
    return {
      title: scalarText(activeFreeTask.title),
      objective: scalarText(activeFreeTask.objective),
      process: normalizeTaskProcessValue(activeFreeTask.process),
    };
  }
  // 兜底：从 player.parameterCardJson.executing_task 读（仅在 vars 没有活跃任务时才用，
  // 且要求 activeTaskId 存在，避免任务结束后参数卡残留导致误判）
  const card = asRecord(asRecord(state.player).parameterCardJson);
  const exec = asRecord(card.executing_task);
  if (scalarText(card.activeTaskId) && scalarText(exec.title)) {
    return {
      title: scalarText(exec.title),
      objective: scalarText(exec.objective),
      process: normalizeTaskProcessValue(exec.process),
    };
  }
  return null;
}

/**
 * 把任务推进过程（数组或历史遗留的字符串）统一成数组。
 *
 * 用途：老会话的 process 可能是 "；" 连接的一整段文字，读侧必须能归一，否则判定链路会以为推进过程为空；
 *       同时保留每段开头的 [i]/[s] 标记（判定与面板靠它区分"进行中/已完成"）。
 */
function normalizeTaskProcessValue(input: unknown): string[] {
  if (Array.isArray(input)) return input.map((item) => scalarText(item)).filter(Boolean);
  const text = scalarText(input);
  if (!text) return [];
  return text
    .split(/[；;\n]+/u)
    .map((item) => scalarText(item))
    .filter(Boolean);
}

/**
 * 收集任务可用的 NPC 列表（供 TaskDirectorAgent 使用）
 *
 * ★ 必须包含「用户」自己：任务模式下编排师需要知道玩家可以承担什么行动，
 *   角色列表里永远没有 player 会导致编排只会让 NPC 说话、把用户排除在剧情之外。
 */
export function collectNpcListForTask(input: MiniGameControllerInput): Array<{
  id: string;
  name: string;
  roleType?: string;
  card?: string;
}> {
  const world = input.world;
  const state = asRecord(input.state);
  const npcs: Array<{ id: string; name: string; roleType?: string; card?: string }> = [];
  const settings = asRecord(world?.settings);
  const settingRoles = Array.isArray(settings.roles) ? settings.roles as any[] : [];
  // 1) 用户本人：从 state.player 取，作为 roleType=player 的第一项
  const playerRecord = asRecord(state.player);
  const playerName = scalarText(playerRecord.name) || "用户";
  npcs.push({
    id: scalarText(playerRecord.id) || "player",
    name: playerName,
    roleType: "player",
    card: buildCompactRoleCardText(asRecord(playerRecord.parameterCardJson)) || "玩家扮演的角色",
  });
  for (const role of settingRoles) {
    const roleRec = asRecord(role);
    const roleType = scalarText(roleRec.roleType) || "npc";
    if (roleType === "player" || roleType === "narrator") continue;
    const id = scalarText(roleRec.id) || `npc_${scalarText(roleRec.name)}`;
    const name = scalarText(roleRec.name);
    if (!name) continue;
    const card = scalarText(roleRec.description) || JSON.stringify(roleRec.parameterCardJson || {});
    npcs.push({ id, name, roleType, card: card.slice(0, 400) });
  }
  return npcs;
}

/**
 * 把参数卡压成一行紧凑的角色描述。
 *
 * 用途：
 * - 任务链一轮会多次调用模型，完整 JSON.stringify 参数卡（含 raw_setting 等大字段）会重复占满上下文；
 * - 只保留判定真正需要的字段：姓名/性别/等级/性格/当前行为，单条控制在 160 字以内。
 */
function buildCompactRoleCardText(card: Record<string, any>): string {
  if (!card || typeof card !== "object") return "";
  const name = scalarText(card.name || card.role_name);
  const gender = scalarText(card.gender);
  const level = scalarText(card.level);
  const personality = scalarText(card.personality).slice(0, 40);
  const action = scalarText(card.current_action || card.currentAction || card.action).slice(0, 60);
  const parts = [
    name,
    gender ? `性别:${gender}` : "",
    level ? `等级:${level}` : "",
    personality ? `性格:${personality}` : "",
    action ? `当前行为:${action}` : "",
  ].filter(Boolean);
  return parts.join(" | ").slice(0, 160);
}

/**
 * 强制结束小游戏后，彻底清掉本轮小游戏会话与 UI 残留。
 * 否则旧的 transcript 和面板状态仍可能让下一句普通输入再次误触发同一个小游戏。
 */
function clearMiniGameSession(root: JsonRecord) {
  root.session = {};
  root.rulebook = {};
  root.ui = {};
  root.actionLog = [];
  root.writeback = {};
  root.memorySummary = "";
  // ★ 清除历史「退出墓碑」残留：早期版本曾在此写 root.miniGameClosedAt，导致
  //   「显式重进 #野外生存」（本函数亦被开新局路径调用）时把新局误标为已结束，
  //   /plugin/tick 随即 409「小游戏已结束」→ 面板弹出但永远起不来。
  //   墓碑机制已废弃：退出防复活改由「删除 plugin_state + tick 的 heal 守卫」保证。
  //   这里主动 delete，兼带自愈已被旧版本污染过的会话。
  delete (root as Record<string, any>).miniGameClosedAt;
}

/**
 * #退出 后阻止被动再次进入小游戏。
 * 只有显式的 #钓鱼 / #战斗 / 目录选择，才能重新开启小游戏。
 */
function suppressPassiveMiniGameReentry(root: JsonRecord) {
  root.passiveReentrySuppressed = true;
}

/**
 * 当用户显式要求进入小游戏时，解除被动重进抑制。
 * 这样后续新的小游戏流程仍然可以正常运行。
 */
function clearPassiveMiniGameReentrySuppression(root: JsonRecord) {
  root.passiveReentrySuppressed = false;
}

function detectControlAction(input: string): string | null {
  const text = scalarText(input);
  if (!text) return null;
  const normalized = text.replace(/^#/, "").trim();
  for (const [actionId, aliases] of Object.entries(CONTROL_ALIASES)) {
    if (aliases.some((alias) => normalized === alias || normalized.includes(alias))) {
      return actionId;
    }
  }
  return null;
}

function normalizePhase(value: unknown, fallback: string): string {
  const text = scalarText(value);
  return text || fallback;
}

function pushMiniGameLog(root: JsonRecord, entry: JsonRecord) {
  const list = asArray<JsonRecord>(root.actionLog);
  list.push(entry);
  root.actionLog = list.slice(-80);
}

function buildStateDelta(before: JsonRecord, after: JsonRecord): JsonRecord {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const delta: JsonRecord = {};
  Array.from(keys).forEach((key) => {
    const prev = (before || {})[key];
    const next = (after || {})[key];
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      delta[key] = next as any;
    }
  });
  return delta;
}

function buildMiniGameMeta(root: JsonRecord): JsonRecord {
  const session = asRecord(root.session);
  const ui = asRecord(root.ui);
  return {
    miniGame: {
      gameType: scalarText(session.game_type),
      displayName: scalarText(asRecord(root.rulebook).displayName),
      status: scalarText(session.status),
      phase: scalarText(session.phase),
      round: Number(session.round || 0),
      publicState: asRecord(session.public_state),
      acceptsTextInput: Boolean(ui.accepts_text_input),
      inputHint: scalarText(ui.input_hint),
    },
  };
}

function summarizePublicState(publicState: JsonRecord, inventory?: JsonRecord[]): string {
  const entries = Object.entries(publicState)
    .filter(([, value]) => value !== null && value !== undefined && `${value}`.trim() !== "")
    .slice(0, 5)
    .map(([key, value]) => `${key}:${Array.isArray(value) ? value.join("/") : value}`);
  if (inventory && inventory.length) {
    const itemNames = inventory
      .map((item) => scalarText(item.name || item.itemName || item.title))
      .filter(Boolean)
      .slice(0, 10);
    if (itemNames.length) entries.push(`物品栏:${itemNames.join("、")}`);
  }
  return entries.join("，");
}

function buildMiniGameUiStateItems(session: JsonRecord, rulebook: MiniGameRulebook): JsonRecord[] {
  const publicState = asRecord(session.public_state);
  if (rulebook.gameType === "task") {
    return [
      { key: "任务标题", value: scalarText(publicState.task_title) || "当前任务" },
      { key: "任务分类", value: scalarText(publicState.task_category) || "自由任务" },
      { key: "当前目标", value: scalarText(publicState.current_objective) || "待推进" },
      { key: "推进过程", value: asArray<string>(publicState.process_steps).join("；") || "暂无" },
      { key: "成功条件", value: asArray<string>(publicState.success_conditions).join("；") || "暂无" },
      { key: "失败条件", value: asArray<string>(publicState.failure_conditions).join("；") || "暂无" },
      { key: "当前状态", value: scalarText(publicState.current_status) || "进行中" },
    ].filter((item) => scalarText(item.value));
  }
  if (rulebook.gameType === "battle") {
    const enemyList = asArray<JsonRecord>(publicState.enemy_list)
      .map((item) => asRecord(item))
      .filter((item) => Number(item.hp || 0) > 0);
    return [
      { key: "当前目标", value: scalarText(publicState.current_target_name) || "待确认" },
      { key: "用户状态", value: `HP ${Number(publicState.user_hp || 0)}/${Number(publicState.user_max_hp || 0)} · MP ${Number(publicState.user_mp || 0)}/${Number(publicState.user_max_mp || 0)}` },
      { key: "敌人数量", value: `${enemyList.length}` },
      { key: "最近战报", value: scalarText(publicState.last_result) || "战斗尚未开始" },
    ].filter((item) => scalarText(item.value));
  }
  if (rulebook.gameType === "fishing") {
    return [
      { key: "当前水域", value: scalarText(publicState.site_name) || "当前水域" },
      { key: "当前状态", value: scalarText(publicState.current_status) || "准备抛竿" },
      { key: "陪练", value: scalarText(publicState.mentor) || "未选择" },
      { key: "本轮结果", value: scalarText(publicState.last_result) || "暂无" },
      { key: "最近收获", value: scalarText(publicState.last_reward) || "暂无" },
    ].filter((item) => scalarText(item.value));
  }
  if (rulebook.gameType === "research_skill") {
    return [
      { key: "目标技能", value: scalarText(publicState.target_skill_name) || "待输入" },
      { key: "本次消耗", value: `${Number(publicState.cost_money || 5)} 金币` },
      { key: "可选陪练", value: asArray<string>(publicState.available_mentors).join("、") || "可独自研发" },
      { key: "当前方案", value: scalarText(publicState.last_plan) || "暂无" },
      { key: "本次结果", value: scalarText(publicState.last_result) || "待评估" },
      { key: "建议调整", value: scalarText(publicState.last_advice) || "暂无" },
    ].filter((item) => scalarText(item.value));
  }
  if (rulebook.gameType === "alchemy") {
    return [
      { key: "目标丹药", value: scalarText(publicState.recipe_name) || "待输入" },
      { key: "默认药方", value: asArray<string>(publicState.known_recipes).join("、") || "回复丹药方（lv1）" },
      { key: "炼药能力", value: asArray<string>(publicState.alchemy_skills).join("、") || "药草提纯术（lv1）" },
      { key: "等级限制", value: `只能炼制 lv${Number(publicState.user_level || 1)} 及以下丹药` },
      { key: "炼制方案", value: scalarText(publicState.last_formula) || "暂无" },
      { key: "本次结果", value: scalarText(publicState.last_result) || "待评估" },
      { key: "建议调整", value: scalarText(publicState.last_advice) || "暂无" },
    ].filter((item) => scalarText(item.value));
  }
  if (rulebook.gameType === "shop") {
    // 商城小游戏摘要：把类目名 + 物品价都汇总成可读文本，避免 Object 数组 join 出现 [object Object]
    const cats = asArray<{ label?: string; key?: string }>(publicState.categories);
    const items = asArray<{ name?: string; price?: number; category?: string }>(publicState.items);
    const catText = cats.map((c) => scalarText(c.label) || scalarText(c.key)).filter(Boolean).join("、") || "暂无";
    const itemText = items.length
      ? items.map((it) => `${scalarText(it.name)}(${Number(it.price || 0)}金)`).slice(0, 6).join("、")
      : "暂无";
    return [
      { key: "商城开场", value: scalarText(publicState.narration) || "商城已打开" },
      { key: "类别", value: catText },
      { key: "商品", value: itemText },
      { key: "本轮查询", value: scalarText(publicState.last_query) || "浏览中" },
    ].filter((item) => scalarText(item.value));
  }
  if (rulebook.gameType === "upgrade_equipment") {
    return [
      { key: "目标装备", value: scalarText(publicState.equip_name) || "当前装备" },
      { key: "可用材料", value: asArray<string>(publicState.available_materials).join("、") || "暂无矿石/强化石" },
      { key: "强化术", value: `lv${Number(publicState.strengthen_skill_level || 1)}` },
      { key: "等级限制", value: `用户 lv${Number(publicState.user_level || 1)} 以内` },
      { key: "升级方案", value: scalarText(publicState.last_plan) || "暂无" },
      { key: "当前等级", value: scalarText(publicState.current_level) || "0" },
      { key: "本次结果", value: scalarText(publicState.last_result) || "待评估" },
    ].filter((item) => scalarText(item.value));
  }
  return Object.entries(publicState)
    .map(([key, value]) => ({ key, value: Array.isArray(value) ? value.join("/") : scalarText(value) }))
    .filter((item) => scalarText(item.value))
    .slice(0, 10);
}

function buildMiniGamePhaseLabel(session: JsonRecord, rulebook: MiniGameRulebook): string {
  const phase = scalarText(session.phase);
  if (rulebook.gameType === "task") {
    return phase || "任务进行中";
  }
  if (rulebook.gameType === "shop") {
    if (phase === "browsing") return "浏览商品";
    if (phase === "purchasing") return "购买中";
    if (phase === "settling") return "已结束";
    return phase || "逛店中";
  }
  if (rulebook.gameType === "battle") {
    if (phase === "encounter") return "交战中";
    if (phase === "settling") return "已结算";
  }
  if (rulebook.gameType === "fishing") {
    if (phase === "prepare") return "准备中";
    if (phase === "waiting") return "等待结果";
    if (phase === "result") return "本轮结束";
    if (phase === "settling") return "已结束";
  }
  if (rulebook.gameType === "cultivation") {
    if (phase === "choose_practice") return "选择修炼";
    if (phase === "gather_qi") return "修炼中";
    if (phase === "breakthrough") return "冲关";
    if (phase === "settling") return "已结束";
  }
  if (isTextInputMiniGame(rulebook.gameType)) {
    if (phase === "await_input") return "等待方案";
    if (phase === "result") return "已评估";
    if (phase === "settling") return "已结束";
  }
  return phase || "进行中";
}

function buildMiniGameInputHint(rulebook: MiniGameRulebook): string {
  if (rulebook.gameType === "task") {
    return "当前正在执行任务。直接输入你的行动推进任务；输入 #退出 可放弃当前任务。";
  }
  if (rulebook.gameType === "shop") {
    return "直接说想买什么或问价格，例如“有啥卖”“短刀多少钱”“看看武器类”“买一把短刀”，#退出 离开商城";
  }
  if (rulebook.gameType === "werewolf") {
    return "直接输入动作，例如“发言”“进入投票”“投票萧炎”“查验美杜莎”“救萧炎”，#退出 可强制退出小游戏";
  }
  if (rulebook.gameType === "fishing") {
    return "直接输入动作，例如“抛竿”“收杆”“继续钓鱼”，#退出 可强制退出小游戏";
  }
  if (rulebook.gameType === "cultivation") {
    return "直接输入修炼目标、陪练角色或动作，例如“基础功法”“需要陪练”“吐纳”“冲关”“收功”，#退出 可强制退出小游戏";
  }
  if (rulebook.gameType === "mining") {
    return "先说要挖什么、是否需要陪练；之后输入“勘探”“开采”“精挖”“支护”“撤离”，#退出 可强制退出小游戏";
  }
  if (rulebook.gameType === "battle") {
    return "直接输入战斗动作，例如“攻击暴风狼”“施展灭魔步攻击”“防御”“调息回气”，#退出 可强制退出小游戏";
  }
  if (rulebook.gameType === "research_skill") {
    return "直接输入要研发的技能、研发思路、是否需要陪练；每次消耗5金币，#退出 可强制退出小游戏";
  }
  if (rulebook.gameType === "alchemy") {
    return "直接输入药方、药材搭配或火候思路；默认可炼回复丹（lv1），每次消耗1金币，#退出 可强制退出小游戏";
  }
  if (rulebook.gameType === "upgrade_equipment") {
    return "直接输入装备/技能名称、强化方案、是否找人协助；装备消耗材料和1金币，技能消耗20金币，#退出 可强制退出小游戏";
  }
  return "";
}

function normalizeInlineText(input: unknown): string {
  return scalarText(input).replace(/\s+/g, " ").trim();
}

/**
 * 统一压缩小游戏文本输入，尽量消除口语化前后缀和标点干扰。
 * 这样“我想先抛竿试试”“帮我投票萧炎”这类输入也能命中动作。
 */
function normalizeMiniGameActionText(input: unknown): string {
  const source = normalizeInlineText(input)
    .replace(/^#/, "")
    .replace(/[，。！？、,.!?\s]/g, "")
    .trim();
  if (!source) return "";
  return source
    .replace(/^(我想|我要|我先|先|请|请帮我|帮我|让我|现在|这就|准备|尝试|试着)+/u, "")
    .replace(/(一下|一手|试试|看看|吧|呀|啦|呢|哦)+$/u, "")
    .trim();
}

function createPlayerParameterCard(state: JsonRecord) {
  const player = asRecord(state.player);
  const card = asRecord(player.parameterCardJson);
  const rawCardLevel = Number(card.level);
  const cardLevel = Number.isFinite(rawCardLevel) && rawCardLevel > 0 ? Math.floor(rawCardLevel) : 1;
  const currentNextLevelExp = Number(card.next_level_exp);
  card.level = cardLevel;
  card.exp = Math.max(0, Number(card.exp || 0));
  card.next_level_exp = Number.isFinite(currentNextLevelExp) && currentNextLevelExp > 0
    ? Math.max(cardLevel * 100, currentNextLevelExp)
    : (cardLevel * 100);
  card.hp = Number.isFinite(Number(card.hp)) ? Number(card.hp) : 100;
  card.mp = Number.isFinite(Number(card.mp)) ? Number(card.mp) : 0;
  card.money = Number.isFinite(Number(card.money)) ? Number(card.money) : 0;
  card.skills = uniqueTexts(asArray<string>(card.skills));

  // 关键修复：双向同步 state.inventory 和 parameterCard.items！
  // 以 state.inventory 为主，但如果 items 有 inventory 没有的，也补回到 inventory
  const inventory = asArray<JsonRecord>(state.inventory);
  const itemsFromInventory = inventory.map(item => {
    return scalarText(item.name || item.itemName || item.title);
  }).filter(Boolean);

  const existingItems = asArray<string>(card.items);

  // 1. 先把 items 里有但 inventory 里没有的，补回到 inventory
  for (const itemName of existingItems) {
    if (!itemsFromInventory.includes(itemName)) {
      inventory.push({ name: itemName, kind: "loot", rarity: "normal" });
    }
  }

  // 2. 再从完整的 inventory 生成 items
  const fullItemNames = inventory.map(item => {
    return scalarText(item.name || item.itemName || item.title);
  }).filter(Boolean);

  // 保持原有 items 的顺序，但只保留实际存在的
  const mergedItems = [
    ...existingItems.filter(name => fullItemNames.includes(name)),
    ...fullItemNames.filter(name => !existingItems.includes(name)),
  ];
  card.items = uniqueTexts(mergedItems);

  card.equipment = uniqueTexts(asArray<string>(card.equipment));
  player.parameterCardJson = card;
  state.player = player;
  state.inventory = inventory;  // 确保 inventory 被更新
  return card;
}

/**
 * 计算小游戏参数卡默认升级阈值。
 *
 * 用途：
 * - 小游戏里的经验增长统一按 `level * 100` 规则处理；
 * - 避免每个小游戏单独维护自己的升级阈值公式。
 */
function resolveMiniGameNextLevelExp(level: number): number {
  return Math.max(100, Math.max(1, Math.floor(level)) * 100);
}

/**
 * 计算小游戏参数卡默认满血满蓝值。
 *
 * 用途：
 * - 当小游戏奖励触发升级时，需要把 hp/mp 恢复到当前等级满值；
 * - 当前参数卡没有独立 max 字段，这里按基础公式统一回填。
 */
function resolveMiniGameFullResource(level: number): number {
  return 100 + Math.max(1, Math.floor(level)) * 10;
}

/**
 * 规范化小游戏参数卡里的经验与升级进度。
 *
 * 用途：
 * - 支持小游戏直接写入 exp / next_level_exp；
 * - 当经验累计跨过阈值时，自动连续升级并恢复 hp/mp。
 */
function normalizeMiniGameParameterCardProgress(cardInput: JsonRecord): { card: JsonRecord; levelUps: number } {
  const card = { ...cardInput };
  const rawLevel = Number(card.level);
  let level = Number.isFinite(rawLevel) && rawLevel > 0 ? Math.floor(rawLevel) : 1;
  let exp = Math.max(0, Number(card.exp || 0));
  let nextLevelExp = Number(card.next_level_exp);
  if (!Number.isFinite(nextLevelExp) || nextLevelExp <= 0) {
    nextLevelExp = resolveMiniGameNextLevelExp(level);
  }
  nextLevelExp = Math.max(resolveMiniGameNextLevelExp(level), nextLevelExp);
  let levelUps = 0;
  while (exp >= nextLevelExp) {
    exp -= nextLevelExp;
    level += 1;
    nextLevelExp = resolveMiniGameNextLevelExp(level);
    levelUps += 1;
  }
  card.level = level;
  card.exp = exp;
  card.next_level_exp = nextLevelExp;
  if (levelUps > 0) {
    const fullResource = resolveMiniGameFullResource(level);
    card.hp = fullResource;
    card.mp = fullResource;
  }
  return { card, levelUps };
}

/**
 * 读取当前用户等级，供小游戏经验奖励计算复用。
 *
 * 用途：
 * - 钓鱼这类奖励要参考“当前等级 * 50”的上限；
 * - 统一从参数卡读取，避免各小游戏散落着不同的兜底值。
 */
function readMiniGamePlayerLevel(state: JsonRecord): number {
  const card = createPlayerParameterCard(state);
  return Math.max(1, Number(card.level || 1));
}

/**
 * 生成钓鱼小游戏的随机经验奖励。
 *
 * 用途：
 * - 奖励上限遵循“低于当前等级 * 50”的规则；
 * - 仍通过当前局内 RNG 生成，保证每次钓鱼结果存在波动。
 */
function resolveFishingExpGain(playerLevelInput: number, session: JsonRecord): number {
  const playerLevel = Math.max(1, Math.floor(playerLevelInput));
  const maxExp = Math.max(10, playerLevel * 50 - 1);
  return takeRng(session, Math.min(10, maxExp), maxExp);
}

/**
 * 生成修炼小游戏的单次经验奖励。
 *
 * 用途：
 * - 用户每修炼一次都要立刻获得经验；
 * - 奖励必须随机且低于“当前等级 * 50”，避免低等级时一次动作给得过猛。
 */
function resolveCultivationExpGain(playerLevelInput: number, session: JsonRecord): number {
  const playerLevel = Math.max(1, Math.floor(playerLevelInput));
  const maxExp = Math.max(1, playerLevel * 50 - 1);
  return takeRng(session, 1, maxExp);
}

/**
 * 从“技能名(lv1)”或“技能名（lv1）”里拆出基础名称和等级。
 *
 * 用途：
 * - 参数卡早期技能通常是字符串列表，没有专门等级结构；
 * - 修炼时需要在保留原列表结构的前提下更新对应技能/功法等级。
 */
function parseLeveledPracticeName(input: string): { name: string; level: number } {
  const text = scalarText(input);
  const match = text.match(/^(.*?)[（(]\s*lv\s*(\d+)\s*[）)]$/iu);
  if (!match) return { name: text, level: 1 };
  return {
    name: scalarText(match[1]),
    level: Math.max(1, Number(match[2] || 1)),
  };
}

function formatLeveledPracticeName(name: string, level: number): string {
  return `${scalarText(name)}（lv${Math.max(1, Math.floor(level))}）`;
}

/**
 * 生成修炼目标的短别名。
 *
 * 用途：
 * - 参数卡物品里常见“炼炎决早期功法”这类长名称；
 * - 用户实际会输入“运行炼炎决”，需要能稳定命中同一个修炼目标。
 */
function buildPracticeTargetAliases(target: string): string[] {
  const name = parseLeveledPracticeName(target).name;
  const shortName = name
    .replace(/（.*?）|\(.*?\)/gu, "")
    .replace(/早期功法|配套功法|功法|心法|身法|法诀|斗技|技能/gu, "")
    .trim();
  return uniqueTexts([name, shortName].filter(Boolean));
}

/**
 * 收集当前参数卡可修炼的功法/技能。
 *
 * 用途：
 * - 如果参数卡有技能、功法字段，则优先让用户修炼已有内容；
 * - 如果什么都没有，回退到基础功法、基础体术、基础冥想。
 */
function collectCultivationPracticeTargetsFromCard(cardInput: JsonRecord): string[] {
  const card = asRecord(cardInput);
  const explicitMethods = [
    ...asArray<string>(card.methods),
    ...asArray<string>(card.cultivationMethods),
    ...asArray<string>(card.cultivation_methods),
    ...asArray<string>(card.gongfa),
  ];
  const skills = asArray<string>(card.skills);
  const itemMethods = [
    ...asArray<string>(card.items),
    ...asArray<string>(card.equipment),
  ].filter((item) => /功法|心法|体术|冥想|诀|经|法/u.test(scalarText(item)));
  const otherMethods = asArray<string>(card.other)
    .filter((item) => /功法|心法|体术|冥想|诀|经|法/u.test(scalarText(item)));
  const learned = uniqueTexts([...explicitMethods, ...skills, ...itemMethods, ...otherMethods])
    .map((item) => parseLeveledPracticeName(item).name)
    .filter(Boolean);
  return learned.length ? learned : ["基础功法", "基础体术", "基础冥想"];
}

/**
 * 读取可作为陪练/指导的角色名。
 *
 * 用途：
 * - 修炼开场需要询问是否需要陪练；
 * - 需要陪练时，用户可以直接输入角色名选择指导者。
 */
function collectCultivationMentorNames(ctx: MiniGameControllerInput): string[] {
  return uniqueTexts(
    worldRoles(ctx.world)
      .filter((item) => item.roleType === "npc")
      .map((item) => scalarText(item.name))
      .filter(Boolean),
  ).slice(0, 8);
}

const miniGameMentorSpeechSchema = {
  content: z.string().describe("该角色的一句自然台词，只输出角色会说的话，不带角色名前缀"),
};

/**
 * 记录需要由大模型生成的陪练角色台词请求。
 *
 * 用途：
 * - 小游戏状态机只负责计算结果和写回；
 * - 角色台词在统一出口生成，避免把固定模板散落到每个玩法里。
 */

/**
 * 统一处理消耗品（丹药、药物、能量物质等）的消耗逻辑。
 * 由修炼小游戏动作解析器（AI）根据用户输入和物品栏决定消耗目标名称和数量，
 * 这里只负责从物品栏扣除并返回播报文本。
 */
function handleConsumable(
  session: JsonRecord,
  targetName: string,
  ctx: MiniGameControllerInput,
): MiniGameStepResult {
  const inventory = asArray<JsonRecord>(ctx.state.inventory);
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(ctx?.world?.playerRole?.name) || "用户";

  // 查找匹配的物品：精确匹配优先，其次包含匹配
  const matchingItems = inventory.filter((item) => {
    const name = scalarText(item.name || item.itemName || item.title);
    return name === targetName || name.includes(targetName) || targetName.includes(name);
  });

  if (!matchingItems.length) {
    return {
      narration: `你的背包里没有「${targetName}」，无法使用。`,
      resultTags: ["invalid"],
    };
  }

  // 从物品栏移除第一个匹配的物品（每次只消耗一个，支持多次调用）
  const removed = matchingItems[0];
  const removedName = scalarText(removed.name || removed.itemName || removed.title);
  const idx = inventory.indexOf(removed);
  inventory.splice(idx, 1);
  ctx.state.inventory = inventory;

  // 同步参数卡 items 列表
  const player = asRecord(ctx.state.player);
  const card = asRecord(player.parameterCardJson);
  const items = uniqueTexts(asArray<string>(card.items).filter((n) => n !== removedName));
  card.items = items;
  player.parameterCardJson = card;
  ctx.state.player = player;

  session.round = Number(session.round || 1) + 1;

  const narration = `你使用了「${removedName}」，感受到灵气涌动。`;
  return {
    narration,
    resultTags: ["consume", "consumable"],
    pendingNarrativePlan: buildMiniGameNarrativePlan(`修炼播报：使用${removedName}`, narration, false, narratorName, playerName),
  };
}

function buildMentorMiniGameSpeechRequest(
  mentor: string,
  gameType: string,
  target: string,
  narration: string,
): MiniGameMentorSpeechRequest | undefined {
  const roleName = scalarText(mentor);
  if (!roleName || roleName === "无") return undefined;
  return {
    mentor: roleName,
    gameType: scalarText(gameType),
    target: scalarText(target) || "当前目标",
    direction: resolveMentorSpeechDirection(gameType, target, narration),
    narration,
  };
}

/**
 * 生成角色回复方向，提供给模型作为语义约束。
 *
 * 用途：
 * - 告诉模型该角色此刻应该做“指导、提醒、确认、安抚”等哪类回应；
 * - 不把具体台词写死，避免每轮重复相同句子。
 */
function resolveMentorSpeechDirection(gameType: string, target: string, narration: string): string {
  const targetText = scalarText(target) || "当前目标";
  const narrationText = scalarText(narration);
  if (/失败|不足|无法|缺少|报废/u.test(narrationText)) {
    return `围绕${targetText}给出一次符合角色性格的失败原因提醒或下一步调整建议。`;
  }
  if (/成功|获得|提升|经验\+/u.test(narrationText)) {
    return `围绕${targetText}对本轮成果作出符合角色性格的鼓励、确认或专业点评。`;
  }
  if (gameType === "fishing") return `以协助者身份提醒用户关注${targetText}的水情、鱼类动向或收竿时机。`;
  if (gameType === "cultivation") return `以陪练或护法身份指导用户继续修炼${targetText}，可提醒节奏、气息或风险。`;
  if (gameType === "mining") return `以协助者身份提醒用户处理${targetText}相关的矿道风险、开采节奏或撤离判断。`;
  if (gameType === "alchemy") return `以协助者身份提醒用户处理${targetText}相关的火候、药性或凝丹节奏。`;
  if (gameType === "research_skill") return `以协助者身份点评${targetText}的技能思路、试招方向或稳定性。`;
  if (gameType === "upgrade_equipment") return `以协助者身份点评${targetText}的强化材料、承载极限或成型节奏。`;
  return `围绕${targetText}给出一句符合角色性格的协助回应。`;
}

/**
 * 兜底生成一条不写死具体玩法内容的角色台词。
 *
 * 用途：
 * - 大模型不可用时，小游戏不能因为台词生成失败而卡住；
 * - 兜底只表达“继续协助”，具体状态仍以旁白结算为准。
 */
function fallbackMentorMiniGameSpeech(request: MiniGameMentorSpeechRequest): string {
  const targetText = scalarText(request.target) || "当前目标";
  return `“我会配合你处理${targetText}，先按当前节奏稳住，不要急。”`;
}

/**
 * 读取当前状态里的角色参数卡。
 *
 * 用途：
 * - 让陪练发言按角色设定走，而不是泛化成旁白语气；
 * - 运行态参数卡优先，世界静态角色作为补充。
 */
function collectMiniGameRoleCards(ctx: MiniGameControllerInput, mentor: string): JsonRecord[] {
  const runtimeRoles: JsonRecord[] = [];
  const pushRuntimeRole = (role: JsonRecord, fallbackRoleType: string) => {
    const name = scalarText(role.name);
    if (!name) return;
    runtimeRoles.push({
      name,
      roleType: scalarText(role.roleType) || fallbackRoleType,
      parameterCardJson: asRecord(role.parameterCardJson),
      description: limitText(role.description, 500),
      voice: limitText(role.voice, 120),
    });
  };
  pushRuntimeRole(asRecord(ctx.state.player), "player");
  pushRuntimeRole(asRecord(ctx.state.narrator), "narrator");
  Object.values(asRecord(ctx.state.npcs)).forEach((item) => pushRuntimeRole(asRecord(item), "npc"));

  const staticRoles = worldRoles(ctx.world).map((item) => ({
    name: scalarText(item.name),
    roleType: scalarText(item.roleType),
    parameterCardJson: asRecord((item as JsonRecord).parameterCardJson),
    description: limitText((item as JsonRecord).description, 500),
    voice: limitText((item as JsonRecord).voice, 120),
  }));
  const byName = new Map<string, JsonRecord>();
  [...staticRoles, ...runtimeRoles].forEach((item) => {
    const name = scalarText(item.name);
    if (name) byName.set(name, item);
  });
  const sorted = Array.from(byName.values()).sort((left, right) => {
    if (left.name === mentor) return -1;
    if (right.name === mentor) return 1;
    if (left.roleType === "player") return -1;
    if (right.roleType === "player") return 1;
    return 0;
  });
  return sorted.map((item) => ({
    name: item.name,
    roleType: item.roleType,
    description: item.description,
    voice: item.voice,
    parameterCardJson: limitText(JSON.stringify(item.parameterCardJson || {}), 1800),
  }));
}

/**
 * 整理最近台词列表。
 *
 * 用途：
 * - 模型需要知道上一轮谁说了什么，避免重复刚刚说过的句子；
 * - 只保留末尾若干条，控制请求体大小。
 */
function buildMiniGameRecentDialogue(ctx: MiniGameControllerInput): JsonRecord[] {
  return asArray<Record<string, any>>(ctx.recentMessages)
    .slice(-12)
    .map((item) => ({
      role: scalarText(item.role),
      roleType: scalarText(item.roleType),
      content: limitText(item.content, 260),
    }))
    .filter((item) => scalarText(item.content));
}

/**
 * 读取小游戏台词生成所需的全局背景。
 *
 * 用途：
 * - 将世界介绍、章节内容和记忆摘要发给模型；
 * - 让角色发言贴合当前世界观和章节环境。
 */
function buildMiniGameGlobalContext(ctx: MiniGameControllerInput): JsonRecord {
  // world 可能是直接来自数据库的原始行，settings 可能是字符串
  const w = (ctx.world || {}) as Record<string, any>;
  const wSettings = typeof w.settings === "string" ? parseJsonSafe(w.settings, {}) : (w.settings || {});
  return {
    worldName: scalarText(w.name || w.title || w.worldName),
    worldIntro: w.intro || "",
    worldGlobalBackground: limitText(wSettings.globalBackground || w.globalBackground || w.intro || w.description || w.worldGlobalBackground, 1200),
    // 统一字段：记忆管理器维护的动态背景
    dynamicWorldGlobalBackground: limitText(ctx.state?.memorySummary || "", 1200),
    chapterTitle: scalarText(ctx.chapter?.title || ctx.chapter?.chapterTitle),
    chapterContent: limitText(ctx.chapter?.content, 1600),
    memorySummary: limitText(ctx.state.memorySummary, 900),
    memoryFacts: asArray<string>(ctx.state.memoryFacts).slice(-12),
    memoryTags: asArray<string>(ctx.state.memoryTags).slice(-16),
  };
}

/**
 * 组装小游戏角色台词生成提示。
 *
 * 用途：
 * - 明确模型只负责角色台词，不允许改奖励、经验、状态和结算；
 * - 提供小游戏规则、台词列表、角色参数卡和全局背景。
 */
function buildMiniGameMentorSpeechPrompt(
  ctx: MiniGameControllerInput,
  rulebook: MiniGameRulebook,
  root: JsonRecord,
  request: MiniGameMentorSpeechRequest,
): string {
  const session = asRecord(root.session);
  return JSON.stringify({
    task: "为小游戏中的陪练/协助角色生成一句台词",
    constraints: [
      "只输出该角色会说的一句台词，不要带角色名前缀。",
      "不要改写旁白结算，不要新增经验、物品、伤害、金币、等级等数值。",
      "不要重复最近台词，尤其不要复读同一句指导话。",
      "长度不超过80个中文字符。",
    ],
    currentMiniGame: {
      gameType: rulebook.gameType,
      displayName: rulebook.displayName,
      goal: rulebook.goal,
      phaseOrder: rulebook.phaseOrder,
      ruleSummary: rulebook.ruleSummary,
      status: scalarText(session.status),
      phase: scalarText(session.phase),
      round: Number(session.round || 0),
      publicState: asRecord(session.public_state),
    },
    speechRequest: request,
    latestUserInput: limitText(ctx.playerMessage, 260),
    narratorSettlement: limitText(request.narration, 600),
    recentDialogue: buildMiniGameRecentDialogue(ctx),
    globalContext: buildMiniGameGlobalContext(ctx),
    roleParameterCards: collectMiniGameRoleCards(ctx, request.mentor),
  }, null, 2);
}

/**
 * 解析角色在当前故事里的类型。
 *
 * 用途：
 * - 生成多消息时需要正确的 roleType；
 * - 运行态角色表优先，避免把叙述者或用户误标成 NPC。
 */
function resolveMiniGameRoleType(ctx: MiniGameControllerInput, roleName: string): string {
  const target = scalarText(roleName);
  if (!target) return "npc";
  const runtimeRoles = [
    asRecord(ctx.state.player),
    asRecord(ctx.state.narrator),
    ...Object.values(asRecord(ctx.state.npcs)).map((item) => asRecord(item)),
  ];
  const runtimeMatched = runtimeRoles.find((item) => scalarText(item.name) === target);
  if (runtimeMatched) return scalarText(runtimeMatched.roleType) || "npc";
  const worldMatched = worldRoles(ctx.world).find((item) => scalarText(item.name) === target);
  return scalarText(worldMatched?.roleType) || "npc";
}

/**
 * 调用大模型生成陪练角色台词。
 *
 * 用途：
 * - 替换原来的写死模板；
 * - 失败时返回兜底台词，保证小游戏状态机不会被台词生成阻断。
 */
async function generateMiniGameMentorSpeech(
  ctx: MiniGameControllerInput,
  rulebook: MiniGameRulebook,
  root: JsonRecord,
  request: MiniGameMentorSpeechRequest,
): Promise<string> {
  try {
    const modelConfig = await resolveMiniGameModel(ctx.userId);
    // ★ 世界书注入：让小游戏台词参考地点/世界设定
    let worldKnowledge = "";
    const wId = Number(ctx.world?.id || 0);
    if (wId) {
      try {
        const scanText = String(ctx.playerMessage || "");
        const wbRows = await getGameDb()("t_worldBook").where({ worldId: wId }).select("*");
        const wbEntries = normalizeWorldBookOutput(wbRows);
        worldKnowledge = buildWorldKnowledgeText(wbEntries, scanText, GLOBAL_WORLD_BOOK_TOKEN_BUDGET, "mini_game_mentor_speech");
      } catch (e) {
        console.warn("[mini_game_mentor_speech] 世界书加载失败", e);
      }
    }
    const prompt = buildMiniGameMentorSpeechPrompt(ctx, rulebook, root, request) + (worldKnowledge ? `\n\n【世界知识】\n${worldKnowledge}` : "");
    // 提示词从 t_prompts.customValue 读取，未配置则用 def.prompts.ts 的默认值
    //   （维护位置："story-mini-game-speech" 标签页），空值兜底用最小提示串保证服务可用。
    const systemPrompt = (await getPromptByCode("story-mini-game-speech")).trim()
      || "你是互动故事小游戏的角色台词生成器。必须严格基于输入的小游戏规则、近期台词、角色参数卡和全局背景，生成指定角色的一句自然回应。你不能改动程序结算事实。";
    const result = await u.ai.text.invoke(
      {
        usageType: "小游戏角色台词",
        usageRemark: `${request.gameType}:${request.mentor}`,
        usageMeta: {
          stage: "storyMiniGameSpeech",
          gameType: request.gameType,
          mentor: request.mentor,
          target: request.target,
        },
        output: miniGameMentorSpeechSchema,
        messages: [
          {
            role: "system",
            content: systemPrompt,
          },
          { role: "user", content: prompt },
        ],
        maxRetries: 0,
      },
      modelConfig as any,
    );
    const rawObject = (result as any)?.object ?? (typeof result === "object" ? result : null);
    const content = limitText((rawObject as JsonRecord | null)?.content, 120);
    if (content) return content;
  } catch (error) {
    DebugLogUtil.log("story:mini_game:speech:error", String((error as Error)?.message || error || ""));
  }
  return fallbackMentorMiniGameSpeech(request);
}

/**
 * 统一构建小游戏返回的多消息。
 *
 * 用途：
 * - 原有战斗等显式 messages 保持原样；
 * - 陪练台词在这里统一调用模型，旁白结算和角色台词一起返回给客户端。
 */
async function resolveMiniGameStepMessages(
  ctx: MiniGameControllerInput,
  rulebook: MiniGameRulebook,
  root: JsonRecord,
  step: MiniGameStepResult,
): Promise<MiniGameStepResult["messages"]> {
  if (step.messages?.length) return step.messages;
  if (!step.mentorSpeech) return undefined;
  const roleName = scalarText(step.mentorSpeech.mentor);
  if (!roleName) return undefined;
  const mentorContent = await generateMiniGameMentorSpeech(ctx, rulebook, root, step.mentorSpeech);
  return [
    {
      role: scalarText(ctx.world?.narratorRole?.name) || "旁白",
      roleType: "narrator",
      eventType: "on_mini_game",
      content: step.mentorSpeech.narration,
    },
    {
      role: roleName,
      roleType: resolveMiniGameRoleType(ctx, roleName),
      eventType: "on_mini_game",
      content: mentorContent,
    },
  ];
}

/**
 * 从用户文本里识别已点名的陪练/协助角色。
 *
 * 用途：
 * - 文本型小游戏不会走按钮动作列表；
 * - 仍需要在“云韵帮我研发/强化”这类输入里让角色出场发言。
 */
function resolveMentionedMentor(publicState: JsonRecord, input: unknown): string {
  const text = normalizeInlineText(input);
  if (!text) return "";
  return uniqueTexts(asArray<string>(publicState.available_mentors))
    .find((name) => text.includes(name))
    || "";
}

function appendParameterCardList(state: JsonRecord, key: "skills" | "items" | "equipment", additions: string[]) {
  const next = uniqueTexts([
    ...asArray<string>(createPlayerParameterCard(state)[key]),
    ...additions,
  ]);
  const player = asRecord(state.player);
  const card = createPlayerParameterCard(state);
  card[key] = next;
  player.parameterCardJson = card;
  state.player = player;
}

/**
 * 从参数卡列表里移除一批条目。
 *
 * 用途：
 * - 升级装备、炼药等小游戏需要扣除材料；
 * - 参数卡仍以字符串列表存储物品/技能/装备，这里统一做最小侵入式删除。
 */
function removeParameterCardListEntries(state: JsonRecord, key: "skills" | "items" | "equipment", removals: string[]) {
  const removeSet = new Set(uniqueTexts(removals));
  if (!removeSet.size) return;
  const player = asRecord(state.player);
  const card = createPlayerParameterCard(state);
  card[key] = uniqueTexts(asArray<string>(card[key]).filter((item) => !removeSet.has(scalarText(item))));
  player.parameterCardJson = card;
  state.player = player;
}

function replaceParameterCardEquipment(state: JsonRecord, fromName: string, toName: string) {
  const player = asRecord(state.player);
  const card = createPlayerParameterCard(state);
  const current = uniqueTexts(asArray<string>(card.equipment));
  const next = current.map((item) => (item === fromName ? toName : item));
  if (!next.includes(toName)) {
    next.push(toName);
  }
  card.equipment = uniqueTexts(next);
  player.parameterCardJson = card;
  state.player = player;
}

/**
 * 替换参数卡里的技能名称。
 *
 * 用途：
 * - 升级技能时需要把旧技能名替换成新等级名；
 * - 保留原有字符串列表结构，避免为了小游戏单独引入新的技能表结构。
 */
function replaceParameterCardSkill(state: JsonRecord, fromName: string, toName: string) {
  const player = asRecord(state.player);
  const card = createPlayerParameterCard(state);
  const current = uniqueTexts(asArray<string>(card.skills));
  const next = current.map((item) => (item === fromName ? toName : item));
  if (!next.includes(toName)) {
    next.push(toName);
  }
  card.skills = uniqueTexts(next);
  player.parameterCardJson = card;
  state.player = player;
}

/**
 * 将单次修炼成果同步到参数卡。
 *
 * 用途：
 * - 每次修炼后立即更新经验、功法/技能进度；
 * - 参数卡仍兼容旧的字符串列表，同时额外维护 cultivation_progress 供后续精确结算。
 */
function applyCultivationPracticePatch(state: JsonRecord, patch: JsonRecord) {
  const target = scalarText(patch.target);
  if (!target) return;
  const expGain = Math.max(0, Math.floor(Number(patch.expGain || 0)));
  const player = asRecord(state.player);
  const card = createPlayerParameterCard(state);
  const progress = asRecord(card.cultivation_progress);
  const currentEntry = asRecord(progress[target]);
  let practiceLevel = Math.max(1, Number(currentEntry.level || 1));
  let practiceExp = Math.max(0, Number(currentEntry.exp || 0)) + expGain;
  let levelUps = 0;
  while (practiceExp >= practiceLevel * 50) {
    practiceExp -= practiceLevel * 50;
    practiceLevel += 1;
    levelUps += 1;
  }
  progress[target] = {
    kind: scalarText(patch.kind) || scalarText(currentEntry.kind) || "method",
    level: practiceLevel,
    exp: practiceExp,
    updatedAt: nowTs(),
  };
  card.cultivation_progress = progress;

  const updateList = (key: "skills" | "other") => {
    const current = uniqueTexts(asArray<string>(card[key]));
    const nextName = formatLeveledPracticeName(target, practiceLevel);
    const index = current.findIndex((item) => parseLeveledPracticeName(item).name === target);
    if (index >= 0) {
      current[index] = nextName;
    } else {
      current.push(nextName);
    }
    card[key] = uniqueTexts(current);
  };
  const skillNames = asArray<string>(card.skills).map((item) => parseLeveledPracticeName(item).name);
  updateList(skillNames.includes(target) || scalarText(patch.kind) === "skill" ? "skills" : "other");
  if (levelUps > 0) {
    card.last_cultivation_reward = `${target}提升到lv${practiceLevel}`;
  }
  player.parameterCardJson = card;
  state.player = player;
}

function collectPlayerEquipmentNames(state: JsonRecord): string[] {
  const card = createPlayerParameterCard(state);
  const fromInventory = asArray<JsonRecord>(state.inventory)
    .map((item) => scalarText(item.name || item.itemName || item.title))
    .filter(Boolean);
  return uniqueTexts([...asArray<string>(card.equipment), ...fromInventory]);
}

/**
 * 收集当前用户可识别的物品名。
 *
 * 用途：
 * - 研发技能时计算与现有技能/物品的关联度；
 * - 升级装备、炼药时判断是否具备所需材料。
 */
function collectPlayerItemNames(state: JsonRecord): string[] {
  const card = createPlayerParameterCard(state);
  const fromInventory = asArray<JsonRecord>(state.inventory)
    .map((item) => scalarText(item.name || item.itemName || item.title))
    .filter(Boolean);
  return uniqueTexts([...asArray<string>(card.items), ...fromInventory]);
}

/**
 * 读取当前参数卡里的金币数量。
 *
 * 用途：
 * - 研发技能、炼药、升级装备都会消耗金币；
 * - 所有小游戏统一从参数卡 money 字段扣费，避免各自读散落字段。
 */
function readMiniGamePlayerMoney(state: JsonRecord): number {
  const card = createPlayerParameterCard(state);
  return Math.max(0, Math.floor(Number(card.money || 0)));
}

/**
 * 读取指定技能/术法的等级；未显式写等级时按默认等级处理。
 *
 * 用途：
 * - “药草提纯术”“装备强化术”属于默认基础能力；
 * - 参数卡仍兼容“技能名”或“技能名（lv2）”两种写法。
 */
function readNamedPracticeLevel(state: JsonRecord, targetName: string, defaultLevel = 0): number {
  const card = createPlayerParameterCard(state);
  const allEntries = [
    ...asArray<string>(card.skills),
    ...asArray<string>(card.other),
    ...asArray<string>(card.items),
  ];
  const found = allEntries
    .map((item) => parseLeveledPracticeName(item))
    .find((item) => item.name === targetName);
  return Math.max(defaultLevel, Math.max(0, Number(found?.level || 0)));
}

/**
 * 判断用户是否持有指定物品。
 *
 * 用途：
 * - 升级装备需要矿石或强化石；
 * - 炼药需要对应药方/药材时，可统一走包含判断。
 */
function hasPlayerItemLike(state: JsonRecord, keyword: string): boolean {
  const normalizedKeyword = scalarText(keyword);
  if (!normalizedKeyword) return false;
  return collectPlayerItemNames(state).some((item) => scalarText(item).includes(normalizedKeyword));
}

/**
 * 从全局 inventory 中移除匹配名称的一批物品。
 *
 * 用途：
 * - 扣除升级材料时，不能只改参数卡 items，还要同步到真实 inventory；
 * - 当前 inventory 不一定有 stack/count，这里按首个同名条目逐个扣除。
 */
function removeInventoryEntriesByNames(state: JsonRecord, removals: string[]) {
  const queue = uniqueTexts(removals);
  if (!queue.length) return;
  const inventory = asArray<JsonRecord>(state.inventory).slice();
  queue.forEach((targetName) => {
    const index = inventory.findIndex((item) => {
      const itemName = scalarText(item.name || item.itemName || item.title);
      return itemName === targetName || itemName.includes(targetName) || targetName.includes(itemName);
    });
    if (index >= 0) {
      inventory.splice(index, 1);
    }
  });
  state.inventory = inventory;
}

/**
 * 统计研发文本和现有技能/物品的关联命中数。
 *
 * 用途：
 * - 研发技能文档要求“与已有技能和物品关系越近成功率越高”；
 * - 这里按文本包含做轻量关联，不额外引入复杂语义向量。
 */
function countAssetSynergyHits(text: string, assetNames: string[]): number {
  const normalized = normalizeInlineText(text);
  if (!normalized) return 0;
  return uniqueTexts(assetNames).reduce((count, name) => {
    const simple = scalarText(name).replace(/[（(].*?[）)]/gu, "").trim();
    if (!simple) return count;
    return normalized.includes(simple) ? count + 1 : count;
  }, 0);
}

function simpleSlug(input: string): string {
  return scalarText(input)
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48)
    .toLowerCase();
}

function countKeywordHits(text: string, keywords: string[]) {
  return keywords.reduce((count, keyword) => count + (text.includes(keyword) ? 1 : 0), 0);
}

function extractQuotedName(text: string): string {
  const matched = normalizeInlineText(text).match(/[“"《](.{2,24}?)[”"》]/);
  return scalarText(matched?.[1]);
}

function inferSkillName(text: string): string {
  const quoted = extractQuotedName(text);
  if (quoted) return quoted;
  const normalized = normalizeInlineText(text);
  const matched = normalized.match(/(?:技能|招式|术式|功法|法术|绝招)[：:\s]*([\p{L}\p{N}一-龥]{2,24})/u);
  if (matched?.[1]) return scalarText(matched[1]);
  return scalarText(normalized.split(/[，。！？!?,；;：:\s]/)[0]).slice(0, 16);
}

function inferPotionName(text: string): string {
  const quoted = extractQuotedName(text);
  if (quoted) return quoted;
  const normalized = normalizeInlineText(text);
  const matched = normalized.match(/([\p{L}\p{N}一-龥]{2,20}(?:丹|药|液|散|丸))/u);
  if (matched?.[1]) return scalarText(matched[1]);
  const base = scalarText(normalized.split(/[，。！？!?,；;：:\s]/)[0]).slice(0, 12);
  return base ? `${base}丹` : "自拟丹药";
}

function parseEquipmentLevel(name: string): number {
  const text = scalarText(name);
  const lvMatch = text.match(/(?:lv|LV)\s*(\d+)/u);
  if (lvMatch?.[1]) return Number(lvMatch[1] || 0);
  const levelMatch = text.match(/(\d+)级/u);
  if (levelMatch?.[1]) return Number(levelMatch[1] || 0);
  const plusMatch = text.match(/\+(\d+)$/u);
  if (plusMatch?.[1]) return Number(plusMatch[1] || 0);
  return 0;
}

function extractAffix(text: string): string {
  const affixes = ["火焰", "雷霆", "寒霜", "破魔", "穿透", "护体", "回灵", "爆裂", "锋锐", "附魔"];
  return affixes.find((item) => text.includes(item)) || "";
}

function upgradeEquipmentName(name: string, affix = ""): string {
  const current = scalarText(name);
  const level = parseEquipmentLevel(current);
  let next = current;
  if (/(?:lv|LV)\s*(\d+)/u.test(current)) {
    next = current.replace(/(?:lv|LV)\s*(\d+)/u, `lv${level + 1}`);
  } else if (/(\d+)级/u.test(current)) {
    next = current.replace(/(\d+)级/u, `${level + 1}级`);
  } else if (/\+\d+$/u.test(current)) {
    next = current.replace(/\+(\d+)$/u, `+${level + 1}`);
  } else {
    next = `${current}（lv${level + 1}）`;
  }
  return affix && !next.includes(affix) ? `${next}（${affix}）` : next;
}

function matchEquipmentName(text: string, candidates: string[]): string {
  const normalized = normalizeInlineText(text);
  if (!normalized) return "";
  const exact = candidates.find((item) => normalized.includes(item) || item.includes(normalized));
  return scalarText(exact);
}

function buildTextMiniGameAdvice(gameType: string, text: string): string {
  const hints: string[] = [];
  if (text.length < 10) {
    hints.push("把方案写得更具体一些");
  }
  if (gameType === "research_skill" && !/(原理|思路|测试|稳定|改良|控制|连招|法阵|回路)/.test(text)) {
    hints.push("补充技能原理、测试方式或稳定性设计");
  }
  if (gameType === "alchemy" && !/(药材|主药|辅药|药引|火候|提纯|稳炉|凝丹)/.test(text)) {
    hints.push("补上药材搭配、火候和稳炉步骤");
  }
  if (gameType === "upgrade_equipment" && !/(加热|锻打|校正|淬火|注灵|强化|附魔|稳固)/.test(text)) {
    hints.push("说明加热、锻打或注灵等强化步骤");
  }
  return hints.length ? `建议你${hints.join("，")}。` : "建议你把资源、步骤和风险控制说得更完整一些。";
}

/**
 * 从角色参数卡或属性里读取数值型等级。
 * 战斗小游戏需要统一读取角色等级、血量、蓝量作为初始战斗数据。
 */
function roleNumericStat(role: JsonRecord, key: "level" | "hp" | "mp" | "money", fallback: number): number {
  const card = asRecord(role.parameterCardJson);
  const attrs = asRecord(role.attributes);
  const raw = Number(card[key] ?? attrs[key] ?? fallback);
  return Number.isFinite(raw) ? raw : fallback;
}

/**
 * 解析 `#战斗 xxx` / `#对战 xxx` 里的敌人名称列表。
 * 支持单个名称，也支持用顿号、逗号、“和/与”分隔多个敌人。
 */
function parseBattleTargetNames(input: string): string[] {
  const text = normalizeInlineText(input);
  const withoutTrigger = text.replace(/^#(?:战斗|对战)/u, "").trim();
  if (!withoutTrigger) {
    return ["野怪"];
  }
  return withoutTrigger
    .split(/[，,、/]|(?:\s+和\s+)|(?:\s+与\s+)/u)
    .map((item) => scalarText(item))
    .filter(Boolean);
}

/**
 * 统一战斗角色名匹配用的文本。
 * 这里会顺手去掉空白，避免“萧 薰儿”这种输入影响命中。
 */
function normalizeBattleRoleLookupText(input: unknown): string {
  return scalarText(input).replace(/\s+/g, "").trim();
}

/**
 * 从角色显示名里提取一组可用于战斗匹配的候选名称。
 *
 * 例子：
 * - `熏儿（萧薰儿|古薰儿）` -> `["熏儿（萧薰儿|古薰儿）", "熏儿", "萧薰儿", "古薰儿"]`
 * - `萧炎` -> `["萧炎"]`
 */
function battleRoleCandidateNames(role: JsonRecord): string[] {
  const rawName = scalarText(role.name);
  if (!rawName) return [];
  const names = new Set<string>();
  names.add(rawName);
  const compactRawName = normalizeBattleRoleLookupText(rawName);
  if (compactRawName) {
    names.add(compactRawName);
  }
  const strippedName = scalarText(rawName.replace(/[（(][^（）()]*[）)]/gu, ""));
  if (strippedName) {
    names.add(strippedName);
    const compactStrippedName = normalizeBattleRoleLookupText(strippedName);
    if (compactStrippedName) {
      names.add(compactStrippedName);
    }
  }
  const bracketMatches = rawName.match(/[（(]([^（）()]*)[）)]/gu) || [];
  for (const item of bracketMatches) {
    const inner = scalarText(item.replace(/^[（(]|[）)]$/gu, ""));
    if (!inner) continue;
    for (const alias of inner.split(/[|｜/、，,]/u).map((part) => scalarText(part)).filter(Boolean)) {
      names.add(alias);
      const compactAlias = normalizeBattleRoleLookupText(alias);
      if (compactAlias) {
        names.add(compactAlias);
      }
    }
  }
  return Array.from(names);
}

/**
 * 计算输入名与候选角色名的匹配分值。
 * 分值越高代表命中越可靠；精确别名优先，包含匹配只作兜底。
 */
function battleRoleMatchScore(inputName: string, candidateNames: string[]): number {
  const normalizedInput = normalizeBattleRoleLookupText(inputName);
  if (!normalizedInput) return -1;
  let bestScore = -1;
  for (const candidate of candidateNames) {
    const normalizedCandidate = normalizeBattleRoleLookupText(candidate);
    if (!normalizedCandidate) continue;
    if (normalizedCandidate === normalizedInput) {
      bestScore = Math.max(bestScore, 300);
      continue;
    }
    if (normalizedCandidate.startsWith(normalizedInput) || normalizedInput.startsWith(normalizedCandidate)) {
      bestScore = Math.max(bestScore, 220);
      continue;
    }
    if (normalizedCandidate.includes(normalizedInput) || normalizedInput.includes(normalizedCandidate)) {
      bestScore = Math.max(bestScore, 120);
    }
  }
  return bestScore;
}

/**
 * 从世界角色里按名称匹配敌人来源角色。
 * 如果能匹配到现有角色，就复用其头像、简介和参数卡。
 */
function resolveWorldRoleByName(ctx: MiniGameControllerInput, name: string): JsonRecord | null {
  const normalized = scalarText(name);
  if (!normalized) return null;
  const roles = worldRoles(ctx.world).map((item) => asRecord(item));
  let bestRole: JsonRecord | null = null;
  let bestScore = -1;
  for (const role of roles) {
    const score = battleRoleMatchScore(normalized, battleRoleCandidateNames(role));
    if (score > bestScore) {
      bestScore = score;
      bestRole = role;
    }
  }
  return bestScore >= 0 ? bestRole : null;
}

/**
 * 判断一个世界角色是否能承担“万能角色”兜底发言职责。
 * 当敌人只是野怪且故事里存在万能角色时，优先让万能角色代替野怪发言。
 */
function isWildcardWorldRole(role: JsonRecord): boolean {
  const haystack = [
    scalarText(role.name),
    scalarText(role.description),
    scalarText(role.sample),
    typeof role.parameterCardJson === "string" ? scalarText(role.parameterCardJson) : "",
  ]
    .filter(Boolean)
    .join("\n");
  return /万能角色|万能/u.test(haystack);
}

/**
 * 为当前战斗敌人选择一个真正负责说话的角色。
 *
 * 规则：
 * - 敌人本身就是故事角色时，让该角色自己说话；
 * - 敌人是野怪但世界里存在万能角色时，让万能角色代替野怪发言；
 * - 只有找不到可发言角色时，才回退到旁白。
 */
function resolveBattleSpeaker(
  session: JsonRecord,
  ctx: MiniGameControllerInput,
  preferredEnemy?: JsonRecord | null,
): { role: string; roleType: string; speakerName: string; proxyEnemyName: string; viaWildcard: boolean; narratorFallback: boolean } {
  const narratorName = scalarText(ctx.world?.narratorRole?.name) || "旁白";
  const candidateEnemy = preferredEnemy || aliveBattleEnemies(session)[0] || null;
  const proxyEnemyName = scalarText(candidateEnemy?.name) || "敌人";
  const rolePool = worldRoles(ctx.world).map((item) => asRecord(item));
  const roleEnemyId = scalarText(candidateEnemy?.role_id);
  const roleEnemyName = scalarText(candidateEnemy?.name);
  const exactRoleEnemy = rolePool.find((item) => {
    const roleId = scalarText(item.id);
    const roleName = scalarText(item.name);
    return (roleEnemyId && roleId && roleId === roleEnemyId)
      || (roleEnemyName && roleName && roleName === roleEnemyName);
  });
  if (exactRoleEnemy) {
    return {
      role: scalarText(exactRoleEnemy.name) || proxyEnemyName,
      roleType: scalarText(exactRoleEnemy.roleType) || "npc",
      speakerName: scalarText(exactRoleEnemy.name) || proxyEnemyName,
      proxyEnemyName,
      viaWildcard: false,
      narratorFallback: false,
    };
  }
  const wildcardRole = rolePool.find((item) => isWildcardWorldRole(item));
  if (wildcardRole) {
    return {
      role: scalarText(wildcardRole.name) || narratorName,
      roleType: scalarText(wildcardRole.roleType) || "npc",
      speakerName: scalarText(wildcardRole.name) || narratorName,
      proxyEnemyName,
      viaWildcard: true,
      narratorFallback: false,
    };
  }
  return {
    role: narratorName,
    roleType: "narrator",
    speakerName: narratorName,
    proxyEnemyName,
    viaWildcard: false,
    narratorFallback: true,
  };
}

/**
 * 为野怪或未命中世界角色的名称生成一份默认敌人简介。
 * 这样在敌人状态面板里不会只看到一个空名字。
 */
function defaultEnemyDescription(name: string): string {
  const normalized = scalarText(name) || "野怪";
  if (normalized.includes("狼")) return `${normalized}盘踞在周围，行动迅捷，擅长撕咬与突袭。`;
  if (normalized.includes("魔")) return `${normalized}散发着危险气息，力量强横，擅长正面压制。`;
  if (normalized.includes("怪")) return `${normalized}正盘踞在前方，已经摆出攻击姿态。`;
  return `${normalized}已经出现在你面前，正准备与你展开一场正面对战。`;
}

/**
 * 把世界角色或临时敌人统一映射成战斗敌人快照。
 * 这个快照会写进 public_state.enemy_list，供 Web/安卓直接展示。
 */
function buildBattleEnemy(ctx: MiniGameControllerInput, name: string, index: number): JsonRecord {
  const role = resolveWorldRoleByName(ctx, name);
  if (role) {
    return {
      enemy_id: scalarText(role.id) || `enemy_role_${index + 1}`,
      role_id: scalarText(role.id),
      name: scalarText(role.name) || `敌人${index + 1}`,
      description: scalarText(role.description) || defaultEnemyDescription(scalarText(role.name)),
      level: roleNumericStat(role, "level", 1),
      hp: Math.max(1, roleNumericStat(role, "hp", 100)),
      max_hp: Math.max(1, roleNumericStat(role, "hp", 100)),
      mp: Math.max(0, roleNumericStat(role, "mp", 0)),
      max_mp: Math.max(0, roleNumericStat(role, "mp", 0)),
      avatar_path: scalarText(role.avatarPath),
      avatar_bg_path: scalarText(role.avatarBgPath),
      is_role_enemy: true,
      reward_money: clamp(roleNumericStat(role, "level", 1) * 12 + 16, 12, 320),
      reward_items: [],
    };
  }
  const normalized = scalarText(name) || `野怪${index + 1}`;
  const isWolf = normalized.includes("狼");
  const isMonster = normalized.includes("魔") || normalized.includes("兽");
  const level = isWolf ? 6 : isMonster ? 8 : 4;
  const hp = isWolf ? 95 : isMonster ? 140 : 80;
  const mp = isMonster ? 36 : 12;
  return {
    enemy_id: `enemy_temp_${simpleSlug(normalized) || index + 1}_${index + 1}`,
    role_id: "",
    name: normalized,
    description: defaultEnemyDescription(normalized),
    level,
    hp,
    max_hp: hp,
    mp,
    max_mp: mp,
    avatar_path: "",
    avatar_bg_path: "",
    is_role_enemy: false,
    reward_money: clamp(level * 10 + 10, 10, 260),
    reward_items: normalized.includes("狼") ? ["狼牙", "狼皮"] : isMonster ? ["魔核"] : ["战利品"],
  };
}

/**
 * 读取当前战斗里的存活敌人列表。
 * 所有战斗结算、按钮生成和 UI 同步都依赖这个函数。
 */
function aliveBattleEnemies(session: JsonRecord): JsonRecord[] {
  const publicState = asRecord(session.public_state);
  return asArray<JsonRecord>(publicState.enemy_list)
    .map((item) => asRecord(item))
    .filter((item) => Number(item.hp || 0) > 0);
}

/**
 * 让战斗 public_state 和 hidden_state 保持一致。
 * 每回合动作后都要刷新当前目标、敌人数、最近战报等可见信息。
 */
function syncBattlePublicState(session: JsonRecord) {
  const publicState = asRecord(session.public_state);
  const aliveEnemies = aliveBattleEnemies(session);
  const currentTargetId = scalarText(publicState.current_target_id);
  const currentTarget = aliveEnemies.find((item) => scalarText(item.enemy_id) === currentTargetId) || aliveEnemies[0] || null;
  publicState.enemy_list = asArray<JsonRecord>(publicState.enemy_list).map((item) => asRecord(item));
  publicState.alive_enemy_count = aliveEnemies.length;
  publicState.current_target_id = scalarText(currentTarget?.enemy_id);
  publicState.current_target_name = scalarText(currentTarget?.name);
  publicState.user_hp = clamp(Number(publicState.user_hp || 0), 0, Math.max(1, Number(publicState.user_max_hp || 1)));
  publicState.user_mp = clamp(Number(publicState.user_mp || 0), 0, Math.max(0, Number(publicState.user_max_mp || 0)));
  session.public_state = publicState;
}

/**
 * 根据战斗 public_state 生成一段可直接展示的状态摘要。
 * 这段文字会喂给状态查看和回合结算 narration。
 */
function battleStatusSummary(session: JsonRecord): string {
  const publicState = asRecord(session.public_state);
  const aliveEnemies = aliveBattleEnemies(session);
  const enemySummary = aliveEnemies.length
    ? aliveEnemies.map((enemy) => `${scalarText(enemy.name)}(HP ${Number(enemy.hp || 0)})`).join("、")
    : "无存活敌人";
  return `用户 HP ${Number(publicState.user_hp || 0)}/${Number(publicState.user_max_hp || 0)}，MP ${Number(publicState.user_mp || 0)}/${Number(publicState.user_max_mp || 0)}；敌人：${enemySummary}。`;
}

/**
 * 生成仅包含敌方存活状态的战斗摘要。
 *
 * 用途：
 * - 回合制战斗的本轮播报只展示用户本次动作结果和敌方剩余状态；
 * - 避免把敌人反击与用户血蓝变化硬编码进同一条旁白里，和 review 要求保持一致。
 */
function battleEnemySummary(session: JsonRecord): string {
  const aliveEnemies = aliveBattleEnemies(session);
  const enemySummary = aliveEnemies.length
    ? aliveEnemies.map((enemy) => `${scalarText(enemy.name)}(HP ${Number(enemy.hp || 0)})`).join("、")
    : "无存活敌人";
  return `敌人：${enemySummary}。`;
}

/**
 * 解析攻击动作里的目标 enemy_id。
 * 这样 battleStep 不需要自己反复处理 action_id 的字符串拆分。
 */
function battleActionTargetId(actionId: string): string {
  return scalarText(actionId.split(":")[1]);
}

/**
 * 在文本战斗模式下，根据用户输入匹配当前攻击目标。
 * 这里优先按敌人名字命中；没有显式提及敌人时，再回退当前锁定目标。
 */
function resolveBattleTextTarget(session: JsonRecord, playerMessage: string): JsonRecord | null {
  const aliveEnemies = aliveBattleEnemies(session);
  if (!aliveEnemies.length) return null;
  const normalized = normalizeInlineText(playerMessage);
  let namedTarget: JsonRecord | null = null;
  let bestScore = -1;
  for (const enemy of aliveEnemies) {
    const score = battleRoleMatchScore(normalized, [scalarText(enemy.name)]);
    if (score > bestScore) {
      bestScore = score;
      namedTarget = enemy;
    }
  }
  if (namedTarget) return namedTarget;
  const publicState = asRecord(session.public_state);
  const currentTargetId = scalarText(publicState.current_target_id);
  const currentTarget = aliveEnemies.find((enemy) => scalarText(enemy.enemy_id) === currentTargetId);
  return currentTarget || aliveEnemies[0];
}

/**
 * 优先按 AI 返回的目标名锁定战斗目标。
 *
 * 用途：
 * - 小游戏 agent 可能只给出“攻击萧炎”里的目标名称；
 * - 程序侧仍然需要把它落到具体 enemy_id，保证战斗状态机不直接吃自然语言。
 */
function resolveBattleTargetByName(session: JsonRecord, targetName: string): JsonRecord | null {
  const aliveEnemies = aliveBattleEnemies(session);
  if (!aliveEnemies.length) return null;
  const normalizedTargetName = normalizeInlineText(targetName);
  if (!normalizedTargetName) return null;
  let bestTarget: JsonRecord | null = null;
  let bestScore = -1;
  for (const enemy of aliveEnemies) {
    const score = battleRoleMatchScore(normalizedTargetName, [scalarText(enemy.name)]);
    if (score > bestScore) {
      bestScore = score;
      bestTarget = enemy;
    }
  }
  return bestScore >= 0 ? bestTarget : null;
}

/**
 * 把文本战斗指令归一成 battleStep 可识别的动作。
 * 文档要求战斗不走面板式玩法，所以这里负责把自然语言转换成攻击/技能/防御/回气。
 */
function resolveBattleTextAction(session: JsonRecord, playerMessage: string): { actionId: string; targetName: string } | null {
  const normalized = normalizeInlineText(playerMessage);
  if (!normalized) return null;
  if (CONTROL_ALIASES.view_status.some((alias) => normalized.includes(alias))) {
    return { actionId: "view_status", targetName: "" };
  }
  if (/(?:防御|格挡|招架|闪避|护体)/u.test(normalized)) {
    return { actionId: "guard", targetName: "" };
  }
  if (/(?:回气|调息|回蓝|恢复法力|恢复蓝量|冥想|吐纳)/u.test(normalized)) {
    return { actionId: "recover", targetName: "" };
  }
  const target = resolveBattleTextTarget(session, normalized);
  if (!target) return null;
  const targetId = scalarText(target.enemy_id);
  const targetName = scalarText(target.name) || "敌人";
  const useSkill = /(?:施展|使出|发动|运转|释放|催动|招式|技能|法术|功法|武技|斗技)/u.test(normalized);
  return {
    actionId: `${useSkill ? "skill" : "attack"}:${targetId}`,
    targetName,
  };
}

/**
 * 生成给小游戏 agent 的合法动作清单。
 *
 * 用途：
 * - 让模型只在当前合法动作里做归一化，不去发明不存在的玩法；
 * - 战斗没有按钮动作列表，所以这里要补一份固定的程序动作。
 */
function buildMiniGameIntentOptions(session: JsonRecord, rulebook: MiniGameRulebook): MiniGameActionOption[] {
  if (rulebook.gameType === "battle") {
    return [
      { action_id: "attack", label: "普通攻击", desc: "对当前目标或指定目标发起普通攻击", aliases: ["攻击", "平A", "普通攻击", "砍他", "打他"] },
      { action_id: "skill", label: "技能攻击", desc: "施展功法、斗技或技能攻击目标", aliases: ["技能", "施展技能", "施展斗技", "用功法打", "放技能"] },
      { action_id: "guard", label: "防御", desc: "本回合防御，降低承受伤害", aliases: ["防御", "格挡", "招架", "护体", "闪避"] },
      { action_id: "recover", label: "回气", desc: "调息回气，恢复法力", aliases: ["回气", "调息", "回蓝", "恢复法力", "吐纳"] },
      { action_id: "view_status", label: "查看状态", desc: "查看当前战斗状态", aliases: ["查看状态", "状态", "看看状态"] },
    ];
  }
  return rulebook.options(session);
}

/**
 * 使用小游戏 agent 尝试把自然语言解析成战斗动作。
 *
 * 用途：
 * - 先让大模型理解“乾坤大挪移钓法”“帮我砍暴风狼”这类自由说法；
 * - 解析失败时再回退当前规则匹配，保证行为稳定。
 */
async function resolveBattleActionByAgent(
  session: JsonRecord,
  rulebook: MiniGameRulebook,
  ctx: MiniGameControllerInput,
  latestNarration: string,
): Promise<{ actionId: string; targetName: string; resolverSource: string; resolverReason: string; logMeta?: MiniGameIntentLogMeta | null } | null> {
  const options = buildMiniGameIntentOptions(session, rulebook);
  const intent = await resolveMiniGameIntentByAi({
    userId: ctx.userId,
    worldId: Number(ctx.world?.id || 0) || undefined,
    gameType: rulebook.gameType,
    phase: scalarText(session.phase),
    status: scalarText(session.status),
    publicStateSummary: battleStatusSummary(session),
    latestNarration,
    userInput: ctx.playerMessage,
    options: options.map((item) => ({
      actionId: item.action_id,
      label: item.label,
      desc: item.desc,
      aliases: item.aliases || [],
    })),
  });
  if (!intent) return null;
  const logMeta = intent.logMeta || null;
  if (intent.actionId === "view_status" || intent.actionId === "guard" || intent.actionId === "recover") {
    return {
      actionId: intent.actionId,
      targetName: intent.targetName,
      resolverSource: "ai",
      resolverReason: intent.reason,
      logMeta,
    };
  }
  if (intent.actionId === "attack" || intent.actionId === "skill") {
    const explicitTarget = resolveBattleTargetByName(session, intent.targetName);
    const fallbackTarget = explicitTarget || resolveBattleTextTarget(session, intent.targetName || ctx.playerMessage);
    if (!fallbackTarget) return null;
    return {
      actionId: `${intent.actionId}:${scalarText(fallbackTarget.enemy_id)}`,
      targetName: scalarText(fallbackTarget.name),
      resolverSource: "ai",
      resolverReason: intent.reason,
      logMeta,
    };
  }
  return null;
}

/**
 * 为战斗胜利生成写回补丁。
 * 这里统一处理奖励金钱、物品、战斗经验，以及战后回满血蓝。
 * 同时为有角色ID的故事敌人（is_role_enemy）生成NPC参数卡HP恢复补丁，
 * 避免战斗中记忆管理器写入的受损HP在战后持续残留。
 */
function buildBattleVictoryWriteback(session: JsonRecord, battleExpGain: number): JsonRecord {
  const publicState = asRecord(session.public_state);
  const allEnemies = asArray<JsonRecord>(publicState.enemy_list).map((item) => asRecord(item));
  const totalMoney = allEnemies.reduce((sum, enemy) => sum + Number(enemy.reward_money || 0), 0);
  const rewardItems = uniqueTexts(
    allEnemies.flatMap((enemy) => asArray<string>(enemy.reward_items).map((item) => scalarText(item)).filter(Boolean)),
  );
  // 战后恢复故事敌人的HP到满血，防止记忆管理器写入的受损HP残留
  const npcParameterPatches = allEnemies
    .filter((enemy) => enemy.is_role_enemy && scalarText(enemy.role_id))
    .map((enemy) => ({
      roleId: scalarText(enemy.role_id),
      roleName: scalarText(enemy.name),
      patch: {
        hp: Math.max(1, Number(enemy.max_hp || 100)),
        mp: Math.max(0, Number(enemy.max_mp || 0)),
      },
    }));
  return {
    inventoryAdd: rewardItems.map((item) => ({ kind: "loot", name: item })),
    // 战利品除了进入背包，还要同步进参数卡物品栏，
    // 避免剧情文本与角色详情出现"拿到了但卡面没有"的割裂。
    parameterCardItemAdd: rewardItems,
    playerParameterPatch: {
      money: totalMoney,
      exp: battleExpGain,
      hp: Number(publicState.user_max_hp || 0),
      mp: Number(publicState.user_max_mp || 0),
    },
    npcParameterPatches,
    memoryAdd: [
      `完成战斗：${allEnemies.map((enemy) => scalarText(enemy.name)).filter(Boolean).join("、")}`,
      `战斗获得经验：${battleExpGain}`,
      ...(rewardItems.length ? [`获得战利品：${rewardItems.join("、")}`] : []),
    ],
  };
}

/**
 * 统一生成战斗胜利结算。
 * 当所有敌人的血量都归零后，战斗会立即结束并播报战报。
 */
function finalizeBattleVictory(session: JsonRecord, ctx?: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const allEnemies = asArray<JsonRecord>(publicState.enemy_list).map((item) => asRecord(item));
  const totalMoney = allEnemies.reduce((sum, enemy) => sum + Number(enemy.reward_money || 0), 0);
  const battleExpGain = allEnemies.reduce((sum, enemy) => sum + Math.max(1, Number(enemy.level || 1)) * 50, 0);
  const rewardItems = uniqueTexts(
    allEnemies.flatMap((enemy) => asArray<string>(enemy.reward_items).map((item) => scalarText(item)).filter(Boolean)),
  );
  session.status = "finished";
  session.phase = "settling";
  session.result = "success";
  session.finish_reason = "全部敌人已被击败";
  publicState.user_hp = Number(publicState.user_max_hp || 0);
  publicState.user_mp = Number(publicState.user_max_mp || 0);
  publicState.last_result = `战斗结束，已击败全部敌人，获得 ${totalMoney} 金钱、${battleExpGain} 经验${rewardItems.length ? ` 与 ${rewardItems.join("、")}` : ""}。`;
  session.public_state = publicState;
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const victoryText = `你已经击败全部敌人。${rewardItems.length ? `本次战利品为 ${rewardItems.join("、")}。` : ""}获得 ${totalMoney} 金钱与 ${battleExpGain} 经验。战斗结束后，你的气血与法力都已经恢复到最佳状态。`;
  return {
    narration: victoryText,  // 保留，用于日志/调试
    speakerRole: narratorName,
    speakerRoleType: "narrator",
    resultTags: ["success", "battle_victory"],
    rewardSummary: { money: totalMoney, items: rewardItems, exp: battleExpGain },
    writeback: buildBattleVictoryWriteback(session, battleExpGain),
    memorySummary: `战斗胜利：击败 ${allEnemies.map((enemy) => scalarText(enemy.name)).filter(Boolean).join("、")}`,
    // 走编排通道，返回 pendingNarrativePlan
    pendingNarrativePlan: {
      role: narratorName,
      roleType: "narrator",
      motive: `战斗结算：${victoryText}`,
      presetContent: victoryText,
      awaitUser: true,  // 战斗结束，交还用户
      nextRole: scalarText(ctx?.world?.playerRole?.name) || "用户",
      nextRoleType: "player",
      source: "rule",
      eventType: "on_mini_game_finish",
      eventAdjustMode: "keep",
      eventStatus: "finished",
      nextNarrativePlan: null,
    },
  };
}

/**
 * 统一生成战斗失败结算。
 * 为避免主线直接卡死，战败后会按败退处理，并把用户血蓝恢复到可继续剧情的安全值。
 * 同时恢复故事敌人的HP，避免战后敌人参数卡残留受损血量。
 */
function finalizeBattleDefeat(session: JsonRecord, ctx?: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const safeHp = Math.max(1, Math.floor(Number(publicState.user_max_hp || 100) * 0.4));
  const safeMp = Math.max(0, Math.floor(Number(publicState.user_max_mp || 0) * 0.4));
  // 战败后也恢复敌人HP，防止残留受损血量
  const allEnemies = asArray<JsonRecord>(publicState.enemy_list).map((item) => asRecord(item));
  const npcParameterPatches = allEnemies
    .filter((enemy) => enemy.is_role_enemy && scalarText(enemy.role_id))
    .map((enemy) => ({
      roleId: scalarText(enemy.role_id),
      roleName: scalarText(enemy.name),
      patch: {
        hp: Math.max(1, Number(enemy.max_hp || 100)),
        mp: Math.max(0, Number(enemy.max_mp || 0)),
      },
    }));
  session.status = "finished";
  session.phase = "settling";
  session.result = "failed";
  session.finish_reason = "用户在战斗中败退";
  publicState.user_hp = safeHp;
  publicState.user_mp = safeMp;
  publicState.last_result = "战斗失利，已暂时撤退。";
  session.public_state = publicState;
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const defeatText = "你在这场战斗中被彻底压制，只能暂时撤退。为了避免主线中断，你已经强行调息，恢复了部分气血与法力，随时可以重新规划下一步行动。";
  return {
    narration: defeatText,  // 保留，用于日志/调试
    speakerRole: narratorName,
    speakerRoleType: "narrator",
    resultTags: ["failed", "battle_defeat"],
    rewardSummary: { retreat: true },
    writeback: {
      playerParameterPatch: { hp: safeHp, mp: safeMp },
      npcParameterPatches,
      memoryAdd: ["一次战斗失利后被迫撤退"],
    },
    memorySummary: "战斗失利，暂时撤退",
    // 走编排通道，返回 pendingNarrativePlan
    pendingNarrativePlan: {
      role: narratorName,
      roleType: "narrator",
      motive: `战斗结算：${defeatText}`,
      presetContent: defeatText,
      awaitUser: true,  // 战斗结束，交还用户
      nextRole: scalarText(ctx?.world?.playerRole?.name) || "用户",
      nextRoleType: "player",
      source: "rule",
      eventType: "on_mini_game_finish",
      eventAdjustMode: "keep",
      eventStatus: "finished",
      nextNarrativePlan: null,
    },
    // messages 删除，走编排通道
  };
}

/**
 * 执行一轮战斗动作。
 *
 * 说明：
 * - 当前只把“用户本次动作造成的结果”直接播报给前端；
 * - 敌方反击仍会写回内部血蓝状态，但不再拼接硬编码挑衅词或“趁势反击”旁白，
 *   避免一条战报里混入伪造的敌方发言。
 */
function battleStep(session: JsonRecord, actionId: string, ctx: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const enemyList = asArray<JsonRecord>(publicState.enemy_list).map((item) => asRecord(item));
  const aliveEnemies = enemyList.filter((enemy) => Number(enemy.hp || 0) > 0);
  if (!aliveEnemies.length) {
    return finalizeBattleVictory(session, ctx);
  }
  const userName = scalarText(publicState.user_name) || "用户";
  const userMaxHp = Math.max(1, Number(publicState.user_max_hp || 100));
  const userMaxMp = Math.max(0, Number(publicState.user_max_mp || 0));
  let userHp = clamp(Number(publicState.user_hp || userMaxHp), 0, userMaxHp);
  let userMp = clamp(Number(publicState.user_mp || userMaxMp), 0, userMaxMp);
  let guarding = false;
  const narrations: string[] = [];
  if (actionId === "recover") {
    const recoverMp = clamp(12 + takeRng(session, 0, 10), 8, 24);
    userMp = clamp(userMp + recoverMp, 0, userMaxMp);
    const recoverHp = clamp(6 + takeRng(session, 0, 6), 4, 18);
    userHp = clamp(userHp + recoverHp, 0, userMaxHp);
    narrations.push(`${userName}稳住呼吸，快速回气，恢复了 ${recoverHp} 点气血与 ${recoverMp} 点法力。`);
  } else if (actionId === "guard") {
    guarding = true;
    narrations.push(`${userName}沉下重心展开防御，准备硬接敌人的下一轮攻击。`);
  } else {
    const targetId = battleActionTargetId(actionId);
    const target = enemyList.find((enemy) => scalarText(enemy.enemy_id) === targetId) || aliveEnemies[0];
    if (!target) {
      return {
        narration: "当前没有可攻击的敌人，战斗会自动转入结算。",
        resultTags: ["invalid"],
      };
    }
    const targetName = scalarText(target.name) || "敌人";
    const userLevel = Math.max(1, Number(publicState.user_level || 1));
    const isSkill = actionId.startsWith("skill:");
    const requiredMp = isSkill ? 18 : 0;
    if (isSkill && userMp < requiredMp) {
      narrations.push(`${userName}想要施展技能攻击 ${targetName}，但法力不足，只能仓促改为普通攻击。`);
    }
    const useSkill = isSkill && userMp >= requiredMp;
    if (useSkill) {
      userMp = clamp(userMp - requiredMp, 0, userMaxMp);
    }
    const baseDamage = useSkill
      ? 18 + userLevel * 3 + takeRng(session, 6, 18)
      : 10 + userLevel * 2 + takeRng(session, 2, 12);
    target.hp = clamp(Number(target.hp || 0) - baseDamage, 0, Number(target.max_hp || 0));
    publicState.current_target_id = scalarText(target.enemy_id);
    publicState.current_target_name = targetName;
    narrations.push(`${userName}${useSkill ? "施展技能" : "挥出攻击"}命中 ${targetName}，造成了 ${baseDamage} 点伤害。`);
    if (Number(target.hp || 0) <= 0) {
      narrations.push(`${targetName}当场倒下，已经失去战斗能力。`);
    }
  }
  publicState.enemy_list = enemyList;
  syncBattlePublicState(session);
  if (!aliveBattleEnemies(session).length) {
    publicState.user_hp = userHp;
    publicState.user_mp = userMp;
    session.public_state = publicState;
    const victory = finalizeBattleVictory(session);
    victory.narration = `${narrations.join("")}${victory.narration}`;
    return victory;
  }
  let totalEnemyCounterDamage = 0;
  aliveBattleEnemies(session).forEach((enemy) => {
    const level = Math.max(1, Number(enemy.level || 1));
    let damage = 6 + level * 2 + takeRng(session, 0, 10);
    if (guarding) {
      damage = Math.max(1, Math.floor(damage * 0.45));
    }
    totalEnemyCounterDamage += damage;
    userHp = clamp(userHp - damage, 0, userMaxHp);
  });
  publicState.user_hp = userHp;
  publicState.user_mp = userMp;
  // 只记录本轮用户动作与敌方剩余状态，避免把敌人反击硬编码到公开战报里。
  publicState.last_result = `${narrations.join("")}${battleEnemySummary(session)}`.trim();
  session.round = Number(session.round || 1) + 1;
  session.phase = "encounter";
  session.public_state = publicState;
  if (userHp <= 0) {
    const defeat = finalizeBattleDefeat(session, ctx);
    defeat.narration = `${narrations.join("")}${defeat.narration}`;
    return defeat;
  }
  syncBattlePublicState(session);
  const battleReport = `${narrations.join("")}${battleEnemySummary(session)}`;
  // 构建旁白播报与敌人回合的链式 pendingNarrativePlan，统一走编排通道。
  //
  // 用途：
  // - 用户动作结果先由旁白播报；
  // - 若敌人仍存活，则继续进入“敌人回合 -> streamlines -> streamvoice”；
  // - 敌人回合说完后，直接把输入权交还用户，不再在 addMessage 里硬插一句假旁白。
  const narratorName = scalarText(ctx.world?.narratorRole?.name) || "旁白";
  const hasAliveEnemies = aliveBattleEnemies(session).length > 0;
  const enemySpeaker = hasAliveEnemies
    ? resolveBattleSpeaker(session, ctx, aliveBattleEnemies(session)[0] || null)
    : null;
  // 敌人说完攻击台词后，还需要有一轮旁白播报敌方伤害结果。
  //
  // 用途：
  // - review 要求战斗回合不再在 addMessage 里硬插旁白，而是完整走编排链；
  // - 因此这里把“敌方回合”与“敌方回合后的旁白播报”拆成两层链式 plan；
  // - 最后一层旁白播报结束后，才真正把输入权交还用户。
  const enemyDamageReport = totalEnemyCounterDamage > 0
    ? `敌方反击命中用户，造成了 ${totalEnemyCounterDamage} 点伤害。用户：HP ${userHp}/${userMaxHp}，MP ${userMp}/${userMaxMp}。`
    : `敌方尝试反击，但未能对用户造成有效伤害。用户：HP ${userHp}/${userMaxHp}，MP ${userMp}/${userMaxMp}。`;
  const enemyDamageNarratorPlan = hasAliveEnemies ? {
    role: narratorName,
    roleType: "narrator",
    motive: `战斗播报：${enemyDamageReport}`,
    presetContent: enemyDamageReport,
    awaitUser: true,
    nextRole: scalarText(ctx.world?.playerRole?.name) || "用户",
    nextRoleType: "player",
    source: "rule",
    eventType: "on_mini_game_enemy_report",
    eventAdjustMode: "keep",
    eventStatus: "active",
    nextNarrativePlan: null,
  } : null;
  const enemyTurnPlan = hasAliveEnemies && enemySpeaker ? {
    role: enemySpeaker.role,
    roleType: enemySpeaker.roleType,
    motive: `${enemySpeaker.proxyEnemyName}完成了本轮反击，对用户造成了 ${totalEnemyCounterDamage} 点伤害。当前用户剩余 HP ${userHp}/${userMaxHp}、MP ${userMp}/${userMaxMp}。请严格以该敌人的身份与语气，对用户说一句敌人回合的攻击台词，并体现当前战斗仍在继续。`,
    awaitUser: false,
    nextRole: narratorName,
    nextRoleType: "narrator",
    source: "rule",
    eventType: "on_mini_game_enemy_turn",
    eventAdjustMode: "keep",
    eventStatus: "active",
    nextNarrativePlan: enemyDamageNarratorPlan,
  } : null;
  return {
    narration: battleReport,  // 保留，用于日志/调试
    speakerRole: narratorName,
    speakerRoleType: "narrator",
    resultTags: ["ongoing", "battle_round"],
    rewardSummary: {},
    memorySummary: `战斗推进一轮：${scalarText(publicState.current_target_name) || "敌人"}`,
    // 不走 messages，走编排通道
    pendingNarrativePlan: {
      role: narratorName,
      roleType: "narrator",
      motive: `战斗播报：${battleReport}`,
      presetContent: battleReport,
      awaitUser: !hasAliveEnemies,  // 没有敌人了就直接交还用户
      nextRole: hasAliveEnemies ? (enemyTurnPlan?.role || "敌人") : scalarText(ctx.world?.playerRole?.name) || "用户",
      nextRoleType: hasAliveEnemies ? String(enemyTurnPlan?.roleType || "npc") : "player",
      source: "rule",
      eventType: "on_mini_game_broadcast",
      eventAdjustMode: "keep",
      eventStatus: "active",
      nextNarrativePlan: hasAliveEnemies ? enemyTurnPlan : null,
    },
  };
}

function evaluateResearchSkillInput(session: JsonRecord, input: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const plan = normalizeInlineText(input.playerMessage);
  const narratorName = scalarText(input?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(input?.world?.playerRole?.name) || "用户";
  const skillName = inferSkillName(plan) || "新技能蓝图";
  const mentor = resolveMentionedMentor(publicState, plan);
  const withMentorMessages = (step: MiniGameStepResult): MiniGameStepResult => ({
    ...step,
    mentorSpeech: buildMentorMiniGameSpeechRequest(mentor, "research_skill", skillName, step.narration || ""),
  });
  const currentMoney = readMiniGamePlayerMoney(input.state);
  if (currentMoney < 5) {
    // 修复：金币不足时不再自动 finish 小游戏（擅自结束会打断用户节奏）。
    //   改为仅返回一条 invalid 提示，让用户继续输入或自行 #退出。
    publicState.last_advice = "研发技能每次会消耗 5 金币，先准备足够资金再来。";
    return {
      narration: "我检查了你的研发准备。当前金币不足 5，无法继续研发技能。可输入 #退出 结束小游戏，或继续描述研发方案。",
      resultTags: ["insufficient_money"],
      pendingNarrativePlan: buildMiniGameNarrativePlan("研发技能：金币不足提示", "金币不足，无法继续研发技能", true, narratorName, playerName),
    };
  }
  const synergyHits = countAssetSynergyHits(
    plan,
    [
      ...asArray<string>(createPlayerParameterCard(input.state).skills),
      ...collectPlayerItemNames(input.state),
    ],
  );
  const mentorBonus = /陪练|指点|协助|一起|帮我/u.test(plan) ? 8 : 0;
  const keywordHits = countKeywordHits(plan, ["技能", "招式", "术式", "原理", "控制", "连招", "测试", "稳定", "改良", "回路", "法阵", "压缩"]);
  const score = clamp(20 + Math.min(24, Math.floor(plan.length / 4)) + keywordHits * 7 + synergyHits * 9 + mentorBonus + takeRng(session, 0, 22), 0, 100);
  publicState.target_skill_name = skillName;
  publicState.last_plan = plan;
  publicState.last_result = score >= 68 ? `成功研发：${skillName}` : score >= 48 ? `保留了 ${skillName} 的技能碎片` : "研发失败";
  publicState.last_advice = score >= 68 ? "建议进入实战测试，继续打磨冷却与连段。" : buildTextMiniGameAdvice("research_skill", plan);
  session.round = Number(session.round || 1) + 1;
  session.status = "finished";
  session.phase = "settling";
  if (score >= 68) {
    session.result = "success";
    session.finish_reason = "研发技能成功";
    const succNarration = `我检查了你的研发方案。恭喜你获得技能《${skillName}》；理论闭环和稳定性都已经成立，已经可以记入角色参数。`;
    return withMentorMessages({
      narration: succNarration,
      resultTags: ["success"],
      rewardSummary: { unlock: skillName },
      writeback: {
        parameterCardSkillAdd: [skillName],
        playerParameterPatch: { money: -5 },
        flagsPatch: { [`skill_unlock_${simpleSlug(skillName)}`]: true },
        memoryAdd: [`研发技能成功：${skillName}`],
      },
      memorySummary: `研发技能成功：${skillName}`,
      pendingNarrativePlan: buildMiniGameNarrativePlan("研发技能结算：研发成功", succNarration, true, narratorName, playerName, "on_mini_game_finish"),
    });
  }
  if (score >= 48) {
    session.result = "partial";
    session.finish_reason = "得到技能碎片";
    const partNarration = `我检查了你的研发方案。你已经摸到了《${skillName}》的雏形，但还差最后一口气；${publicState.last_advice}`;
    return withMentorMessages({
      narration: partNarration,
      resultTags: ["partial"],
      rewardSummary: { fragment: skillName },
      writeback: {
        playerParameterPatch: { money: -5 },
        flagsPatch: { [`skill_fragment_${simpleSlug(skillName)}`]: true },
        memoryAdd: [`研发得到技能碎片：${skillName}`],
      },
      memorySummary: `研发半成功：${skillName}`,
      pendingNarrativePlan: buildMiniGameNarrativePlan("研发技能结算：得到技能碎片", partNarration, true, narratorName, playerName, "on_mini_game_finish"),
    });
  }
  session.result = "failed";
  session.finish_reason = "研发失败";
  const failNarration = `我检查了你的研发方案。研发失败，暂时还无法稳定成型；${publicState.last_advice}`;
  return withMentorMessages({
    narration: failNarration,
    resultTags: ["failed"],
    writeback: { playerParameterPatch: { money: -5 }, memoryAdd: ["一次失败的技能研发尝试"] },
    memorySummary: "研发技能失败",
    pendingNarrativePlan: buildMiniGameNarrativePlan("研发技能结算：研发失败", failNarration, true, narratorName, playerName, "on_mini_game_finish"),
  });
}

function evaluateAlchemyInput(session: JsonRecord, input: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const formula = normalizeInlineText(input.playerMessage);
  const narratorName = scalarText(input?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(input?.world?.playerRole?.name) || "用户";
  const recipeName = inferPotionName(formula);
  const mentor = resolveMentionedMentor(publicState, formula);
  const withMentorMessages = (step: MiniGameStepResult): MiniGameStepResult => ({
    ...step,
    mentorSpeech: buildMentorMiniGameSpeechRequest(mentor, "alchemy", recipeName, step.narration || ""),
  });
  const userLevel = readMiniGamePlayerLevel(input.state);
  const inferredRecipeLevel = Math.max(1, Number((formula.match(/(?:lv|LV|等级)\s*(\d+)/u)?.[1]) || 1));
  const currentMoney = readMiniGamePlayerMoney(input.state);
  if (currentMoney < 1) {
    // 修复：金币不足不再自动 finish。让用户自行决定 #退出 或继续输入药方。
    publicState.last_advice = "炼药每次至少消耗 1 金币，先准备炉火开销再来。";
    return withMentorMessages({
      narration: "我检查了你的炼药准备。当前金币不足 1，无法开炉炼药。可输入 #退出 结束小游戏，或继续描述药方。",
      resultTags: ["insufficient_money"],
      pendingNarrativePlan: buildMiniGameNarrativePlan("炼药：金币不足提示", "金币不足，无法开炉炼药", true, narratorName, playerName),
    });
  }
  if (inferredRecipeLevel > userLevel) {
    // 修复：等级限制不再自动 finish，仅提示让用户调整药方。
    publicState.last_advice = `当前只能炼制不高于用户等级的丹药。你现在是 lv${userLevel}。`;
    return withMentorMessages({
      narration: `我检查了你的炼药方案。当前丹药等级 lv${inferredRecipeLevel} 超过了你自身等级 lv${userLevel}，本次无法成炉。可调整药方等级后继续输入，或 #退出。`,
      resultTags: ["level_limited"],
      pendingNarrativePlan: buildMiniGameNarrativePlan("炼药：丹药等级过高提示", `丹药等级 lv${inferredRecipeLevel} 超出自身等级 lv${userLevel}`, true, narratorName, playerName),
    });
  }
  const herbSkillLevel = readNamedPracticeLevel(input.state, "药草提纯术", 1);
  const hasStarterRecipe = recipeName.includes("回复丹") || formula.includes("回复丹") || formula.includes("丹方");
  const keywordHits = countKeywordHits(formula, ["药材", "主药", "辅药", "药引", "火候", "提纯", "稳炉", "搅拌", "融合", "凝丹", "文火", "武火"]);
  const score = clamp(18 + Math.min(26, Math.floor(formula.length / 4)) + keywordHits * 7 + herbSkillLevel * 6 + (hasStarterRecipe ? 10 : 0) + takeRng(session, 0, 24), 0, 100);
  publicState.recipe_name = recipeName;
  publicState.last_formula = formula;
  publicState.last_result = score >= 68 ? `炼成上品${recipeName}` : score >= 50 ? `勉强炼成${recipeName}` : "炼制失败";
  publicState.last_advice = score >= 50 ? "可以继续优化药性层次与丹香稳定度。" : buildTextMiniGameAdvice("alchemy", formula);
  session.round = Number(session.round || 1) + 1;
  session.status = "finished";
  session.phase = "settling";
  if (score >= 50) {
    session.result = score >= 68 ? "success" : "partial";
    session.finish_reason = "炼药完成";
    const pillName = score >= 68 ? recipeName : `粗炼${recipeName}`;
    const alchNarration = `我检查了你的炼药方案。恭喜你获得药品《${pillName}》；丹炉状态和药性融合都达到了成药标准。`;
    return withMentorMessages({
      narration: alchNarration,
      resultTags: [score >= 68 ? "success" : "partial"],
      rewardSummary: { item: pillName },
      writeback: {
        inventoryAdd: [{ kind: "pill", name: pillName }],
        parameterCardItemAdd: [pillName],
        playerParameterPatch: { money: -1 },
        memoryAdd: [`炼药获得：${pillName}`],
      },
      memorySummary: `炼药完成：${pillName}`,
      pendingNarrativePlan: buildMiniGameNarrativePlan("炼药结算：炼药完成", alchNarration, true, narratorName, playerName, "on_mini_game_finish"),
    });
  }
  session.result = "failed";
  session.finish_reason = "炼药失败";
  const alchFailNarration = `我检查了你的炼药方案。炼药失败；${publicState.last_advice}`;
  return withMentorMessages({
    narration: alchFailNarration,
    resultTags: ["failed"],
    writeback: { playerParameterPatch: { money: -1 }, memoryAdd: ["一次失败的炼药尝试"] },
    memorySummary: "炼药失败",
    pendingNarrativePlan: buildMiniGameNarrativePlan("炼药结算：炼药失败", alchFailNarration, true, narratorName, playerName, "on_mini_game_finish"),
  });
}

function evaluateEquipmentInput(session: JsonRecord, input: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const plan = normalizeInlineText(input.playerMessage);
  const narratorName = scalarText(input?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(input?.world?.playerRole?.name) || "用户";
  const mentor = resolveMentionedMentor(publicState, plan);
  const userLevel = readMiniGamePlayerLevel(input.state);
  const withMentorMessages = (target: string, step: MiniGameStepResult): MiniGameStepResult => ({
    ...step,
    mentorSpeech: buildMentorMiniGameSpeechRequest(mentor, "upgrade_equipment", target, step.narration || ""),
  });
  const target = "";
  const currentMoney = readMiniGamePlayerMoney(input.state);
  if (currentMoney < 8) {
    session.status = "finished";
    session.phase = "settling";
    session.result = "failed";
    // 修复：金币不足不再自动 finish，让用户自行 #退出 或继续输入方案。
    publicState.last_advice = "锻造/强化装备每次会消耗 8 金币，先准备足够资金再来。";
    return {
      narration: `我检查了你的锻造/强化方案。当前金币不足 8，无法继续。可输入 #退出 结束小游戏，或调整方案。`,
      resultTags: ["insufficient_money"],
      pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级：金币不足提示", "金币不足 8，无法继续", true, narratorName, playerName),
    };
  }
  const strengthenSkillLevel = readNamedPracticeLevel(input.state, "装备强化术", 1);
  const skillCandidates = asArray<string>(createPlayerParameterCard(input.state).skills);
  const matchedSkill = skillCandidates.find((item) => {
    const parsed = parseLeveledPracticeName(item);
    return plan.includes(parsed.name) || parsed.name.includes(plan);
  }) || "";
  if (matchedSkill) {
    if (currentMoney < 20) {
      // 修复：金币不足不再自动 finish。
      const skillMoneyNarration = "我检查了你的升级方案。升级技能需要 20 金币，你当前资金不足。可输入 #退出 结束小游戏。";
      return {
        narration: skillMoneyNarration,
        resultTags: ["insufficient_money"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级：升级技能金币不足提示", skillMoneyNarration, false, narratorName, playerName),
      };
    }
    const parsedSkill = parseLeveledPracticeName(matchedSkill);
    if (parsedSkill.level >= userLevel) {
      // 修复：等级已满不再自动 finish，让用户继续输入其他方案。
      const skillLevelNarration = `我检查了你的升级方案。${parsedSkill.name} 已达到你当前等级上限 lv${userLevel}，暂时无法继续升级。可选择其他目标。`;
      return {
        narration: skillLevelNarration,
        resultTags: ["level_limited"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级：技能等级已满提示", skillLevelNarration, false, narratorName, playerName),
      };
    }
    const nextSkillName = formatLeveledPracticeName(parsedSkill.name, parsedSkill.level + 1);
    session.status = "finished";
    session.phase = "settling";
    session.result = "success";
    session.finish_reason = "升级技能成功";
    publicState.last_result = `技能升级成功：${nextSkillName}`;
    publicState.last_advice = "技能已经提升，建议尽快进行实战检验。";
    const skillUpNarration = `我检查了你的升级方案。恭喜你成功把 ${parsedSkill.name} 提升到了 ${nextSkillName}。`;
    return withMentorMessages(parsedSkill.name, {
      narration: skillUpNarration,
      resultTags: ["success", "skill_upgrade"],
      rewardSummary: { skill: nextSkillName },
      writeback: {
        parameterCardSkillReplace: [{ from: matchedSkill, to: nextSkillName }],
        playerParameterPatch: { money: -20 },
        memoryAdd: [`技能升级成功：${nextSkillName}`],
      },
      memorySummary: `技能升级成功：${nextSkillName}`,
      pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级结算：技能升级成功", skillUpNarration, true, narratorName, playerName, "on_mini_game_finish"),
    });
  }
  const candidates = collectPlayerEquipmentNames(input.state);
  const matched = matchEquipmentName(plan, candidates);
  publicState.last_plan = plan;
  publicState.equip_name = matched || scalarText(publicState.equip_name) || "当前装备";
  publicState.current_level = parseEquipmentLevel(publicState.equip_name);
  publicState.target_level = Number(publicState.current_level || 0) + 1;
  session.round = Number(session.round || 1) + 1;
  session.status = "finished";
  session.phase = "settling";
  if (!matched) {
    session.result = "failed";
    session.finish_reason = "未找到目标装备";
    const recommend = candidates[0] ? `你没有这件装备，要不试试升级 ${candidates[0]} 吧。` : "你当前没有可升级的装备，先准备一件装备再来。";
    publicState.last_result = "没有对应装备";
    publicState.last_advice = recommend;
    const noMatchNarration = `我检查了你的升级方案。不好意思，你没有这个装备；${recommend}`;
    return {
      narration: noMatchNarration,
      resultTags: ["failed"],
      writeback: { memoryAdd: ["一次未命中目标装备的强化尝试"] },
      memorySummary: "升级装备失败：未找到目标装备",
      pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级：找不到目标装备", noMatchNarration, true, narratorName, playerName, "on_mini_game_finish"),
    };
  }
  if (currentMoney < 1) {
    session.status = "finished";
    session.phase = "settling";
    session.result = "failed";
    session.finish_reason = "金币不足";
    publicState.last_result = "升级失败：金币不足";
    publicState.last_advice = "升级装备每次至少需要 1 金币。";
    const equipMoneyNarration = "我检查了你的升级方案。当前金币不足 1，无法启动强化流程。";
    return {
      narration: equipMoneyNarration,
      resultTags: ["failed", "insufficient_money"],
      memorySummary: "升级装备失败：金币不足",
      pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级：金币不足", equipMoneyNarration, true, narratorName, playerName, "on_mini_game_finish"),
    };
  }
  const currentEquipmentLevel = parseEquipmentLevel(matched);
  if (currentEquipmentLevel >= userLevel) {
    const equipLevelNarration = `我检查了你的升级方案。${matched} 升级后会超过你当前等级 lv${userLevel}，现在无法继续强化。`;
    return {
      narration: equipLevelNarration,
      resultTags: ["failed", "level_limited"],
      memorySummary: `升级装备失败：${matched} 超出用户等级`,
      pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级：超过等级上限", equipLevelNarration, false, narratorName, playerName),
    };
  }
  if (currentEquipmentLevel >= strengthenSkillLevel) {
    const skillLimitNarration = `我检查了你的升级方案。你当前的装备强化术仅为 lv${strengthenSkillLevel}，还不足以继续强化 ${matched}。`;
    return {
      narration: skillLimitNarration,
      resultTags: ["failed", "skill_limited"],
      memorySummary: `升级装备失败：${matched} 超出强化术等级`,
      pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级：强化术等级不足", skillLimitNarration, false, narratorName, playerName),
    };
  }
  if (!hasPlayerItemLike(input.state, "矿石") && !hasPlayerItemLike(input.state, "强化石")) {
    const missingNarration = "我检查了你的升级方案。当前缺少矿石或强化石，无法完成这次强化。";
    return {
      narration: missingNarration,
      resultTags: ["failed", "missing_material"],
      memorySummary: "升级装备失败：缺少强化材料",
      pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级：缺少材料", missingNarration, false, narratorName, playerName),
    };
  }
  const consumedMaterial = hasPlayerItemLike(input.state, "强化石")
    ? (collectPlayerItemNames(input.state).find((item) => item.includes("强化石")) || "强化石")
    : (collectPlayerItemNames(input.state).find((item) => item.includes("矿石")) || "矿石");
  const keywordHits = countKeywordHits(plan, ["加热", "锻打", "校正", "淬火", "注灵", "强化", "附魔", "稳固", "炉温", "灵石"]);
  const score = clamp(20 + Math.min(24, Math.floor(plan.length / 4)) + keywordHits * 7 + takeRng(session, 0, 22), 0, 100);
  const affix = extractAffix(plan);
  if (score >= 58) {
    session.result = score >= 78 ? "perfect" : "success";
    session.finish_reason = "升级装备成功";
    const upgraded = upgradeEquipmentName(matched, affix);
    publicState.last_result = `升级成功：${upgraded}`;
    publicState.last_advice = "建议再进行一次实战检验，确认附魔是否稳定。";
    const equipSuccNarration = `我检查了你的升级方案。恭喜你升级成功，${matched} 已提升为 ${upgraded}。`;
    return withMentorMessages(matched, {
      narration: equipSuccNarration,
      resultTags: [score >= 78 ? "perfect" : "success"],
      rewardSummary: { equipment: upgraded },
      writeback: {
        parameterCardEquipmentReplace: [{ from: matched, to: upgraded }],
        parameterCardItemRemove: [consumedMaterial],
        inventoryRemoveNames: [consumedMaterial],
        playerParameterPatch: { money: -1 },
        flagsPatch: { equipment_upgrade_success: true },
        memoryAdd: [`装备升级成功：${upgraded}`],
      },
      memorySummary: `装备升级成功：${upgraded}`,
      pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级结算：升级成功", equipSuccNarration, true, narratorName, playerName, "on_mini_game_finish"),
    });
  }
  session.result = "failed";
  session.finish_reason = "升级装备失败";
  publicState.last_result = "升级失败";
  publicState.last_advice = buildTextMiniGameAdvice("upgrade_equipment", plan);
  const equipFailNarration = `我检查了你的升级方案。升级失败；${publicState.last_advice}`;
  return withMentorMessages(matched, {
    narration: equipFailNarration,
    resultTags: ["failed"],
    writeback: {
      parameterCardItemRemove: [consumedMaterial],
      inventoryRemoveNames: [consumedMaterial],
      playerParameterPatch: { money: -1 },
      memoryAdd: [`一次失败的装备升级尝试：${matched}`],
    },
    memorySummary: `装备升级失败：${matched}`,
    pendingNarrativePlan: buildMiniGameNarrativePlan("装备升级结算：升级失败", equipFailNarration, true, narratorName, playerName, "on_mini_game_finish"),
  });
}

function gameTypeChinese(gameType: string): string {
  return RULEBOOKS[gameType]?.displayName || gameType;
}

function buildParticipants(ctx: MiniGameControllerInput, count: number): JsonRecord[] {
  const roles = worldRoles(ctx.world)
    .map((item) => ({
      role_id: item.id,
      role_type: item.roleType,
      role_name: item.name,
      alive: true,
    }));
  const player = roles.find((item) => item.role_type === "player") || {
    role_id: "player",
    role_type: "player",
    role_name: "用户",
    alive: true,
  };
  const npcs = roles.filter((item) => item.role_type !== "player");
  while (npcs.length < count - 1) {
    npcs.push({
      role_id: `npc_fill_${npcs.length + 1}`,
      role_type: "npc",
      role_name: `角色${npcs.length + 1}`,
      alive: true,
    });
  }
  return [player, ...npcs.slice(0, Math.max(0, count - 1))];
}

async function detectGameTrigger(
  message: string,
  recentMessages: Array<Record<string, any>> = [],
  root: JsonRecord = {},
  userId: number = 0,
): Promise<{ gameType: string; source: string; pluginId?: string; pluginType?: string } | null> {
  const text = scalarText(message);
  const transcript = [
    ...recentMessages.slice(-8).map((item) => `${scalarText(item.role)}:${scalarText(item.content)}`.trim()).filter(Boolean),
    text,
  ].join("\n");
  if (!transcript.trim()) return null;
  // 只匹配作为独立命令出现的 #标签，禁止普通对话中的嵌入文本误触发
  // 例如 "#修炼" 或 "我决定 #修炼" 可以触发，但 "我想去修炼" 不会触发
  const standaloneTagPattern = (tag: string): boolean => {
    const idx = text.indexOf(tag);
    if (idx < 0) return false;
    // # 前面必须是字符串起始或空白字符
    const charBefore = idx > 0 ? text[idx - 1] : "";
    if (charBefore && !/\s/.test(charBefore)) return false;
    return true;
  };
  for (const rulebook of Object.values(RULEBOOKS)) {
    if (rulebook.triggerTags.some(standaloneTagPattern)) {
      DebugLogUtil.log("story:mini_game:agent", "识别到小游戏", JSON.stringify(rulebook));
      return { gameType: rulebook.gameType, source: "active" };
    }
  }
  // ── 插件命令扫描：动态扫已启用插件 sidebar.command ──
  if (userId > 0) {
    // 必须 await：原先是 fire-and-forget，首次请求时命令表还是空的，
    // 导致 #插件命令 第一次永远命中不了（第二次才生效）。
    await scanPluginCommands(userId).catch(() => {});
    for (const cmd of text.split(/#/g).map((s: string) => "#" + s.trim()).filter(Boolean)) {
      const ctx = findPluginByCommand(cmd);
      if (ctx) {
        DebugLogUtil.log("story:mini_game:agent", `识别到插件小游戏: ${ctx.pluginId}`, cmd);
        // 把 manifest 写入 root，供 setup 调用
      (root as any)._pluginManifest = ctx.manifest;
      return {
        gameType: "plugin",
        source: "plugin",
        pluginId: ctx.pluginId,
        pluginType: ctx.manifest.contributes?.minigame?.type as string ?? ctx.pluginId,
      };
      }
    }
  }
  // 被动触发已禁用：只有显式 #标签 命令才能触发小游戏，
  // 避免普通对话中提到关键词后被误触发。
  return null;
}

function isMiniGameCatalogCommand(input: string): boolean {
  const text = scalarText(input);
  if (!text) return false;
  return text.replace(/^#/, "").trim() === "小游戏";
}

function isForceQuitMiniGameCommand(input: string): boolean {
  const text = scalarText(input);
  if (!text.startsWith("#")) return false;
  const normalized = text.replace(/^#/, "").trim();
  return normalized === "退出" || normalized === "exit";
}

function isSellCommand(input: string): boolean {
  const text = scalarText(input);
  if (!text.startsWith("#")) return false;
  const normalized = text.replace(/^#/, "").trim();
  return normalized.startsWith("卖出") || normalized.startsWith("卖");
}

/**
 * 处理 #卖出 命令。
 * 调用 AI 解析玩家想卖的物品、数量和价格。
 */
async function handleSellCommand(
  input: MiniGameControllerInput,
  state: JsonRecord,
  root: JsonRecord,
) {
  const narratorName = scalarText(input.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(input.world?.playerRole?.name) || "用户";

  // 关键修复：强制双向同步 inventory 和 parameterCard.items
  // 参数卡的 items 是用户界面看到的来源，inventory 是逻辑处理的来源
  // 钓鱼奖励写入 parameterCardItemAdd 但可能漏了 inventoryAdd
  // #卖出 时必须确保两者一致，否则玩家看到有鱼却卖不掉
  const inventory = asArray<JsonRecord>(state.inventory);
  const player = asRecord(state.player);
  const playerCard = asRecord(player.parameterCardJson);
  const existingItems = asArray<string>(playerCard.items);

  // 1. items 有但 inventory 没有的，补回 inventory
  const inventoryNames = inventory.map(i => scalarText(i.name || i.itemName || i.title));
  for (const itemName of existingItems) {
    if (!inventoryNames.includes(itemName)) {
      inventory.push({ name: itemName, kind: "loot", rarity: "normal" });
    }
  }
  // 2. inventory 有但 items 没有的，补到 items
  for (const item of inventory) {
    const name = scalarText(item.name || item.itemName || item.title);
    if (name && !existingItems.includes(name)) {
      existingItems.push(name);
    }
  }
  playerCard.items = uniqueTexts(existingItems);
  state.inventory = inventory;
  player.parameterCardJson = playerCard;
  state.player = player;

  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[SellCommand] === 卖出命令开始 ===");
    console.log("[SellCommand] 玩家输入:", input.playerMessage);
    console.log("[SellCommand] 同步后 inventory:", JSON.stringify(inventory));
    console.log("[SellCommand] 同步后 items:", JSON.stringify(playerCard.items));
  }

  // 调用 AI 解析卖出意图
  const result = await resolveSellIntent(
    input.playerMessage,
    inventory as any[],
    input.userId,
    Number(input.world?.id || 0) || undefined,
  );

  // 输出 [story:mini_game:stats] 日志（与小游戏动作解析对齐）
  DebugLogUtil.logMiniGameActionResolution("story:mini_game:stats", {
    gameType: "sell",
    phase: "",
    status: "",
    input: input.playerMessage,
    normalizedInput: "",
    controlAction: "sell",
    actionId: "sell_item",
    resolverSource: "story-sell-item",
    resolverReason: result ? `匹配${result.sellItems.length}件物品` : "无匹配",
    resultTags: result ? ["sell", ...result.sellItems.map((i) => i.name)] : ["sell_empty"],
    intercepted: true,
    tokenUsage: result?.tokenUsage || null,
    timing: result?.timing || null,
    requestPreview: result?.requestPreview || "",
    responsePreview: result?.responsePreview || "",
  });

  // 参考 [story:orchestrator:stats]，单独打印 System Prompt 和 userPrompt
  if (DebugLogUtil.isDebugLogEnabled()) {
    const systemPrompt = (result as any)?._systemPrompt || "";
    const userPrompt = result?.requestPreview || "";
    DebugLogUtil.log("story:mini_game:stats", "System Prompt");
    console.log(systemPrompt);
    console.log("\n userPrompt:\n" + userPrompt);
  }

  if (!result || result.sellItems.length === 0) {
    const narration = inventory.length === 0
      ? "背包是空的，没有东西可以卖。"
      : "背包里没有符合条件的物品可以出售。";
    return {
      intercepted: true,
      runtime: root,
      message: {
        role: narratorName,
        roleType: "narrator",
        eventType: "on_system_message",
        content: narration,
        meta: {},
      },
    };
  }

  const soldList = result.sellItems
    .map((item) => `${item.name}×${item.quantity}`)
    .join("、");
  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[SellCommand] AI 解析结果:", JSON.stringify(result));
    console.log("[SellCommand] 出售列表:", soldList, "获得金币:", result.totalMoney);
  }

  // 从背包移除已卖物品（按数量顺序移除）
  const currentInventory = asArray<JsonRecord>(state.inventory);
  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[SellCommand] 移除前 inventory:", JSON.stringify(currentInventory));
  }

  const remainingInventory = currentInventory.slice();  // 复制一份
  const soldItemsRecord: Record<string, number> = {};
  result.sellItems.forEach((item) => {
    soldItemsRecord[item.name] = item.quantity;
  });

  // 按顺序移除指定数量的物品
  const finalInventory = remainingInventory.filter((item) => {
    const name = scalarText(item.name || item.itemName || item.title);
    const sellQty = soldItemsRecord[name];
    if (sellQty !== undefined && sellQty > 0) {
      soldItemsRecord[name] = sellQty - 1;
      if (DebugLogUtil.isDebugLogEnabled()) {
        console.log("[SellCommand] 移除 inventory 物品:", name);
      }
      return false;  // 移除这件物品
    }
    return true;  // 保留这件物品
  });

  state.inventory = finalInventory;
  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[SellCommand] 移除后 inventory:", JSON.stringify(finalInventory));
  }

  // 从参数卡 items 中移除已卖物品（前端显示的是参数卡 items，不是 inventory）
  // 注意：createPlayerParameterCard 会重新同步 inventory，所以这里直接用已经同步过的 playerCard
  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[SellCommand] 参数卡 items 移除前:", JSON.stringify(playerCard.items));
  }

  // 按数量逐个移除参数卡 items 中的物品
  const itemsToRemove: Record<string, number> = {};
  result.sellItems.forEach((item) => {
    itemsToRemove[item.name] = item.quantity;
  });
  const currentItems = asArray<string>(playerCard.items);
  const remainingItems = currentItems.filter((itemName) => {
    const sellQty = itemsToRemove[itemName];
    if (sellQty !== undefined && sellQty > 0) {
      itemsToRemove[itemName] = sellQty - 1;
      if (DebugLogUtil.isDebugLogEnabled()) {
        console.log("[SellCommand] 从参数卡移除:", itemName);
      }
      return false;  // 移除
    }
    return true;  // 保留
  });
  playerCard.items = remainingItems;
  player.parameterCardJson = playerCard;
  state.player = player;
  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[SellCommand] 参数卡 items 移除后:", JSON.stringify(playerCard.items));
  }

  // 增加金币
  playerCard.money = Number(playerCard.money || 0) + result.totalMoney;
  if (DebugLogUtil.isDebugLogEnabled()) {
    console.log("[SellCommand] 金币增加:", result.totalMoney, "当前金币:", playerCard.money);
    console.log("[SellCommand] === 赋值后最终状态 ===");
    console.log("[SellCommand] state.inventory:", JSON.stringify(state.inventory));
    console.log("[SellCommand] state.player.money:", playerCard.money);
    console.log("[SellCommand] === 卖出命令结束 ===");
  }

  // 记录记忆
  const memoryAdd = result.sellItems.map(
    (item) => `出售：${item.name}×${item.quantity}（+${item.subtotal}金）`
  );

  return {
    intercepted: true,
    runtime: root,
    message: {
      role: narratorName,
      roleType: "narrator",
      eventType: "on_inventory_sell",
      content: result.narration,
      meta: buildMiniGameMeta(root),
    },
    pendingNarrativePlan: buildMiniGameNarrativePlan(
      "物品出售结算",
      result.narration,
      true,
      narratorName,
      playerName,
      "on_inventory_sell",
    ),
  };
}

/**
 * 构建简单的旁白回复（用于错误提示等场景）。
 */
function availableMiniGameCatalog() {
  return Object.values(RULEBOOKS)
    .filter((rulebook) => rulebook.triggerTags.length > 0)
    .map((rulebook, index) => ({
    index: index + 1,
    gameType: rulebook.gameType,
    displayName: rulebook.displayName,
    triggerTags: rulebook.triggerTags,
    aliases: [
      rulebook.displayName,
      rulebook.gameType,
      ...rulebook.triggerTags.map((tag) => tag.replace(/^#/, "")),
    ].map((item) => scalarText(item)).filter(Boolean),
    ruleSummary: scalarText(rulebook.ruleSummary),
    }));
}

function openMiniGameCatalog(state: JsonRecord): JsonRecord {
  const catalog = {
    open: true,
    updateTime: nowTs(),
    options: availableMiniGameCatalog().map((item) => ({
      index: item.index,
      gameType: item.gameType,
      displayName: item.displayName,
      commands: item.triggerTags,
      ruleSummary: item.ruleSummary,
    })),
  };
  state.miniGameCatalog = catalog;
  return catalog;
}

function clearMiniGameCatalog(state: JsonRecord) {
  delete state.miniGameCatalog;
}

function buildMiniGameCatalogNarration(prefix = ""): string {
  return [
    prefix,
    "（输入 #狼人杀 / #钓鱼 / #修炼 / #研发技能 / #炼药 / #挖矿 / #升级装备 / #战斗 进入小游戏。",
    "游戏中 #退出 可以强制退出小游戏）请输入 #+小游戏名称，如 #钓鱼。",
  ].filter(Boolean).join("\n");
}

function resolveMiniGameCatalogSelection(state: JsonRecord, input: string): {
  detected: { gameType: string; source: string } | null;
  attempted: boolean;
} {
  const catalog = asRecord(state.miniGameCatalog);
  const options = asArray<JsonRecord>(catalog.options);
  if (!options.length) return { detected: null, attempted: false };
  const text = scalarText(input);
  if (!text) return { detected: null, attempted: false };
  const normalized = text.replace(/^#/, "").trim();
  if (!normalized) return { detected: null, attempted: false };
  if (/^\d+$/.test(normalized)) {
    const index = Number(normalized);
    const matched = options.find((item) => Number(item.index || 0) === index);
    return {
      detected: matched ? { gameType: scalarText(matched.gameType), source: "catalog" } : null,
      attempted: true,
    };
  }
  const matched = options.find((item) => {
    const aliases = [
      scalarText(item.displayName),
      scalarText(item.gameType),
      ...asArray<string>(item.commands).map((command) => scalarText(command).replace(/^#/, "")),
    ].filter(Boolean);
    return aliases.some((alias) => normalized === alias || normalized.includes(alias));
  });
  const attempted = text.startsWith("#")
    || options.some((item) => {
      const name = scalarText(item.displayName);
      return Boolean(name) && (normalized.includes(name) || name.includes(normalized));
    });
  return {
    detected: matched ? { gameType: scalarText(matched.gameType), source: "catalog" } : null,
    attempted,
  };
}

function nextWerewolfPlayerPhase(session: JsonRecord): string {
  const hidden = asRecord(session.hidden_state);
  const roleMap = asRecord(hidden.role_map);
  const playerName = werewolfPlayerName(session);
  const playerRole = scalarText(roleMap[playerName] || roleMap.player || roleMap["用户"] || "村民");
  const dayCount = Number(asRecord(session.public_state).day_count || 1);
  if (dayCount <= 0) {
    asRecord(session.public_state).day_count = 1;
  }
  if (!isWerewolfPlayerAlive(session)) return "day_discussion";
  if (playerRole === "狼人") return "night_wolf";
  if (playerRole === "预言家") return "night_seer";
  if (playerRole === "女巫") return "night_witch";
  return "day_discussion";
}

/**
 * 统一读取狼人杀里的用户名称。
 *
 * 用途：
 * - 避免同一文件里反复手写“从 participants 里找用户”的样板代码；
 * - 让旁观、投票、夜晚结算都能稳定拿到同一个用户名。
 */
function werewolfPlayerName(session: JsonRecord): string {
  return scalarText(
    asArray<JsonRecord>(session.participants).find((item) => item.role_type === "player")?.role_name,
  ) || "用户";
}

/**
 * 读取用户在本局狼人杀中的身份。
 *
 * 用途：
 * - 把“用户现在应该进入哪个夜晚阶段”统一从 role_map 推导；
 * - 让旁观模式和起始阶段初始化不再各自重复解析身份。
 */
function werewolfPlayerRole(session: JsonRecord): string {
  const hidden = asRecord(session.hidden_state);
  const roleMap = asRecord(hidden.role_map);
  const playerName = werewolfPlayerName(session);
  return scalarText(roleMap[playerName] || roleMap.player || roleMap["用户"] || "村民") || "村民";
}

/**
 * 判断用户当前是否还存活。
 *
 * 用途：
 * - 用户出局后，不再允许继续发言和投票；
 * - 由此切换到“继续旁观”模式，直到本局结算结束。
 */
function isWerewolfPlayerAlive(session: JsonRecord): boolean {
  const publicState = asRecord(session.public_state);
  const aliveList = asArray<string>(publicState.alive_list);
  return aliveList.includes(werewolfPlayerName(session));
}

/**
 * 按当前 alive_list 同步 participants 里的 alive 标记。
 *
 * 用途：
 * - UI 面板和写回状态都依赖 participants.alive；
 * - 如果只改 alive_list 不回写 participants，旁观和存活头像会继续显示旧状态。
 */
function syncWerewolfParticipantsAlive(session: JsonRecord) {
  const publicState = asRecord(session.public_state);
  const aliveSet = new Set(asArray<string>(publicState.alive_list).filter(Boolean));
  session.participants = asArray<JsonRecord>(session.participants).map((item) => ({
    ...item,
    alive: aliveSet.has(scalarText(item.role_name)),
  }));
}

/**
 * 返回当前仍然存活、且属于指定身份的角色名列表。
 *
 * 用途：
 * - 狼人、女巫、预言家的 NPC 自动行动都需要先确认该身份是否仍然存活；
 * - 这里统一走 alive_list + role_map，避免遗漏“角色已经白天出局”的情况。
 */
function aliveWerewolfNamesByRole(session: JsonRecord, roleName: string): string[] {
  const publicState = asRecord(session.public_state);
  const roleMap = asRecord(asRecord(session.hidden_state).role_map);
  return asArray<string>(publicState.alive_list).filter((name) => scalarText(roleMap[name]) === roleName);
}

/**
 * 把数组按当前 session RNG 打乱。
 *
 * 用途：
 * - 狼人杀身份分配不能再按固定顺序落到用户/NPC 身上；
 * - 仍然复用现有种子队列，保证同局内随机过程可复现。
 */
function shuffleWerewolfItems<T>(session: JsonRecord, items: T[]): T[] {
  const result = items.slice();
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = takeRng(session, 0, index);
    const current = result[index];
    result[index] = result[swapIndex] as T;
    result[swapIndex] = current as T;
  }
  return result;
}

/**
 * 清空上一夜残留的待结算字段。
 *
 * 用途：
 * - 夜晚结算改成显式的 pending/save/poison 三段状态后，
 *   每轮开始前必须先把旧目标清掉，避免上一轮数据串到下一轮。
 */
function resetWerewolfNightState(session: JsonRecord) {
  const hidden = asRecord(session.hidden_state);
  hidden.wolf_target = "";
  hidden.saved_target = "";
  hidden.poison_target = "";
  hidden.seer_last_check = "";
  hidden.seer_last_role = "";
  session.hidden_state = hidden;
}

/**
 * 统一应用狼人杀里的出局结果，并同步 alive/participants 状态。
 *
 * 用途：
 * - 狼人击杀、女巫毒杀、白天票出都复用同一套名单更新逻辑；
 * - 避免同一个角色重复写入 eliminated_list，或 alive_list/participants 不一致。
 */
function eliminateWerewolfTargets(session: JsonRecord, targets: string[]) {
  const publicState = asRecord(session.public_state);
  const uniqueTargets = Array.from(new Set(targets.map((item) => scalarText(item)).filter(Boolean)));
  if (!uniqueTargets.length) return;
  publicState.alive_list = asArray<string>(publicState.alive_list).filter((name) => !uniqueTargets.includes(name));
  publicState.eliminated_list = Array.from(new Set([
    ...asArray<string>(publicState.eliminated_list),
    ...uniqueTargets,
  ]));
  session.public_state = publicState;
  syncWerewolfParticipantsAlive(session);
}

/**
 * 根据当前存活身份统一检查本局是否已经分出胜负。
 *
 * 用途：
 * - 白天票出、夜晚刀人、女巫毒杀后都要立即检查；
 * - 这样可以避免“其实已经满足胜负条件，但仍继续进入下一白天”的漏判。
 */
function evaluateWerewolfVictory(session: JsonRecord): string {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const roleMap = asRecord(hidden.role_map);
  const aliveRoles = asArray<string>(publicState.alive_list).map((item) => scalarText(roleMap[item]));
  const wolfAlive = aliveRoles.filter((item) => item === "狼人").length;
  const othersAlive = aliveRoles.filter((item) => item && item !== "狼人").length;
  if (wolfAlive <= 0) {
    session.status = "finished";
    session.phase = "settling";
    session.result = "villager_win";
    session.finish_reason = "所有狼人已出局";
    return "村民阵营获胜，狼人全部出局。";
  }
  if (wolfAlive >= othersAlive) {
    session.status = "finished";
    session.phase = "settling";
    session.result = "wolf_win";
    session.finish_reason = "狼人数量已达到或超过其他存活人数";
    return "狼人阵营获胜，人数优势已形成。";
  }
  return "";
}

/**
 * 为狼人杀结算结果补齐统一的奖励和记忆写回。
 *
 * 用途：
 * - 之前只有白天投票结束才会发奖励，夜晚直接分胜负时会漏掉；
 * - 现在无论是白天还是夜晚结束，都会走同一套结算出口。
 */
function withWerewolfFinishReward(session: JsonRecord, result: MiniGameStepResult): MiniGameStepResult {
  if (scalarText(session.status) !== "finished") return result;
  const villagerWin = scalarText(session.result) === "villager_win";
  const expGain = villagerWin ? 30 : 10;
  return {
    ...result,
    rewardSummary: result.rewardSummary && Object.keys(result.rewardSummary).length
      ? result.rewardSummary
      : { exp: expGain, relation: villagerWin ? 3 : 1 },
    writeback: result.writeback && Object.keys(result.writeback).length
      ? result.writeback
      : {
          relationshipDelta: { party: villagerWin ? 3 : 1 },
          playerParameterPatch: { exp: expGain },
          memoryAdd: [`狼人杀结果：${session.result}`, `狼人杀获得经验：${expGain}`],
        },
    memorySummary: scalarText(result.memorySummary) || `狼人杀一局结束：${session.result || result.narration}`,
  };
}

/**
 * 为 NPC 狼人在本轮夜晚挑选目标。
 *
 * 用途：
 * - 当用户不是狼人时，夜晚击杀不能再只停留在 wolf_target 预填；
 * - 这里会确保 target 只从非狼人、且仍存活的目标里产生。
 */
function resolveWerewolfNpcWolfTarget(session: JsonRecord) {
  const hidden = asRecord(session.hidden_state);
  if (scalarText(hidden.wolf_target)) return;
  const publicState = asRecord(session.public_state);
  const roleMap = asRecord(hidden.role_map);
  const candidates = asArray<string>(publicState.alive_list).filter((name) => scalarText(roleMap[name]) !== "狼人");
  if (!candidates.length) return;
  hidden.wolf_target = candidates[takeRng(session, 0, candidates.length - 1)];
  session.hidden_state = hidden;
}

/**
 * 记录 NPC 预言家的查验结果，供局内状态和后续调试查看。
 *
 * 用途：
 * - 预言家即使不是用户，也应该完整走一遍夜晚行动；
 * - 这里只写 hidden_state，不直接公开给白天讨论文本。
 */
function resolveWerewolfNpcSeerCheck(session: JsonRecord) {
  if (werewolfPlayerRole(session) === "预言家" && isWerewolfPlayerAlive(session)) return;
  const seers = aliveWerewolfNamesByRole(session, "预言家");
  if (!seers.length) return;
  const seerName = seers[0] || "";
  const publicState = asRecord(session.public_state);
  const candidates = asArray<string>(publicState.alive_list).filter((name) => name && name !== seerName);
  if (!candidates.length) return;
  const hidden = asRecord(session.hidden_state);
  const roleMap = asRecord(hidden.role_map);
  const target = candidates[takeRng(session, 0, candidates.length - 1)];
  hidden.seer_last_check = target;
  hidden.seer_last_role = scalarText(roleMap[target]) || "村民";
  hidden.seer_checks = [
    ...asArray<any>(hidden.seer_checks),
    { round: Number(session.round || 1), seer: seerName, target, role: hidden.seer_last_role },
  ].slice(-8);
  session.hidden_state = hidden;
}

/**
 * 让 NPC 女巫在用户不是女巫时完成自动行动。
 *
 * 用途：
 * - 夜晚闭环里，NPC 女巫必须能决定“救 / 不救 / 毒 / 不毒”；
 * - 同时严格尊重解药和毒药的一次性次数限制。
 */
function resolveWerewolfNpcWitchTurn(session: JsonRecord) {
  if (werewolfPlayerRole(session) === "女巫" && isWerewolfPlayerAlive(session)) return;
  const witches = aliveWerewolfNamesByRole(session, "女巫");
  if (!witches.length) return;
  const hidden = asRecord(session.hidden_state);
  const publicState = asRecord(session.public_state);
  const target = scalarText(hidden.wolf_target);
  const roleMap = asRecord(hidden.role_map);
  if (target && !Boolean(hidden.witch_save_used) && scalarText(roleMap[target]) !== "狼人" && takeRng(session, 1, 100) <= 38) {
    hidden.saved_target = target;
    hidden.witch_save_used = true;
  }
  if (!Boolean(hidden.witch_poison_used) && takeRng(session, 1, 100) <= 22) {
    const candidates = asArray<string>(publicState.alive_list).filter((name) => name && name !== witches[0]);
    if (candidates.length) {
      hidden.poison_target = candidates[takeRng(session, 0, candidates.length - 1)];
      hidden.witch_poison_used = true;
    }
  }
  session.hidden_state = hidden;
}

/**
 * 统一结算一整夜的狼人击杀 / 女巫救人 / 女巫毒人。
 *
 * 用途：
 * - 之前白天和夜晚分别散落在多个 phase 里直接改名单，导致逻辑容易漏；
 * - 现在夜晚统一收口后，再一次性更新 last_night_result 和胜负状态。
 */
function settleWerewolfNight(session: JsonRecord): string {
  const hidden = asRecord(session.hidden_state);
  const publicState = asRecord(session.public_state);
  const nightLines: string[] = [];
  const eliminated: string[] = [];
  const target = scalarText(hidden.wolf_target);
  const savedTarget = scalarText(hidden.saved_target);
  const poisonTarget = scalarText(hidden.poison_target);
  if (target) {
    if (savedTarget && savedTarget === target) {
      nightLines.push(`昨夜 ${target} 遭到袭击，但被女巫救下。`);
    } else {
      eliminated.push(target);
      nightLines.push(`昨夜 ${target} 被狼人袭击出局。`);
    }
  }
  if (poisonTarget) {
    eliminated.push(poisonTarget);
    nightLines.push(`昨夜 ${poisonTarget} 被女巫毒杀。`);
  }
  eliminateWerewolfTargets(session, eliminated);
  const victoryNarration = evaluateWerewolfVictory(session);
  publicState.last_night_result = nightLines.length ? nightLines.join("") : "昨夜平安无事。";
  session.public_state = publicState;
  resetWerewolfNightState(session);
  if (victoryNarration) return `${publicState.last_night_result}${victoryNarration}`;
  session.phase = "day_discussion";
  session.status = "active";
  return `${publicState.last_night_result}${isWerewolfPlayerAlive(session) ? "白天讨论开始。" : "你已出局，当前进入旁观模式，白天讨论开始。"}`;
}

/**
 * 在用户行动前后，把本轮夜晚剩余的 NPC 行动补齐。
 *
 * 用途：
 * - 用户只负责自己身份对应的那一步；
 * - 其余身份如果由 NPC 持有，必须在这里自动走完，才能形成完整的夜晚闭环。
 */
function finishWerewolfNightAfterPlayerAction(session: JsonRecord): string {
  resolveWerewolfNpcSeerCheck(session);
  resolveWerewolfNpcWitchTurn(session);
  return settleWerewolfNight(session);
}

/**
 * 准备新一轮狼人杀阶段。
 *
 * 用途：
 * - 开局首夜和白天投票结束后都走这一套；
 * - 如果用户是普通村民或已经出局，则自动把整晚走完，直接进入白天/旁观。
 */
function prepareWerewolfRound(session: JsonRecord, opening = false): string {
  const publicState = asRecord(session.public_state);
  publicState.day_count = Math.max(1, Number(session.round || 1));
  session.public_state = publicState;
  resetWerewolfNightState(session);
  const playerRole = werewolfPlayerRole(session);
  const playerAlive = isWerewolfPlayerAlive(session);
  if (!playerAlive) {
    resolveWerewolfNpcWolfTarget(session);
    resolveWerewolfNpcSeerCheck(session);
    resolveWerewolfNpcWitchTurn(session);
    return settleWerewolfNight(session);
  }
  if (playerRole === "狼人") {
    session.phase = "night_wolf";
    session.status = "active";
    return opening ? "首夜降临，你的狼人行动开始了。请选择今晚要袭击的目标。" : `夜幕再次降临，进入第 ${Number(session.round || 1)} 轮狼人行动。`;
  }
  resolveWerewolfNpcWolfTarget(session);
  if (playerRole === "预言家") {
    session.phase = "night_seer";
    session.status = "active";
    return opening ? "首夜降临，你可以选择一名角色进行查验。" : `夜幕再次降临，进入第 ${Number(session.round || 1)} 轮查验阶段。`;
  }
  resolveWerewolfNpcSeerCheck(session);
  if (playerRole === "女巫") {
    session.phase = "night_witch";
    session.status = "active";
    return opening ? "首夜降临，女巫请决定是否救人或下毒。" : `夜幕再次降临，进入第 ${Number(session.round || 1)} 轮女巫阶段。`;
  }
  resolveWerewolfNpcWitchTurn(session);
  return settleWerewolfNight(session);
}

function werewolfOptions(session: JsonRecord): MiniGameActionOption[] {
  const phase = normalizePhase(session.phase, "day_discussion");
  const publicState = asRecord(session.public_state);
  const aliveList = asArray<string>(publicState.alive_list);
  const playerName = werewolfPlayerName(session);
  const playerAlive = aliveList.includes(playerName);
  const selectable = aliveList.filter((item) => item && item !== playerName);
  if (!playerAlive && scalarText(session.status) !== "finished") {
    return [
      {
        action_id: "spectate_continue",
        label: "继续旁观",
        desc: phase === "day_vote" ? "继续旁观本轮投票结算" : "继续旁观后续讨论与投票",
        aliases: ["旁观继续", "继续旁观", "继续", "看下去"],
      },
      { action_id: "view_record", label: "查看记录", desc: "查看昨夜结果与公开记录", aliases: ["查看状态", "状态", "查看局势"] },
    ];
  }
  if (phase === "night_wolf") {
    return [
      ...selectable.map((item) => ({
        action_id: `kill:${item}`,
        label: `击杀${item}`,
        desc: `夜间袭击 ${item}`,
        aliases: [`刀${item}`, `袭击${item}`, `杀${item}`],
      })),
      { action_id: "skip_kill", label: "空刀", desc: "今晚不击杀目标", aliases: ["跳过击杀", "不杀人", "今夜空刀"] },
      { action_id: "view_status", label: "查看局势", desc: "查看当前存活与公开记录", aliases: ["查看状态", "状态", "查看记录"] },
    ];
  }
  if (phase === "night_seer") {
    return [
      ...selectable.map((item) => ({
        action_id: `check:${item}`,
        label: `查验${item}`,
        desc: `查验 ${item} 的阵营`,
        aliases: [`验${item}`, `看${item}`, `查${item}`],
      })),
      { action_id: "skip_check", label: "跳过", desc: "放弃本轮查验", aliases: ["不查验", "跳过查验"] },
      { action_id: "view_status", label: "查看局势", desc: "查看当前公开记录", aliases: ["查看状态", "状态", "查看记录"] },
    ];
  }
  if (phase === "night_witch") {
    const lastNightTarget = scalarText(asRecord(session.hidden_state).wolf_target);
    const options: MiniGameActionOption[] = [];
    const hidden = asRecord(session.hidden_state);
    if (lastNightTarget && !Boolean(hidden.witch_save_used)) {
      options.push({
        action_id: `save:${lastNightTarget}`,
        label: `救${lastNightTarget}`,
        desc: `使用解药救下 ${lastNightTarget}`,
        aliases: [`解药${lastNightTarget}`, `救人${lastNightTarget}`],
      });
    }
    if (!Boolean(hidden.witch_poison_used)) {
      options.push(
        ...selectable.map((item) => ({
          action_id: `poison:${item}`,
          label: `毒${item}`,
          desc: `使用毒药淘汰 ${item}`,
          aliases: [`下毒${item}`, `毒杀${item}`],
        })),
      );
    }
    options.push(
      { action_id: "skip_witch", label: "双跳过", desc: "本轮不救人也不下毒", aliases: ["跳过女巫", "不救不毒", "跳过"] },
      { action_id: "view_status", label: "查看记录", desc: "查看已公开记录", aliases: ["查看状态", "状态", "查看局势"] },
    );
    return options;
  }
  if (phase === "day_vote") {
    return [
      ...selectable.map((item) => ({
        action_id: `vote:${item}`,
        label: `投票${item}`,
        desc: `白天投票淘汰 ${item}`,
        aliases: [`票${item}`, `投${item}`, `投给${item}`],
      })),
      { action_id: "abstain", label: "弃票", desc: "本轮放弃投票", aliases: ["不投票", "跳过投票"] },
      { action_id: "view_record", label: "查看记录", desc: "查看昨夜结果与投票历史", aliases: ["查看状态", "状态", "查看局势"] },
    ];
  }
  return [
    { action_id: "speak", label: "发言", desc: "参与白天讨论", aliases: ["说话", "讨论", "表态"] },
    { action_id: "begin_vote", label: "进入投票", desc: "结束讨论并进入投票", aliases: ["开始投票", "投票阶段", "结束讨论"] },
    { action_id: "view_record", label: "查看记录", desc: "查看公开死亡与投票记录", aliases: ["查看状态", "状态", "查看局势"] },
  ];
}

function ensureWerewolfNpcState(session: JsonRecord) {
  const hidden = asRecord(session.hidden_state);
  const publicState = asRecord(session.public_state);
  const aliveList = asArray<string>(publicState.alive_list);
  const playerName = scalarText(
    asArray<JsonRecord>(session.participants).find((item) => item.role_type === "player")?.role_name,
  ) || "用户";
  const suspicionMatrix = asRecord(hidden.npc_suspicion_matrix);
  const personality = asRecord(hidden.npc_personality_weight);
  aliveList
    .filter((name) => name && name !== playerName)
    .forEach((name) => {
      if (!personality[name]) {
        personality[name] = {
          logic: takeRng(session, 35, 80),
          aggressive: takeRng(session, 25, 75),
          trust_player: takeRng(session, -20, 20),
          lie_skill: takeRng(session, 10, 70),
        };
      }
      const npcMatrix = asRecord(suspicionMatrix[name]);
      aliveList
        .filter((target) => target && target !== name)
        .forEach((target) => {
          if (npcMatrix[target] === undefined) {
            npcMatrix[target] = takeRng(session, 15, 55);
          }
        });
      suspicionMatrix[name] = npcMatrix;
    });
  hidden.npc_suspicion_matrix = suspicionMatrix;
  hidden.npc_personality_weight = personality;
  session.hidden_state = hidden;
}

function buildWerewolfDiscussionNarration(session: JsonRecord, includePlayerLead: boolean): string {
  ensureWerewolfNpcState(session);
  const hidden = asRecord(session.hidden_state);
  const publicState = asRecord(session.public_state);
  const suspicionMatrix = asRecord(hidden.npc_suspicion_matrix);
  const personality = asRecord(hidden.npc_personality_weight);
  const playerName = scalarText(
    asArray<JsonRecord>(session.participants).find((item) => item.role_type === "player")?.role_name,
  ) || "用户";
  const aliveList = asArray<string>(publicState.alive_list);
  const npcNames = aliveList.filter((name) => name && name !== playerName);
  const snippets = npcNames.map((name) => {
    const matrix = asRecord(suspicionMatrix[name]);
    const weights = asRecord(personality[name]);
    const suspect = aliveList
      .filter((target) => target && target !== name)
      .sort((a, b) => Number(matrix[b] || 0) - Number(matrix[a] || 0))[0] || playerName;
    if (Number(weights.aggressive || 0) >= 65) {
      return `${name}率先拍桌，直指${suspect}昨夜反应最不对劲。`;
    }
    if (Number(weights.logic || 0) >= 65) {
      return `${name}冷静梳理线索后，认为${suspect}的行动逻辑最可疑。`;
    }
    return `${name}反复权衡后，还是把怀疑落在了${suspect}身上。`;
  });
  publicState.last_discussion_summary = snippets.join("");
  session.public_state = publicState;
  return [
    includePlayerLead ? "你先说出了自己的判断，火堆旁的气氛一下被点燃。" : "众人迅速围着昨夜的结果展开了讨论。",
    ...snippets,
    "一轮发言结束，现场准备进入投票。",
  ].filter(Boolean).join("");
}

function chooseWerewolfNpcVoteTarget(session: JsonRecord, voterName: string, candidates: string[], playerVote: string): string {
  ensureWerewolfNpcState(session);
  const hidden = asRecord(session.hidden_state);
  const suspicionMatrix = asRecord(hidden.npc_suspicion_matrix);
  const personality = asRecord(hidden.npc_personality_weight);
  const matrix = asRecord(suspicionMatrix[voterName]);
  const weights = asRecord(personality[voterName]);
  return candidates
    .map((candidate) => {
      let score = Number(matrix[candidate] || 0);
      if (candidate === playerVote) {
        score += Math.max(0, Number(weights.trust_player || 0));
      }
      score += takeRng(session, 0, 12);
      return { candidate, score };
    })
    .sort((a, b) => b.score - a.score)[0]?.candidate || candidates[0] || "";
}

function resolveWerewolfVoteRound(session: JsonRecord, playerVote: string): { votedOut: string; narration: string } {
  ensureWerewolfNpcState(session);
  const publicState = asRecord(session.public_state);
  const playerName = werewolfPlayerName(session);
  const aliveList = asArray<string>(publicState.alive_list).filter(Boolean);
  const playerAlive = aliveList.includes(playerName);
  const voteCount = new Map<string, number>();
  const voteDetails: string[] = [];
  const pushVote = (voter: string, target: string) => {
    if (!target) return;
    voteCount.set(target, Number(voteCount.get(target) || 0) + 1);
    voteDetails.push(`${voter} 投给了 ${target}`);
  };
  if (playerAlive && playerVote && playerVote !== "弃票") {
    pushVote(playerName, playerVote);
  } else if (playerAlive) {
    voteDetails.push(`${playerName} 选择弃票`);
  }
  aliveList
    .filter((name) => name !== playerName)
    .forEach((name) => {
      const target = chooseWerewolfNpcVoteTarget(
        session,
        name,
        aliveList.filter((item) => item !== name),
        playerVote,
      );
      pushVote(name, target);
    });
  const sorted = Array.from(voteCount.entries()).sort((a, b) => b[1] - a[1]);
  const topCount = Number(sorted[0]?.[1] || 0);
  const tied = sorted.filter((item) => item[1] === topCount).map((item) => item[0]);
  if (tied.length <= 1) {
    return {
      votedOut: tied[0] || "",
      narration: `众人完成投票：${voteDetails.join("，")}。`,
    };
  }
  const revoteCount = new Map<string, number>();
  const revoteDetails: string[] = [];
  const pushRevote = (voter: string, target: string) => {
    if (!target) return;
    revoteCount.set(target, Number(revoteCount.get(target) || 0) + 1);
    revoteDetails.push(`${voter} 在复投时投给了 ${target}`);
  };
  if (playerAlive && playerVote && tied.includes(playerVote)) {
    pushRevote(playerName, playerVote);
  }
  aliveList
    .filter((name) => name !== playerName)
    .forEach((name) => {
      const target = chooseWerewolfNpcVoteTarget(session, name, tied.filter((item) => item !== name), playerVote);
      pushRevote(name, target);
    });
  const revoteSorted = Array.from(revoteCount.entries()).sort((a, b) => b[1] - a[1]);
  const revoteTop = Number(revoteSorted[0]?.[1] || 0);
  const revoteTied = revoteSorted.filter((item) => item[1] === revoteTop).map((item) => item[0]);
  return {
    votedOut: revoteTied.length === 1 ? revoteTied[0] || "" : "",
    narration: `众人完成首轮投票：${voteDetails.join("，")}。由于 ${tied.join("、")} 平票，随后进行复投：${revoteDetails.join("，")}。`,
  };
}

function finalizeWerewolfVote(session: JsonRecord, votedOut: string): string {
  const publicState = asRecord(session.public_state);
  const noElimination = !scalarText(votedOut) || scalarText(votedOut) === "无人出局";
  const aliveList = noElimination
    ? asArray<string>(publicState.alive_list)
    : asArray<string>(publicState.alive_list).filter((item) => item !== votedOut);
  const eliminatedList = asArray<string>(publicState.eliminated_list);
  if (!noElimination) {
    eliminatedList.push(votedOut);
  }
  publicState.alive_list = aliveList;
  publicState.eliminated_list = eliminatedList;
  syncWerewolfParticipantsAlive(session);
  const history = asArray<any>(publicState.public_vote_history);
  history.push({ round: Number(session.round || 1), votedOut: scalarText(votedOut) || "无人出局" });
  publicState.public_vote_history = history.slice(-10);
  publicState.last_night_result = noElimination ? "本轮无人出局" : `白天投票淘汰：${votedOut}`;
  const victoryNarration = evaluateWerewolfVictory(session);
  if (victoryNarration) return victoryNarration;
  session.round = Number(session.round || 1) + 1;
  const nextRoundNarration = prepareWerewolfRound(session);
  return noElimination
    ? `两轮投票都未能形成结果，本轮无人出局。${nextRoundNarration}`
    : `${votedOut} 被票出局。${nextRoundNarration}`;
}

function werewolfStep(session: JsonRecord, actionId: string, ctx: MiniGameControllerInput): MiniGameStepResult {
  const phase = normalizePhase(session.phase, "day_discussion");
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const roleMap = asRecord(hidden.role_map);
  const playerName = scalarText(ctx?.world?.playerRole?.name) || "用户";
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const playerAlive = isWerewolfPlayerAlive(session);
  if (!Array.isArray(publicState.alive_list) || !publicState.alive_list.length) {
    publicState.alive_list = asArray<JsonRecord>(session.participants).filter((item) => item.alive !== false).map((item) => item.role_name);
  }
  if (actionId === "view_record" || actionId === "view_status") {
    const history = asArray<any>(publicState.public_vote_history)
      .map((item) => `第${item.round}轮：${item.votedOut}`)
      .join("；");
    const wolfRecNarration = `当前存活：${asArray<string>(publicState.alive_list).join("、")}。昨夜结果：${scalarText(publicState.last_night_result) || "暂无"}。公开记录：${history || "暂无"}。`;
    return {
      narration: wolfRecNarration,
      resultTags: ["view_record"],
      pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：查看记录", wolfRecNarration, false, narratorName, playerName),
    };
  }
  if (!playerAlive) {
    if (actionId === "spectate_continue") {
      if (phase === "day_vote") {
        const voteRound = resolveWerewolfVoteRound(session, "");
        const narration = `${voteRound.narration}${finalizeWerewolfVote(session, voteRound.votedOut)}`;
        const isWolfFinished = scalarText(session.status) === "finished";
        return withWerewolfFinishReward(session, { narration, resultTags: ["spectator_continue", "vote"], pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：旁观投票结算", narration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined) });
      }
      if (phase === "day_discussion") {
        session.phase = "day_vote";
        const wolfDiscNarration = `${buildWerewolfDiscussionNarration(session, false)}你已出局，本轮将以旁观身份观看投票结算。`;
        return {
          narration: wolfDiscNarration,
          resultTags: ["spectator_continue", "discussion"],
          pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：旁观讨论", wolfDiscNarration, false, narratorName, playerName),
        };
      }
      const specNarration = finishWerewolfNightAfterPlayerAction(session);
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, {
        narration: specNarration,
        resultTags: ["spectator_continue"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：旁观继续", specNarration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined),
      });
    }
    return { narration: "你已经出局，本局只能继续旁观或查看记录。", resultTags: ["spectator_blocked"] };
  }
  if (phase === "night_wolf") {
    if (actionId.startsWith("kill:")) {
      const target = actionId.slice(5);
      hidden.wolf_target = target;
      const wolfKillNarration = finishWerewolfNightAfterPlayerAction(session);
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, {
        narration: wolfKillNarration,
        resultTags: ["night_kill"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：狼人行动", wolfKillNarration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined),
      });
    }
    if (actionId === "skip_kill") {
      hidden.wolf_target = "";
      const wolfSkipNarration = finishWerewolfNightAfterPlayerAction(session);
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, {
        narration: wolfSkipNarration,
        resultTags: ["skip_kill"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：狼人跳过", wolfSkipNarration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined),
      });
    }
  }
  if (phase === "night_seer") {
    if (actionId.startsWith("check:")) {
      const target = actionId.slice(6);
      const targetRole = scalarText(roleMap[target]) || "村民";
      hidden.seer_last_check = target;
      hidden.seer_last_role = targetRole;
      const seerCheckNarration = `你查验了 ${target}，对方阵营为：${targetRole}。${finishWerewolfNightAfterPlayerAction(session)}`;
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, {
        narration: seerCheckNarration,
        resultTags: ["seer_check"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：预言家查验", seerCheckNarration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined),
      });
    }
    if (actionId === "skip_check") {
      const seerSkipNarration = finishWerewolfNightAfterPlayerAction(session);
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, {
        narration: seerSkipNarration,
        resultTags: ["skip_check"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：预言家跳过", seerSkipNarration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined),
      });
    }
  }
  if (phase === "night_witch") {
    if (actionId.startsWith("save:")) {
      const target = actionId.slice(5);
      if (Boolean(hidden.witch_save_used)) {
        return { narration: "你的解药已经在之前用掉了，本局不能再次救人。", resultTags: ["invalid"] };
      }
      hidden.saved_target = target;
      hidden.witch_save_used = true;
      const witchSaveNarration = finishWerewolfNightAfterPlayerAction(session);
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, {
        narration: witchSaveNarration,
        resultTags: ["witch_save"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：女巫救人", witchSaveNarration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined),
      });
    }
    if (actionId.startsWith("poison:")) {
      const target = actionId.slice(7);
      if (Boolean(hidden.witch_poison_used)) {
        return { narration: "你的毒药已经在之前用掉了，本局不能再次下毒。", resultTags: ["invalid"] };
      }
      hidden.poison_target = target;
      hidden.witch_poison_used = true;
      const witchPoisonNarration = finishWerewolfNightAfterPlayerAction(session);
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, {
        narration: witchPoisonNarration,
        resultTags: ["witch_poison"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：女巫下毒", witchPoisonNarration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined),
      });
    }
    if (actionId === "skip_witch") {
      const witchSkipNarration = finishWerewolfNightAfterPlayerAction(session);
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, {
        narration: witchSkipNarration,
        resultTags: ["skip_witch"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：女巫跳过", witchSkipNarration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined),
      });
    }
  }
  if (phase === "day_discussion") {
    if (actionId === "view_record") {
      const history = asArray<any>(publicState.public_vote_history)
        .map((item) => `第${item.round}轮：${item.votedOut}`)
        .join("；");
      const wolfDayRecNarration = `当前存活：${asArray<string>(publicState.alive_list).join("、")}。昨夜结果：${scalarText(publicState.last_night_result) || "暂无"}。公开记录：${history || "暂无"}。`;
      return {
        narration: wolfDayRecNarration,
        resultTags: ["view_record"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：查看记录", wolfDayRecNarration, false, narratorName, playerName),
      };
    }
    if (actionId === "begin_vote") {
      session.phase = "day_vote";
      const wolfBeginVoteNarration = `${buildWerewolfDiscussionNarration(session, false)}请选择你要票出的对象。`;
      return {
        narration: wolfBeginVoteNarration,
        resultTags: ["begin_vote"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：开始投票", wolfBeginVoteNarration, false, narratorName, playerName),
      };
    }
    if (actionId === "speak") {
      session.phase = "day_vote";
      const wolfSpeakNarration = `${buildWerewolfDiscussionNarration(session, true)}请选择你要票出的对象。`;
      return {
        narration: wolfSpeakNarration,
        resultTags: ["speak"],
        pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：发言后开始投票", wolfSpeakNarration, false, narratorName, playerName),
      };
    }
  }
  if (phase === "day_vote") {
    if (actionId.startsWith("vote:")) {
      const voteTarget = actionId.slice(5);
      const voteRound = resolveWerewolfVoteRound(session, voteTarget);
      const narration = `${voteRound.narration}${finalizeWerewolfVote(session, voteRound.votedOut)}`;
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, { narration, resultTags: ["vote"], pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：投票结算", narration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined) });
    }
    if (actionId === "abstain") {
      const voteRound = resolveWerewolfVoteRound(session, "弃票");
      const narration = `${voteRound.narration}${finalizeWerewolfVote(session, voteRound.votedOut)}`;
      const isWolfFinished = scalarText(session.status) === "finished";
      return withWerewolfFinishReward(session, { narration, resultTags: ["abstain"], pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：弃票结算", narration, isWolfFinished, narratorName, playerName, isWolfFinished ? "on_mini_game_finish" : undefined) });
    }
    if (actionId === "view_record") {
      const history = asArray<any>(publicState.public_vote_history)
        .map((item) => `第${item.round}轮：${item.votedOut}`)
        .join("；");
      const wolfVoteRecNarration = `当前公开投票记录：${history || "暂无"}。存活：${asArray<string>(publicState.alive_list).join("、")}。`;
      return { narration: wolfVoteRecNarration, resultTags: ["view_record"], pendingNarrativePlan: buildMiniGameNarrativePlan("狼人杀播报：查看投票记录", wolfVoteRecNarration, false, narratorName, playerName) };
    }
  }
  return { narration: "当前阶段无法执行该动作，请从合法动作里选择。", resultTags: ["invalid"] };
}

function fishingOptions(session: JsonRecord): MiniGameActionOption[] {
  const phase = normalizePhase(session.phase, "prepare");
  const publicState = asRecord(session.public_state);
  const mentors = uniqueTexts(asArray<string>(publicState.available_mentors));
  const mentorOptions = mentors.map((item) => ({
    action_id: `mentor:${item}`,
    label: item,
    desc: `选择${item}协助钓鱼`,
    aliases: [`选择${item}`, `${item}陪练`, `${item}协助`, `让${item}帮忙`, `请${item}帮忙`],
  }));
  if (phase === "prepare") {
    return [
      { action_id: "choose_mentor", label: "需要陪练", desc: "查看可选协助角色", aliases: ["需要陪练", "找陪练", "需要协助", "找人帮忙"] },
      { action_id: "no_mentor", label: "不需要陪练", desc: "独自钓鱼", aliases: ["不用陪练", "不需要陪练", "自己钓", "独自钓鱼"] },
      ...mentorOptions,
      { action_id: "cast", label: "抛竿", desc: "开始本次垂钓", aliases: ["开始钓鱼", "甩竿", "下钩"] },
      { action_id: "finish", label: "#退出结束", desc: "输入 #退出 结束当前钓鱼", aliases: ["收摊", "结束钓鱼", "离开水边"] },
    ];
  }
  if (phase === "waiting") {
    return [
      { action_id: "wait_more", label: "收杆看结果", desc: "立即查看这一竿有没有收获", aliases: ["收杆", "起竿", "看结果", "提上岸", "收线", "收鱼", "提鱼", "拉竿"] },
      { action_id: "finish", label: "#退出结束", desc: "输入 #退出 结束当前钓鱼", aliases: ["结束钓鱼", "离开水边"] },
    ];
  }
  return [
    { action_id: "cast", label: "继续钓鱼", desc: "继续下一轮垂钓", aliases: ["继续", "再来一竿", "继续抛竿", "抛竿", "甩竿", "下钩", "提上岸", "收线", "收鱼", "提鱼", "拉竿","刺鱼","扬竿", "飞鱼", "飞鱼上岸"] },
    { action_id: "finish", label: "#退出结束", desc: "输入 #退出 结束当前钓鱼", aliases: ["结束钓鱼", "离开水边"] },
  ];
}

function resolveFishingReward(session: JsonRecord): { kind: string; name: string; rarity: string; narrationType: string } {
  const fishPool = [
    { name: "鲫鱼", rarity: "普通" },
    { name: "青鱼", rarity: "普通" },
    { name: "银鲤", rarity: "普通" },
    { name: "灵纹鱼", rarity: "稀有" },
    { name: "古鳞鱼", rarity: "稀有" },
  ];
  const treasurePool = [
    { name: "旧铜箱", rarity: "稀有" },
    { name: "水灵石", rarity: "稀有" },
    { name: "漂流补给箱", rarity: "普通" },
    { name: "古旧金币", rarity: "普通" },
  ];
  const rewardTypeRoll = takeRng(session, 1, 100);
  if (rewardTypeRoll > 82) {
    const treasure = treasurePool[takeRng(session, 0, treasurePool.length - 1)];
    return {
      kind: "treasure",
      name: treasure.name,
      rarity: treasure.rarity,
      narrationType: "宝物",
    };
  }
  const fish = fishPool[takeRng(session, 0, fishPool.length - 1)];
  return {
    kind: "fish",
    name: fish.name,
    rarity: fish.rarity,
    narrationType: "鱼获",
  };
}

function resolveFishingRound(session: JsonRecord, siteName: string, ctx?: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const roll = Number(hidden.encounter_roll || takeRng(session, 1, 100));
  const fishingExpGain = Math.max(10, Number(publicState.exp_reward || 0));
  const currentMentor = () => {
    const mentor = scalarText(publicState.mentor);
    return mentor && mentor !== "无" ? mentor : "";
  };
  const mentor = currentMentor();
  session.phase = "result";
  if (roll <= 38) {
    publicState.current_status = "空竿";
    publicState.last_result = "这次空竿了";
    publicState.last_reward = "";
    hidden.target_fish_name = "";
    hidden.fish_rarity = "";
    hidden.reward_kind = "";
    return {
      narration: `你把鱼钩抛进 ${siteName}，片刻后水面恢复了平静，这一竿没有鱼也没有宝物。你可以继续钓鱼，或输入 #退出 结束当前钓鱼。`,
      resultTags: ["cast", "empty_hook"],
      memorySummary: "钓鱼空竿一次",
      mentorSpeech: mentor ? buildMentorMiniGameSpeechRequest(mentor, "fishing", siteName, "空竿了") : undefined,
    };
  }
  const reward = resolveFishingReward(session);
  hidden.target_fish_name = reward.name;
  hidden.fish_rarity = reward.rarity;
  hidden.reward_kind = reward.kind;
  publicState.current_status = reward.narrationType === "宝物" ? "钓到宝物" : "钓到鱼获";
  publicState.last_reward = reward.name;
  publicState.last_result = reward.narrationType === "宝物"
    ? `钓到宝物：${reward.name}，获得 ${fishingExpGain} 经验`
    : `钓到：${reward.name}，获得 ${fishingExpGain} 经验`;
  return {
    narration: reward.narrationType === "宝物"
      ? `你把鱼钩抛进 ${siteName}，水面猛地一晃，你顺势收杆，意外捞到了 ${reward.name}，已放入物品，并获得了 ${fishingExpGain} 经验。你可以继续钓鱼，或输入 #退出 结束当前钓鱼。`
      : `你把鱼钩抛进 ${siteName}，鱼漂一沉，你顺势收杆，钓到了 ${reward.name}，已放入物品，并获得了 ${fishingExpGain} 经验。你可以继续钓鱼，或输入 #退出 结束当前钓鱼。`,
    resultTags: ["cast", "success", reward.kind],
    rewardSummary: { loot: reward.name, exp: fishingExpGain },
    writeback: {
      inventoryAdd: [{ kind: reward.kind, name: reward.name, rarity: reward.rarity }],
      // 钓鱼奖励不仅要进入全局 inventory，也要同步进入参数卡物品栏。
      // 否则旁白会说“已放入物品”，但角色详情里的参数卡 items 仍然看不到收获。
      parameterCardItemAdd: [reward.name],
      playerParameterPatch: { exp: fishingExpGain },
      memoryAdd: [`钓鱼收获：${reward.name}`, `钓鱼获得经验：${fishingExpGain}`],
    },
    memorySummary: `钓鱼成功，收获 ${reward.name}`,
    mentorSpeech: mentor ? buildMentorMiniGameSpeechRequest(mentor, "fishing", siteName, `钓到 ${reward.name}`) : undefined,
  };
}

function fishingStep(session: JsonRecord, actionId: string, ctx: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(ctx?.world?.playerRole?.name) || "用户";
  const currentPhase = normalizePhase(session.phase, "prepare");
  const siteName = scalarText(publicState.site_name) || "水面";
  const mentors = uniqueTexts(asArray<string>(publicState.available_mentors));
  // 处理陪练选择
  if (currentPhase === "prepare") {
    if (actionId === "choose_mentor") {
      const mentorList = mentors.length > 0 ? `可选陪练：${mentors.join("、")}。` : "当前没有可选陪练。";
      return {
        narration: `${mentorList}直接输入陪练角色名字选择协助，或输入"不需要陪练"独自开始。`,
        resultTags: ["choose_mentor"],
      };
    }
    if (actionId === "no_mentor") {
      publicState.mentor = "无";
      return {
        narration: `你决定独自钓鱼。准备好了就输入"抛竿"开始吧。`,
        resultTags: ["no_mentor"],
      };
    }
    if (actionId.startsWith("mentor:")) {
      const mentorName = actionId.replace("mentor:", "");
      publicState.mentor = mentorName;
      return {
        narration: `你邀请了 ${mentorName} 协助钓鱼。准备好了就输入"抛竿"开始吧。`,
        resultTags: ["mentor_selected", `mentor:${mentorName}`],
      };
    }
  }
  if (actionId === "finish") {
    session.status = "finished";
    session.phase = "settling";
    session.result = scalarText(publicState.last_reward) ? "completed" : "cancelled";
    session.finish_reason = "用户结束钓鱼";
    publicState.current_status = "已结束";
    const fishFinNarration = scalarText(publicState.last_reward)
      ? `你收起鱼竿，带着 ${scalarText(publicState.last_reward)} 结束了这次钓鱼。`
      : "你收起鱼竿，结束了这次钓鱼。";
    return {
      narration: fishFinNarration,
      resultTags: ["finish"],
      rewardSummary: scalarText(publicState.last_reward) ? { loot: scalarText(publicState.last_reward) } : {},
      memorySummary: scalarText(publicState.last_reward)
        ? `钓鱼结束，最近收获 ${scalarText(publicState.last_reward)}`
        : "钓鱼提前结束",
      pendingNarrativePlan: buildMiniGameNarrativePlan("钓鱼结算：结束钓鱼", fishFinNarration, true, narratorName, playerName, "on_mini_game_finish"),
    };
  }
  if (currentPhase === "prepare" || currentPhase === "result") {
    if (actionId === "cast") {
      if (currentPhase === "result") {
        session.round = Number(session.round || 1) + 1;
      }
      publicState.last_result = "";
      publicState.last_reward = "";
      publicState.exp_reward = resolveFishingExpGain(Math.max(1, Number(publicState.user_level || 1)), session);
      hidden.encounter_roll = takeRng(session, 1, 100);
      const fishRound = resolveFishingRound(session, siteName, ctx);
      return { ...fishRound, pendingNarrativePlan: fishRound.pendingNarrativePlan || buildMiniGameNarrativePlan("钓鱼播报", fishRound.narration || "", false, narratorName, playerName) };
    }
  }
  if (currentPhase === "waiting") {
    if (actionId === "wait_more" || actionId === "cast") {
      const fishRound = resolveFishingRound(session, siteName, ctx);
      return { ...fishRound, pendingNarrativePlan: fishRound.pendingNarrativePlan || buildMiniGameNarrativePlan("钓鱼播报", fishRound.narration || "", false, narratorName, playerName) };
    }
  }
  return { narration: "当前阶段无法执行该动作。", resultTags: ["invalid"] };
}

function cultivationOptions(session?: JsonRecord): MiniGameActionOption[] {
  const publicState = asRecord(session?.public_state);
  const targets = uniqueTexts(asArray<string>(publicState.available_practices));
  const mentors = uniqueTexts(asArray<string>(publicState.available_mentors));
  const targetOptions = targets.map((item) => ({
    action_id: `train:${item}`,
    label: item,
    desc: `修炼${item}`,
    aliases: buildPracticeTargetAliases(item).flatMap((alias) => [`修炼${alias}`, `运行${alias}`, `练${alias}`, alias]),
  }));
  const mentorOptions = mentors.map((item) => ({
    action_id: `mentor:${item}`,
    label: item,
    desc: `选择${item}作为陪练或指导`,
    aliases: [`选择${item}`, `${item}陪练`, `让${item}指导`, `请${item}指导`],
  }));
  return [
    ...targetOptions,
    { action_id: "choose_mentor", label: "需要陪练", desc: "查看可选陪练角色", aliases: ["需要陪练", "找陪练", "有人指导吗", "让人指导"] },
    { action_id: "no_mentor", label: "不需要陪练", desc: "独自修炼", aliases: ["不用陪练", "不需要陪练", "自己修炼", "独自修炼"] },
    ...mentorOptions,
    { action_id: "breathe", label: "吐纳", desc: "修炼基础功法并积攒灵气", aliases: ["吸收灵气", "运转灵气"] },
    { action_id: "visualize", label: "观想", desc: "修炼基础冥想并提升感悟", aliases: ["冥想", "参悟"] },
    { action_id: "steady", label: "稳息", desc: "修炼基础体术并稳定心神", aliases: ["稳固气息", "稳住心神"] },
    { action_id: "breakthrough", label: "冲关", desc: "尝试突破当前瓶颈", aliases: ["突破", "尝试突破"] },
    { action_id: "finish", label: "收功", desc: "安全结束本轮修炼", aliases: ["结束修炼", "停下修炼"] },
  ];
}

function cultivationStep(session: JsonRecord, actionId: string, ctx: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(ctx?.world?.playerRole?.name) || "用户";
  const currentTarget = () => scalarText(publicState.current_method) || scalarText(asArray<string>(publicState.available_practices)[0]) || "基础功法";
  const practiceKind = (target: string) => (asArray<string>(publicState.available_skills).includes(target) ? "skill" : "method");
  const currentMentor = () => {
    const mentor = scalarText(publicState.mentor);
    return mentor && mentor !== "无" ? mentor : "";
  };
  const findMentionedPracticeTarget = (text: string): string => {
    const source = normalizeInlineText(text);
    return asArray<string>(publicState.available_practices)
      .find((item) => buildPracticeTargetAliases(item).some((alias) => source.includes(alias)))
      || "";
  };
  const buildPracticeReward = (target: string, expGain: number, kind: string) => ({
    playerParameterPatch: { exp: expGain },
    cultivationPracticePatch: { target, kind, expGain },
    playerAttributePatch: { cultivationExp: expGain },
    memoryAdd: [`修炼${target}获得经验：${expGain}`],
  });
  const trainTarget = (targetInput: string, narrationPrefix: string, resultTag: string): MiniGameStepResult => {
    const target = scalarText(targetInput) || currentTarget();
    const kind = practiceKind(target);
    const expGain = resolveCultivationExpGain(Number(publicState.user_level || 1), session);
    const practiceProgress = asRecord(publicState.practice_progress);
    const currentProgress = asRecord(practiceProgress[target]);
    let practiceLevel = Math.max(1, Number(currentProgress.level || 1));
    let practiceExp = Math.max(0, Number(currentProgress.exp || 0)) + expGain;
    let levelUps = 0;
    while (practiceExp >= practiceLevel * 50) {
      practiceExp -= practiceLevel * 50;
      practiceLevel += 1;
      levelUps += 1;
    }
    practiceProgress[target] = { kind, level: practiceLevel, exp: practiceExp };
    publicState.current_method = target;
    publicState.last_reward = `${target}经验+${expGain}`;
    publicState.practice_progress = practiceProgress;
    session.phase = "gather_qi";
    session.round = Number(session.round || 1) + 1;
    const levelText = levelUps > 0
      ? `${target}提升到lv${practiceLevel}`
      : `${target}等级暂未变化`;
    const narration = `${narrationPrefix}经验+${expGain}，${levelText}。`;
    const mentor = currentMentor();
    return {
      narration,
      mentorSpeech: buildMentorMiniGameSpeechRequest(mentor, "cultivation", target, narration),
      resultTags: [resultTag, "practice_reward"],
      rewardSummary: { exp: expGain, practice: target, practiceLevel, levelUps },
      writeback: buildPracticeReward(target, expGain, kind),
      memorySummary: `修炼${target}获得经验 ${expGain}`,
      pendingNarrativePlan: buildMiniGameNarrativePlan(`修炼播报：${narration}`, narration, false, narratorName, playerName),
    };
  };
  const add = (field: string, delta: number, min = 0, max = 100) => {
    publicState[field] = clamp(Number(publicState[field] || 0) + delta, min, max);
  };
  const addHidden = (field: string, delta: number, min = 0, max = 100) => {
    hidden[field] = clamp(Number(hidden[field] || 0) + delta, min, max);
  };
  if (actionId.startsWith("train:")) {
    const target = scalarText(actionId.slice("train:".length));
    return trainTarget(target, `你开始运转${target}。`, "train");
  }
  if (actionId.startsWith("mentor:")) {
    const mentor = scalarText(actionId.slice("mentor:".length));
    publicState.mentor = mentor;
    publicState.last_result = `${mentor}将为本轮修炼提供指导。`;
    const explicitTarget = findMentionedPracticeTarget(ctx.playerMessage);
    const target = explicitTarget || currentTarget();
    return trainTarget(target, `${mentor}为你护法，你开始运转${target}。`, "mentor_train");
  }
  if (actionId === "choose_mentor") {
    const mentors = asArray<string>(publicState.available_mentors);
    const narration = mentors.length
      ? `可以选择这些角色陪练或指导：${mentors.join("、")}。如果不需要陪练，直接说"不需要陪练"。`
      : "当前没有可选陪练角色。你可以直接选择基础功法、基础体术或基础冥想开始修炼。";
    return {
      narration,
      resultTags: ["mentor_prompt"],
      pendingNarrativePlan: buildMiniGameNarrativePlan("修炼：提示选择陪练角色", narration, false, narratorName, playerName),
    };
  }
  if (actionId === "no_mentor") {
    publicState.mentor = "无";
    const narration = `本轮独自修炼。请选择修炼目标：${asArray<string>(publicState.available_practices).join("、") || "基础功法、基础体术、基础冥想"}。`;
    return {
      narration,
      resultTags: ["mentor_skipped"],
      pendingNarrativePlan: buildMiniGameNarrativePlan("修炼：选择独自修炼", narration, false, narratorName, playerName),
    };
  }
  if (actionId === "breathe") {
    add("qi", 18); add("fatigue", 8); addHidden("deviation_risk", 4);
    return trainTarget("基础功法", `你沉心吐纳，体内灵气逐渐汇聚。当前灵气 ${publicState.qi}。`, "breathe");
  }
  if (actionId === "visualize") {
    add("insight", 15); add("fatigue", 6); addHidden("deviation_risk", 3);
    return trainTarget("基础冥想", `你凝神观想，灵识澄澈了几分。感悟提升至 ${publicState.insight}。`, "visualize");
  }
  if (actionId === "steady") {
    add("stability", 18); addHidden("deviation_risk", -12);
    return trainTarget("基础体术", `你收束气息，心境重新稳定。稳定度上升到 ${publicState.stability}。`, "steady");
  }
  // 消耗品/丹药/药物：统一由 AI 解析器根据物品栏和输入决定消耗数量
  if (actionId.startsWith("consume:")) {
    const consumeTarget = scalarText(actionId.slice("consume:".length));
    return handleConsumable(session, consumeTarget, ctx);
  }
  if (actionId === "breakthrough") {
    const qi = Number(publicState.qi || 0);
    const insight = Number(publicState.insight || 0);
    const stability = Number(publicState.stability || 0);
    const fatigue = Number(publicState.fatigue || 0);
    if (fatigue > 70) addHidden("deviation_risk", 15);
    if (qi >= 60 && insight >= 40 && stability >= 50) {
      const gain = takeRng(session, 25, 45);
      add("breakthrough_progress", gain);
      addHidden("deviation_risk", stability < 60 ? 12 : 6);
      session.round = Number(session.round || 1) + 1;
      if (Number(publicState.breakthrough_progress || 0) >= 100 && Number(hidden.deviation_risk || 0) < 60) {
        session.status = "finished";
        session.phase = "settling";
        session.result = "success";
        session.finish_reason = "突破成功";
        const btNarration = "你抓住了突破契机，经脉顺畅贯通，这次修炼突破成功，并在破境时获得了一层新的感悟。";
        return {
          narration: btNarration,
          resultTags: ["success", "breakthrough"],
          rewardSummary: { exp: 60, realmProgress: 1, insight: 20 },
          writeback: {
            // 修炼小游戏原本只累计 resources 里的修炼经验，主参数卡经验值不会跟着涨。
            // 这里同步写回 exp，保证成长条件、角色详情和旁白文案使用同一套经验数据。
            playerParameterPatch: { exp: 60 },
            playerAttributePatch: { cultivationExp: 60, realmProgress: 1, cultivationInsight: 20 },
            flagsPatch: { cultivation_breakthrough: true, cultivation_insight_awake: true },
            memoryAdd: ["修炼突破成功", "修炼时获得新感悟"],
          },
          memorySummary: "本次修炼突破成功",
          pendingNarrativePlan: buildMiniGameNarrativePlan("修炼结算：突破成功", btNarration, true, narratorName, playerName, "on_mini_game_finish"),
        };
      }
      return { narration: `你强行冲关，突破进度推进到了 ${publicState.breakthrough_progress}。`, resultTags: ["breakthrough"], pendingNarrativePlan: buildMiniGameNarrativePlan("修炼播报：冲关中", `突破进度推进到了 ${publicState.breakthrough_progress}`, false, narratorName, playerName) };
    }
    addHidden("deviation_risk", 20);
    add("stability", -10);
    add("fatigue", 10);
    session.round = Number(session.round || 1) + 1;
    if (Number(hidden.deviation_risk || 0) >= 100) {
      session.status = "finished";
      session.phase = "settling";
      session.result = "failed";
      session.finish_reason = "走火入魔";
      const devNarration = "你在条件不足时强行冲关，气息紊乱，修炼以失败告终。";
      return {
        narration: devNarration,
        resultTags: ["failed", "deviation"],
        writeback: { playerAttributePatch: { fatigue: 25 }, flagsPatch: { cultivation_debuff: true }, memoryAdd: ["修炼冲关失败"] },
        memorySummary: "修炼冲关失败",
        pendingNarrativePlan: buildMiniGameNarrativePlan("修炼结算：走火入魔", devNarration, true, narratorName, playerName, "on_mini_game_finish"),
      };
    }
    return { narration: "这次冲关准备仍然不足，你感到经脉微微刺痛，只能暂时压住反噬。", resultTags: ["risky_breakthrough"], pendingNarrativePlan: buildMiniGameNarrativePlan("修炼播报：冲关风险", "冲关准备不足，经脉刺痛", false, narratorName, playerName) };
  }
  if (actionId === "finish") {
    const expGain = Math.max(10, Math.floor(Number(publicState.breakthrough_progress || 0) / 4));
    const insightGain = Math.max(6, Math.floor(Number(publicState.insight || 0) / 5));
    session.status = "finished";
    session.phase = "settling";
    session.result = "partial";
    session.finish_reason = "安全收功";
    const finNarration = "你选择稳妥收功，把本轮修炼成果沉淀下来，也顺势理清了几分修行感悟。";
    return {
      narration: finNarration,
      resultTags: ["finish"],
      rewardSummary: { exp: expGain, insight: insightGain },
      writeback: {
        playerParameterPatch: { exp: expGain },
        playerAttributePatch: { cultivationExp: expGain, cultivationInsight: insightGain },
        memoryAdd: ["一次稳妥收功的修炼", "修炼收功后整理出新的感悟"],
      },
      memorySummary: "本次修炼平稳收功",
      pendingNarrativePlan: buildMiniGameNarrativePlan("修炼结算：安全收功", finNarration, true, narratorName, playerName, "on_mini_game_finish"),
    };
  }
  return { narration: "当前无法执行该动作。", resultTags: ["invalid"] };
}

function researchOptions(session?: JsonRecord): MiniGameActionOption[] {
  const phase = normalizePhase(session?.phase, "await_input");
  if (["await_input", "result", "settling"].includes(phase)) {
    return [];
  }
  return [];
}

function researchStep(session: JsonRecord, actionId: string): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const complexity = clamp(Number(publicState.complexity || 2), 1, 5);
  const add = (field: string, delta: number, min = 0, max = 120) => {
    publicState[field] = clamp(Number(publicState[field] || 0) + delta, min, max);
  };
  if (actionId === "theory") add("theory_progress", 20);
  else if (actionId === "sample") add("theory_progress", 15);
  else if (actionId === "prototype") { add("prototype_progress", 25); add("stability_score", -10); }
  else if (actionId === "debug") add("stability_score", 20);
  else if (actionId === "ask_partner") { add("theory_progress", 10); hidden.inspiration_roll = clamp(Number(hidden.inspiration_roll || 0) + 15, 0, 100); }
  else if (actionId === "force_iter") { add("prototype_progress", 35); add("stability_score", -20); }
  else if (actionId === "finalize") {
    const theoryNeed = 60 + complexity * 10;
    const prototypeNeed = 50 + complexity * 10;
    if (Number(publicState.theory_progress || 0) >= theoryNeed && Number(publicState.prototype_progress || 0) >= prototypeNeed && Number(publicState.stability_score || 0) >= 40) {
      session.status = "finished";
      session.phase = "settling";
      session.result = "success";
      session.finish_reason = "研发成功";
      const skillName = scalarText(publicState.target_skill_name) || "新技能蓝图";
      return {
        narration: `你整理完最后一版蓝图，${skillName} 研发成功。`,
        resultTags: ["success"],
        rewardSummary: { unlock: skillName },
        writeback: {
          parameterCardSkillAdd: [skillName],
          flagsPatch: { [`skill_unlock_${skillName}`]: true },
          memoryAdd: [`研发完成：${skillName}`],
        },
        memorySummary: `研发技能成功：${skillName}`,
      };
    }
    return { narration: "当前理论、原型或稳定性还不达标，暂时无法定稿。", resultTags: ["invalid"] };
  } else return { narration: "当前无法执行该动作。", resultTags: ["invalid"] };

  publicState.turn_left = clamp(Number(publicState.turn_left || 6) - 1, 0, 10);
  session.round = Number(session.round || 1) + 1;
  if (Number(publicState.turn_left || 0) <= 0) {
    session.status = "finished";
    session.phase = "settling";
    session.result = Number(publicState.prototype_progress || 0) >= 40 ? "partial" : "failed";
    session.finish_reason = "研发轮次耗尽";
    return {
      narration: session.result === "partial" ? "研发时限到了，你保留下了一份可继续完善的技能碎片。" : "研发时限耗尽，只留下了一些失败笔记。",
      resultTags: [session.result],
      writeback: session.result === "partial" ? { memoryAdd: ["保留了一份技能碎片"], flagsPatch: { skill_fragment_saved: true } } : { memoryAdd: ["一次失败的技能研发尝试"] },
      memorySummary: session.result === "partial" ? "研发半成功，得到技能碎片" : "研发失败，仅留下笔记",
    };
  }
  return { narration: `研发继续推进。理论 ${publicState.theory_progress}，原型 ${publicState.prototype_progress}，稳定 ${publicState.stability_score}。`, resultTags: [actionId] };
}

function alchemyOptions(session?: JsonRecord): MiniGameActionOption[] {
  const phase = normalizePhase(session?.phase, "await_input");
  if (["await_input", "result", "settling"].includes(phase)) {
    return [];
  }
  return [];
}

function alchemyStep(session: JsonRecord, actionId: string, ctx: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(ctx?.world?.playerRole?.name) || "用户";
  const add = (field: string, delta: number, min = 0, max = 120) => {
    publicState[field] = clamp(Number(publicState[field] || 0) + delta, min, max);
  };
  if (actionId === "heat_up") add("heat", 15);
  else if (actionId === "cool_down") add("heat", -15);
  else if (actionId === "add_herb") {
    const orderOk = takeRng(session, 1, 100) >= 35;
    if (orderOk) add("fusion", 20); else add("toxicity", 15);
  }
  else if (actionId === "stir") { add("fusion", 10); add("stability", 5); }
  else if (actionId === "steady_furnace") { add("stability", 15); add("heat", -5); }
  else if (actionId === "purify") { add("purity", 15); add("fusion", -5); }
  else if (actionId === "condense") {
    const quality = Number(publicState.purity || 0) * 0.35 + Number(publicState.fusion || 0) * 0.35 + Number(publicState.stability || 0) * 0.2 - Number(publicState.toxicity || 0) * 0.2 + 10;
    session.status = "finished";
    session.phase = "settling";
    session.result = quality >= 70 ? "success" : quality >= 45 ? "partial" : "failed";
    session.finish_reason = session.result === "success" ? "成功成丹" : session.result === "partial" ? "勉强成丹" : "炼制失败";
    const pillName = quality >= 85 ? "上品丹药" : quality >= 70 ? "成品丹药" : quality >= 45 ? "残次丹药" : "报废药液";
    const alchCondNarration = session.result === "failed" ? "你尝试凝丹，但药液失稳，最终炼制失败。" : `炉火渐稳，最终凝出了一枚 ${pillName}。`;
    return {
      narration: alchCondNarration,
      resultTags: [session.result],
      rewardSummary: session.result === "failed" ? {} : { item: pillName },
      writeback: session.result === "failed"
        ? { memoryAdd: ["一次失败的炼药尝试"] }
        : {
          inventoryAdd: [{ kind: "pill", name: pillName }],
          parameterCardItemAdd: [pillName],
          memoryAdd: [`炼制获得：${pillName}`],
        },
      memorySummary: session.result === "failed" ? "炼药失败" : `炼药完成：${pillName}`,
      pendingNarrativePlan: buildMiniGameNarrativePlan("炼药结算：凝丹", alchCondNarration, true, narratorName, playerName, "on_mini_game_finish"),
    };
  } else return { narration: "当前无法执行该动作。", resultTags: ["invalid"] };

  if (Number(publicState.heat || 0) - Number(hidden.target_heat || 65) > 20) {
    add("stability", -10);
    add("toxicity", 10);
  }
  if (Number(publicState.toxicity || 0) >= 100 || Number(publicState.stability || 0) <= 0) {
    session.status = "finished";
    session.phase = "settling";
    session.result = "failed";
    session.finish_reason = Number(publicState.toxicity || 0) >= 100 ? "炸炉失败" : "药液报废";
    const alchFailNarration = "炉火与药性彻底失控，本轮炼药失败。";
    return { narration: alchFailNarration, resultTags: ["failed"], memorySummary: "炼药失败", pendingNarrativePlan: buildMiniGameNarrativePlan("炼药结算：炼药失败", alchFailNarration, true, narratorName, playerName, "on_mini_game_finish") };
  }
  session.round = Number(session.round || 1) + 1;
  const alchProgressNarration = `火候 ${publicState.heat}，纯度 ${publicState.purity}，融合 ${publicState.fusion}，毒性 ${publicState.toxicity}。`;
  return { narration: alchProgressNarration, resultTags: [actionId], pendingNarrativePlan: buildMiniGameNarrativePlan("炼药播报", alchProgressNarration, false, narratorName, playerName) };
}

function miningOptions(session?: JsonRecord): MiniGameActionOption[] {
  const publicState = asRecord(session?.public_state);
  const mentorOptions = uniqueTexts(asArray<string>(publicState.available_mentors)).map((item) => ({
    action_id: `mentor:${item}`,
    label: item,
    desc: `选择${item}协助挖矿`,
    aliases: [`选择${item}`, `${item}陪练`, `${item}协助`, `让${item}帮忙`, `请${item}帮忙`],
  }));
  return [
    { action_id: "choose_mentor", label: "需要陪练", desc: "查看可选协助角色", aliases: ["需要陪练", "找陪练", "需要协助", "找人帮忙"] },
    { action_id: "no_mentor", label: "不需要陪练", desc: "独自挖矿", aliases: ["不用陪练", "不需要陪练", "自己挖", "独自挖矿"] },
    ...mentorOptions,
    { action_id: "change_mineral", label: "改矿品", desc: "切换目标矿物", aliases: ["改矿", "换矿物", "改挖", "改挖铁矿", "改挖金矿", "改挖灵石", "改挖煤矿", "改挖宝石", "改挖植物", "改挖药草", "改挖化石", "改挖宝箱"] },
    { action_id: "survey", label: "勘探", desc: "寻找矿脉弱点", aliases: ["探矿", "查看矿脉"] },
    { action_id: "excavate", label: "开采", desc: "稳定开采矿脉", aliases: ["挖矿", "挖掘"] },
    { action_id: "careful_excavate", label: "精挖", desc: "提高稀有掉率", aliases: ["精细开采", "慢慢挖"] },
    { action_id: "support", label: "支护", desc: "降低坍塌风险", aliases: ["加固", "支撑矿道"] },
    { action_id: "clear", label: "清障", desc: "减轻负重或整理矿道", aliases: ["清理障碍", "整理矿道"] },
    { action_id: "rest", label: "休息", desc: "恢复体力", aliases: ["休整", "恢复体力"] },
    { action_id: "leave", label: "撤离", desc: "带着收益离开", aliases: ["离开矿洞", "带矿离开"] },
  ];
}

/**
 * 结算挖矿产物，基础产物永远是目标矿物，稀有掉落按风险积累和随机值触发。
 *
 * 用途：
 * - 文档要求“挖矿后获得目标矿物，偶尔会挖出各种宝物”；
 * - 这里把目标矿物和稀有宝物统一转成参数卡/背包可写回的物品名。
 */
function resolveMiningRewards(session: JsonRecord, oreAmount: number): { itemNames: string[]; inventoryAdd: JsonRecord[]; rareItem: string } {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const targetOre = scalarText(publicState.target_mineral) || scalarText(publicState.mine_name) || "矿石";
  const oreItemName = `${targetOre}×${Math.max(1, Math.floor(oreAmount))}`;
  const rarePool = ["灵晶碎片", "古旧矿镐", "伴生火髓", "强化石", "低阶矿脉宝箱"];
  const rareScore = Number(hidden.rare_drop_roll || 0) + takeRng(session, 1, 100);
  const rareItem = rareScore >= 110 ? rarePool[takeRng(session, 0, rarePool.length - 1)] || "强化石" : "";
  const itemNames = rareItem ? [oreItemName, rareItem] : [oreItemName];
  return {
    itemNames,
    inventoryAdd: [
      { kind: "ore", name: targetOre, amount: Math.max(1, Math.floor(oreAmount)) },
      ...(rareItem ? [{ kind: "treasure", name: rareItem, amount: 1 }] : []),
    ],
    rareItem,
  };
}

/**
 * 构建小游戏通用的 pendingNarrativePlan，让播报走编排→发言→语音流程。
 * 所有小游戏 step 函数都应使用此辅助函数，确保播报流程统一。
 *
 * @param motiveText 编排动机描述
 * @param presetContent 预设内容（作为旁白播报的参考）
 * @param isFinished 小游戏是否已结束
 * @param narratorName 旁白角色名
 * @param playerName 用户角色名
 * @param eventType 事件类型，进行中为 "on_mini_game"，结束为 "on_mini_game_finish"
 */
function buildMiniGameNarrativePlan(
  motiveText: string,
  presetContent: string,
  isFinished: boolean,
  narratorName: string,
  playerName: string,
  eventType: string = "on_mini_game",
  rewardSummary?: { ore?: number; rare?: string } | null,
  itemNames?: string[] | null,
  writeback?: JsonRecord | null,
  nextPlan?: any | null,
  roleName?: string,
  roleTypeName?: string,
) {
  return {
    role: roleName || narratorName,
    roleType: roleTypeName || "narrator",
    motive: motiveText,
    presetContent,
    awaitUser: true,
    nextRole: playerName,
    nextRoleType: "player",
    source: "rule",
    eventType,
    eventAdjustMode: "keep",
    eventStatus: isFinished ? "finished" as const : "active" as const,
    nextNarrativePlan: nextPlan || null,
    // 奖励信息，供前端展示奖励面板
    rewardSummary: rewardSummary || null,
    itemNames: itemNames || null,
    writeback: writeback || null,
  };
}

/**
 * 如果 stepMessages 里有陪练角色台词，把它包装成 nextNarrativePlan，
 * 让陪练也走完整的编排 -> streamlines -> streamvoice 语音链路。
 */
function buildPendingPlanWithMentorSpeech(
  pendingPlan: MiniGameStepResult["pendingNarrativePlan"] | undefined,
  stepMessages: MiniGameStepResult["messages"] | undefined,
  narratorName: string,
  playerName: string,
): MiniGameStepResult["pendingNarrativePlan"] | undefined {
  if (!pendingPlan) return pendingPlan;
  if (!stepMessages || stepMessages.length <= 1) return pendingPlan;
  const mentorMessage = stepMessages.find((m) => m.roleType !== "narrator");
  if (!mentorMessage) return pendingPlan;
  return {
    ...pendingPlan,
    nextNarrativePlan: buildMiniGameNarrativePlan(
      `小游戏角色台词：${mentorMessage.role}`,
      mentorMessage.content,
      false,
      narratorName,
      playerName,
      "on_mini_game",
      null,
      null,
      null,
      undefined,
      mentorMessage.role,
      mentorMessage.roleType,
    ) as any,
  };
}

function miningStep(session: JsonRecord, actionId: string, ctx: MiniGameControllerInput): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(ctx?.world?.playerRole?.name) || "用户";
  const currentMentor = () => {
    const mentor = scalarText(publicState.mentor);
    return mentor && mentor !== "无" ? mentor : "";
  };
  const withMentorMessages = (step: MiniGameStepResult): MiniGameStepResult => ({
    ...step,
    mentorSpeech: buildMentorMiniGameSpeechRequest(
      currentMentor(),
      "mining",
      scalarText(publicState.target_mineral) || "当前矿物",
      step.narration || "",
    ),
  });
  const add = (field: string, delta: number, min = 0, max = 160) => {
    publicState[field] = clamp(Number(publicState[field] || 0) + delta, min, max);
  };
  // 选择陪练角色
  if (actionId.startsWith("mentor:")) {
    const mentor = scalarText(actionId.slice("mentor:".length));
    publicState.mentor = mentor;
    const narration = `${mentor}已准备协助你挖矿。你可以继续输入"勘探""开采""精挖""支护"或"撤离"。`;
    return withMentorMessages({
      narration,
      mentorSpeech: buildMentorMiniGameSpeechRequest(mentor, "mining", scalarText(publicState.target_mineral) || "当前矿物", narration),
      resultTags: ["mentor_selected"],
      // 选择陪练后走编排通道，生成旁白台词
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        `挖矿：${mentor}加入协助`,
        narration,
        false,
        narratorName,
        playerName,
      ),
    });
  }
  if (actionId === "choose_mentor") {
    const mentors = asArray<string>(publicState.available_mentors);
    const narration = mentors.length
      ? `可以选择这些角色协助挖矿：${mentors.join("、")}。如果不需要协助，直接说"不需要陪练"。`
      : "当前没有可选协助角色。你可以直接输入\"勘探\"\"开采\"或\"撤离\"。";
    return {
      narration,
      resultTags: ["mentor_prompt"],
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        "挖矿：提示选择陪练角色",
        narration,
        false,
        narratorName,
        playerName,
      ),
    };
  }
  if (actionId === "no_mentor") {
    publicState.mentor = "无";
    const narration = "本轮独自挖矿。你可以输入\"勘探\"\"开采\"\"精挖\"\"支护\"或\"撤离\"。";
    return withMentorMessages({
      narration,
      resultTags: ["mentor_skipped"],
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        "挖矿：选择独自挖矿",
        narration,
        false,
        narratorName,
        playerName,
      ),
    });
  }
  // 改矿品
  // actionId 可能是 "change_mineral:金矿"（AI 解析出的目标矿物编进 actionId，参照 battle 的 attack:目标id 模式），
  // 也可能是纯 "change_mineral"（精确规则命中），此时再从玩家原文兜底解析。
  if (actionId.startsWith("change_mineral")) {
    const KNOWN_MINERALS = [
      "铁矿", "金矿", "铜矿", "银矿", "煤矿",
      "灵石", "宝石", "水晶", "玉石",
      "植物", "药草", "化石", "宝箱", "技能书",
    ];
    const normalizeMineral = (text: string): string => {
      const cleaned = String(text || "").trim();
      if (!cleaned) return "";
      const hit = KNOWN_MINERALS.find((m) => cleaned.includes(m));
      if (hit) return hit;
      // 单字别名兜底（铁 -> 铁矿）
      const singleAlias: Record<string, string> = { "铁": "铁矿", "金": "金矿", "铜": "铜矿", "银": "银矿", "煤": "煤矿" };
      const hitSingle = Object.keys(singleAlias).find((k) => cleaned.includes(k));
      return hitSingle ? singleAlias[hitSingle] : "";
    };
    // 1) 优先用 AI 编进 actionId 的目标名（change_mineral:金矿）
    const fromAi = normalizeMineral(actionId.slice("change_mineral:".length));
    let newMineral = fromAi;
    // 2) AI 没给时，从玩家原文兜底（剥掉命令前缀再匹配）
    if (!newMineral) {
      const cleaned = scalarText(ctx.playerMessage)
        .replace(/^#?(改矿品|改矿|换矿|切矿)/, "")
        .replace(/(?:改挖?|挖|采)/g, "")
        .trim();
      newMineral = normalizeMineral(cleaned);
    }
    if (!newMineral) {
      const narration = `当前支持改挖：${KNOWN_MINERALS.join("、")}。请重新输入目标矿物。`;
      return withMentorMessages({
        narration,
        resultTags: ["change_mineral_failed"],
        pendingNarrativePlan: buildMiniGameNarrativePlan(
          "挖矿：改矿品失败",
          narration,
          false,
          narratorName,
          playerName,
        ),
      });
    }
    publicState.target_mineral = newMineral;
    const narration = `已将目标矿物切换为 ${newMineral}。矿脉剩余 ${publicState.vein_hp}，危险度 ${publicState.danger}。`;
    return withMentorMessages({
      narration,
      resultTags: ["mineral_changed"],
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        `挖矿：改矿品为${newMineral}`,
        narration,
        false,
        narratorName,
        playerName,
      ),
    });
  }
  // 勘探
  if (actionId === "survey") {
    hidden.weakness_point = true;
    session.round = Number(session.round || 1) + 1;
    const narration = "你仔细勘探矿脉，找到了更容易下镐的薄弱点。";
    return withMentorMessages({
      narration,
      resultTags: ["survey"],
      // 勘探结果走编排通道，生成旁白台词
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        `挖矿播报：${narration}`,
        narration,
        false,
        narratorName,
        playerName,
      ),
    });
  }
  // 以下动作会修改矿脉状态，统一在最后处理坍塌/采尽判定
  if (actionId === "excavate") {
    const bonus = hidden.weakness_point ? 12 : 0;
    add("vein_hp", -(20 + bonus), 0, 100);
    add("player_stamina", -15, 0, 100);
    add("danger", 10, 0, 100);
    add("bag_load", 12, 0, 100);
    hidden.weakness_point = false;
    // 实时将 bag_load 增量转换为背包物品
    const targetOre = scalarText(publicState.target_mineral) || "矿石";
    const oreAmount = Math.floor(12 * 0.8); // 开采稳定获得，按 80% 折算
    const inventoryAdd = oreAmount > 0 ? [{ kind: "ore" as const, name: targetOre, amount: oreAmount }] : [];
    const itemNames = oreAmount > 0 ? [`${targetOre}×${oreAmount}`] : [];
    session.round = Number(session.round || 1) + 1;
    const narration = `你挥动矿镐，采下了目标矿物 ${targetOre} ${oreAmount} 个，矿脉剩余 ${publicState.vein_hp}，危险度 ${publicState.danger}，负重 ${publicState.bag_load}。`;
    return withMentorMessages({
      narration,
      resultTags: [actionId],
      rewardSummary: { ore: oreAmount },
      writeback: inventoryAdd.length ? { inventoryAdd, parameterCardItemAdd: itemNames } : {},
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        `挖矿播报：获得${targetOre}×${oreAmount}`,
        narration,
        false,
        narratorName,
        playerName,
        "on_mini_game",
        { ore: oreAmount },
        itemNames,
        inventoryAdd.length ? { inventoryAdd, parameterCardItemAdd: itemNames } : null,
      ),
    });
  } else if (actionId === "careful_excavate") {
    add("vein_hp", -12, 0, 100);
    add("player_stamina", -20, 0, 100);
    add("danger", 12, 0, 100);
    add("bag_load", 10, 0, 100);
    hidden.rare_drop_roll = clamp(Number(hidden.rare_drop_roll || 0) + 15, 0, 100);
    // 实时将 bag_load 增量转换为背包物品（精挖产量略低，但稀有率更高）
    const targetOre = scalarText(publicState.target_mineral) || "矿石";
    const oreAmount = Math.floor(10 * 0.8);
    const inventoryAdd = oreAmount > 0 ? [{ kind: "ore" as const, name: targetOre, amount: oreAmount }] : [];
    const itemNames = oreAmount > 0 ? [`${targetOre}×${oreAmount}`] : [];
    session.round = Number(session.round || 1) + 1;
    const narration = `你放慢节奏，精细开采，获得了 ${targetOre} ${oreAmount} 个，矿脉剩余 ${publicState.vein_hp}，危险度 ${publicState.danger}，负重 ${publicState.bag_load}。`;
    return withMentorMessages({
      narration,
      resultTags: [actionId],
      rewardSummary: { ore: oreAmount },
      writeback: inventoryAdd.length ? { inventoryAdd, parameterCardItemAdd: itemNames } : {},
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        `挖矿播报：精细开采获得${targetOre}×${oreAmount}`,
        narration,
        false,
        narratorName,
        playerName,
        "on_mini_game",
        { ore: oreAmount },
        itemNames,
        inventoryAdd.length ? { inventoryAdd, parameterCardItemAdd: itemNames } : null,
      ),
    });
  } else if (actionId === "support") {
    add("stability", 20, 0, 100);
    add("danger", -15, 0, 100);
  } else if (actionId === "clear") {
    add("bag_load", -10, 0, 100);
    add("danger", -5, 0, 100);
  } else if (actionId === "rest") {
    add("player_stamina", 20, 0, 100);
  } else if (actionId === "leave") {
    // 主动撤离
    session.status = "finished";
    session.phase = "settling";
    session.result = Number(publicState.bag_load || 0) > 0 ? "success" : "partial";
    session.finish_reason = "主动撤离";
    const oreAmount = Math.max(1, Math.floor(Number(publicState.bag_load || 0) / 10));
    const rewards = resolveMiningRewards(session, oreAmount);
    const narration = `你选择及时撤离，把当前矿物安全带离了矿区。${rewards.rareItem ? `这次还额外挖出了 ${rewards.rareItem}。` : ""}`;
    return withMentorMessages({
      narration,
      resultTags: ["leave"],
      rewardSummary: { ore: oreAmount, rare: rewards.rareItem },
      writeback: {
        inventoryAdd: rewards.inventoryAdd,
        parameterCardItemAdd: rewards.itemNames,
        memoryAdd: ["矿区采掘后安全撤离"],
      },
      memorySummary: "挖矿后主动撤离",
      // 撤离结算走编排通道，奖励信息通过 pendingNarrativePlan 传递
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        `挖矿结算：${narration}`,
        narration,
        true,
        narratorName,
        playerName,
        "on_mini_game_finish",
        { ore: oreAmount, rare: rewards.rareItem },
        rewards.itemNames,
        { inventoryAdd: rewards.inventoryAdd, parameterCardItemAdd: rewards.itemNames, memoryAdd: ["矿区采掘后安全撤离"] },
      ),
    });
  } else return { narration: "当前无法执行该动作。", resultTags: ["invalid"] };

  // 坍塌判定
  if (Number(publicState.danger || 0) >= 70 && (Number(publicState.stability || 0) <= 20 || takeRng(session, 1, 100) <= Number(publicState.danger || 0) - 50)) {
    session.status = "finished";
    session.phase = "settling";
    session.result = "failed";
    session.finish_reason = "矿脉坍塌";
    const narration = "矿道突然坍塌，你只能狼狈撤出，损失了不少采集成果。";
    return withMentorMessages({
      narration,
      resultTags: ["failed", "collapse"],
      writeback: { playerAttributePatch: { staminaLoss: 20 }, memoryAdd: ["一次危险的矿脉坍塌"] },
      memorySummary: "挖矿时遭遇坍塌",
      // 坍塌结算走编排通道（无奖励）
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        `挖矿结算：${narration}`,
        narration,
        true,
        narratorName,
        playerName,
        "on_mini_game_finish",
        null,
        null,
        { playerAttributePatch: { staminaLoss: 20 }, memoryAdd: ["一次危险的矿脉坍塌"] },
      ),
    });
  }
  // 采尽判定
  if (Number(publicState.vein_hp || 0) <= 0) {
    session.status = "finished";
    session.phase = "settling";
    session.result = "success";
    session.finish_reason = "矿脉采尽";
    const oreAmount = Math.max(2, Math.floor(Number(publicState.bag_load || 0) / 8));
    const rewards = resolveMiningRewards(session, oreAmount);
    const narration = `你成功采空了这条矿脉，带走了一批目标矿物。${rewards.rareItem ? `矿脉深处还掉出了 ${rewards.rareItem}。` : ""}`;
    return withMentorMessages({
      narration,
      resultTags: ["success"],
      rewardSummary: { ore: oreAmount, rare: rewards.rareItem },
      writeback: {
        inventoryAdd: rewards.inventoryAdd,
        parameterCardItemAdd: rewards.itemNames,
        memoryAdd: ["采尽了一条矿脉"],
      },
      memorySummary: "挖矿成功，采尽矿脉",
      // 采尽结算走编排通道，奖励信息通过 pendingNarrativePlan 传递
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        `挖矿结算：${narration}`,
        narration,
        true,
        narratorName,
        playerName,
        "on_mini_game_finish",
        { ore: oreAmount, rare: rewards.rareItem },
        rewards.itemNames,
        { inventoryAdd: rewards.inventoryAdd, parameterCardItemAdd: rewards.itemNames, memoryAdd: ["采尽了一条矿脉"] },
      ),
    });
  }
  // 挖矿进行中，返回状态播报
  session.round = Number(session.round || 1) + 1;
  const narration = `矿脉剩余 ${publicState.vein_hp}，危险度 ${publicState.danger}，负重 ${publicState.bag_load}。`;
  return withMentorMessages({
    narration,
    resultTags: [actionId],
    // 进行中播报走编排通道，让 AI 生成旁白台词
    pendingNarrativePlan: buildMiniGameNarrativePlan(
      `挖矿播报：${narration}`,
      narration,
      false,
      narratorName,
      playerName,
    ),
  });
}

function forgeOptions(session?: JsonRecord): MiniGameActionOption[] {
  const phase = normalizePhase(session?.phase, "await_input");
  if (["await_input", "result", "settling"].includes(phase)) {
    return [];
  }
  return [];
}

function forgeStep(session: JsonRecord, actionId: string): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const add = (field: string, delta: number, min = 0, max = 160) => {
    publicState[field] = clamp(Number(publicState[field] || 0) + delta, min, max);
  };
  if (actionId === "heat") { add("forge_heat", 20); add("forge_progress", 5); }
  else if (actionId === "hammer") {
    const heat = Number(publicState.forge_heat || 0);
    const minHeat = Number(hidden.optimal_heat_min || 60);
    const maxHeat = Number(hidden.optimal_heat_max || 80);
    if (heat >= minHeat && heat <= maxHeat) add("forge_progress", 20); else add("stability", -10);
  }
  else if (actionId === "align") { add("stability", 15); add("forge_heat", -10); }
  else if (actionId === "quench") {
    const good = takeRng(session, 1, 100) >= 35;
    if (good) add("spirit_sync", takeRng(session, 10, 25)); else add("stability", -15);
  }
  else if (actionId === "infuse") { add("spirit_sync", 20); hidden.failure_risk = clamp(Number(hidden.failure_risk || 0) + 10, 0, 100); }
  else if (actionId === "finalize") {
    const progress = Number(publicState.forge_progress || 0);
    const stability = Number(publicState.stability || 0);
    const spirit = Number(publicState.spirit_sync || 0);
    session.status = "finished";
    session.phase = "settling";
    if (progress >= 80 && stability >= 50 && spirit >= 40) {
      session.result = spirit >= 70 && stability >= 70 ? "perfect" : "success";
      session.finish_reason = "强化成功";
      const levelGain = 1;
      return {
        narration: session.result === "perfect" ? "锻造火候与灵性完美契合，装备强化得极其顺利。" : "你完成了最后的定型，装备强化成功。",
        resultTags: [session.result],
        rewardSummary: { levelUp: levelGain },
        writeback: { flagsPatch: { equipment_upgrade_success: true }, memoryAdd: ["装备强化成功"] },
        memorySummary: "装备强化成功",
      };
    }
    session.result = progress >= 60 ? "partial" : "failed";
    session.finish_reason = session.result === "partial" ? "半成功" : "锻造失败";
    return {
      narration: session.result === "partial" ? "你勉强保住了装备本体，但本次强化没有真正提升等级。" : "锻造过程失控，材料和耐久都遭到了损耗。",
      resultTags: [session.result],
      writeback: { memoryAdd: [session.result === "partial" ? "装备强化半成功" : "一次失败的装备强化"] },
      memorySummary: session.result === "partial" ? "装备强化半成功" : "装备强化失败",
    };
  } else return { narration: "当前无法执行该动作。", resultTags: ["invalid"] };

  session.round = Number(session.round || 1) + 1;
  return { narration: `热度 ${publicState.forge_heat}，进度 ${publicState.forge_progress}，稳定 ${publicState.stability}，灵性同步 ${publicState.spirit_sync}。`, resultTags: [actionId] };
}

function buildSimplePublicState(fields: Record<string, any>): JsonRecord {
  return { ...fields };
}

/**
 * 商城小游戏 step 函数。
 *
 * 行为：
 * - 玩家在 #打开商城 后，所有输入都先尝试解读为商城动作（看类目 / 看价格 / 买入）；
 * - 识别不到时落回 AI 自由问答（"老板你好" "有什么丹药"这类）。
 * - 公共状态 public_state 始终保留最近一次 AI 返回的 categories + items + narration，
 *   供前端 #商城 小面板实时展示。
 */
/**
 * 商城小游戏 step 函数（同步）。
 *
 * 设计：
 * - applyAction 必须是同步函数，AI 调用在 controller 的路由层 (evaluateShopInput) 里完成；
 * - 这里只负责把 AI 算好的 result 写到 session.public_state，并产出 narration + meta。
 */
function shopStep(
  session: JsonRecord,
  _actionId: string,
  ctx: MiniGameControllerInput & { __shopResult?: Awaited<ReturnType<typeof resolveShopIntent>> },
): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(ctx?.world?.playerRole?.name) || "用户";
  const playerMessage = scalarText(ctx?.playerMessage);
  session.round = Number(session.round || 1) + 1;
  hidden.open_count = Number(hidden.open_count || 0) + 1;
  hidden.last_action = "interaction";

  const result = ctx.__shopResult;
  if (!result) {
    const narration = "商城暂时无法响应，请稍后再试。";
    publicState.narration = narration;
    return {
      narration,
      resultTags: ["shop_no_response"],
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        "商城：AI 无响应",
        narration,
        false,
        narratorName,
        playerName,
        "on_mini_game",
        null,
        null,
        null,
        undefined,
        undefined,
        undefined,
      ),
    };
  }
  // 把 AI 结果落到 session.public_state，前端可读
  publicState.categories = result.categories;
  publicState.items = result.items;
  publicState.narration = result.narration;
  publicState.last_query = playerMessage;

  const tags: string[] = ["shop_query"];
  if (result.items.length) tags.push("shop_items");
  if (result.categories.length) tags.push("shop_categories");

  // ★ confirm_purchase 行动：把 AI 确认的物品通过 writeback 写进玩家物品栏 + 扣款
  //   不靠 memory_manager 二次猜测，避免"买完东西物品栏没多"
  let writeback: JsonRecord | null = null;
  if (result.action === "confirm_purchase" && Array.isArray(result.items) && result.items.length) {
    const itemNames: string[] = [];
    let totalPrice = 0;
    for (const it of result.items) {
      const name = scalarText((it as any)?.name);
      if (!name) continue;
      const price = Number((it as any)?.price || 0);
      const category = scalarText((it as any)?.category);
      // 玩家物品栏里写成"商品名（备注：来源商城 / 类别）"便于回看
      const tag = price > 0 ? `${name}（商城购入，${price} 金）` : `${name}（商城购入）`;
      itemNames.push(tag);
      totalPrice += price;
      if (category) {
        hidden.last_purchase = `${name}|${category}|${price}`;
      }
    }
    if (itemNames.length) {
      writeback = {
        parameterCardItemAdd: itemNames,
        moneyDelta: -totalPrice,
        memoryAdd: [`商城购买：${itemNames.join("、")}${totalPrice > 0 ? `，合计 ${totalPrice} 金` : ""}`],
      };
      tags.push("shop_purchase");
    }
  }

  return {
    narration: result.narration || "商城已就绪。",
    resultTags: tags,
    writeback: writeback || undefined,
    pendingNarrativePlan: buildMiniGameNarrativePlan(
      `商城播报：${result.narration?.slice(0, 30) || "继续浏览"}`,
      result.narration || "商城已就绪。",
      false,
      narratorName,
      playerName,
      "on_mini_game",
      null,
      null,
      null,
      undefined,
      undefined,
      undefined,
    ),
  };
}

/**
 * 商城小游戏入口：先调 AI 拿到最新结果，再走 shopStep 把结果落到 session.public_state。
 *
 * 返回的 step.narration / meta.shop 由 streamlines 旁白通道 + 商城面板共用。
 */
async function evaluateShopInput(
  session: JsonRecord,
  input: MiniGameControllerInput,
): Promise<MiniGameStepResult> {
  // ★ 上下文：把 session.public_state.items（上一轮 AI 报过的商品）传给 AI，
  //   让"要"/"买入"等无具体物品名的输入能关联到具体商品
  const publicState = asRecord(session.public_state);
  const recentItems = asArray<{ category?: string; name: string; price?: number; desc?: string }>(publicState.items);
  const result = await resolveShopIntent(
    String(input.playerMessage || ""),
    input.userId,
    Number(input.world?.id || 0) || undefined,
    recentItems,
  );
  // 把 result 透传到 shopStep（同步签名不能 await，所以走 ctx 注入）
  const ctx = { ...input, __shopResult: result } as any;
  return shopStep(session, "shop_query", ctx);
}

/**
 * 库存小游戏 step 函数（纯本地操作，不调 AI）：
 * - 玩家输入 "卖出 短刀" → 走 sellItem 轻量接口
 * - 玩家输入 "整理" → 合并同名物品（如 银鲤×4 + 银鲤×4 + 银鲤×6 = 银鲤×14）
 * - 玩家输入 "#退出" → 关闭面板
 */
function inventoryStep(
  session: JsonRecord,
  _actionId: string,
  ctx: MiniGameControllerInput & {
    __inventoryResult?: {
      narration: string;
      resultTags?: string[];
      writeback?: JsonRecord;
    };
  },
): MiniGameStepResult {
  const publicState = asRecord(session.public_state);
  const hidden = asRecord(session.hidden_state);
  const narratorName = scalarText(ctx?.world?.narratorRole?.name) || "旁白";
  const playerName = scalarText(ctx?.world?.playerRole?.name) || "用户";
  session.round = Number(session.round || 1) + 1;
  hidden.last_action = "interaction";

  const result = ctx.__inventoryResult;
  if (!result) {
    const narration = "背包暂时无法响应。";
    publicState.narration = narration;
    return {
      narration,
      resultTags: ["inventory_no_response"],
      pendingNarrativePlan: buildMiniGameNarrativePlan(
        "背包：本地无响应",
        narration,
        false,
        narratorName,
        playerName,
        "on_mini_game",
        null,
        null,
        null,
        undefined,
        undefined,
        undefined,
      ),
    };
  }
  publicState.narration = result.narration;
  return {
    narration: result.narration,
    resultTags: result.resultTags || ["inventory_query"],
    writeback: result.writeback,
    pendingNarrativePlan: buildMiniGameNarrativePlan(
      `背包播报：${result.narration?.slice(0, 30) || "已更新"}`,
      result.narration,
      false,
      narratorName,
      playerName,
      "on_mini_game",
      null,
      null,
      null,
      undefined,
      undefined,
      undefined,
    ),
  };
}

/**
 * 库存小游戏入口：纯本地操作（卖出/整理），不调 AI
 */
function evaluateInventoryInput(
  session: JsonRecord,
  input: MiniGameControllerInput,
): MiniGameStepResult {
  const playerMessage = String(input.playerMessage || "").trim();
  // #退出 直接走 quit 路径，不在这里处理
  const inventory: Array<{ name: string; amount: number }> = [];
  return inventoryStep(session, "inventory_query", {
    ...input,
    __inventoryResult: {
      narration: "请在面板上操作卖出/整理，或输入 #退出 关闭。",
      resultTags: ["inventory_query"],
    },
  });
  void inventory; // 未来拓展：解析玩家文本"卖出 XX"指令
}

/**
 * ★ 2026-12-21：最近一次已打印的角色清单签名。
 *
 * buildMiniGameRoleOptions 每次 /plugin/tick 都会被调用（PluginExecutionContext），
 * 原来无条件打一行 INFO → 一天 12,489 行 / 5MB，而内容几乎完全一样。
 * 现在只在「清单内容变化」时打一行（同一会话内首次 + 角色增减时）。
 */
let lastRolesLogSignature = "";

/**
 * 小游戏可选角色清单：用户 + 当前在场 NPC。
 * 供插件选人面板（参展 / 观战 / 敌对）与 2.5D 战场渲染使用。
 *
 * ★ 2026-10-26 导出：/plugin/tick 路由也需要它。
 *   之前只有 MiniGameController.setup（进入小游戏时）用它填 ctx.roles，
 *   而前端开局走的 /plugin/tick 路由填的是 `publicState.roles`（上次存档的 state）
 *   → 首次进入时为空 → 插件 init 拿到空 roles → 选人面板一个角色都没有。
 *   （表现为「退出再进一次就好了」：第二次 prev 里已有 roles。）
 *
 * @param logKey 去重键（一般是 sessionId）：同一个会话内同一份清单只打一次日志。
 */
export function buildMiniGameRoleOptions(state: JsonRecord | undefined, logKey = ""): Array<Record<string, unknown>> {
  const root = asRecord(state || {});
  const out: Array<Record<string, unknown>> = [];
  const pushRole = (raw: JsonRecord, fallbackRoleType: string) => {
    const id = scalarText(raw.id) || scalarText(raw.role_id);
    const name = scalarText(raw.name) || scalarText(raw.role_name);
    if (!id && !name) return;
    const card = asRecord(raw.parameterCardJson);
    out.push({
      id: id || name,
      name: name || id,
      roleType: scalarText(raw.roleType) || scalarText(raw.role_type) || fallbackRoleType,
      avatarPath: scalarText(raw.avatarPath) || scalarText(card.avatarPath),
      avatarBgPath: scalarText(raw.avatarBgPath) || scalarText(card.avatarBgPath),
      description: scalarText(raw.description).slice(0, 120),
      hp: Number(card.hp || raw.hp || 100) || 100,
      level: Number(card.level || 1) || 1,
      skills: Array.isArray(card.skills) ? card.skills : [],
    });
  };
  pushRole(asRecord(root.player), "player");
  const npcs = asRecord(root.npcs);
  for (const key of Object.keys(npcs)) {
    pushRole(asRecord(npcs[key]), "npc");
  }
  // ★ 2026-10-21：选人面板角色注入日志（排查「开局后选人界面没有可选角色」）。
  //   roles 来自宿主注入插件的 ctx.roles → entry.init 的 state.roles → 前端三组 chips。
  //   为空时顺着 root.player / root.npcs（故事运行时角色）继续往上游查 worldRoles。
  // ★ 2026-12-21：改为「内容变化才打」——本函数每 tick 调一次，无脑打会刷爆日志。
  const brief = out.map((r) => `${String(r.name)}[${String(r.roleType)}]`).join("、");
  const signature = `${logKey}#${out.length}#${brief}`;
  if (signature !== lastRolesLogSignature) {
    lastRolesLogSignature = signature;
    console.info(
      `[minigame roles] 故事运行时角色 → 插件选人列表：` +
      `player=${scalarText(asRecord(root.player).name) || "(无)"} ` +
      `npcs=${Object.keys(npcs).length}([${Object.keys(npcs).join(",")}]) → ${out.length} 个${out.length ? " → " + brief : ""}`,
    );
    // 完整角色对象（含 skills / 参数卡 / 头像路径）：仅在打开大载荷开关时输出
    DebugLogUtil.logVerbosePayload("mini_game:roles", JSON.stringify(out));
    if (!out.length) {
      console.warn("[minigame roles] ⚠️ 注入插件的角色列表为空——选人面板将没有任何可选角色（检查 ctx.state.player/npcs 与 world.settings.roles）");
    }
  }
  return out;
}

const RULEBOOKS: Record<string, MiniGameRulebook> = {
  task: {
    gameType: "task",
    displayName: "任务",
    version: "1.0",
    goal: "推进当前已接取任务，直到完成或主动退出",
    phaseOrder: ["active", "settling"],
    triggerTags: [],
    passivePatterns: [],
    ruleSummary: "当前处于任务执行状态。直接输入你的行动推进任务；输入 #退出 视为放弃当前任务。",
    /**
     * 任务面板只复用小游戏容器展示信息，不通过这里初始化正式任务内容。
     */
    setup: (_ctx, sessionId, entrySource) => ({
      session_id: sessionId,
      game_type: "task",
      rulebook_version: "1.0",
      status: "active",
      phase: "执行中",
      round: 1,
      sub_turn: 0,
      entry_source: entrySource,
      public_state: {},
      hidden_state: {},
      resource_state: {},
      rng_state: {},
      action_log_ids: [],
      result: "ongoing",
      finish_reason: "",
      reward_preview: {},
      writeback_whitelist: [],
      can_suspend: false,
      can_quit: true,
      resume_token: `task_${sessionId}`,
    }),
    /**
     * 任务面板不提供固定按钮，用户通过自然语言推进。
     */
    options: () => [],
    /**
     * 任务推进不在小游戏控制器里结算，这里只保留兜底说明。
     */
    applyAction: () => ({
      narration: "当前任务需要通过直接输入行动来推进。",
      resultTags: ["task_passthrough"],
      memorySummary: "任务面板保持中",
    }),
  },
  shop: {
    gameType: "shop",
    displayName: "系统商城",
    version: "1.0",
    // 商城是一段持续的小游戏：玩家在 #打开商城 后可以继续问价、购买，直到 #退出 才关闭。
    // 与 #战斗 / #钓鱼 / #挖矿 等真小游戏同级别，使用 triggerTags 让 detectGameTrigger 接管。
    goal: "查看商城商品、查询价格、购买物品；输入 #退出 关闭商城",
    phaseOrder: ["browsing", "purchasing", "settling"],
    triggerTags: ["#打开商城", "#商城", "#shop"],
    passivePatterns: [],
    ruleSummary: "持续型小游戏。开场展示所有类别与代表物品；玩家可继续问价或买入，输入 #退出 关闭。",
    setup: (_ctx, sessionId, entrySource) => ({
      session_id: sessionId,
      game_type: "shop",
      rulebook_version: "1.0",
      status: "active",
      phase: "browsing",
      round: 1,
      sub_turn: 0,
      entry_source: entrySource,
      // public_state 暂存 AI 最近的商城结果（categories + items + narration）
      public_state: {
        categories: [],
        items: [],
        narration: "",
        last_query: "",
        last_query_kind: "",
      },
      hidden_state: { open_count: 1, last_action: "open" },
      resource_state: {},
      rng_state: {},
      action_log_ids: [],
      result: "ongoing",
      finish_reason: "",
      reward_preview: {},
      writeback_whitelist: ["player_state.parameter_card", "player_state.inventory"],
      can_suspend: false,
      can_quit: true,
      resume_token: `shop_${sessionId}`,
    }),
    options: () => [],
    applyAction: shopStep,
  },
  inventory: {
    gameType: "inventory",
    displayName: "我的背包",
    version: "1.0",
    goal: "查看/整理/出售物品栏；输入 #退出 关闭背包",
    phaseOrder: ["browsing", "settling"],
    triggerTags: ["#背包", "#inventory"],
    passivePatterns: [],
    ruleSummary: "持续型小游戏。展示玩家物品栏；可单条出售（-[n] 按钮）或一键整理同名物品。",
    setup: (_ctx, sessionId, entrySource) => ({
      session_id: sessionId,
      game_type: "inventory",
      rulebook_version: "1.0",
      status: "active",
      phase: "browsing",
      round: 1,
      sub_turn: 0,
      entry_source: entrySource,
      public_state: {
        narration: "这是你的物品栏。",
        last_query: "",
      },
      hidden_state: { open_count: 1, last_action: "open" },
      resource_state: {},
      rng_state: {},
      action_log_ids: [],
      result: "ongoing",
      finish_reason: "",
      reward_preview: {},
      writeback_whitelist: ["player_state.parameter_card", "player_state.inventory"],
      can_suspend: false,
      can_quit: true,
      resume_token: `inventory_${sessionId}`,
    }),
    options: () => [],
    applyAction: inventoryStep,
  },
  werewolf: {
    gameType: "werewolf",
    displayName: "狼人杀",
    version: "1.0",
    goal: "完成一局 5 人标准狼人杀",
    phaseOrder: ["setup", "night_wolf", "night_seer", "night_witch", "day_announce", "day_discussion", "day_vote", "settling"],
    triggerTags: ["#狼人杀"],
    passivePatterns: [/狼人杀/, /来一局.*狼人杀/, /玩.*狼人杀/, /提议.*狼人杀/],
    ruleSummary: "5人标准局。夜间按身份行动，白天讨论投票。所有狼人出局则村民胜；狼人数量大于等于其他存活人数则狼人胜。",
    setup: (ctx, sessionId, entrySource) => {
      const participants = buildParticipants(ctx, 5);
      const names = participants.map((item) => String(item.role_name || "")).filter(Boolean);
      const rngSeed = `${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:werewolf:${sessionId}`;
      const session: JsonRecord = {
        session_id: sessionId,
        game_type: "werewolf",
        rulebook_version: "1.0",
        status: "active",
        phase: "setup",
        round: 1,
        sub_turn: 0,
        entry_source: entrySource,
        chapter_id: Number(ctx.chapter?.id || 0) || null,
        scene_id: scalarText(ctx.chapter?.title) || "current_scene",
        participants,
        public_state: buildSimplePublicState({
          day_count: 1,
          alive_list: participants.map((item) => item.role_name),
          eliminated_list: [],
          public_vote_history: [],
          discussion_order: participants.map((item) => item.role_name),
          last_night_result: "首夜尚未开始。",
        }),
        hidden_state: {
          role_map: {},
          wolf_target: "",
          saved_target: "",
          poison_target: "",
          seer_last_check: "",
          seer_last_role: "",
          seer_checks: [],
          witch_save_used: false,
          witch_poison_used: false,
        },
        resource_state: {},
        rng_state: {
          seed: rngSeed,
          cursor: 0,
          queue: buildRngQueue(rngSeed),
        },
        action_log_ids: [],
        result: "ongoing",
        finish_reason: "",
        reward_preview: {},
        writeback_whitelist: ["player_state.parameter_card", "relationship_state", "event_pool.done", "memory_state.mid_term"],
        can_suspend: true,
        can_quit: true,
        resume_token: `resume_${sessionId}`,
      };
      const roleMap: Record<string, string> = {};
      const shuffledRoles = shuffleWerewolfItems(session, ["狼人", "预言家", "女巫", "村民", "村民"]);
      names.forEach((name, index) => {
        roleMap[name] = shuffledRoles[index] || "村民";
      });
      asRecord(session.hidden_state).role_map = roleMap;
      session.phase = nextWerewolfPlayerPhase(session);
      const openingNarration = prepareWerewolfRound(session, true);
      asRecord(session.public_state).opening_narration = openingNarration;
      return session;
    },
    options: werewolfOptions,
    applyAction: werewolfStep,
  },
  fishing: {
    gameType: "fishing",
    displayName: "钓鱼",
    version: "1.0",
    goal: "抛竿后立即结算，看看能否钓到鱼或宝物",
    phaseOrder: ["prepare", "waiting", "result", "settling"],
    triggerTags: ["#钓鱼"],
    passivePatterns: [/钓鱼/, /去钓鱼/, /开始钓鱼/],
    ruleSummary: "直接输入“抛竿”“收杆”“继续钓鱼”等动作。可能空竿，也可能钓到鱼或宝物；有收获会直接加入物品。",
    rulebookNarration: '钓鱼开始。你可以输入"抛竿"开始钓鱼，或输入"需要陪练"查看陪练选项。',
    setup: (ctx, sessionId, entrySource) => {
      const mentors = collectCultivationMentorNames(ctx);
      return {
        session_id: sessionId,
      game_type: "fishing",
      rulebook_version: "1.0",
      status: "active",
      phase: "prepare",
      round: 1,
      sub_turn: 0,
      entry_source: entrySource,
      chapter_id: Number(ctx.chapter?.id || 0) || null,
      scene_id: scalarText(ctx.chapter?.title) || "river_bank",
      participants: buildParticipants(ctx, Math.max(1, Math.min(3, mentors.length + 1))),
      public_state: buildSimplePublicState({
        site_name: "当前水域",
        user_level: readMiniGamePlayerLevel(ctx.state),
        exp_reward: 0,
        current_status: "准备抛竿",
        last_result: "",
        last_reward: "",
        available_mentors: mentors,
      }),
      hidden_state: { target_fish_name: "", encounter_roll: 0, fish_rarity: "", reward_kind: "" },
      resource_state: {},
      rng_state: { seed: `${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:fishing:${sessionId}`, cursor: 0, queue: buildRngQueue(`${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:fishing:${sessionId}`) },
      action_log_ids: [], result: "ongoing", finish_reason: "", reward_preview: {}, writeback_whitelist: ["player_state.parameter_card", "player_state.inventory", "memory_state.mid_term"], can_suspend: true, can_quit: true, resume_token: `resume_${sessionId}`,
      };
    },
    options: fishingOptions,
    applyAction: fishingStep,
  },
  cultivation: {
    gameType: "cultivation",
    displayName: "修炼",
    version: "1.0",
    goal: "通过灵气、感悟与稳定度管理完成突破或平稳收功",
    phaseOrder: ["gather_qi", "circulate", "breakthrough", "settling"],
    triggerTags: ["#修炼"],
    passivePatterns: [/修炼/, /开始修炼/, /闭关/, /冲关/],
    ruleSummary: "围绕灵气、感悟、稳定与疲劳做管理。贸然冲关会提高偏差风险。",
    setup: (ctx, sessionId, entrySource) => {
      const playerCard = createPlayerParameterCard(ctx.state);
      const practices = collectCultivationPracticeTargetsFromCard(playerCard);
      const skills = asArray<string>(playerCard.skills).map((item) => parseLeveledPracticeName(item).name);
      const mentors = collectCultivationMentorNames(ctx);
      return {
        session_id: sessionId,
        game_type: "cultivation",
        rulebook_version: "1.0",
        status: "active",
        phase: "choose_practice",
        round: 1,
        sub_turn: 0,
        entry_source: entrySource,
        chapter_id: Number(ctx.chapter?.id || 0) || null,
        scene_id: scalarText(ctx.chapter?.title) || "quiet_room",
        participants: buildParticipants(ctx, Math.max(1, Math.min(3, mentors.length + 1))),
        public_state: buildSimplePublicState({
          qi: 20,
          insight: 15,
          stability: 60,
          fatigue: 0,
          breakthrough_progress: 0,
          current_method: "",
          mentor: "",
          available_practices: practices,
          available_skills: skills,
          available_mentors: mentors,
          practice_progress: asRecord(playerCard.cultivation_progress),
          user_level: Math.max(1, Number(playerCard.level || 1)),
          last_reward: "",
          last_result: "等待选择修炼目标",
        }),
        hidden_state: { deviation_risk: 10, bonus_event_roll: 0, environment_bonus: 5, bottleneck_level: 1, pill_used: false },
        resource_state: {},
        rng_state: { seed: `${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:cultivation:${sessionId}`, cursor: 0, queue: buildRngQueue(`${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:cultivation:${sessionId}`) },
        action_log_ids: [],
        result: "ongoing",
        finish_reason: "",
        reward_preview: {},
        writeback_whitelist: ["player_state.parameter_card", "player_state.resources", "player_state.flags", "memory_state.mid_term"],
        can_suspend: true,
        can_quit: true,
        resume_token: `resume_${sessionId}`,
      };
    },
    options: cultivationOptions,
    applyAction: cultivationStep,
  },
  research_skill: {
    gameType: "research_skill",
    displayName: "研发技能",
    version: "1.0",
    goal: "输入技能研发方案，由系统判断是否成功并写回角色参数",
    phaseOrder: ["await_input", "result", "settling"],
    triggerTags: ["#研发技能"],
    passivePatterns: [/研发技能/, /研发.*技能/, /自创招式/, /开发技能/],
    ruleSummary: "首次进入默认折叠面板，旁白询问研发技能与是否需要陪练。每次消耗5金币；与已有技能/物品关联越强，成功率越高。",
    setup: (ctx, sessionId, entrySource) => {
      const playerCard = createPlayerParameterCard(ctx.state);
      const mentors = collectCultivationMentorNames(ctx);
      return {
        session_id: sessionId,
        game_type: "research_skill",
        rulebook_version: "1.0",
        status: "active",
        phase: "await_input",
        round: 1,
        sub_turn: 0,
        entry_source: entrySource,
        chapter_id: Number(ctx.chapter?.id || 0) || null,
        scene_id: scalarText(ctx.chapter?.title) || "workbench",
        participants: buildParticipants(ctx, Math.max(1, Math.min(3, mentors.length + 1))),
        public_state: buildSimplePublicState({
          target_skill_name: "新技能蓝图",
          complexity: 2,
          cost_money: 5,
          available_mentors: mentors,
          reference_skills: asArray<string>(playerCard.skills),
          reference_items: asArray<string>(playerCard.items),
          panel_default_collapsed: true,
          last_plan: "",
          last_result: "",
          last_advice: "",
        }),
        hidden_state: { inspiration_roll: 0, failure_threshold: 60, synergy_bonus: 0, mentor_bonus: 0 },
        resource_state: {},
        rng_state: { seed: `${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:research_skill:${sessionId}`, cursor: 0, queue: buildRngQueue(`${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:research_skill:${sessionId}`) },
        action_log_ids: [], result: "ongoing", finish_reason: "", reward_preview: {}, writeback_whitelist: ["player_state.parameter_card", "player_state.flags", "memory_state.mid_term"], can_suspend: true, can_quit: true, resume_token: `resume_${sessionId}`,
      };
    },
    options: researchOptions,
    applyAction: researchStep,
  },
  alchemy: {
    gameType: "alchemy",
    displayName: "炼药",
    version: "1.0",
    goal: "输入炼药方案，由系统判断是否成丹并写回物品与参数卡",
    phaseOrder: ["await_input", "result", "settling"],
    triggerTags: ["#炼药"],
    passivePatterns: [/炼药/, /炼丹/, /开炉炼药/],
    ruleSummary: "用户默认拥有回复丹药方（lv1）与药草提纯术（lv1）。只能炼制不高于自身等级的丹药，每次炼药消耗1金币。",
    setup: (ctx, sessionId, entrySource) => {
      const playerCard = createPlayerParameterCard(ctx.state);
      const mentors = collectCultivationMentorNames(ctx);
      return {
        session_id: sessionId,
        game_type: "alchemy",
        rulebook_version: "1.0",
        status: "active",
        phase: "await_input",
        round: 1,
        sub_turn: 0,
        entry_source: entrySource,
        chapter_id: Number(ctx.chapter?.id || 0) || null,
        scene_id: scalarText(ctx.chapter?.title) || "alchemy_furnace",
        participants: buildParticipants(ctx, Math.max(1, Math.min(3, mentors.length + 1))),
        public_state: buildSimplePublicState({
          recipe_name: "回复丹药方（lv1）",
          known_recipes: uniqueTexts(["回复丹药方（lv1）", ...asArray<string>(playerCard.items).filter((item) => /丹方|药方/u.test(item))]),
          alchemy_skills: uniqueTexts(["药草提纯术（lv1）", ...asArray<string>(playerCard.skills).filter((item) => item.includes("提纯") || item.includes("炼药"))]),
          user_level: Math.max(1, Number(playerCard.level || 1)),
          cost_money: 1,
          available_mentors: mentors,
          panel_default_collapsed: true,
          last_formula: "",
          last_result: "",
          last_advice: "",
        }),
        hidden_state: { recipe_name: "回复丹药方（lv1）", target_heat: 65 },
        resource_state: {},
        rng_state: { seed: `${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:alchemy:${sessionId}`, cursor: 0, queue: buildRngQueue(`${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:alchemy:${sessionId}`) },
        action_log_ids: [], result: "ongoing", finish_reason: "", reward_preview: {}, writeback_whitelist: ["player_state.inventory", "player_state.parameter_card", "memory_state.mid_term"], can_suspend: true, can_quit: true, resume_token: `resume_${sessionId}`,
      };
    },
    options: alchemyOptions,
    applyAction: alchemyStep,
  },
  mining: {
    gameType: "mining",
    displayName: "挖矿",
    version: "1.0",
    goal: "在风险可控的前提下尽量带走矿石与稀有产物",
    phaseOrder: ["survey", "excavate", "risk_check", "haul", "settling"],
    triggerTags: ["#挖矿"],
    passivePatterns: [/挖矿/, /采矿/, /下矿/],
    ruleSummary: "首次进入默认折叠面板，旁白询问目标矿物与是否需要陪练。挖矿获得目标矿物，并有概率获得宝物。",
    setup: (ctx, sessionId, entrySource) => {
      const mentors = collectCultivationMentorNames(ctx);
      const requestedMineral = scalarText(ctx.playerMessage)
        .replace(/#?挖矿|采矿|下矿/gu, "")
        .replace(/[，。！？!?,；;：:\s]/gu, "")
        .slice(0, 12);
      const targetMineral = requestedMineral || "铁矿";
      return {
        session_id: sessionId,
        game_type: "mining",
        rulebook_version: "1.0",
        status: "active",
        phase: "survey",
        round: 1,
        sub_turn: 0,
        entry_source: entrySource,
        chapter_id: Number(ctx.chapter?.id || 0) || null,
        scene_id: scalarText(ctx.chapter?.title) || "mine",
        participants: buildParticipants(ctx, Math.max(1, Math.min(3, mentors.length + 1))),
        public_state: buildSimplePublicState({ mine_name: "当前矿脉", target_mineral: targetMineral, available_mentors: mentors, panel_default_collapsed: true, vein_hp: 100, stability: 60, danger: 10, player_stamina: 100, tool_durability: 100, bag_load: 0 }),
        hidden_state: { ore_table: ["铁矿", "铜矿", "灵石"], rare_drop_roll: 0, weakness_point: false, collapse_threshold: 75 },
        resource_state: {},
        rng_state: { seed: `${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:mining:${sessionId}`, cursor: 0, queue: buildRngQueue(`${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:mining:${sessionId}`) },
        action_log_ids: [], result: "ongoing", finish_reason: "", reward_preview: {}, writeback_whitelist: ["player_state.inventory", "player_state.parameter_card", "player_state.resources", "memory_state.mid_term"], can_suspend: true, can_quit: true, resume_token: `resume_${sessionId}`,
      };
    },
    options: miningOptions,
    applyAction: miningStep,
  },
  battle: {
    gameType: "battle",
    displayName: "战斗",
    version: "1.0",
    goal: "击败当前全部敌人，并结算战利品、金钱与升级收益",
    phaseOrder: ["encounter", "settling"],
    triggerTags: ["#战斗", "#对战"],
    passivePatterns: [/对战/, /战斗/, /迎战/, /开打/, /交手/],
    ruleSummary: "输入 #战斗 目标 进入战斗。战斗开始后只通过文字输入动作推进，不再使用按钮式面板操作。",
    setup: (ctx, sessionId, entrySource) => {
      const targetNames = parseBattleTargetNames(ctx.playerMessage);
      const enemyList = targetNames.map((name, index) => buildBattleEnemy(ctx, name, index));
      const userCard = asRecord(asRecord(ctx.state.player).parameterCardJson);
      const userLevel = Math.max(1, Number(userCard.level ?? 1));
      const userHp = Math.max(1, Number(userCard.hp ?? 100));
      const userMp = Math.max(0, Number(userCard.mp ?? 0));
      const session: JsonRecord = {
        session_id: sessionId,
        game_type: "battle",
        rulebook_version: "1.0",
        status: "active",
        phase: "encounter",
        round: 1,
        sub_turn: 0,
        entry_source: entrySource,
        chapter_id: Number(ctx.chapter?.id || 0) || null,
        scene_id: scalarText(ctx.chapter?.title) || "battlefield",
        participants: buildParticipants(ctx, 1),
        public_state: buildSimplePublicState({
          battle_title: enemyList.length > 1 ? `战斗 ${enemyList.length} 名敌人` : `战斗 ${scalarText(enemyList[0]?.name) || "敌人"}`,
          enemy_list: enemyList,
          alive_enemy_count: enemyList.length,
          current_target_id: scalarText(enemyList[0]?.enemy_id),
          current_target_name: scalarText(enemyList[0]?.name),
          user_name: scalarText(asRecord(ctx.state.player).name) || "用户",
          user_level: userLevel,
          user_hp: userHp,
          user_max_hp: userHp,
          user_mp: userMp,
          user_max_mp: userMp,
          last_result: enemyList.length > 1
            ? `你已经被 ${enemyList.map((enemy) => scalarText(enemy.name)).filter(Boolean).join("、")} 包围，准备开始战斗。`
            : `你已经锁定敌人 ${scalarText(enemyList[0]?.name) || "敌人"}，准备开始战斗。`,
        }),
        hidden_state: {},
        resource_state: {},
        rng_state: {
          seed: `${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:battle:${sessionId}`,
          cursor: 0,
          queue: buildRngQueue(`${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:battle:${sessionId}`),
        },
        action_log_ids: [],
        result: "ongoing",
        finish_reason: "",
        reward_preview: {},
        writeback_whitelist: ["player_state.parameter_card", "player_state.inventory", "npc_state.parameter_card", "memory_state.mid_term"],
        can_suspend: true,
        can_quit: true,
        resume_token: `resume_${sessionId}`,
      };
      syncBattlePublicState(session);
      return session;
    },
    // 战斗统一改成聊天框动作输入，规则本不再生成按钮式操作列表。
    options: () => [],
    applyAction: battleStep,
  },
  // ── 插件小游戏（动态接入，已注册插件通过 scanPluginCommands 扫描） ──
  plugin: {
    gameType: "plugin",
    displayName: "插件小游戏",
    version: "1.0",
    goal: "运行插件小游戏本体",
    phaseOrder: ["active", "settling"],
    triggerTags: [],
    passivePatterns: [],
    ruleSummary: "小游戏进行中，请在游戏界面内操作。",
    setup: async (ctx: any, sessionId: string, _entrySource: string) => {
      const pluginId = ctx.pluginId || "";
      const pluginType = ctx.pluginType || pluginId;
      const manifest = ctx.manifest as any;
      const minigame = manifest?.contributes?.minigame as any || {};
      // ★ v5：常驻世界书条目摘要（商城 agent 生成物资参考；与 routes/plugin/tick.ts 同口径）
      let worldBookDigest = "";
      try {
        const wId = Number((ctx as any)?.world?.id || 0);
        if (wId > 0) {
          const rows = await getGameDb()("t_worldBook").where({ worldId: wId }).orderBy("sort", "asc").limit(80);
          const list = Array.isArray(rows) ? rows : [];
          const line = (r: any) =>
            `- ${String(r?.title || "").slice(0, 30)}：${String(r?.content || "").replace(/\s+/g, " ").slice(0, 200)}`;
          const constant = list.filter((r: any) => Number(r?.constant) === 1);
          worldBookDigest = (constant.length ? constant : list).slice(0, 12).map(line).join("\n").slice(0, 2000);
        }
      } catch { /* 摘要失败不阻断开局 */ }
      // ★ 调用插件 entry.ts init 拿初始游戏状态（HP/饥饿/干渴/波次/敌人/可用动作）
      const initResult = await executePluginAction(
        {
          pluginId,
          pluginDir: getPluginDir(ctx.userId, pluginId),
          manifest,
          userId: ctx.userId,
          sessionId,
          roles: buildMiniGameRoleOptions(ctx?.state, String(sessionId || "")),
          playerCard: asRecord(asRecord(ctx?.state?.player).parameterCardJson),
          worldBookDigest,
          // ★ v6：当前世界身份（故事绑定视觉地图模板，entry.init 即注入会话 map_visual）
          worldId: Number((ctx as any)?.world?.id || 0) || undefined,
          worldName: scalarText((ctx as any)?.world?.name || (ctx as any)?.world?.title || ""),
          // ★ 2026-11-22：故事全局背景（群聊编排器对齐宿主故事模式的入参；
          //   口径同 buildMiniGameGlobalContext.worldGlobalBackground）
          globalBackground: (() => {
            const w = ((ctx as any)?.world || {}) as Record<string, any>;
            const wSettings = typeof w.settings === "string" ? parseJsonSafe(w.settings, {}) : (w.settings || {});
            return limitText(
              wSettings.globalBackground || w.globalBackground || w.intro || w.description || w.worldGlobalBackground,
              2000,
            );
          })(),
        },
        "init",
        {},
        {},
      );
      const pluginState = asRecord(initResult.state) || {};
      const actions = Array.isArray(initResult.actions) ? initResult.actions.map(String) : [];
      // ★ 修「选人界面闪一下 → 直接弹复活/结算界面」：
      //   旧实现只把 init 的初始态写进 story stateJson 的 session.public_state.plugin_state，
      //   没有重置 t_plugin_session_data 的权威 plugin_state（及其内存热态）。
      //   新局第一拍 /plugin/tick 走 executePluginActionWithState → 优先读内存热态 →
      //   读到上一局遗留的 state（例如 phase=over）→ entry.tick 在 phase !== "playing"
      //   时原样返回旧 state → 前端选人界面刚出现就被旧结算态覆盖。
      //   这里用本次 init 的结果重置权威状态：先清旧值（DB + 内存），再落新的初始态。
      //   注意：scope 的 sessionId 必须是故事会话 id（ctx.sessionId）；
      //   setup 的形参 sessionId 是本次小游戏会话 id（mg_plugin_...），不是同一个。
      const storySessionId = scalarText((ctx as any)?.sessionId);
      if (pluginId && Number(ctx?.userId) > 0 && storySessionId) {
        const stateScope = { userId: Number(ctx.userId), sessionId: storySessionId, pluginId };
        try {
          await removePluginData(stateScope, "plugin_state");
          if (Number(initResult.code ?? 0) === 0 && Object.keys(pluginState).length > 0) {
            await setPluginData(stateScope, "plugin_state", pluginState);
            setHotPluginState(stateScope, pluginState);
          }
        } catch (e) {
          console.warn("[story:mini_game:plugin] 重置 plugin_state 失败（新局可能沿用旧状态）", e);
        }
      }
      // ★ 角色候选（参展 / 观战 / 敌对）与用户参数卡：
      //   实时类插件（2.5D 动作游戏）需要用户的技能、物品、金钱、经验作为输入。
      const roles = buildMiniGameRoleOptions(ctx?.state, String(sessionId || ""));
      const playerCard = asRecord(asRecord(ctx?.state?.player).parameterCardJson);
      return {
        session_id: sessionId,
        game_type: "plugin",
        plugin_id: pluginId,
        plugin_type: pluginType,
        rulebook_version: "1.0",
        status: "active",
        phase: "active",
        round: 1,
        entry_source: "plugin",
        public_state: {
          plugin_id: pluginId,
          plugin_type: pluginType,
          entry: minigame.entry || "",
          title: minigame.title || pluginId,
          width: minigame.width || 480,
          height: minigame.height || 640,
          fullscreen: Boolean(minigame.fullscreen),
          // 选人面板数据 + 用户参数卡快照
          roles,
          player_card: playerCard,
          // 插件本体状态（前端 iframe 通过 meta.miniGame.publicState 拿到）
          plugin_state: pluginState,
          plugin_actions: actions,
          plugin_response: scalarText(initResult.response),
        },
        hidden_state: {},
        resource_state: {},
        rng_state: { seed: `plugin:${pluginId}:${sessionId}`, cursor: 0, queue: [] },
        action_log_ids: [],
        result: "ongoing",
        finish_reason: "",
        can_suspend: false,
        can_quit: true,
        resume_token: `plugin_${sessionId}`,
      };
    },
    options: (session: JsonRecord): MiniGameActionOption[] => {
      // ★ 把插件 actions 渲染成按钮（别名与 label 一致，用户中文输入直接命中）
      const ps = asRecord(asRecord(session.public_state));
      const acts = asArray<string>(ps.plugin_actions).map(scalarText).filter(Boolean);
      return acts.map((label) => ({
        action_id: label,
        label,
        desc: `${label}（插件动作）`,
        aliases: [label],
      }));
    },
    applyAction: async (session: JsonRecord, actionId: string, ctx: MiniGameControllerInput): Promise<MiniGameStepResult> => {
      // ★ 真正执行插件 entry.ts handle_action：更新状态、生成旁白、处理退出/死亡
      const ps = asRecord(session.public_state);
      const pluginId = scalarText(ps.plugin_id);
      const pluginType = scalarText(ps.plugin_type);
      if (!pluginId) return { narration: "插件信息丢失，无法继续游戏。" };
      const manifest = ((ctx as any)?.manifest) || null;
      let pluginCtx = {
        pluginId,
        pluginDir: getPluginDir(ctx.userId, pluginId),
        manifest: manifest as any,
        // ★ v6：当前世界身份（故事绑定视觉地图模板）
        worldId: Number((ctx as any)?.world?.id || 0) || undefined,
        worldName: scalarText((ctx as any)?.world?.name || (ctx as any)?.world?.title || ""),
      };
      if (!manifest) {
        const fromFile = await loadPluginManifestFromFile(ctx.userId, pluginId);
        if (fromFile) pluginCtx.manifest = fromFile;
      }
      const prev = asRecord(ps.plugin_state) || {};
      const rawInput = String(ctx.playerMessage || "").trim();
      const result = await executePluginAction(pluginCtx, rawInput || actionId, {}, prev);
      // ★ 死亡判定：插件可能在 code/message 为 "ok" 时把 phase 改为 "over"（插件本体走自己的 death 分支）
      //   仅靠 message === "exit" 漏掉死亡路径，会导致 session.status 永远是 "active"，
      //   下次输入 #野外生存 时 hasActiveGame=true 直接短路（MiniGameController.handleMiniGameTurn 第 6357 行），
      //   面板不会再弹出。必须根据 plugin_state.phase / result.reason 兜底改 status。
      const outState: any = (result as any)?.state || {};
      const outPhase = scalarText(outState.phase);
      const outReason = scalarText(outState?.result?.reason);
      if (result.code !== 0 && scalarText(result.message) === "已死亡") {
        session.status = "finished";
        session.result = "defeat";
        session.finish_reason = "生命值耗尽";
        session.phase = "settling";
      } else if (scalarText(result.message) === "exit" || outPhase === "over" && outReason === "exit") {
        session.status = "finished";
        session.result = "aborted";
        session.finish_reason = "玩家退出";
        session.phase = "settling";
      } else if (outPhase === "over" && outReason === "death") {
        session.status = "finished";
        session.result = "defeat";
        session.finish_reason = "生命值耗尽";
        session.phase = "settling";
      }
      const newPs = asRecord(session.public_state) || {};
      newPs.plugin_state = result.state;
      newPs.plugin_actions = Array.isArray(result.actions) ? result.actions : (newPs.plugin_actions || []);
      newPs.plugin_response = scalarText(result.response);
      session.public_state = newPs;
      // ★ 结算写回：退出 / 死亡时把奖励写入用户与参展角色参数卡（只写一次）
      const fsState: any = asRecord(result.state);
      const fsResult: any = fsState.result;
      if (fsState.phase === "over" && fsResult && !fsResult.written) {
        applyFieldSurvivalWriteback((ctx as any)?.state, fsResult, fsState.selections);
        fsState.result = { ...fsResult, written: true };
        newPs.plugin_state = fsState;
        session.public_state = newPs;
      }
      session.round = Number(session.round || 1) + 1;
      return {
        narration: scalarText(result.response) || "小游戏继续进行中。",
        resultTags: [`plugin:${pluginType}`],
      };
    },
  },

  upgrade_equipment: {
    gameType: "upgrade_equipment",
    displayName: "升级装备",
    version: "1.0",
    goal: "输入装备强化方案，由系统判断升级结果并写回装备参数",
    phaseOrder: ["await_input", "result", "settling"],
    triggerTags: ["#升级装备"],
    passivePatterns: [/升级装备/, /强化装备/, /锻造装备/],
    ruleSummary: "首次进入默认折叠面板，旁白询问要升级的装备与是否需要协助。装备升级消耗矿石/强化石和1金币；技能升级消耗20金币。",
    setup: (ctx, sessionId, entrySource) => {
      const playerCard = createPlayerParameterCard(ctx.state);
      const mentors = collectCultivationMentorNames(ctx);
      return {
        session_id: sessionId,
        game_type: "upgrade_equipment",
        rulebook_version: "1.0",
        status: "active",
        phase: "await_input",
        round: 1,
        sub_turn: 0,
        entry_source: entrySource,
        chapter_id: Number(ctx.chapter?.id || 0) || null,
        scene_id: scalarText(ctx.chapter?.title) || "forge",
        participants: buildParticipants(ctx, Math.max(1, Math.min(3, mentors.length + 1))),
        public_state: buildSimplePublicState({
          equip_id: "equip_current",
          equip_name: "当前装备",
          equip_type: "武器",
          current_level: 0,
          user_level: Math.max(1, Number(playerCard.level || 1)),
          strengthen_skill_level: readNamedPracticeLevel(ctx.state, "装备强化术", 1),
          available_equipment: collectPlayerEquipmentNames(ctx.state),
          available_materials: collectPlayerItemNames(ctx.state).filter((item) => item.includes("矿石") || item.includes("强化石")),
          available_mentors: mentors,
          panel_default_collapsed: true,
          last_plan: "",
          last_result: "",
          last_advice: "",
        }),
        hidden_state: { optimal_heat_min: 60, optimal_heat_max: 80, failure_risk: 20, bonus_affix_roll: 0 },
        resource_state: {},
        rng_state: { seed: `${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:upgrade_equipment:${sessionId}`, cursor: 0, queue: buildRngQueue(`${ctx.world?.id || 0}:${ctx.chapter?.id || 0}:upgrade_equipment:${sessionId}`) },
        action_log_ids: [], result: "ongoing", finish_reason: "", reward_preview: {}, writeback_whitelist: ["player_state.inventory", "player_state.parameter_card", "player_state.flags", "memory_state.mid_term"], can_suspend: true, can_quit: true, resume_token: `resume_${sessionId}`,
      };
    },
    options: forgeOptions,
    applyAction: forgeStep,
  },
};

function applyMiniGameWriteback(state: JsonRecord, writeback: JsonRecord) {
  if (!writeback || typeof writeback !== "object") return;
  const session = asRecord(asRecord(state.miniGame).session);
  const allowList = new Set(
    asArray<string>(session.writeback_whitelist)
      .map((item) => scalarText(item))
      .filter(Boolean),
  );
  const allow = (path: string) => allowList.size <= 0 || allowList.has(path);
  const inventoryAdd = asArray<JsonRecord>(writeback.inventoryAdd);
  if (inventoryAdd.length && allow("player_state.inventory")) {
    const currentInventory = asArray<any>(state.inventory);
    state.inventory = [...currentInventory, ...inventoryAdd];
  }
  const parameterCardSkillAdd = uniqueTexts(asArray<string>(writeback.parameterCardSkillAdd));
  if (parameterCardSkillAdd.length && allow("player_state.parameter_card")) {
    appendParameterCardList(state, "skills", parameterCardSkillAdd);
  }
  const parameterCardItemAdd = uniqueTexts(asArray<string>(writeback.parameterCardItemAdd));
  if (parameterCardItemAdd.length && allow("player_state.parameter_card")) {
    appendParameterCardList(state, "items", parameterCardItemAdd);
  }
  const parameterCardItemRemove = uniqueTexts(asArray<string>(writeback.parameterCardItemRemove));
  if (parameterCardItemRemove.length && allow("player_state.parameter_card")) {
    removeParameterCardListEntries(state, "items", parameterCardItemRemove);
  }
  const inventoryRemoveNames = uniqueTexts(asArray<string>(writeback.inventoryRemoveNames));
  if (inventoryRemoveNames.length && allow("player_state.inventory")) {
    removeInventoryEntriesByNames(state, inventoryRemoveNames);
  }
  const parameterCardEquipmentReplace = asArray<JsonRecord>(writeback.parameterCardEquipmentReplace);
  if (parameterCardEquipmentReplace.length && allow("player_state.parameter_card")) {
    parameterCardEquipmentReplace.forEach((item) => {
      const fromName = scalarText(item.from);
      const toName = scalarText(item.to);
      if (fromName && toName) {
        replaceParameterCardEquipment(state, fromName, toName);
      }
    });
  }
  const parameterCardSkillReplace = asArray<JsonRecord>(writeback.parameterCardSkillReplace);
  if (parameterCardSkillReplace.length && allow("player_state.parameter_card")) {
    parameterCardSkillReplace.forEach((item) => {
      const fromName = scalarText(item.from);
      const toName = scalarText(item.to);
      if (fromName && toName) {
        replaceParameterCardSkill(state, fromName, toName);
      }
    });
  }
  const playerParameterPatch = asRecord(writeback.playerParameterPatch);
  if (Object.keys(playerParameterPatch).length && allow("player_state.parameter_card")) {
    const player = asRecord(state.player);
    const card = createPlayerParameterCard(state);
    let shouldNormalizeProgress = false;
    Object.entries(playerParameterPatch).forEach(([key, value]) => {
      const current = Number(card[key] ?? 0);
      const next = typeof value === "number" && ["money", "level", "exp"].includes(key)
        ? current + Number(value)
        : value;
      card[key] = next;
      if (["level", "exp", "next_level_exp"].includes(key)) {
        shouldNormalizeProgress = true;
      }
    });
    const normalizedCard = shouldNormalizeProgress
      ? normalizeMiniGameParameterCardProgress(card).card
      : card;
    player.parameterCardJson = normalizedCard;
    state.player = player;
  }
  // NPC参数卡补丁：战斗结束后恢复故事敌人的HP/MP到满值
  const npcParameterPatches = asArray<JsonRecord>(writeback.npcParameterPatches);
  if (npcParameterPatches.length && allow("npc_state.parameter_card")) {
    const npcBag = asRecord(state.npcs);
    if (Object.keys(npcBag).length) {
      npcParameterPatches.forEach((patchEntry) => {
        const roleId = scalarText(patchEntry.roleId);
        const roleName = scalarText(patchEntry.roleName);
        const patch = asRecord(patchEntry.patch);
        if (!Object.keys(patch).length) return;
        // 按roleId或roleName匹配NPC
        let matchedKey = "";
        Object.entries(npcBag).some(([key, value]) => {
          const npc = asRecord(value);
          const npcId = scalarText(npc.id);
          const npcName = scalarText(npc.name);
          if ((roleId && npcId === roleId) || (roleName && npcName === roleName)) {
            matchedKey = key;
            return true;
          }
          return false;
        });
        if (!matchedKey) return;
        const npc = asRecord(npcBag[matchedKey]);
        const card = asRecord(npc.parameterCardJson);
        // 直接写入补丁字段（hp/mp等）
        Object.entries(patch).forEach(([key, value]) => {
          card[key] = value;
        });
        npc.parameterCardJson = card;
        npcBag[matchedKey] = npc;
      });
      state.npcs = npcBag;
    }
  }
  const cultivationPracticePatch = asRecord(writeback.cultivationPracticePatch);
  if (Object.keys(cultivationPracticePatch).length && allow("player_state.parameter_card")) {
    applyCultivationPracticePatch(state, cultivationPracticePatch);
  }
  const playerAttributePatch = asRecord(writeback.playerAttributePatch);
  if (Object.keys(playerAttributePatch).length && allow("player_state.resources")) {
    const player = asRecord(state.player);
    const attrs = asRecord(player.attributes);
    Object.entries(playerAttributePatch).forEach(([key, value]) => {
      const current = Number(attrs[key] || 0);
      const next = typeof value === "number" ? current + Number(value) : value;
      attrs[key] = next;
    });
    player.attributes = attrs;
    state.player = player;
  }
  const flagsPatch = asRecord(writeback.flagsPatch);
  if (Object.keys(flagsPatch).length && allow("player_state.flags")) {
    state.flags = { ...asRecord(state.flags), ...flagsPatch };
  }
  const relationshipDelta = asRecord(writeback.relationshipDelta);
  if (Object.keys(relationshipDelta).length && allow("relationship_state")) {
    const vars = asRecord(state.vars);
    const relationshipState = asRecord(vars.relationshipState);
    Object.entries(relationshipDelta).forEach(([key, value]) => {
      relationshipState[key] = Number(relationshipState[key] || 0) + Number(value || 0);
    });
    vars.relationshipState = relationshipState;
    state.vars = vars;
  }
  const eventDoneAdd = asArray<string>(writeback.eventDoneAdd);
  if (eventDoneAdd.length && allow("event_pool.done")) {
    const vars = asRecord(state.vars);
    const current = new Set(asArray<string>(vars.eventPoolDone));
    eventDoneAdd.forEach((item) => current.add(item));
    vars.eventPoolDone = Array.from(current);
    state.vars = vars;
  }
  const eventFailedAdd = asArray<string>(writeback.eventFailedAdd);
  if (eventFailedAdd.length && allow("event_pool.failed")) {
    const vars = asRecord(state.vars);
    const current = new Set(asArray<string>(vars.eventPoolFailed));
    eventFailedAdd.forEach((item) => current.add(item));
    vars.eventPoolFailed = Array.from(current);
    state.vars = vars;
  }
  const sideQuestProgressPatch = asRecord(writeback.sideQuestProgressPatch);
  if (Object.keys(sideQuestProgressPatch).length && allow("progress.side_quests")) {
    const vars = asRecord(state.vars);
    vars.sideQuestProgress = { ...asRecord(vars.sideQuestProgress), ...sideQuestProgressPatch };
    state.vars = vars;
  }
  const memoryAdd = asArray<string>(writeback.memoryAdd);
  if (memoryAdd.length && allow("memory_state.mid_term")) {
    const vars = asRecord(state.vars);
    const current = asArray<string>(vars.memoryMidTerm);
    vars.memoryMidTerm = [...current, ...memoryAdd].slice(-30);
    state.vars = vars;
  }
}

function refreshRuntimeUi(root: JsonRecord, narration: string, rulebook: MiniGameRulebook) {
  const session = asRecord(root.session);
  const ui = asRecord(root.ui);
  // 小游戏统一走聊天框交互，面板只负责展示状态，不再承担操作入口。
  const acceptsTextInput = !["finished", "aborted"].includes(scalarText(session.status));
  const options: MiniGameActionOption[] = [];
  session.player_options = options;
  ui.narration = narration;
  ui.player_options = options;
  ui.status_text = `第 ${Number(session.round || 1)} 轮 · ${scalarText(session.phase) || "进行中"}`;
  ui.phase_label = buildMiniGamePhaseLabel(session, rulebook);
  ui.rule_summary = rulebook.ruleSummary;
  ui.state_items = buildMiniGameUiStateItems(session, rulebook);
  ui.accepts_text_input = acceptsTextInput;
  ui.input_hint = acceptsTextInput ? buildMiniGameInputHint(rulebook) : "";
  root.session = session;
  root.ui = ui;
}

function buildStartNarration(rulebook: MiniGameRulebook, session: JsonRecord): string {
  const publicState = asRecord(session.public_state);
  if (rulebook.gameType === "werewolf") {
    const player = asArray<JsonRecord>(session.participants).find((item) => item.role_type === "player");
    const roleMap = asRecord(asRecord(session.hidden_state).role_map);
    const playerRole = scalarText(roleMap[player?.role_name || "用户"]) || "村民";
    const openingNarration = scalarText(publicState.opening_narration);
    return `小游戏已开始：${rulebook.displayName}。你的身份是 ${playerRole}。当前阶段：${scalarText(session.phase)}。${openingNarration}请直接输入“发言”“进入投票”“投票某人”“查验某人”“救某人”等动作。`;
  }
  if (rulebook.gameType === "fishing") {
    const mentors = asArray<string>(publicState.available_mentors).join("、");
    return [
      "钓鱼开始了。你想独自垂钓还是需要陪练协助？",
      mentors ? `可选陪练：${mentors}。` : "当前没有可选陪练，也可以独自钓鱼。",
      "直接输入陪练角色名字，或输入'不需要陪练'独自钓鱼。",
    ].join("");
  }
  if (rulebook.gameType === "cultivation") {
    const practices = asArray<string>(publicState.available_practices).join("、") || "基础功法、基础体术、基础冥想";
    const mentors = asArray<string>(publicState.available_mentors).join("、");
    return [
      "修炼开始。你想修炼什么？是否需要陪练或指导？",
      `当前可修炼：${practices}。`,
      mentors ? `可选陪练：${mentors}。` : "当前没有可选陪练，也可以独自修炼。",
      "直接输入修炼目标、角色名，或输入“不需要陪练”。",
    ].join("");
  }
  if (rulebook.gameType === "research_skill") {
    const mentors = asArray<string>(publicState.available_mentors).join("、");
    return [
      "研发技能开始了。你准备研发什么技能？是否需要陪练或角色协助？",
      "每次研发会消耗 5 金币；技能与已有物品、技能关联越强，成功率越高。",
      mentors ? `可选陪练：${mentors}。` : "当前没有可选陪练，也可以独自研发。",
      "直接输入技能名、研发原理、测试方式和是否需要陪练。",
    ].join("");
  }
  if (rulebook.gameType === "alchemy") {
    const recipes = asArray<string>(publicState.known_recipes).join("、") || "回复丹药方（lv1）";
    return [
      "炼药开始了。你准备炼什么丹药？",
      `当前默认药方：${recipes}；默认能力：药草提纯术（lv1）。`,
      `只能炼制不高于自身等级 lv${Number(publicState.user_level || 1)} 的丹药，每次炼药消耗 1 金币。`,
      "直接输入药方、药材搭配、提纯方式和火候思路。",
    ].join("");
  }
  if (rulebook.gameType === "mining") {
    const mentors = asArray<string>(publicState.available_mentors).join("、");
    return [
      "挖矿开始了。你准备挖什么矿物？是否需要陪练或角色协助？",
      mentors ? `可选陪练：${mentors}。` : "当前没有可选陪练，也可以独自挖矿。",
      "挖矿会获得目标矿物，并有概率挖出宝物。直接输入目标矿物或“勘探”“开采”“精挖”“撤离”。",
    ].join("");
  }
  if (rulebook.gameType === "upgrade_equipment") {
    const mentors = asArray<string>(publicState.available_mentors).join("、");
    const equipment = asArray<string>(publicState.available_equipment).join("、") || "暂无装备";
    const materials = asArray<string>(publicState.available_materials).join("、") || "暂无矿石/强化石";
    return [
      "升级装备开始了。你准备升级什么装备或技能？是否需要找人协助？",
      `可升级装备：${equipment}；可用材料：${materials}。`,
      `装备升级需要矿石/强化石和 1 金币，且等级不能超过用户 lv${Number(publicState.user_level || 1)} 与装备强化术 lv${Number(publicState.strengthen_skill_level || 1)}。技能升级消耗 20 金币，最高到用户当前等级。`,
      mentors ? `可选协助角色：${mentors}。` : "当前没有可选协助角色，也可以独自强化。",
      "直接输入装备/技能名称、强化方案和是否需要协助。",
    ].join("");
  }
  if (rulebook.gameType === "battle") {
    const publicState = asRecord(session.public_state);
    const aliveEnemies = aliveBattleEnemies(session);
    const enemyNames = aliveEnemies.map((enemy) => scalarText(enemy.name)).filter(Boolean).join("、") || "敌人";
    const leadTarget = aliveEnemies[0] || null;
    const leadTargetName = scalarText(leadTarget?.name) || enemyNames;
    const leadTargetLevel = Math.max(1, Number(leadTarget?.level || 1));
    return `旁白：准备好与 ${leadTargetName}(lv${leadTargetLevel}) 进行战斗了吗？当前敌人有 ${enemyNames}。从现在开始请直接输入文字战斗指令，例如“攻击${leadTargetName}”“施展技能攻击${leadTargetName}”“防御”或“调息回气”。`;
  }
  return `小游戏已开始：${rulebook.displayName}。当前阶段：${scalarText(session.phase)}。可见状态：${summarizePublicState(publicState) || "暂无"}。`;
}

/**
 * 为战斗开场生成带角色主体的发言内容。
 * 角色敌人/万能角色优先承担宣战台词，旁白只在确实没有可发言角色时兜底。
 */
function buildBattleStartSpeech(session: JsonRecord, ctx: MiniGameControllerInput): { role: string; roleType: string; content: string } {
  const aliveEnemies = aliveBattleEnemies(session);
  const enemyNames = aliveEnemies.map((enemy) => scalarText(enemy.name)).filter(Boolean).join("、") || "敌人";
  const leadTarget = aliveEnemies[0] || null;
  const leadTargetName = scalarText(leadTarget?.name) || enemyNames;
  const leadTargetLevel = Math.max(1, Number(leadTarget?.level || 1));
  const speaker = resolveBattleSpeaker(session, ctx, leadTarget);
  const content = speaker.narratorFallback
    ? `旁白：准备好与 ${leadTargetName}(lv${leadTargetLevel}) 进行战斗了吗？当前敌人有 ${enemyNames}。从现在开始请直接输入文字战斗指令，例如“攻击${leadTargetName}”“施展技能攻击${leadTargetName}”“防御”或“调息回气”。`
    : speaker.viaWildcard
      ? `“${speaker.proxyEnemyName}已经盯上你了。”当前敌人有 ${enemyNames}。你现在可以直接输入文字战斗指令，例如“攻击${leadTargetName}”“施展技能攻击${leadTargetName}”“防御”或“调息回气”。`
      : `“准备好接招了吗？”${speaker.speakerName}已经摆出战斗姿态。当前敌人有 ${enemyNames}。你现在可以直接输入文字战斗指令，例如“攻击${leadTargetName}”“施展技能攻击${leadTargetName}”“防御”或“调息回气”。`;
  return {
    role: speaker.role,
    roleType: speaker.roleType,
    content,
  };
}

/**
 * 给小游戏消息批量补齐统一 meta。
 * 多条消息共用同一份小游戏状态快照，避免前端收到的每条消息元数据不一致。
 */
function attachMiniGameMeta(
  messages: Array<{ role: string; roleType: string; eventType: string; content: string }>,
  meta: JsonRecord,
) {
  return messages.map((item) => ({
    role: item.role,
    roleType: item.roleType,
    eventType: item.eventType,
    content: item.content,
    meta,
  }));
}

function normalizeActionId(input: string, options: MiniGameActionOption[]): string | null {
  const text = scalarText(input).replace(/^#/, "").trim();
  const normalizedText = normalizeMiniGameActionText(input);
  if (!text) return null;
  const exact = options.find((item) => {
    const actionId = normalizeMiniGameActionText(item.action_id);
    const label = normalizeMiniGameActionText(item.label);
    return text === item.action_id || text === item.label || normalizedText === actionId || normalizedText === label;
  });
  if (exact) return exact.action_id;
  const aliasMatch = options.find((item) => (item.aliases || []).some((alias) => {
    const normalizedAlias = normalizeMiniGameActionText(alias);
    return text === alias || text.includes(alias) || normalizedText === normalizedAlias || normalizedText.includes(normalizedAlias);
  }));
  if (aliasMatch) return aliasMatch.action_id;
  const fuzzy = options.find((item) => {
    const label = normalizeMiniGameActionText(item.label);
    const actionId = normalizeMiniGameActionText(item.action_id);
    return text.includes(item.label)
      || item.label.includes(text)
      || text.includes(item.action_id)
      || normalizedText.includes(label)
      || label.includes(normalizedText)
      || normalizedText.includes(actionId);
  });
  return fuzzy?.action_id || null;
}

function buildStatusNarration(root: JsonRecord, rulebook: MiniGameRulebook): string {
  const session = asRecord(root.session);
  const publicState = asRecord(session.public_state);
  if (rulebook.gameType === "werewolf") {
    return `${rulebook.displayName}状态：当前阶段 ${scalarText(session.phase) || "进行中"}。可直接输入“发言”“进入投票”“投票某人”“查验某人”“救某人”或“查看记录”。`;
  }
  if (rulebook.gameType === "fishing") {
    const mentor = scalarText(publicState.mentor) || "未选择";
    const reward = scalarText(publicState.last_reward);
    return [
      `钓鱼状态：${scalarText(publicState.current_status) || "准备抛竿"}。陪练：${mentor}。`,
      scalarText(publicState.last_result) ? `本轮结果：${scalarText(publicState.last_result)}。` : "",
      reward ? `最近收获：${reward}。` : "",
      "可直接输入'抛竿''收杆'或'继续钓鱼'。",
    ].filter(Boolean).join("");
  }
  if (rulebook.gameType === "cultivation") {
    const practices = asArray<string>(publicState.available_practices).join("、") || "基础功法、基础体术、基础冥想";
    const mentor = scalarText(publicState.mentor) || "未选择";
    return `修炼状态：第 ${Number(session.round || 1)} 轮。当前目标：${scalarText(publicState.current_method) || "未选择"}；陪练：${mentor}。可选修炼：${practices}。`;
  }
  if (rulebook.gameType === "mining") {
    return `挖矿状态：目标矿物 ${scalarText(publicState.target_mineral) || "铁矿"}，矿脉剩余 ${Number(publicState.vein_hp || 0)}，危险度 ${Number(publicState.danger || 0)}。可直接输入“勘探”“开采”“精挖”“支护”“清障”“休息”“撤离”。`;
  }
  if (rulebook.gameType === "research_skill") {
    return `研发状态：${scalarText(publicState.last_result) || "等待方案"}。每次消耗 5 金币；${scalarText(publicState.last_advice) || "直接输入技能名称、原理、测试思路和是否需要陪练。"}。`;
  }
  if (rulebook.gameType === "alchemy") {
    return `炼药状态：${scalarText(publicState.last_result) || "等待方案"}。默认回复丹药方（lv1）和药草提纯术（lv1）；${scalarText(publicState.last_advice) || "直接输入药材搭配、火候与凝丹思路。"}。`;
  }
  if (rulebook.gameType === "upgrade_equipment") {
    return `强化状态：${scalarText(publicState.last_result) || "等待方案"}。装备强化术 lv${Number(publicState.strengthen_skill_level || 1)}；${scalarText(publicState.last_advice) || "直接输入装备/技能名称以及加热、锻打、注灵方案。"}。`;
  }
  if (rulebook.gameType === "battle") {
    return `战斗状态：${scalarText(publicState.last_result) || "双方已经进入交战状态。"}${battleStatusSummary(session)}`;
  }
  return `${rulebook.displayName}当前处于 ${scalarText(session.phase)}，第 ${Number(session.round || 1)} 轮。公开状态：${summarizePublicState(publicState) || "暂无"}。`;
}

function buildRuleNarration(rulebook: MiniGameRulebook): string {
  if (rulebook.gameType === "werewolf") {
    return "狼人杀规则：通过聊天框直接输入“发言”“进入投票”“投票某人”“查验某人”“救某人”等动作，系统会根据当前阶段自动判断是否合法。";
  }
  if (rulebook.gameType === "fishing") {
    return "钓鱼规则：通过聊天框直接输入“抛竿”“收杆”“继续钓鱼”等动作推进。可能空竿，也可能钓到鱼或宝物；有收获会直接加入物品。";
  }
  if (rulebook.gameType === "cultivation") {
    return "修炼规则：先选择修炼功法、技能或基础修炼方向，也可以选择是否需要陪练。每次修炼都会立即获得随机经验并写回角色参数卡。";
  }
  if (rulebook.gameType === "mining") {
    return "挖矿规则：首次进入默认折叠面板，旁白询问目标矿物和是否需要陪练。通过聊天框输入“勘探”“开采”“精挖”“支护”“撤离”等动作，结算时获得目标矿物，并有概率获得宝物。";
  }
  if (rulebook.gameType === "research_skill") {
    return "研发技能规则：首次进入默认折叠面板，旁白询问要研发的技能和是否需要陪练。每次研发消耗 5 金币；与已有技能和物品关联越强，成功率越高。";
  }
  if (rulebook.gameType === "alchemy") {
    return "炼药规则：默认拥有回复丹药方（lv1）和药草提纯术（lv1）。只能炼制不高于自身等级的丹药，每次炼药消耗 1 金币，成功后写回药品。";
  }
  if (rulebook.gameType === "upgrade_equipment") {
    return "升级装备规则：首次进入默认折叠面板，旁白询问要升级的装备和是否需要协助。装备升级需要矿石/强化石和 1 金币，等级不能超过用户等级和装备强化术等级；技能升级消耗 20 金币，最高到用户当前等级。";
  }
  if (rulebook.gameType === "battle") {
    return "战斗规则：通过文字输入攻击、技能、防御和回气推进战斗。系统会实时更新敌我血量与法力；击败全部敌人后会结算战利品、金钱、升级概率，并在战后恢复用户血量与法力。";
  }
  return `${rulebook.displayName}规则：${rulebook.ruleSummary}`;
}

export async function handleCreateTaskFromCommand(
  input: MiniGameControllerInput,
  intent: { intent: string; confidence: number; params: Record<string, unknown> },
): Promise<MiniGameControllerResult | null> {
  if (intent.intent !== "create_task") return null;
  const taskDescription = String(intent.params?.task_description || "").trim();
  if (!taskDescription) {
    console.log("[story:mini_game:task] handleCreateTaskFromCommand 跳过：taskDescription 为空");
    return null;
  }

  console.log("[story:mini_game:task] handleCreateTaskFromCommand 开始创建任务", {
    taskDescription: taskDescription.slice(0, 80),
    userId: input.userId,
    chapterId: input.chapter?.id,
    chapterTitle: scalarText(input.chapter?.title),
  });

  // 调新加的 createTaskFromUserRequest —— 不依赖自由章节 / 旁白推荐
  const created = await createTaskFromUserRequest({
    userId: input.userId,
    world: input.world,
    chapter: input.chapter,
    state: input.state,
    userRequest: taskDescription,
    recentMessages: input.recentMessages,
  });
  if (!created) {
    console.log("[story:mini_game:task] createTaskFromUserRequest 返回 null，任务未创建");
    return null;
  }

  console.log("[story:mini_game:task] 任务创建成功", {
    taskId: created.task_id,
    title: created.title,
    objective: String(created.objective || "").slice(0, 80),
    hasActiveTask: created.hasActiveTask,
    source: created.source,
  });

  // 取出当前 miniGame 运行时（applyFreeChapterTaskBlueprintToState 已经写好）
  const root = asRecord(input.state.miniGame);
  const session = asRecord(root.session);
  const narratorName = scalarText(input.world?.narratorRole?.name) || "旁白";

  const content = created.hasActiveTask
    ? `任务【${created.title}】已加入任务列表（当前执行的任务不变）。目标：${created.objective}。\n任务列表共 ${(input.state?.player?.parameterCardJson?.taskList?.length || 0) + 1} 项。\n直接输入行动可推进当前任务，输入 #任务列表 查看全部。`
    : `任务【${created.title}】已开启。目标：${created.objective}。\n直接输入你的行动推进任务；输入 #退出 可放弃当前任务。`;

  return {
    intercepted: true,
    runtime: root,
    message: {
      role: narratorName,
      roleType: "narrator",
      eventType: "on_mini_game_start",
      content,
      meta: {
        miniGameType: "task",
        taskId: created.task_id,
        taskTitle: created.title,
        taskCategory: created.category,
        taskObjective: created.objective,
        taskSource: created.source,
        hasActiveTask: created.hasActiveTask,
      },
    },
  };
}

export async function handleMiniGameTurn(input: MiniGameControllerInput): Promise<MiniGameControllerResult | null> {
  const state = input.state;
  const root = ensureMiniGameRoot(state);
  const activeSession = asRecord(root.session);
  const hasActiveGame = isMiniGameActiveState(state);

  // ★ 入口诊断日志 - 确认 handleMiniGameTurn 被调用，避免被上游短路
  console.log("[story:intent:analysis] handleMiniGameTurn 入口", {
    mode: input.mode,
    hasActiveGame,
    messagePreview: String(input.playerMessage || "").slice(0, 80),
    userId: input.userId,
  });

  // ★ T1.3 + T3.3 意图分析 - 双通道
  // Fast path: 命令快路径（以 # 开头）
  // Slow path: AI 分类（命令未命中时）
  if (input.playerMessage && input.playerMessage.trim().startsWith("#")) {
    const intent = analyzeIntent({
      userId: input.userId,
      playerMessage: input.playerMessage,
      activeTaskId: readActiveTaskIdFromState(state),
      chapterTitle: scalarText(input.chapter?.title),
    });
    if (intent) {
      console.log("[story:intent:analysis] 命令快路径命中", {
        path: "command",
        intent: intent.intent,
        params: intent.params,
        confidence: intent.confidence,
        messagePreview: input.playerMessage.slice(0, 60),
      });
      if (intent.intent === "create_task") {
        console.log("[story:mini_game:task] 命令触发任务创建", {
          taskDescription: intent.params?.task_description,
          messagePreview: input.playerMessage.slice(0, 60),
        });
        const created = await handleCreateTaskFromCommand(input, intent);
        if (created) return created;
      }
      // 其他意图（exit_task / query_progress / switch_task / list_tasks）
      // 暂由后续阶段（T4.x）实现，先 fall through 走原有链路
    }
  }

  // ★ T3.3 AI 意图分类（slow path）
  // 关键：仅在「无活跃小游戏 + 用户没在任务中」时才跑 AI 分类
  // 否则用户在任务模式下的正常发言（"开始吧"、"先去哪里"）会被误判为新意图
  const activeTaskIdForGate = readActiveTaskIdFromState(state);
  // ★ 任务态判定要同时看 vars.activeFreeTask（status=doing），
  //   否则参数卡 activeTaskId 与 vars 不一致时，任务中的正常发言会被当成新意图去分类。
  const hasActiveTask = !!activeTaskIdForGate || isActiveFreeTaskDoing(state);
  // ★ 显式小游戏命令（已注册小游戏的 triggerTags / 插件 manifest command，如 #末日车队）
  //   必须优先于 AI 意图分类：否则 AI 慢路径会把 "#末日车队" 误判成 create_task
  //   （实测 confidence 0.82 直接创建自由任务，截断了本应走到 setup() 的小游戏路径）。
  //   detectGameTrigger 只认动态扫描到的已注册命令（scanPluginCommands），不硬编码任何游戏/插件名。
  const explicitGameCommand = !!input.playerMessage
    && input.playerMessage.trim().startsWith("#")
    && !isForceQuitMiniGameCommand(input.playerMessage)
    && !isMiniGameCatalogCommand(input.playerMessage)
    && !isSellCommand(input.playerMessage);
  const explicitGameTrigger = explicitGameCommand
    ? await detectGameTrigger(input.playerMessage, input.recentMessages, root, input.userId)
    : null;
  if (!explicitGameTrigger && !hasActiveGame && !hasActiveTask) {
    // ★ 快路径：跳过标记 "." 或超短消息(≤2字且不以 # 开头)直接判定为 normal_dialog，
    //   避免对无实质内容的消息白白浪费一次 AI 意图分类调用（~3-5s）。
    const trimmedMsg = String(input.playerMessage || "").trim();
    const isShortNeutralMessage = trimmedMsg === "." || (trimmedMsg.length <= 2 && !trimmedMsg.startsWith("#"));
    if (isShortNeutralMessage) {
      console.log("[story:intent:analysis] 快路径跳过 AI 分类", {
        path: "short_message_fast_path",
        intent: "normal_dialog",
        messagePreview: trimmedMsg.slice(0, 60),
      });
      // 跳过 AI 分类，继续走原有链路（game_action / normal_dialog 分支）
    } else {
      // ★ 意图分类时机（默认 userSpeech=用户说话）：用户说话阶段照常跑 AI 分类；
      //   只有时机为「编排」时才跳过（交给编排链路统一分类）。
      const intentTiming = await resolveIntentAnalysisTiming(input.userId);
      if (intentTiming === "orchestration") {
        console.log("[story:intent:analysis] 跳过 AI 分类（意图分类时机=编排，交给编排阶段分类）", {
          userId: input.userId,
          messagePreview: String(input.playerMessage || "").slice(0, 60),
        });
      } else {
    console.log("[story:intent:analysis] 进入 AI 分类通道", {
      userId: input.userId,
      messagePreview: String(input.playerMessage || "").slice(0, 60),
      activeTaskId: activeTaskIdForGate || null,
      chapterTitle: scalarText(input.chapter?.title) || "",
    });
    const aiIntentResult = await analyzeIntentWithAiFallback({
      userId: input.userId,
      playerMessage: input.playerMessage,
      recentMessages: input.recentMessages,
      activeTaskId: activeTaskIdForGate,
      chapterTitle: scalarText(input.chapter?.title),
    });
    console.log("[story:intent:analysis] AI 分类结果", {
      path: aiIntentResult.path,
      intent: aiIntentResult.intent,
      confidence: aiIntentResult.confidence,
      reasoning: String(aiIntentResult.reasoning || "").slice(0, 80),
    });

    if (aiIntentResult.intent === "create_task" && aiIntentResult.confidence >= 0.7) {
      // 从 AI 返回的 params 提取任务描述（优先 task_description，回退原始消息）
      const taskDescriptionFromAi = String((aiIntentResult.params as any)?.task_description || "").trim();
      const taskKeywords = (aiIntentResult.params as any)?.task_keywords || [];
      const taskDescription = taskDescriptionFromAi
        || (Array.isArray(taskKeywords) && taskKeywords.length ? taskKeywords.join(" ") : input.playerMessage);
      console.log("[story:mini_game:task] AI 触发任务创建", {
        confidence: aiIntentResult.confidence,
        reasoning: String(aiIntentResult.reasoning || "").slice(0, 80),
        taskDescription: taskDescription.slice(0, 80),
      });
      const created = await handleCreateTaskFromCommand(input, {
        intent: "create_task",
        confidence: aiIntentResult.confidence,
        params: { task_description: taskDescription },
      } as any);
      if (created) return created;
    }

    // 只有在有活跃任务时才响应 exit_task；没有任务时忽略，避免 embedding 模型对 "#钓鱼" 等标签的误判
    // 把任务误判为"退出任务"导致 activeTaskId 被清空、任务永远无法推进。
    if (aiIntentResult.intent === "exit_task" && aiIntentResult.confidence >= 0.9 && hasActiveTask) {
      console.log("[story:mini_game:task] AI 触发退出任务 r3（T4.x 待实现）", {
        confidence: aiIntentResult.confidence,
        reasoning: String(aiIntentResult.reasoning || "").slice(0, 80),
      });
    }

    if (aiIntentResult.intent === "query_progress" && aiIntentResult.confidence >= 0.7) {
      console.log("[story:mini_game:task] AI 触发查询进度（T4.x 待实现）", {
        confidence: aiIntentResult.confidence,
        reasoning: String(aiIntentResult.reasoning || "").slice(0, 80),
      });
    }

    // game_action / normal_dialog：继续走原有链路
    } // end else（意图分类时机允许用户说话阶段才跑 AI 分类）
    } // end else (非快路径走 AI 分类)
  } else {
    console.log("[story:intent:analysis] 跳过 AI 分类（任务/小游戏激活中，由小游戏内部消化用户输入）", {
      hasActiveGame,
      hasActiveTask,
      activeTaskId: activeTaskIdForGate || null,
      messagePreview: String(input.playerMessage || "").slice(0, 60),
    });

    // ★ 任务模式：用户消息落库后 NOT intercept，让前端走标准链路
    //   addMessage → /game/orchestration/minigame → /game/streamlines → /game/streamvoice
    // 4-Agent 编排（Director / Speaker / Completion）由
    //   /orchestration/minigame 阶段执行，本处不再生成台词。
  }

  // ★ 显式重进：用户输入新的 #小游戏名（不是 #退出 / 目录 / 卖出），
  //   即使当前有 finished/over 的旧会话，也应该作为新一局开始。
  //   否则 hasActiveGame 不会主动 false，setup() 永远走不到，新面板出不来。
  //   先探测 trigger；若命中 plugin/rulebook，强制清掉旧 session 然后走 setup 路径。
  if (!isForceQuitMiniGameCommand(input.playerMessage)
      && !isMiniGameCatalogCommand(input.playerMessage)
      && !isSellCommand(input.playerMessage)) {
    const restartDetected = explicitGameTrigger || await detectGameTrigger(
      input.playerMessage, input.recentMessages, root, input.userId,
    );
    if (restartDetected) {
      const restartRulebook = RULEBOOKS[restartDetected.gameType];
      if (restartRulebook) {
        DebugLogUtil.log(
          "story:mini_game:agent",
          "显式 #命令 触发小游戏重进（旧 session=" +
            scalarText(activeSession.phase) + "/" + scalarText(activeSession.status) + "）",
          JSON.stringify(restartDetected),
        );
        clearPassiveMiniGameReentrySuppression(root);
        clearMiniGameCatalog(state);
        // 清掉旧 session —— 让 hasActiveGame 重新评估为 false，走下面的 setup()
        clearMiniGameSession(root);
        // 重新评估 hasActiveGame（root.session 已被 clearMiniGameSession 重置为空对象）
        const afterClear = isMiniGameActiveState(state);
        if (!afterClear) {
          // 把本次 detected 透传到下面 if (!hasActiveGame) 分支：用一个特殊 sentinel
          // 但更简单：在这里直接调一次 setup 并 return 同样格式的结果。
          const detectedAny2 = restartDetected as any;
          const setupCtx2 = restartDetected.gameType === "plugin"
            ? {
                ...input,
                pluginId: detectedAny2.pluginId,
                pluginType: detectedAny2.pluginType,
                manifest: (root as any)._pluginManifest,
              }
            : input;
          const session2 = await restartRulebook.setup(
            setupCtx2, gameSessionId(restartDetected.gameType), restartDetected.source,
          );
          root.rulebook = {
            gameType: restartRulebook.gameType,
            displayName: restartRulebook.displayName,
            version: restartRulebook.version,
            goal: restartRulebook.goal,
            phaseOrder: restartRulebook.phaseOrder,
            ruleSummary: restartRulebook.ruleSummary,
          };
          root.session = session2;
          root.actionLog = [];
          root.writeback = {};
          root.memorySummary = "";
          const narration2 = buildStartNarration(restartRulebook, session2);
          refreshRuntimeUi(root, narration2, restartRulebook);
          pushMiniGameLog(root, {
            round: Number(session2.round || 1),
            phase: scalarText(session2.phase),
            actor_id: "player",
            action_id: "enter",
            action_payload_json: { source: restartDetected.source, trigger: input.playerMessage, restart: true },
            result_json: { narration: narration2 },
            created_at: nowTs(),
          });
          const startMeta2 = buildMiniGameMeta(root);
          const narratorName2 = scalarText(input.world?.narratorRole?.name) || "旁白";
          return {
            intercepted: true,
            runtime: root,
            message: {
              role: narratorName2,
              roleType: "narrator",
              eventType: "on_mini_game_start",
              content: narration2,
              meta: startMeta2,
            },
          };
        }
      }
    }
  }

  if (!hasActiveGame) {
    // #退出 在没有激活小游戏时也要有稳定语义，不能再落到“未识别小游戏”分支。
    // 这里顺手关闭目录态，并彻底清掉可能残留的小游戏状态。
    // 否则后端虽然判断“当前没有进行中的小游戏”，前端仍可能继续拿着旧 miniGame 状态挂面板。
    if (isForceQuitMiniGameCommand(input.playerMessage)) {
      clearMiniGameCatalog(state);
      /**
       * ★ 任务进行中但任务面板已丢失（被插件顶掉 / 被清空）时，用户输入 #退出 必须能放弃任务。
       *   旧实现在这里只清小游戏残留并回「当前没有进行中的小游戏」，
       *   vars.activeFreeTask 没被清理 → 后端继续任务模式，用户根本无法退出任务。
       */
      const abandonedTaskOnBlankPanel = isActiveFreeTaskDoing(state)
        ? abandonActiveFreeChapterTaskEvent(state)
        : null;
      clearMiniGameSession(root);
      // 已经显式退出过小游戏后，后续普通文本只能回到主线，
      // 只有再次显式输入 #钓鱼 / #战斗 / 目录选择时才允许重新进入。
      suppressPassiveMiniGameReentry(root);
      return {
        intercepted: true,
        runtime: root,
        message: {
          role: scalarText(input.world?.narratorRole?.name) || "旁白",
          roleType: "narrator",
          eventType: "on_mini_game_abort",
          content: abandonedTaskOnBlankPanel
            ? `你已放弃任务【${scalarText(abandonedTaskOnBlankPanel.title) || "当前任务"}】，当前可继续回到主线剧情。`
            : "当前没有进行中的小游戏。若要进入小游戏，请输入 #+小游戏名称，如 #钓鱼。",
          meta: { miniGameCatalog: asRecord(state.miniGameCatalog) },
        },
      };
    }

    if (isMiniGameCatalogCommand(input.playerMessage)) {
      const catalog = openMiniGameCatalog(state);
      return {
        intercepted: true,
        runtime: root,
        message: {
          role: scalarText(input.world?.narratorRole?.name) || "旁白",
          roleType: "narrator",
          eventType: "on_mini_game_catalog",
          content: buildMiniGameCatalogNarration(),
          meta: { miniGameCatalog: catalog },
        },
      };
    }

    // #卖出 是全局命令（不依赖小游戏），商城改为小游戏形式由 detectGameTrigger 进入
    if (isSellCommand(input.playerMessage)) {
      return handleSellCommand(input, state, root);
    }

    const catalogSelection = resolveMiniGameCatalogSelection(state, input.playerMessage);
    if (catalogSelection.attempted && !catalogSelection.detected) {
      const catalog = openMiniGameCatalog(state);
      return {
        intercepted: true,
        runtime: root,
        message: {
          role: scalarText(input.world?.narratorRole?.name) || "旁白",
          roleType: "narrator",
          eventType: "on_mini_game_catalog_invalid",
          content: buildMiniGameCatalogNarration("未识别到对应小游戏。"),
          meta: { miniGameCatalog: catalog },
        },
      };
    }

    const detected = catalogSelection.detected || (await detectGameTrigger(input.playerMessage, input.recentMessages, root, input.userId));
    if (!detected) return null;
    const rulebook = RULEBOOKS[detected.gameType];
    if (!rulebook) return null;
    /**
     * ★ 任务模式与插件小游戏互斥。
     *
     * 任务面板与插件小游戏共用 state.miniGame.session 这一个槽位：
     * 插件开局会把 session 整体替换成 game_type="plugin"，任务面板当场消失；
     * 插件退出时 clearMiniGameSession() 又把 session 清空，而 vars.activeFreeTask / activeTaskId 还在，
     * 于是出现「后端一直在任务模式、前端没有任务面板」的分裂状态。
     * 这里直接拦住：任务进行中不允许再开插件小游戏，并明确告诉用户怎么退出任务。
     */
    if (detected.gameType === "plugin" && isActiveFreeTaskDoing(state)) {
      const activeTaskTitle = scalarText(readActiveFreeTaskState(state).title) || "当前任务";
      const blockedNarration = `当前正在执行任务【${activeTaskTitle}】，任务面板与小游戏面板共用同一块区域，不能同时开启插件小游戏。\n继续任务行动可直接输入；若要先玩插件小游戏，请输入 #退出 放弃当前任务。`;
      console.log("[story:mini_game:task] 任务进行中，拒绝开启插件小游戏", {
        pluginId: (detected as any).pluginId,
        activeTaskTitle,
      });
      return {
        intercepted: true,
        runtime: root,
        message: {
          role: scalarText(input.world?.narratorRole?.name) || "旁白",
          roleType: "narrator",
          eventType: "on_mini_game_blocked",
          content: blockedNarration,
          meta: buildMiniGameMeta(root),
        },
      };
    }
    // 只有显式标签或目录选择真正进入小游戏时，才解除退出后的被动重进抑制。
    clearPassiveMiniGameReentrySuppression(root);
    clearMiniGameCatalog(state);
    // plugin rulebook 需要 plugin 上下文：把 detected 扩展为含 manifest 的完整对象
    const detectedAny = detected as any;
    const setupCtx = detected.gameType === "plugin"
      ? { ...input, pluginId: detectedAny.pluginId, pluginType: detectedAny.pluginType, manifest: (root as any)._pluginManifest }
      : input;
    const session = await rulebook.setup(setupCtx, gameSessionId(detected.gameType), detected.source);
    root.rulebook = {
      gameType: rulebook.gameType,
      displayName: rulebook.displayName,
      version: rulebook.version,
      goal: rulebook.goal,
      phaseOrder: rulebook.phaseOrder,
      ruleSummary: rulebook.ruleSummary,
    };
    DebugLogUtil.log("story:mini_game:agent", "识别到小游戏 root.rulebook", JSON.stringify(root.rulebook));
    root.session = session;
    root.actionLog = [];
    root.writeback = {};
    root.memorySummary = "";
    // ★ 商城小游戏开场：先调一次 AI 把开场语和类目写到 session.public_state
    //   这样 buildStartNarration 之后，前端 meta.miniGame.publicState 就有数据可显示
    let shopOpeningNarration = "";
    if (rulebook.gameType === "shop") {
      try {
        const shopResult = await resolveShopIntent(
          String(input.playerMessage || ""),
          input.userId,
          Number(input.world?.id || 0) || undefined,
        );
        if (shopResult) {
          const ps = asRecord(session.public_state);
          ps.categories = shopResult.categories;
          ps.items = shopResult.items;
          ps.narration = shopResult.narration;
          ps.last_query = String(input.playerMessage || "");
          session.public_state = ps;
          shopOpeningNarration = shopResult.narration;
        }
      } catch (e) {
        console.warn("[shop-open] 预加载失败", e);
      }
    }
    const narration = rulebook.gameType === "shop" && shopOpeningNarration
      ? shopOpeningNarration
      : buildStartNarration(rulebook, session);
    refreshRuntimeUi(root, narration, rulebook);
    pushMiniGameLog(root, {
      round: Number(session.round || 1),
      phase: scalarText(session.phase),
      actor_id: "player",
      action_id: "enter",
      action_payload_json: { source: detected.source, trigger: input.playerMessage },
      result_json: { narration },
      created_at: nowTs(),
    });
    const battleStartSpeech = rulebook.gameType === "battle"
      ? buildBattleStartSpeech(session, input)
      : null;
    const startMeta = buildMiniGameMeta(root);
    const narratorName = scalarText(input.world?.narratorRole?.name) || "旁白";
    const playerName = scalarText(input.world?.playerRole?.name) || "用户";

    // 非战斗小游戏开场走编排通道，旁白台词统一由 /game/streamlines 生成，不再在 addMessage 里直接插入
    // motive 必须包含规则说明内容，否则 AI 只拿到"小游戏开场：挖矿"这种笼统动机，无法生成规则相关的台词
    const startPendingPlan = rulebook.gameType !== "battle"
      ? buildMiniGameNarrativePlan(
        `${rulebook.displayName}规则说明回合：${narration}`,
        narration,
        false,
        narratorName,
        playerName,
        "on_mini_game_start",
      )
      : null;

    return {
      intercepted: true,
      runtime: root,
      message: {
        role: battleStartSpeech?.role || narratorName,
        roleType: battleStartSpeech?.roleType || "narrator",
        eventType: "on_mini_game_start",
        content: battleStartSpeech?.content || narration,
        meta: startMeta,
      },
      messages: battleStartSpeech
        ? attachMiniGameMeta([
          {
            role: battleStartSpeech.role,
            roleType: battleStartSpeech.roleType,
            eventType: "on_mini_game_start",
            content: battleStartSpeech.content,
          },
        ], startMeta)
        : undefined,
      pendingNarrativePlan: startPendingPlan || undefined,
    };
  }

  const gameType = scalarText(activeSession.game_type);
  let rulebook = RULEBOOKS[gameType];
  // ★ 自愈：历史脏 game_type（如 "field-survival"，不在 RULEBOOKS 里）会导致 #退出 走
  //   `if (!rulebook) return null` 分支、完全不被拦截 → 面板关不掉、tick 不断复活。
  //   若本会话 public_state.plugin_id 存在，则确为插件小游戏，归正为 canonical "plugin"。
  if (!rulebook && scalarText(asRecord(asRecord(activeSession.public_state).plugin_id)) !== "") {
    activeSession.game_type = "plugin";
    rulebook = RULEBOOKS["plugin"];
  }
  if (!rulebook) return null;
  const logMiniGameAction = (payload: {
    normalizedInput?: string;
    controlAction?: string;
    actionId?: string;
    battleActionId?: string;
    resolverSource?: string;
    resolverReason?: string;
    resultTags?: string[];
    intercepted?: boolean;
    /** AI 意图解析的真实 token 消耗（来自 MiniGameIntentService） */
    tokenUsage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number } | null;
    /** AI 意图解析的耗时（来自 MiniGameIntentService） */
    timing?: { buildMs?: number; invokeMs?: number; totalMs?: number } | null;
  }) => {
    DebugLogUtil.logMiniGameActionResolution("story:mini_game:stats", {
      gameType: rulebook.gameType,
      phase: scalarText(activeSession.phase),
      status: scalarText(activeSession.status),
      input: input.playerMessage,
      normalizedInput: payload.normalizedInput || "",
      controlAction: payload.controlAction || "",
      actionId: payload.actionId || "",
      battleActionId: payload.battleActionId || "",
      resolverSource: payload.resolverSource || "",
      resolverReason: payload.resolverReason || "",
      resultTags: payload.resultTags || [],
      intercepted: payload.intercepted,
      tokenUsage: payload.tokenUsage || null,
      timing: payload.timing || null,
    });
  };

  const controlAction = detectControlAction(input.playerMessage);
  if (controlAction === "view_status") {
    logMiniGameAction({
      normalizedInput: normalizeMiniGameActionText(input.playerMessage),
      controlAction,
      intercepted: true,
      resultTags: ["view_status"],
    });
    const narration = buildStatusNarration(root, rulebook);
    refreshRuntimeUi(root, narration, rulebook);
    return {
      intercepted: true,
      runtime: root,
      message: {
        role: scalarText(input.world?.narratorRole?.name) || "旁白",
        roleType: "narrator",
        eventType: "on_mini_game_status",
        content: narration,
        meta: buildMiniGameMeta(root),
      },
    };
  }
  if (controlAction === "view_rules") {
    logMiniGameAction({
      normalizedInput: normalizeMiniGameActionText(input.playerMessage),
      controlAction,
      intercepted: true,
      resultTags: ["view_rules"],
    });
    const narration = buildRuleNarration(rulebook);
    refreshRuntimeUi(root, narration, rulebook);
    return {
      intercepted: true,
      runtime: root,
      message: {
        role: scalarText(input.world?.narratorRole?.name) || "旁白",
        roleType: "narrator",
        eventType: "on_mini_game_rule",
        content: narration,
        meta: buildMiniGameMeta(root),
      },
    };
  }
  if (controlAction === "suspend") {
    logMiniGameAction({
      normalizedInput: normalizeMiniGameActionText(input.playerMessage),
      controlAction,
      intercepted: true,
      resultTags: ["suspend"],
    });
    activeSession.status = "suspended";
    const narration = `小游戏已暂停。输入“恢复小游戏”或“继续”可返回当前局面。`;
    refreshRuntimeUi(root, narration, rulebook);
    return {
      intercepted: true,
      runtime: root,
      message: {
        role: scalarText(input.world?.narratorRole?.name) || "旁白",
        roleType: "narrator",
        eventType: "on_mini_game_suspend",
        content: narration,
        meta: buildMiniGameMeta(root),
      },
    };
  }
  if (controlAction === "resume") {
    if (scalarText(activeSession.status) === "suspended") {
      logMiniGameAction({
        normalizedInput: normalizeMiniGameActionText(input.playerMessage),
        controlAction,
        intercepted: true,
        resultTags: ["resume"],
      });
      activeSession.status = "active";
      if (activeSession.pending_exit) {
        activeSession.pending_exit = false;
      }
      const narration = rulebook.gameType === "fishing"
        ? "继续钓鱼吧，直接在聊天框输入“抛竿”“收杆”或“继续钓鱼”。"
        : buildStatusNarration(root, rulebook);
      refreshRuntimeUi(root, narration, rulebook);
      return {
        intercepted: true,
        runtime: root,
        message: {
          role: scalarText(input.world?.narratorRole?.name) || "旁白",
          roleType: "narrator",
          eventType: "on_mini_game_resume",
          content: narration,
          meta: buildMiniGameMeta(root),
        },
      };
    }
  }

  if (isForceQuitMiniGameCommand(input.playerMessage)) {
    DebugLogUtil.log("story:mini_game:agent", "#退出 强制结束小游戏");
    logMiniGameAction({
      normalizedInput: normalizeMiniGameActionText(input.playerMessage),
      controlAction: "force_quit",
      intercepted: true,
      resultTags: ["force_quit"],
    });
    const abandonedTask = rulebook.gameType === "task"
      ? abandonActiveFreeChapterTaskEvent(state)
      : null;
    activeSession.status = "aborted";
    activeSession.phase = "settling";
    activeSession.result = "aborted";
    activeSession.finish_reason = "用户使用 #退出 强制结束小游戏";
    activeSession.pending_exit = false;
    const narration = abandonedTask
      ? `你已放弃任务【${scalarText(abandonedTask.title) || "当前任务"}】，当前可继续回到主线剧情。`
      : `你已强制退出 ${rulebook.displayName}，当前可继续回到主线剧情。`;
    refreshRuntimeUi(root, narration, rulebook);
    // 生成退出播报后，立刻清空小游戏运行态，避免后续普通输入再次被旧小游戏上下文误触发。
    // 先取出 plugin_id（clearMiniGameSession 会清空 root.session，之后就读不到了）
    const exitingPluginId = scalarText(asRecord(activeSession.public_state).plugin_id);
    clearMiniGameSession(root);
    /**
     * ★ 退出插件/小游戏后自愈任务面板。
     *   任务面板与插件小游戏共用 state.miniGame.session，退出时 clearMiniGameSession 会把 session 清空；
     *   若任务仍在进行（vars.activeFreeTask.status==="doing"），必须立刻按任务状态重建面板，
     *   否则会出现「后端任务模式还在跑、前端却没有任何任务面板」的分裂状态。
     */
    const restoredTaskPanel = ensureFreeTaskMiniGameState(state);
    if (restoredTaskPanel) {
      console.log("[story:mini_game:task] 小游戏退出后已恢复任务面板", {
        sessionId: input.sessionId,
      });
    }
    // 退出后进入主线阶段，只允许显式 #小游戏 / #钓鱼 这类命令重新进入，禁止被动再次命中。
    suppressPassiveMiniGameReentry(root);
    // ★ 同步清空插件数据表里的 plugin_state：否则 /plugin/tick 的 heal 守卫会把它当成
    //   「游戏仍在进行」而复活面板（#退出 后一闪重开的核心根因之一）。与 root.miniGameClosedAt
    //   墓碑双保险，彻底断掉「关了又重开」。
    // sessionId 为 undefined 时（debug 路径）跳过，因为没有数据库 session 可匹配。
    if (exitingPluginId && input.sessionId) {
      try {
        await removePluginData(
          { userId: input.userId, sessionId: input.sessionId, pluginId: exitingPluginId },
          "plugin_state",
        );
      } catch {
        /* 清理失败不阻断退出流程 */
      }
    }
    return {
      intercepted: true,
      runtime: root,
      message: {
        role: scalarText(input.world?.narratorRole?.name) || "旁白",
        roleType: "narrator",
        eventType: "on_mini_game_abort",
        content: narration,
        meta: buildMiniGameMeta(root),
      },
    };
  }
  /**
   * “任务”只复用小游戏面板展示信息。
   *
   * 这里故意不拦截普通文本输入，让任务推进继续走主线的事件进度检测与编排流程。
   * 只有显式输入 #退出 时，才把它当作“放弃当前任务”处理。
   */
  if (rulebook.gameType === "task" && !controlAction && !isForceQuitMiniGameCommand(input.playerMessage)) {
    return null;
  }
  if (scalarText(activeSession.status) === "suspended") {
    logMiniGameAction({
      normalizedInput: normalizeMiniGameActionText(input.playerMessage),
      intercepted: true,
      resultTags: ["blocked_suspended"],
    });
    const narration = "当前小游戏已暂停。请先输入“恢复小游戏”或“继续”，然后再执行局内动作。";
    refreshRuntimeUi(root, narration, rulebook);
    return {
      intercepted: true,
      runtime: root,
      message: {
        role: scalarText(input.world?.narratorRole?.name) || "旁白",
        roleType: "narrator",
        eventType: "on_mini_game_blocked",
        content: narration,
        meta: buildMiniGameMeta(root),
      },
    };
  }

  const options = rulebook.options(activeSession);
  if (isTextInputMiniGame(rulebook.gameType)) {
    const textInput = normalizeInlineText(input.playerMessage);
    const normalizedInput = normalizeMiniGameActionText(input.playerMessage);
    if (!textInput) {
      logMiniGameAction({
        normalizedInput,
        intercepted: true,
        resultTags: ["invalid_empty_input"],
      });
      const narration = `当前仍在 ${rulebook.displayName} 中，请直接输入你的方案。${buildMiniGameInputHint(rulebook)}。`;
      refreshRuntimeUi(root, narration, rulebook);
      return {
        intercepted: true,
        runtime: root,
        message: {
          role: scalarText(input.world?.narratorRole?.name) || "旁白",
          roleType: "narrator",
          eventType: "on_mini_game_invalid",
          content: narration,
          meta: buildMiniGameMeta(root),
        },
      };
    }
    const beforePublicState = deepCloneRecord(asRecord(activeSession.public_state));
    const beforeHiddenState = deepCloneRecord(asRecord(activeSession.hidden_state));
    const beforeResourceState = deepCloneRecord(asRecord(activeSession.resource_state));
    let step: MiniGameStepResult;
    if (rulebook.gameType === "plugin") {
      // ★ 插件小游戏：走通用 plugin rulebook（applyAction 内部调 executePluginAction）
      const pluginActionId = normalizeMiniGameActionText(input.playerMessage);
      step = (await rulebook.applyAction(activeSession, pluginActionId, input)) as MiniGameStepResult;
      logMiniGameAction({
        normalizedInput,
        actionId: pluginActionId,
        resolverSource: "plugin",
        intercepted: true,
        resultTags: step.resultTags || [],
      });
    } else if (rulebook.gameType === "battle") {
      const aiBattleAction = await resolveBattleActionByAgent(
        activeSession,
        rulebook,
        input,
        scalarText(asRecord(root.ui).narration),
      );
      const battleAction = aiBattleAction || resolveBattleTextAction(activeSession, input.playerMessage);
      if (!battleAction) {
        logMiniGameAction({
          normalizedInput,
          resolverSource: "rule",
          intercepted: true,
          resultTags: ["invalid_battle_input"],
        });
        const narration = `当前战斗只接受文字战斗指令。${buildMiniGameInputHint(rulebook)}。`;
        refreshRuntimeUi(root, narration, rulebook);
        return {
          intercepted: true,
          runtime: root,
          message: {
            role: scalarText(input.world?.narratorRole?.name) || "旁白",
            roleType: "narrator",
            eventType: "on_mini_game_invalid",
            content: narration,
            meta: buildMiniGameMeta(root),
          },
        };
      }
      if (battleAction.actionId === "view_status") {
        logMiniGameAction({
          normalizedInput,
          battleActionId: battleAction.actionId,
          resolverSource: aiBattleAction?.resolverSource || "rule",
          resolverReason: aiBattleAction?.resolverReason || "",
          intercepted: true,
          resultTags: ["view_status"],
          tokenUsage: aiBattleAction?.logMeta?.tokenUsage || null,
          timing: aiBattleAction?.logMeta?.timing || null,
        });
        const narration = buildStatusNarration(root, rulebook);
        refreshRuntimeUi(root, narration, rulebook);
        return {
          intercepted: true,
          runtime: root,
          message: {
            role: scalarText(input.world?.narratorRole?.name) || "旁白",
            roleType: "narrator",
            eventType: "on_mini_game_status",
            content: narration,
            meta: buildMiniGameMeta(root),
          },
        };
      }
      step = battleStep(activeSession, battleAction.actionId, input);
      logMiniGameAction({
        normalizedInput,
        battleActionId: battleAction.actionId,
        resolverSource: aiBattleAction?.resolverSource || "rule",
        resolverReason: aiBattleAction?.resolverReason || "",
        intercepted: true,
        resultTags: step.resultTags || [],
        tokenUsage: aiBattleAction?.logMeta?.tokenUsage || null,
        timing: aiBattleAction?.logMeta?.timing || null,
      });
    } else if (rulebook.gameType === "research_skill") {
      step = evaluateResearchSkillInput(activeSession, input);
      logMiniGameAction({
        normalizedInput,
        intercepted: true,
        resultTags: step.resultTags || [],
      });
    } else if (rulebook.gameType === "shop") {
      step = await evaluateShopInput(activeSession, input);
      logMiniGameAction({
        normalizedInput,
        intercepted: true,
        resultTags: step.resultTags || [],
      });
    } else if (rulebook.gameType === "inventory") {
      step = evaluateInventoryInput(activeSession, input);
      logMiniGameAction({
        normalizedInput,
        intercepted: true,
        resultTags: step.resultTags || [],
      });
    } else if (rulebook.gameType === "alchemy") {
      step = evaluateAlchemyInput(activeSession, input);
      logMiniGameAction({
        normalizedInput,
        intercepted: true,
        resultTags: step.resultTags || [],
      });
    } else {
      step = evaluateEquipmentInput(activeSession, input);
      logMiniGameAction({
        normalizedInput,
        intercepted: true,
        resultTags: step.resultTags || [],
      });
    }
    const stateDelta = {
      public_state: buildStateDelta(beforePublicState, asRecord(activeSession.public_state)),
      hidden_state: buildStateDelta(beforeHiddenState, asRecord(activeSession.hidden_state)),
      resource_state: buildStateDelta(beforeResourceState, asRecord(activeSession.resource_state)),
    };
    if (step.writeback && Object.keys(step.writeback).length) {
      root.writeback = step.writeback;
      applyMiniGameWriteback(state, step.writeback);
    }
    if (scalarText(step.memorySummary)) {
      root.memorySummary = scalarText(step.memorySummary);
    }
    const narration = scalarText(step.narration) || `${rulebook.displayName}继续进行中。`;
    refreshRuntimeUi(root, narration, rulebook);
    const ui = asRecord(root.ui);
    ui.last_state_delta = stateDelta;
    ui.reward_summary = step.rewardSummary || {};
    ui.memory_summary = scalarText(step.memorySummary);
    root.ui = ui;
    pushMiniGameLog(root, {
      round: Number(activeSession.round || 1),
      phase: scalarText(activeSession.phase),
      actor_id: "player",
      action_id: "text_input",
      action_payload_json: { input: input.playerMessage },
      rng_used: step.rngUsed || [],
      result_json: {
        narration,
        resultTags: step.resultTags || [],
        stateDelta,
        rewardSummary: step.rewardSummary || {},
        writebackDelta: step.writeback || {},
        memorySummary: scalarText(step.memorySummary),
      },
      created_at: nowTs(),
    });
    const eventType = scalarText(activeSession.status) === "finished" || scalarText(activeSession.status) === "aborted"
      ? "on_mini_game_finish"
      : "on_mini_game";
    const stepMeta = buildMiniGameMeta(root);
    const stepMessages = await resolveMiniGameStepMessages(input, rulebook, root, step);
    const pendingPlanWithMentor = buildPendingPlanWithMentorSpeech(
      step.pendingNarrativePlan,
      stepMessages,
      scalarText(input.world?.narratorRole?.name) || "旁白",
      scalarText(input.world?.playerRole?.name) || "用户",
    );
    return {
      intercepted: true,
      runtime: root,
      message: {
        role: step.speakerRole || scalarText(input.world?.narratorRole?.name) || "旁白",
        roleType: step.speakerRoleType || "narrator",
        eventType,
        content: narration,
        meta: stepMeta,
      },
      messages: stepMessages?.length ? attachMiniGameMeta(stepMessages, stepMeta) : undefined,
      pendingNarrativePlan: pendingPlanWithMentor,
    };
  }
  const ruleActionId = normalizeActionId(input.playerMessage, options);
  // 挖矿、修炼等小游戏也需要 AI 参与动作解析，避免规则模糊匹配导致误判
  // （例如"挖"被模糊匹配到"精挖"而非"开采"）
  // 精确匹配（action_id 或 label 完全相等）优先于 AI，避免 AI 误判明确的按钮/别名输入
  const isExactRuleMatch = ruleActionId && options.some(
    (item) => input.playerMessage === item.action_id || input.playerMessage === item.label
    || (item.aliases || []).some((alias) => alias === input.playerMessage),
  );
  const aiIntent = isExactRuleMatch ? null : await resolveMiniGameIntentByAi({
    userId: input.userId,
    worldId: Number(input.world?.id || 0) || undefined,
    gameType: rulebook.gameType,
    phase: scalarText(activeSession.phase),
    status: scalarText(activeSession.status),
    publicStateSummary: summarizePublicState(asRecord(activeSession.public_state), asArray(input.state.inventory)),
    latestNarration: scalarText(asRecord(root.ui).narration),
    userInput: input.playerMessage,
    options: options.map((item) => ({
      actionId: item.action_id,
      label: item.label,
      desc: item.desc,
      aliases: item.aliases || [],
    })),
  });
  // AI 结果优先于模糊规则匹配，但精确匹配（按钮、别名、角色名）优先于 AI，
  // 避免"云韵"这类明确的角色名输入被模型误判。
  let actionId = isExactRuleMatch
    ? ruleActionId
    : (aiIntent?.actionId || ruleActionId || "");
  // change_mineral 需要 AI 解析出的目标矿物名，编进 actionId 传给 step 函数
  // （参照 battle 的 attack:目标id 模式）
  if (actionId === "change_mineral" && aiIntent?.targetName) {
    actionId = `change_mineral:${aiIntent.targetName.trim()}`;
  }
  if (!actionId) {
    logMiniGameAction({
      normalizedInput: normalizeMiniGameActionText(input.playerMessage),
      resolverSource: aiIntent ? "ai" : "rule",
      resolverReason: aiIntent?.reason || "",
      intercepted: true,
      resultTags: ["invalid_action"],
      tokenUsage: aiIntent?.logMeta?.tokenUsage || null,
      timing: aiIntent?.logMeta?.timing || null,
    });
    // AI 已经识别出原因（如"暗核不在物品栏中"），直接用 AI 的自然语言回复用户，
    //   而不是硬编码"合法动作列表"提示。这样用户得到贴合上下文的具体原因。
    const narration = (aiIntent?.reason && aiIntent.reason.trim())
      ? aiIntent.reason.trim()
      : `当前仍在 ${rulebook.displayName} 中，请先完成、暂停或退出小游戏。`;
    refreshRuntimeUi(root, narration, rulebook);
    return {
      intercepted: true,
      runtime: root,
      message: {
        role: scalarText(input.world?.narratorRole?.name) || "旁白",
        roleType: "narrator",
        eventType: "on_mini_game_invalid",
        content: narration,
        meta: buildMiniGameMeta(root),
      },
    };
  }

  const beforePublicState = deepCloneRecord(asRecord(activeSession.public_state));
  const beforeHiddenState = deepCloneRecord(asRecord(activeSession.hidden_state));
  const beforeResourceState = deepCloneRecord(asRecord(activeSession.resource_state));
  const step = await rulebook.applyAction(activeSession, actionId, input);
  logMiniGameAction({
    normalizedInput: normalizeMiniGameActionText(input.playerMessage),
    actionId,
    resolverSource: aiIntent ? "ai" : "rule",
    resolverReason: aiIntent?.reason || "",
    intercepted: true,
    resultTags: step.resultTags || [],
    tokenUsage: aiIntent?.logMeta?.tokenUsage || null,
    timing: aiIntent?.logMeta?.timing || null,
  });
  const stateDelta = {
    public_state: buildStateDelta(beforePublicState, asRecord(activeSession.public_state)),
    hidden_state: buildStateDelta(beforeHiddenState, asRecord(activeSession.hidden_state)),
    resource_state: buildStateDelta(beforeResourceState, asRecord(activeSession.resource_state)),
  };
  if (step.writeback && Object.keys(step.writeback).length) {
    root.writeback = step.writeback;
    applyMiniGameWriteback(state, step.writeback);
  }
  if (scalarText(step.memorySummary)) {
    root.memorySummary = scalarText(step.memorySummary);
  }
  const narration = scalarText(step.narration) || `${rulebook.displayName}继续进行中。`;
  refreshRuntimeUi(root, narration, rulebook);
  const ui = asRecord(root.ui);
  ui.last_state_delta = stateDelta;
  ui.reward_summary = step.rewardSummary || {};
  ui.memory_summary = scalarText(step.memorySummary);
  root.ui = ui;
  pushMiniGameLog(root, {
    round: Number(activeSession.round || 1),
    phase: scalarText(activeSession.phase),
    actor_id: "player",
    action_id: actionId,
    action_payload_json: { input: input.playerMessage },
    rng_used: step.rngUsed || [],
    result_json: {
      narration,
      resultTags: step.resultTags || [],
      stateDelta,
      rewardSummary: step.rewardSummary || {},
      writebackDelta: step.writeback || {},
      memorySummary: scalarText(step.memorySummary),
    },
    created_at: nowTs(),
  });

  const eventType = scalarText(activeSession.status) === "finished" || scalarText(activeSession.status) === "aborted"
    ? "on_mini_game_finish"
    : "on_mini_game";
  const stepMeta = buildMiniGameMeta(root);
  const stepMessages = await resolveMiniGameStepMessages(input, rulebook, root, step);
  const pendingPlanWithMentor = buildPendingPlanWithMentorSpeech(
    step.pendingNarrativePlan,
    stepMessages,
    scalarText(input.world?.narratorRole?.name) || "旁白",
    scalarText(input.world?.playerRole?.name) || "用户",
  );
  return {
    intercepted: true,
    runtime: root,
    message: {
      role: step.speakerRole || scalarText(input.world?.narratorRole?.name) || "旁白",
      roleType: step.speakerRoleType || "narrator",
      eventType,
      content: narration,
      meta: stepMeta,
    },
    messages: stepMessages?.length ? attachMiniGameMeta(stepMessages, stepMeta) : undefined,
    pendingNarrativePlan: pendingPlanWithMentor,
  };
}
