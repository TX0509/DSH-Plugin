# 随包冻结的「歸藏设计」运行时

`dsh-multichannel-story` 以前要求先装 `dsh-guizang-design` 插件，再调用它里面的 page / social-card
脚本和主题。上游从 2026-11-05 的 `0.1.4` 之后没有再发版，`engines.dsh` 停在 `<0.3.0`，当前 DSH 0.4
已经装不上它。这里把 `dsh-multichannel-story` 实际要用到的部分原样冻结进来，不再依赖外部插件。

## 来源

- 包：`dsh-guizang-design@0.1.4`（https://www.npmjs.com/package/dsh-guizang-design）
- 仓库：`op7418/dsh-guizang-design`（https://github.com/op7418/dsh-guizang-design）
- 取入时间：2026-12-28

## 包含

- `skills/guizang-page-skill/`：网页长文渲染、PDF / 长图导出、字体内联、品牌主题
- `skills/guizang-social-card-skill/`：小红书图文与公众号封面 seed 模板、渲染、校验
- `skills/guizang-ppt-skill/`：工作流 recipes 里引用的网页 PPT 技能
- `skills/humanizer-zh/`：去 AI 味技能（MIT）
- `skills/manifest.json`、`lib/`：`list-recipes.mjs` 读取的工作流定义
- `LICENSE`：上游 AGPL-3.0-only 许可证

没有取：`examples/`、`gallery/`、插件自己的页面 / 作品库 / 语气档案（`lib/index.js`、`lib/client.js` 等仍在
`lib/` 里，仅作原始快照，不参与运行）以及根目录 README。`dsh-multichannel-story` 不加载这个目录为 DSH 插件，
只用它的技能与脚本。

## 本地改动

1. 套用了 `docs/patches/guizang-extra-themes.patch`：给杂志风加 4 套、瑞士风加 2 套配色
   （`gz-magazine.css`、`gz-swiss.css`、`themes.json`、两份卡片 seed 模板）。
2. `package.json` 换成运行时精简版（只保留包名 / 版本 / 许可证，不再作为 DSH 插件安装）。运行时依赖上移到
   `dsh-multichannel-story/package.json` 的 `dependencies`，并钉到验证过的版本：
   - `playwright@1.65.1`（匹配本机 Chromium 1255；上游的 `^1.60.0` 会拉到需要 Chromium 1260 的新版）
   - `puppeteer-core@24.43.1`（导出 PDF / 长图）
   - `subset-font@2.10.0`（字体子集化内联）
   同时保留上游的 Node 要求 `^22.19.0 || >=24.0.0`，与插件根 `engines.node` 保持一致。
3. `skills/guizang-page-skill/scripts/export.mjs` 做了两处 Windows 兼容修正：`NODE_PATH` 改用
   `path.delimiter` 拆分（不再把盘符里的 `:` 当分隔符），Chrome 探测补上 `Program Files (x86)` 路径；
   其余 skill 的说明与脚本逻辑未改。

## 依赖安装

```sh
npm install --omit=dev --ignore-scripts --no-package-lock
```

必须在插件根目录（`dsh-multichannel-story/`）执行：依赖清单在插件根 `package.json`，这个精简后的
`vendor/guizang-design/package.json` 不带 `dependencies`。`node_modules/` 已被仓库 `.gitignore` 忽略；
副本目录可以随插件包一起分发，从 npm 安装插件时也会按插件根依赖清单安装。本地等价命令是
`npm run setup-runtime`。
卡片渲染需要本机有与 `playwright@1.65.1` 匹配的 Chromium（版本 1255）；缺了就跑
`npx playwright install chromium`。
