# DSH Plugin Collection

本仓库用于开发和维护 **DeepSeek Harness（DSH）插件 / bundle**。每个插件都是独立、可单独安装和卸载的 npm 包，同时面向 DSH Web 与 DSH Desktop。

## 仓库结构

```text
DSH-Plugin/
├── dsh-dev-commands/        # 插件包：源码、测试、文档、安装脚本
├── dsh-multichannel-story/
├── dsh-peak-hours/
├── dsh-selection-actions/
├── dsh-stock-images/
├── artifacts/               # 本地产物（实际产物不入库，仅说明与 .gitkeep 入库），按插件分子目录，见 artifacts/README.md
├── scripts/                 # check-layout.mjs：仓库布局与 .gitignore 约定自检（根级，不是插件包）
├── AGENTS.md                # 工程约束与双端适配
├── DESIGN.md                # UI/UX 设计契约
├── README.md
└── .gitignore
```

- 每个 `dsh-*` 目录就是一个可独立安装的 npm 包，包根在仓库根级（`package.json`、`index.js`、`client.js` 等）。
- 运行插件产生的配图、内容作品、预览渲染等**本地产物**约定按插件放到 `artifacts/<插件名>/`；仓库只跟踪 `artifacts/README.md` 与各产物目录的 `.gitkeep`，实际产物由 `.gitignore` 忽略。默认落盘位置、重定向方式与清理办法见 [artifacts/README.md](artifacts/README.md)。
- 改动 `.gitignore`、`artifacts/` 结构或根级脚本后，运行 `node scripts/check-layout.mjs` 复核约定（只读、零依赖）。
- 需要入库的文档截图与验收记录不属于本地产物，仍放在各插件自己的 `docs/` 下。

## 插件列表

| 插件 | 目录 | 简单介绍 |
| --- | --- | --- |
| **dsh-peak-hours** | [`dsh-peak-hours`](dsh-peak-hours/README.md) | 在 DSH 侧边栏常驻显示 DeepSeek API 当前处于**波峰还是波谷计费时段**，附带当前计费（全价 / 5 折）、距下次切换的倒计时，以及点击展开的 24 小时时段详情。按北京时间判断，自动识别周末与中国法定节假日。 |
| **dsh-selection-actions** | [`dsh-selection-actions`](dsh-selection-actions/README.md) | 在会话正文中**自由选中一段文字**后，选区旁出现「复制 \| 添加到对话框」操作组；复制把文字写入剪贴板，添加则把文字插入当前对话框的光标/选区位置，保留缩进与换行，不会自动发送。 |
| **dsh-dev-commands** | [`dsh-dev-commands`](dsh-dev-commands/README.md) | 在会话输入框中通过 `/` 调起 **`/review`**（审查未提交改动）与 **`/ship`**（提交并推送全部本地未提交改动）两个开发流程命令；命令把任务交给当前 Agent，沿用 DSH 的工具权限、审批和 sandbox；Agent 正在执行任务时命令自动排队，不打断当前任务。 |
| **dsh-stock-images** | [`dsh-stock-images`](dsh-stock-images/README.md) | **已并入 `dsh-multichannel-story` 1.24.0**（工具与设置页随该插件提供，本目录保留原独立插件源码作对照）；三个配图工具跨 Pexels / Pixabay / Unsplash / Openverse / Wikimedia Commons 搜图、下载进会话工作区并记录署名与许可，API Key 存 DSH 凭据库；Openverse 与 Wikimedia Commons 免 Key 可用。 |
| **dsh-multichannel-story** | [`dsh-multichannel-story`](dsh-multichannel-story/README.md) | 给 Agent 装上 `multichannel-story` 技能：一篇文章 → 精排网页长文 + 小红书图文 + 公众号封面，可选再加一条带自然男声旁白的抖音竖屏视频。产物默认落在 `~/Documents/DSH/内容工作台`，工作台里的「作品」页是封面卡片网格（点封面在面板里放大预览，网页 / 长图 / PDF / 视频都能看，网页里可直接换配色与字体；卡片上有「做同款」「继续编辑」与「删除」——继续编辑指向这份作品的原目录接着改，删除只把目录移进 `.trash`，可找回），存放位置可在设置里改；Host 半区注册技能、作品路由、热点接口（默认拉 AIHOT 的现在最热，缓存 5 分钟）与随包内置的三个图库工具（原 `dsh-stock-images`），客户端半区是可选侧栏入口 + 工作台面板（左侧导航：开始 / 热点 / 作品 / 设置，设置里有「配图素材源」）；输入 `/multichannel-story` 即可调用，技能开跑前强制做环境自检。 |

## 快速了解

- **dsh-peak-hours**  
  不改变 DSH 原有布局，只在侧边栏底部增加一个状态徽章；侧栏收起时自动退化为「峰 / 谷」小方块。详情面板包含今日时段轴、逐段时段表和节假日数据覆盖年份。

- **dsh-selection-actions**  
  通过 DSH 公开的 `inputActions.captureInsertion()` / `insertText()` 插入文字，不模拟输入事件、不读写文件；复制只走浏览器 Clipboard API（不支持时回退 `execCommand`），不经过 Host。主会话与侧边栏会话会按选区所属会话匹配各自的输入框。

- **dsh-stock-images**  
  **已并入 `dsh-multichannel-story` 1.24.0**：同一套 `stock_image_search` / `stock_image_download` / `stock_image_sources` 工具、凭据 refs 与权限策略现在随 `dsh-multichannel-story` 提供，设置卡移到工作台的「设置 → 配图素材源」与插件详情页配置卡；独立目录保留作对照，日常不需要再单独安装。两个插件同时存在时，`dsh-multichannel-story` 检测到同名工具会让位，不会注册第二份；旧插件停用/卸载后会在 `tools/change` 时自动接手，稳妥起见仍建议重启或重载本插件。

- **dsh-dev-commands**  
  Host 负责通过 `ctx.commands.register()` 注册斜杠命令，Client 给 `/review` / `/ship` 菜单行补齐中文标题、英文别名和图标；命令本身不执行 git，而是把一段普通用户消息交给 Agent，由 Agent 使用已有的 bash / git 工具完成审查或提交推送。消息通过 `agent.followup()` 进入下一轮队列：Agent 忙时排队等待，当前任务结束后再执行，不会用 `steer` 打断正在进行的任务。

- **dsh-multichannel-story**  
  Host 半区用 `ctx.skills.registerProvider()` 把随包提供的 `multichannel-story` 技能注册成 bundled skill（rank 600，低于用户级 500，不顶掉手装副本）；`ctx.inject(['tools'], …)` 可用时还注册随包内置的三个图库工具（原 `dsh-stock-images`）；客户端半区在左侧边栏加一个可选的「内容工作台」入口（`sidebar.panellist` + 自己的 `main` 面板 + 插件详情页配置卡片），面板里选档位后把点名技能的提示词写进草稿（已有草稿则追加，不自动发送），也可以随时把侧栏入口关掉（技能不受影响）。工作台是左侧导航 + 右侧内容（导航：开始 / 热点 / 作品 / 设置，窄面板自动收成顶部一行），「热点」页按名次列出 AIHOT（aihot.news）的现在最热，点「做这条」把热点写成新会话的选题草稿——「作品」页读的是**存放位置**（默认 `~/Documents/DSH/内容工作台`，一个子目录一份作品，不登记；设置里能改位置并立即生效），点开始会把产物目录写进草稿，所以做完就出现在作品页。作品页是封面卡片网格：点封面在面板里打开预览浮层（网页 iframe / 长图 / PDF / 视频，底部文件条切换同一份作品的产物，支持全屏与 Esc，不新开标签页——桌面壳里 `target="_blank"` 会交给没有宿主会话的系统浏览器），网页产物自带的配色 / 字体设置照常可用；「做同款」按页面里读到的风格与配色新开一条，「继续编辑」指向这份作品的原目录、要求覆盖原产物继续改（都只写进草稿、不自动发送，并先落到存放位置所在的工作区里，会话才写得进作品目录），「删除」先确认再把目录改名移进 `<存放位置>/.trash/`。为此 Host 端多挂一条 `/multichannel-story` 前缀路由（作品列表、改位置、作品文件读取、删除 = 把作品目录移进 `.trash`，热点数据 = 只读代理 AIHOT 并缓存，越界与符号链接逃逸一律 404，跨站请求 403）；没有 `webServer` 的宿主上这一页自动降级提示。不覆盖宿主组件、不改提示词、不监听会话事件。技能脚本层以跨平台 Node CLI（`mcs.mjs`）为主，另有 Python 脚本（`tts.py` / `scaffold-video.py`）与 POSIX `.sh` 薄壳；Windows 上不需要 `bash`。

## 安装

每个插件目录下都有独立的安装说明：

- [dsh-peak-hours 安装说明](dsh-peak-hours/INSTALL.md)
- [dsh-selection-actions 安装说明](dsh-selection-actions/INSTALL.md)
- [dsh-dev-commands 安装说明](dsh-dev-commands/INSTALL.md)
- [dsh-stock-images 安装说明](dsh-stock-images/INSTALL.md)
- [dsh-multichannel-story 安装说明](dsh-multichannel-story/INSTALL.md)

五个插件都提供 `scripts/install.mjs`，默认处理 `web` 与 `desktop` 两个 profile：

```sh
cd <插件目录>
node scripts/install.mjs              # 安装到 web + desktop
node scripts/install.mjs --check      # 只检查
node scripts/install.mjs --uninstall  # 卸载
```

安装或升级后通常需要**完全退出并重新打开 DSH**；仅刷新页面不保证重新加载 bundle / 插件模块。Desktop profile 由 Electron 独占管理，不要在应用运行时用 `dsh plugin --profile desktop` 写入。

## 仓库文档

- [AGENTS.md](AGENTS.md)：插件工程约束、双端适配、安装、测试与完成定义。
- [DESIGN.md](DESIGN.md)：插件 UI/UX 设计契约（主题、布局、交互、无障碍、双端验收）。

## 兼容性

- 本轮环境（2026-12-29）：DSH `0.4.0-rc.1`（macOS Desktop）。`dsh-multichannel-story@1.24.0` 的 Host 行 active，实时 `Tool.listTools` 列出了 `stock_image_search` / `stock_image_download` / `stock_image_sources`；独立 `dsh-stock-images` 已从 desktop 与 web profile 卸载（`plugin_manager remove_bundle` + 安装脚本 `--uninstall --profile web`）。`npm test` 1037 项中 1036 通过、1 跳过、0 失败，包检查通过。**Desktop 完全重启、全新 Web 实例与窗口目视本轮未复测**。
- 本轮在运行中 Desktop 修掉了 `dsh-stock-images` 的 `incompatible-version`：`engines.dsh` 从 `0.2.2-rc.5 || ^0.3.0-rc.4` 扩到 `0.2.2-rc.5 || ^0.3.0-rc.4 || ^0.4.0-rc.1`，客户端凭据读取改为优先 `remote:credentials`、保留旧 `remote.credentials` 回退。`dsh-dev-commands`、`dsh-selection-actions`、`dsh-peak-hours` 统一声明 `^0.2.1-rc.5 || ^0.3.0-rc.2 || ^0.4.0-rc.1`；`dsh-multichannel-story` 保持 `0.2.2-rc.5 || ^0.3.0-rc.2 || ^0.4.0-alpha.1`。0.x 的 minor 可能破坏兼容，`0.5` 起升级前要重新验证（上述范围都不含 `0.5.x`）。
- 注意：当前 Desktop / Web profile 的 `dsh-peak-hours` `link:` 指向仓库外的另一份开发副本，本轮 active 状态验证的是该副本；本仓库副本已补 `engines.dsh` 与 `manifestVersion` 并通过单测，但没有替换 profile 链接。
- `dsh-multichannel-story` 上一轮（1.23.0）把外部 `dsh-guizang-design` 依赖换成了随包 `vendor/guizang-design`（冻结 0.1.4 + 6 套配色 + 固定依赖版本），并随插件注册 4 个 guizang skill；`plugin_manager` 列出 `dsh-multichannel-story@1.23.0`（enabled / installed），热重载后技能目录出现 `multichannel-story`、`guizang-page-skill`、`guizang-social-card-skill`、`guizang-ppt-skill`、`humanizer-zh`；`npm test` 949 项中 948 通过、1 跳过，包检查通过；无 `GZ_ROOT` 的页面渲染/导出、卡片出图与校验、第 6 步前的工作流列表都已用随包运行时真实冒烟。
- `dsh-multichannel-story` 1.24.0 把 `dsh-stock-images` 并入：新增 Host 模块 `stock-images.js`（搜索/下载/来源三个工具、许可证与 SSRF 防护、凭据读取）与客户端「设置 → 配图素材源」+ 插件详情页配置卡；工具名、凭据 refs 与下载策略不变，旧 Key 继续有效；若独立 `dsh-stock-images` 仍在 profile 里，检测到同名工具时让位不重复注册，并在旧插件卸载后监听 `tools/change` 自动接手（有单测覆盖）。迁移了原插件 75 项 Host 测试并新增登记/让位/UI 用例；本机两个 profile 已卸载独立插件，热重载后工具仍在线。
- `dsh-dev-commands` 的客户端菜单标题/图标仍通过包装内部方法 `commandUi.candidates` 实现（第三方 Host 命令没有公开的 row-face 注册口）；`0.4.0-rc.1` 上该方法仍存在，但属于内部接口，后续 DSH 改动时可能退化为只有命令名与说明。
- Node.js：`dsh-multichannel-story` 为 `^22.19.0 || >=24.0.0`（随包 guizang 运行时要求；Host 运行时不引入第三方依赖，运行时需要的 `playwright` / `puppeteer-core` / `subset-font` 在 `dsh-multichannel-story/package.json` 的 `dependencies`）；其余四个插件为 `>=20`。
- 主题：跟随 DSH 的 `--dsw-*` / `--dsw-alias-*` token，支持亮色、暗色和第三方主题。
- 平台：Web 与 Desktop 共用同一份客户端代码；Desktop 的顶部安全区、窄窗口和侧栏收起状态均已纳入布局处理。

## 开发与测试

各插件均为纯 JavaScript、无构建步骤；进入插件目录后运行：

```sh
node --test
node --check client.js
```

新增插件请遵循 [AGENTS.md](AGENTS.md) 的包结构、双端安装、locale、icon、测试和文档要求。
