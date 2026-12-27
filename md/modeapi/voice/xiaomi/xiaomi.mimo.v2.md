# xiaomi.mimo.v2（小米,2026_12_27）
https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/speech-synthesis-v2.5

支持的模型列表
当前支持 MiMo-V2.5-TTS 系列的三种模型，模型列表如下：

Model ID	功能	音色	注意事项
mimo-v2.5-tts	使用预置精品音色进行语音合成	使用预置音色列表中的精品音色	支持唱歌模式，不支持音色设计与音色复刻
mimo-v2.5-tts-voicedesign	通过文本描述定制音色	通过文本描述自动生成音色，无需预置或音频样本	不支持唱歌模式、预置音色与音色复刻
mimo-v2.5-tts-voiceclone	基于音频样本复刻任意音色	通过音频样本精准复刻音色，实现任意声音的语音合成	不支持唱歌模式、预置音色与音色设计

## 非流式调用
```
curl --location --request POST 'https://api.xiaomimimo.com/v1/chat/completions' \
--header "api-key: $MIMO_API_KEY" \
--header 'Content-Type: application/json' \
--data-raw '{
    "model": "mimo-v2.5-tts",
    "messages": [
        {
            "role": "user",
            "content": "Bright, bouncy, slightly sing-song tone — like you are bursting with good news you can barely hold in. Fast pace, rising pitch at the end."
        },
        {
            "role": "assistant",
            "content": "Hey boss — guess what, guess what? I just got the results back and I actually passed! Not just passed, I got a distinction! I know, I know — you told me I was cutting it close, but hey, here we are. Drinks are on me tonight, okay?"
        }
    ],
    "audio": {
        "format": "wav",
        "voice": "Chloe"
    }
}'
```

## 流式调用
```
curl --location --request POST 'https://api.xiaomimimo.com/v1/chat/completions' \
--header "api-key: $MIMO_API_KEY" \
--header 'Content-Type: application/json' \
--data-raw '{
    "model": "mimo-v2.5-tts",
    "messages": [
        {
            "role": "user",
            "content": "Bright, bouncy, slightly sing-song tone — like you are bursting with good news you can barely hold in. Fast pace, rising pitch at the end."
        },
        {
            "role": "assistant",
            "content": "Hey boss — guess what, guess what? I just got the results back and I actually passed! Not just passed, I got a distinction! I know, I know — you told me I was cutting it close, but hey, here we are. Drinks are on me tonight, okay?"
        }
    ],
    "audio": {
        "format": "pcm16",
        "voice": "Chloe"
    },
    "stream": true
}'
```

# 流式支持
是，支持了；但**只有 `mimo-v2.5-tts`（预置音色）真正支持流式**，另外两个是降级兼容。官方文档原文说：`mimo-v2.5-tts` 低延迟流式输出「已上线，当前流式接口恢复正常，可实时返回流式响应」

| 模型 | 流式状态 |
|---|---|
| `mimo-v2.5-tts`（预置音色，9 个） | **真流式**，边推理边返回音频块 |
| `mimo-v2.5-tts-voicedesign`（文本设计音色） | 流式「暂未上线」，接口降级为兼容模式：**所有推理完成后一次性**以流式格式返回一次。等于没提速 |
| `mimo-v2.5-tts-voiceclone`（音频克隆音色） | 同上，降级兼容模式 |

## 能加快语音生成速度吗

要分两个"速度"看，结论不一样：

- **首字节延迟（用户感知的速度）：明显加快。** 以前要等整段音频合成完、base64 一次性返回才能播放；现在前几百毫秒就能拿到第一个 PCM 块开始播，长句/多句体感差别很大。
- **总耗时（合成完整段音频需要多久）：基本不变，甚至略慢。** 分块编码 + 多次网络往返有额外开销，流式不减少推理计算量。所以它是"提前出声"，不是"算得更快"。

**关键前提：必须边收边播。** 如果你拿到所有 chunk 再拼成一个 wav 存盘，收益几乎为 0——只是把一次返回拆成 N 次返回。真正有价值的是"收到第一块就推给前端播放/写进音频队列"。

## 接入时的硬约束

1. **流式必须用 `pcm16` 格式**，不能用 wav（官方明确：流式调用时输出格式指定为 `pcm16` 以便拼接成完整音频）；是 **24kHz、PCM16LE、单声道**，前端播放要先按这个参数建 `AudioContext`，采样率不对会变调/变速。
2. 参数就是在同一个 `/v1/chat/completions` 上加 `stream=true` + `audio: {format:"pcm16", voice:"冰糖"}`；音频在 `chunk.choices[0].delta.audio.data`（base64），注意 `choices` 可能为空要跳过，还要用 `getattr(delta,"audio",None)` 判空
3. 文本仍要放 `role: assistant`，风格指令放 `role: user`；这两条流式非流式一致。

## 对你这个场景的建议

- 目标是**"点了立刻听到声音"**（角色发言、实时对话）：开流式 + 边收边播，收益最大，尤其长台词。
- 目标是**生成整段配音文件**（离线出片、存 OSS）：用非流式的 `wav` 更省事，流式还要自己拼接和补 wav 头，反而多一层坑。
- 比流式更有效的一招是**按句切分、并发请求**：一段 10 句的台词，非流式串行请求是 N×单句时长，并发后总时长≈最长那句；流式解决"开始得慢"，并发解决"整体太久"，两者可以叠加（先并发请求首句、边流式播边把后续句子并行合成）。


## 跟阿里的流式是一样的效果嘛？
结论：**如果只比“文本一次发完、音频分块返回”，两者效果基本相同**，但阿里还有一整层 mimo 目前没有的能力；因此不能说“完全一样”。

## 相同、相同效果的部分

| 维度 | 小米 mimo-v2.5-tts | 阿里（Qwen-Audio-TTS / Qwen3-TTS-Flash 的 `http.stream`） |
|---|---|---|
| 形态 | 同一个 `/v1/chat/completions` 加 `stream=true`，音频在 `delta.audio.data` | SSE 逐片返回，音频在 `chunk.audio` |
| 收益 | 首包早几十到几百毫秒出声，**总合成时长不变** | 相同；官方称用于「对首包延迟有要求的实时播放场景」 |
| 前提 | 必须边收边播，格式锁 `pcm16` 24k | 需边收边播；但格式可选 PCM/WAV/MP3/Opus，8k~48k |

## 阿里的领先能力：能明显拉开差距的三条

1. **文本也能流式输入（WebSocket 双向流式）**。阿里的实时合成是 `streamingCall(片段)` 多次提交，服务端自动分句——“完整语句立即合成，不完整语句缓存到完整后合成”，最后 `streamingComplete()` 强制收尾；文本片段间隔不能超 23 秒，否则报 `request timeout after 23 seconds`。
   - 小米目前是“整段文本一次性发”，**省不了“等文本生成完”那段时间**。对 LLM 边写边念的场景，阿里能真正做到“话没写完就先出声”，这一层的延迟差是有意义的。
2. **复刻/设计出来的音色也能流式**。阿里 CosyVoice v3 系列的声音复刻、声音设计音色都进同一条实时链路；小米则是 `voicedesign` / `voiceclone` 的流式“暂未上线”，`stream=true` 只是**推理完一次性返回**——想用自定义音色就没有流式收益。
3. **字级时间戳 + 更细的音频控制**。阿里流式下可开 `word_timestamp_enabled` 拿每个字起止时间（做字幕、口型、卡拉 OK 进度条必须），还能 SSML、LaTeX 公式、Markdown 过滤、`rate/pitch/volume` 调节；小米的 `transcript` 固定 `null`，控制手段是 `(风格)` 标签 + `[音频标签]` 的自然语言路线。

## 反过来，小米的两处优势

- **接入成本低**：OpenAI SDK 兼容，`client.chat.completions.create(stream=True)` 就完事；阿里实时链路是专有 WebSocket 协议 + DashScope SDK，还要处理 session/flush/stop 生命周期。
- **计费**：mimo-v2.5-tts 系列目前**限时免费**；阿里按字符计费。

## 落到你的场景该怎么选

你在 Toonflow 里是「LLM 生成角色台词 → 播出来」：

- 想**最省事、零成本先跑通**：用 mimo 的 `stream=True` + 前端按 24k/PCM16 建 AudioContext 边收边播，再配“按句切分、多句并发请求”，能拿到 80% 的体感收益。
- 想**延迟压到极限（话说一半就出声）**、或要**自定义/复刻音色也要流式**、要**字级时间戳做口型/字幕**：得上阿里的 WebSocket 实时接口（`qwen-audio-3.1-tts-flash` 或 `cosyvoice-v3-flash`），但接的是另一套协议，代码不是改个参数能到位的。

要不要我把这两种在 Toonflow 语音链路里的接入方式各写一版最小可跑代码（mimo 版 / 阿里实时版），你对比着挑？