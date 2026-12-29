# 配图素材源设置卡：截图与验收说明

## 当前截图状态

**本目录暂无「设置 → 配图素材源」的新版真实截图。** 现有的：

- `docs/workbench.png`：开始页旧图，不含新的设置分组；
- `dsh-stock-images/docs/settings-api-keys.png`、`dsh-stock-images/docs/settings-keyless.png`：旧独立插件在「Plugins → 配图素材库」里的设置卡，只作历史参考，**不再代表当前界面位置**。

不要把旧图当成本次改动后的界面验收。当前设置卡的功能由 `node --test` 覆盖（见下），但窗口观感、亮/暗主题、窄栏排布和 GUI 里的实际保存/清除还没有在真实宿主里目视确认；README 的「未验证」一节也记录了这一点。

## 设置卡现在长什么样

入口有两处，渲染的是同一份 `StockSourcesCard`：

1. 「内容工作台 → 设置 → 配图素材源」（主设置页，排在「配音引擎」和「技能」之间）；
2. 「设置 → 插件 → 内容工作台 → 配置」里的插件详情配置卡（与「在左侧边栏显示入口」开关在同一页；入口关着时也能配 Key）。

卡片当前包含：

- 标题「配图素材源」与一段说明；
- **需要 API Key 的图库**：Pexels、Pixabay、Unsplash 三行。每行有状态（读取中 / 已配置 / 未配置 / 状态未知）、遮罩尾号、凭据来源（环境变量 / 凭据库 / 其它）、「申请 Key」链接、密码输入框、「保存」与「清除」；
- **免 Key 图库**：Openverse、Wikimedia Commons 两行；
- 「怎么用」、三个工具名、许可提示与「已保存但校验失败时，搜索工具会返回具体错误」；
- 凭据服务不可用时显示不可用说明，输入只读、保存/清除禁用；
- 读取状态完成前同样锁定；只读凭据（`writable: false`）下保存/清除禁用，按 Enter 也不会提交。

## 补一张真实截图时

1. 完全重启 DSH（Desktop 需退出应用再打开），确认插件版本与本轮改动已加载；
2. 打开「内容工作台 → 设置」，滚动到「配图素材源」；
3. 至少截一张**暗色（或当前主题）**和一张**亮色**；如果能在窄栏 / 右侧栏标签页里打开，再补一张窄版；
4. 截图应包含标题、三行 Key 与两个免 Key 图库；**不要截进完整 API Key**——输入框应为空，状态只显示遮罩或「已配置 / 未配置」；
5. 建议分别保存为 `docs/settings-image-sources.png`（当前主题）与 `docs/settings-image-sources-light.png`（亮色），并在 `README.md` 的「界面：工作台与可选入口」或「未验证」附近补图注；如顺手也能重截开始页，可同时更新 `docs/workbench.png` 的新设置入口。

## 现有自动化覆盖（不替代截图）

- 凭据 Remote 新键 `remote:credentials` / 旧键 `remote.credentials` / 更老的 `connection.api.credentials` 回退；
- 卡片列出的三个 refs 与 Host 图库工具读取的 refs 一致（防漂移）；
- 状态读取、保存（trim、清空输入、不回显）、清除、空 Key 拦截；
- 保存中 `aria-disabled` / 输入只读、重复点击只提交一次；
- `writable: false` 且按 Enter 也不发起 `set / unset`；
- 乱序 `describe` 响应不覆盖新状态；
- 常驻且固定角色的 `status` / `alert` 反馈节点；
- 设置页与插件详情配置卡都拿到可用的凭据访问层；
- 一边保存后广播 `STOCK_CONFIG_EVENT`，另一边只刷新同一个图库行。

上述用例位于 `test/client.test.mjs` 的「配图素材源」一节。
