# 验证记录

> **状态：已归档（已并入 `dsh-multichannel-story` 1.24.0）**。以下为原独立插件时期的验证记录，不再更新；并入后的当前验证记录见 [`dsh-multichannel-story` 的 README](../../dsh-multichannel-story/README.md)。本目录里旧的设置卡截图（`settings-api-keys.png` / `settings-keyless.png`）只作历史记录，对应当前的新设置入口见 `dsh-multichannel-story` 的 `docs/image-sources-settings.md`。

本文件记录本插件在不同环境下的**实际验证**结果（不是设计意图）。后续改动请更新这里。

## 最近复核：DSH 0.3.0-rc.4（2026-12-18，macOS）

| 项目 | 值 |
| --- | --- |
| DSH | `0.3.0-rc.4`（Desktop） |
| Node.js | v26.13.0 |
| 安装 | desktop / web profile 均为 link 安装；`node scripts/install.mjs --check` 全部通过 |
| 测试 | `node --test` 85 个用例全部通过；`node --check index.js` / `client.js` 通过 |

- 运行时 `Tool.listTools` 能看到三个 `stock_image_*` 工具；`plugins.bundle.config` 槽位的 `dsh-stock-images` occupant 为 active。
- 在 DSH Desktop `0.3.0-rc.4`（macOS、暗色主题）的 **Plugins → Installed plugins → 配图素材库** 里目视看到了设置卡：Pexels / Unsplash 已配置、Pixabay 未配置、两个免 Key 图库、怎么用；截图保存在 `docs/settings-api-keys.png` 与 `docs/settings-keyless.png`（API Key 掩码已抹掉）。亮色主题、窄窗口、侧栏收起仍未逐一验收。
- `stock_image_sources({ check: true })`：Pexels、Unsplash、Openverse、Wikimedia Commons 都是 ok；Pixabay 未配置 Key。
- 用本机配置的 Pexels / Unsplash Key 与免 Key 的 Openverse / Wikimedia Commons 做了真实搜索，并实际下载了 Unsplash 与 Wikimedia 各一张：尺寸、签名、`ATTRIBUTION.md` 与署名行均符合预期。
- `node scripts/smoke.mjs --query "water lily" --count 2`：Openverse 与 Wikimedia Commons 各 2 条，下载 2 张，`All live checks passed`。

### 本轮修复

| 问题 | 状态 |
| --- | --- |
| `download_location` 没带 `Client-ID` → Unsplash 回调 401，且失败只写日志 | 已修：回调带 `authorization: Client-ID <key>`；失败写入 `unsplash_tracking_error`，返回文本里带 `WARNING` |
| Wikimedia 署名缺标题 / 来源页 / license 链接；搜索文本不显示 `license_url` | 已修：按 TASL 拼接 attribution，搜索与下载文本都输出 license URL |
| 宽度 / 方向过滤没有计数，`no usable image` 会误导 | 已修：`filtered` 计数进 provider note 与 notes（如「1 narrower than min_width 1200px」） |
| Wikimedia 返回 HTTP 200 的 JSON 错误（本轮遇到 `cirrussearch-too-busy-error`）被当成空结果 | 已修：`runProvider` 检查 `payload.error` 并以 `PROVIDER_PAYLOAD_ERROR` 报出 |
| 不能翻页 | 已修：`stock_image_search` 增加 `page`（1 起，默认 1；Wikimedia 用 `gsroffset`） |
| 同一查询反复打图库 | 已修：相同参数且相同图库就绪状态的搜索结果 60 秒内复用（50 条上限，有 provider error 时不缓存；补 Key 后不会命中旧的「未配置」缓存） |
| 凭据 `describe` 失败仍显示「未配置」 | 已修：单独进入 error 状态，显示「状态未知」 |
| 跨域重定向会带 `Authorization` | 已修：origin 变化时剥掉 authorization / proxy-authorization / cookie / x-api-key |
| `mkdir` 先于符号链接检查，会先在 workspace 外建目录再拒绝 | 已修：先校验最近的已存在祖先的真实路径，再 mkdir，并保留创建后的复查 |
| `engines.dsh` 写开放范围、验证文档落后 / 自相矛盾 | 已修：改为 `0.2.2-rc.5 \|\| ^0.3.0-rc.4`；版本 0.1.1 |
| `download_location` 来自任意 HTTPS 主机也会先收到 `Client-ID` | 已修：只允许 `api.unsplash.com`，否则写 `unsplash_tracking_error` 并跳过调用 |
| 翻页按每源多要的 `perSource` 前进会跳过未展示的候选 | 已修：`count` 按就绪图库精确配额均分，page N 以同一配额前进；补 page 1→2 无缺口测试 |
| `page` 允许到 1000 会触发 Wikimedia `cirrussearch-offset-too-large` | 已修：上限降为 500（最大 offset 9980） |

新增单测：Unsplash 回调带认证与失败提示、off-host `download_location` 拒绝、filtered 计数、page 透传与 gsroffset、跨源重定向剥认证头、符号链接前置检查、查询缓存、provider JSON 错误、缓存就绪指纹、单源 / 多源翻页连续性。测试 70 → 85。

## 初次验证环境（2026-11-24）

| 项目 | 值 |
| --- | --- |
| DSH | `0.2.2-rc.5`（Desktop 内置 Web GUI） |
| 安装方式 | 应用内插件管理安装本地目录（`~/.dsh/profiles/desktop/node_modules/dsh-stock-images` 为符号链接） |
| profile | `desktop`（另用 `scripts/install.mjs --profile web` 装到 `web`） |
| 操作系统 | macOS（Darwin，Apple Silicon） |
| Node.js（测试/脚本） | 26.x（插件本体不依赖第三方包） |

## 已实际验证

### Host 半区 / 工具（真机、真网络）

- 新开一个子 Agent，其工具列表中出现 `stock_image_sources`、`stock_image_search`、`stock_image_download`。
- `stock_image_sources({})`：返回 5 个 provider 的状态；Pexels / Pixabay / Unsplash 显示 `unconfigured` 并提示凭据引用名；Openverse / Wikimedia Commons 显示 `available · no key needed`。
- `stock_image_sources({ check: true })`：对 Openverse 与 Wikimedia Commons 发起真实请求，状态为 `ok`；未配置 Key 的三个 provider 未发请求。
- `stock_image_search({ query: "黄仁勋", alt_query: "Jensen Huang", orientation: "landscape", count: 5 })`：返回 Wikimedia Commons 的真实结果（5184×3888，作者 Anders Eidesvik，CC BY 4.0），并给出 `download_url` / `preview_url` / `page` / `credit`，同时列出每个 provider 的状态行。
- `stock_image_download({ url, filename: "jensen-huang-verify" })`：下载成功，返回 `stock-images/jensen-huang-verify.jpg`、5184×3888、3.8 MB、`image/jpeg`、许可 `CC BY 4.0`、署名行，并写入 `stock-images/ATTRIBUTION.md`。
- `read_image` 读取该文件：画面确认为黄仁勋（斯坦福活动现场，真人肖像）。
- 写入路径校验、文件名清洗、图片签名识别、署名文件格式均按预期工作。

### 许可闸门（真机 + 真网络）

- `stock_image_search` 只返回 CC0 / Public Domain / CC BY / CC BY-SA / 政府开放数据 / 平台许可的结果；每条带 `rights` 与 `risk` 行；provider 状态行会报告「refused: 原因 × 数量」。
- 真实查询 `Jensen Huang` / `Mickey Mouse` / `Coca-Cola bottle`（Openverse + Wikimedia）：保留结果全部是 commercial + modification 许可，未出现 NC/ND/未知许可。
- `resolveDownloadPolicy` 实测：
  - 未经搜索的 `https://upload.wikimedia.org/...` → 拒绝（无法确认逐文件许可）；
  - `https://example.com/cat.jpg` → 拒绝；
  - `https://images.pexels.com/...`、`https://cdn.pixabay.com/...` → 允许（平台许可 + 官方图床）。
- 许可要求署名时，`attribution: false` 也会写入 `ATTRIBUTION.md`，结果里带 `attribution was recorded because the license requires it`。
- 工具真机返回示例（节选）：

```
License policy: commercial use and modification allowed; NC, ND, all-rights-reserved and unknown licenses are refused.
1. [openverse] 1350×1464 · 總統府 · CC BY 2.0
   rights: commercial use OK · modification OK · attribution required · risk: medium
   rights notes: attribution is a license condition: keep the credit line with the image
2. [wikimedia] 1698×2362 · Anders Eidesvik · CC BY 4.0
   rights notes: ... / identifiable people: personality/publicity rights may apply — normally fine for editorial use ...
```

- 任意外部 URL 的下载尝试被拒绝：

```
Error: refusing to save the image (rights unverified): cannot verify the license of example.com; search it with stock_image_search first
```

- `ATTRIBUTION.md` 在三次下载后按预期累积 3 条记录（含 `attribution: false` 的那次）。

### 单元测试

```sh
node --test     # 68 个用例全部通过
node --check index.js
node --check client.js
```

覆盖：文件名清洗、路径围栏（含**符号链接逃逸**与 `ATTRIBUTION.md` 链接拒绝）、SSRF 地址判定（含 **IPv4-mapped / NAT64 / 6to4**）、图片签名与尺寸解析、参数校验、provider 请求构造与归一化（5 个 provider 的真实字段形状，**Unsplash+ 结果被丢弃**）、查询回退计划、**许可分类对抗语料（`CC BY NC`、`BY/NC`、`CC BY 4.0 ND` 等空格/标点变体一律拒绝；CC0/PD/BY/BY-SA/政府许可放行）**、**下载权利闸门（未搜索 URL、来源不匹配、Unsplash+ 全部拒绝；署名强制与 CC0 免署名）**、渲染文本、Host `apply()` 与 Client `apply()` 的注册/清理契约、安装脚本 `--check`/`--dry-run`/`--uninstall`。

### 真实网络冒烟

```sh
node scripts/smoke.mjs
```

Openverse 与 Wikimedia Commons 搜索「Jensen Huang」并下载图片到临时目录，校验 HTTP 状态、图片签名与尺寸后清理临时目录。最近一次通过。

## 代码审查后修复（第二轮）

独立审查 + 复现确认的问题已修复并补了对抗性测试：

| 问题 | 状态 |
| --- | --- |
| 空格/标点写法（`CC BY NC`、`BY/NC`、`CC BY 4.0 ND`）绕过许可闸门 | 已修：按无分隔符形式 + token 双重判定，NC/ND 一律拒绝 |
| `plus.unsplash.com`（Unsplash+ 付费库）被当作免费 Unsplash License | 已修：搜索结果丢弃该主机，下载显式拒绝 |
| 符号链接目录可把写入带出 workspace | 已修：创建目录后比对 `realpath`；`ATTRIBUTION.md` 拒绝符号链接 |
| IPv6 `::ffff:7f00:1` / `64:ff9b::` / 6to4 私网地址未被识别 | 已修：展开为 8 组 16 位做前缀判断，只有 `2000::/3` 视为公网，并检查 6to4/Teredo |
| 无 Session cwd 时回落到 `process.cwd()` | 已修：直接返回 `NO_WORKSPACE` |
| 署名写失败被吞、仍报成功 | 已修：返回 `attribution_error` 并在结果文本里报警 |
| 错误信息回显绝对路径 / 原始 URL | 已修：改用相对路径与固定文案（避免回显 API Key 查询串） |
| Unsplash 下载回调可返回任意主机 | 已修：只接受 unsplash 官方图床 |
| 平台图床直链可绕过搜索下载（拿不到摄影师署名） | 已修：**只接受本次搜索返回的 URL**；重启后需重搜 |
| `latinQuery` 方向反了（英文主查询 + 中文 alt 反而搜中文） | 已修 |
| AVIF/HEIC 会存盘但 `read_image` 读不回来 | 已修：拒绝保存，提示换 JPEG/PNG/WebP/GIF |
| `uniqueTargetPath` + `writeFile('wx')` 竞态 | 已修：`EEXIST` 自动换名重试 |
| 多 query 回退时丢失 refused 统计 | 已修：累计后返回 |
| `engines.dsh` 宽于实测版本 | 已修：`>=0.2.2-rc.5` |
| install.mjs 无测试 | 已补：`--check` / `--dry-run` / `--uninstall` / 非法 profile |
| 客户端 `useMemo` 未用、`writable` 未生效、credential source 取值猜错、locale 字典未随卸载释放 | 已修 |

测试从 41 个增加到 57 个，新增：许可对抗语料、IPv6 表、符号链接写入、只允许可回读格式、Host/Client `apply()` 契约、搜索编排（stub fetch，离线确定性）、下载集成（署名强制、来源不匹配、未搜索 URL 拒绝）、安装脚本。

## 代码审查后修复（第三轮，2026-11-24，Windows 实测）

| 问题 | 状态 |
| --- | --- |
| 写入锚定 `Session.header.cwd`（创建时目录），worktree / `working_directory` 切换后图片落到旧树、相对路径让 `read_image` 找不到文件 | 已修：`workspaceRootFromExec` 改为优先 `ctx.workingDirectory.ensure(exec.agent, exec.signal)`（与 DSH 官方文件工具同一锚点），服务缺失或抛错时回落 `header.cwd`；无任何锚点仍拒绝 `NO_WORKSPACE` |
| Windows 无管理员/开发者模式时 symlink 测试以 `EPERM` 报红 | 已修：捕获 `EPERM`/`EACCES` 后 `t.skip`，环境限制显式化 |
| `ATTRIBUTION.md` 读-改-写竞态：并发下载丢 credit 行（署名是许可条件） | 已修：按文件路径的进程内 promise 链串行化；新增 24 路并发测试断言每行都在、文件头只出现一次、重复记录仍是幂等 |
| Windows 保留设备名（`CON`/`NUL`/`COM1`…）未处理，写入以 `WRITE_FAILED` 报错 | 已修：`sanitizeFilename` 按首个 `.` 前的词干判保留名，命中时回退为 `fallback-原名`；含对抗测试（`contact-sheet` 等近似词不受影响） |
| 搜索缓存不随插件停用/卸载清理 | 已修：`apply` 内以 `ctx.effect` 注册 `clearSearchCache`；契约测试断言 disposer 真的清空缓存 |
| README/INSTALL 的 `engines.dsh`（`>=0.2.1-rc.5`）与 package.json（`>=0.2.2-rc.5`）不一致 | 已修：文档对齐 |
| 第三轮新增的 `workspaceRootFromExec` 测试用了 Windows 专用绝对路径字面量（`D:\repo`），POSIX 上 `isAbsolute` 为 false 会失败 | 已修：改为 `resolve('/', ...)` 派生平台无关绝对路径（Windows 上解析为 `<盘符>:\...`，POSIX 上为 `/...`），本机 70 用例 69 过 + 1 skip |

第三轮测试：`node --test` 70 个用例，69 通过 + 1 skip（symlink 用例在 Windows 无开发者模式账号上显式跳过）；`node --check` 通过。

### 第三轮 Windows 真机验证（本机）

- `node --test` / `node --check`：如上。
- `node scripts/smoke.mjs`：**直连失败**（本机出网仅走系统代理 `127.0.0.1:7897`，且外网 DNS 被污染；Node 的 `fetch` 不读 Windows 系统代理）。设 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY=http://127.0.0.1:7897`（Node ≥ 24）后重跑：Openverse 4 条、Wikimedia 4 条真实结果，下载 2 张（HTTP 200、JPEG 签名与尺寸校验通过），**All live checks passed**。
- 结论：插件 HTTP 路径无回归；代理网络下的启动要求见 INSTALL.md「代理网络」。

## 未验证 / 需要用户确认

- **设置页卡片的视觉验收只做了一部分**：本轮已在 DSH `0.3.0-rc.4` Desktop（macOS、暗色主题）里截图并确认卡片渲染；亮色主题、窄窗口、侧栏收起仍需逐项目视验收。此前外部自动化浏览器只能拿到 `dsh web authentication required`，现已用桌面 UI 观察补上了暗色截图。
  - 请打开 **Plugins → Installed plugins → 配图素材库** 确认卡片出现；若要补截图，放到 `docs/` 并在 README 引用。
- **上游许标注可能不准**：分类基于 Openverse 的 `license` 字段与 Commons 的 extmetadata，上游标错无法自动发现；商业投放前仍应回原页面核对。
- **Pixabay 尚未用真实 Key 实测**：Pexels 与 Unsplash 已在 `0.3.0-rc.4` 用本机配置的 Key 真机搜索并下载；Pixabay 仍未配置 Key，只有请求构造、鉴权头与字段归一化的单测。
- **Linux 未验证**：Windows 曾在第三轮实跑（见上），本轮只在 macOS 复核；Linux 没有实跑。

## 已知的验证边界

- 当前进程已通过停用/启用重新加载最终版代码，并用新 Agent 确认了最终版特征文案（`this looks like a pexels image URL ...`）；日常使用按常规重启即可。
- 结果缓存是进程内的（1 小时、1000 条）：**重启后再下载同一个 URL 会被拒绝**（`RIGHTS_UNVERIFIED`），需要重新 `stock_image_search`——这是有意的严格化，确保每次下载都带可核验的许可与署名。
- **DNS rebinding 窗口未封死**：`assertPublicHttpsUrl` 校验 DNS 后，`fetch` 会再次自行解析；一个第一次解析为公网、第二次为内网的域名存在 TOCTOU 窗口（剩余屏障：TLS 证书校验）。封死需要把校验过的 IP 固定注入连接层，属后续加固项。
- 搜索结果另外有 60 秒、50 条的短期缓存（query/sources/orientation/count/min_width/page 与图库就绪状态完全一致才复用；有 provider error 时不缓存），用于避免重复消耗图库额度。
- **`fetchBuffer` 的 DNS 解析路径无离线单测**：`assertPublicHttpsUrl` 对「域名解析到私网地址」的分支依赖真实 DNS；测试覆盖了 IP 字面量（跳过 DNS）与私网地址分类表两段，中间的 lookup 过程只在真机冒烟中走过。
