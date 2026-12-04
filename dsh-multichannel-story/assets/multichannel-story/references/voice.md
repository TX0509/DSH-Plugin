# 配音：引擎、音色目录、TTS 混音与验收

## 用户已明确的长期偏好

- **所有视频必须有声音**，不允许静音成片。
- **默认云健男声**（`zh-CN-YunjianNeural`），中文口语，避免机械念稿：短句、有停顿、有起伏。
- 用户在指令或工作台里**选过引擎或音色就照做**（豆包 / MiniMax / 女声 / 方言一样算），不要当成需要纠正的偏好，也不要再问一遍。
- 用户没选、指令里也没写音色，才按默认 edge + 云健，并且可以一句话问是否要换。
- **换引擎不改脚本结构**：`tts.py` 的 spec 只是多一个 `provider` 字段，混音、响度、验收全都不变。

## 引擎（provider，三选一）

| provider | 平台 | 需要什么 | 一句话说明 |
| --- | --- | --- | --- |
| `edge`（默认） | 微软 edge-tts | 本机 python + `edge_tts` 模块，**不要 Key** | 免费、不限额；中文音色 8 个；最省事，默认用它 |
| `doubao` | 火山引擎豆包语音合成（V3 单向流式） | `tts.json` 里的 API Key（新版控制台） | 中文最自然、音色最多、原生方言与情感标签；约 1.5 元/万字符 |
| `minimax` | MiniMax speech（t2a_v2 同步） | `tts.json` 里的 API Key | 情绪与气声更足，适合解说 / 情感口播；turbo 版约 2 元/万字符 |

**选择规则**：指令里写了 `provider` 就用它；只写了 `voice` 没写引擎时，按音色 id 反推——`*Neural`（edge 的音色一律以 Neural 结尾，`en-US-AriaNeural` 这类非中文也算）→ edge，`*_bigtts` 或 `S_` 开头（复刻音色）→ doubao，本文件 MiniMax 表里的 id → minimax，其余 → minimax。两边都没写就是 `edge`，不要主动换成付费引擎。**能看出形态的写错引擎会在入口被拦住**（比如把 `zh-CN-*Neural` 写在 `provider: "doubao"` 下、或把 `*_bigtts` 写在 edge 下）；连形态都认不出的自定义 id 只能等上游报错。

### 凭据：`<DSH_HOME>/multichannel-story/tts.json`

```jsonc
{
  "providers": {
    "doubao": {
      "apiKey": "…",              // 火山引擎控制台 > API Key 管理
      "resourceId": "seed-tts-2.0", // 模型版本；换成 3.0 时写它对应的资源 id
      "baseUrl": "https://openspeech.bytedance.com"
    },
    "minimax": {
      "apiKey": "…",
      "model": "speech-2.8-turbo",
      "baseUrl": "https://api.minimax.cn"
    }
  }
}
```

- **怎么配**：工作台 → 设置 →「配音引擎」里粘贴 Key 保存即可（它会写这个文件，权限 0600）；也可以直接手写文件。界面只显示尾号，不会回显完整 Key。如果 `tts.json` 被手改坏（少括号之类），设置页会拒绝写并提示先修好——它不会覆盖你可能还没备份的另一家的 Key。**保存成功不等于 Key 有效**：`--probe` 只查「有没有配」，Key 无效要在试听/合成时才会由上游 401/403 暴露（脚本报 `unauthorized`，不重试）。
- 环境变量优先于文件（临时换 Key、测试指向本地假服务）：`DSH_TTS_DOUBAO_KEY` / `DSH_TTS_DOUBAO_RESOURCE_ID` / `DSH_TTS_DOUBAO_BASE_URL`、`DSH_TTS_MINIMAX_KEY` / `DSH_TTS_MINIMAX_MODEL` / `DSH_TTS_MINIMAX_BASE_URL`；整个文件位置可用 `DSH_TTS_CONFIG` 覆盖。
- **为什么是文件**：DSH Desktop 从 Finder 启动时继承的是 launchd 的精简环境，`export` 的变量不在里面；文件对这个进程稳定可见。
- **不要把 Key 写进 spec、指令、日志或作品目录**；`tts.py` 只从文件 / 环境变量读，不在命令行参数里传。
- 没配 Key 时 `tts.py` 会直接退出并说明怎么配，不会跑到一半才失败；`tts.py --probe --provider doubao` 可以先自查。

## 音色目录

### edge（免费内置，实测可用）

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

### doubao（火山引擎，需 API Key）

| 音色 ID | 名字 | 适合 |
| --- | --- | --- |
| `zh_female_vv_uranus_bigtts` | Vivi 2.0 | 中文口播最稳，能自动识别 30+ 语种与中文方言（**豆包默认**） |
| `zh_female_xiaohe_uranus_bigtts` | 小何 2.0 | 亲和、生活化，讲故事更松弛 |
| `zh_female_tuanzi_uranus_bigtts` | 团子 2.0 | 轻快、种草、vlog |

> 豆包音色远不止这三个：官方「音色列表」里的 `voice_type` 都能直接写进 `spec.voice`（例如声音复刻出来的 `S_xxx`）。工作台只放常用的几个，指令里可以直接指定别的 id。

### minimax（需 API Key）

| 音色 ID | 名字 | 适合 |
| --- | --- | --- |
| `male-qn-qingse` | 青涩青年 | 年轻向、成长类 |
| `male-qn-jingying` | 精英 | 商业复盘、财经、职场 |
| `female-shaonv` | 少女 | 轻快、日常、vlog |
| `female-yujie` | 御姐 | 情感、观点输出 |
| `female-chengshu` | 成熟女性 | 生活、陪伴、知识类 |
| `Chinese (Mandarin)_Gentle_Senior` | 温和长者 | 回忆、纪实、人文 |

**工作台开始页、草稿指令与这里用同一套 id**；指令里已写明引擎或音色就照做，不要再问。

**给用户选音色时**：默认 edge + 云健；用户没选时可以一句话问是否要换（豆包更自然、MiniMax 更有情绪，女声、方言都能选），不要替用户改回男声，也不要默认静音。用户已经点过或写过就跳过这一问。

**用户自带录音**：如果用户已经有一段旁白音频，就用它——`openmotion_import_assets` 导入后把 `voice.src` 写成工程内相对路径，跳过 `tts.py`；不要把人家的录音再喂给 TTS 重配一遍。混音与响度校准照常做（`loudnorm`），交付说明里写明音源是用户提供。

## 参数

换音色 / 换引擎**不改混音参数**：`tts.py` 的 spec 结构不变，只把 `provider` 与 `voice` 换成上表里的值，`rate` / `pitch` / `loudness` 照旧。

- 语速 `rate`：`+8%`（口播偏紧凑，避免拖）；抒情/慢节奏内容用 `+2%`。
- 音调 `pitch`：`-1Hz`（男声略压低，去电子感）；不要超过 ±3Hz。**选了女声时 pitch 用 `+0Hz`**，不要照搬 −1Hz。
- 云端引擎的换算（`tts.py` 自动做，不用改 spec）：`rate` 的百分数 → 豆包 `speech_rate`（整数 −50~100）/ MiniMax `speed`（1.0±百分比，夹在 0.5–2.0）；`pitch` 的数值 → 半音（夹在 ±12）。豆包的音调走 `additions.post_process.pitch`。
- 输出：48 kHz 立体声，AAC/MP3 192 kbps。
- 响度：混完 `loudnorm=I=-16:TP=-1.5:LRA=11`（短视频平台常规），峰值不超过 −1 dB。
- 末尾 0.5 s 淡出（`data-fade-out="0.5"` 或 ffmpeg `afade`），避免硬切。

## 写台词（避免机械读稿的关键）

1. **一句一件事**，8–26 个汉字；超了就拆句或删字，别靠加速。
2. 用口语连接：`但 / 结果 / 这一次 / 六天后`，不用 `首先/其次/综上`。
3. 数字口语化：`百分之三十一点四八`→说成`涨了三成`；精确数字放在画面上，嘴上说人话。
4. 句间留 0.2 s 以上停顿（排版时给下一段留白），不要连读成一串。
5. 每句的时长 ≈ 汉字数 / 4.5（秒），按 `rate=+8%` 估；生成后必须用 ffprobe 实测。
6. 豆包支持行内情感 / 副语言标签（如 `[轻笑]`、`[叹气]`、`[停顿]`）与 SSML；**只用官方文档里列出的标签**，不要自己发明，标签也会按字符计费。

## 生成与混音

```bash
py -3 "<base>/scripts/tts.py" spec.json --out vo.mp3      # Windows
python3 "<base>/scripts/tts.py" spec.json --out vo.mp3    # macOS / Linux
# spec.json: {"provider":"edge","voice":"zh-CN-YunjianNeural","rate":"+8%","pitch":"-1Hz",
#             "total_duration":40.5,
#             "segments":[{"id":"s1","start":0.15,"text":"…"}, …]}
```

```jsonc
{
  "provider": "edge",                // edge（默认） / doubao / minimax；换引擎只改这一行
  "voice": "zh-CN-YunjianNeural",    // 音色 id：要属于该引擎，跨引擎抄错会在入口就被拦住
  "rate": "+8%",                     // 语速
  "pitch": "-1Hz",                   // 音调
  "total_duration": 40.5,            // 必填且 > 0：混音按它补齐，并校验输出长度
  "min_gap": 0.2,                    // 相邻句最小停顿（秒），默认 0.2
  "loudness": {"I": -16, "TP": -1.5},// 可选；I 必须在 -70~-5，TP 在 -9~0
  "segments": [{"id": "s1", "start": 0.15, "text": "…"}]
}
```

辅助命令（换引擎时自查 / 挑音色）：

```bash
python3 "<base>/scripts/tts.py" --probe --provider doubao          # 打印 {"available":…,"reason":…}
python3 "<base>/scripts/tts.py" --list-voices --provider minimax   # 列推荐音色
python3 "<base>/scripts/tts.py" --list-voices --provider edge      # 现查 edge 官方中文音色
```

脚本做的事：入口一次性校验 spec（`provider` 白名单、`id` 白名单 `/^[A-Za-z0-9_-]{1,64}$/` 且唯一、`text` 非空、`start` 是 ≥0 的数、`total_duration` 必填、响度区间、跨引擎抄错音色早退）→ 逐句生成（单句最多重试 2 次，退避 0.5s/1s；凭据缺失不重试，直接给配置方法）→ ffprobe 实测时长 → 检查相邻句是否重叠或间隔不足 → `adelay`+`amix`+`loudnorm`+`apad` 混成一条与视频等长的音轨 → 校验输出时长与 `total_duration` 偏差 ≤0.15s、打印整轨 LUFS 与真峰（不达标只警告，不假装通过）。

- `spec` 里任何一条不合法都会在开始合成前退出（不会先花完 TTS 请求再失败）；报错会写明第几句 / 哪个字段。
- `--out` 已有同名文件时默认拒绝，确认覆盖加 `--force`；输出先写临时文件再原子替换。
- `--workdir DIR` 指定临时目录（不存在会自动建；调试时配合 `KEEP_TTS_TMP=1` 保留逐句 mp3）。
- 同时写出 `<out>.json`（引擎、每句实测时长与落点、整轨时长），审片与 `mcs verify --expect-cues` 都用它。
- 结尾 0.5s 淡出由视频根合成的 `<audio data-fade-out>` 实现（OpenMotion 渲染时生效），不在 mp3 上做 afade。

**为什么逐句生成**：整段合成会按自己节奏朗读，和分镜对不上；逐句生成后按场次起点延时，才能让每句话踩在对应画面上。云端引擎按句请求也更省（只付真正说出来的字）。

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
