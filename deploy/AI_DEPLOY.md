# 新环境一键部署（给 AI 的提示词）

把下面这段直接发给新环境里的 DSH Agent。Agent 需要有 `plugin_manager`、`cordis_inspect_query` 和文件编辑工具。

---

请在这台机器上部署 DSH QQ 桥插件：

1. 安装插件包（二选一）：
   - 从 GitHub 安装：`plugin_manager` → `action: install_bundle` → `target: "git@github.com:liuqianhong6007/dsh-qq-bridge.git"`
   - 或使用本地目录：`target: "/该机器上的/dsh-qq-bridge 绝对路径"`
   如果仓库是私有的，先确认这台机器有 GitHub SSH/HTTPS 访问权限。没有 `plugin_manager` 工具时，改用 **Plugins → Add plugin** 选择本地目录；不要手工改 profile 的 package.json。
2. 安装完成后运行 `plugin_manager` → `action: list_bundles`，确认 `@local/dsh-qq-bridge` 已启用、行 `qq-bridge` 存在，且插件状态为 `active`。
3. 向我询问以下配置，然后写入当前 profile 的 `cordis.patch.yml`（先备份原文件，权限设为 600）：
   - QQ 开放平台的数字 `AppID` 和 `AppSecret`
   - 这台机器上的工作区根目录 `workspaceRoot`（绝对路径）
   - 是否先用空白名单启动以便 `/whoami` 获取 OpenID
   配置模板见仓库的 `deploy/cordis.patch.example.yml`，必须完整覆盖 `qq-bridge` 行的 `config`。
4. 重启 DSH（Desktop 退出重开；CLI/Web 重启对应 `dsh --profile <profile>`），让插件连接 QQ 网关。
5. 验证：
   - `plugin_manager` 列出 `qq-bridge` 为 `active`
   - 用 `scripts/check-gateway.mjs` 或真实 QQ 私聊 `/whoami` 验证网关和收发
   - 拿到 `user_openid` 和群 `group_openid` 后填回白名单，再次重载
6. 不要提交或打印 `AppSecret`；不要在两个环境同时运行同一个 QQ 机器人（会争抢同一网关会话）。插件有按 AppID 的本机锁，能阻止同一台机器重复启动，但**不跨机器**；根办法是每个环境使用不同的机器人，或者把 `lockDir` 指向共享目录（不作为强保证）。

---

## 前置条件

- 已安装 DeepSeek Harness，并知道 profile 名（Desktop 通常是 `desktop`）。
- 已在 [QQ 开放平台](https://q.qq.com/) 创建机器人，拿到 AppID / AppSecret，并开通私聊、群聊 @ 消息权限。
- 新环境能访问 `bots.qq.com` 与 `api.bot.qq.com`。
- 插件是纯 Host bundle，无 npm 依赖、无构建步骤。

## 为什么用 `plugin_manager`

`plugin_manager` 的 `install_bundle` 会完成包安装和 bundle 选择；不要手工改 profile 的 `package.json` 或直接执行 pnpm。配置改完后重启一次最稳妥。

## 验证清单

- `plugin_manager list_plugins` 中 `include:qq-bridge` 为 `active`
- `cordis_inspect_query` `Config.listConfigs` 能返回 `packageDir`
- QQ 私聊 `/whoami` 能收到 OpenID
- 群聊 `@机器人 /whoami` 能收到群 OpenID
- `/workspace` 能列出工作区，工作区菜单带按钮
- 审批测试：让会话执行工作区外的写操作，QQ 收到 `🔐` 和「允许/拒绝」按钮

## 已知限制

- 绑定是内存态，DSH 重启后需要重新 `/workspace` 选会话。
- 同一机器人不建议多环境同时在线。
- 真实凭证只放在 profile 补丁或环境变量中，不要提交到仓库。
