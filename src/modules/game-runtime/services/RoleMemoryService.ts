/**
 * RoleMemoryService —— 角色长期记忆池（L2）的写入与查询
 *
 * # 这张表是干嘛的
 *
 * 它是【每个角色各自的长期私人笔记本】，用来补两个洞：
 *
 *   state.memoryFacts 只有 8 条、全员共享一本账 ——
 *     · 洞一（容量）：新事实进来就把旧事实挤出去，NPC 几十轮后必然失忆；
 *     · 洞二（隔离）：张三的秘密李四也读得到，角色认知没法区分。
 *
 * t_role_memory 就是被挤出去之后仍能按角色各自索回来的那部分。
 *
 * # 一行记什么（唯一判据）
 *
 *   一个角色在毫无上下文的情况下读到这句话，
 *   能不能明白「我知道了一件什么事」？
 *
 *   能 → 记。不能 → 不记。
 *
 * | ✅ 该记（脱离上下文仍成立） | ❌ 不该记（依赖上下文 / 不是事实） |
 * |---|---|
 * | 赤眉老人答应替白锦儿担保 | 他点了点头 |
 * | 白锦儿已炼化第三层火种 | 更新全部人的当前行为 |
 * | 用户持有玄铁重剑 | 状态更新：「xxx」 |
 * | 黑风寨与云火月结下梁子 | 那个东西拿走了 |
 *
 * 关键区别在于【主体】与【可理解性】：
 * - 必须带明确主体（谁对谁做了什么），不能是"他""它""那个东西"；
 * - 必须是已发生过的事，不是元指令、不是操作请求、不是对话片段。
 *
 * # 内容由谁产出
 *
 * 一律由记忆管理器 AI 凝练产出（`scheduleSessionMemoryRefresh` →
 * `onResolved` → `persistRoleMemoryFacts`）。
 * 代码侧【不许】用关键词穷举拼句子往里写 —— 那样既丢了语境，也不成事实。
 * 历史上这么干过，产出过 `状态更新：「更新全部人的当前行为」` 这种谁都看不懂的记录。
 *
 * # 归属判定（按角色名匹配事实句）
 *   - fact 含用户角色名 → subjectType=user, subjectId='user'（谁都能读）
 *   - fact 含某 NPC 名   → subjectType=npc_self, subjectId=角色名（仅本人可读）
 *   - 谁的名字都没有     → subjectType=world, subjectId='__world__'（世界共享）
 *
 *   ⚠️ 空串曾被用来表示"世界共享"，但它同时也是"归属判定失败"的兜底值，
 *      两者共用同一个值导致漏判记录对全体角色广播。现统一用 __world__ 显式占位，
 *      读取侧绝不放行空串。
 *
 * # 查询纪律（防串戏）
 *   发言器只取 subjectId IN (说话人名, 'user', '__world__') 的记忆，
 *   且限制 sourceTurn <= lastMessageId（回溯截止线），防止读到回溯点之后的事。
 */

import { getGameDb } from "@/lib/gameEngine";

export interface RoleMemoryRow {
  id?: number;
  sessionId: string;
  storyId: string;
  chapterId?: string | null;
  subjectType: "npc_self" | "user" | "world" | "relation" | string;
  subjectId: string;
  content: string;
  importance?: number;
  sourceTurn?: number | null;
  createdAt?: number;
  lastHitAt?: number;
  hitCount?: number;
  // ★ P2: 向量（float32 小端 BLOB，维度由当前向量模型决定，默认 m3e-small 512d）
  vec?: Buffer | Buffer[] | null;
}

const MAX_CONTENT_LEN = 80;
const MAX_WRITE_PER_TURN = 3;

/**
 * 世界级主体的显式占位符。
 *
 * 不能再用空字符串标识"世界事实"：读取条件 whereIn("subjectId", [角色名, "user", ""])
 * 里空串既表示"世界共享"，又可能表示"漏判兜底"，两者语义完全不同却共用同一个值，
 * 导致任何一条归属判定失败的事实都会自动广播给全体角色 —— 这跟防串戏的初衷相悖。
 */
export const WORLD_SUBJECT_ID = "__world__";

/**
 * 写入准入阀：判断一句话值不值得作为"角色长期记忆"存下来。
 *
 * t_role_memory 的定位是【角色的长期私人笔记本】——每一行都必须是
 * 脱离上下文后仍能独立成立的叙事事实。判据只有一条：
 *
 *   角色在毫无上下文的情况下读到这句话，能不能明白"我知道了一件什么事"？
 *
 * 以下三类一律拒收：
 *   1. 元操作指令 —— 用户在 @记忆管理 后面写的"更新全部人的当前行为""刷新面板"，
 *      这不是发生过的事，是对系统的操作请求，写进记忆等于污染。
 *   2. 过短碎片 —— 低于 6 字的残句（多为 AI 截断或列表符号），语义不成立。
 *   3. 结构垃圾 —— 含字段名、JSON 括号等机器格式，说明上游没解析干净。
 *
 * 正则里的宾语部分必须【必选】。写成「清理\s+(记忆|缓存|数据)?」会让量词把整个分组
 * 变成可选，正则退化成裸的单词匹配，把"负责清理藏书阁的杂役"这类正常叙事也一并误杀。
 */
const META_OPERATION_PATTERNS = [
  /@\s*记忆管理/,
  /(更新|刷新|重置|同步|重算)\s*(一下|一次|下)?\s*(全部|所有|全体)?\s*(人|角色|人员|NPC|npc|面板|状态|记忆|数据)/,
  /(重置|清理)\s*(一下|一次|下)?\s*(面板|状态|记忆|数据|缓存)/,
  /重新\s*(计算|生成|统计|整理|汇总)/,
  /^\s*(刷新|重置|同步)\s*$/,
];

function isWorthyRoleMemoryFact(fact: string): boolean {
  const text = String(fact || "").trim();
  if (text.length < 6) return false;
  if (/[{}\[\]"']|\\\\|playerCardPatch|player_card_patch|summary\s*[:：]|facts\s*[:：]/.test(text)) return false;
  if (META_OPERATION_PATTERNS.some((re) => re.test(text))) return false;
  return true;
}

/** 归属判定：fact 里出现谁的名字就算谁的 */
function detectSubject(
  fact: string,
  roleNames: string[],
  playerRoleName: string,
): { subjectType: string; subjectId: string } {
  const text = String(fact || "");
  if (playerRoleName && text.includes(playerRoleName)) {
    return { subjectType: "user", subjectId: "user" };
  }
  // 长名字优先匹配，避免"云火月"里的"火月"先被短名命中导致归属错人
  const hit = [...roleNames]
    .filter((name) => name)
    .sort((a, b) => b.length - a.length)
    .find((name) => text.includes(name));
  if (hit) {
    return { subjectType: "npc_self", subjectId: hit };
  }
  return { subjectType: "world", subjectId: WORLD_SUBJECT_ID };
}

/** 一次写表的完整流水账，给上层打日志用 */
export interface RoleMemoryWriteStats {
  /** 记忆管理器 AI 产出的原始事实数 */
  received: number;
  /** 被写入准入阀拦掉的（元指令 / 碎片 / 结构垃圾） */
  rejected: number;
  /** 超过单轮上限被丢弃的 */
  truncated: number;
  /** 库里已存在、去重跳过的 */
  duplicated: number;
  /** 真正写入的 */
  written: number;
  /** 写入行的归属，看一眼就知道是落在谁头上 */
  subjects: string[];
}

/**
 * 记忆凝练完成后调用：把事实句写入 t_role_memory（带去重）。
 * 任何失败只打日志，绝不影响主链路。
 *
 * 返回流水账而不是简单的写入行数：这条链路是 fire-and-forget 的异步任务，
 * 出问题不会有任何报错，只能靠日志归因。四个计数能直接区分最关键的三种故障：
 *   received=0            → AI 压根没产出 facts（上游问题）
 *   rejected≈received     → 产出了但被准入阀全拦了（<｜hy_place▁holder▁no▁813｜>阀太严的误杀）
 *   written=0 && 其他>0   → 库里都已有 / 写入失败（DB 问题）
 */
export async function persistRoleMemoryFacts(params: {
  sessionId: string;
  storyId: string | number;
  chapterId?: string | number | null;
  roleNames: string[];
  playerRoleName: string;
  memoryFacts: string[];
  sourceTurn?: number | null;
}): Promise<RoleMemoryWriteStats> {
  const stats: RoleMemoryWriteStats = {
    received: 0,
    rejected: 0,
    truncated: 0,
    duplicated: 0,
    written: 0,
    subjects: [],
  };
  try {
    const db = getGameDb();
    const storyId = String(params.storyId || "");
    if (!storyId || !db) return stats;
    const trimmed = (params.memoryFacts || [])
      .map((f) => String(f || "").trim())
      .filter(Boolean);
      // ★ 写入准入阀：元操作指令 / 碎片 / 结构垃圾一律不落表
    const worthy = trimmed.filter(isWorthyRoleMemoryFact);
    const facts = worthy.slice(0, MAX_WRITE_PER_TURN);
    stats.received = trimmed.length;
    stats.rejected = trimmed.length - worthy.length;
    stats.truncated = worthy.length - facts.length;
    if (!facts.length) return stats;

    const now = Date.now();
    for (const fact of facts) {
      const content = fact.length > MAX_CONTENT_LEN ? fact.slice(0, MAX_CONTENT_LEN) : fact;
      const { subjectType, subjectId } = detectSubject(content, params.roleNames, params.playerRoleName);
      // 同 storyId + subjectId + content 已存在则跳过，防止 worker 每 30s 重复写
      const exists = await db("t_role_memory")
        .where({ storyId, subjectId, content })
        .first()
        .catch(() => null);
      if (exists) {
        stats.duplicated += 1;
        continue;
      }
      const [{ id: rowId }] = await db("t_role_memory").insert({
        sessionId: params.sessionId,
        storyId,
        chapterId: params.chapterId != null ? String(params.chapterId) : null,
        subjectType,
        subjectId,
        content,
        importance: 3,
        sourceTurn: params.sourceTurn ?? null,
        createdAt: now,
        lastHitAt: now,
        hitCount: 0,
      }).returning("id");
      // ★ P2: 写入后异步生成向量（失败不影响写入，vectorizeExistingRow 有 try/catch）
      void vectorizeExistingRow(Number(rowId), content);
      stats.written += 1;
      stats.subjects.push(subjectId);
    }
  } catch (err) {
    console.warn("[role-memory] persist failed:", (err as any)?.message || String(err));
  }
  return stats;
}

// ============================================================================
// 召回档位与回溯水位
// ============================================================================

/**
 * 单档召回预算。
 *
 * 依据 md/curr_design/剧情编排/角色发言/V1/角色发言-深度思考(查历史).md §4.4：
 * 「开关 × 路由档」的组合收敛成一张表，避免调用点各拼一套数字。
 */
export interface RoleMemoryRecallBudget {
  /** 最终注入 prompt 的条数 */
  limit: number;
  /** 字符预算（不是 token） */
  charBudget: number;
  /** SQL 粗筛候选上限，保护最坏情况下的内存峰值 */
  maxCandidates: number;
}

export const ROLE_MEMORY_RECALL_MATRIX: Record<"off" | "onStandard" | "onCompact" | "onFast", RoleMemoryRecallBudget> = {
  // 关闭：维持改造前的原配额，零回归
  off: { limit: 3, charBudget: 200, maxCandidates: 500 },
  // 开启 · standard（premium 非 compact）：主力档位
  onStandard: { limit: 5, charBudget: 300, maxCandidates: 500 },
  // 开启 · compact：弱模型少给
  onCompact: { limit: 3, charBudget: 200, maxCandidates: 400 },
  // 开启 · fast：补一点，不加太多延迟
  onFast: { limit: 2, charBudget: 120, maxCandidates: 300 },
};

/**
 * 重要性阈值下限。
 *
 * 2 是参数卡合成冷启动事实的固定分值（synthesizeBootstrapFact → importance: 2），
 * 阈值一旦调到 3 以上，角色的"会什么/带着什么"会被整体滤掉，
 * 开了深度回忆反而比不开更失忆。
 */
export const ROLE_MEMORY_MIN_IMPORTANCE = 2;

/**
 * 解析「回溯水位」（全局消息 ID 上限）。
 *
 * 为什么必须收敛到一处：
 *   写入侧与读取侧曾各自去猜 state.lastMessageId，而 state 里根本没有这个键
 *   （实测 29 个会话全空），于是 t_role_memory.sourceTurn 全表 NULL、
 *   回溯保护形同虚设。现在统一按同一优先级取：
 *     1. 本轮上下文的真实消息 id（recentMessages 里最大的 messageId）—— 最准，
 *        回溯删消息后它会自动变小；
 *     2. state.memoryCursor.lastMessageId —— 记忆游标，后台刷新链路一直在维护；
 *     3. 都没有 → null（不设上限，兼容冷启动与调试路径）。
 */
export function resolveRecallSourceTurnCap(input: {
  state?: Record<string, any> | null;
  recentMessages?: Array<{ messageId?: number | null }> | null;
}): number | null {
  const maxMessageId = (Array.isArray(input.recentMessages) ? input.recentMessages : [])
    .reduce((max, item) => {
      const id = Number(item?.messageId || 0);
      return Number.isFinite(id) && id > max ? id : max;
    }, 0);
  if (maxMessageId > 0) return maxMessageId;

  const rawCursor = input.state?.memoryCursor;
  const cursor = rawCursor && typeof rawCursor === "object" && !Array.isArray(rawCursor)
    ? rawCursor as Record<string, any>
    : {};
  const cursorId = Number(cursor.lastMessageId || 0);
  return Number.isFinite(cursorId) && cursorId > 0 ? cursorId : null;
}

/**
 * 粗筛公共条件：可见性 + 回溯水位 + 重要性阈值。
 *
 * 两条读取路径（SQL 兜底 / 向量召回）必须共用同一份条件，
 * 否则总有一侧会漏掉防串戏或回溯保护。
 */
function applyRoleMemoryScopeFilter(
  query: any,
  params: {
    storyId: string;
    speakerName: string;
    sourceTurnCap?: number | null;
    importanceMin?: number;
    requireVec?: boolean;
  },
): any {
  let q = query
    .where({ storyId: params.storyId })
    // 归属可见性：自己的 + 关于用户的 + 世界共享的；绝不放行空串（见文件头注释）
    .whereIn("subjectId", [params.speakerName, "user", WORLD_SUBJECT_ID]);
  if (params.requireVec) {
    q = q.whereNotNull("vec");
  }
  const importanceMin = Number(params.importanceMin || 0);
  if (importanceMin > 0) {
    q = q.where("importance", ">=", importanceMin);
  }
  const cap = Number(params.sourceTurnCap);
  if (Number.isFinite(cap) && cap > 0) {
    // ★ 存量兼容：修复前写入的行 sourceTurn 是 NULL（水位未知），这里放行；
    //   只有真正带水位的新行才做 <= cap 过滤，保证回溯后读不到"未来分支"。
    q = q.where(function (this: any) {
      this.whereNull("sourceTurn").orWhere("sourceTurn", "<=", cap);
    });
  }
  return q;
}

/**
 * 同义记忆判定阈值（字符 bigram Dice 系数）—— 分两档。
 *
 * 定这两档的依据（2026-12-28 用真实运行库 story 50/51 共 504 行、逐对人工核对）：
 *
 * - **高置信 >= 0.5**：实测这个区间【没有】假阳性，全是「同一件事被记忆凝练反复写了两遍」
 *   （0.7~0.9 区间清一色是「油料分配」「抵达无人小镇」「弩箭未回收」这类纯复述），
 *   直接判重复。
 * - **中置信 0.35 ~ 0.5**：这个区间既有真同义也有不同事实，必须再加一道判据。
 *   要抓的真同义：3758「规定持械者限三句话…」vs 3755「限定缚犯回答三句话…」= 0.462；
 *   要挡的不同事实：3488「归还半桶油+两发荧光石，油账两清」vs 3485「…从褚澈处获得一桶油」= 0.413。
 *   光看相似度无法兼顾（要抓的 0.462 < 要挡的 0.413 之外的其它例子），
 *   所以这一档要求【两句的数字集合完全一致】才判重复 —— 实测数字不同的 94 组里
 *   多数是「同事实的详细版/简略版」（保守漏判，可接受）或真正的状态/数量变化（保护正确）。
 * - **< 0.35**：不判重复，误删风险陡增。
 *
 * ★ 为什么不靠"角色名集合不同"来保护：实测 >= 0.5 的行对里角色名集合不同的 23 组
 *   全部是「一条是另一条的扩展」（多提了一句某人），不是主语换了，按名字保护只会放过真重复。
 */
export const ROLE_MEMORY_DEDUPE_THRESHOLD = 0.5;

/** 中置信下限：0.35 ~ 0.5 之间需要「数字集合一致」才判重复（见上面的实测依据） */
export const ROLE_MEMORY_DEDUPE_LOW_THRESHOLD = 0.35;

/** 归一化记忆文本：去掉标点与空白，只留中英文数字。 */
function normalizeMemoryText(text: unknown): string {
  return String(text || "").replace(/[\s，。；、：:；,.;!?！？"'“”‘’（）()【】\[\]—\-…·]/g, "");
}

/** 字符 bigram 集合（中文按字切，够用且不需要分词依赖） */
function buildMemoryBigrams(text: unknown): Set<string> {
  const normalized = normalizeMemoryText(text);
  const set = new Set<string>();
  for (let i = 0; i < normalized.length - 1; i++) set.add(normalized.slice(i, i + 2));
  return set;
}

/**
 * 两条记忆的内容相似度（Dice 系数 = 2|A∩B| / (|A|+|B|)）。
 *
 * 为什么不直接用向量余弦：SQL 兜底路径存在的意义就是"向量不可用"，
 * 那条路径上必须有一个不依赖 embedding 的纯文本判据。
 */
export function memoryContentSimilarity(a: unknown, b: unknown): number {
  const setA = buildMemoryBigrams(a);
  const setB = buildMemoryBigrams(b);
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const gram of setA) if (setB.has(gram)) intersection += 1;
  return (2 * intersection) / (setA.size + setB.size);
}

/**
 * 抽取句中的数量词（阿拉伯数字 + 中文数词），用于中置信区间的保护判据。
 *
 * 为什么用「集合」而不是「序列」：两条记忆常把同一个数量写在不同位置
 * （「十分钟内抬走」vs「抬走…十分钟内」），顺序不该影响判定。
 */
function extractNumberTokens(text: unknown): string {
  const raw = String(text || "");
  const tokens: string[] = [];
  for (const matched of raw.matchAll(/\d+/g)) tokens.push(matched[0]);
  for (const ch of raw) {
    if ("零一二两三四五六七八九十百千万半".includes(ch)) tokens.push(ch);
  }
  return [...new Set(tokens)].sort().join("|");
}

/**
 * 判定两条记忆是否是「同一件事被写了两遍」。
 *
 * 两档规则见 ROLE_MEMORY_DEDUPE_THRESHOLD 的注释：
 * >= 0.5 直接判重复；0.35 ~ 0.5 还要数字集合一致；< 0.35 不判。
 */
export function isSameMemoryFact(a: RoleMemoryRow, b: RoleMemoryRow): boolean {
  const similarity = memoryContentSimilarity(a?.content, b?.content);
  if (similarity >= ROLE_MEMORY_DEDUPE_THRESHOLD) return true;
  if (similarity < ROLE_MEMORY_DEDUPE_LOW_THRESHOLD) return false;
  return extractNumberTokens(a?.content) === extractNumberTokens(b?.content);
}

/**
 * 在已选条目里找「和 row 是同一件事」的条目下标，没有则返回 -1。
 *
 * 只做「同一批召回结果内部」的比对，不跨轮、不扫全库：
 * 跨库去重既贵（2GB 库全表扫）又危险（会把本轮该读的历史误判成重复）。
 */
function findSameFactIndex(picked: RoleMemoryRow[], row: RoleMemoryRow): number {
  for (let i = 0; i < picked.length; i++) {
    if (isSameMemoryFact(picked[i], row)) return i;
  }
  return -1;
}

/**
 * 同义行撞车时，row 是否应该顶替已选的 existing。
 *
 * 规则：**新的赢；同一时刻取更长的**。
 * - 记忆是随剧情推进的，状态会变（"手弩破损" → "手弩已修复"）。
 *   两条字面高度相似时，晚写入的那条才是当前状态，保留它天然正确，
 *   所以这里【不需要】再额外加"否定词/数字不同"的保护——那些场景全都被"新的赢"覆盖了。
 * - 同一批次写入（createdAt 相同）时取更长的那条：实测扩展关系里长的一条带额外信息
 *   （例：3387 比 3395 多了"等待褚澈决定先抬伤者还是先捆人"）。
 */
function shouldReplaceMemoryFact(row: RoleMemoryRow, existing: RoleMemoryRow): boolean {
  const rowTime = Number(row?.createdAt || 0);
  const existingTime = Number(existing?.createdAt || 0);
  if (rowTime !== existingTime) return rowTime > existingTime;
  return String(row?.content || "").length > String(existing?.content || "").length;
}

/**
 * 统计一批记忆里「关于自己」的条数（subjectType=npc_self 且 subjectId=说话人）。
 *
 * 为什么单独抽出来：召回日志里 own 是最关键的一个数——
 * own=0 就意味着这一轮角色完全没读到自己的记忆（实测有过这种静默失效），
 * 光看 picked=3 完全看不出问题。
 */
function countOwnMemories(rows: RoleMemoryRow[], speakerName: string): number {
  const name = String(speakerName || "");
  if (!name) return 0;
  return rows.filter(
    (r) => r.subjectType === "npc_self" && String(r.subjectId || "") === name,
  ).length;
}

/**
 * 发言器读取（SQL 兜底 / 无向量时的降级路径）：
 * 说话人可见的记忆 = 自己的 + 关于用户的 + 全局的。
 * sourceTurn 过滤保证回溯后只能读到回溯点之前的记忆，防止"穿越"。
 *
 * ★ 两个排序/配额上的修正（实测 story 51 暴露的问题）：
 *   1. 三级排序补 id DESC：同一批凝练写入的多行 createdAt 完全相同
 *      （如 22:41:38 一口气写了 4 行），只按 createdAt 排时同值行先后由存储顺序决定，
 *      "取最新 N 条"实际变成"随机取 N 条"，实测把说话人自己的记忆挤掉了。
 *   2. 保底一条「关于自己」（ensureOwnMemory）：兜底路径没有语义相关性，
 *      只能靠规则排序，而 own 记忆通常写得更早、importance 也不更高，
 *      纯按 importance/createdAt 排序会长期被 user/world 行挤出去，
 *      表现为"开了深度回忆，角色最该知道自己的状态却没读到"。
 *
 * @param sourceTurnCap 全局消息 ID 上限（用 resolveRecallSourceTurnCap 统一解析），
 *                      undefined/null 表示无限制（自由发言等场景）。
 * @param ensureOwnMemory 是否保底 1 条「关于自己」的记忆，默认 true；
 *                        仅在 limit >= 2 且结果里一条 own 都没有时生效。
 */
export async function loadRoleMemoriesForSpeaker(params: {
  storyId: string | number;
  speakerName: string;
  limit?: number;
  /** 全局消息 ID 上限，未定义时不限制 sourceTurn */
  sourceTurnCap?: number | null;
  /** 重要性阈值，默认 2（保住冷启动事实） */
  importanceMin?: number;
  /** 是否保底 1 条「关于自己」的记忆（SQL 兜底专用，默认 true） */
  ensureOwnMemory?: boolean;
}): Promise<RoleMemoryRow[]> {
  try {
    const db = getGameDb();
    const storyId = String(params.storyId || "");
    if (!storyId || !db || !params.speakerName) return [];
    const limit = Math.min(Math.max(Number(params.limit || 8), 1), 12);
    const importanceMin = params.importanceMin ?? ROLE_MEMORY_MIN_IMPORTANCE;
    // 每次都要新建 query：knex 的 builder 复用时条件会累积，不能用同一个 q 跑两次
    const buildBaseQuery = () => applyRoleMemoryScopeFilter(db("t_role_memory"), {
      storyId,
      speakerName: params.speakerName,
      sourceTurnCap: params.sourceTurnCap,
      importanceMin,
    });
    let rows: RoleMemoryRow[] = await buildBaseQuery()
      .orderBy("importance", "desc")
      .orderBy("createdAt", "desc")
      // ★ 三级排序：并列时按 id 倒序，保证同批次写入的行顺序稳定（见函数注释）
      .orderBy("id", "desc")
      // ★ 多取一些候选：同一条事实常被记忆凝练写了两遍（措辞不同），
      //   直接 limit 会让两条同义行占掉两个名额。去重后再截断到 limit。
      .limit(Math.min(12, Math.max(limit * 3, limit + 4)));

    // ★ 同义去重：先来的（importance/createdAt 更优）胜出；后到的若更新/更长则原地顶替。
    //   注意 own 保底要在去重【之后】判断，否则去重可能把唯一的 own 行淘汰掉。
    const picked: RoleMemoryRow[] = [];
    let dupSkipped = 0;
    for (const row of rows) {
      const sameIndex = findSameFactIndex(picked, row);
      if (sameIndex < 0) {
        picked.push(row);
        continue;
      }
      dupSkipped += 1;
      if (shouldReplaceMemoryFact(row, picked[sameIndex])) picked[sameIndex] = row;
    }
    rows = picked.slice(0, limit);

    // ★ 保底一条「关于自己」：只在兜底路径补，向量路径由语义分数自然决定
    const ensureOwn = params.ensureOwnMemory !== false;
    const hasOwn = rows.some(
      (r) => r.subjectType === "npc_self" && String(r.subjectId || "") === params.speakerName,
    );
    if (ensureOwn && limit >= 2 && !hasOwn) {
      const [ownRow] = await buildBaseQuery()
        .where({ subjectType: "npc_self", subjectId: params.speakerName })
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .limit(1);
      if (ownRow) {
        // ★ own 保底优先于去重：这条即使和已选行同义也照换，
        //   否则「至少一条自己的记忆」这个修复目标会被去重抵消（own 又变回 0）。
        rows = [...rows.slice(0, limit - 1), ownRow];
      }
    }
    if (dupSkipped > 0) {
      console.log("[role-memory] sql dedupe", JSON.stringify({
        source: "loadRoleMemoriesForSpeaker",
        dupSkipped,
        picked: rows.length,
      }));
    }

    // 异步更新命中计数，不阻塞
    void db("t_role_memory")
      .whereIn("id", rows.map((r) => Number(r.id || 0)).filter(Boolean))
      .increment("hitCount", 1)
      .update({ lastHitAt: Date.now() })
      .catch(() => undefined);
    return rows;
  } catch (err) {
    console.warn("[role-memory] load failed:", (err as any)?.message || String(err));
    return [];
  }
}

// ============================================================================
// P2: 向量召回（JS 内存暴力扫描 m3e-small 512d）
// ============================================================================

/** cosine 相似度 */
function cosineScore(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const nA = Math.sqrt(normA);
  const nB = Math.sqrt(normB);
  if (nA === 0 || nB === 0) return 0;
  return dot / (nA * nB);
}

/**
 * Blob → number[]（按当前向量模型维度解码）
 *
 * ★ 维度必须显式传入，不能写死 512：
 *   vec 是裸 float32 BLOB，自身不带维度信息。换了向量模型（如 1024 维）之后，
 *   存量 512 维的 BLOB 必须被识别为「脏数据」丢弃，而不是按新维度硬读出垃圾向量。
 *
 * 判定规则：字节数必须【严格等于】 dim * 4。
 * - 少于 → 数据不完整；
 * - 多于 → 说明是别的模型（维度更大）留下的，截断读取会让余弦完全失真。
 */
function blobToVector(
  blob: Buffer | Buffer[] | null | undefined,
  dim: number,
): number[] | null {
  if (!blob || !Buffer.isBuffer(blob)) return null;
  if (!Number.isFinite(dim) || dim <= 0) return null;
  if (blob.length !== dim * 4) return null;
  const vec: number[] = new Array(dim);
  for (let i = 0; i < dim; i++) {
    vec[i] = blob.readFloatLE(i * 4);
  }
  return vec;
}

/**
 * P2 向量召回（三段式：SQL 粗筛 → 内存精排 → 预算裁剪）：
 * 1. 用 recallQueries 编码 query 向量（多个 query 取 max pooling）
 * 2. SQL 粗筛：上限 + 回溯水位 + 重要性阈值，按 sourceTurn 倒序取候选
 * 3. score = 0.5*cos + 0.3*importance/5 + 0.2*timeDecay（timeDecay = 0.5^(Δturn/50)）
 * 4. 按字符预算裁剪，失败时降级回 SQL 排序（水位必须一起带上）
 *
 * ★ 为什么不设"时间窗下界"：sourceTurn 记的是记忆凝练落表那一刻的 lastMessageId，
 *   不是事实发生的轮次。第 3 章发生的事可能第 5 章才落表，用 cap-N 砍掉的是
 *   "落表久远"的行，而深度回忆要的恰恰是更早的记忆 —— 方向相反。
 *   "更早"交给 timeDecay 降权，不做硬砍。
 *
 * @param recallQueries  召回查询语句（多个则 max pooling）
 * @param speakerName    当前说话人角色名
 * @param sourceTurnCap  全局消息 ID 上限（算时间衰减 + 回溯过滤）
 * @param limit          取 topN（默认 3）
 * @param charBudget     字符预算（默认 200 ≈ 3 条 × 60 字）
 * @param tokenBudget    @deprecated 旧名，代码比的其实是字符数；仅作兼容入口
 * @param maxCandidates  SQL 粗筛候选上限（默认 500）
 * @param importanceMin  重要性阈值（默认 2 = 保住冷启动事实）
 */
export async function recallRoleMemories(params: {
  storyId: string | number;
  recallQueries: string[];
  speakerName: string;
  /** 全局消息 ID 上限（用 resolveRecallSourceTurnCap 统一解析），undefined/null 表示无限制 */
  sourceTurnCap?: number | null;
  limit?: number;
  /** 字符预算 */
  charBudget?: number;
  /** @deprecated 等价于 charBudget，仅为兼容旧调用点保留 */
  tokenBudget?: number;
  /** SQL 粗筛候选硬上限 */
  maxCandidates?: number;
  /** 重要性阈值 */
  importanceMin?: number;
  /**
   * recallQueries 是否由兜底规则拼出来的（而非记忆事实/摘要）。
   * 只用于日志区分：开显示「实际用的是兜底 query 做的语义召回」。
   */
  queriesFromFallback?: boolean;
}): Promise<RoleMemoryRow[]> {
  const {
    storyId,
    recallQueries,
    speakerName,
    sourceTurnCap,
    limit = 3,
    maxCandidates = 500,
    importanceMin = ROLE_MEMORY_MIN_IMPORTANCE,
  } = params;
  // ★ 命名纠偏：历史参数叫 tokenBudget，但比较的是 content.length，单位是字符
  const charBudget = Math.max(0, Number(params.charBudget ?? params.tokenBudget ?? 200));
  const startedAt = Date.now();

  try {
    // 动态导入避免循环依赖（localEmbed / embedding provider 路径深）
    const { getEmbeddingProvider } = await import("@/lib/embedding");
    const db = getGameDb();
    const sid = String(storyId || "");
    if (!sid || !speakerName) return [];

    // 1. 编码 recall query（max pooling 多个 query）
    let queryVec: number[] | null = null;
    // ★ 记录"真正拿到向量"的 query 数。encode 失败时必须抛异常由这里接住降级，
    //   如果只判断 queryVec 是否为空，会带着全 -Infinity 继续算余弦，
    //   得到 Infinity/NaN 分数、排序退化成随机，还打着 source:"vec" 让人以为做了语义召回。
    let embeddedCount = 0;
    // 当前生效向量模型的维度 / 名称（来自「模型配置 → 向量模型」，无配置时为 m3e-small 512）
    let embedDim = 0;
    let providerName = "";
    let providerError = "";
    try {
      const provider = await getEmbeddingProvider();
      embedDim = provider.dim;
      providerName = provider.name;
      if (recallQueries.length) {
        // ★ 一次批量编码（provider.encode 契约：入参 string[]，出参与入参顺序一一对应）。
        //   原来是 Promise.all 逐条 encode，兜底 query 变成常态后每条都要一次往返，
        //   本地 Python 服务上 3 条并发比一次批量多花 2 次 HTTP 往返。
        const vectors = await provider.encode(recallQueries);
        // max pooling across queries
        const pooled = new Array(embedDim).fill(-Infinity);
        for (const v of vectors) {
          if (!v || v.length !== embedDim) continue;
          embeddedCount += 1;
          for (let i = 0; i < embedDim; i++) {
            if (v[i] > pooled[i]) pooled[i] = v[i];
          }
        }
        if (embeddedCount > 0) queryVec = pooled;
      }
    } catch (err) {
      // 向量模型不可用（未安装 / Python 起不来 / 在线 provider 未接入 / 维度配置不符）：
      // 记下原因后统一走下面的 SQL 降级，保证"开了深度回忆也能拿到记忆"。
      providerError = (err as any)?.message || String(err);
      console.warn("[role-memory] embedding provider unavailable:", providerError);
      queryVec = null;
    }
    if (!queryVec) {
      // 直接降级到 SQL 读取，而不是返回空或乱序。
      const rows = await loadRoleMemoriesForSpeaker({
        storyId,
        speakerName,
        limit: Math.max(limit, 3),
        sourceTurnCap,
        importanceMin,
      });
      console.log("[speaker:recall]", JSON.stringify({
        enabled: true,
        picked: rows.length,
        candidates: rows.length,
        embedMs: Date.now() - startedAt,
        source: "sql_fallback_no_embed",
        queries: recallQueries.length,
        // 兜底路径里「关于自己」的条数：用于验证 own 保底是否真的生效
        own: countOwnMemories(rows, speakerName),
        provider: providerName || null,
        providerError: providerError || null,
      }));
      return rows;
    }
    const embedMs = Date.now() - startedAt;

    // 2. SQL 粗筛：水位 + 重要性 + LIMIT（★ 不设时间下界，见函数注释）
    //    排序用 sourceTurn 而不是 importance —— 深度回忆要的是"相关"，
    //    按重要性取前 N 会把语义相关但低分的行提前挤掉。
    //    ★ 必须再补 id DESC 兜底：存量行 sourceTurn 全是 NULL（实测 3642/3642），
    //      只按 sourceTurn 排序时同值行的先后由存储顺序决定，
    //      "取最新 500 条"实际变成"随机取 500 条"，会把真正近期的记忆挤出去。
    const scanStartedAt = Date.now();
    const validCap = Number.isFinite(sourceTurnCap) && sourceTurnCap! > 0 ? sourceTurnCap! : null;
    const allRows: RoleMemoryRow[] = await applyRoleMemoryScopeFilter(db("t_role_memory"), {
      storyId: sid,
      speakerName,
      sourceTurnCap: validCap,
      importanceMin,
      requireVec: true,
    })
      .orderBy("sourceTurn", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Number(maxCandidates) || 500))
      .select("*");

    if (!allRows.length) {
      console.log("[speaker:recall]", JSON.stringify({
        enabled: true, picked: 0, candidates: 0, chars: 0,
        embedMs, scanMs: Date.now() - scanStartedAt, source: "empty",
      }));
      return [];
    }

    // 3. 时间衰减基准：优先用回溯水位；缺失时退化成本批候选里最大的 sourceTurn；
    //    再没有（存量行 sourceTurn 全 NULL）就按 createdAt 的分钟级半衰期兜底。
    //    否则 Δturn 恒为 0，timeDecay 恒等于 1，衰减等于没算。
    let decayBase = validCap;
    if (decayBase === null) {
      const maxTurn = allRows.reduce((max, row) => Math.max(max, Number(row.sourceTurn || 0)), 0);
      if (maxTurn > 0) decayBase = maxTurn;
    }

    // 4. 暴力扫描，计算加权分
    const now = Date.now();
    // ★ 维度不符的行（换了向量模型但没重新向量化）必须当脏数据丢弃，
    //   否则会拿旧模型的向量和新模型的 query 向量算余弦，分数毫无意义。
    let dimMismatch = 0;
    const scored = allRows
      .map((row) => {
        const vec = blobToVector(row.vec as unknown as Buffer, embedDim);
        if (!vec) {
          dimMismatch += 1;
          return null;
        }
        const cos = cosineScore(queryVec!, vec);
        const importance = (row.importance ?? 3) / 5;
        const timeDecay = decayBase !== null
          ? Math.pow(0.5, Math.abs(Number(row.sourceTurn || 0) - decayBase) / 50)
          // 无任何水位可用时按时间兜底：1 小时半衰
          : Math.pow(0.5, Math.max(0, now - Number(row.createdAt || 0)) / (60 * 60 * 1000));
        const score = 0.5 * cos + 0.3 * importance + 0.2 * timeDecay;
        return { row, score };
      })
      .filter(Boolean) as Array<{ row: RoleMemoryRow; score: number }>;

    // ★ 候选全因维度不符被丢弃（典型场景：换了向量模型但没点「重新向量化」）：
    //   不能直接返回空数组 —— 那会让"深度回忆"静默失效，用户以为开关坏了。
    //   降级回 SQL 排序，并在日志里明确提示去重新向量化。
    if (!scored.length && dimMismatch > 0) {
      const rows = await loadRoleMemoriesForSpeaker({
        storyId,
        speakerName,
        limit: Math.max(limit, 3),
        sourceTurnCap,
        importanceMin,
      });
      console.log("[speaker:recall]", JSON.stringify({
        enabled: true,
        picked: rows.length,
        candidates: allRows.length,
        dimMismatch,
        embedMs,
        scanMs: Date.now() - scanStartedAt,
        source: "sql_fallback_dim_mismatch",
        provider: providerName,
        dim: embedDim,
      }));
      return rows;
    }

    // 5. 按 score 降序，按条数 + 字符预算裁剪（★ 同义行只保留最新一条，见 findSameFactIndex）
    scored.sort((a, b) => b.score - a.score);
    let usedChars = 0;
    let dupSkipped = 0;
    const picked: RoleMemoryRow[] = [];
    for (const { row } of scored) {
      if (picked.length >= limit) break;
      const itemChars = (row.content?.length ?? 0) + 8; // "【scope】" 约 8 字符
      // ★ 超预算只跳过这一条，不能 break：否则一条长记忆会把后面更短的候选全丢掉
      if (usedChars + itemChars > charBudget) continue;
      const sameIndex = findSameFactIndex(picked, row);
      if (sameIndex < 0) {
        picked.push(row);
        usedChars += itemChars;
        continue;
      }
      // ★ 同义行撞车：不新增条目，只在"更新 / 更长"的那条胜出时原地替换，
      //   这样名额让给后面的候选，同一条事实不会被注入两遍。
      dupSkipped += 1;
      if (shouldReplaceMemoryFact(row, picked[sameIndex])) {
        const oldChars = (picked[sameIndex]?.content?.length ?? 0) + 8;
        picked[sameIndex] = row;
        usedChars = usedChars - oldChars + itemChars;
      }
    }

    // 6. 异步更新命中
    void db("t_role_memory")
      .whereIn("id", picked.map((r) => Number(r.id || 0)).filter(Boolean))
      .increment("hitCount", 1)
      .update({ lastHitAt: now })
      .catch(() => undefined);

    // 7. 可观测（md §8）：一条日志看全"查了多少、选了多少、花了多久"
    console.log("[speaker:recall]", JSON.stringify({
      enabled: true,
      picked: picked.length,
      candidates: allRows.length,
      chars: usedChars,
      embedMs,
      scanMs: Date.now() - scanStartedAt,
      cap: validCap,
      source: "vec",
      provider: providerName,
      dim: embedDim,
      dimMismatch,
      // 同义行被折叠掉的条数：>0 说明本轮候选里有"同一件事写了两遍"的行
      dupSkipped,
      // 向量路径不强制保底 own，这里只是可观测量：own=0 说明语义上确实没相关自述记忆
      own: countOwnMemories(picked, speakerName),
      // true = recallQueries 是兜底规则拼的（本轮没有记忆事实/摘要），不是记忆凝练产出
      queriesFallback: params.queriesFromFallback === true,
    }));

    return picked;
  } catch (err) {
    console.warn("[role-memory] vector recall failed, fallback to SQL:", (err as any)?.message || String(err));
    // ★ 降级必须带上同一份水位与阈值，否则向量一失败就可能读到回溯点之后的分支
    return loadRoleMemoriesForSpeaker({
      storyId,
      speakerName,
      limit: Math.max(limit, 3),
      sourceTurnCap,
      importanceMin,
    });
  }
}

/**
 * 将 content 文本编码为 vec 并回写入数据库（幂等）。
 *
 * ★ 维度来自当前生效的向量模型配置（不是写死 512）：
 *   换了模型之后新写入的行必须按新维度落 BLOB，否则读取侧会把它当脏数据丢弃。
 * ★ encode 失败必须抛异常（provider 契约），这里捕获后只记日志，
 *   不影响记忆行本身已经写入的事实。
 */
export async function vectorizeExistingRow(rowId: number, content: string): Promise<void> {
  try {
    const { getEmbeddingProvider } = await import("@/lib/embedding");
    const provider = await getEmbeddingProvider();
    const vectors = await provider.encode([content]);
    if (!vectors || !vectors[0]) return;
    const dim = provider.dim;
    const buf = Buffer.alloc(dim * 4);
    for (let i = 0; i < dim; i++) {
      buf.writeFloatLE(vectors[0][i], i * 4);
    }
    const db = getGameDb();
    await db("t_role_memory")
      .where({ id: rowId })
      .update({ vec: buf });
  } catch (err) {
    console.warn(`[role-memory] vectorize row ${rowId} failed:`, (err as any)?.message || String(err));
  }
}

/** 写入一行（含异步向量化），失败返回 false */
async function insertMemoryRow(input: {
  db: any;
  sessionId: string;
  storyId: string;
  chapterId: string | null;
  subjectType: string;
  subjectId: string;
  content: string;
  importance: number;
  sourceTurn: number | null;
}): Promise<boolean> {
  const now = Date.now();
  try {
    const [{ id: rowId }] = await input.db("t_role_memory")
      .insert({
        sessionId: input.sessionId,
        storyId: input.storyId,
        chapterId: input.chapterId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        content: input.content,
        importance: input.importance,
        sourceTurn: input.sourceTurn,
        createdAt: now,
        lastHitAt: now,
        hitCount: 0,
      })
      .returning("id");
    void vectorizeExistingRow(Number(rowId), input.content);
    return true;
  } catch (err) {
    console.warn("[role-memory] insert row failed:", (err as any)?.message || String(err));
    return false;
  }
}

/** 参数卡文本清洗：去掉易变的【当前行为】段，压平换行与空白 */
function sanitizeBootstrapText(input: unknown): string {
  return String(input ?? "")
    .replace(/【当前行为】[\s\S]*$/, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function toTextList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return input.map((item) => String(item ?? "").trim()).filter(Boolean);
}

/**
 * 从角色参数卡合成一条冷启动事实。
 *
 * 优先级：已发生的事（技能/装备/物品/长期状态） > 身份备注。
 * 理由：参数卡里的 skills/items 记录的是"凭本事攒下来的东西"，
 * 才是真正有叙事价值的事实；身份备注在角色卡里已经有了，
 * 只在完全没有前者时才退化用它兜底（至少让这个角色不是"零记忆"）。
 */
function synthesizeBootstrapFact(name: string, card: Record<string, any>): string | null {
  if (!name || !card) return null;
  const identity = sanitizeBootstrapText(card.role_key_information || card.information);
  const acquired: string[] = [];
  const skills = toTextList(card.skills).slice(0, 2);
  const equipment = toTextList(card.equipment).slice(0, 2);
  const items = toTextList(card.items).slice(0, 3);
  const other = toTextList(card.other).slice(0, 2);
  if (skills.length) acquired.push(`掌握技能：${skills.join("、")}`);
  if (equipment.length) acquired.push(`装备着：${equipment.join("、")}`);
  if (items.length) acquired.push(`持有：${items.join("、")}`);
  if (other.length) acquired.push(`当前状况：${other.join("；")}`);

  const segments: string[] = [];
  if (acquired.length) segments.push(...acquired);
  if (identity) segments.push(identity);
  if (!segments.length) return null;

  const content = `${name}：${segments.join("；")}`;
  return content.length > MAX_CONTENT_LEN ? content.slice(0, MAX_CONTENT_LEN) : content;
}

/**
 * 冷启动兜底：给"还没有任何记忆"的在场角色补一条基础记忆。
 *
 * # 为什么要这东西
 *
 * t_role_memory 的内容一律由记忆管理器 AI 凝练产出，而凝练是【增量】的 ——
 * 它只写"本轮新发生的事"。于是：
 *
 *   - 本功能上线前就存在的会话（老存档），角色从一开始就有的已知事实
 *     （掌握什么技能、持有什么东西、是什么身份）永远不会被补写；
 *   - 这些角色的召回结果恒为空，等于整套记忆功能对老会话完全失效，
 *     而且会一直失效下去 —— 除非剧情里碰巧又发生了新事。
 *
 * # 做法
 *
 * 每次记忆刷新链路跑完兜一次底：查出当前 story 下哪些在场角色还是"零记忆"，
 * 从各自参数卡合成一条事实写进去。
 *
 * # 幂等性
 *
 * 已有记忆的角色直接跳过（按 storyId + subjectId 判断存在性），
 * 所以重复调用不会产生噪音。
 */
/** 冷启动补写的流水账，给上层打日志用 */
export interface RoleMemoryBootstrapStats {
  /** 扫到的在场角色数（含用户） */
  scanned: number;
  /** 已有记忆、跳过的 */
  skipped: number;
  /** 参数卡没内容可提炼、跳过 */
  empty: number;
  /** 实际补写的 */
  written: number;
  /** 补写了谁 */
  writtenNames: string[];
}

export async function bootstrapRoleMemoriesFromCards(params: {
  sessionId: string;
  storyId: string | number;
  chapterId?: string | number | null;
  state: Record<string, any>;
  sourceTurn?: number | null;
}): Promise<RoleMemoryBootstrapStats> {
  const stats: RoleMemoryBootstrapStats = {
    scanned: 0,
    skipped: 0,
    empty: 0,
    written: 0,
    writtenNames: [],
  };
  try {
    const db = getGameDb();
    const storyId = String(params.storyId || "");
    if (!storyId || !db) return stats;

    // 1) 收集在场角色（用户 + NPC）的「名字 → 参数卡」映射
    const candidates: Array<{ name: string; card: Record<string, any>; subjectType: string; subjectId: string }> = [];
    const player = (params.state?.player && typeof params.state.player === "object")
      ? (params.state.player as Record<string, any>)
      : {};
    const playerName = String(player?.name || "").trim();
    const playerCard = (player?.parameterCardJson && typeof player.parameterCardJson === "object")
      ? (player.parameterCardJson as Record<string, any>)
      : {};
    if (playerName) {
      candidates.push({ name: playerName, card: playerCard, subjectType: "user", subjectId: "user" });
    }
    const npcBag = (params.state?.npcs && typeof params.state.npcs === "object")
      ? (params.state.npcs as Record<string, any>)
      : {};
    for (const npc of Object.values(npcBag)) {
      const bag = (npc && typeof npc === "object") ? (npc as Record<string, any>) : {};
      const name = String(bag?.name || "").trim();
      if (!name) continue;
      const card = (bag?.parameterCardJson && typeof bag.parameterCardJson === "object")
        ? (bag.parameterCardJson as Record<string, any>)
        : {};
      candidates.push({ name, card, subjectType: "npc_self", subjectId: name });
    }
    stats.scanned = candidates.length;
    if (!candidates.length) return stats;

    // 2) 一次查清哪些主体已经有记忆了
    const existingRows: Array<{ subjectId: string }> = await db("t_role_memory")
      .where({ storyId })
      .whereIn("subjectId", candidates.map((item) => item.subjectId))
      .select("subjectId")
      .catch(() => []);
    const alreadyHave = new Set(existingRows.map((row) => String(row.subjectId || "")));

    // 3) 只有"零记忆"的角色才补写
    const chapterId = params.chapterId != null ? String(params.chapterId) : null;
    const sourceTurn = params.sourceTurn ?? null;
    for (const item of candidates) {
      if (alreadyHave.has(item.subjectId)) {
        stats.skipped += 1;
        continue;
      }
      const content = synthesizeBootstrapFact(item.name, item.card);
      if (!content) {
        stats.empty += 1;
        continue;
      }
      const ok = await insertMemoryRow({
        db,
        sessionId: params.sessionId,
        storyId,
        chapterId,
        subjectType: item.subjectType,
        subjectId: item.subjectId,
        content,
        // 冷启动事实是"常驻底噪"，重要性低于剧情事实但不为零
        importance: 2,
        sourceTurn,
      });
      if (ok) {
        stats.written += 1;
        stats.writtenNames.push(item.name);
      }
    }
  } catch (err) {
    console.warn("[role-memory] bootstrap failed:", (err as any)?.message || String(err));
  }
  return stats;
}

/** 渲染为 prompt 文本块（有内容才有块，绝不输出空标题） */
export function formatRoleMemoryBlock(rows: RoleMemoryRow[], speakerName: string): string {
  if (!rows || !rows.length) return "";
  const lines = rows.map((row) => {
    const scope = row.subjectType === "user"
      ? "关于用户"
      : row.subjectType === "npc_self" && row.subjectId === speakerName
        ? "关于自己"
        : row.subjectType === "relation"
          ? "关系"
          : "世界";
    return `【${scope}】${row.content}`;
  });
  return ["[角色专属记忆]", ...lines].join("\n");
}