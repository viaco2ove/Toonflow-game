# xiaomi.mimo.v2（小米,2026_12_27）
https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/speech-synthesis-v2.5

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