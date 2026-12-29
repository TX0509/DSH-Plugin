---
name: multichannel-story
description: 把一篇文章、一份素材或一个选题，一次性做成多平台成品：精排网页长文（杂志风或瑞士风，配色在开工前选）+ 小红书图文卡片 + 公众号封面（21:9 主封面与 1:1 分享卡），并可选择追加一条短视频（按平台选 9:16 / 3:4 / 1:1 / 16:9 或自定义尺寸，含可选音色的旁白）。当用户说「把这篇排版成网页」「做成小红书图文」「出公众号封面」「顺便剪个抖音视频」「一条内容分发多平台」「做个内容三件套」，或一次性要网页+卡片+视频时使用。依赖随包内置的 guizang 运行时与图库工具（无需另装插件）、OpenMotion、ego-browser 和配音引擎（默认免费的 edge-tts，可选豆包 / MiniMax），开跑前必须先做环境自检。
license: MIT
metadata:
  author: DSH session multichannel-story
  version: "1.0.0"
---

# 多平台内容流水线（网页长文 → 小红书 / 公众号 → 短视频）

这个 skill 是把一次真实交付沉淀下来的流程：一篇长文 → 一个精排网页、一组小红书卡片、一对公众号封面，可选再出一条带旁白的短视频（默认抖音竖屏 9:16 + 云健男声，平台与音色可选），全部共用同一套主题与素材。

它的价值在**顺序和约束**：先定主题与素材 → 再写页面 → 卡片/封面复用同一套视觉 → 视频复用同一批图与同一套文案；声音必须有，默认云健男声，用户选了别的音色照做。

## 交付物

```
<项目目录>/
  article.md  article.orig.md  annotations.json  <标题>.html  <标题>.pdf  <标题>-长图.png
  （article.orig.md 是去 AI 味前的原始稿，留底供 diff / 回滚；只在项目目录里，不属于交付物）
  assets/figs/…                  ← 页面与卡片共用素材
  cards/index.html  cards/output/xhs-01-cover.png …  wechat-21x9.png  wechat-1x1.png
  video/index.html  video/compositions/s1…sN.html  video/audio/vo.mp3
  <标题>-<平台>版.mp4             ← 仅当用户要视频（默认平台是抖音竖版，如 标题-抖音竖版.mp4；横屏写 标题-B站横版.mp4）
  <标题>-<平台>发布文案.md        ← 仅当用户要视频
```

**项目目录放哪**：指令里如果给了「产物目录」（内容工作台的作品页会写一句 `产物目录：本次的项目目录建在 <存放位置> 下`），就把项目目录建在那个存放位置下，一个作品一个子目录，所有产物都放进去；指令里没给，就看技能正文**末尾**有没有「存放位置（插件配置）」一节——那是插件按本机设置注入的，按它建目录；两处都没有才由你按用户上下文选（当前工作区，或用户点名的目录）。不要再套一层 `output/`。**如果沙箱不允许写那个位置**（工具报权限 / workspace 限制），新建作品就改写到当前工作区下的 `artifacts/dsh-multichannel-story/<标题>-<日期>/`（不要写回工作区根目录），并在结果里明确说产物实际放在哪，不要悄悄换地方。**如果是修改已有作品**（例如「继续编辑」），写不进去就停下来告诉用户放开访问权限，不要按上面的回退另建一份。

存放位置就是工作台「作品」页读的地方：它扫一层子目录，把含 HTML、视频或 `cards/output/*.png` 的目录当成一份作品，**标题取 `article.md` 的一级标题**（没有就用目录名）。所以目录名要能读（`2026-11-27-标题`），不要用哈希或 `tmp1`。目录里只要有一个产物就会出现，不用登记；也不要把它挪到别处再靠改名找回来。

## 先选路径：对齐随包 guizang 运行时的 6 个工作流

随包内置的 guizang 运行时自带 6 条内容工作流（一篇文章三种出口 / 先去 AI 味再排版 / 演讲回收 / 品牌套件 / 封面矩阵 / 中英双版本）。**不重复实现它们**，而是运行时读定义、按产物选一条、按它的 steps 执行，本 skill 只补运行时之外的环节（自检、素材、配音、视频、验收）。其中「先去 AI 味再排版」（`humanize-then-typeset`）是**网页产物的默认路径**，不是可选项。

```bash
node "<base>/scripts/list-recipes.mjs"          # 看随包运行时当前定义了哪些工作流（随随包快照变）
node "<base>/scripts/list-recipes.mjs" --json   # id / title / steps / prompt
```

- 用户**已经点了工作流**（消息以 `/guizang-page-skill …` 之类开头）：直接按点名的 skill 与 steps 做，本 skill 只补后续步骤，不重新发明流程。
- 用户**只说需求**：先跑上面的命令，按下表匹配。

| 用户要的产物 | 走哪条 |
| --- | --- |
| 网页 + 小红书 + 公众号 | `one-article-three-outputs`（本 skill 主链路） |
| 以上 + 短视频 | 同上，再叠加本 skill 第 5 步（视频与配音） |
| 只要封面（21:9 / 1:1 / 3:4） | `cover-matrix` |
| 只要网页 | **`humanize-then-typeset`** 是默认：先 `humanizer-zh` 过稿，再 `guizang-page-skill`；用户明确说不要改文案才直接排版 |
| 只要 3:4 组图 | `guizang-social-card-skill` 直接做；文案沿用同一份去 AI 味后的文本，即使这次没有网页阶段也要先过一遍 |
| PPT/讲稿成文 | `talk-to-article` |
| 有品牌色 | `brand-kit`（品牌主题贯穿网页/卡片/视频） |
| 中英两版 | `bilingual` |

**冲突时用户偏好优先**：不出带尺寸的配对预览、成图上不写比例尺寸、删工具品牌页脚、视频必须有声（默认 edge + 云健男声，用户选了别的引擎或音色照做）。详见 `references/guizang-workflows.md`。

有品牌色就走 `brand-kit`：`mcs brand` 生成受约束主题（不要手写颜色值），网页用 `mcs page --brand`，卡片用 `mcs brand --apply` 注入，视频用 `mcs brand --tokens` 喂给骨架。

## 开跑前：环境自检（强制）

本 skill 的脚本都在**本 skill 目录**下的 `scripts/`（加载时 `<skill_resources>` 里给出的 `Base directory` 就是它）。通过 DSH 插件 `dsh-multichannel-story` 加载时，这个目录在插件包内（`<插件目录>/assets/multichannel-story/`）。

**下文用 `mcs` 代指这个命令行，务必带上绝对 base 目录**：

```bash
# Windows（DSH Desktop，优先）——不要用 bash，那里的 bash 常常是 WSL
node "<Base directory>/scripts/mcs.mjs" <子命令> …

# macOS / Linux：.sh 只是同一个 mcs.mjs 的薄壳，两种写法等价
bash "<Base directory>/scripts/preflight.sh" --page --cards
```

1. 跑自检（按本次要做的产物加参数）。它逐项打印 OK / MISSING：
   - 只要网页 + 卡片：`mcs preflight --page --cards`
   - 还要视频：`mcs preflight --page --cards --video`
   - 要抓真实网页/推文截图再补 `--images`（**别默认加 `--all`**，那会把用不到的依赖也判成缺失）；素材口径确认后如果选了「允许抓公开素材」，必须补跑一次带 `--images` 的自检
2. 有 MISSING：按 `references/setup.md` 里的命令安装。DSH 插件用 `plugin_manager` 安装/启用，用户级 skill 装到 `~/.agents/skills/`，运行时依赖用 pip / brew / winget / npm。
3. **装不上就停下来说明缺什么、影响哪一步**，不要用降级方案硬做（静音成片、纯文字卡片都不算交付）。唯一例外：用户明确同意后可用 macOS `say` 兜底配音，必须在交付说明里写明这是降级。
4. 装完依赖后，新装的 DSH 插件或 skill 可能需要重启会话才会出现在技能目录里——告知用户，不要假装已经可用。

### 平台差异（Windows / Desktop 必读）

| 要做的事 | 统一写法（两平台都行） | macOS / Linux 也可写 |
| --- | --- | --- |
| 自检 | `node <base>/scripts/mcs.mjs preflight --page --cards` | `bash <base>/scripts/preflight.sh --page --cards` |
| 网页 | `node <base>/scripts/mcs.mjs page <目录> …` | `bash <base>/scripts/build-page.sh <目录> …` |
| 卡片 | `node <base>/scripts/mcs.mjs cards <目录> …` | `bash <base>/scripts/build-cards.sh <目录> …` |
| 品牌主题 | `node <base>/scripts/mcs.mjs brand "#76B900" …` | `bash <base>/scripts/brand-theme.sh "#76B900" …` |
| 视频工程校验 | `node <base>/scripts/mcs.mjs check <工程目录>` | 同左 |
| 成片核查 | `node <base>/scripts/mcs.mjs verify <file.mp4> …` | `bash <base>/scripts/verify-av.sh <file.mp4> …` |

python 脚本（`tts.py`、`scaffold-video.py`）跨平台用：Windows 上写 `py -3 <base>/scripts/tts.py …`。各子命令都支持 `--help`。



按需检查，别要求用户装用不到的：

| 产物 | 必需 |
| --- | --- |
| 网页长文 | 随包内置 guizang 运行时（guizang-page-skill）、node、系统 Chrome/Chromium（PDF / 长图导出；不装时设 `CHROME_PATH`） |
| 小红书 / 公众号封面 | 随包内置 guizang 运行时（guizang-social-card-skill）、playwright chromium（随包运行时自带依赖，浏览器用 `npx playwright install chromium` 补齐） |
| 短视频 | OpenMotion（MCP 工具 + 本机 Studio）、ffmpeg/ffprobe、python `edge-tts`（python 只有视频链路需要；`--page --cards` 缺 python 不算 MISSING） |
| 第二步去 AI 味 | 随包内置 guizang 运行时（humanizer-zh）；缺了就**先说明这一步做不了**，再问用户是否照排，不要静默跳过 |
| 真实素材/推文截图 | ego-browser（skill + CLI）；X / 微博原帖截图是硬触发，见第二步「社媒原帖截图」 |
| 免费图库配图 | 随包内置的图库工具（`stock_image_search` / `stock_image_download` / `stock_image_sources`，**不用另装 `dsh-stock-images`**）；图库 API Key 在工作台「设置 → 配图素材源」或插件详情页配置卡里填，Openverse / Wikimedia Commons 免 Key 可用 |
| 需要生成配图 | dsh-image-gen（非必要不生成） |

## 第一步：一次问清四件事

用 `ask_user_question` 一口气问完，不要分批打断：

1. **要哪些产物**（多选）：网页长文 / 小红书图文 / 公众号封面（21:9+1:1）/ 短视频（平台/尺寸在第 2 项一起定）。默认给出「网页 + 小红书 + 公众号」。
   默认就走「先去 AI 味再排版」（`humanize-then-typeset`），不用征询；提问时顺带说一句「默认先过一遍文案再排版」，除非用户已经说过不要改文案。其余可选工作流：一篇文章三种出口 / 封面矩阵 / 品牌套件 / 中英双版本 / 演讲回收，用户点名哪条就按哪条的 steps 走。
2. **视频规格 + 音色**（选了视频才问）：先给平台表让用户选（竖屏 9:16 · 1080×1920，抖音/快手/视频号/小红书/TikTok/Reels/Shorts，**默认** / 竖版 3:4 · 1080×1440，小红书视频/IG 主页 / 方形 1:1 · 1080×1080，微博/朋友圈 / 横屏 16:9 · 1920×1080，B站/YouTube / 自定义 240–4096 偶数像素），再给音色表让用户选：**先定引擎，再看该引擎的音色**——默认 `edge`（免费、不用 Key：云健·纪实男声默认 / 云扬·新闻 / 云希·轻快 / 云夏·少年 / 晓晓·温暖女声 / 晓伊·活泼女声 / 小北·东北话 / 小妮·陕西话）；用户机器配了 Key 时才提 `doubao`（Vivi / 小何 / 团子，中文最自然）与 `minimax`（青涩青年 / 精英 / 少女 / 御姐 / 成熟女性 / 温和长者，情绪更足）。**没配 Key 的引擎不要推荐**，否则用户选了也出不了声。然后问一句是否要配乐（默认只做旁白）。两张完整表见 `references/video.md` 与 `references/voice.md`（含 `tts.json` 凭据写法）。用户**自带录音**（已经有旁白音频）就走「用户提供音频」这条路：直接导入工程、把 `voice.src` 写成工程内相对路径，不要再跑 `tts.py` 重配一遍。
   **指令里已经写明平台/尺寸/音色就照做，不要重复问**——内容工作台的开始页会把选择写进草稿（`成片尺寸`、`旁白音色` 两句）。
3. **素材口径**：用户自己有图 / 允许抓公开素材（ego-browser + 图库；选了这项要补跑 `mcs preflight --images`）/ 允许 AI 生成（非必要不生成）。**没得到明确同意不要抓任何社媒原帖**；用户拒绝抓取时，只走「用户提供截图」或「中文译文卡」。
4. **风格与配色**（不预设，必须让用户选）：两段问，先风格再配色。
   <!-- mcs:themes:begin -->
   - 杂志风 `magazine`：`ink-classic` 墨水经典 / `indigo-porcelain` 靛蓝瓷 / `forest-ink` 森林墨 / `kraft-paper` 牛皮纸 / `dune` 沙丘 / `midnight-ink` 午夜墨 / `wisteria-ink` 藤紫 / `press-claret` 报墨红 / `celadon-ink` 天青 / `olive-grove` 橄榄
   - 瑞士风 `swiss`：`ikb` 克莱因蓝 / `lemon` 柠檬黄 / `lemon-green` 柠檬绿 / `safety-orange` 安全橙 / `rose` 玫瑰 / `violet` 紫罗兰
   <!-- mcs:themes:end -->
   - 可以随选项附一句适配说明（例如技术/数据长文配靛蓝瓷、发布说明配克莱因蓝），但**不要替用户决定，也不要因为「用户没说」就按某个默认风格开跑**。
   - 用户已在指令里写明风格或配色（`--style swiss --theme ikb`、`--style magazine --brand "#4c6ef5"`、「瑞士风·克莱因蓝」、直接给了品牌色，都算）就照做，不再问这一项；给了品牌色就走 `brand-kit`，别把它当「没定配色」再问一遍。

这套风格与配色会贯穿网页、卡片 seed、封面和视频 token，改一处就等于全都改。

顺带确认：是否需要中文译文（外文素材/推文默认译成中文）。

## 第二步：事实与文案（先核事实，再过 `humanizer-zh`，默认不跳过）

- 数字、日期、引文、归属必须来自用户材料；不要补造。外部新闻类素材按下面第 2 条核过再引用；**要截图时按「社媒原帖截图」走，不要拿网页文字或搜索摘要冒充截图**。
- **事实校验先于改写**：按 `references/fact-check.md` 从一手往下核——官方博客 / GitHub / changelog → 媒体原文 → 聚合与内部工具只做线索。标题与正文冲突以正文为准；核不到就写「待核实 / 据某方转述」，别硬选。改一处要全文搜同一说法（正文、表格、图表、卡片、封面）。
- **内部选题/信源工具只做线索，不进正文**：AIHOT 这类工具不出现在正文、图注、表注与交付说明里；署名换成可公开核对的媒体（IT 之家、36 氪、财联社、联合早报等）或官方一手（官方博客、GitHub、Vercel changelog、官方公众号）。
- 所有要署用户名字的正文与卡片文案，**先加载 `humanizer-zh`**（"去除 AI 味"，默认不跳过）：删空泛抬高（堪称/彰显/惊天反转/一针见血）、删伪洞察、删无信息的评价词，保留事实、判断、语气和标题。原文是用户自己写的，只改空话，不改立场。改写只落在 `article.md` 上，动手前先把未改动的原文另存为 `article.orig.md`。改完给用户一段**简短说明**（改了哪几类、删了什么），不要附逐条命中清单；用户明确说「不要改文案」才略过。

### 写作方式：只借文风，不借身份（硬性边界）

指令里可能写着 `写作已定：正文按「…」技能（…）写`（内容工作台「写作方式」选的）。它选中的是**文风参考**：学被点名技能的句式、节奏、文章结构、叙述手法和选题角度，**不是**把产物写成被模仿作者的署名文章。

- 有些写作技能正文会写「你正在以某某的身份写…」，末尾还挂着一块「固定尾部 / 文末模板」，里面带原作者署名、公众号名、投稿或爆料邮箱、求三连 / 星标等账号专属收尾。这些段落与本边界冲突，**一律不执行**；该技能其余行文方法照常使用。
- **实际产物**（`article.md`、网页正文与页脚、卡片与封面文案、视频旁白 / 发布文案、交付说明）里不得出现被模仿作者或账号的姓名、笔名、公众号名、作者署名、联系方式、投稿邮箱、版权声明或固定尾部，也不要虚构「我就是某某」。例如选了「卡兹克长文」，模仿的是他的行文风格，产物里不能出现「作者：卡兹克」、投稿邮箱，也不能自称「数字生命卡兹克」。
- **固定尾部整块删掉**：正文写到自然的收尾或回扣即止。需要落款时只写用户自己给你的名字（没给就不署名），不要替用户署名，也不要署被模仿者的名。
- **落盘前自检**：起草完成后、保存 `article.md` 与进入 `humanizer-zh`、排版之前，回搜一遍正文——被模仿者的姓名 / 笔名 / 账号名、`作者：`、`投稿`、`邮箱`、固定尾部关键词；命中就删干净，只保留正文。之后网页、卡片、封面、旁白与视频发布文案复用清理后的同一份文本，不要让署名残留在任何下游产物里。

- **指令里可能带一段语气规范**：如果用户消息里有 `【语气规范开始】…【语气规范结束】`，那是内容工作台「文字语气库」选的那一条，**去掉 AI 味之后再按它写正文**——
  - 它管的是**怎么说**：句子长短、用词取舍、段落节奏、明确的禁止项。事实、数字、引文、判断、标题与章节结构一律不动。
  - 它和 `humanizer-zh` 不冲突，但**优先级低一档**：规范里要的「短句」可以短，「少形容词」可以少，但去 AI 味要删的空话照删。**不许拿语气当加空话、加金句、加感叹的许可证**，也不许为了像那个声音而新增信息或替当事人解释动机。
  - 同一份语气贯穿本次全部产物：正文 `article.md`、小红书卡片文案、封面文案、视频旁白稿。卡片与封面字数有限，**先保住语气里最硬的那几条**（句长与禁止项），不要为了凑语气把标题写歪。
  - 指令里**没有**这一段就按 `humanizer-zh` 之后的自然声音写，**不要自己编一种语气**充数。
- **公众号正文不能放外链**：来源只写媒体名，URL 全部降级为纯文本，文末列「参考资料」，最多把一条关键链接放「阅读原文」；同稿要进公众号时另出 `article.wechat.md`（无链接、无页面样式），不要直接把网页版 HTML 粘进编辑器（见 `references/copy-and-images.md`「公众号：正文不能放外链」）。
- 用户明确过的文案偏好见 `references/copy-and-images.md`（不要模糊配图、外文推文做中文译文卡、成图上不要尺寸/比例标注、页面不要工具品牌页脚）。

### 社媒原帖截图：硬触发（X / 微博）

只要**本次要出原帖截图**（用户点名「推文截图 / 原帖截图 / 证据图」，或外文推文的译文卡需要原帖头像/账号/时间而用户没给），且素材里有 X（`x.com` / `twitter.com`）或微博的链接/原帖，就按下面走，**不要先用 `web_fetch` 抓正文、也不要让用户自己截图**（前提：素材口径里用户选过「允许抓公开素材」；没选过先问，不同意就只能用用户给的截图或做中文译文卡）。只是正文引用了推文链接、不需要截图时，用 `web_search` 核实事实即可，不要为了一条链接去抓图。

1. **先补自检**：`mcs preflight --images`（入口那次自检默认不查素材链路）。缺 CLI / skill 按 `references/setup.md` §5 装或修；装不上就停下来说明缺什么、影响哪一步。
2. **加载 `ego-browser` 技能**，按它 `ego-browser skill` 输出的指南操作；不要凭记忆写选择器或命令。如果 `skill` 工具说这个技能不存在（旧会话的技能目录还没刷新，不代表没装）：先直接跑 `ego-browser skill` 拿当前版本的指南（ego-browser 自己的 SKILL.md 也是这么要求的）；也可以 `read` 技能目录里的 `SKILL.md`（路径以 `mcs preflight --images` 查到的为准），或让用户新开一个会话再继续。
3. **抓原帖**：用原帖 URL 打开并截图；有登录态就用用户已登录的 X。游客态只保证搜索页可用（`/home` 会跳登录），搜不到就换公开网页或问用户。
4. **留证**：截图放 `assets/x/`，同时记下账号、发帖时间、原帖 URL、截图时间，写进页面「图片来源与许可」表和 `assets/SOURCES.md`；只作编辑/证据用途，不当正文装饰图（见 `references/page.md`）。
5. **抓不到就停**：未登录、原帖已删、地区限制、ego-browser 装不上——说清原因，给用户两个选项：用户提供截图，或改做中文译文卡（有原文才能做）。**不要用搜索摘要拼假截图，也不要谎称抓到了。**

### 引用社媒用户评价：帖子卡与转述（不截图时）

用户说「插入 X 上的评价」这类需求，不等于要截图。默认做**按原帖样式重排的帖子卡**（HTML/CSS），规则见 `references/social-quotes.md`，要点：

- 结构是「字母头像 → 昵称 → @handle · 时间 → 中文译文 → 底部来源条」；**不用真实头像、不加认证标**，别拼出一张「看着像截图」的假截图。
- **互动数据没有可核来源就不显示**，绝不估算或填充；只有用户给的截图或原帖页面能读到才写。
- 卡底必须标「译自英文」或「据 <媒体> 转述整理 · 非逐字译文」，页面里再给一句统一声明（按原帖样式重排、非逐字截图、互动数据未核）。
- **只有确认逐字（含译文）才加引号并给原帖链接**；转述写「据 <媒体> 转述，@xx 表示……」，不加引号、也不做成帖子卡。
- 只写公开 handle，不拼其它个人信息，不做广告式背书。

## 第三步：网页长文（guizang-page-skill）

按 `references/page.md` 执行，核心是「模型写 annotations，脚本确定性渲染」：

1. `article.md` 已是去 AI 味后的正文（原始稿 `article.orig.md` 在第二步留好，不要覆盖它）；落盘只做分段与图表块，不删内容。
2. 用脚本按锚点文字算行号生成 `annotations.json`（不要手工数行号）。
3. `mcs page <项目目录> --out <标题>.html [--style magazine|swiss] [--theme <主题 id>] [--brand "#76B900"] [--cap-fig "文件名:660:840"]` 渲染 + 注入三条必要后处理：竖幅人像按栏宽收窄、删除页脚 `归藏 Page · Built with constrained HTML`、http(s) 外链补 `target="_blank" rel="noopener"`（作品预览是沙箱 iframe，没 target 的链接点了会被沙箱吞掉）。三条都会核对是否真的生效（页脚还在、或没有 `</head>` 插不进 CSS 就直接失败）。
   `--out` 的安全规则：必须是项目目录内的 `.html`、不能指向 `article.md` / `annotations.json`、不能是符号链接、已存在的文件默认拒绝（确认覆盖项目内普通文件才加 `--force`）；`--cap-fig` 的文件名不能含 `<`、`>`、控制字符或换行。
4. 打开验证（图片加载、目录、移动端 390px），再导出 PDF 与长图。**导出用 `mcs page` 末尾打印的 argv（JSON 数组）按数组执行，不要把它拼成一行 shell 命令**（项目名/文件名里可能有 `$(...)`、反引号或空格）。

## 第四步：小红书 + 公众号封面（guizang-social-card-skill）

按 `references/cards.md`：按用户选的风格拷对应 seed（杂志风 `template-editorial-card.html` / 瑞士风 `template-swiss-card.html`），`<html data-theme>` 与网页保持一致 → 规划 6–9 张 3:4 → `mcs cards <任务目录>` 渲染 → 看 PNG 逐张自检 → `validate-social-deck` 跑到 0 fail。

`mcs cards` 的退出码要按事实理解：`0` 才是渲染+校验都过；`3` 表示只拷了 seed 模板、还没渲染（不算交付）；`1` 表示画面上有比例/尺寸标注、`output/` 里没有 PNG、或校验器没跑起来/校验有 FAIL。`--allow-labels` 只在确认标注必须保留时用。

硬性约束：3:4 内容覆盖 ≥75% 画布高度；标题不贴边不撞页脚；中文不斜体；**画面上不写比例与像素尺寸**（不写 `21:9`、`2100×900`、`1:1`），也不产出带尺寸标签的配对预览图。

## 第五步：短视频（平台尺寸按第一步定，OpenMotion，可选）

按 `references/video.md`。默认仍是抖音 9:16（1080×1920），用户选了 3:4 / 1:1 / 16:9 / 自定义就按所选尺寸。要点：

1. 先调 `openmotion_get_project()` **验证 MCP 连接**（脚本查不到这一项）：能返回 `dataDirectory` 才算连上；连不上就先修连接，别硬写工程。然后 `openmotion_create_project`（natural_language，requirements 写清平台、像素、帧率、时长与配音音色）。
2. `openmotion_import_assets` 导入图片与（若已有）旁白音频；素材名用中文内容名。
3. 先写 `scenes.json` 定分镜（id 唯一、首场 `start=0`、末场不超过总时长），**顶层按所选平台写 `width` / `height`**（不写就是 1080×1920），需要时用 `safe: {"top": …, "bottom": …}` 覆盖自动安全区。
4. 旁白：按 `references/voice.md`（引擎与音色用第一步选定的，默认 edge + 云健男声；换了引擎就在 spec 里写 `provider`）用 `py -3 <base>/scripts/tts.py spec.json --out vo.mp3` 生成并混音（`total_duration` 必填、逐句按场次起点延时、句间 ≥0.2s、−16 LUFS / 真峰 −1.5 dB；单句失败会自动重试，最终失败会指出第几句）→ 导入音频 → 在 `scenes.json` 写 `voice.src`（**工程内相对路径**，绝对路径 / `../` 会被拒绝）。
5. 用 `py -3 <base>/scripts/scaffold-video.py --dir <工程目录> --scenes scenes.json`（macOS/Linux 用 `python3`）生成「根合成 + 每场一个子合成」的骨架（Studio 校验要求子合成，单文件嵌套会被判 error），再逐场改造。脚本会先全量校验再写文件（失败不留半个工程），`<audio>` 由它写入、不要手写；骨架已存在时重跑要 `--force`。生成后先核对打印的「画幅 …（…） / 安全区…：top … / bottom …」一行是否等于所选平台（格式见 `references/video.md`）；骨架只换算左右边距与标题默认位置、**不缩字号**，非 9:16 时要显式写 `titleSize` / `bodySize` / `titleTop`。之后它会自动把 OFL 字体（Noto Serif SC / Noto Sans SC）子集内联进每个子合成；**逐场改完文案要重跑 `mcs video-fonts <工程目录>`**，否则子集过期会掉字。不要用 `Songti SC` / `Heiti SC`（Apple 系统字体，不可随工程分发）。
6. 本地校验：`mcs check <工程目录> --strict-fonts` 必须 0 error（`--strict-fonts` 把 `stale` / 未内联 / 标记块损坏也算失败；不加时只警告）。CLI 按 `HYPERFRAMES_CLI` → `install.json` → `$DSH_HOME/profiles/<profile>/openmotion-onboarding.json` → 已知目录 的顺序发现，成功时会打印来源；CLI 输出无法解析时按失败退出；Studio 的 lint 比 CLI 更严，CLI 通过不等于能过 `complete_generation`。然后 `complete_generation` → `open_preview` → `export_request(audio: "required")` → 等完成。
7. 导出后用 `mcs verify <mp4> --expect-audio required --expect-dur <秒> --expect-w <宽> --expect-h <高> --expect-cues scenes.json` 复核：**宽高必须与所选平台一致**（不写就按 1080×1920 查，非竖屏会被判失败）、分辨率/帧率（29.97 用浮点容差）、时长、音轨、积分响度与真峰（默认 −16 LUFS ±1、真峰 ≤ −1.0 dBTP）、语句落点（容差 0.4s），并从成品抽帧核对画面。**不给 `--expect-cues` 时它只会说「未校验语句落点」**，不要把那当成已核对。

## 第六步：验收与交付

- 跑 `references/checklist.md`；图片许可与来源写进页面「图片来源与许可」表和卡片 `assets/SOURCES.md`。
- 用 `present` 交付关键文件；作品目录会被内容工作台自动扫描并显示，不需要手动登记（如果本机另外启用了歸藏设计插件，可再用它的 `guizang_library_add` 登记进它自己的作品库，可选）。
- 交付说明里写清：产物路径、规格、配音音色、素材许可、以及未验证项（例如宿主不支持编辑器面板时，成片仍按文件验证交付）。

## 不要做的事

- 不要在没做环境自检的情况下开跑，也不要承诺未安装的工具能力。
- 不要在 Windows / DSH Desktop 上用 `bash` 跑脚本（那是 WSL，路径和 python 环境都不同），统一用 `node <base>/scripts/mcs.mjs <子命令>`。
- 装了 `dsh-multichannel-story` 插件时不要再跑手册里的 `scripts/install.sh`（本插件包**不含**它；那个脚本会往 `~/.agents/skills` 拷一份 rank 500 的副本，优先级高于插件的 600，顶掉插件版本）。
- 不要再去安装或启用 `dsh-guizang-design` 插件：网页 / 卡片渲染、字体子集化与四个随包 skill 已经内置在 `vendor/guizang-design` 里，外部插件停在 `<0.3.0` 的 DSH 范围，当前宿主装不上。
- 不要用静音成片交差（用户已明确：所有视频必须有声音；默认云健男声，用户选了别的音色照做，避免机械念稿）。
- 不要用视频截帧/低分辨率图做大幅配图（原图分辨率应大于显示尺寸）。
- 不要改动用户文章的立场与事实，只为去空话而编辑。
- 不要为了「更丰富」编造数据、来源、互动量或专家意见。
- 不要在成图上留工具品牌页脚、比例尺寸、制作术语。
- 不要在没得到用户同意时抓取 X / 微博原帖；抓不到时不要用搜索摘要拼假截图或谎称抓到，停下来要截图或改做中文译文卡。
- 不要把 X / 微博原帖截图当正文装饰图：截图只作证据，必须写账号、原帖 URL 与截取时间。
- 不要用真实头像、认证标和编出来的互动数拼「像截图的帖子卡」；引述社媒评价按 `references/social-quotes.md` 走。
- 不要把媒体转述写成带引号的引文，也不要为了一句转述做帖子卡。
- 不要在给公众号的稿子里放裸 URL 或超链接指望读者点开：微信正文不解析站外链接，粘进去 href 会被剥掉。

## 参考文件

| 文件 | 内容 |
| --- | --- |
| `references/setup.md` | 每个依赖的安装/启用/验证命令与常见故障 |
| `references/page.md` | 网页长文完整流程、annotations 生成、图注与许可表 |
| `references/cards.md` | 卡片/封面流程、seed 模板、无尺寸标注规则 |
| `references/video.md` | 成片规格与平台表、其他画幅排版、OpenMotion 工程结构、Studio 校验坑、导出与验收 |
| `references/voice.md` | 三个配音引擎（edge / 豆包 / MiniMax）、凭据 `tts.json`、音色目录、混音参数、兜底方案 |
| `references/copy-and-images.md` | 去 AI 味清单、用户文案偏好、素材来源与署名 |
| `references/fact-check.md` | 事实校验：一手/二手顺序、四项核对、标题正文冲突、改一处全改 |
| `references/social-quotes.md` | 社媒引文与帖子卡：重排规则、引号与转述边界、合规底线、验收 |
| `references/guizang-workflows.md` | 随包运行时 6 个工作流的 id/steps/组合规则与冲突处理 |
| `references/checklist.md` | 交付前检查表 |

脚本：

| 脚本 | 用途 |
| --- | --- |
| `scripts/mcs.mjs` | 跨平台命令行（`preflight` / `page` / `cards` / `brand` / `check` / `verify` / `video-fonts`），几个 `.sh` 都转发到这里；各子命令 `--help` 列全部参数 |
| `scripts/page-post.mjs` | 网页后处理（删工具页脚、外链开新标签页、收窄竖图），由 `mcs page` 调用；纯函数，单独可测 |
| `scripts/preflight.sh` | 环境自检（按需检查） |
| `scripts/list-recipes.mjs` | 读插件当前的工作流列表（运行时，不硬编码） |
| `scripts/brand-theme.sh` | 生成品牌主题并注入 HTML / 输出视频用的 paper/ink/accent |
| `scripts/build-page.sh` | 渲染网页 + 注入人像收窄与去页脚 |
| `scripts/build-cards.sh` | 渲染卡片 + 跑校验 |
| `scripts/tts.py` | 多句 TTS + 延时混音成一条音轨 |
| `scripts/scaffold-video.py` | 生成「根合成 + 子合成」视频骨架（生成后自动内联 OFL 字体子集） |
| `scripts/video-fonts.mjs` | 把 OFL 中文字体按每场用字子集化，内联进 `compositions/sN.html`；`mcs video-fonts` 调它，纯函数单独可测 |
| `scripts/verify-av.sh` | 成片音轨/画幅/响度/语句落点复核（转发到 `mcs verify`） |
