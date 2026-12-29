# 环境安装与自检

先跑自检，按它报的 MISSING 逐项装。**只装本次要用的**，别默认加 `--all`（它连 `--images` 一起查，会把本次用不到的 ego-browser 判成缺失）。

```bash
node "<base>/scripts/mcs.mjs" preflight --page --cards    # 网页 + 卡片
node "<base>/scripts/mcs.mjs" preflight --page --cards --video   # 还要视频
node "<base>/scripts/mcs.mjs" preflight --page --cards --images  # 还要抓截图 / 找图库素材
```

`<base>` 就是加载技能时 `<skill_resources>` 给出的 `Base directory`（插件安装时在插件包的 `assets/multichannel-story/` 下）。

## 0. Windows（DSH Desktop）差异

`scripts/*.sh` 现在只是转发到 `scripts/mcs.mjs` 的薄壳，Windows 上**直接调 mcs.mjs** 即可，
不要依赖 `bash`——DSH Desktop 里的 `bash` 常常是 WSL，路径与 Python 环境都不是同一套。

| 事项 | 统一写法 | macOS / Linux 也可写 |
| --- | --- | --- |
| 自检 | `node <base>/scripts/mcs.mjs preflight --page --cards` | `bash <base>/scripts/preflight.sh --page --cards` |
| 网页 | `node <base>/scripts/mcs.mjs page …` | `bash <base>/scripts/build-page.sh …` |
| 卡片 | `node <base>/scripts/mcs.mjs cards …` | `bash <base>/scripts/build-cards.sh …` |
| 品牌主题 | `node <base>/scripts/mcs.mjs brand …` | `bash <base>/scripts/brand-theme.sh …` |
| 视频工程校验 | `node <base>/scripts/mcs.mjs check <工程目录>` | 同左 |
| 成片核查 | `node <base>/scripts/mcs.mjs verify …` | `bash <base>/scripts/verify-av.sh …` |
| python（仅视频链路） | `py -3` 或 `python`（自检会自动挑） | `python3` |
| OpenMotion CLI | `%LOCALAPPDATA%\openmotion\node_modules\hyperframes\bin\hyperframes.mjs` | `~/openmotion/node_modules/hyperframes/bin/hyperframes.mjs` |
| edge-tts | `py -3 -m pip install edge-tts` | `python3 -m pip install edge-tts` |
| ffmpeg | `winget install Gyan.FFmpeg` | `brew install ffmpeg` |

python 只有视频链路（TTS / 视频骨架）需要：`--page --cards` 缺 python 只提示、不算 MISSING。
python 脚本（`tts.py` / `scaffold-video.py`）本身跨平台，Windows 上用 `py -3 <base>/scripts/tts.py …` 调用。
`Pillow` 是可选项（图片裁切/接触表，ffmpeg 也能替代）：缺了自检只提示，不算失败。


## 1. 随包内置的 guizang 运行时（网页 / 卡片 / 去 AI 味）

**不需要再安装 `dsh-guizang-design` 插件**：上游已停在 `0.1.4`，`engines.dsh` 还是 `<0.3.0`，当前 DSH 装不上。
`dsh-multichannel-story` 已经把实际用到的部分冻结在 `<插件目录>/vendor/guizang-design/`，
随包提供四个 skill：`guizang-page-skill`、`guizang-social-card-skill`、`guizang-ppt-skill`、`humanizer-zh`；
它们由本插件的 skill provider 注册进技能目录，渲染 / 导出 / 字体内联由 `mcs` 直接调用这个目录里的脚本。

自检会报四类状态：
- `guizang runtime`：运行时目录（默认是随包副本；设 `GZ_ROOT=<目录>` 可临时改用另一份完整拷贝）；
- `运行依赖 playwright / puppeteer-core / subset-font`：插件根 `package.json` 声明的 npm 依赖（装在 `<插件目录>/node_modules`）；
- `Chrome（PDF / 长图导出）`：导出用系统 Chrome/Chromium（`CHROME_PATH` 或常见安装位置；只装 `puppeteer` 全量包时可用它自带浏览器）；
- `playwright chromium`：卡片截图用的浏览器缓存（macOS `~/Library/Caches/ms-playwright`）。

需要补依赖时：

```bash
cd <插件目录>
npm run setup-runtime                       # 等价于 npm install --omit=dev --ignore-scripts --no-package-lock
npx playwright install chromium             # 只有卡片截图缺浏览器时
```

常见问题：
- 技能目录里没有 `guizang-*` / `humanizer-zh` → 完全重启 DSH，再**新开一个会话**；随包 skill 由本插件注册（rank 575，高于旧插件的 600、低于用户技能 500）。
- `render.mjs` 报缺 `playwright`、`export.mjs` 报缺 `puppeteer-core`、`gz-fonts.mjs` 报缺 `subset-font` → 跑上面的 `npm run setup-runtime`。
- 卡片渲染报 `browserType.launch: Executable doesn't exist at …chromium_headless_shell-<版本>`：说明本机浏览器版本和随包 `playwright@1.65.1` 对不上。在插件目录里跑 `npx playwright install chromium` 补齐，不要去改 `PLAYWRIGHT_BROWSERS_PATH` 指向的旧版本目录。
- `export.mjs` 报找不到 Chrome/Chromium 或 `Executable doesn't exist`：装 Google Chrome / Chromium，或设 `CHROME_PATH` 指向可执行文件；系统 Chrome 与卡片用的 playwright chromium 是两套浏览器。
- 渲染时提示「字体内置失败，改用在线字体：fetch failed」：字体要从网络取，离线环境下先把字体下载好再渲染，否则截图会掉字。
- 视频侧提示「字体内联失败」、或 `mcs video-fonts --check` 报 `local-only`：视频字体复用同一个缓存（`~/.cache/guizang-design/fonts`），首次要联网；离线且没缓存时会退回系统字体，换机器渲染就掉字。把字体下载到缓存后再跑一次 `mcs video-fonts <工程目录>`。
- 想升级/替换内置快照：见 `<插件目录>/vendor/guizang-design/VENDOR.md` 与 `docs/patches/README.md`。

## 2. OpenMotion（视频）

包含三部分：本机 Studio（后端 + 前端）、DSH 的 MCP 连接、`openmotion` skill。

安装按官方安装文档（仓库 `nexu-io/openmotion` 的 `docs/install.md`），跟随当前宿主的流程；已经装过就不要重装、不要混合 source/npm 两套。

装完的验证只有一条：**在当前会话里真的能调通 MCP**。

```
openmotion_get_project()   # 返回 dataDirectory 和项目列表 = 连接可用
```

hyperframes CLI 的定位（`mcs check` / `preflight --video` 用同一套发现逻辑，按优先级）：
1. `HYPERFRAMES_CLI` 环境变量（显式覆盖；指错会直接报错，不会静默换一个安装）；
2. 旧版安装清单 `install.json` 的 `appRoot`（macOS `~/openmotion/install.json`、Windows `%LOCALAPPDATA%\openmotion\install.json`）；
3. 新版把安装信息记进 `$DSH_HOME/profiles/<profile>/openmotion-onboarding.json`（`applicationRoot` / `dataDirectory`）；
4. 已知安装根目录下直接探测 `<root>/node_modules/hyperframes/bin/hyperframes.mjs`（`~/openmotion`、`%LOCALAPPDATA%\openmotion` 等）。

- 找到时 `mcs check` 会打印「CLI：…（来源：…）」；找不到时会把尝试过的位置全部列出来。
- `mcs preflight --video` 现在直接检查 CLI 是否存在，不会再出现「自检全绿、check 必挂」。
- MCP 连接状态仍只能靠对话里的 `openmotion_get_project()`。
- 别照抄网上的固定路径（例如 `~/openmotion/integrations/dsh/...`）：不同安装方式/版本布局会变，以上发现顺序才是实际的。

注意：
- **Studio 网址不是 HTTP MCP 端点**，不能用 curl 代替 MCP 调用。
- 工具缺失时先看宿主插件是否启用、MCP 进程是否起来；报具体错误，别绕过。
- MCP 调得通但 Studio 后端没起来时：`open_preview`/`export_request` 会报连接错误，先把 Studio 起起来再重试，不要改工程文件硬绕。

## 3. edge-tts（配音）

```bash
py -3 -m pip install --quiet edge-tts          # Windows
python3 -m pip install --quiet edge-tts        # macOS / Linux
py -3 -c "import edge_tts; print(edge_tts.__version__)"
```

- 需要联网（走微软在线神经语音），零 API Key、零费用。
- 内网/断网环境下可以退到 macOS `say`（见 `voice.md` 的兜底方案），但那是**降级**：先问用户同不同意，同意了也要在交付说明里写明。

## 4. ffmpeg / ffprobe（音频混音、成片核查）

```bash
which ffmpeg ffprobe || brew install ffmpeg
```

## 5. ego-browser（抓真实网页/推文截图）

**X / 微博原帖截图是硬触发**：本次要出原帖截图时必须用它（见 `SKILL.md` 第二步），不要用 `web_fetch` 或搜索摘要代替；抓不到就停下来要用户截图或改做中文译文卡。只是正文引用了推文链接、不需要截图时不用抓。

用户级 skill + CLI 两样都要：

```bash
ls ~/.agents/skills/ego-browser >/dev/null && which ego-browser && ego-browser skill | tail -3
```

没有时按 `~/.agents/skills/ego-browser/references/install.md` 装；`ego-browser` 不在 PATH 时报错就提示用户装 CLI，不要自己编一个路径。Windows 是下载安装包 + 应用内 onboarding（onboarding 会把 `ego-browser` 命令注册进 PATH），装完要**开新终端**再检查。

### 装了 ego lite 却报缺（升级后常见）

`mcs preflight --images` 报 ego-browser CLI / skill 缺失，但本机其实装了 ego lite（Windows 的安装目录通常在 `%ProgramFiles%\Citro Labs\ego lite\Application\<版本>`，里面有 `ego-browser.exe`；macOS 是 `/Applications/ego lite.app`）时，多半是升级后 `~/.agents/skills/ego-browser` 的 junction 还指着已被删掉的旧版本目录：

1. 打开 ego lite，完成一次 onboarding（会重建 `~/.agents/skills/ego-browser` 与 PATH 里的命令）；
2. 开一个**新终端**（旧终端保留旧 PATH），重跑 `mcs preflight --images`，两项都 ✅ 才算好；
3. 重启 DSH 后**新开一个会话**再加载 `ego-browser`；已经在进行的会话可能还拿着旧的技能目录（`skill` 工具报「unknown or no longer available」不代表没装，可以先直接跑 `ego-browser skill` 拿指南，或让用户新开会话）。

不要手删 `~/.agents/skills/ego-browser` 了事，也不要从别处拷一份 skill 冒充安装。
注意：X（Twitter）搜索页游客态可用，`/home` 会跳登录；没有登录态时不要假装能搜到，改用公开网页或让用户提供截图（中文译文卡要原文才能做）。

## 6. 图库与生图（配图）

- **免费图库（随包内置，不用另装插件）**：`stock_image_search` / `stock_image_download` / `stock_image_sources`（Pexels / Pixabay / Unsplash / Openverse / Wikimedia Commons）由 `dsh-multichannel-story` 自己注册，**不需要再安装 `dsh-stock-images`**。Openverse 与 Wikimedia Commons 免 Key 可直接用；要加 Pexels / Pixabay / Unsplash，在工作台「**设置 → 配图素材源**」（或「设置 → 插件 → 内容工作台 → 配置」里的同一张卡）粘贴 Key。Key 存进 DSH 凭据库（refs：`PEXELS_API_KEY` / `PIXABAY_API_KEY` / `UNSPLASH_ACCESS_KEY`），也可用同名环境变量；不写进插件配置、不回显。
  - 如果 profile 里还装着旧的独立 `dsh-stock-images`：本插件检测到同名工具会让位，不会重复注册；旧插件停用/卸载后，宿主发出 `tools/change` 时本插件会自动接手缺失的工具。建议在插件管理里卸载旧插件，只保留一份并重启 DSH（旧 Key 在凭据库里，卸载不丢）。
  - 宿主没有 `tools` 服务时这三个工具不会注册（技能与网页 / 卡片照常可用）。

- `dsh-image-gen`：`generate_image` / `edit_image`。**非必要不生成**；要用时先确认供应商已配置、费用由用户承担。

## 7. 运行时速查

| 依赖 | 用途 | 检查命令 |
| --- | --- | --- |
| node `^22.19.0 \|\| >=24.0.0` | 所有脚本（mcs.mjs / render.mjs）；随包 guizang 运行时要求，不含 Node 23.x | `node -v` |
| playwright chromium（随包运行时内） | 卡片截图 | `node "<base>/scripts/mcs.mjs" preflight --cards`（会按平台报 chromium 目录：macOS `~/Library/Caches/ms-playwright`、Linux `~/.cache/ms-playwright`、Windows `%LOCALAPPDATA%\ms-playwright`；也尊重 `PLAYWRIGHT_BROWSERS_PATH`） |
| python（≥3.9，仅视频） | TTS / 视频骨架 | `py -3 -V`（Windows）/ `python3 -V`；`--page --cards` 不需要 |
| Pillow（可选） | 图片裁切/接触表 | `py -3 -c "import PIL; print(PIL.__version__)"` |
| ffmpeg/ffprobe | 混音、核查 | `ffmpeg -version` |
| edge-tts | 旁白 | `py -3 -c "import edge_tts"` |
| openmotion | 视频工程/导出/本地校验 | `openmotion_get_project()` 调通；`mcs check <工程目录>` 能跑（会打印 CLI 来源） |
| 图库工具（随包内置） | 免费图库配图 | 接通 skill 后调用 `stock_image_sources` 看各库状态；免 Key 的 Openverse / Wikimedia 可直接试搜 |

## 8. 关于 `scripts/install.sh`

那个脚本是**手动安装路线**用的：把 skill 拷到 `~/.agents/skills/multichannel-story`，靠用户级 skill 机制加载。
如果已经装了 `dsh-multichannel-story` 插件，**不要再跑它**——用户目录那份优先级更高（rank 500 < 600），会顶掉插件里的版本，导致插件更新不生效。
另外，随包运行时在插件根 `vendor/guizang-design`，不在技能副本里；手工拷贝技能目录时必须设置 `GZ_ROOT=<完整运行时目录>`（含 `skills/` 与 `lib/`），否则页面 / 卡片渲染找不到运行时。
