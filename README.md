# QQ 桥（DSH 插件）

通过 **QQ 官方机器人开放平台**（QQ Bot v2 / WebSocket）把 DSH 的工作区、会话和对话接到 QQ：

- 在 QQ 私聊或群里 `@机器人`，用编号菜单选择工作区；
- 再选择该工作区下的现有会话，或新建会话；
- 之后在 QQ 里发的文字会进入该 DSH 会话，助手的回复会转发回 QQ；
- 助手回复过长时会分多条发送，超过 5 段后在最后一条提供「继续」按钮，也可以回复 `/more` 继续；
- DSH 输出中的图片/文件或本地 Markdown 文件链接会整理成附件列表：每项同时显示描述和文件名，点击 `/attach <序号>` 后才发送到 QQ；
- 工具授权提示会同时出现在 QQ 和 DSH GUI；任一侧处理都会同步关闭另一侧。QQ 里回复 `/y`（允许一次）或 `/n`（拒绝）。

插件使用 Host 的 `sessionController`、`modelController`、`fileUploads` 和 `workspaceRegistry` 服务，不修改 DSH 的会话日志格式。

## 代码结构

```text
index.js              # 插件入口：inject / apply / 实例锁
lib/qq-bridge.js      # QQBridge 核心：QQ 收发、消息闭环、菜单同步
lib/config.js         # 配置归一化与菜单/指令面板常量
lib/qq-gateway.js     # QQ 开放平台 WebSocket 与 HTTP 客户端
lib/history.js        # 最近历史、历史分页、更早历史
lib/sessions.js       # 会话选择与新建
lib/forks.js          # 分叉节点列表与分叉会话
lib/workspaces.js     # 工作区、目录浏览器与会话列表
lib/models.js         # 模型目录与思考等级
lib/changes.js        # git 状态、变更树与 diff
lib/questions.js      # ask_user_question QQ 交互
lib/attachments.js    # QQ 图片/文件附件收发
lib/approvals.js      # 审批交互
lib/permissions.js    # 权限预设
lib/format.js         # 文本分片、消息提取与时间格式化
lib/diff.js           # diff 格式化与分页纯函数
lib/utils.js          # 通用纯函数
```

各功能模块通过 mixin 方式挂到 `QQBridge` 原型上，入口仍然只导出 `inject`、`apply` 以及测试需要的辅助常量。

## 安装

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，记录 **AppID** 和 **ClientSecret**。
2. 在机器人后台开通消息权限：私聊消息、群聊 @ 消息；事件接收方式选择 WebSocket（本插件会主动连接网关，不需要填 Webhook）。
3. 在 DSH 中安装本目录：**插件** → **添加插件** → 选择 `dsh-qq-bridge` 目录。
4. 在 DSH 的个人 profile 补丁（macOS 为 `~/.dsh/profiles/<profile>/cordis.patch.yml`）里按下面的示例覆盖 `qq-bridge` 行并填入凭证，然后重载插件或重启 DSH。
5. 用你的 QQ 私聊机器人，发送 `/whoami`，把返回的 OpenID 填进 `allowedOpenids`（群聊则把群 OpenID 填进 `allowedGroupOpenids`），再次重载。
6. 发送 `/workspace` 开始选择工作区与会话。

### 连通性自检（可选）

不经过 DSH 插件，直接验证凭证与网关：

```bash
node scripts/check-gateway.mjs <AppID> <ClientSecret>
```

脚本会打印 token 获取、WebSocket 连接和 READY；随后 10 秒内给机器人发消息还会打印收到的事件。也可以设置 `QQ_APP_ID`、`QQ_CLIENT_SECRET`、`QQ_ENV=sandbox` 环境变量。

### 配置示例

```yaml
- id: qq-bridge
  name: '@local/dsh-qq-bridge'
  config:
    appId: '你的 AppID'
    clientSecret: '你的 ClientSecret'
    environment: production        # 或 sandbox
    allowedOpenids:
      - '你的 user openid'
    allowedGroupOpenids: []
    agentPreset: ''                # 可选，如 standard / ptc
    maxReplyChars: 2000
    maxAttachmentBytes: 20971520   # 单个 QQ 附件上限（字节），默认 20 MB
    approvalTimeoutMs: 600000
    autoApprove: false
    allowActiveMessages: true
    buttons: true                 # 工作区/会话菜单附带指令按钮，失败降级纯文本
    menus: true                   # 总开关：自动配置 QQ 菜单/面板
    bottomMenu: true              # 单聊底部自定义菜单（会话 / 变更 / 状态 / 解绑）
    commandPanel: true            # 指令面板 + 输入 / 快捷指令 + 群聊面板
    workspaceCreate: true         # 允许在私聊里用 /newworkspace 创建工作区
    workspaceRoot: '~/projects'   # /newworkspace <名称> 的默认父目录
    instanceLock: true            # 同机单实例锁（按 AppID 加锁）
    lockDir: ''                   # 锁目录，留空为 ~/.dsh/qq-bridge-locks
    instanceId: ''                # 实例标识，留空为 host:pid
    historyMessages: 4            # 选中会话时只展示最近 4 条消息
    historyInGroup: false         # 群聊默认不展示历史，避免泄露上下文
    statusLine: true              # 仅助手回复开头显示当前工作区/会话
    modelInStatus: true           # 状态行附带当前模型
    diffColors: true              # /change 用 diff 代码块（+ 绿 / - 红）
    persistBindings: true         # 持久化 QQ ↔ DSH 会话绑定
    stateFile: ''                 # 留空使用 ~/.dsh/qq-bridge-state-<appId>.json
    verboseTools: false
```

也可以用 `clientSecretEnv: QQ_BOT_CLIENT_SECRET` 代替 `clientSecret`，让插件从进程环境变量读取密钥。注意：写进 YAML 的密钥是明文，请限制该文件的访问权限。

> 本仓库不包含任何真实凭证；AppID/ClientSecret 只应写在 DSH profile 的 `cordis.patch.yml` 中，不要提交到 Git。

- 两个白名单都为空时，任何能给机器人发消息的人都能使用，仅适合首次调试；建议至少填写 `allowedOpenids`。
- 只填写 `allowedOpenids` 时，群聊默认不被允许；要允许群聊，请填写 `allowedGroupOpenids`。
- `agentPreset` 用于通过 QQ 新建会话时指定 agent preset；留空使用 DSH 默认值。
- `environment: sandbox` 会改用沙箱 API 与网关地址。
- `buttons: true`（默认）会给工作区/会话菜单挂载 QQ 指令按钮（按钮点击等于发送对应序号或命令）；需要 Markdown 通道，平台不支持时自动退回纯文本菜单。按钮使用指令按钮，不依赖 `INTERACTION_CREATE` 回调。条目按钮每行 2 个并带与菜单一致的序号，底部单独一行放“新建 / 返回 / 刷新”等操作。
- `menus: true`（默认）会在连接成功后自动创建/更新单聊底部自定义菜单，以及单聊/群聊指令面板；已存在且内容一致时跳过创建，平台不支持时只记录警告，不影响正常聊天。
- `bottomMenu` 控制单聊底部自定义菜单，放最常用的「会话 / 变更 / 状态 / 解绑」；`commandPanel` 控制指令面板（它也是输入 `/` 时快捷指令和群聊面板的数据源），C2C 与群聊的指令面板名称使用英文命令：workspace/session/newsession/fork/newworkspace/status/change/jobs/model/thinking/permission/help/unbind，描述用中文。工作区菜单的键盘不再放“新建工作区”，统一走面板快捷指令或 `/newworkspace`；退出会话也在面板里，或直接 `/unbind`。
- `workspaceCreate` 控制私聊里的 `/newworkspace`：不带参数时打开**目录浏览器**；只写名称时在 `workspaceRoot` 下创建；写绝对路径时必须位于 `workspaceRoot` 之内（含符号链接逃逸检查），否则拒绝。目录不存在时会递归创建，然后在 DSH 中注册并进入该工作区；群聊中被拒绝。`workspaceRoot` 支持 `~/...`，留空时默认 `~/projects`。
- `instanceLock: true`（默认）会按 AppID 在 `lockDir`（默认 `~/.dsh/qq-bridge-locks`）下加本机锁，同一台机器重复启动同一个机器人会拒绝连接，死进程的锁会自动清理。它**不跨机器协调**；跨环境请为每个环境使用不同的机器人，或把 `lockDir` 指向共享文件系统（共享盘/同步盘不作为强保证）。
- `historyMessages`（默认 4）会在选中现有会话时只读取最近 4 条 user/assistant 消息；不返回会话开头；只保留每轮最后一条助手回复；最新一条还没有助手回复的用户消息不会回放，已回答的用户提问都会保留；过滤插件命令、`<system-reminder>` 和 `Time sampled...` 等运行时上下文行；历史消息不截断，始终按 Markdown 渲染；`/history` 会重新读取会话，所以未回答的提问在被回答后会出现；历史页会先用满 5 条被动回复（约 `5 × maxReplyChars`），超过后才出现下一页（也可用历史消息底部的上一页/下一页按钮）；有更早记录时会出现「更早」按钮，每次继续向前读取 `historyMessages` 条消息，加载后可用「较新」回到最新；分页按消息边界切分，首页带 `👤 你` / `🤖 DSH` 标签，后续页不再重复这些标签；`historyInGroup` 默认 `false`，群聊不展示历史，避免把私聊上下文发到群里。进入或新建会话时的第一条提示会显示当前模型、思考等级和权限预设；同时显示当前所在目录，以及该目录的 git 分支（如果有的话）。目录优先取会话的工作目录，其次取工作区目录；非 git 仓库或处于分离 HEAD 时不显示分支。
- `statusLine: true`（默认）只会让**助手回复**以 `📍 当前会话：工作区 / 会话` 开头；`modelInStatus: true` 会在后面追加 `· 模型：...`。未绑定时显示 `📍 当前未绑定会话`，会话标题/模型更新后自动跟随。菜单、确认和审批提示不带这一行。两者都可关闭。

## 新环境部署

- 给新环境 DSH Agent 的完整提示词：[deploy/AI_DEPLOY.md](deploy/AI_DEPLOY.md)
- 可直接复制的 profile 配置模板：[deploy/cordis.patch.example.yml](deploy/cordis.patch.example.yml)

推荐流程：`plugin_manager install_bundle`（Git 或本地目录）→ 写入配置 → 重启 DSH → QQ `/whoami` → 填白名单。不要手工改 profile 的 `package.json`，也不要同时用同一个 QQ 机器人在两个环境运行。

## 命令

| 命令 | 作用 |
| --- | --- |
| `/workspace`（工作区） | 列出可点击的工作区列表；也可用 `/workspace 名称/路径/ID` 直接切换 |
| `/cursession`（当前会话） | 列出当前工作区会话，每页 10 个，可翻页；会话名可点击预填 `/use 会话ID` |
| `/session`（会话） | 先选择工作区，再分页查看该工作区的会话 |
| `/newsession`（新建会话） | 先选择工作区再新建会话；也支持 `/newsession <工作区名称/路径/ID>` |
| `/fork`（分叉） | 列出当前会话已完成的轮次节点（最新在前，每页 10 个），每个节点显示轮次、提问与最终回复摘要；点击节点或发送 `/fork <序号>` 后调用 DSH 的 `sessionController.fork` 在该节点分叉出一个独立的新会话并直接进入，子会话标题沿用桌面端规则递增（如 `标题 (1)`）；`/fork next` / `/fork prev` 翻页，切换会话后节点缓存失效 |
| `/newworkspace`（新建工作区） | 打开可点击的目录浏览器（仅私聊）：点击目录进入，`u` 上一级，`s` 选择当前目录，`n` 新建子目录，`x` 取消 |
| `/newworkspace <名称>` | 在 `workspaceRoot` 下新建并进入工作区（目录不存在时自动创建，仅私聊） |
| `/newworkspace <根目录内绝对路径>` | 在 `workspaceRoot` 之内的指定路径新建并进入工作区 |
| `/use`（进入） | `/use <会话ID>`，进入指定会话 |
| `/status`（状态） | 查看当前工作区、会话、运行状态、模型、当前权限预设，以及当前所在目录和 git 分支（非 git 目录或分离 HEAD 时不显示分支）；各行带图标；工作区、会话、运行中状态、模型、思考等级、当前分支、权限预设均可点击预填对应指令；有后台任务时显示任务数量并可点击 `/jobs` |
| `/history` | 每次重新读取当前会话并分页查看最近历史；也支持 `/history next/prev/older` |
| `/jobs`（后台任务） | 查看当前会话的后台任务列表；点击任务查看状态、进度、输出和停止入口，也可用 `/jobs stop <任务ID>` 停止任务 |
| `/change`（变更） | 以可点击文件树展示当前工作区的 git 变更；点击文件名预填 `/diff <路径>`，再点发送查看该文件的 diff；长 diff 会分页，页面底部有「上一页 / 下一页 / 返回」按钮，也可回复 n/p/b；文件树用 Markdown 嵌套列表；QQ 文本消息不渲染字体颜色（实测 LaTeX `\color`、HTML `<font>` 都无效），但 Markdown 的 `diff` 代码块在客户端会渲染成代码卡片，`+` 行绿色、`-` 行红色；去掉 diff 文件头，按 hunk 分节，上下文用 `-U2` 减少噪音；根目录不是仓库时递归识别子仓库（含软链接），只有一个直接展示，多个提供可点击的仓库选择器；未跟踪目录如果本身是 git 仓库，会在树里标为 `(git 仓库)`，选中后进入该仓库查看变更，按 `b` 可回到上一级仓库；也可用 `/change <子目录>` 指定 |
| `/model`（模型） | 查看并切换当前会话模型；模型列表可点击预填，也支持 `/model provider/model`（或模型名） |
| `/thinking`（思考等级） | 查看当前模型支持的思考等级并切换，例如 `/thinking high` |
| `/permission`（权限预设） | 查看当前权限预设并切换，例如 `/permission workspace-write` |
| `/stop`（停止） | 请求停止当前回合 |
| `/unbind`（解绑） | 解除 QQ 侧的会话绑定并清空当前工作区/变更上下文，不结束 DSH 会话 |
| `/whoami`（我是谁） | 查看自己的 OpenID / 群 OpenID |
| `/help`（帮助） | 命令帮助 |
| `/y`、`/n` | 允许一次 / 拒绝待审批的工具调用 |

面板/快捷指令的标签是中文，命令提示写成 `/command（中文）`，两者可对照；面板描述里也带英文命令。命令只接受英文，中文命令别名（如 `/帮助`、`/状态`、`/工作区`、`/退出会话`）不再识别。

QQ ↔ DSH 会话绑定会持久化到 stateFile（权限 600），重启后自动恢复；已归档或不存在的会话会被丢弃。

会话列表的更新时间会显示为「5分钟」「2小时」「3天」「1个月」这类相对时间。底部菜单/面板的「会话」先让用户选择工作区，再分页展示该工作区的会话（每页 10 个）；会话名渲染成可点击的 `qqbot-cmd-input`，点击后预填 `/use 会话ID`。

菜单状态下直接回复序号即可：工作区菜单回复序号进入工作区；底部菜单/面板的「会话」先选择工作区，再列出该工作区中未归档的普通会话（归档/子智能体会话不显示）；`/cursession` 直接列当前工作区；工作区命令为 `/workspace`，`0` 新建会话，`b` 返回工作区列表。

## 工作原理与数据流

- 插件从 `https://bots.qq.com/app/getAppAccessToken` 获取 AccessToken（约 2 小时有效，提前刷新）。
- 连接 `wss://api.bot.qq.com/websocket/`，订阅 `GROUP_AND_C2C_EVENT`（`1 << 25`），处理后自动心跳与断线 Resume。
- 未识别的 `/` 开头命令不会发送到会话，只提示「未知命令」；菜单/问题按钮的裸数据（如 `b`、`x`、`skip`、`next`、`0`）在菜单结束后也不会再发给模型，避免旧按钮被当成对话。
- 收到的 QQ 消息通过 `sessionController.prompt` 进入所选 DSH 会话；助手在 `turn/end` 时的文本通过 QQ 消息接口回传。
- 工具审批通过 `approval/request` 事件同时转发到 QQ 和 DSH GUI，等待任一侧回复；超时按“不可用”处理（工具被拒绝）。
- **数据会发送到腾讯 QQ 平台**：你在 QQ 中输入的内容会进入 DSH 会话，DSH 的助手回复会发回 QQ。请按自己的数据敏感度使用。

## 已知限制

- QQ 平台对**每条用户消息最多允许 5 条被动回复**；群聊被动窗口 5 分钟、私聊 60 分钟。超出窗口或次数后插件会尝试主动消息，而主动消息有严格配额（例如单聊每用户每月 4 条），可能发送失败。长时间任务可能因此丢失最终回复；可发送任意消息再触发。
- 支持 QQ 入站图片/文件附件：下载后通过 `fileUploads` 上传，并随 prompt 发送给当前会话；单文件上限由 `maxAttachmentBytes` 控制（默认 20 MB）。支持 `ask_user_question`：模型提问会转发到 QQ，多个问题按顺序逐个提问；选项序号渲染为可点击的 `qqbot-cmd-input`，点击序号预填后可发送；也可直接回复选项文字或自定义文字；多选题用逗号分隔；「上一题 / 跳过 / 取消」使用按钮；取消会以「用户取消了本次提问」的自定义回答结束整批，避免工具报错导致模型再次重问。若 DSH 界面同时回答，以先提交完整答案的一方为准；plan-review 等带 intent 的卡片交给 DSH 界面。DSH 的问答是整批请求，桌面与 QQ 之间无法同步到第几题的中间状态。DSH 消息中的 `image` / `file` 内容块以及助手回复里的本地 Markdown 文件/图片链接不会自动发送：本地路径会从正文移除，并整理成可点击的附件列表，每项同时显示描述和文件名（例如 `📎 下载报告（report.png）`）；点击 `/attach <序号>` 后才上传并发送对应图片或文件。QQ 直传单文件上限为 5MB；超过 5MB 的文件暂不支持，语音也不支持。
- 群聊中同一个群共用一个绑定会话；群内被允许的成员都能切换会话。
- 只支持官方 QQ 机器人协议；个人 QQ 号通过 NapCat/OneBot 接入不适用。
- 审批请求只转发到已通过 QQ 绑定的会话；插件会先补上 QQ 的 answerer，再调用 `next()` 把请求交给下游 DSH answerer，所以绑定会话的授权提示会在 QQ 和桌面端同时出现。任一侧先处理都会同步关闭另一侧；未绑定/桌面端创建的会话仍完全由桌面端回答。
- 审批提示会附带「✅ 允许一次 / ❌ 拒绝」按钮；点按钮等于发送 `/y` 或 `/n`，手动输入仍然有效。
- 本插件没有自己的图形设置页，配置以 profile 补丁中的 `qq-bridge` 行为准。
