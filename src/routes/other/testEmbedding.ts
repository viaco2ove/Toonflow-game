/**
 * 向量模型（embedding）连通性测试。
 *
 * 为什么需要：设置页「向量模型」弹窗里的「测试」按钮原本走语音模型分支，
 * 点下去报「语音模型配置不存在」——向量模型既不该走语音测试，也不该走文本测试。
 *
 * 测试方式（用真实模型跑，不打桩）：
 *   1. 按请求里的 model 切换当前本地向量模型（未注册的模型名直接报错，不静默回退）；
 *   2. 检查是否已安装；
 *   3. 编 3 句中文：两句语义相近、一句无关；
 *   4. 算余弦相似度，相近对必须明显高于无关对，否则说明模型/分词/维度有问题。
 *
 * 返回一段人可读的文本（前端按 text 类型展示），包含耗时、维度、两个相似度与判定结论。
 */

import express from "express";
import { success, error } from "@/lib/responseFormat";
import { validateFields } from "@/middleware/middleware";
import { z } from "zod";
import u from "@/utils";
import {
  encodeTextsStrict,
  getActiveEmbedModel,
  getEmbedInstallStatus,
  setActiveEmbedModel,
} from "@/lib/localEmbed";

const router = express.Router();

/** 测试语料：0/1 语义相近，2 与它们无关 */
const TEST_TEXTS = ["今天天气很好", "今天天气不错", "股票手续费怎么算"];

/** 相似度判定阈值：相近对 >= 0.6 且明显高于无关对才算通过 */
const PASS_MIN_SIMILAR = 0.6;
const PASS_MIN_GAP = 0.15;

/** 余弦相似度；任一向量为零向量时记 0（避免 NaN 传播） */
function cosineSimilarity(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** 相似度保留 4 位小数，方便日志/界面直接对比 */
function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

export default router.post(
  "/",
  validateFields({
    // 模型名可选：不传就用当前生效的本地向量模型
    model: z.string().optional(),
    // 配置里声明的维度（可选）：传了就校验与模型实际维度是否一致
    dim: z.number().optional(),
  }),
  async (req, res) => {
    const requestedModel = String(req.body?.model || "").trim();
    const requestedDim = Number(req.body?.dim || 0);

    try {
      // 1. 切换模型（同名幂等，不会重启 Python 子进程）
      if (requestedModel) {
        await setActiveEmbedModel(requestedModel);
      }
      const modelInfo = getActiveEmbedModel();

      // 2. 安装状态：没装就别往下走了，直接给出可执行的提示
      const status = await getEmbedInstallStatus();
      if (!status.installed) {
        throw new Error(`${modelInfo.label} 尚未安装，请先在编辑弹窗里点「安装」`);
      }

      // 3. 配置维度一致性（维度不符会让已写入的向量变成读取侧解不出来的脏数据）
      if (requestedDim > 0 && requestedDim !== modelInfo.dim) {
        throw new Error(
          `配置里的向量维度 ${requestedDim} 与模型 ${modelInfo.name} 实际维度 ${modelInfo.dim} 不一致，请修正配置`,
        );
      }

      // 4. 真实编码（首次会加载模型，耗时包含加载时间）
      const startedAt = Date.now();
      const vectors = await encodeTextsStrict(TEST_TEXTS);
      const costMs = Date.now() - startedAt;

      const dim = vectors[0]?.length || 0;
      if (dim !== modelInfo.dim) {
        throw new Error(`返回向量维度 ${dim} 与模型声明维度 ${modelInfo.dim} 不一致`);
      }

      const similar = round4(cosineSimilarity(vectors[0], vectors[1]));
      const unrelated = round4(cosineSimilarity(vectors[0], vectors[2]));
      const gap = round4(similar - unrelated);
      const passed = similar >= PASS_MIN_SIMILAR && gap >= PASS_MIN_GAP;

      const lines = [
        `模型：${modelInfo.name}（${modelInfo.label}）`,
        `维度：${dim}`,
        `耗时：${costMs}ms${costMs > 3000 ? "（首次调用含模型加载）" : ""}`,
        `相近句相似度：${similar}（${TEST_TEXTS[0]} / ${TEST_TEXTS[1]}）`,
        `无关句相似度：${unrelated}（${TEST_TEXTS[0]} / ${TEST_TEXTS[2]}）`,
        `判定：${passed ? "通过" : "未通过"}（相近需 ≥ ${PASS_MIN_SIMILAR} 且比无关句高 ≥ ${PASS_MIN_GAP}，实际差值 ${gap}）`,
      ];
      if (!passed) {
        lines.push("建议：确认模型文件是否完整、是否与配置的维度一致；换模型后需点「全量重新向量化」。");
      }

      res.status(200).send(success(lines.join("\n")));
    } catch (err) {
      const message = u.error(err).message;
      console.warn("[testEmbedding] 向量模型测试失败:", message);
      res.status(500).send(error(message));
    }
  },
);
