# 安装说明（dsh-multichannel-story）

Host 半区向 `ctx.skills` 注册 `multichannel-story`，并把随包内置的 4 个 guizang 技能（`guizang-page-skill`、`guizang-social-card-skill`、`guizang-ppt-skill`、`humanizer-zh`）一并挂进技能目录；`tools` 服务可用时还会注册随包内置的三个图库工具（`stock_image_search` / `stock_image_download` / `stock_image_sources`，原独立插件 `dsh-stock-images` 已并入本插件）；客户端半区提供**可选的**侧栏入口与工作台面板（入口在设置里关掉后，插件行为退化成纯 host-only）。Desktop 与 Web 的安装方式相同，只是**装在不同的 profile 里**。

支持 **macOS 与 Windows**（Linux 未验证）。两端用的是同一份 `client.js` 与同一套 Node 脚本；下面的命令在两边都能跑，差异只有：Windows 用 junction 代替 symlink、不要用 `bash` 跑技能脚本、文本按 LF 检入。

## 1. 前提

- DSH `0.2.2-rc.5 || ^0.3.0-rc.2 || ^0.4.0-alpha.1`（与 `package.json` 的 `engines.dsh` 一致：保留 0.2.2-rc.5，覆盖从 0.3.0-rc.2 起的整个 0.3.x 与 0.4.0-alpha.1 起的整个 0.4.x），Node `^22.19.0 || >=24.0.0`（随包 guizang 运行时要求，根 `engines.node` 同步声明；不含 Node 23.x）。
- 本插件目录保持在本机固定位置（安装方式是 `link:`，挪走会让 profile 里的引用悬空）。
- 网页 / 卡片渲染与视频字体内联**不再需要外部 `dsh-guizang-design` 插件**：所需运行时已冻结在 `vendor/guizang-design/`。它的 npm 依赖（`playwright` / `puppeteer-core` / `subset-font`）声明在插件根 `package.json`、装在插件目录的 `node_modules/`，缺失时在插件目录运行 `npm run setup-runtime`；卡片截图另需 Chromium（`npx playwright install chromium`）。`setup-runtime` 会避开 npm 11 lifecycle 的 `EALLOWSCRIPTS` 冲突；默认 CDN 下不动时可设 `PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright` 再装 Chromium。
- 图库配图**不再需要外部 `dsh-stock-images` 插件**：三个 `stock_image_*` 工具随本插件注册，API Key 在「内容工作台 → 设置 → 配图素材源」或插件详情页配置卡里填写，存在 DSH 凭据库（旧 Key 继续有效）。若 profile 里还装着旧的独立 `dsh-stock-images`，本插件检测到同名工具会让位、不重复注册；旧插件停用/卸载后，宿主发出 `tools/change` 时本插件会自动重试并接手缺失的工具。升级后仍建议在插件管理里卸载旧插件，并**重启 DSH（或重新加载本插件）**让界面与技能目录同步。宿主没有 `tools` 服务时这三个工具不注册，其它功能不受影响。

**兼容性与验证状态**

| 宿主 / 环境 | 状态 |
| --- | --- |
| DSH `0.4.0-rc.1`（2026-12-29，macOS） | 本轮把 `dsh-stock-images` 并入（`stock-images.js` + 设置页「配图素材源」+ 插件详情配置卡）；`node --test` 共 1037 项（1036 通过、1 项按平台/依赖跳过、0 失败），包检查通过；本机 desktop / web 两个 profile 已卸载独立 `dsh-stock-images`，运行中 Desktop 的 `Tool.listTools` 列出三个 `stock_image_*` 工具，子代理真实调用 `stock_image_sources` 成功。**新设置卡的窗口观感与 GUI 点击、Desktop 完全重启、全新 Web 实例未复测** |
| DSH `0.4.0-rc.1`（上一轮记录：macOS，2026-12-28） | 该轮在 macOS（系统 Node v26.13.0）完成 `npm test`（949 项：948 通过、1 项按平台/依赖跳过、0 失败，含 `check-package` 全部通过）；把外部 `dsh-guizang-design` 依赖收回随包 `vendor/guizang-design`（冻结 0.1.4 + 6 套配色，依赖固定 `playwright@1.65.1` / `puppeteer-core@24.43.1` / `subset-font@2.10.0`），并新增 4 个随包 guizang skill 的 provider。无 `GZ_ROOT` 冒烟：`mcs preflight --page --cards` 15 项就绪 / 0 缺失（含导出用的系统 Chrome）；网页（`--theme wisteria-ink --embed`）渲染 + PDF / 长图导出成功；卡片 seed（`press-claret`）出 1080×1440 PNG 且 `validate-social-deck` 0 fail；`list-recipes` 与 `sync-themes --check --require-source` 走随包副本。运行中 Desktop 经 `plugin_manager set_bundle(enabled: true)` 重载后，技能目录立即出现 `multichannel-story` 与 4 个随包 guizang skill。**窗口目视验收、Desktop 完全重启与全新 Web 实例本轮未复测** |
| DSH `0.4.0-alpha.1`（上一轮记录：macOS） | 该轮在 macOS（系统 Node v26.13.0）完成 `npm test`（939 项：938 通过、1 项按平台/依赖跳过、0 失败）、包检查与登记检查；对照 0.4 升级说明与安装包源码确认用到的接口仍在；`engines.dsh` 加上 `^0.4.0-alpha.1` 后在运行中的 Desktop 用 `plugin_manager set_bundle(enabled: true)` 重载：Host 行 `include:multichannel-story` active，`main`（key `multichannel-story`）、`sidebar.panellist`（id `multichannel-story`）、`plugins.bundle.config`（key `dsh-multichannel-story`）三个槽位 active，技能目录出现 `multichannel-story`，`/multichannel-story/api/works` 无凭据 401。**该轮未做窗口目视验收、Desktop 完全重启与全新 Web 实例复测** |
| DSH `0.3.0-rc.4`（上一轮记录：macOS） | 该轮在 macOS（系统 Node v26.13.0）完成 `npm test`（885 项：884 通过、1 项按平台/依赖跳过、0 失败）、包检查与登记检查；`engines.dsh` 已改成 `0.2.2-rc.5 || ^0.3.0-rc.2`。完全退出重开 Desktop 后，`main`（key `multichannel-story`）、`sidebar.panellist`（id `multichannel-story`）、`plugins.bundle.config`（key `dsh-multichannel-story`）三个槽位均有 active 登记，技能目录出现 `multichannel-story`。另起**全新**的临时 DSH Web `0.3.0-rc.4` 实例（同一份 `link:` 插件目录）启动成功：首页的客户端模块清单列出 `dsh-multichannel-story/client.js`（`immediately: true`）；`/multichannel-story/api/works` 无凭据 401、伪造跨站 `Origin` 403、带合法登录 cookie 200 并返回默认存放位置。**窗口目视验收未验证** |
| DSH `0.3.0-rc.3`（既有记录：Windows 11） | 该轮在 Windows 11（Node v24.19.0）完成 `npm test`（885 项：862 通过、23 项按平台/依赖跳过、0 失败）、包检查与登记检查；在运行中的 DSH Desktop `0.3.0-rc.3` 上热加载后 Host/Client 均激活：技能目录出现 `multichannel-story`，`main`、`sidebar.panellist`、`plugins.bundle.config` 三个槽位均有 active 登记；只读探测运行中宿主的 `/multichannel-story/api/works`：无凭据返回 401，伪造跨站 `Origin` 返回 403。**宿主窗口目视验收与 Desktop 完全重启未验证** |
| DSH `0.3.0-rc.2`（既有记录：macOS 应用外壳） | 该轮在 `0.3.0-rc.2` 环境完成自动化测试、包检查、登记检查与未鉴权路由探测（自动化测试使用 Node v26.13.0；`/multichannel-story/api/works` 无凭据返回 401，伪造跨站 `Origin` / `Host` 返回 403）；真实宿主界面与 Desktop 重启未验证 |
| DSH `0.2.2-rc.5` | 既有记录：源码契约核对、当时环境的 Web 宿主界面验证与截图；其后各轮没有在 Desktop 真机上复测这些界面项 |
| Windows 11（Node v24） | 既有记录（DSH `0.3.0-rc.3`）：见上方 `0.3.0-rc.3` 行；本轮未在 Windows 复测，宿主窗口内的界面渲染仍未验证 |
| macOS（Node v26.13.0） | 本轮：见上方 `0.4.0-rc.1` 行（`npm test`、包检查、无 `GZ_ROOT` 的渲染 / 导出 / 卡片冒烟、运行中 Desktop 热重载后技能目录出现主技能与 4 个随包 guizang skill）；窗口目视验收、Desktop 完全重启与 Web 端本轮未验证 |
| Linux | 未验证 |

`engines.dsh` 用 `0.2.2-rc.5 || ^0.3.0-rc.2 || ^0.4.0-alpha.1`：保留已实测的 0.2.2-rc.5，并覆盖 0.3.0-rc.2 起的整个 0.3.x（含正式版 0.3.0）与 0.4.0-alpha.1 起的整个 0.4.x。DSH 校验时使用 semver 的 `includePrerelease: true`：`0.3.0-rc.2`…`0.3.0-rc.5`、`0.3.0`、`0.3.1`…`0.3.9`、`0.4.0-alpha.1` 与 `0.4.0`…`0.4.x` 通过；`0.2.2-rc.6`、`0.2.3-*`、`0.3.0-rc.0`、`0.3.0-rc.1`、`0.4.0-alpha.0` 与 `0.5.0-*` 被排除。0.x 的 minor 可能破坏兼容，0.5 起要重新验证；范围内不再逐个为 rc 改声明。`0.2.2-rc.1` 只按文档核对过等价性、没有实机运行，不在声明范围内。

## 2. 安装到 Desktop 与 Web

推荐用 DSH 应用内的插件管理（两端都有）：

```
plugin_manager(action="install_bundle", target="<本插件目录的绝对路径>")
```

`plugin_manager` 会把包放进目标 profile 的 `node_modules`、把包名写进 `dsh.profile.bundles`；写完后仍需宿主重新加载或完全重启才会稳定生效（Desktop 必须完全退出再打开），不要把它当作立即激活。

或者用本仓库的双端安装脚本（不需要 pnpm，也不依赖 `plugin_manager`）：

```sh
cd <本插件目录>
node scripts/install.mjs              # 默认处理 web 与 desktop 两个 profile
node scripts/install.mjs --profile web
node scripts/install.mjs --check      # 只核对链接与登记，不改文件（不验证宿主加载）
node scripts/install.mjs --dry-run    # 只打印计划
```

脚本行为：

- 在 `$DSH_HOME/profiles/<name>/node_modules` 建目录链接（Windows 用 junction，macOS/Linux 用 symlink），并在 profile `package.json` 里登记 `dependencies` 的 `link:` 依赖与 `dsh.profile.bundles`。
- 只处理链接：已存在的是**真实目录**（复制式安装）时拒绝删除或替换，并说明手动处理方式；不会为了装上链接而删用户文件。
- 修改 profile `package.json` 前先备份为 `package.json.bak-multichannel-story-<时间戳>`；**写前会重新读盘比对**（本次运行期间被别的程序改过就以冲突退出，不覆盖别人的 bundle 条目），**写坏或读回校验失败时自动从备份还原**，并撤销本次新建的链接（不会留下「有链接无登记」的半套状态）。
- 插件目录被移动过时，用 `--force` 重建失效链接（`--force` 不会删除真实目录）。

**Desktop 用户请先完全退出应用（⌘Q）再运行脚本**：profile 由 Electron 独占管理，应用运行中的写入可能在退出时被回写覆盖（安装器会以冲突报错并回滚，但最好别触发）。

**安装或升级后请完全退出并重新打开 DSH。** Desktop 只刷新页面不会重建 bundle 与客户端模块；Web 端也请重启以确保新的 bundle 列表生效。还没重启时界面上的旧状态不能用来判断安装是否成功。

## 2.1 按平台安装

**macOS**

```sh
cd <本插件目录>
node scripts/install.mjs --check      # 先看当前状态
node scripts/install.mjs              # web + desktop（Desktop 先完全退出应用再跑）
# Desktop 装完再重新打开
```

**Windows（PowerShell 或 cmd）**

```powershell
cd <本插件目录>
node scripts\install.mjs --check
node scripts\install.mjs             # 建的是 junction（通常不需要管理员权限；遇到 EPERM 改用应用内插件管理器）
# Desktop 先完全退出（托盘/任务管理器确认进程结束）再跑；装完再重新打开
```

- `DSH_HOME` 不是默认的 `%USERPROFILE%\.dsh` 时，先 `setx DSH_HOME "%USERPROFILE%\dsh"`（PowerShell 用 `$env:DSH_HOME="$env:USERPROFILE\dsh"`），再执行安装。
- 想确认链接类型：`dir "%USERPROFILE%\.dsh\profiles\desktop\node_modules"` 里应看到 `<JUNCTION>` 指向本插件目录。
- 技能脚本**不要**用 `bash`（Windows 上的 bash 通常是 WSL，路径与 Python 环境都不同）：统一 `node <插件目录>/assets/multichannel-story/scripts/mcs.mjs <子命令>`；`*.sh` 只是 macOS/Linux 的薄壳。
- 文本固定 LF、图片按二进制（插件目录 `.gitattributes`）；`MANIFEST` 校验在 CRLF 检出时会先归一化，不会整份失配。

## 3. 验证

- **设置 → 插件** 里出现「内容工作台」一行，可停用/启用。
- 新建会话，技能目录里应有 `multichannel-story`，以及随包内置的 `guizang-page-skill`、`guizang-social-card-skill`、`guizang-ppt-skill`、`humanizer-zh`；输入 `/multichannel-story` 可直接调用。
- 若本机还有手工安装的 `~/.agents/skills/multichannel-story`，**加载的是那份用户副本**（用户级 rank 500 优先于插件的 bundled 600）。要确认插件里的副本生效，先把用户目录那份改名，再重启 DSH 看技能目录。
- 左侧边栏出现「内容工作台」入口，点开是插件页面（产物说明 + 「开始做一条内容」+ 入口开关）。
- 命令行自检：`node scripts/install.mjs --check`。它**只核对 `node_modules` 链接指向与 profile 的 `dependencies` / `dsh.profile.bundles` 登记，不验证宿主能否加载插件，也不验证宿主版本是否兼容**；它会尝试探测本机宿主版本并打印插件的 `engines.dsh` 作为提示，但最终是否加载仍以完全重启后的 **设置 → 插件** 与开发者工具为准。
- 仓库自检（两端都适用）：`node --test`、`node scripts/check-package.cjs .`、`node assets/multichannel-story/scripts/mcs.mjs preflight --page --cards`。

Windows 上额外看这几项（本轮没有 Windows 真机，这部分是给你照着走的清单）：

| 检查 | 期望 |
| --- | --- |
| `dir "%USERPROFILE%\.dsh\profiles\desktop\node_modules"` | `dsh-multichannel-story` 是 `<JUNCTION>`，不是真实目录 |
| `node --test` | 应全部通过（本轮未在 Windows 复测）；「真实上游比对」按设计需要 `MCS_REQUIRE_UPSTREAM=1` 才跑，缺 Python 时 `tts` / `scaffold` 相关用例会跳过——跳过不是失败，但别把它们当成「Python 链路已验证」 |
| `node assets/multichannel-story/scripts/mcs.mjs preflight --page --cards` | 缺哪个依赖就照输出的安装命令补（winget / pip） |
| 工作台「风格与配色」 | 色卡能点、方向键能换档、窄面板自动换行 |
| 工作台左侧导航 | 品牌下方是分组「创作」（开始 / 热点 / 作品），设置固定在列底部，当前页是实心墨色行；把面板拉窄到 880px 以下会收成顶部一行（断点理由见插件 README） |
| 装/卸后完全重启 DSH | 插件列表与侧栏入口状态一致，不留残链 |

## 3.1 工作台与侧栏入口

- 左侧边栏出现「内容工作台」入口，点开是工作台：左侧一列导航（分组「创作」：开始 / 热点 / 作品，底部固定：设置），右侧是内容。热点页见 3.3。开始页 = 三档产物预设（每张卡片右端一张装饰缩略图）+ 风格与配色 + 成片规格与音色（**只在「含视频」档位出现**：四个平台档 + 自定义宽高、八个音色 + 一个「试听」按钮）+ 「开始」按钮（可见文字只有「开始」）+ 一行状态提示（导语、检查清单、四步流程与提示词预览都已移除）；作品页见 3.2；设置页是两个分组标题（`入口与偏好` + `存放位置`，15px，不是页面大标题）。
- 缩略图是**内联 SVG 线稿**（图形数据在 `client.js`，包内没有图片文件），颜色跟随主题 token，所以亮色/暗色都不需要另配图。**看不到缩略图**时先确认插件已装到当前 profile、并已完全重启；当前版本以 **设置 → 插件** 里显示的为准，不要照本文件里的版本号。
- 主按钮写进草稿的是**自然语言指令**（点名 `multichannel-story` 技能），不是斜杠命令：这样已有草稿时追加进去也能生效；斜杠命令仍可手动输入。指令末尾会另起一段留一行内容占位「（内容：把文章全文贴在这里，或把文件上传到输入框；有推文 / 网页链接、原帖截图也一并贴进来，贴完再发送）」——写入的是模板，内容仍要你自己给：贴正文、用输入框自带的上传/附件，或把 X/推文链接与现成截图贴进来。
- 「试听」用**成片同一个引擎、同一个声音**（同 provider / voice id、同 `rate`/`pitch`）合成一句台词，由 Host 调用技能里的同一份 `tts.py --synth-one` 生成、落盘缓存到 `$DSH_HOME/multichannel-story/voice-samples/`，每个音色只生成一次。默认引擎 `edge` 需要本机 `python3 -c "import edge_tts"` 能过（`python3 -m pip install edge-tts`）；没装时按钮变成「重新检测」并写明原因，点一下会重新探测，**不影响「开始」**；装好后不用重启 DSH、也不用刷新页面，再点一下即可（Host 侧结果缓存 30 秒）。多个 python 时用 `DSH_PYTHON=/path/to/python` 指定，见插件 README 的「音色试听」一节（也会自动找 `~/.local/opt/*/bin/python3` 与 Homebrew 前缀）。
- **换引擎（可选）**：在 工作台 → 设置 →「配音引擎」里粘贴 Key 并保存（也可以手写 `$DSH_HOME/multichannel-story/tts.json`）；保存后开始页会多出「配音引擎」一组（换引擎会一起换成该引擎的音色）；试听与成片都读同一份配置，Key 不会离开 Host 半区。写法和自检命令见 `README.md` 的「配音引擎」一节。没填 Key 的引擎不会出现，默认仍是免费的 edge。
- 若装了 `dsh-better-sidebar`，右侧栏也会多一个同名标签页（没装自动跳过）。
- 默认显示入口；工作台里的开关与 **设置 → 插件 → 内容工作台 → 配置** 里的开关是同一个偏好。
- 关掉入口只是隐藏 UI：`/multichannel-story` 和技能目录里那一条始终可用；关掉时若正停在工作台会自动回到会话。
- 偏好存在浏览器 `localStorage`（键 `dsh-multichannel-story:sidebar-entry`，值 `on`/`off`）。换浏览器或换机器后会回到默认（显示）。
- 想彻底去掉入口与工作台：停用或卸载插件；客户端半区随插件激活/卸载自动注册和注销，停用/卸载后要宿主重新加载或完全重启才稳定生效（见第 4 节）。

## 3.2 存放位置与作品页

- 工作台的左侧导航有四个入口：**开始 / 热点 / 作品 / 设置**（窄面板或右侧栏标签页里会收成顶部一行横排）。「作品」页读的是**存放位置**：默认为 `~/Documents/DSH/内容工作台`（Windows 是 `%USERPROFILE%\Documents\DSH\内容工作台`），没有 `Documents` 的精简环境退回 `~/DSH/内容工作台`。第一次打开内容工作台时会把目录建好（不只是「作品」页——面板挂载时就要读一次路径，好把产物目录写进草稿）。
- 改位置：**设置 → 存放位置** 可以点「选择目录…」用宿主的系统目录对话框挑（Windows / macOS 桌面与本机 Web 可用；远程浏览器、SSH、无头会话没有系统选择器，会提示手输），也可以直接填绝对路径（支持 `~`、正斜杠、两侧引号会被去掉）→ 保存。选目录只填输入框，不替你保存。目录不存在会连同父目录一起建好；保存后立即生效，不用重启。「恢复默认」回到上面那个路径。盘根、家目录和家目录的上级会被拒绝（它们会把整片真实目录扫成作品，「删除」还会移动它们），请给一个子目录。
- 设置在 `$DSH_HOME/multichannel-story/config.json`（只有 `root` 一个字段）。它**不在 profile 里**，所以 Web 与 Desktop 两个 profile 共用同一份；换机时把这个文件一起带走，或在新机器上重新选一次位置。
- 作品 = 存放位置下的一个子目录（含顶层 HTML、`cards/output/` 图片、顶层 mp4 或 pdf 任一即可）。**没有登记步骤**：磁盘上删掉目录，列表里就没了。
- 作品页是封面卡片网格，支持按标题搜索与「加载更多」分页；没有封面的网页作品优先显示落盘缩略图（随插件安装的 Playwright 按需截图到 `$DSH_HOME/multichannel-story/thumbs/`，没有 / 导航失败就退回实时 iframe；单页失败只冷却该作品，不连带其它作品）。点封面在面板里打开预览（网页 / 长图 / PDF / 视频，网页产物右下角自带配色与字体设置；浮层底部可展开「历史版本」确认后恢复快照；恢复后作品即使掉出当前搜索 / 分页，浮层也留在原处），底部文件条可在同一份作品的产物之间切换；「做同款」（品牌主题带上原始 `--brand`）按这套风格新开一条，「继续编辑」先自动把当前作品完整快照到 `<作品>/.history/<时间戳>/`（先写临时目录再改正式名，残缺 / 空快照不能恢复），再在这份作品的原目录上接着改——快照失败不会开编辑会话（老 Host 没有快照路由时跳过留档继续编辑并说明）；**开始、热点「做这条 / 串烧做一条」、做同款、继续编辑**都会把存放位置复用 / 登记成一个工作区，会话才写得进作品目录。「删除」先把目录改名移进 `<存放位置>/.trash/`（作品页不再列出，文件还在，可手动拖回），先要一次确认，不会一键销毁。
- 作品接口沿用宿主的准入（Host/Origin 围栏 + 浏览器会话），所以**直接用 `curl` 访问会得到 401/403**，这属于预期，不是坏了；要看接口内容请在登录后的页面里访问，或临时用宿主提供的调试方式。
- 卸载插件**不会**自动删除存放位置、里面的作品、`config.json`（存放位置）、`tones.json`（个人语气库）或自持技能池 `skills/`；共享的 `voice-samples/`、`thumbs/` 与 `tts.json` 只有在卸载脚本确认所有 profile 都不再安装时才清理，条件见第 4 节。
- 作品页依赖宿主提供 Web 服务。纯 CLI / headless 宿主上这一页会写「这个宿主没提供作品接口」，技能与「开始」页不受影响。

## 3.3 热点页（两个来源可切，个人自用）

- 左侧导航「热点」：**两个来源**可以切——**AIHOT**（[aihot.news](https://aihot.news)）的「现在最热」Top 10，以及 **少数派**的「最新发布」。前者是多信源聚合并排序的热度榜，后者是编辑制媒体的发布时间倒序；页面上分开标：热度榜标题写「现在最热」、条目时间写「最新进展」，编辑制媒体标题写「最新发布」、条目时间写「发布于」。
- **来源胶囊**：档位胶囊上方一排「来源」单选组（AIHOT / 少数派），切换后按新来源重新请求、清空旧列表与勾选。语义不另写一句说明，靠页头承担：热度榜标题是「现在最热」、条目时间词是「最新进展」；编辑制媒体标题是「最新发布」、时间词是「发布于」。只有一个来源可用时整行不画。页头右上角的「去 <来源>」会跟着切到新来源的站点，读失败时它仍然在——错误说明让人「直接去它的站点看」，那个链接就是出口。
- 条目：有名次、标题、时间；AIHOT 的条目另有信源数（信源名在悬浮提示里）与「来龙去脉」链接。点标题 /「来龙去脉」/「去 <来源>」打开该来源的页面（Web 里新开标签页；桌面壳里的外链行为本版本未验证，见插件 README 的「未验证」一节）。每条左侧有勾选框：勾 2–5 条后，列表上方的「热点串烧」工具条可以「串烧做一条」（把这组热点编成一条内容的草稿：有共同线索就串成主线，没有就做成一期热点合集）或「复制串烧要求」（给外部模型的写作要求）。**切来源会清空勾选**——条目完全不同，旧的勾选没有意义。
- **档位**：列表上方一排胶囊选产物档位（网页 + 卡片 + 封面 / 含视频 / 只要网页长文），**记在本机自己的键上**（`dsh-multichannel-story:hot`），与开始页那一档互不影响。含视频档沿用开始页记住的成片规格与音色（这一页不重复放选择器），档位下面那行摘要与实际草稿都会带上画幅、音色、写作方式与语气；要改这些去开始页（页脚有出口）。
- **沿用的设置写成一行摘要**：胶囊下面按需拼出「画幅 · 音色 · 写作 · 语气」，每一项都对应草稿里真的会出现的那句；全是默认时整行不画。
- 「做这条」：开新会话，把这条热点写成 `multichannel-story` 的选题草稿（热点标题 + 来龙去脉 + `<来源> 条目` + 外部资料隔离句 + **当前档位的产物说明** + 当前风格与配色 + 存放位置 + 末尾一行补角度）；**只写进草稿，不自动发送**，不会自己开始生成。正在打开会话时按钮禁用，避免连点开两个会话。
- 「复制」（每条右侧）：把选题与中文长文写作要求写进剪贴板，粘到 Gemini 等外部模型就能出正文——内容是标题 + 来龙去脉 / `<来源> 条目` + 外部信源声明 + 篇幅 / 结构 / 事实与出处 / 去模板化 / Markdown 这些要求，含视频档再附一份 60–90 秒旁白稿要求；**不含** DSH 技能名、产物目录与排版参数。剪贴板先走异步 API，桌面壳的非安全上下文退回 `execCommand`；都被拦时把同一段文本摆在列表下方，手动选中复制即可。
- 数据由 Host 半区代取，两个地址都写死在 `hot.js` 的 `HOT_SOURCES` 里（匿名只读 GET，没有用户可配地址）：`aihot.news/api/v1/agent/hot`、`sspai.com/feed`。**按来源分别缓存** 5 分钟；点「刷新」绕开缓存，但同一来源 20 秒内只放行一次强刷（冷却期内直接回缓存）。每个来源用自己的 UA（AIHOT 用它的 Agent 标识，少数派用插件自己的 UA），不跟随重定向、响应体超过 512 KiB 中止。断网 / 限流 / 上游改版时这一页显示错误 +「重试」，其它页照常可用。
- **版权与使用范围**：这份插件**只按个人自用**定位——只取标题与回源链接，不取正文、不取图片，只在进程内缓存 5 分钟、不落盘、不做历史库。两个来源的条款都只覆盖个人非商业使用（AIHOT 含「组织内部使用」；少数派仅个人用途），拿到别处或用于商业交付都要先取得书面授权；InfoQ 中文的 robots 明确 `Disallow: /feed/`，Solidot 的条款要求复制/转发需事先书面同意，两者都没有接入。详见插件 README 的「来源与版权」。
- 纯 CLI / headless 宿主（没有 Web 服务）这一页会写「这个宿主没提供热点接口」，技能与开始页不受影响。

## 3.4 技能清单与自持技能池

- 设置页的「技能」分组是**只读**总览：数据来自 DSH 的技能注册表（`ctx.skills.list()`），不是扫别人的安装目录。读不到时这一组写「读不到技能目录」，其它功能照常。
- 开始页的「写作方式」只列**这台机器真的有**的写作技能（注册表里注册过，或已拷进自持技能池）；一个都没有时这一组整块不渲染。
- **写作方式是文风参考，不是署名模板**：选「卡兹克长文」只借卡兹克式长文的口气、结构与节奏，不扮演被模仿者；草稿、随包技能、参考文档与交付检查表都要求产物里不出现原作者姓名、笔名、作者署名、公众号名、联系方式、投稿邮箱或固定尾部（例如技能模板末尾的 `/ 作者：卡兹克` 与投稿邮箱），落款只写用户自己给的署名或不署名。
- 自持技能池（可选）：

```sh
node scripts/pool.mjs add khazix-writer --license MIT --source KKKKhazix/khazix-skills \
  --license-file ~/Downloads/LICENSE
node scripts/pool.mjs list
node scripts/pool.mjs enable khazix-writer   # 接进技能目录；disable 撤出
node scripts/pool.mjs check
node scripts/pool.mjs remove khazix-writer
```

  池子在 `$DSH_HOME/multichannel-story/skills/`，**不在 DSH 的扫描目录里**（`$DSH_HOME/skills`、`~/.agents/skills`），所以默认不占系统提示；池子非空时技能正文末尾会附一节「本机自持技能池」，列出每个副本的 `SKILL.md` 路径。
  设置页里每条池内技能有一个开关：开 = 通过插件注册的 provider 接进技能目录（即时生效、不移动文件），关（默认）= 只在工作台可见。rank 550 排在所有用户根之后，同名时全局那份优先。`add` 默认从 `$DSH_HOME/skills/<名字>` 或 `~/.agents/skills/<名字>` 拷贝，也可以用 `--from <目录>` 指定任意来源；拷进来的是副本，删掉上游或原来装它的插件都不影响池子。
- 池子里的技能如果也在注册表里，指令里只写技能名（模型能直接 `/name` 调）；只有池子里有的话，指令里写池内 `SKILL.md` 的绝对路径。

## 3.5 技能目录裁剪（可选）

全局技能目录塞得多，每个会话的技能目录都会变长。裁剪工具只移动、不删除，默认只打印：

```sh
node scripts/prune-skills.mjs            # 预览
node scripts/prune-skills.mjs --apply    # 移到 $DSH_HOME/skills-disabled/
node scripts/prune-skills.mjs --restore  # 全部搬回
```

名单与理由在 `scripts/skills-prune.json`。`skills-disabled` 不在 DSH 的扫描路径里，重启后技能目录会少掉这些条目；确认没问题再关掉 DSH 进程清理也行，`--restore` 随时能搬回来。墨鱼工作台升级后可能把技能重新装上，不带参数重跑一次（预览）看结果即可。

## 4. 卸载

```sh
node scripts/install.mjs --uninstall
# 或在 DSH 里：
# plugin_manager(action="set_bundle", target="dsh-multichannel-story", enabled=false)
# plugin_manager(action="remove_bundle", target="dsh-multichannel-story")
```

停用或卸载后不要假设当前界面立即变化：宿主需要重新加载或完全重启，插件与技能才会稳定退出目录与界面；Desktop 必须完全退出（⌘Q）再打开，只刷新页面不够。profile `package.json` 的备份文件可以手动删除（它们只在排障时有用）。卸载写盘失败时会还原登记并保留链接，不会留下「登记没了、链接还在」的孤儿。

**脚本卸载时的清理规则**（`install.mjs --uninstall`）：

- 只有当选中的与检测到的**所有 profile 都不再安装本插件**（`node_modules` 入口、`dsh.profile.bundles` 与 `dependencies` 登记都已没有；读不出来的 profile 保守视为仍安装），并且本次卸载没有任何 profile 失败时，才清理共享的 `$DSH_HOME/multichannel-story/voice-samples/` 试听缓存、`thumbs/` 缩略图缓存，并删除同目录的 `tts.json`（其中含明文配音 Key）。清理失败只给出 `[warn]`，不算卸载失败，可按提示手动删。
- 只要还有任一 profile 仍安装着本插件（例如只卸了 `web`、Desktop 仍在用；或本轮只对某个 profile 执行卸载而另一个仍保留安装），`voice-samples/` 与 `tts.json` **都会保留**，不会把另一端还在用的试听缓存或 Key 清掉；等最后一个 profile 也卸载成功时再一起清理。`--dry-run` 只预演，不清理任何文件。
- **始终不会自动删除**：`$DSH_HOME/multichannel-story/config.json`（存放位置）、`tones.json`（你自建的语气库）、`skills/`（自持技能池副本），以及存放位置里的作品和 `.trash/`。需要清理时请手动删除这些文件/目录。
- 用应用内插件管理停用或卸载不经过安装脚本，也不会自动删除 `voice-samples/`、`thumbs/` 或 `tts.json`；可在完全退出 DSH 后手动删除缓存目录与 `tts.json`（Windows 在 `%USERPROFILE%\.dsh\multichannel-story\` 下，其他环境在 `$DSH_HOME/multichannel-story/` 下）。

## 5. 换机 / 迁移

1. 把整个插件目录（含 `assets/`、`scripts/`、`vendor/guizang-design/`）拷到新机器同一个位置，或任意位置后用新路径重新安装；没带根 `node_modules/` 的话，在新机器上跑 `npm run setup-runtime`（再按需 `npx playwright install chromium`）。
2. 若路径变了：先 `node scripts/install.mjs --check` 看是否指向旧路径，再用 `node scripts/install.mjs --force` 重建链接。
3. `$DSH_HOME` 不是默认的 `~/.dsh` 时，设置环境变量 `DSH_HOME` 后再执行安装/检查脚本。
4. 自持技能池与存放位置都在 `$DSH_HOME/multichannel-story/` 下（`skills/` 与 `config.json`）：换机器时把这个目录一起带走，池子里的副本与设置都不用重做。

## 6. 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 插件列表里看不到这一行 | 没装到当前 profile；或装完没有完全重启 DSH；或当前宿主版本不在已验证的 `engines.dsh` 范围内。先 `node scripts/install.mjs --check`（只验证链接与登记，不验证宿主加载），再完全重启后核对插件列表与开发者工具 |
| 卸载时报「是真实目录（复制式安装）」 | `node_modules/dsh-multichannel-story` 不是链接而是拷贝（`plugin_manager` 或手动 `cp` 装的）。安装器不会删用户目录：确认要卸载就手动删掉该目录，再跑 `--uninstall` 清登记 |
| 卸载时报「链接指向…不是本插件目录」 | 那个 profile 当前装的是另一个 checkout。去它自己的目录执行 `--uninstall`，或先手动删除链接；安装器不会替你清掉别人的链接与登记 |
| 技能在目录里但加载失败 | 插件目录被移动/删除，或 `assets/multichannel-story/SKILL.md` 丢失/带 BOM。重新安装或重跑 `node scripts/sync-assets.mjs` |
| 改过技能，插件里还是旧内容 | 没重跑 `node scripts/sync-assets.mjs`，或没重启 DSH。`node --test` 会提示 MANIFEST 哈希不一致 |
| 和 `~/.agents/skills/multichannel-story` 同时存在 | 用户目录那份优先级更高（500 < 600 的 bundled 优先级），删掉用户目录那份即可只保留插件版本 |
| 技能自检报缺依赖 | 按 `assets/multichannel-story/references/setup.md` 安装；缺依赖时技能会停下说明，不会降级交付 |
| Windows：`bash` 报找不到文件 / 路径全乱 | 那是 WSL，不是同一个文件系统。技能脚本统一用 `node <插件目录>/assets/multichannel-story/scripts/mcs.mjs …`，不要用 `*.sh` |
| Windows：看不出链接是不是 junction | 用 `dir /AL`，或在 PowerShell 里 `Get-Item <路径>` 看 `LinkType`；脚本装出来的是 `<JUNCTION>` |
| Windows：`node --test` 会有多项 skipped | 「真实上游比对」（需 `MCS_REQUIRE_UPSTREAM=1`）、符号链接相关用例（`cli` / `video-fonts` / `works` 里建链接失败时）、POSIX 可执行桩，以及缺 Python 时的 `tts` / `scaffold` 整组；都是按平台/依赖跳过，不是失败 |
| Windows：MANIFEST 校验失败但没改过文件 | 现在纯 CRLF/LF 差异已被哈希归一化，不会因此失败。还失败说明内容真的变了，或改的是图片等二进制（按原始字节校验）；确认后重跑 `node scripts/sync-assets.mjs --manifest-only`，或从源目录重新同步 |

## 7. 手动安装（无 Node 时）

1. 把本目录复制（或建目录链接）到 `$DSH_HOME/profiles/<profile>/node_modules/dsh-multichannel-story`（Windows：`mklink /J`；macOS/Linux：`ln -s`）。
2. 编辑 `$DSH_HOME/profiles/<profile>/package.json`：在 `dependencies` 里加 `"dsh-multichannel-story": "link:<本插件目录的绝对路径>"`，在 `dsh.profile.bundles` 数组里加 `"dsh-multichannel-story"`。
3. 完全退出并重新打开 DSH。
