/**
 * 迁移：把「极速版 / 均衡版」提示词补进 t_prompts（让系统Agent 页面能看见、能自定义、能保存）
 *
 * 背景：
 * - 编排师极速/均衡（story-orchestrator-fast / -balanced）与角色发言极速/均衡
 *   （story-speaker-fast / -balanced）只写在 src/lib/def.prompts.ts 的 DEFAULT_PROMPTS 里，
 *   运行时靠 getPromptByCode 的「DB 读不到就用内置默认值」兜底，功能本身能跑；
 * - 但设置页「提示词配置 → 系统Agent」的列表是**直接遍历 t_prompts 表**得来的
 *   （见 src/routes/prompt/getPrompts.ts），表里没有这四行，用户就看不到、也没法改。
 *
 * 为什么放在迁移里而不是种子迁移里：
 * 20260919_000001_seed_initial_data.js 只在全新库首次初始化时执行一次，
 * 已经跑过它的存量库（开发库、用户运行库）不会补这四行。
 *
 * defaultValue 为什么留空：
 * getPrompts 会用 DEFAULT_PROMPTS[code] 覆盖返回值里的 defaultValue，
 * 页面上显示的默认正文永远取自 def.prompts.ts（单一来源，不会与代码漂移）；
 * 运行时也只读 customValue → DEFAULT_PROMPTS，不读表里的 defaultValue。
 */
const NEW_PROMPTS = [
  {
    code: "story-orchestrator-fast",
    name: "AI故事-剧情编排(极速版)",
    parentCode: "story-main",
    type: "subAgent",
  },
  {
    code: "story-orchestrator-balanced",
    name: "AI故事-剧情编排(均衡版)",
    parentCode: "story-main",
    type: "subAgent",
  },
  {
    code: "story-speaker-fast",
    name: "AI故事-角色发言(极速版)",
    parentCode: "story-main",
    type: "subAgent",
  },
  {
    code: "story-speaker-balanced",
    name: "AI故事-角色发言(均衡版)",
    parentCode: "story-main",
    type: "subAgent",
  },
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable("t_prompts"))) return;

  // 逐条按 code 判重，重复执行（手工补过 / 迁移重跑）也不会插出重复行
  for (const item of NEW_PROMPTS) {
    const exists = await knex("t_prompts").where({ code: item.code }).first("id");
    if (exists) continue;

    // id 取当前最大值 +1，不写死，避免与存量库已有 id 冲突
    const maxRow = await knex("t_prompts").max({ maxId: "id" }).first();
    const nextId = Number((maxRow && maxRow.maxId) || 0) + 1;

    await knex("t_prompts").insert({
      id: nextId,
      code: item.code,
      name: item.name,
      type: item.type,
      parentCode: item.parentCode,
      // 默认正文由 def.prompts.ts 提供（getPrompts 会覆盖），这里留空避免两份文案漂移
      defaultValue: "",
      customValue: null,
    });
    console.log(`[migration] inserted t_prompts ${item.code} (id=${nextId})`);
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable("t_prompts"))) return;
  await knex("t_prompts").whereIn("code", NEW_PROMPTS.map((item) => item.code)).del();
};
