/**
 * 迁移：t_config 表增加语音合成「调用模式」字段
 *
 * 用途：TTS 模型配置支持选择上游调用方式：
 * - "stream"：流式调用（边合成边返回音频，配合前端边收边播，首包更快）
 * - "non_stream"：非流式调用（一次性拿完整音频，历史行为）
 *
 * 字段可空：为空等同于非流式（存量配置行为完全不变）。
 * 仅对 type="voice" 且 modelType="tts" 的配置行有意义；当前真正支持流式的模型是
 * 小米 mimo-v2.5-tts（mimo-v2.5-tts-voicedesign / -voiceclone 官方流式未上线，
 * 前端会因不支持自动回落非流式）。
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn("t_config", "callMode"))) {
    await knex.schema.alterTable("t_config", (table) => {
      table.text("callMode"); // 调用模式：stream=流式 / non_stream=非流式（空=非流式）
    });
    console.log("[migration] added column t_config.callMode");
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn("t_config", "callMode")) {
    await knex.schema.alterTable("t_config", (table) => {
      table.dropColumn("callMode");
    });
  }
};
