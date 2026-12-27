/**
 * 迁移：t_config 表增加向量模型「维度」字段 dim
 *
 * 用途：向量模型（type=embedding）配置必须显式声明输出维度。
 * - 维度【不能】从模型名推断：同名模型在不同厂商/不同接口下维度可能不同
 *   （如 text-embedding-v4 可选 64~2048），猜错会导致向量解码错位。
 * - 角色记忆向量列 t_role_memory.vec 是裸 float32 BLOB，没有自带维度信息，
 *   读取侧只能靠「BLOB 字节数 === dim * 4」判断这一行是不是当前模型产出的。
 *
 * 字段可空：存量配置行为不变；仅 type="embedding" 的配置行有意义。
 *
 * 存量回填：manufacturer="moka_m3e_small" 的行统一回填 dim=512（m3e-small 固定 512 维）。
 * ★ 刻意【不】把它们的 type 从 text 改成 embedding：
 *   t_config id=91 这类行目前挂在「意图分析师」槽位的可选列表里（按 text 类型列出），
 *   改成 embedding 会让它从那个列表里消失；意图分析真正接上向量通道属于后续阶段，
 *   到那时再迁移 type，避免现在就把一个仍在被引用的配置从界面上拿掉。
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn("t_config", "dim"))) {
    await knex.schema.alterTable("t_config", (table) => {
      table.integer("dim"); // 向量维度（如 512 / 1024 / 2048），仅 embedding 类型有意义
    });
    console.log("[migration] added column t_config.dim");
  }

  // 存量本地向量模型配置回填维度（只补空值，不动已有值，不改 type）
  const hasMoka = await knex.schema.hasColumn("t_config", "manufacturer");
  if (hasMoka) {
    const updated = await knex("t_config")
      .where("manufacturer", "moka_m3e_small")
      .whereNull("dim")
      .update({ dim: 512 });
    if (updated > 0) {
      console.log(`[migration] backfilled t_config.dim=512 for ${updated} moka_m3e_small row(s)`);
    }
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn("t_config", "dim")) {
    await knex.schema.alterTable("t_config", (table) => {
      table.dropColumn("dim");
    });
  }
};
