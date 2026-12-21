# QQ 桥验证说明

## 单元测试

```bash
node --test test/format.test.mjs test/bridge.test.mjs test/gateway.test.mjs
```

覆盖：文本分片、助手内容提取、菜单状态机、工作区/会话选择、新建会话、prompt、回复转发、私聊/群聊路由、白名单、审批 `/y` `/n`、QQ 网关 Hello/Identify/Resume/心跳/断线、Token 缓存与 401 刷新、Markdown 发送、键盘按钮、审批允许/拒绝按钮、自动菜单/指令面板、斜杠中文快捷指令、会话状态行、最近消息回放、`/status` 当前目录/分支与图标、实例锁与纯文本降级。

## 本地模拟 QQ 端到端

不依赖真实 QQ 凭证，用本地 mock 网关验证“插件 → 真实 DSH 服务 → prompt → 回复 → QQ 回复接口”：

```bash
# 1. 启动 mock 网关（需要 DSH 自带的 ws）
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/mock-qq-server.mjs

# 2. 在 profile 补丁里给 qq-bridge 填 mock 配置：
#    apiBase/tokenUrl = http://127.0.0.1:18123
#    wsUrl            = ws://127.0.0.1:18123/websocket
#    appId/clientSecret 任意非空值
```

`MOCK_QQ_SCENARIO=group` 可切换到群聊 @ 场景：

```bash
MOCK_QQ_SCENARIO=group ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/mock-qq-server.mjs
```

已验证：

- 私聊：工作区菜单 → 会话列表 → 进入现有会话 → `/status` → `/end` → 新建会话 → prompt → `🤖 连接成功。` 被动回复（`msg_seq` 递增）；
- 群聊：`GROUP_AT_MESSAGE_CREATE` → 群里选择工作区、列出会话、返回工作区，回复走 `/v2/groups/{group_openid}/messages`；
- 107 个单元测试全部通过。

运行 mock 后会生成 `test/mock-report.json`（已加入 `.gitignore`，不提交）。

## 真实 QQ 验证

已在真实机器人上验证：AccessToken + WebSocket `READY`、私聊 `/whoami`、私聊菜单/新会话/助手回复、群聊 @ 菜单/新会话/助手回复。真实凭证和 OpenID 只保存在 DSH profile 配置中，不进入本仓库。主动群消息因平台权限被拒绝（`40034105`），插件对话使用被动回复。
