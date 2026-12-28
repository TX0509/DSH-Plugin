# dsh-dev-commands

在 DSH 会话输入框里通过 `/` 调起两个开发流程命令：

- **`/review`**：代码审查，默认审查当前工作区**未提交的改动**。
- **`/ship`**：提交并推送，默认把**全部本地未提交改动**提交并推送。

命令名必须是 DSH 支持的 ASCII 小写形式，所以实际输入是 `/review` 和 `/ship`；斜杠菜单里的说明使用中文。

## 使用

在任意有会话的输入框中输入 `/`，从菜单选择命令，或在输入框直接输入。菜单行显示中文标题、英文命令名别名和图标，排列方式与内置命令一致：

| 输入 | 行为 |
| --- | --- |
| `/review` | 审查当前工作区未提交的改动 |
| `/review 重点看并发和错误处理` | 同上，并把「重点看并发和错误处理」作为额外关注点 |
| `/ship` | 提交全部未提交改动并推送当前分支 |
| `/ship fix: handle empty diff` | 同上，并把这段文字作为提交说明的补充 |

`/review` 只读：要求 Agent 不修改文件、不提交、不推送。  
`/ship` 默认包含未跟踪文件（不包含被 `.gitignore` 忽略的文件），不 amend、不 rebase、不使用 `--no-verify`；如果发现明显的密钥、凭据、个人隐私数据或不应提交的大型生成物，Agent 会先停下来询问。

如果发送命令时 Agent 正在执行任务（包括等待审批或回答），命令会**排队**，不会打断、转向或取消当前任务；等当前任务结束后再按发送顺序执行。此时命令结果是「已排队」提示。Agent 空闲时发送则立即开始，结果提示「已发起」。

## 工作方式

插件由 Host 和 Client 两半组成：

1. **Host**：通过 `ctx.commands.register()` 注册两个全局斜杠命令。
2. **Client**：给斜杠菜单里 `/review` 和 `/ship` 两行补上中文标题、英文命令名别名和线性图标，排列方式与内置命令一致；只装饰菜单候选行，不改变命令执行。
3. 命令处理器不直接执行 git，而是构造一条普通用户消息，通过 `agent.followup()` 排入当前会话 Agent 的下一轮队列。`followup()` 写入 `next-turn`，所以 Agent 正在执行任务时会等当前任务结束后再执行；不会像 `agent.steer()` 那样把消息插进当前步骤、改变正在进行的任务。
4. Agent 使用它已有的 bash / git 工具、权限策略和 sandbox 完成审查或提交。
5. 斜杠命令行和命令结果留在 UI 命令平面，不进入模型历史；只有生成的提示词作为普通用户消息进入会话。

因此：

- `/ship` 不会绕过 DSH 的工具审批、权限或 sandbox。
- 命令结果只是「已发起」或「已排队」的即时反馈，真正的提交哈希、推送结果会出现在 Agent 的回复里。
- 当前工作区不是 git 仓库、没有 upstream、或 Agent 没有可用 git 工具时，Agent 会在回复里说明原因。

## 安装

推荐用自带脚本安装到 `web` 与 `desktop` 两个 profile：

```sh
node scripts/install.mjs
node scripts/install.mjs --check
node scripts/install.mjs --uninstall
```

安装/升级后**完全退出并重新打开 DSH**。Desktop profile 由 Electron 独占管理，不要在应用运行时用 `dsh plugin --profile desktop` 写入。

- 仅 Web：`dsh plugin --profile web add link:<插件绝对路径>`
- 仅 Desktop：应用内插件管理，或完全退出应用后运行 `node scripts/install.mjs --profile desktop`
- 手动安装、`DSH_HOME`、移动目录后的重建、常见问题：见 [INSTALL.md](INSTALL.md)

## 兼容性

| 项目 | 说明 |
| --- | --- |
| DSH | 实测 `0.2.1-rc.5`、`0.4.0-rc.1`（Desktop）；`engines.dsh: ^0.2.1-rc.5 \|\| ^0.3.0-rc.2 \|\| ^0.4.0-rc.1`（保留 0.2.1-rc.5 起的 0.2.x，覆盖 0.3.x 与 0.4.x） |
| Node | `>=20` |
| 命令接口 | Host `ctx.commands`（0.2.1-rc.5 至 0.4.0-rc.1 核对 `register` / `handler` / `agent.followup` 仍在） |
| 客户端 | 依赖 Profile 中已启用的 `dsh-client-ui-commands` / 会话斜杠菜单；Client 半区只补菜单行展示（标题/别名/图标），Web 与 Desktop 共用。0.4.0-rc.1 仍保留 `commandUi.candidates`，但它是内部方法，不是公开契约 |
| 依赖 | 无第三方运行时依赖 |

## 验证状态

本次完成：

- `node --test`：19 个用例全部通过（Host 命令注册、两个提示词、参数透传、忙碌时排队且不 steer、排队顺序、空闲时立即执行、Agent 缺失/异常、重复命令、manifest / patch / locale / icon、安装脚本；Client 行标题/别名/图标补全、已有 face 保留、图标尺寸、清理恢复）。
- `node --check index.js`、`node --check client.js`、`node --check scripts/install.mjs`。
- 安装到当前 Desktop profile 后，插件行已激活；本轮在 DSH `0.4.0-rc.1` 复核：`include:dev-commands` 为 active，Host `ctx.commands` 的注册/调用签名与安装包源码一致，Client 包装的 `commandUi.candidates` 方法在 0.4 的 `CommandUiRuntime` 上仍存在。

**未完成**：本轮没有在真实 DSH 窗口里输入 `/` 并从菜单选择执行，因此斜杠菜单的标题/图标视觉和端到端行为未验收；「忙碌时排队」也只在单元测试和 DSH 运行时代码路径（`followup()` 写入 `next-turn`，当前 turn 结束后再领取）中核对，未在真实 GUI 里制造忙碌任务复验。Client 菜单行补全是单元测试覆盖的；请在刷新或重启 DSH 后按上方「使用」表格手动确认。如果菜单里没有命令或图标，检查 DevTools 控制台是否有插件加载错误，并确认 `dsh-client-ui-commands` 已启用。

## 开发

```sh
node --test
node --check index.js
node --check scripts/install.mjs
```

- `index.js`：Host 命令注册、提示词构造、消息提交和错误处理。
- `client.js`：Client 半区，为 `/review` 和 `/ship` 菜单行补齐中文标题、命令名别名和图标。
- `cordis.patch.yml`：把 `dev-commands` 这一行插入 Host loader。
- `locale/*.json`：插件管理器中的标题/描述。
- `scripts/install.mjs`：双端安装 / 检查 / 卸载。
- `test/index.test.mjs`：不依赖真实 Agent 或浏览器的单元测试。

## 已知限制

- 命令名只支持 DSH 规定的小写 ASCII 名称，不能直接注册 `/代码审查` 或 `/提交并推送`；菜单标题和说明使用中文。
- 菜单行补全（标题、别名、图标）通过包装 Client 的 `commandUi.candidates` 候选行实现，因为第三方 Host 命令没有官方 row-face 注册入口。DSH 若更换这个内部方法，标题/图标可能不再显示，但命令本身仍可用；届时可移除 Client 半区，只保留 Host 命令。
- 如果其他插件已经注册了同名 `/review` 或 `/ship`，本插件会记录警告并跳过冲突的那个命令，另一个仍会注册。
- `/ship` 是「交给 Agent 执行」而不是 Host 直接执行 git；实际是否提交/推送取决于 Agent 的工具、权限和审批结果。
- 命令不会自动创建 Session；请在已有会话的输入框中使用。
- 这是一个面向现有工作流的快捷入口，不替代 review、测试或人工确认。

## 隐私

插件不发起网络请求、不读取文件、不写 `localStorage`、不收集遥测。命令生成的提示词会作为普通用户消息进入当前会话；git 操作完全由 Agent 在本机执行。

## 卸载

```sh
node scripts/install.mjs --uninstall
```

然后完全退出并重新打开 DSH。

## License

MIT
