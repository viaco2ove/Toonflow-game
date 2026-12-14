/**
 * 插件小游戏结算写回：把经验 / 金钱 / 掉落奖励写入用户参数卡，
 * 以及所有「参展角色」的参数卡。
 *
 * 需求（#野外生存）：杀怪 / 开宝箱奖励写入用户和角色的角色参数卡；
 * 地上血瓶走过去回血（回血在插件本体 plugin_state 内处理，不走这里）。
 *
 * 只写一次：调用方用 result.written 标记，避免重复累加。
 */

function asRec(v: unknown): Record<string, any> {
  return v && typeof v === "object" ? (v as Record<string, any>) : {};
}

/**
 * ★ v5：把插件侧对用户「动态参数卡」的补丁（背包 items / 技能 skills / 金钱 money）
 * 写回会话 stateJson 的用户卡（兼容 player / playerRole、parameterCardJson / parameter_card_json）。
 * 仅在插件实际改动了参数卡时调用（如背包卖出、纳戒存取、商城购买）。
 */
export function applyPlayerCardPatch(state: any, patch: Record<string, any>): boolean {
  const p = patch && typeof patch === "object" ? patch : null;
  if (!p || !state) return false;
  const node =
    state.player && typeof state.player === "object"
      ? state.player
      : state.playerRole && typeof state.playerRole === "object"
        ? state.playerRole
        : null;
  if (!node) return false;
  const card = asRec(node.parameterCardJson ?? node.parameter_card_json);
  let changed = false;
  for (const k of Object.keys(p)) {
    const v = (p as any)[k];
    if (v === undefined) continue;
    card[k] = v;
    changed = true;
  }
  if (!changed) return false;
  node.parameterCardJson = card;
  if (node.parameter_card_json !== undefined) node.parameter_card_json = card;
  return true;
}

/**
 * ★ M5（2026-12-14 副本设计.详细.md §4.5）：把插件侧对 **NPC 角色卡** 的补丁写回会话 stateJson。
 * 与旧小游戏形态的 `writeback.npcParameterPatches`（MiniGameController.applyMiniGameWriteback）
 * 同名字段、同语义：[{roleId|roleName, patch:{...}}] → 按 id/name 匹配 state.npcs → 合并进 parameterCardJson。
 * ★ 宿主零业务：patch 内容完全由插件决定（宿主只做「匹配 + 合并」这两个通用动作）。
 * 匹配不到的条目静默跳过（返回成功写入的条数）。
 */
export function applyNpcParameterPatches(state: any, patches: Array<Record<string, any>>): number {
  const bag = state?.npcs && typeof state.npcs === "object" ? state.npcs : null;
  if (!bag || !Object.keys(bag).length) return 0;
  let applied = 0;
  for (const entry of Array.isArray(patches) ? patches : []) {
    const roleId = String(entry?.roleId ?? entry?.role_id ?? "").trim();
    const roleName = String(entry?.roleName ?? entry?.role_name ?? "").trim();
    const patch = entry?.patch && typeof entry.patch === "object" ? entry.patch : null;
    if (!patch || (!roleId && !roleName)) continue;
    let matchedKey = "";
    for (const key of Object.keys(bag)) {
      const npc = asRec(bag[key]);
      const nid = String(npc.id ?? npc.role_id ?? "").trim();
      const nname = String(npc.name ?? npc.role_name ?? "").trim();
      if ((roleId && nid === roleId) || (roleName && nname === roleName)) {
        matchedKey = key;
        break;
      }
    }
    if (!matchedKey) continue;
    const npc = asRec(bag[matchedKey]);
    const card = asRec(npc.parameterCardJson ?? npc.parameter_card_json);
    for (const k of Object.keys(patch)) {
      if ((patch as any)[k] === undefined) continue;
      card[k] = (patch as any)[k];
    }
    npc.parameterCardJson = card;
    if (npc.parameter_card_json !== undefined) npc.parameter_card_json = card;
    bag[matchedKey] = npc;
    applied += 1;
  }
  return applied;
}

export function applyFieldSurvivalWriteback(
  state: any,
  result: any,
  selections: any,
): void {
  const exp = Number(result?.exp || 0) || 0;
  const money = Number(result?.money || 0) || 0;
  const drops = Array.isArray(result?.drops) ? result.drops.map(String).filter(Boolean) : [];
  if (exp <= 0 && money <= 0 && drops.length === 0) return;

  const patchCard = (cardRaw: unknown) => {
    const card = asRec(cardRaw);
    card.exp = Number(card.exp || 0) + exp;
    card.money = Number(card.money || 0) + money;
    const items = Array.isArray(card.items) ? card.items : [];
    for (const d of drops) {
      const exist = items.find((i: any) => String(i?.name ?? i) === d);
      if (exist && typeof exist === "object") exist.count = Number(exist.count || 0) + 1;
      else items.push({ name: d, count: 1, heal: 20 });
    }
    card.items = items;
    return card;
  };

  // 用户卡
  if (state?.player) state.player.parameterCardJson = patchCard(state.player.parameterCardJson);
  // 参展角色卡
  const npcs = asRec(state?.npcs);
  const partIds = Array.isArray(selections?.participants)
    ? selections.participants.map(String)
    : [];
  for (const key of Object.keys(npcs)) {
    const r = asRec(npcs[key]);
    const rid = String(r.id || r.role_id || "");
    const rname = String(r.name || r.role_name || "");
    if (partIds.includes(rid) || partIds.includes(rname)) {
      npcs[key].parameterCardJson = patchCard(r.parameterCardJson);
    }
  }
}
