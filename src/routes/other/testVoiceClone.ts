import express from "express";
import { z } from "zod";
import { v4 as uuidv4 } from "uuid";
import axios from "axios";
import path from "node:path";
import fs from "node:fs";
import u from "@/utils";
import { validateFields } from "@/middleware/middleware";
import { success, error } from "@/lib/responseFormat";

const router = express.Router();

export default router.post(
  "/",
  validateFields({
    modelName: z.string(),
    apiKey: z.string(),
    baseURL: z.string().optional(),
    manufacturer: z.string(),
  }),
  async (req, res) => {
    const { modelName, apiKey, baseURL, manufacturer } = req.body;
    const userId = Number((req as any)?.user?.id || 0);
    const trimmedManufacturer = String(manufacturer || "").trim().toLowerCase();
    const trimmedApiKey = String(apiKey || "").trim();
    const trimmedBaseUrl = String(baseURL || "").trim();
    const trimmedModel = String(modelName || "").trim();

    try {
      if (trimmedManufacturer === "minimax") {
        // MiniMax 语音克隆：用内置测试音频（29秒，满足 10 秒要求）测试克隆
        const testAudioPath = path.join(process.cwd(), "res", "voice-presets", "can_clone", "prompt_voice_test.wav");
        if (!fs.existsSync(testAudioPath)) {
          throw new Error(`测试音频不存在: ${testAudioPath}`);
        }
        const audioBuffer = fs.readFileSync(testAudioPath);
        const rawBaseUrl = trimmedBaseUrl || "https://api.minimaxi.com";
        let baseUrl = rawBaseUrl;
        try {
          const urlObj = new URL(rawBaseUrl);
          baseUrl = `${urlObj.protocol}//${urlObj.host}`;
        } catch {
          baseUrl = rawBaseUrl;
        }

        // 上传参考音频到 MiniMax
        const uploadFormData = new FormData();
        uploadFormData.append("file", new Blob([audioBuffer], { type: "audio/wav" }), `test_${uuidv4()}.wav`);
        uploadFormData.append("purpose", "voice_clone");
        const uploadResponse = await axios.post(
          `${baseUrl}/v1/files/upload`,
          uploadFormData,
          {
            headers: { Authorization: `Bearer ${trimmedApiKey}` },
            timeout: 30000,
          },
        );
        const fileId = uploadResponse.data?.file?.file_id;
        if (!fileId) {
          throw new Error(`MiniMax 文件上传失败: ${JSON.stringify(uploadResponse.data)}`);
        }

        // 调用克隆接口
        const voiceId = `test_${uuidv4().slice(0, 8)}`;
        const cloneResponse = await axios.post(
          `${baseUrl}/v1/voice_clone`,
          {
            file_id: Number(fileId),
            voice_id: voiceId,
            model: trimmedModel || "speech-02-hd",
          },
          {
            headers: { Authorization: `Bearer ${trimmedApiKey}`, "Content-Type": "application/json" },
            timeout: 60000,
          },
        );
        const statusCode = cloneResponse.data?.base_resp?.status_code;
        if (statusCode !== 0) {
          throw new Error(`MiniMax 语音克隆错误: ${cloneResponse.data?.base_resp?.status_msg || statusCode}`);
        }
        const clonedVoiceId = cloneResponse.data?.voice_id || voiceId;
        // demo_audio 是 hex 编码的音频
        if (cloneResponse.data?.demo_audio) {
          const demoHex = String(cloneResponse.data.demo_audio).trim();
          if (demoHex.length > 0) {
            try {
              const buffer = Buffer.from(demoHex, "hex");
              const savePath = `/temp/voice-clone-test/${userId || "guest"}/${clonedVoiceId}_demo.mp3`;
              await u.oss.writeFile(savePath, buffer);
              const audioUrl = await u.oss.getFileUrl(savePath);
              res.status(200).send(success(audioUrl));
            } catch {
              res.status(200).send(success(`MiniMax 语音克隆测试通过，voice_id: ${clonedVoiceId}`));
            }
          } else {
            res.status(200).send(success(`MiniMax 语音克隆测试通过，voice_id: ${clonedVoiceId}`));
          }
        } else {
          res.status(200).send(success(`MiniMax 语音克隆测试通过，voice_id: ${clonedVoiceId}`));
        }
      } else if (trimmedManufacturer === "aliyun_direct") {
        // 阿里百炼：真正跑克隆接口
        // 提取 baseURL 的 origin 部分，避免用户传入完整路径导致拼接错误
        const rawBaseUrl = trimmedBaseUrl || "https://dashscope.aliyuncs.com";
        let baseUrl = rawBaseUrl;
        try {
          const urlObj = new URL(rawBaseUrl);
          baseUrl = `${urlObj.protocol}//${urlObj.host}`;
        } catch {
          // 如果无法解析，保持原值
        }
        const testAudioPath = path.join(process.cwd(), "res", "voice-presets", "can_clone", "prompt_voice_test.wav");
        if (!fs.existsSync(testAudioPath)) {
          throw new Error(`测试音频不存在: ${testAudioPath}`);
        }
        const audioBuffer = fs.readFileSync(testAudioPath);
        const audioBase64 = audioBuffer.toString("base64");
        const preferredName = `test_${uuidv4().slice(0, 8)}`;

        const cloneResponse = await axios.post(
          `${baseUrl}/api/v1/services/audio/tts/customization`,
          {
            model: "qwen-voice-enrollment",
            input: {
              action: "create",
              target_model: "qwen3-tts-vc-realtime-2026-01-15",
              preferred_name: preferredName,
              audio: { data: `data:audio/wav;base64,${audioBase64}` },
            },
            parameters: { sample_rate: 24000 },
          },
          {
            headers: { Authorization: `Bearer ${trimmedApiKey}`, "Content-Type": "application/json" },
            timeout: 60000,
          },
        );
        const output = cloneResponse.data?.output;
        if (!output?.voice) {
          throw new Error(`阿里百炼克隆失败: ${JSON.stringify(cloneResponse.data)}`);
        }
        res.status(200).send(success(`阿里百炼语音克隆测试通过，voice_id: ${output.voice}`));
      } else if (trimmedManufacturer === "ai_voice_tts") {
        // 本地 CosyVoice：验证服务可达
        const rawBaseUrl = trimmedBaseUrl;
        let baseUrl = rawBaseUrl;
        try {
          const urlObj = new URL(rawBaseUrl);
          baseUrl = `${urlObj.protocol}//${urlObj.host}`;
        } catch {
          baseUrl = rawBaseUrl;
        }
        await axios.get(`${baseUrl}/health`, { timeout: 10000 });
        res.status(200).send(success("本地 CosyVoice 服务连通性测试通过"));
      } else if (trimmedManufacturer === "moss_tts_nano") {
        // MOSS-TTS-Nano 本地模型 - 触发自动安装并测试合成
        const { synthesizeMossTts } = await import("@/lib/localMossTts");
        const testPath = `/temp/moss-tts-test/${uuidv4()}.wav`;
        await synthesizeMossTts({
          text: "MOSS-TTS-Nano 测试文本，语音合成功能正常。",
          outputPath: testPath,
        });
        res.status(200).send(success("MOSS-TTS-Nano 本地模型测试通过（已自动安装）"));
      } else if (trimmedManufacturer === "xiaomimimo") {
        /**
         * 小米 MiMo 语音克隆测试。
         *
         * 与 MiniMax / 阿里不同：MiMo 的 voiceclone 是「无状态零样本克隆」，
         * 没有注册音色的接口，也没有 voice_id 可回收 —— 每次合成都必须把参考音频
         * 整段塞进 audio.voice（实测 ~827KB base64、单次 17+ 秒）。
         * 因此这里只能拿内置测试音频真实合成一句，用「能不能拿到音频」来验证
         * Key / 模型名 / Base URL / 参考音频整条链路是否通。
         */
        const { synthesizeXiaomiMimoVoiceCloneBuffer } = await import("@/lib/xiaomiMimoVoice");
        const testAudioPath = path.join(process.cwd(), "res", "voice-presets", "can_clone", "prompt_voice_test.wav");
        if (!fs.existsSync(testAudioPath)) {
          throw new Error(`测试音频不存在: ${testAudioPath}`);
        }
        // 参考音频懒加载：函数形式只在真正要打上游时才读盘
        const result = await synthesizeXiaomiMimoVoiceCloneBuffer({
          apiKey: trimmedApiKey,
          baseUrl: trimmedBaseUrl,
          model: trimmedModel || "mimo-v2.5-tts-voiceclone",
          text: "这是 AI 故事设置页的语音克隆模型测试，克隆音色合成功能正常。",
          referenceAudioBuffer: async () => fs.readFileSync(testAudioPath),
          // 内置测试音频是 wav，按 wav 声明 mime，避免上游按 mp3 解析出错
          referenceAudioMime: "audio/wav",
          format: "mp3",
          // 测试必须真打上游：否则 5 分钟内重复点测试会命中缓存、换 Key 也验证不出来
          bypassCache: true,
        });
        if (!result.buffer?.length) {
          throw new Error("xiaomimimo 语音克隆未返回音频数据");
        }
        // 落盘后返回 URL，前端「测试结果」弹窗即可直接播放
        const cloneSavePath = `/temp/voice-clone-test/${userId || "guest"}/${Date.now()}_${uuidv4()}.mp3`;
        await u.oss.writeFile(cloneSavePath, result.buffer);
        const cloneAudioUrl = await u.oss.getFileUrl(cloneSavePath);
        console.log("[testVoiceClone] xiaomimimo 克隆测试通过", {
          model: result.model,
          bufferBytes: result.buffer.length,
        });
        res.status(200).send(success(cloneAudioUrl));
      } else if (trimmedManufacturer === "siliconflow") {
        // SiliconFlow TTS 测试
        const { synthesizeSiliconFlowTtsBuffer } = await import("@/lib/siliconflowVoice");
        const result = await synthesizeSiliconFlowTtsBuffer({
          apiKey: trimmedApiKey,
          model: trimmedModel || "FunAudioLLM/CosyVoice2-0.5B",
          text: "硅基流动语音合成测试，功能正常。",
        });
        if (!result.buffer?.length) {
          throw new Error("SiliconFlow TTS 未返回音频数据");
        }
        res.status(200).send(success("SiliconFlow 语音合成测试通过"));
      } else {
        res.status(400).send(error(`不支持的语音克隆厂商: ${manufacturer}`));
      }
    } catch (err) {
      const errMsg = u.error(err).message;
      console.error("[testVoiceClone] 语音克隆测试失败", {
        manufacturer,
        modelName: trimmedModel,
        apiKey: trimmedApiKey ? `${trimmedApiKey.slice(0, 4)}***${trimmedApiKey.slice(-4)}` : "",
        baseURL: trimmedBaseUrl,
        error: errMsg,
        stack: (err as any)?.stack,
      });
      res.status(500).send(error(errMsg));
    }
  },
);