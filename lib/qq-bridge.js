import { promises as fsp } from 'node:fs'
import nodePath from 'node:path'

import {
  chunkText,
  cmdInputTag,
  errorMessage,
  extractText,
  truncate,
  turnEndNotice,
} from './format.js'
import {
  C2C_PASSIVE_WINDOW_MS,
  GROUP_PASSIVE_WINDOW_MS,
  HELP_TEXT,
  MAX_SEND_PARTS,
  PASSIVE_REPLY_LIMIT,
  QQ_MENU_ITEMS,
  QQ_PANEL_ITEMS,
  STALE_CONTROL_TOKENS,
} from './config.js'
import {
  asString,
  escapeCmdInput,
  parseIndex,
  resolveSessionDirectory,
  sameItems,
  sessionLabel,
} from './utils.js'
import { historyMethods } from './history.js'
import { sessionMethods } from './sessions.js'
import { workspaceMethods } from './workspaces.js'
import { forkMethods } from './forks.js'
import { modelMethods } from './models.js'
import { changeMethods } from './changes.js'
import { questionMethods } from './questions.js'
import { attachmentMethods } from './attachments.js'
import { extractLocalFileLinks, extractMediaBlocks } from './attachments.js'
import { approvalMethods } from './approvals.js'
import { permissionMethods } from './permissions.js'
import { jobMethods } from './jobs.js'

class QQBridge {
  constructor(ctx, gateway, options) {
    this.ctx = ctx
    this.gateway = gateway
    this.options = options
    this.chats = new Map()
    this.bindings = new Map()
    this.seen = new Map()
    this.stopped = false
    this.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
    this.menusReady = false
    this.menusSettingUp = false
    this.restoring = false
    this.persistChain = Promise.resolve()
  }

  log(level, message) {
    const logger = this.ctx?.logger
    const fn = logger && typeof logger[level] === 'function' ? logger[level] : logger?.info
    try {
      fn?.call(logger, `[qq-bridge] ${message}`)
    } catch {
      // logging must never break the bridge
    }
  }

  start() {
    this.gateway.start().catch((error) => {
      this.log('error', `gateway start failed: ${errorMessage(error)}`)
    })
    this.restoreBindings().catch((error) => {
      this.log('warn', `restore bindings failed: ${errorMessage(error)}`)
    })
  }

  stop() {
    this.stopped = true
    void this.persistBindings()
    for (const chat of this.chats.values()) {
      const pending = Array.isArray(chat.approvals) ? chat.approvals.slice() : []
      chat.approvals = []
      for (const approval of pending) this.settleApproval(approval, 'cancelled')
    }
    this.bindings.clear()
    return this.gateway.stop()
  }

  persistScope(scope) {
    if (scope?.kind === 'group') return { kind: 'group', groupOpenid: scope.groupOpenid }
    if (scope?.kind === 'user') return { kind: 'user', openid: scope.openid }
    return undefined
  }

  async restoreBindings() {
    if (!this.options.persistBindings) return
    let raw
    try {
      raw = await fsp.readFile(nodePath.resolve(this.options.stateFile), 'utf8')
    } catch {
      return
    }
    let state
    try {
      state = JSON.parse(raw)
    } catch {
      return
    }
    const records = state?.chats
    if (records === null || typeof records !== 'object') return
    let items = []
    try {
      const value = await this.ctx.sessionController.list({}, AbortSignal.timeout(20_000))
      items = Array.isArray(value?.items) ? value.items : []
    } catch {
      return
    }
    const archived = new Set((this.ctx.workspaceRegistry.archivedSessionIds ?? []).map(String))
    this.restoring = true
    try {
      for (const [key, record] of Object.entries(records)) {
        if (record === null || typeof record !== 'object') continue
        const scope = record.scope
        if (scope?.kind !== 'user' && scope?.kind !== 'group') continue
        if (scope.kind === 'user' && typeof scope.openid !== 'string') continue
        if (scope.kind === 'group' && typeof scope.groupOpenid !== 'string') continue
        if (!this.isAllowed(scope)) continue
        const sessionId = String(record.sessionId ?? '')
        if (sessionId.length === 0 || archived.has(sessionId)) continue
        const item = items.find((candidate) => String(candidate.sessionId) === sessionId)
        if (item === undefined || item.origin === 'subagent') continue
        const workspace = record.workspaceId === undefined
          ? this.workspaceForSession(sessionId)
          : this.ctx.workspaceRegistry.get(record.workspaceId)
        if (workspace === undefined) continue
        const chat = this.chat(key, scope)
        chat.workspaceId = workspace.id
        chat.workspaceTitle = workspace.title
        chat.sessionId = sessionId
        chat.sessionTitle = sessionLabel(item)
        chat.model = this.defaultModelSelection()
    chat.reasoningEffort = chat.model?.reasoningEffort
        chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
        this.bindings.set(sessionId, key)
      }
    } finally {
      this.restoring = false
    }
    void this.persistBindings()
  }

  persistBindings() {
    if (!this.options.persistBindings || this.restoring) return Promise.resolve()
    const chats = {}
    for (const chat of this.chats.values()) {
      if (chat.sessionId === undefined) continue
      const scope = this.persistScope(chat.scope)
      if (scope === undefined) continue
      chats[chat.key] = {
        scope,
        workspaceId: chat.workspaceId,
        workspaceTitle: chat.workspaceTitle,
        sessionId: chat.sessionId,
        sessionTitle: chat.sessionTitle,
        updatedAt: Date.now(),
      }
    }
    const file = nodePath.resolve(this.options.stateFile)
    const json = `${JSON.stringify({ version: 1, chats }, null, 2)}\n`
    this.persistChain = this.persistChain.then(async () => {
      await fsp.mkdir(nodePath.dirname(file), { recursive: true })
      const temp = `${file}.tmp-${process.pid}`
      await fsp.writeFile(temp, json, { mode: 0o600 })
      await fsp.rename(temp, file)
      await fsp.chmod(file, 0o600).catch(() => {})
    }).catch((error) => {
      this.log('warn', `persist bindings failed: ${errorMessage(error)}`)
    })
    return this.persistChain
  }

  chat(chatKey, scope) {
    let chat = this.chats.get(chatKey)
    if (chat === undefined) {
      chat = {
        key: chatKey,
        scope,
        workspaceId: undefined,
        workspaceTitle: undefined,
        sessionId: undefined,
        sessionTitle: undefined,
        sessionHighlightId: undefined,
        model: undefined,
        reasoningEffort: undefined,
        modelChoices: [],
        repoChoices: [],
        changeParent: undefined,
        changeFiles: [],
        changeContext: undefined,
        changeArg: '',
        diff: undefined,
        historyState: undefined,
        sessionPageState: undefined,
        userQuestion: undefined,
        menu: { mode: 'idle', workspaceIds: [], sessionIds: [] },
        inbound: undefined,
        sendChain: Promise.resolve(),
        awaiting: undefined,
        buffer: [],
        approvals: [],
        replyContinuation: undefined,
        bufferMedia: [],
        pendingAttachments: [],
      }
      this.chats.set(chatKey, chat)
    }
    return chat
  }

  chatForSession(sessionId) {
    const key = this.bindings.get(String(sessionId))
    if (key === undefined) return undefined
    return this.chats.get(key)
  }

  bindSession(chat, sessionId, title) {
    this.cancelUserQuestion(chat)
    if (chat.sessionId !== undefined) this.bindings.delete(String(chat.sessionId))
    chat.sessionId = String(sessionId)
    chat.sessionTitle = title
    chat.sessionHighlightId = undefined
    chat.replyContinuation = undefined
    chat.bufferMedia = []
    chat.pendingAttachments = []
    chat.model = this.defaultModelSelection()
    chat.historyState = undefined
    chat.forkState = undefined
    chat.awaiting = undefined
    chat.buffer = []
    this.bindings.set(chat.sessionId, chat.key)
    void this.persistBindings()
  }

  unbindSession(chat) {
    this.cancelUserQuestion(chat)
    for (const approval of [...(chat.approvals ?? [])]) {
      if (typeof approval.settle === 'function') approval.settle('cancelled')
    }
    chat.approvals = []
    if (chat.sessionId !== undefined) this.bindings.delete(String(chat.sessionId))
    chat.sessionId = undefined
    chat.sessionTitle = undefined
    chat.sessionHighlightId = undefined
    chat.workspaceId = undefined
    chat.workspaceTitle = undefined
    chat.replyContinuation = undefined
    chat.bufferMedia = []
    chat.pendingAttachments = []
    chat.model = undefined
    chat.reasoningEffort = undefined
    chat.modelChoices = []
    chat.repoChoices = []
    chat.changeParent = undefined
    chat.changeFiles = []
    chat.changeContext = undefined
    chat.changeArg = ''
    chat.diff = undefined
    chat.historyState = undefined
    chat.forkState = undefined
    chat.sessionPageState = undefined
    chat.browse = undefined
    chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
    chat.awaiting = undefined
    chat.buffer = []
    void this.persistBindings()
  }

  isAllowed(scope) {
    const users = this.options.allowedOpenids
    const groups = this.options.allowedGroupOpenids
    if (users.length === 0 && groups.length === 0) return true
    if (scope.kind === 'group') return groups.includes(scope.groupOpenid)
    return users.includes(scope.openid)
  }

  onDispatch(type, data) {
    if (this.stopped) return
    if (type !== 'C2C_MESSAGE_CREATE' && type !== 'GROUP_AT_MESSAGE_CREATE') return
    const payload = data && typeof data === 'object' ? data : {}
    const messageId = asString(payload.id)
    if (messageId.length === 0) return
    if (this.seen.has(messageId)) return
    this.seen.set(messageId, Date.now())
    if (this.seen.size > 500) {
      const cutoff = Date.now() - 10 * 60 * 1000
      for (const [id, time] of this.seen) {
        if (time < cutoff) this.seen.delete(id)
      }
    }

    let scope
    let chatKey
    if (type === 'C2C_MESSAGE_CREATE') {
      const openid = asString(payload.author?.user_openid)
      if (openid.length === 0) return
      scope = { kind: 'user', openid }
      chatKey = `c2c:${openid}`
    } else {
      const groupOpenid = asString(payload.group_openid)
      const memberOpenid = asString(payload.author?.member_openid)
      if (groupOpenid.length === 0) return
      scope = { kind: 'group', groupOpenid, memberOpenid }
      chatKey = `group:${groupOpenid}`
    }

    if (!this.isAllowed(scope)) {
      this.log('warn', `rejected unauthorized ${scope.kind} message (${scope.kind === 'group' ? scope.groupOpenid : scope.openid})`)
      if (scope.kind === 'user') {
        void this.gateway.sendText(
          scope,
          `你没有使用权限。\n你的 OpenID：${scope.openid}\n请把它加入插件配置 allowedOpenids 后重试。`,
          { msgId: messageId },
        ).catch(() => {})
      }
      return
    }

    const chat = this.chat(chatKey, scope)
    chat.inbound = {
      msgId: messageId,
      at: Date.now(),
      replies: 0,
      windowMs: scope.kind === 'group' ? GROUP_PASSIVE_WINDOW_MS : C2C_PASSIVE_WINDOW_MS,
    }
    const text = asString(payload.content)
    const rawAttachments = Array.isArray(payload.attachments)
      ? payload.attachments
      : payload.attachment === undefined ? [] : [payload.attachment]
    const attachments = rawAttachments
      .map((item) => ({
        url: asString(item?.url),
        contentType: asString(item?.content_type ?? item?.contentType),
        name: asString(item?.filename ?? item?.name),
        size: Number.isFinite(Number(item?.size)) ? Number(item.size) : undefined,
      }))
      .filter((item) => item.url.length > 0)
    void this.handleMessage(chat, text, attachments)
  }

  async handleMessage(chat, text, attachments = []) {
    try {
      const files = Array.isArray(attachments) ? attachments : []
      if (text.length === 0 && files.length === 0) {
        await this.send(chat, '请发送文字消息。')
        return
      }
      if (text.length > 0 && await this.handleCommand(chat, text)) return
      if (/^[\/／]/.test(text) && chat.menu.mode !== 'question') {
        await this.send(chat, '未知命令，发送 /help 查看可用命令。')
        return
      }

      if (files.length > 0) {
        if (chat.sessionId === undefined) {
          await this.showWorkspaces(chat, '请先选择工作区与会话，再发送附件：')
          return
        }
        await this.prompt(chat, text, files)
        return
      }

      if (chat.menu.mode === 'question') {
        await this.handleUserQuestionAnswer(chat, text)
        return
      }

      if (chat.menu.mode === 'browse') {
        await this.handleBrowse(chat, text)
        return
      }

      if (chat.menu.mode === 'repos') {
        await this.handleRepoMenu(chat, text)
        return
      }

      if (chat.menu.mode === 'diff') {
        await this.handleDiffMenu(chat, text)
        return
      }

      if (chat.menu.mode === 'changes') {
        await this.handleChangesMenu(chat, text)
        return
      }

      if (chat.menu.mode === 'models') {
        await this.handleModelMenu(chat, text)
        return
      }

      if (chat.menu.mode === 'new-session') {
        if (text === 'x' || text === 'X' || text === 'b' || text === 'B') {
          chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
          await this.send(chat, '已取消新建会话。')
          return
        }
        const index = parseIndex(text, chat.menu.workspaceIds.length)
        if (index !== undefined) {
          const workspace = this.ctx.workspaceRegistry.get(chat.menu.workspaceIds[index])
          if (workspace === undefined) {
            await this.send(chat, '该工作区已不存在，请重新 /newsession。')
            return
          }
          await this.createSessionInWorkspace(chat, workspace)
          return
        }
        await this.send(chat, '请选择工作区序号。')
        return
      }

      if (chat.menu.mode === 'workspaces') {
        const index = parseIndex(text, chat.menu.workspaceIds.length)
        if (index !== undefined) {
          await this.selectWorkspace(chat, index)
          return
        }
        await this.send(chat, '请回复工作区序号。')
        return
      }

      if (chat.menu.mode === 'sessions') {
        const state = chat.sessionPageState
        if (text.toLowerCase() === 'next' && state !== undefined) {
          const pages = Math.ceil(state.choices.length / 10)
          if (state.page >= pages - 1) await this.send(chat, '已经是最后一页。')
          else await this.renderWorkspaceSessionsPage(chat, state.page + 1)
          return
        }
        if (text.toLowerCase() === 'prev' && state !== undefined) {
          if (state.page <= 0) await this.send(chat, '已经是第一页。')
          else await this.renderWorkspaceSessionsPage(chat, state.page - 1)
          return
        }
        if (text === '0' || text === 'n' || text === 'N') {
          chat.sessionPageState = undefined
          await this.showNewSessionWorkspaces(chat)
          return
        }
        if (text === 'b' || text === 'B') {
          chat.sessionPageState = undefined
          await this.showWorkspaces(chat)
          return
        }
        const index = parseIndex(text, chat.menu.sessionIds.length)
        if (index !== undefined) {
          await this.selectSession(chat, index)
          return
        }
        await this.send(chat, '请选择会话，或使用下方按钮。')
        return
      }

      if (chat.sessionId === undefined) {
        await this.showWorkspaces(chat, '你好，我是 DSH 的 QQ 桥。请先选择工作区：')
        return
      }

      if (STALE_CONTROL_TOKENS.has(text.trim().toLowerCase())) {
        await this.send(chat, '该按钮已失效。')
        return
      }

      await this.prompt(chat, text)
    } catch (error) {
      this.log('error', `handleMessage failed: ${errorMessage(error)}`)
      await this.send(chat, `处理失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  async handleCommand(chat, raw) {
    const text = raw.trim()
    const lower = text.toLowerCase()
    const firstWord = lower.split(/\s+/)[0]
    const rest = text.slice(firstWord.length).trim()

    if (firstWord === '/help' || lower === 'help') {
      await this.send(chat, HELP_TEXT)
      return true
    }
    if (firstWord === '/workspace' || lower === 'workspace') {
      if (rest.length > 0) await this.selectWorkspaceByRef(chat, rest)
      else await this.showWorkspaces(chat)
      return true
    }
    if (firstWord === '/whoami' || lower === 'whoami') {
      const who = chat.scope.kind === 'group'
        ? `群 OpenID：${chat.scope.groupOpenid}\n你的群成员 OpenID：${chat.scope.memberOpenid ?? '(未知)'}`
        : `你的 OpenID：${chat.scope.openid}`
      await this.send(chat, who)
      return true
    }
    if (firstWord === '/jobs' || lower === 'jobs') {
      await this.runJobsCommand(chat, rest)
      return true
    }
    if (firstWord === '/history' || lower === 'history') {
      await this.handleHistory(chat, rest.trim())
      return true
    }
    if (firstWord === '/session' || lower === 'session') {
      await this.showWorkspaces(chat, '选择工作区查看会话：')
      return true
    }
    if (firstWord === '/cursession' || lower === 'cursession') {
      if (chat.workspaceId === undefined) await this.showWorkspaces(chat)
      else await this.showSessions(chat)
      return true
    }
    if (firstWord === '/newsession' || lower === 'newsession') {
      if (rest.length > 0) await this.createSessionByWorkspaceRef(chat, rest)
      else await this.showNewSessionWorkspaces(chat)
      return true
    }
    if (firstWord === '/fork' || lower === 'fork') {
      await this.handleFork(chat, rest)
      return true
    }
    if (firstWord === '/newworkspace' || firstWord === '/addworkspace') {
      await this.createWorkspace(chat, rest)
      return true
    }
    if (firstWord === '/browse') {
      await this.browseDirectory(chat, rest)
      return true
    }
    if (firstWord === '/use' || firstWord === '/resume') {
      const ref = rest.trim()
      if (ref.length === 0) {
        await this.send(chat, '用法：/use <会话ID>（先用 /cursession 或 /session 查看）')
      } else {
        await this.selectSessionByRef(chat, ref)
      }
      return true
    }
    if (firstWord === '/status' || lower === 'status') {
      await this.showStatus(chat)
      return true
    }
    if (firstWord === '/diff' && rest.trim().length > 0) {
      await this.showFileDiffByRef(chat, rest)
      return true
    }
    if (firstWord === '/change' || firstWord === '/diff' || lower === 'change' || lower === 'diff') {
      await this.showChanges(chat, rest)
      return true
    }
    if (firstWord === '/thinking' || lower === 'thinking') {
      if (rest.length > 0) await this.setReasoning(chat, rest)
      else await this.showReasoning(chat)
      return true
    }
    if (firstWord === '/model' || firstWord === '/models' || lower === 'model' || lower === 'models') {
      if (rest.length > 0) await this.selectModelByRef(chat, rest)
      else await this.showModels(chat)
      return true
    }
    if (firstWord === '/attach' || lower === 'attach') {
      await this.sendPendingAttachment(chat, rest)
      return true
    }
    if (firstWord === '/more' || lower === 'more') {
      await this.moreReply(chat)
      return true
    }
    if (firstWord === '/permission' || lower === 'permission') {
      if (rest.length > 0) await this.setPermissionMode(chat, rest)
      else await this.showPermissionMode(chat)
      return true
    }
    if (firstWord === '/stop' || lower === 'stop') {
      await this.stopTurn(chat)
      return true
    }
    if (firstWord === '/unbind' || lower === 'unbind') {
      this.unbindSession(chat)
      await this.send(chat, '已解除当前会话绑定。')
      return true
    }
    if (firstWord === '/y' || firstWord === '/yes'
      || ((chat.approvals?.length ?? 0) > 0 && lower === 'y')) {
      await this.answerApproval(chat, true)
      return true
    }
    if (firstWord === '/n' || firstWord === '/no'
      || ((chat.approvals?.length ?? 0) > 0 && lower === 'n')) {
      await this.answerApproval(chat, false)
      return true
    }
    return false
  }

  async prompt(chat, text, attachments = []) {
    chat.replyContinuation = undefined
    chat.bufferMedia = []
    chat.pendingAttachments = []
    if (chat.sessionId === undefined) {
      await this.showWorkspaces(chat, '请先选择工作区与会话：')
      return
    }
    const sessionId = chat.sessionId
    const requestId = `qq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    try {
      const content = []
      if (text.trim().length > 0) content.push({ type: 'text', text })
      for (const attachment of attachments) {
        const receiptId = await this.uploadAttachment(sessionId, attachment)
        content.push({ type: 'file', receiptId })
      }
      if (content.length === 0) {
        await this.send(chat, '请发送文字消息。')
        return
      }
      chat.awaiting = { at: Date.now() }
      chat.buffer = []
      await this.ctx.sessionController.prompt(
        {
          requestId,
          sessionId,
          mode: 'queue',
          content,
          clientTimeZone: this.timeZone,
        },
        AbortSignal.timeout(20_000),
      )
      await this.send(
        chat,
        attachments.length > 0
          ? `⏳ 已发送 ${attachments.length} 个附件，正在处理…`
          : '⏳ 已发送，正在处理…',
      )
    } catch (error) {
      chat.awaiting = undefined
      chat.buffer = []
      await this.send(chat, `发送失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  async moreReply(chat) {
    const state = chat.replyContinuation
    if (state === undefined || !Array.isArray(state.parts) || state.parts.length === 0) {
      await this.send(chat, '没有更多内容。')
      return
    }
    await this.send(chat, state.parts.join(''), { markdown: true, continuation: true })
  }

  async showStatus(chat) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    // Use the session list summary for the effective working directory and
    // fall back to the workspace root, matching session entry.
    const sessionId = chat.sessionId
    let found
    try {
      const value = await this.ctx.sessionController.list({}, AbortSignal.timeout(20_000))
      found = (value?.items ?? []).find((item) => String(item.sessionId) === String(sessionId))
    } catch {
      found = undefined
    }
    const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId) ?? this.workspaceForSession(sessionId)
    const directory = resolveSessionDirectory(found, workspace)
    let running = '未知'
    let pending = ''
    try {
      const state = await this.ctx.sessionController.state(
        { sessionId },
        AbortSignal.timeout(10_000),
      )
      running = state?.running === true ? '运行中' : '空闲'
      if (Array.isArray(state?.pendingInput) && state.pendingInput.length > 0) {
        pending = `\n等待输入：${state.pendingInput.join(', ')}`
      }
    } catch {
      // keep "未知"
    }
    const branch = await this.currentBranch(directory)
    const workspaceLabel = `📁 工作区：${chat.workspaceTitle ?? '(未选择)'}`
    const sessionLabel = `💬 会话：${chat.sessionTitle ?? chat.sessionId}`
    const statusLabel = `${running === '运行中' ? '🟢' : running === '空闲' ? '⚪' : '❔'} 状态：${running}`
    const lines = [
      cmdInputTag('/workspace', workspaceLabel),
      cmdInputTag('/cursession', sessionLabel),
      running === '运行中' ? cmdInputTag('/stop', statusLabel) : statusLabel,
      cmdInputTag('/model', `🤖 模型：${chat.model ? `${chat.model.provider} / ${chat.model.model}` : '未知'}`),
      cmdInputTag('/thinking', `🧠 思考等级：${chat.reasoningEffort ?? '(默认)'}`),
    ]
    if (pending.length > 0) lines.push(pending.trim())
    if (directory.length > 0) lines.push(`📂 当前目录：${directory}`)
    if (branch.length > 0) lines.push(cmdInputTag('/change', `🌿 当前分支：${branch}`))
    const jobsLine = await this.statusJobsLine(chat)
    if (jobsLine !== undefined) lines.push(jobsLine)
    const permissionLines = await this.permissionLines(sessionId, found, { clickable: true })
    lines.push(...permissionLines)
    await this.send(chat, lines.join('\n'), { markdown: true })
  }

  async stopTurn(chat) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    try {
      const value = this.ctx.sessionController.cancel({ sessionId: chat.sessionId })
      await this.send(chat, value?.accepted === true ? '⏹ 已请求停止当前回合。' : '停止请求未被接受。')
    } catch (error) {
      await this.send(chat, `停止失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  async onGatewayReady() {
    if (!this.options.menus || this.menusReady || this.menusSettingUp) return
    this.menusSettingUp = true
    try {
      if (this.options.bottomMenu) await this.syncMenu()
      if (this.options.commandPanel) {
        await this.syncPanel('c2c')
        await this.syncPanel('group')
      }
      this.menusReady = true
      this.log('info', 'QQ custom menu and command panels are ready')
    } finally {
      this.menusSettingUp = false
    }
  }

  async syncMenu() {
    let current
    try {
      current = await this.gateway.apiRequest('GET', '/v2/menu')
    } catch (error) {
      this.log('warn', `read QQ menu failed: ${errorMessage(error)}`)
      return
    }
    const existing = Array.isArray(current?.menu?.items) ? current.menu.items : []
    const keyOf = (item) => ({ type: item?.type, name: item?.name, send_message: item?.send_message })
    if (sameItems(existing, QQ_MENU_ITEMS, keyOf)) return
    try {
      await this.gateway.apiRequest('PUT', '/v2/menu', { menu: { items: QQ_MENU_ITEMS } })
    } catch (error) {
      this.log('warn', `update QQ menu failed: ${errorMessage(error)}`)
    }
  }

  async syncPanel(scope) {
    const remark = `dsh-qq-bridge-${scope}`
    let list
    try {
      list = await this.gateway.apiRequest('GET', `/v2/panels?scope=${scope}`)
    } catch (error) {
      this.log('warn', `read QQ ${scope} panel failed: ${errorMessage(error)}`)
      return
    }
    const records = Array.isArray(list?.records) ? list.records : []
    const existing = records.find((record) => record?.panel?.remark === remark)
    const keyOf = (item) => ({ type: item?.type, name: item?.name, desc: item?.desc })
    if (existing === undefined) {
      try {
        await this.gateway.apiRequest('POST', '/v2/panels', {
          scope,
          target_type: 'all',
          panel: { items: QQ_PANEL_ITEMS, remark },
        })
      } catch (error) {
        this.log('warn', `create QQ ${scope} panel failed: ${errorMessage(error)}`)
      }
      return
    }
    if (sameItems(existing?.panel?.items, QQ_PANEL_ITEMS, keyOf)) return
    try {
      await this.gateway.apiRequest('PUT', `/v2/panels/${encodeURIComponent(existing.panel_id)}`, {
        panel: { items: QQ_PANEL_ITEMS, remark },
      })
    } catch (error) {
      this.log('warn', `update QQ ${scope} panel failed: ${errorMessage(error)}`)
    }
  }

  onSessionEvent(session, event) {
    if (this.stopped) return
    const chat = this.chatForSession(session?.id)
    if (chat === undefined) return
    if (event === undefined || typeof event !== 'object') return
    if (event.type === 'request/header') {
      const config = event.data?.header?.config
      if (config?.provider && config?.model) {
        chat.model = { provider: config.provider, model: config.model }
        chat.reasoningEffort = config.reasoningEffort
      }
      return
    }
    if (event.type === 'session/title') {
      const title = asString(event.data?.title)
      if (title.length > 0) {
        chat.sessionTitle = title
        if (chat.sessionId !== undefined) void this.persistBindings()
      }
      return
    }
    if (chat.awaiting === undefined) return

    if (event.type === 'assistant/message') {
      const source = event.data?.message?.source
      if (source?.provider && source?.model) {
        chat.model = { provider: source.provider, model: source.model }
      }
      const content = event.data?.message?.content ?? event.data?.content
      const text = extractText(content).trim()
      if (text.length > 0) chat.buffer.push(text)
      const media = extractMediaBlocks(content)
      if (media.length > 0) chat.bufferMedia.push(...media)
      return
    }
    if (event.type === 'tool/call' && this.options.verboseTools) {
      const name = asString(event.data?.name)
      if (name.length > 0) chat.buffer.push(`🔧 调用工具 ${name}`)
      return
    }
    if (event.type !== 'turn/end') return

    if (chat.awaiting === undefined) return
    chat.awaiting = undefined
    const notice = turnEndNotice(event.data?.reason)
    let text = chat.buffer.join('\n\n').trim()
    chat.buffer = []
    const media = chat.bufferMedia
    chat.bufferMedia = []
    const linked = extractLocalFileLinks(text)
    text = linked.text
    const pending = [
      ...linked.links.map((link) => ({
        type: 'path',
        path: link.path,
        name: nodePath.basename(link.path),
        label: link.label,
      })),
      ...media.map((block) => ({
        type: 'block',
        block,
        name: asString(block.attachment?.name) || (block.type === 'image' ? '图片' : '文件'),
        label: '',
      })),
    ]
    chat.pendingAttachments = pending
    if (pending.length > 0) {
      const lines = ['', `📎 附件（${pending.length}）：`]
      pending.forEach((item, index) => {
        const description = item.label && item.name && item.label !== item.name
          ? `${item.label}（${item.name}）`
          : item.label || item.name
        lines.push(`<qqbot-cmd-input text="/attach ${index + 1}" show="${escapeCmdInput(`📎 ${description}`)}" reference="false"/>`)
      })
      text = text.length > 0 ? `${text}\n${lines.join('\n')}`.trim() : lines.join('\n').trim()
    }
    if (text.length === 0) text = notice || '（本轮结束，没有文本输出）'
    if (text.length > 0 && event.data?.reason?.kind === 'error') {
      text = `${text}\n\n${notice}`
    }
    void this.send(chat, text, { markdown: true, status: true, continuation: true })

  }

  button(id, label, data, style = 1) {
    const text = truncate(label, 14)
    return {
      id,
      render_data: { label: text, visited_label: text, style },
      action: {
        type: 2,
        permission: { type: 2 },
        data,
        enter: true,
        unsupport_tips: `请直接发送 ${data}`,
      },
    }
  }

  keyboard(items, controls = [], options = {}) {
    const numbered = options.numbered !== false
    const itemButtons = items.slice(0, 8).map((item, index) => this.button(
      `i${index}`,
      numbered ? `${index + 1}. ${item.label}` : item.label,
      item.data ?? String(index + 1),
      1,
    ))
    const controlButtons = controls.slice(0, 4).map((control, index) => this.button(
      `c${index}`,
      control.label,
      control.data,
      control.style ?? 0,
    ))
    const rows = []
    for (let index = 0; index < itemButtons.length; index += 2) {
      rows.push({ buttons: itemButtons.slice(index, index + 2) })
    }
    if (controlButtons.length > 0 && rows.length < 5) {
      rows.push({ buttons: controlButtons })
    }
    return { content: { rows: rows.slice(0, 5) } }
  }

  async sendMenu(chat, text, items, controls = [], options = {}) {
    const sendOptions = { markdown: true }
    if (this.options.buttons) sendOptions.keyboard = this.keyboard(items, controls, options)
    await this.send(chat, text, sendOptions)
  }

  statusLine(chat) {
    if (this.options.statusLine === false) return ''
    const workspace = truncate(chat.workspaceTitle ?? '', 24)
    if (chat.sessionId === undefined) return '📍 当前未绑定会话'
    const session = truncate(chat.sessionTitle ?? `会话 ${String(chat.sessionId).slice(-6)}`, 24)
    const model = this.options.modelInStatus && chat.model?.model
      ? ` · **模型：${truncate(chat.model.model, 30)}**`
      : ''
    const reasoning = this.options.modelInStatus && chat.reasoningEffort
      ? ` · **思考：${truncate(chat.reasoningEffort, 20)}**`
      : ''
    return `📍 当前会话：${workspace ? `${workspace} / ` : ''}${session}${model}${reasoning}`
  }

  send(chat, text, options = {}) {
    const status = options.status === true ? this.statusLine(chat) : ''
    const body = status.length > 0 ? `${status}\n\n${text}` : text
    const chain = chat.sendChain
      .then(() => this.deliver(chat, body, options))
      .catch((error) => {
        this.log('error', `send failed: ${errorMessage(error)}`)
      })
    chat.sendChain = chain
    return chain
  }

  async deliver(chat, text, options = {}) {
    const cleaned = String(text ?? '').trim()
    if (cleaned.length === 0) return
    const parts = chunkText(cleaned, this.options.maxReplyChars)
    const count = Math.min(parts.length, MAX_SEND_PARTS)
    const omitted = parts.length - count
    if (options.continuation === true) {
      chat.replyContinuation = omitted > 0 ? { parts: parts.slice(count) } : undefined
    }
    for (let index = 0; index < count; index += 1) {
      let part = parts[index]
      let partOptions = index === count - 1 ? options : { ...options, keyboard: undefined }
      if (index === count - 1 && omitted > 0) {
        if (options.continuation === true) {
          if (this.options.buttons) {
            partOptions = {
              ...partOptions,
              keyboard: this.keyboard([], [{ label: '继续', data: '/more' }]),
            }
          }
        } else {
          part += `\n…（内容较长，已省略 ${omitted} 段）`
        }
      }
      await this.deliverOne(chat, part, partOptions)
    }
  }

  async deliverMedia(chat, fileInfo) {
    const inbound = chat.inbound
    const now = Date.now()
    const canPassive = inbound !== undefined
      && now - inbound.at < inbound.windowMs
      && inbound.replies < PASSIVE_REPLY_LIMIT
    if (canPassive) {
      const sequence = inbound.replies + 1
      inbound.replies += 1
      try {
        await this.gateway.sendMedia(chat.scope, fileInfo, {
          msgId: inbound.msgId,
          msgSeq: sequence,
        })
        return
      } catch (error) {
        this.log('warn', `passive media failed (seq ${sequence}): ${errorMessage(error)}`)
      }
    }
    if (!this.options.allowActiveMessages) {
      this.log('warn', 'dropped media: passive window exhausted and active messages disabled')
      return
    }
    try {
      await this.gateway.sendMedia(chat.scope, fileInfo)
    } catch (error) {
      this.log('error', `active media failed: ${errorMessage(error)}`)
    }
  }

  async deliverOne(chat, text, options = {}) {
    const inbound = chat.inbound
    const now = Date.now()
    const canPassive = inbound !== undefined
      && now - inbound.at < inbound.windowMs
      && inbound.replies < PASSIVE_REPLY_LIMIT
    const wantsMarkdown = options.markdown === true

    if (canPassive) {
      if (wantsMarkdown) {
        const sequence = inbound.replies + 1
        inbound.replies += 1
        try {
          await this.gateway.sendMarkdown(chat.scope, text, {
            msgId: inbound.msgId,
            msgSeq: sequence,
            keyboard: options.keyboard,
          })
          return
        } catch (error) {
          this.log('warn', `passive markdown failed (seq ${sequence}): ${errorMessage(error)}`)
        }
      }
      if (inbound.replies < PASSIVE_REPLY_LIMIT) {
        const sequence = inbound.replies + 1
        inbound.replies += 1
        try {
          await this.gateway.sendText(chat.scope, text, { msgId: inbound.msgId, msgSeq: sequence })
          return
        } catch (error) {
          this.log('warn', `passive reply failed (seq ${sequence}): ${errorMessage(error)}`)
        }
      }
    }

    if (!this.options.allowActiveMessages) {
      this.log('warn', 'dropped a reply: passive window exhausted and active messages disabled')
      return
    }

    if (wantsMarkdown) {
      try {
        await this.gateway.sendMarkdown(chat.scope, text, { keyboard: options.keyboard })
        return
      } catch (error) {
        this.log('warn', `active markdown failed: ${errorMessage(error)}`)
      }
    }
    try {
      await this.gateway.sendText(chat.scope, text)
    } catch (error) {
      this.log('error', `active reply failed: ${errorMessage(error)}`)
    }
  }
}

Object.assign(
  QQBridge.prototype,
  historyMethods,
  sessionMethods,
  workspaceMethods,
  forkMethods,
  modelMethods,
  changeMethods,
  questionMethods,
  attachmentMethods,
  approvalMethods,
  permissionMethods,
  jobMethods,
)

export { QQBridge }
