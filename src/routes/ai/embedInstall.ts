import express from "express";
import { success, error } from "@/lib/responseFormat";
import {
  getEmbedInstallStatus,
  installEmbed,
  cancelInstall,
  resetInstallState,
  listLocalEmbedModels,
  setActiveEmbedModel,
} from "@/lib/localEmbed";
import { DebugLogUtil } from "@/utils/debugLogUtil";

const router = express.Router();

/**
 * 可选本地向量模型列表（设置页「向量模型」下拉用）。
 * 维度 dim 一并返回：前端保存配置时必须把维度一起落库。
 */
router.post("/models", async (_req, res) => {
  try {
    res.status(200).send(success({ models: listLocalEmbedModels() }));
  } catch (err) {
    res.status(500).send(error((err as Error)?.message || "获取本地向量模型列表失败"));
  }
});

/**
 * 若请求体带了 model，先切换当前生效的本地向量模型。
 * 切换会卸载已加载的 Python 子进程；未注册的模型名直接抛错，不做静默回退。
 */
async function applyRequestedModel(req: any): Promise<void> {
  const model = String(req?.body?.model || req?.query?.model || "").trim();
  if (!model) return;
  await setActiveEmbedModel(model);
}

router.post("/status", async (req, res) => {
  try {
    await applyRequestedModel(req);
    const status = await getEmbedInstallStatus();
    res.status(200).send(success(status));
  } catch (err) {
    res.status(500).send(error((err as Error)?.message || "获取安装状态失败"));
  }
});

router.post("/install", async (req, res) => {
  try {
    if (DebugLogUtil.isDebugLogEnabled()) {
      console.log("[m3e-small] install start");
    }
    await applyRequestedModel(req);
    const status = await getEmbedInstallStatus();
    const reinstall = String(req.body?.reinstall || req.query?.reinstall || "").trim() === "true";
    if (status.status === "installed" && !reinstall) {
      res.status(200).send(success({ ...status, message: "已安装，无需重复安装" }));
      return;
    }
    if (status.status === "installing" && !reinstall) {
      res.status(200).send(success({ ...status, message: "正在安装中..." }));
      return;
    }
    installEmbed((msg) => {
      if (DebugLogUtil.isDebugLogEnabled()) {
        console.log("[m3e-small-install]", msg);
      }
    }).catch(async (err) => {
      console.error("[m3e-small-install] async install failed:", err);
    });
    res.status(200).send(success({ ...status, status: "installing", message: `正在安装 ${status.label}，请稍候...` }));
  } catch (err) {
    res.status(500).send(error((err as Error)?.message || "安装失败"));
  }
});

router.post("/stop", async (_req, res) => {
  try {
    await cancelInstall();
    const status = await getEmbedInstallStatus();
    res.status(200).send(success({ ...status, message: "已停止安装" }));
  } catch (err) {
    res.status(500).send(error((err as Error)?.message || "停止安装失败"));
  }
});

router.post("/reset", async (_req, res) => {
  try {
    await resetInstallState();
    const status = await getEmbedInstallStatus();
    res.status(200).send(success({ ...status, message: "安装状态已清除" }));
  } catch (err) {
    res.status(500).send(error((err as Error)?.message || "重置状态失败"));
  }
});

export default router;
