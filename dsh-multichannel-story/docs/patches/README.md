# 给「歸藏设计」补 6 套配色（随包副本已应用的补丁）

这个补丁给 `dsh-guizang-design`（**基于 v0.1.4 生成**）增加 4 套杂志风配色和 2 套瑞士风强调色，
让内容工作台的选择器从「杂志 6 / 瑞士 4」变成「杂志 10 / 瑞士 6」。

> **现状**：这份补丁已经套用到随包冻结的 `vendor/guizang-design` 副本里（`gz-magazine.css` /
> `gz-swiss.css` / `themes.json` / 两份卡片 seed 模板都已包含新增主题）。正常使用不需要再手动打补丁；
> 只有重新从上游拉取一份新快照替换 `vendor/guizang-design` 时，才需要按「重新拉取上游时怎么用」重放。
> 外部 `dsh-guizang-design` 插件已停止更新且装不上当前 DSH，不再需要装它。

| 风格 | id | 名字 | 强调色 | 纸色 | 补的空缺 |
| --- | --- | --- | --- | --- | --- |
| 杂志风 | `wisteria-ink` | 藤紫 Wisteria | `#6667ab` | `#eeeef0` | 紫 |
| 杂志风 | `press-claret` | 报墨红 Press Claret | `#883144` | `#f1edee` | 红 / 报纸感 |
| 杂志风 | `celadon-ink` | 天青 Celadon | `#008a9c` | `#ecefef` | 青绿 |
| 杂志风 | `olive-grove` | 橄榄 Olive | `#68872f` | `#eeefed` | 黄绿 / 橄榄 |
| 瑞士风 | `rose` | 玫瑰 Rose | `#e64980` | `#fafaf8` | 粉 / 品红 |
| 瑞士风 | `violet` | 紫罗兰 Violet | `#7950f2` | `#fafaf8` | 紫 |

原有 10 套的 id、色值一个都没动，这个补丁只做新增。

## 为什么是本地补丁，而不是提给上游

上游仓库（`op7418/dsh-guizang-design`）**只发布生成物**：`tokens/palettes.json` 与
`scripts/sync-skill.mjs` 都不在公开仓库里，而生成出来的 `gz-*.css` / `themes.json` / 卡片 seed
模板都标着「不要手改」。也就是说外部贡献者没有重新生成主题的正规入口，只能改生成物。

所以这里的选择是：**用上游自己的生成器产出主题块，再把生成物以最小补丁的形式打上去**，
补丁可逆、可重放；等上游正式发布这些配色后删掉补丁、重新同步即可。

## 色块是怎么来的

6 套主题块全部由上游的 `skills/guizang-page-skill/scripts/gz-theme.mjs brand <hex> --family <风格>`
生成——和「自定义品牌色」走的是同一条受约束推导：颜色被收进该风格的明度 / 彩度带，
再跑 WCAG + APCA 体检，不达标根本不会输出。补丁只是把单行输出排成和既有主题一致的
26 行格式，没有手写任何颜色或推导。

一个已验证的前提：**同一个主题块在网页 CSS 与卡片 seed 模板里逐字节相同**（对比过
`gz-magazine.css` 与 `template-editorial-card.html` 的 `ink-classic` 块），所以同一个块直接用在两处；
瑞士风卡片模板的选择器是 `[data-theme="x"],[data-accent="x"]` 双写形式，补丁按同样形式写。

## 改了哪些文件

```
skills/guizang-page-skill/assets/gz-magazine.css              +4 个主题块
skills/guizang-page-skill/assets/gz-swiss.css                 +2 个主题块
skills/guizang-page-skill/assets/themes.json                  +6 条主题元数据
skills/guizang-social-card-skill/assets/template-editorial-card.html   +4 个主题块（GZ:TOKENS）
skills/guizang-social-card-skill/assets/template-swiss-card.html       +2 个主题块（双选择器）
```

补丁是拿 **npm 上的原版 tarball** 与打好补丁的安装目录逐文件 `diff -u` 出来的，
所以对原版可直接用，不需要先装什么。

**没改**的：上游各 skill 的说明文档（`references/themes.md`、`theme-presets.md`）。
这带来两个要知道的后果：

1. 那些文档里仍写着「杂志风 6 套，瑞士风 4 套」，表格也只有 6 / 4 行——**打完补丁后这些数字是过时的**；
2. 「歸藏设计」自己的 skill 在列选项时不会主动推荐这 6 套。它们是给本插件（内容工作台）和
   显式 `--theme <id>` 用的；网页右下角设置面板会正常显示新增色卡（面板读的是 `themes.json`）。

## 重新拉取上游时怎么用

当前随包副本在 `dsh-multichannel-story/vendor/guizang-design/`。换成新的上游快照时：

```bash
# 1. 取新版生成的 dsh-guizang-design，把 skills/ 与 lib/ 换进 vendor/guizang-design/
#    （保留它自己的 package.json、VENDOR.md 与 LICENSE；node_modules 不在 vendor 里，
#     依赖装在插件根并在这里按新版本的要求更新）
# 2. 在新副本里试打、实打补丁（路径相对 guizang 副本根）
cd <本仓库>/dsh-multichannel-story/vendor/guizang-design
patch -p1 --dry-run < ../../docs/patches/guizang-extra-themes.patch   # 应先看能不能打，应 0 失败
patch -p1 < ../../docs/patches/guizang-extra-themes.patch

# 3. 让本插件选择器跟上（它读的是随包副本的 themes.json）
cd <本仓库>/dsh-multichannel-story
node scripts/sync-themes.mjs          # 写入 client.js / SKILL.md / page.md 并重算 MANIFEST
node scripts/sync-themes.mjs --check  # 之后应无漂移；它还会核对每个主题 id 在副本里确实有对应 CSS 块
```

如果是临时往外部目录打补丁（例如设了 `GZ_ROOT` 指向另一份完整拷贝），把 `cd` 换成那个目录即可；
撤销补丁用 `patch -p1 -R`。

然后**刷新页面**（Desktop 需完全退出重开）才会加载新的客户端模块。

### 打不上怎么办

补丁是按 v0.1.4 做的。如果 `--dry-run` 报 hunk 失败（上游改过这几个生成物），**不要**在
“打了一半”的目录上再 `patch -R`——那不完整。用原版复原再决定：

```bash
npm pack dsh-guizang-design@0.1.4 --pack-destination /tmp
tar xzf /tmp/dsh-guizang-design-0.1.4.tgz -C /tmp && mv /tmp/package /tmp/gz-stock
# 用 /tmp/gz-stock 覆盖已装目录，或按新版本重新生成补丁
```

`.rej` / `.orig` 文件会留在被补丁的目录里，确认过后删掉。

## 验证过什么

补丁的验收分四步，全部通过（在 `/tmp` 的一份 npm 原版 tarball 上做的）：

1. `patch -p1 --dry-run` 打在**原版**上：5 个文件全部成功，0 个 hunk 失败；
2. 实打之后与“已装且渲染验证过的目录”`diff -r` **逐字节一致**；
3. 用这份新打的目录真实渲染 6 次（`render.mjs --style magazine|swiss --theme <id>`）：
   `<html data-theme>` 正确、输出里含对应 `[data-theme]` 块与强调色、无「没有主题」回落警告，
   设置面板色卡数 10 / 6；
4. `patch -p1 -R` 之后与原版 tarball `diff -r` **逐字节一致**。

> 这份补丁是第二版。第一版生成时“每插入一个主题就重做一次备份”，导致备份停在
> “原版 + 前 n−1 个块”，补丁里每类文件只剩最后一块，且上下文依赖不存在的块——
> 打在原版上会失败，硬打则出现「色卡有、样式没有」的静默错配。现在的版本改用原版 tarball
> 做基准重新生成，并按上面四步重验过。

**没验证**：本机没有在真实 GUI 里截图看这 6 套的实际观感；卡片链路只核对了 seed 模板里的
主题块，没有跑一次完整的 `mcs cards` 出图。

## 注意

- **重新拉取上游快照会覆盖补丁**。换副本后重新打一次，再跑 `sync-themes.mjs`；
  没打补丁时 `sync-themes.mjs --check` 会报漂移（这是对的：选择器里有上游没有的主题），
  且它现在会指出缺的是哪个主题的 CSS 块。
- 这些配色是**按本仓库的需要**挑的（补齐紫 / 红 / 青绿 / 橄榄 / 粉 / 紫罗兰），不是上游作者的
  设计决策；要长期保留，建议把这份 patch 或同样的色值提给上游作者，由他用 `tokens/palettes.json`
  重新生成一遍。
