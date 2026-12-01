# 配音：音色目录、TTS 混音与验收

## 用户已明确的长期偏好

- **所有视频必须有声音**，不允许静音成片。
- **默认云健男声**（`zh-CN-YunjianNeural`），中文口语，避免机械念稿：短句、有停顿、有起伏。
- 用户在指令或工作台里**选过音色就照做**（女声、方言一样算），不要当成需要纠正的偏好，也不要再问一遍。
- 用户没选、指令里也没写音色，才按默认云健，并且可以一句话问是否要换。

## 音色目录（edge-tts，zh-CN，实测可用）

| 音色 ID | 名字 | 性格 | 适合 |
| --- | --- | --- | --- |
| `zh-CN-YunjianNeural` | 云健 | 纪实/解说 | 纪实、解说、商业复盘（**默认**，起伏最自然） |
| `zh-CN-YunyangNeural` | 云扬 | 新闻播报 | 新闻、严肃财经，稳而正式，稍像主播 |
| `zh-CN-YunxiNeural` | 云希 | 阳光轻快 | 年轻向内容；偶发返回空音频，失败就重试或换云健 |
| `zh-CN-YunxiaNeural` | 云夏 | 少年音 | 轻松科普，偏幼，正式内容慎用 |
| `zh-CN-XiaoxiaoNeural` | 晓晓 | 温暖女声 | 生活、情感、陪伴感内容 |
| `zh-CN-XiaoyiNeural` | 晓伊 | 活泼女声 | 轻快、种草、vlog |
| `zh-CN-liaoning-XiaobeiNeural` | 小北 | 东北话 | 方言、接地气内容 |
| `zh-CN-shaanxi-XiaoniNeural` | 小妮 | 陕西话 | 方言、地方内容 |

**工作台开始页和草稿指令里用同一套 id**；指令里已写明音色就照做，不要再问。

**给用户选音色时**：默认云健；用户没选时可以一句话问是否要换（女声、方言都能选），不要替用户改回男声，也不要默认静音。用户已经点过或写过音色就跳过这一问。

**用户自带录音**：如果用户已经有一段旁白音频，就用它——`openmotion_import_assets` 导入后把 `voice.src` 写成工程内相对路径，跳过 `tts.py`；不要把人家的录音再喂给 TTS 重配一遍。混音与响度校准照常做（`loudnorm`），交付说明里写明音源是用户提供。

## 参数

换音色**不改脚本参数**：`tts.py` 的 spec 结构不变，只把 `voice` 字段换成上表里的 id，`rate` / `pitch` / `loudness` 照旧。

- 语速 `rate`：`+8%`（口播偏紧凑，避免拖）；抒情/慢节奏内容用 `+2%`。
- 音调 `pitch`：`-1Hz`（男声略压低，去电子感）；不要超过 ±3Hz。**选了女声时 pitch 用 `+0Hz`**，不要照搬 −1Hz。
- 输出：48 kHz 立体声，AAC/MP3 192 kbps。
- 响度：混完 `loudnorm=I=-16:TP=-1.5:LRA=11`（短视频平台常规），峰值不超过 −1 dB。
- 末尾 0.5 s 淡出（`data-fade-out="0.5"` 或 ffmpeg `afade`），避免硬切。

## 写台词（避免机械读稿的关键）

1. **一句一件事**，8–26 个汉字；超了就拆句或删字，别靠加速。
2. 用口语连接：`但 / 结果 / 这一次 / 六天后`，不用 `首先/其次/综上`。
3. 数字口语化：`百分之三十一点四八`→说成`涨了三成`；精确数字放在画面上，嘴上说人话。
4. 句间留 0.2 s 以上停顿（排版时给下一段留白），不要连读成一串。
5. 每句的时长 ≈ 汉字数 / 4.5（秒），按 `rate=+8%` 估；生成后必须用 ffprobe 实测。

## 生成与混音

```bash
py -3 "<base>/scripts/tts.py" spec.json --out vo.mp3      # Windows
python3 "<base>/scripts/tts.py" spec.json --out vo.mp3    # macOS / Linux
# spec.json: {"voice":"zh-CN-YunjianNeural","rate":"+8%","pitch":"-1Hz",
#             "total_duration":40.5,
#             "segments":[{"id":"s1","start":0.15,"text":"…"}, …]}
```

```jsonc
{
  "voice": "zh-CN-YunjianNeural",   // 音色 id：默认云健，换音色只改这一行
  "rate": "+8%",                     // 语速
  "pitch": "-1Hz",                   // 音调
  "total_duration": 40.5,            // 必填且 > 0：混音按它补齐，并校验输出长度
  "min_gap": 0.2,                    // 相邻句最小停顿（秒），默认 0.2
  "loudness": {"I": -16, "TP": -1.5},// 可选；I 必须在 -70~-5，TP 在 -9~0
  "segments": [{"id": "s1", "start": 0.15, "text": "…"}]
}
```

脚本做的事：入口一次性校验 spec（`id` 白名单 `/^[A-Za-z0-9_-]{1,64}$/` 且唯一、`text` 非空、`start` 是 ≥0 的数、`total_duration` 必填、响度区间）→ 逐句生成（单句最多重试 2 次，退避 0.5s/1s）→ ffprobe 实测时长 → 检查相邻句是否重叠或间隔不足 → `adelay`+`amix`+`loudnorm`+`apad` 混成一条与视频等长的音轨 → 校验输出时长与 `total_duration` 偏差 ≤0.15s、打印整轨 LUFS 与真峰（不达标只警告，不假装通过）。

- `spec` 里任何一条不合法都会在开始合成前退出（不会先花完 TTS 请求再失败）；报错会写明第几句 / 哪个字段。
- `--out` 已有同名文件时默认拒绝，确认覆盖加 `--force`；输出先写临时文件再原子替换。
- `--workdir DIR` 指定临时目录（不存在会自动建；调试时配合 `KEEP_TTS_TMP=1` 保留逐句 mp3）。
- 同时写出 `<out>.json`（每句实测时长与落点、整轨时长），审片与 `mcs verify --expect-cues` 都用它。
- 结尾 0.5s 淡出由视频根合成的 `<audio data-fade-out>` 实现（OpenMotion 渲染时生效），不在 mp3 上做 afade。

**为什么逐句生成**：整段合成会按自己节奏朗读，和分镜对不上；逐句生成后按场次起点延时，才能让每句话踩在对应画面上。

## 兜底方案（无网络，需用户明确同意）

macOS 本机音色（`say -v '?' | grep zh_CN`）：

```bash
say -v "Eddy (中文（中国大陆）)" -r 200 -o vo.aiff "辞职十一天，他又回来了。"
ffmpeg -i vo.aiff -ar 48000 -ac 2 vo.mp3
```

可用男声：`Eddy`、`Grandpa`、`Reed`、`Rocko`（均 zh_CN）。质量弱于 edge-tts：**先问用户同不同意用降级配音，同意了也要在交付说明里写明是降级**；不许不问就直接用它顶替 edge-tts。兜底只有这几种男声，用户选的是女声或方言时对不上，**实际用了哪个音色要在交付说明里写清**。

## 验收

```bash
node "<base>/scripts/mcs.mjs" verify out.mp4 --expect-audio required --expect-dur 40.5
```

看四件事：有音轨（aac）、时长吻合、整轨响度与峰值（mean/max、I LUFS）、语句落点（silencedetect 的 silence_end 应与分镜起点对齐）。
