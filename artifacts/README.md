# artifacts — 本地产物（实际产物不入库）

这里放**运行 / 试用插件时在工作区里落盘的文件**，按插件分子目录管理。
git 只跟踪本文件与各产物目录的 `.gitkeep` 占位，实际产物全部由根目录 `.gitignore` 忽略。

```text
artifacts/
├── dsh-multichannel-story/   # 内容工作台：网页 / 卡片 / 封面 / 视频 / 预览渲染
├── dsh-stock-images/         # 内置图库工具下载的配图（原 dsh-stock-images，保留 ATTRIBUTION.md）
│   ├── assets/figs/          # 页面 / 卡片共用配图（沿用内容工作区 assets/figs 布局）
│   └── minimax-m4/           # 按主题归档的一次抓取结果
└── dsh-image-gen/            # 第三方生图插件 dsh-image-gen 的工作区保存目录
```

## 约定

- 新产物一律写进 `artifacts/<插件名>/<用途>/`，不要散落在仓库根目录，也不要写进插件包目录。
- 每个会往工作区落盘的插件只占自己那一格；`dsh-dev-commands`、`dsh-peak-hours`、`dsh-selection-actions` 不落盘产物，不建子目录。
- 需要入库的文档截图与验收记录**不属于**本地产物，仍放在各插件自己的 `docs/` 下。
- 图库下载 / 生图产物连同 `ATTRIBUTION.md` 一起保留；对外发布时按署名与许可要求署名。
- 清理某个插件的本地产物：用 `find` 连同 `.trash` 等隐藏目录一起清掉，只保留 `.gitkeep`（不影响 git 状态）：
  ```sh
  find artifacts/dsh-multichannel-story -mindepth 1 -maxdepth 1 ! -name .gitkeep -exec rm -rf {} +
  ```
  把示例目录换成要清理的插件产物目录即可。不要用 `rm -rf artifacts/<插件名>/*`：`*` 不匹配 `.trash` 等点开头目录，`<插件名>` 原样粘贴还会被 shell 当作重定向。
- 新增一个会落盘的插件时：建 `artifacts/<插件名>/.gitkeep`，并在本文件登记（根 `README.md` 的「仓库结构」指向本文件）；再跑一遍 `node scripts/check-layout.mjs`。

## 工具默认落盘位置

- **图库配图（`stock_image_download`，原 dsh-stock-images，现随 dsh-multichannel-story 内置）**：`directory` 默认是 `stock-images`，只有显式传参才会落到 `artifacts/`。在仓库里使用时请传 `directory: artifacts/dsh-stock-images/<用途>`；根目录 `stock-images/` 仍保留在 `.gitignore` 里兜底。
- **dsh-image-gen**（第三方插件，不在本仓库维护）：默认存到工作区 `dsh-image-gen/`，可在插件设置里改到 `artifacts/dsh-image-gen/`；旧默认目录同样在 `.gitignore` 里兜底。
- **dsh-multichannel-story**：内容作品默认写到 `~/Documents/DSH/内容工作台`（没有 `Documents` 的精简环境退回 `~/DSH/内容工作台`，都不在仓库内）。在仓库里使用时请把内容工作台「设置 → 存放位置」设为仓库内的**绝对路径** `<仓库>/artifacts/dsh-multichannel-story`（设置框按 Host 进程的当前目录解析相对路径，不要填相对路径）。存放位置写不进去（沙箱 / 权限限制）时，技能会按 `SKILL.md` 把**新建作品**回退到当前工作区下的 `artifacts/dsh-multichannel-story/<标题>-<日期>/`——在本仓库里就是本目录下的 `dsh-multichannel-story/`，已被 `.gitignore` 忽略；**继续编辑**等修改已有作品的任务写不进去时会停下来，不另建一份。另：`scripts/preview.mjs --out <目录>` 默认输出到系统临时目录 `<tmp>/mcs-preview`，只有显式指向本目录才会落到这里；`mcs page --out <文件.html>` 是项目目录内的 HTML 文件名，不是产物根目录。
- `dsh-multichannel-story/scripts/sync-assets.mjs` 的两个中转目录 `dsh-multichannel-story/assets/.multichannel-story.sync-tmp/` 与 `.multichannel-story.previous/` 已在 `.gitignore` 忽略（中断时可能残留）。
