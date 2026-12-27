/**
 * 迁移：t_aiModelMap 增加「向量模型」槽位行（key = embeddingModel）
 *
 * 背景：前端设置页的槽位列表（GAME_MODEL_SLOTS）里加了「向量模型」，
 * 但绑定模型时用的是 t_aiModelMap 里对应 key 的那一行的 id
 * （POST /setting/configurationModel 走 t_aiModelMap.id），
 * 表里没有这行就会在点「确认配置」时报「模型槽位不存在」。
 *
 * 为什么放在迁移里而不是种子迁移里：
 * - 20260919_000001_seed_initial_data.js 只在全新库首次初始化时执行一次，
 *   已经跑过该迁移的存量库（开发库、用户运行库）不会补这一行；
 * - 这里按 key 判重、id 取当前最大值 +1（不写死 id，避免与存量库的 17~22 号槽位冲突）。
 *
 * 该槽位只用于「用户在设置页显式选择向量模型」，不绑定也能用：
 * src/lib/embedding/index.ts 会回退到「最新一条 type=embedding 配置」→ 默认 m3e-small，
 * 所以这行 configId 留空（null）即可。
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable("t_aiModelMap"))) return;

  // 已有同 key 槽位（重复执行 / 手工补过）直接跳过，保证幂等
  const exists = await knex("t_aiModelMap").where({ key: "embeddingModel" }).first("id");
  if (exists) return;

  const maxRow = await knex("t_aiModelMap").max({ maxId: "id" }).first();
  const nextId = Number((maxRow && maxRow.maxId) || 0) + 1;

  await knex("t_aiModelMap").insert({
    id: nextId,
    configId: null,
    name: "AI故事-向量模型",
    key: "embeddingModel",
  });
  console.log(`[migration] inserted t_aiModelMap slot embeddingModel (id=${nextId})`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable("t_aiModelMap"))) return;
  await knex("t_aiModelMap").where({ key: "embeddingModel" }).del();
};
