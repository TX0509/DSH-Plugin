# 短视频：成片规格、工程结构、导出与验收（OpenMotion / HyperFrames）

## 成片规格：先定平台，再定像素

分辨率好查，难的是这个平台要留多少安全区：抖音底部 590px 是文案与按钮，横屏和方形根本没有这一条。所以先让用户选平台，像素与安全区跟着档位走。

| 平台/尺寸档 | 比例 | 像素 | 目标平台 | 安全区 |
| --- | --- | --- | --- | --- |
| 竖屏（默认） | 9:16 | 1080×1920 | 抖音 / 快手 / 视频号 / 小红书 / TikTok / Reels / Shorts | 顶部 168px、底部 590px 不放正文（按抖音留） |
| 竖版 | 3:4 | 1080×1440 | 小红书视频 / Instagram 主页 | 上 5%、下 8% |
| 方形 | 1:1 | 1080×1080 | 微博 / 朋友圈 / Instagram 方形 | 四周 6% |
| 横屏 | 16:9 | 1920×1080 | B站 / YouTube / 视频号横屏 | 四周 6% |
| 自定义 | 对得上常见画幅才标比例 | 240–4096，**宽高必须是偶数** | 用户指定 | 9:16 级用抖音基准；其他竖屏上 5% 下 8%；方形/横屏四周 6% |

- **默认仍是抖音 9:16（1080×1920）**：用户没说平台、指令里也没写尺寸，就按这一档，不用专门问。
- 用户在工作台开始页或指令里选过平台/尺寸就照做，不再问一遍。
- **宽高必须是偶数**：H.264 的 yuv420p 要求宽高能被 2 整除，`scaffold-video.py` 遇到奇数直接失败（不会先写半个工程）。
- 通用项不变：`30fps`、H.264 + AAC 48kHz；时长按画幅档位给（竖屏 30–45s，横屏见下面「时长与节奏」）。
- 第 0 帧必须是钩子：人脸或大字，不能黑屏、不能是 logo。
- 单行中文 ≤ 8 字；标题 90–130px（按 1920 高算，别的画幅见下面「其他画幅怎么排」），正文 ≥ 28px。

## 安全区怎么留

- **9:16（默认）**：顶部 168px（状态/搜索栏）、底部 590px（文案/按钮）**不放正文**；正文落在 168–1330px 内。底部只放装饰（进度条、纹理）。
- 其余画幅由骨架按比例推导；也可以在 `scenes.json` 顶层写 `safe: {"top": <px>, "bottom": <px>}` 覆盖。显式 `safe` 是绝对像素，必须 `0 ≤ top < bottom ≤ height`，不成立脚本直接失败（排版一定会错，不做「帮你修一下」）。

### 其他画幅怎么排

`scaffold-video.py` 生成的骨架只是起点：它按画幅换算的只有**左右边距**与**标题默认位置**，**字号不缩放**——默认仍是 228（≤6 字钩子大字）/ 120 / 96 与正文 42，和 1080×1920 时一模一样。所以**非 9:16 时必须显式写 `titleSize` / `bodySize` / `titleTop`**，按该画幅微调，不要指望骨架顺手帮你缩。

- **竖版 3:4（1080×1440）**：上方留 5%、下方留 8%（1440 高即约 72px / 115px）。单行中文仍 ≤ 8 字；标题字号按帧高比例给，1440 高时 90–110px 级别（别照搬 1920 的 130px）。
- **方形 1:1（1080×1080）**：四周 6%（约 65px）内不放正文；一屏一件事，标题不要撑满整宽。
- **横屏 16:9（1920×1080）**：四周 6%（1080 高时上下约 65px）内不放正文；正文每行 ≤ 18–22 个汉字——1920 宽下 42px 正文会排到 60+ 字/行，必须缩窄行宽（加 `max-width`）或分栏。标题建议两栏布局（左标题右数据/图），不要一条 1664px 宽的行。

## 操作顺序（照这个顺序，别乱）

1. `openmotion_get_project()` → 确认 `dataDirectory` 与工作区（没有 projectId 时只是列表）。
2. `openmotion_create_project({projectType:"natural_language", title, requirements, namingLanguage:"zh-CN", requestId})`
3. `openmotion_get_project({projectId})` → 读 `directory`、`revision`、`currentVersionId`、`assets/` 现状。
4. 有品牌色时先取 token：`node "<base>/scripts/mcs.mjs" brand "#76B900" --tokens` → 写进 scenes.json 的 `theme`；照片压暗会自动用主题墨色。
5. `openmotion_import_assets({projectId, requestId, items:[{itemId, name, sourcePath}]})` → 图片/音频逐个导入，用返回的 `assets/imported/…` 路径。中文名用「内容 + 用途」。
6. **写 `scenes.json`**：场景 id、`start`、`duration`、文案、`photo`/`photoPos`（模板见下面「工程结构」）。先定分镜起点，后面旁白按这些起点对齐。
7. **旁白（要视频就必做）**：写 TTS `spec.json`（`total_duration` 必填，取最终视频时长）→ `py -3 "<base>/scripts/tts.py" spec.json --out vo.mp3`（macOS/Linux 用 `python3`）→ `openmotion_import_assets` 导入 → 把 `voice.src` 写成**工程内相对路径**（例如 `assets/imported/vo.mp3`；绝对路径或 `../` 会被拒绝）→ 在 `scenes.json` 里加 `voice: {"src": "assets/imported/vo.mp3", "fadeOut": 0.5}`。
8. **搭结构**：先确认 `scenes.json` 顶层按所选平台写了 `width` / `height`（见开头平台表；不写就是 1080×1920，非竖屏会被后面 `verify` 判失败），需要时再用 `safe: {"top": …, "bottom": …}` 覆盖自动安全区。然后 `py -3 "<base>/scripts/scaffold-video.py" --dir <工程目录> --scenes scenes.json`。脚本会**先全量校验**（id 唯一、首场从 0 开始、末场不超时长、旁白存在且时长够）再写文件，失败不会留下半个工程；根合成的 `<audio>` 由它按 `voice.src` 写入，**不要手写**。骨架已存在时重跑会被拒绝，确认要覆盖逐场手改才加 `--force`（同时保护 `index.html` 与 `compositions/sN.html`）。scenes.json 里的文本会 `html.escape` 后写入，不要把 HTML 标签当样式用。生成后会打印一行「画幅 1080×1920（9:16） / 安全区按 9:16 抖音基准推导：top 168 / bottom 1330」（横屏是「画幅 1920×1080（16:9） / 安全区按方形/横屏推导：top 65 / bottom 1015」，3:4 是「按竖屏推导」）——**先核对画幅与安全区是否等于所选平台**，不对就别往下走。之后脚本会自动调 `mcs video-fonts`，把 OFL 字体子集内联进每个子合成（见下面「字体」一节）；逐场改完文案要再跑一次，`--no-fonts` 可以跳过但换机器会掉字。
9. 本地校验：`node "<base>/scripts/mcs.mjs" check <工程目录>`（验收时加 `--strict-fonts`，字体没内联或子集过期会以非 0 退出；不加只警告）。CLI 定位顺序：`HYPERFRAMES_CLI` → 旧版 `install.json` → `$DSH_HOME/profiles/<profile>/openmotion-onboarding.json` → 已知安装目录直接探测；成功时会打印用的是哪一条。CLI 输出无法解析时按失败退出，`scaffold-video.py --check` 也转发到这一条。**Studio 的 lint 比 CLI 严**，CLI 通过不代表能过 `complete_generation`。
10. `openmotion_open_preview({action:"begin", mode:"create"|"modify"})` → 拿 `workId`。
11. 若第 10 步之后没有内容变化，`complete_generation` 会报 `GENERATION_CONTENT_UNCHANGED`：**先 begin 再改最后一处内容**，或 begin 后补一个小改动（例如给音频加 `data-fade-out`）。
12. 改过文案就先重跑 `node "<base>/scripts/mcs.mjs" video-fonts <工程目录>`（`mcs check` 会把过期子集列出来），再 `openmotion_open_preview({action:"complete_generation", workId, expectedRevision, expectedVersionId})`
13. `openmotion_open_preview({action:"open", expectedRevision, expectedVersionId})` → 返回 `previewUrl`。
14. `openmotion_export_request({projectId, requestId, versionId, expectedRevision, audio:"required"})` → 用 `openmotion_get_project({exportJobId})` 轮询到 `completed` 且 `verification.status=passed`。
15. `node "<base>/scripts/mcs.mjs" verify <mp4> --expect-audio required --expect-dur <秒> --expect-w <宽> --expect-h <高> --expect-cues scenes.json`，再从成品抽帧核对画面。
    - `--expect-w` / `--expect-h` 必须与所选平台一致（9:16 是 `1080` / `1920`，16:9 是 `1920` / `1080`）：不写就按 1080×1920 查，非竖屏会被判失败。
    - `verify` 会查分辨率/帧率（29.97 这类用浮点容差）/时长/音轨，响度用 loudnorm 两遍法读积分响度与真峰（默认 -16 LUFS ±1、真峰 ≤ -1.0 dBTP），并按 `--expect-cues` 的场次起点核对语句落点（容差 0.4s）。
    - 不给 `--expect-cues` 时它会明确打印「未校验语句落点」，不会用「全部通过」暗示已经核对过。

## 字体：只用 OFL，子集内联进每个子合成

- 只用 **Noto Serif SC**（标题、数字）与 **Noto Sans SC**（正文、标签）。两款都是 SIL OFL-1.1：免费商用、允许子集化与嵌入，可以随工程分发。
- **不要用 `Songti SC` / `Heiti SC` / `PingFang SC`**：那是 Apple 的系统字体，不能随工程分发，换到 Windows 渲染直接掉字，成片也会和设计稿不一样。
- `scaffold-video.py` 生成骨架后会自动跑 `mcs video-fonts`：按**每场实际用字**子集化，把 `@font-face`（`data:font/woff2`）内联进 `compositions/sN.html` 的标记块。字体文件复用随包 guizang 运行时的缓存（`~/.cache/guizang-design/fonts`），首次需要联网，之后离线可跑。
- **逐场改完文案必须重跑**（只改了字也要跑）：

  ```bash
  node "<base>/scripts/mcs.mjs" video-fonts <工程目录>
  node "<base>/scripts/mcs.mjs" video-fonts <工程目录> --check   # 只检查：stale / local-only / none 都退 1
  ```

  标记块里的 `sha` 是这场用字的摘要，改了文案不重跑就等于用旧子集渲染，缺的字会掉回通用字体；`mcs check` 和 `--check` 都会提前指出来。
- 子集体积按场算，通常每场 100–150KB。**换字体要改三处**：`scaffold-video.py` 的 `FONT_BLOCK_OPEN`（标记块里的字体 id）、`FONT_FALLBACK`（本地兜底）与 `SERIF_STACK` / `SANS_STACK`（渲染用的家族），再把新 id 加进 `video-fonts.mjs` 的 `VIDEO_FONT_IDS`（内联时会校验，不在列表里的 id 直接报错）。前提是新字体在随包运行时的字体清单里（那里只收 OFL 等允许内置分发的许可证）。

## 工程结构（Studio 要求的形状）

根合成 `index.html` 只放：变量声明、8 个场景 host、进度条、音轨、根时间线。

下面的 `1080` / `1920` 是**默认抖音竖屏示例**；选了别的平台就整份换成所选尺寸：`scenes.json` 的 `width` / `height`、根合成 `#main` 与每个 host 的 `data-width` / `data-height`、子合成 `#root` 上的 `data-width` / `data-height` 必须一致。

```html
<div id="main" data-composition-id="main" data-start="0" data-duration="40.5"
     data-width="1080" data-height="1920" data-fps="30">
  <div id="s1" data-composition-id="s1" data-composition-src="compositions/s1.html"
       data-start="0" data-duration="4.6" data-track-index="1"
       data-width="1080" data-height="1920"></div>
  …
  <div id="prog" data-hf-id="prog"></div>
  <!-- 由 scaffold-video.py 按 scenes.json 的 voice 字段写入；不要手写 -->
  <audio id="vo" class="clip" data-start="0" data-duration="40.5"
         data-track-index="2" data-volume="1" data-fade-out="0.5"
         src="assets/imported/<audio-id>.mp3"></audio>
</div>
<script>
  window.__timelines = window.__timelines || {};   // ★ 必须先初始化
  const tl = gsap.timeline({ paused: true });
  tl.fromTo("#prog", { scaleX: 0 }, { scaleX: 1, duration: 40.5, ease: "none" }, 0);
  window.__timelines["main"] = tl;
</script>
```

每个场景 `compositions/sN.html`：`<template>` 包住 `<style>` + `#root` + `<script>`。

```html
<template>
  <style>
    /* mcs:fonts:start ids=noto-serif-sc,noto-sans-sc */
    /* ↓ 这一块由 `mcs video-fonts` 换成按本场用字子集化的 data:font/woff2，不要手改 src */
    @font-face { font-family:'Noto Serif SC'; font-display:block;
                 src: local('Noto Serif SC'), local('Source Han Serif SC'), local('Songti SC'); }
    @font-face { font-family:'Noto Sans SC'; font-display:block;
                 src: local('Noto Sans SC'), local('Source Han Sans SC'), local('PingFang SC'); }
    /* mcs:fonts:end */
    #root{position:absolute;inset:0;overflow:hidden;background:#f1f3f5;color:#0a1f3d;font-family:'Noto Sans SC',sans-serif}
    #s1-h{margin:0;position:absolute;left:72px;right:72px;top:900px;font-family:'Noto Serif SC',serif;font-size:228px;line-height:.94}
  </style>
  <div id="root" data-composition-id="s1" data-width="1080" data-height="1920">
    <h2 id="s1-h" data-hf-id="s1-h">11 天</h2>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    tl.fromTo("#s1-h", { opacity: 0, y: 60 }, { opacity: 1, y: 0, duration: 0.7, ease: "power3.out" }, 0.28);
    window.__timelines["s1"] = tl;
  </script>
</template>
```

## 一定会踩的坑

| 现象 | 原因 | 修法 |
| --- | --- | --- |
| `complete_generation` 报 `nested_structure_needs_subcomposition`（error，CLI 只是 warning） | 单文件里 `.clip` 包着子元素 | **拆成子合成**：根只放 host，内容进 `compositions/sN.html` |
| 画面全静态 / 时间轴不跑 | `window.__timelines` 未初始化就赋值 | 脚本开头 `window.__timelines = window.__timelines || {}` |
| 标题跑到画面顶端 | `h2` 用 `top:` 但没 `position:absolute`，且默认 margin 把内容顶下去 | 加 `margin:0; position:absolute; left/right` |
| GSAP 警告 `target not found` | 选择器指向的元素没有 `id`（只写了 `data-hf-id`） | 每个被动画的元素同时给 `id` |
| 场景结束就断掉 | host 的 `data-duration` 与内容时长不一致 | host 时间窗要覆盖该场全部动画 |
| 文字被判定重叠 | 元素在文档流里堆叠 | 所有定位元素 `position:absolute` + 显式 `top/left/right` |
| `text_below_floor` | 用了 26px 之类的小字 | 标注 ≥28px，正文 ≥30px |
| `line_unread` | 一行停留时间 < 0.5+0.3×词数 | 延长该行停留、缩短文案，或提前入场 |
| `dead_stretch` | 3 秒以上画面无变化 | 尾部加缓慢缩放/位移，或给元素 `data-hold` |
| `first_frame_empty` | 第 0 帧只有背景（社交平台缩略图和钩子都靠它） | 首场标题/主视觉直接在 0 秒可见，不要从 opacity:0 入场 |
| `film_silent` | 没有音轨 | 在 `scenes.json` 写 `voice.src`（工程内相对路径）后重跑 `scaffold-video.py`，由它写 `<audio>`；不要手写 |
| `duplicate_media_discovery_risk` | 同一素材两处出现 | 裁一份不同用途的图（如「全年日线」与「11 月跌段」） |
| 字体不生效 / lint 报 `font_family_without_font_face` | `font-family` 里写了没有 `@font-face` 的家族（`Songti SC`、`PingFang SC`、`Microsoft YaHei` 都会踩） | `font-family` 只写 `'Noto Serif SC',serif` / `'Noto Sans SC',sans-serif`；系统字体放进 `@font-face` 的 `local()` 兜底 |
| 改完文案后有字变成系统衬线体 / 掉字 | 字体子集还是旧文案的 | 重跑 `node <base>/scripts/mcs.mjs video-fonts <工程目录>`；`mcs check` 会先提示 `stale` |
| 换机器渲染字体全变了 | 用了系统字体或没内联 | 只用 OFL 字体并内联子集；`video-fonts --check` 不给 `fresh` 就说明没做 |
| `mcs verify` 报宽高不符 | `scenes.json` 顶层没写 `width` / `height`，或工程里 `data-width` / `data-height` 还是 1080×1920 | 按所选平台改 `scenes.json` 与三个位置的 `data-width` / `data-height`，重新导出；`verify` 也要带 `--expect-w` / `--expect-h` |

## 保存与版本

- 小批量文本修改用 `openmotion_edit_project`（带 `expectedRevision` + `expectedVersionId`，冲突就先 `get_project` 重读）。
- 直接写工程目录也可（Studio 会记成 `Changed outside the app` 并生成版本），写完必须 `openmotion_get_project` 拿新 revision/version 再做 `complete_generation`。
- 导出必须带 `versionId` + `expectedRevision`；repeated requestId 会返回原任务，不会重复渲染。

## 预览面板

`open_preview` 返回的 `nextAction`：Codex 宿主是右侧面板（`open_in_codex`）；**DSH Desktop 的右侧编辑器面板是优先目标**（`presentation` 默认 foreground，切回来再看面板是否真的渲染出内容，并用最新 revision/version 复核）；**只有宿主确实没有面板**（例如别的 Web 部署）时，才在 `preflight` 通过、`previewUrl` 可用的前提下 `record_display`（`visibility:"unavailable"` + 证据），然后用文件路径交付成片，不要假装打开过。

## 成片验收

- 命名：`<标题>-<平台>版.mp4`（默认 `<标题>-抖音竖版.mp4`；横屏写 `<标题>-B站横版.mp4`，3:4 写 `<标题>-小红书竖版.mp4`），发布文案同名加「发布文案」。
- `verification.checks` 全 passed（尺寸、帧率、时长、音轨、全解码、首/中/尾 seek）。
- `mcs verify`：画幅与所选平台一致（`--expect-w` / `--expect-h`）、音轨存在、响度均值/峰值合理（无削波）、语句落点与分镜对齐。
- ffmpeg 从**成品文件**抽 6–9 帧做接触表，核对与分镜一致（不是看工程截图）。

## 时长与节奏

- 15–20s：一个钩子 + 一个数字 + 一个结尾。
- 30–45s：6–8 场，2–6s 一场，硬切为主，场内有缓慢推近/位移。
- **竖屏 30–45s 是抖音的完播基准**，超过 45s 完播率明显下降，优先砍字而不是加速旁白。
- **横屏（B站 / YouTube）可以按内容放宽到 45–90s**，但这是改变时长档位，先跟用户确认；不要因为「横屏容得下」就擅自加长。
