/**
 * DSH ⇄ QQ bridge (Host plugin).
 *
 * Connects to the official QQ Bot open platform over WebSocket, lets an
 * allowlisted QQ user pick a DSH workspace and session, and relays prompts
 * and assistant replies between QQ and that DSH session.
 */

import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { homedir, hostname } from 'node:os'
import nodePath from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

import { acquireInstanceLock } from './lib/instance-lock.js'
import { QQGateway } from './lib/qq-gateway.js'
import {
  chunkText,
  errorMessage,
  extractText,
  formatRelativeTime,
  truncate,
  turnEndNotice,
} from './lib/format.js'

export const inject = ['sessionController', 'modelController', 'fileUploads', 'workspaceRegistry']

const PASSIVE_REPLY_LIMIT = 5
const GROUP_PASSIVE_WINDOW_MS = 5 * 60 * 1000
const C2C_PASSIVE_WINDOW_MS = 60 * 60 * 1000
const MAX_SEND_PARTS = 5

const HELP_TEXT = [
  'DSH QQ 桥使用说明',
  '/workspace（工作区）  切换工作区',
  '/session（会话）      先选择工作区，再查看该工作区会话',
  '/cursession（当前会话）  查看当前工作区会话',
  '/newsession（新建会话）  先选择工作区再新建会话',
  '/newworkspace（新建工作区） <名称或绝对路径>  新建并进入工作区（仅私聊）',
  '/use（进入） <会话ID>  进入指定会话',
  '/status（状态）       查看当前会话状态',
  '/history（历史）       分页查看最近会话历史',
  '/change（变更）       查看文件变更树与单个文件差异',
  '/model（模型）        查看/切换当前模型',
  '/thinking（思考等级）  查看/切换当前模型的思考等级',
  '/stop（停止）         停止当前回合',
  '/unbind（解除绑定）   解除当前 QQ 与 DSH 会话的绑定（不结束 DSH 会话）',
  '/whoami（我是谁）     查看你的 OpenID',
  '/help（帮助）         显示本说明',
  '直接发送文字即可与当前会话对话。',
  '审批提示时回复 /y 允许一次，/n 拒绝。',
].join('\n')

const QQ_MENU_ITEMS = [
  { type: 'send_message', name: '会话', send_message: '/session' },
  { type: 'send_message', name: '变更', send_message: '/change' },
  { type: 'send_message', name: '模型', send_message: '/model' },
  { type: 'send_message', name: '思考', send_message: '/thinking' },
  { type: 'send_message', name: '解除绑定', send_message: '/unbind' },
]

const QQ_PANEL_ITEMS = [
  { type: 'command', name: 'workspace', desc: '切换工作区' },
  { type: 'command', name: 'session', desc: '选择工作区查看会话' },
  { type: 'command', name: 'newsession', desc: '新建会话' },
  { type: 'command', name: 'newworkspace', desc: '创建目录' },
  { type: 'command', name: 'status', desc: '会话状态' },
  { type: 'command', name: 'change', desc: '查看文件变更' },
  { type: 'command', name: 'model', desc: '切换模型' },
  { type: 'command', name: 'thinking', desc: '思考等级' },
  { type: 'command', name: 'help', desc: '命令帮助' },
  { type: 'command', name: 'unbind', desc: '解除绑定' },
]

function sameItems(left, right, keyOf) {
  return JSON.stringify((left ?? []).map(keyOf)) === JSON.stringify(right.map(keyOf))
}

function asString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function expandHomePath(value) {
  const text = asString(value)
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~' + '\\')) {
    return nodePath.join(homedir(), text.slice(2))
  }
  return text
}

function isInsideDirectory(root, candidate) {
  const relative = nodePath.relative(root, candidate)
  return relative === ''
    || (relative !== '..'
      && !relative.startsWith(`..${nodePath.sep}`)
      && !nodePath.isAbsolute(relative))
}

async function nearestExistingPath(target) {
  let probe = target
  for (;;) {
    try {
      const stat = await fsp.stat(probe)
      return { path: probe, stat }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const parent = nodePath.dirname(probe)
    if (parent === probe) throw new Error('无法解析目标路径')
    probe = parent
  }
}

const INTERNAL_HISTORY_BLOCKS = /<(system-reminder|available_skills|environment_context|runtime-context|time-context)>[\s\S]*?<\/\1>/gi

const BRIDGE_COMMANDS = new Set([
  'workspace', 'cursession', 'session', 'newsession', 'use', 'resume', 'history', 'thinking',
  'status', 'changes', 'diff', 'stop', 'unbind', 'help', 'whoami', 'newworkspace', 'addworkspace',
  'model', 'models',
  'y', 'yes', 'n', 'no',
])

const INTERNAL_HISTORY_LINE_PREFIXES = [
  'Time sampled while preparing',
  'Browser time zone for this request:',
  'Elapsed since the preceding model-visible message:',
  'Current DSH file policy:',
  'Approval prompts are enabled',
  'Current working directory:',
  'Current DeepSeek Harness implementation checkout:',
  'You are interacting with the user through',
]

function cleanHistoryUserText(value) {
  return String(value ?? '')
    .replace(INTERNAL_HISTORY_BLOCKS, '')
    .split('\n')
    .filter((line) => {
      const text = line.trim()
      return !INTERNAL_HISTORY_LINE_PREFIXES.some((prefix) => text.startsWith(prefix))
    })
    .join('\n')
    .trim()
}

const STALE_CONTROL_TOKENS = new Set(['b', 'x', 'skip', 'next', 'prev', '0'])

function isBridgeCommand(value) {
  const first = String(value ?? '').trim().split(/\s+/)[0]?.toLowerCase()
  if (first === undefined || first.length === 0) return false
  return BRIDGE_COMMANDS.has(first) || BRIDGE_COMMANDS.has(first.replace(/^[／/]/, ''))
}

function formatDiffForChat(value) {
  const lines = String(value ?? '').split('\n')
  const body = []
  let added = 0
  let removed = 0
  let hunks = 0
  for (const line of lines) {
    if (/^(diff --git |index |--- |\+\+\+ )/.test(line)) continue
    if (line.startsWith('@@')) {
      hunks += 1
      body.push('', `── 改动 ${hunks} ──`, line)
      continue
    }
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
    body.push(line)
  }
  return { text: body.join('\n').trimEnd(), added, removed, hunks }
}

function splitDiffPages(text, limit) {
  const lines = String(text ?? '').split('\n')
  const pages = []
  let current = ''
  for (const line of lines) {
    if (line.length > limit) {
      if (current.length > 0) {
        pages.push(current)
        current = ''
      }
      for (let index = 0; index < line.length; index += limit) {
        pages.push(line.slice(index, index + limit))
      }
      continue
    }
    const next = current.length === 0 ? line : `${current}\n${line}`
    if (next.length > limit && current.length > 0) {
      pages.push(current)
      current = line
    } else {
      current = next
    }
  }
  if (current.length > 0) pages.push(current)
  return pages.length > 0 ? pages : ['']
}

function sessionShortId(sessionId) {
  const text = String(sessionId ?? '')
  return text.length > 12 ? text.slice(-8) : text
}

function escapeCmdInput(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function attachmentImageMediaType(value) {
  const mediaType = String(value ?? '').split(';')[0].trim().toLowerCase()
  return IMAGE_MEDIA_TYPES.has(mediaType) ? mediaType : undefined
}

async function* toAsyncChunks(buffer) {
  const chunkSize = 64 * 1024
  for (let offset = 0; offset < buffer.length; offset += chunkSize) {
    yield buffer.subarray(offset, offset + chunkSize)
  }
}

function parseQuestionAnswer(question, raw) {
  const options = Array.isArray(question?.options) ? question.options : []
  const lower = raw.toLowerCase()
  const matchLabel = (token) => options.find((option) => String(option.label).toLowerCase() === token.toLowerCase())
  if (question?.multiSelect) {
    const selected = []
    const custom = []
    for (const token of raw.split(/[,，、\s]+/).filter(Boolean)) {
      const index = parseIndex(token, options.length)
      if (index !== undefined) {
        const label = options[index].label
        if (!selected.includes(label)) selected.push(label)
        continue
      }
      const match = matchLabel(token)
      if (match !== undefined) {
        if (!selected.includes(match.label)) selected.push(match.label)
      } else {
        custom.push(token)
      }
    }
    const item = { id: question.id, selected }
    if (custom.length > 0) item.custom = custom.join(' ')
    return item
  }
  if (options.length > 0) {
    const index = parseIndex(raw, options.length)
    if (index !== undefined) return { id: question.id, selected: [options[index].label] }
    const match = matchLabel(raw)
    if (match !== undefined) return { id: question.id, selected: [match.label] }
  }
  return { id: question.id, selected: [], custom: raw }
}

function modelLabel(selection) {
  if (selection === undefined || selection === null || typeof selection.model !== 'string') return '未知'
  return selection.provider ? `${selection.model}（${selection.provider}）` : selection.model
}

function resolveSessionDirectory(item, workspace) {
  const projected = item?.projections?.values?.workingDirectory
  if (typeof projected === 'string' && projected.trim().length > 0) return projected.trim()
  const headerCwd = item?.cwd
  if (typeof headerCwd === 'string' && headerCwd.trim().length > 0) return headerCwd.trim()
  const workspacePath = workspace?.path
  if (typeof workspacePath === 'string' && workspacePath.trim().length > 0) return workspacePath.trim()
  return ''
}

function parseCurrentBranch(status) {
  const firstLine = String(status ?? '').split(/\r?\n/)[0]?.trim() ?? ''
  if (!firstLine.startsWith('## ')) return ''
  const summary = firstLine.slice(3).trim()
  if (summary.length === 0 || /^HEAD(?: |$)/.test(summary)) return ''
  const unborn = summary.match(/^(?:No commits yet on|Initial commit on) (.+)$/)
  return unborn !== null ? unborn[1] : summary
}

function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.map((item) => asString(String(item ?? ''))).filter((item) => item.length > 0)
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.floor(number)))
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const secretEnv = asString(source.clientSecretEnv)
  const secret = asString(source.clientSecret)
    || (secretEnv ? asString(process.env[secretEnv]) : '')
  return {
    appId: asString(source.appId),
    clientSecret: secret,
    environment: source.environment === 'sandbox' ? 'sandbox' : 'production',
    apiBase: asString(source.apiBase),
    wsUrl: asString(source.wsUrl),
    tokenUrl: asString(source.tokenUrl),
    allowedOpenids: stringList(source.allowedOpenids),
    allowedGroupOpenids: stringList(source.allowedGroupOpenids),
    agentPreset: asString(source.agentPreset),
    maxReplyChars: clampInt(source.maxReplyChars, 200, 2000, 2000),
    approvalTimeoutMs: clampInt(source.approvalTimeoutMs, 30000, 1800000, 600000),
    autoApprove: source.autoApprove === true,
    allowActiveMessages: source.allowActiveMessages !== false,
    buttons: source.buttons !== false,
    menus: source.menus !== false,
    bottomMenu: source.bottomMenu !== false,
    commandPanel: source.commandPanel !== false,
    workspaceCreate: source.workspaceCreate !== false,
    instanceLock: source.instanceLock !== false,
    lockDir: asString(source.lockDir) || nodePath.join(homedir(), '.dsh', 'qq-bridge-locks'),
    instanceId: asString(source.instanceId) || `${hostname()}:${process.pid}`,
    workspaceRoot: (() => {
      const root = expandHomePath(source.workspaceRoot)
      return nodePath.isAbsolute(root) ? root : nodePath.join(homedir(), 'projects')
    })(),
    statusLine: source.statusLine !== false,
    modelInStatus: source.modelInStatus !== false,
    diffColors: source.diffColors !== false,
    persistBindings: source.persistBindings !== false,
    stateFile: asString(source.stateFile) || nodePath.join(
      homedir(),
      '.dsh',
      `qq-bridge-state-${String(source.appId ?? 'default').replace(/[^a-zA-Z0-9._-]/g, '_')}.json`,
    ),
    historyMessages: clampInt(source.historyMessages, 0, 20, 4),
    maxAttachmentBytes: clampInt(source.maxAttachmentBytes, 1024, 50 * 1024 * 1024, 20 * 1024 * 1024),
    historyInGroup: source.historyInGroup === true,
    verboseTools: source.verboseTools === true,
  }
}

function sessionLabel(item) {
  const projected = item?.projections?.values?.title
  if (typeof projected === 'string' && projected.trim().length > 0) return projected.trim()
  if (item?.blank === true) return '空白会话'
  const id = typeof item?.sessionId === 'string' ? item.sessionId : ''
  return id.length > 0 ? `会话 ${id.slice(-6)}` : '未命名会话'
}

function parseIndex(text, length) {
  if (!/^\d{1,3}$/.test(text)) return undefined
  const value = Number(text)
  if (!Number.isInteger(value) || value < 1 || value > length) return undefined
  return value - 1
}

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
    chat.model = this.defaultModelSelection()
    chat.historyState = undefined
    chat.awaiting = undefined
    chat.buffer = []
    this.bindings.set(chat.sessionId, chat.key)
    void this.persistBindings()
  }

  unbindSession(chat) {
    this.cancelUserQuestion(chat)
    if (chat.sessionId !== undefined) this.bindings.delete(String(chat.sessionId))
    chat.sessionId = undefined
    chat.sessionTitle = undefined
    chat.model = undefined
    chat.historyState = undefined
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

  async startWorkspaceBrowser(chat, requestedPath) {
    if (!this.options.workspaceCreate) {
      await this.send(chat, '新建工作区功能已在配置中关闭（workspaceCreate: false）。')
      return
    }
    if (chat.scope.kind === 'group') {
      await this.send(chat, '出于安全考虑，新建工作区只能在私聊里操作。')
      return
    }
    const root = this.options.workspaceRoot
    try {
      await fsp.mkdir(root, { recursive: true })
      const canonicalRoot = await fsp.realpath(root)
      const target = nodePath.resolve(requestedPath ?? canonicalRoot)
      let canonicalPath
      try {
        canonicalPath = await fsp.realpath(target)
      } catch {
        canonicalPath = target
      }
      if (!isInsideDirectory(canonicalRoot, canonicalPath)) {
        await this.send(chat, `只能在 ${root} 内浏览目录。`)
        return
      }
      const stat = await fsp.stat(canonicalPath)
      if (!stat.isDirectory()) {
        await this.send(chat, '该路径不是目录。')
        return
      }
      const entries = await fsp.readdir(canonicalPath, { withFileTypes: true })
      const dirs = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .sort((left, right) => left.name.localeCompare(right.name))
      const shown = dirs
      chat.browse = {
        path: canonicalPath,
        root: canonicalRoot,
        entries: shown.map((entry) => ({
          name: entry.name,
          path: nodePath.join(canonicalPath, entry.name),
        })),
        total: dirs.length,
        waitingName: false,
      }
      chat.menu = { mode: 'browse', workspaceIds: [], sessionIds: [] }
      await this.showWorkspaceBrowser(chat)
    } catch (error) {
      await this.send(chat, `打开目录浏览器失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  async showWorkspaceBrowser(chat) {
    const browse = chat.browse
    if (browse === undefined) return
    const root = this.options.workspaceRoot
    const lines = [
      '📁 新建工作区',
      `当前：${truncate(browse.path, 80)}`,
      `根目录：${truncate(root, 80)}`,
    ]
    if (browse.entries.length === 0) {
      lines.push('（当前目录没有可进入的子目录）')
    } else {
      browse.entries.forEach((entry) => {
        lines.push(`<qqbot-cmd-input text="/browse ${escapeCmdInput(entry.name)}" show="${escapeCmdInput(`📂 ${truncate(entry.name, 30)}/`)}" reference="false"/>`)
      })
    }
    if (!this.options.buttons) lines.push('', '回复序号进入；u 上一级；s 选择当前目录；n 新建子目录；x 取消')
    const controls = [
      { label: '上一级', data: 'u' },
      { label: '选择当前', data: 's', style: 1 },
      { label: '新建子目录', data: 'n', style: 1 },
      { label: '取消', data: 'x' },
    ]
    await this.sendMenu(chat, lines.join('\n'), [], controls)
  }

  async handleBrowse(chat, text) {
    const browse = chat.browse
    if (browse === undefined) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      return
    }
    const lower = text.trim().toLowerCase()
    if (browse.waitingName) {
      if (lower === 'x') {
        chat.browse = undefined
        chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
        await this.send(chat, '已取消新建工作区。')
        return
      }
      const name = text.trim()
      if (name.length === 0 || /[\\/]/.test(name) || name === '.' || name === '..') {
        await this.send(chat, this.options.buttons
          ? '目录名不能为空，也不能包含 / 或 \\，请重新输入，或点击取消。'
          : '目录名不能为空，也不能包含 / 或 \\，请重新输入，或回复 x 取消。')
        return
      }
      const target = nodePath.join(browse.path, name)
      chat.browse = undefined
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.createWorkspace(chat, target)
      return
    }
    if (lower === 'x') {
      chat.browse = undefined
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '已取消新建工作区。')
      return
    }
    if (lower === 'u') {
      const parent = nodePath.dirname(browse.path)
      const root = browse.root ?? nodePath.resolve(this.options.workspaceRoot)
      if (parent === browse.path || !isInsideDirectory(root, parent)) {
        await this.send(chat, '已经在工作区根目录，不能再上一级。')
        return
      }
      await this.startWorkspaceBrowser(chat, parent)
      return
    }
    if (lower === 's') {
      const target = browse.path
      chat.browse = undefined
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.createWorkspace(chat, target)
      return
    }
    if (lower === 'n') {
      browse.waitingName = true
      await this.send(chat, `请输入新目录名称（不能包含 /），将创建在：\n${browse.path}`)
      return
    }
    const index = parseIndex(text.trim(), browse.entries.length)
    if (index !== undefined) {
      await this.startWorkspaceBrowser(chat, browse.entries[index].path)
      return
    }
    await this.send(chat, '请点击目录，或使用下方按钮。')
  }

  async browseDirectory(chat, ref) {
    if (!this.options.workspaceCreate) {
      await this.send(chat, '新建工作区功能已在配置中关闭（workspaceCreate: false）。')
      return
    }
    if (chat.scope.kind === 'group') {
      await this.send(chat, '出于安全考虑，新建工作区只能在私聊里操作。')
      return
    }
    const root = this.options.workspaceRoot
    try {
      await fsp.mkdir(root, { recursive: true })
      const canonicalRoot = await fsp.realpath(root)
      const base = chat.browse?.path ?? canonicalRoot
      const target = nodePath.resolve(base, ref.trim() || '.')
      let canonical
      try {
        canonical = await fsp.realpath(target)
      } catch {
        canonical = target
      }
      if (!isInsideDirectory(canonicalRoot, canonical)) {
        await this.send(chat, `只能在 ${root} 内浏览目录。`)
        return
      }
      const stat = await fsp.stat(canonical)
      if (!stat.isDirectory()) {
        await this.send(chat, '该路径不是目录。')
        return
      }
      await this.startWorkspaceBrowser(chat, canonical)
    } catch (error) {
      await this.send(chat, `打开目录失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  async createWorkspace(chat, rawPath) {
    if (!this.options.workspaceCreate) {
      await this.send(chat, '新建工作区功能已在配置中关闭（workspaceCreate: false）。')
      return
    }
    if (chat.scope.kind === 'group') {
      await this.send(chat, '出于安全考虑，新建工作区只能在私聊里操作。')
      return
    }
    const input = String(rawPath ?? '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim()
    if (input.length === 0) {
      await this.startWorkspaceBrowser(chat)
      return
    }

    const root = this.options.workspaceRoot
    const simpleName = !/[\\/]/.test(input) && input !== '.' && input !== '..' && !input.startsWith('~')
    const rawTarget = simpleName ? nodePath.join(root, input) : expandHomePath(input)
    if (!nodePath.isAbsolute(rawTarget)) {
      await this.send(chat, '请只写一个名称（会放在工作区根目录下），或提供根目录内的绝对路径。')
      return
    }
    const target = nodePath.resolve(rawTarget)
    const resolvedRoot = nodePath.resolve(root)
    let canonicalRoot
    try {
      await fsp.mkdir(root, { recursive: true })
      canonicalRoot = await fsp.realpath(root)
    } catch (error) {
      await this.send(chat, `新建工作区失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    if (!isInsideDirectory(resolvedRoot, target) && !isInsideDirectory(canonicalRoot, target)) {
      await this.send(chat, `只能在 ${root} 内创建；/newworkspace 不接受根目录之外的路径。`)
      return
    }
    try {
      const nearest = await nearestExistingPath(target)
      const canonicalAncestor = await fsp.realpath(nearest.path)
      if (!isInsideDirectory(canonicalRoot, canonicalAncestor)) {
        await this.send(chat, `目标经过符号链接后位于 ${root} 之外，已拒绝。`)
        return
      }
      if (nearest.path === target && !nearest.stat.isDirectory()) {
        await this.send(chat, '该路径已存在，但不是目录。')
        return
      }
      if (nearest.path !== target) await fsp.mkdir(target, { recursive: true })
      const canonical = await fsp.realpath(target)
      if (!isInsideDirectory(canonicalRoot, canonical)) {
        await this.send(chat, `目标经过符号链接后位于 ${root} 之外，已拒绝。`)
        return
      }
      if (canonical === nodePath.parse(canonical).root) {
        await this.send(chat, '不能把文件系统根目录作为工作区。')
        return
      }
      const title = simpleName ? input : (nodePath.basename(canonical) || 'workspace')
      const workspace = await this.ctx.workspaceRegistry.create(canonical, title)
      this.unbindSession(chat)
      chat.workspaceId = workspace.id
      chat.workspaceTitle = workspace.title
      chat.menu = { mode: 'sessions', workspaceIds: [], sessionIds: [] }
      await this.send(chat, `已创建工作区「${truncate(workspace.title, 40)}」\n${canonical}`)
      await this.showSessions(chat)
    } catch (error) {
      await this.send(chat, `新建工作区失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  async findReasoningModel(chat, catalog) {
    const route = chat.model ?? catalog?.default
    if (route?.provider === undefined || route?.model === undefined) return undefined
    for (const group of catalog?.groups ?? []) {
      if (group?.id !== route.provider) continue
      for (const model of group?.models ?? []) {
        if (model?.id === route.model) return { route, model }
      }
    }
    return undefined
  }

  async showReasoning(chat) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (!this.hasModelCatalog()) {
      await this.send(chat, '当前 DSH 不支持模型目录。')
      return
    }
    let catalog
    try {
      catalog = await this.loadModelCatalog()
    } catch (error) {
      await this.send(chat, `读取模型目录失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const found = await this.findReasoningModel(chat, catalog)
    const reasoning = found?.model.reasoning
    if (reasoning === undefined || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) {
      await this.send(chat, '当前模型不支持设置思考等级。')
      return
    }
    const current = chat.reasoningEffort ?? reasoning.defaultEffort
    const currentName = reasoning.efforts.find((effort) => effort.id === current)?.name ?? current ?? '(默认)'
    const lines = [`**🧠 当前思考等级：${currentName}（模型：${found.route.model}）**`, '']
    for (const effort of reasoning.efforts) {
      const label = `🧠 ${effort.name ?? effort.id}`
      lines.push(`<qqbot-cmd-input text="/thinking ${escapeCmdInput(effort.id)}" show="${escapeCmdInput(label)}" reference="false"/>`)
    }
    await this.send(chat, lines.join('\n'), { markdown: true })
  }

  async setReasoning(chat, ref) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (typeof this.ctx.sessionController.selectModel !== 'function') {
      await this.send(chat, '当前 DSH 不支持切换模型。')
      return
    }
    let catalog
    try {
      catalog = await this.loadModelCatalog()
    } catch (error) {
      await this.send(chat, `读取模型目录失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const found = await this.findReasoningModel(chat, catalog)
    const reasoning = found?.model.reasoning
    if (reasoning === undefined || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) {
      await this.send(chat, '当前模型不支持设置思考等级。')
      return
    }
    const query = String(ref).trim().toLowerCase()
    let effort
    if (query === 'default' || query === '默认') {
      effort = reasoning.efforts.find((item) => item.id === reasoning.defaultEffort)
      if (effort === undefined) {
        await this.send(chat, '当前模型没有默认思考等级。')
        return
      }
    } else {
      effort = reasoning.efforts.find((item) => (
        String(item.id).toLowerCase() === query || String(item.name ?? '').toLowerCase() === query
      ))
      if (effort === undefined) {
        effort = reasoning.efforts.find((item) => (
          String(item.id).toLowerCase().includes(query) || String(item.name ?? '').toLowerCase().includes(query)
        ))
      }
    }
    if (effort === undefined) {
      const names = reasoning.efforts.map((item) => item.name ?? item.id).join(' / ')
      await this.send(chat, `没有找到思考等级「${truncate(ref, 40)}」；可选：${names}`)
      return
    }
    try {
      const result = await this.ctx.sessionController.selectModel({
        sessionId: chat.sessionId,
        provider: found.route.provider,
        model: found.route.model,
        reasoningEffort: effort.id,
      })
      chat.reasoningEffort = result?.selected?.reasoningEffort ?? effort.id
      if (result?.selected?.provider && result?.selected?.model) chat.model = result.selected
      await this.send(chat, `✅ 已切换思考等级为 ${effort.name ?? effort.id}。`)
    } catch (error) {
      await this.send(chat, `切换思考等级失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  hasModelCatalog() {
    return typeof this.ctx.modelController?.catalog === 'function'
      || typeof this.ctx.settingsController?.catalog === 'function'
      || typeof this.ctx.sessionController?.modelCatalog === 'function'
  }

  async loadModelCatalog() {
    if (typeof this.ctx.modelController?.catalog === 'function') {
      return this.ctx.modelController.catalog()
    }
    if (typeof this.ctx.settingsController?.catalog === 'function') {
      return this.ctx.settingsController.catalog()
    }
    return this.ctx.sessionController.modelCatalog()
  }

  async showModels(chat) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (!this.hasModelCatalog()) {
      await this.send(chat, '当前 DSH 不支持模型目录。')
      return
    }
    let catalog
    try {
      catalog = await this.loadModelCatalog()
    } catch (error) {
      await this.send(chat, `读取模型目录失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const choices = []
    for (const group of catalog?.groups ?? []) {
      for (const model of group?.models ?? []) {
        choices.push({
          provider: group.id,
          providerName: group.name ?? group.id,
          model: model.id,
          name: model.name ?? model.id,
          reasoning: model.reasoning,
        })
      }
    }
    if (choices.length === 0) {
      await this.send(chat, '没有可用的模型。')
      return
    }
    const shown = choices
    chat.modelChoices = shown
    chat.menu = { mode: 'models', workspaceIds: [], sessionIds: [] }
    if (chat.model === undefined && catalog?.default?.provider && catalog?.default?.model) {
      chat.model = { provider: catalog.default.provider, model: catalog.default.model }
    }
    const lines = [`**🤖 当前模型：${modelLabel(chat.model ?? catalog?.default)}**`, '', '可用模型：', '']
    shown.forEach((choice) => {
      const label = `🧠 ${choice.name}（${choice.providerName}）`
      const text = `${choice.provider}/${choice.model}`
      lines.push(`<qqbot-cmd-input text="/model ${escapeCmdInput(text)}" show="${escapeCmdInput(label)}" reference="false"/>`)
    })
    await this.sendMenu(chat, lines.join('\n'), [], [
      { label: '返回', data: 'b' },
      { label: '取消', data: 'x' },
    ])
  }

  async handleModelMenu(chat, text) {
    const raw = text.trim()
    const lower = raw.toLowerCase()
    if (lower === 'b' || lower === 'x') {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.modelChoices = []
      await this.send(chat, lower === 'x' ? '已取消模型切换。' : '已返回。')
      return
    }
    const index = parseIndex(raw, chat.modelChoices.length)
    if (index === undefined) {
      await this.send(chat, '请点击模型，或回复模型序号。')
      return
    }
    await this.switchModel(chat, chat.modelChoices[index])
  }

  async switchModel(chat, choice) {
    if (chat.sessionId === undefined) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.modelChoices = []
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (typeof this.ctx.sessionController.selectModel !== 'function') {
      await this.send(chat, '当前 DSH 不支持切换模型。')
      return
    }
    try {
      const result = await this.ctx.sessionController.selectModel({
        sessionId: chat.sessionId,
        provider: choice.provider,
        model: choice.model,
      })
      chat.model = result?.selected ?? { provider: choice.provider, model: choice.model }
      chat.reasoningEffort = result?.selected?.reasoningEffort ?? choice.reasoning?.defaultEffort
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.modelChoices = []
      await this.send(chat, `✅ 已切换模型为 ${modelLabel(chat.model)}。`)
    } catch (error) {
      await this.send(chat, `切换模型失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  async selectModelByRef(chat, ref) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。请先选择会话。')
      return
    }
    const numeric = parseIndex(String(ref).trim(), chat.modelChoices.length)
    if (numeric !== undefined) {
      await this.switchModel(chat, chat.modelChoices[numeric])
      return
    }
    if (!this.hasModelCatalog()) {
      await this.send(chat, '当前 DSH 不支持模型目录。')
      return
    }
    let catalog
    try {
      catalog = await this.loadModelCatalog()
    } catch (error) {
      await this.send(chat, `读取模型目录失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const choices = []
    for (const group of catalog?.groups ?? []) {
      for (const model of group?.models ?? []) {
        choices.push({
          provider: group.id,
          providerName: group.name ?? group.id,
          model: model.id,
          name: model.name ?? model.id,
          reasoning: model.reasoning,
        })
      }
    }
    const query = String(ref).trim().toLowerCase()
    const fields = (choice) => [
      choice.model,
      choice.name,
      `${choice.provider}/${choice.model}`,
      `${choice.providerName}/${choice.name}`,
    ].map((value) => String(value).toLowerCase())
    let matches = choices.filter((choice) => fields(choice).includes(query))
    if (matches.length === 0) {
      matches = choices.filter((choice) => fields(choice).some((value) => value.includes(query)))
    }
    if (matches.length === 0) {
      await this.send(chat, `没有找到模型「${truncate(ref, 40)}」；发送 /model 查看列表。`)
      return
    }
    if (matches.length > 1) {
      const names = matches.slice(0, 10).map((choice) => `${choice.name}（${choice.providerName}/${choice.model}）`)
      await this.send(chat, [`匹配到多个模型：`, ...names, '请用更完整的 provider/model 名称。'].join('\n'))
      return
    }
    await this.switchModel(chat, matches[0])
  }

  async showWorkspaces(chat, intro) {
    let workspaces = []
    try {
      workspaces = this.ctx.workspaceRegistry.list()
    } catch (error) {
      await this.send(chat, `读取工作区失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    if (workspaces.length === 0) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '当前 DSH 还没有工作区。请先在桌面端添加工作区，然后回复 /workspace（工作区）重试。')
      return
    }
    const shown = workspaces
    chat.menu = {
      mode: 'workspaces',
      workspaceIds: shown.map((workspace) => workspace.id),
      sessionIds: [],
    }
    const lines = [intro ?? '请选择工作区：', '']
    shown.forEach((workspace) => {
      const path = truncate(workspace.path ?? '', 70)
      const title = truncate(workspace.title || path, 40)
      const label = `📁 ${title}${path ? ` · ${path}` : ''}`
      lines.push(`<qqbot-cmd-input text="/workspace ${escapeCmdInput(workspace.title || path)}" show="${escapeCmdInput(label)}" reference="false"/>`)
    })
    await this.sendMenu(chat, lines.join('\n'), [], [
      { label: '刷新', data: '/workspace' },
    ])
  }

  findWorkspacesByRef(ref) {
    const query = String(ref).trim().toLowerCase()
    const fields = (workspace) => [
      workspace.id,
      workspace.title,
      workspace.path,
    ].map((value) => String(value ?? '').toLowerCase())
    const workspaces = this.ctx.workspaceRegistry.list()
    let matches = workspaces.filter((workspace) => fields(workspace).includes(query))
    if (matches.length === 0) {
      matches = workspaces.filter((workspace) => fields(workspace).some((value) => value.includes(query)))
    }
    return matches
  }

  async selectWorkspaceByRef(chat, ref) {
    const matches = this.findWorkspacesByRef(ref)
    if (matches.length === 0) {
      await this.send(chat, `没有找到工作区「${truncate(ref, 40)}」；发送 /workspace 查看列表。`)
      return
    }
    if (matches.length > 1) {
      const names = matches.slice(0, 10).map((workspace) => `- ${workspace.title || workspace.path}`)
      await this.send(chat, ['匹配到多个工作区：', ...names, '请用完整路径或 ID。'].join('\n'))
      return
    }
    const workspace = matches[0]
    this.unbindSession(chat)
    chat.workspaceId = workspace.id
    chat.workspaceTitle = workspace.title
    chat.menu = { mode: 'sessions', workspaceIds: [], sessionIds: [] }
    await this.showSessions(chat)
  }

  async showNewSessionWorkspaces(chat) {
    let workspaces = []
    try {
      workspaces = this.ctx.workspaceRegistry.list()
    } catch (error) {
      await this.send(chat, `读取工作区失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    if (workspaces.length === 0) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '当前 DSH 还没有工作区，请先创建一个工作区。')
      return
    }
    chat.menu = {
      mode: 'new-session',
      workspaceIds: workspaces.map((workspace) => workspace.id),
      sessionIds: [],
    }
    const lines = ['📂 **新建会话：先选择工作区**', '']
    workspaces.forEach((workspace) => {
      const path = truncate(workspace.path ?? '', 70)
      const title = truncate(workspace.title || path, 40)
      const label = `📁 ${title}${path ? ` · ${path}` : ''}`
      lines.push(`<qqbot-cmd-input text="/newsession ${escapeCmdInput(workspace.title || path)}" show="${escapeCmdInput(label)}" reference="false"/>`)
    })
    await this.sendMenu(chat, lines.join('\n'), [], [
      { label: '取消', data: 'x' },
    ])
  }

  async createSessionByWorkspaceRef(chat, ref) {
    const matches = this.findWorkspacesByRef(ref)
    if (matches.length === 0) {
      await this.send(chat, `没有找到工作区「${truncate(ref, 40)}」；发送 /newsession 查看列表。`)
      return
    }
    if (matches.length > 1) {
      const names = matches.slice(0, 10).map((workspace) => `- ${workspace.title || workspace.path}`)
      await this.send(chat, ['匹配到多个工作区：', ...names, '请用完整路径或 ID。'].join('\n'))
      return
    }
    await this.createSessionInWorkspace(chat, matches[0])
  }

  async createSessionInWorkspace(chat, workspace) {
    chat.workspaceId = workspace.id
    chat.workspaceTitle = workspace.title
    await this.createSession(chat)
  }

  async selectWorkspace(chat, index) {
    const workspaceId = chat.menu.workspaceIds[index]
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (workspace === undefined) {
      await this.showWorkspaces(chat, '该工作区已不存在，请重新选择：')
      return
    }
    this.unbindSession(chat)
    chat.workspaceId = workspaceId
    chat.workspaceTitle = workspace.title
    chat.menu = { mode: 'sessions', workspaceIds: [], sessionIds: [] }
    await this.showSessions(chat)
  }

  async showSessions(chat) {
    const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId)
    if (workspace === undefined) {
      await this.showWorkspaces(chat, '工作区已不存在，请重新选择：')
      return
    }

    let items = []
    try {
      const value = await this.ctx.sessionController.list({}, AbortSignal.timeout(20_000))
      items = Array.isArray(value?.items) ? value.items : []
    } catch (error) {
      await this.send(chat, `读取会话失败：${truncate(errorMessage(error), 300)}`)
      return
    }

    const owned = new Set((workspace.sessionIds ?? []).map(String))
    const archived = new Set((this.ctx.workspaceRegistry.archivedSessionIds ?? []).map(String))
    const sessions = items
      .filter((item) => owned.has(String(item.sessionId)))
      .filter((item) => !archived.has(String(item.sessionId)))
      .filter((item) => item.origin !== 'subagent')
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    chat.sessionPageState = { choices: sessions, page: 0 }
    await this.renderWorkspaceSessionsPage(chat, 0)
  }

  async renderWorkspaceSessionsPage(chat, page) {
    const state = chat.sessionPageState
    if (state === undefined) return
    const pageSize = 10
    const pages = Math.max(1, Math.ceil(state.choices.length / pageSize))
    const current = Math.min(Math.max(page, 0), pages - 1)
    state.page = current
    const slice = state.choices.slice(current * pageSize, (current + 1) * pageSize)
    const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId)
    const lines = [`**📁 ${truncate(workspace?.title ?? '', 40)}** 的会话（第 ${current + 1}/${pages} 页）`, '']
    if (slice.length === 0) {
      lines.push('（暂无会话）')
    } else {
      for (const item of slice) {
        const running = item.running === true ? ' ▶' : ''
        const time = formatRelativeTime(item.updatedAt)
        const label = `💬 ${truncate(sessionLabel(item), 40)}${time ? ` · ${time}` : ''}${running}`
        lines.push(`<qqbot-cmd-input text="/use ${sessionShortId(item.sessionId)}" show="${escapeCmdInput(label)}" reference="false"/>`)
      }
    }
    chat.menu = {
      mode: 'sessions',
      workspaceIds: [],
      sessionIds: slice.map((item) => String(item.sessionId)),
    }
    const controls = []
    if (current > 0) controls.push({ label: '上一页', data: 'prev' })
    if (current < pages - 1) controls.push({ label: '下一页', data: 'next' })
    controls.push({ label: '＋ 新建会话', data: '0' }, { label: '↩ 返回工作区', data: 'b' })
    await this.sendMenu(chat, lines.join('\n'), [], controls)
  }

  defaultModelSelection() {
    try {
      const service = typeof this.ctx.get === 'function' ? this.ctx.get('agentDefaultModel') : undefined
      const selection = service?.currentSelection?.()
      if (selection?.provider && selection?.model) {
        return {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        }
      }
    } catch {
      // the service may be absent or temporarily unavailable
    }
    return undefined
  }

  async recentHistoryLines(chat, sessionId, options = {}) {
    const empty = { entries: [], model: undefined, hasMore: false, oldestSeq: undefined }
    const includePending = options.includePending === true
    if (this.options.historyMessages <= 0) return empty
    if (chat.scope.kind === 'group' && !this.options.historyInGroup) return empty
    if (typeof this.ctx.sessionController.events !== 'function') return empty
    let page
    try {
      page = await this.ctx.sessionController.events({
        address: { kind: 'session', sessionId },
        maxMessages: Math.max(24, this.options.historyMessages * 4),
        ...(options.beforeSeq === undefined ? {} : { beforeSeq: options.beforeSeq }),
      }, AbortSignal.timeout(15_000))
    } catch (error) {
      this.log('warn', `read recent history failed: ${errorMessage(error)}`)
      return empty
    }
    const records = Array.isArray(page?.records) ? page.records : []
    const firstRecord = records[0]?.type === 'event' ? records[0].event : records[0]
    const oldestSeq = Number.isInteger(firstRecord?.seq) ? firstRecord.seq : undefined
    const events = records.map((record) => (record?.type === 'event' ? record.event : record))
    let model
    for (const event of events) {
      if (event?.type === 'request/header') {
        const config = event.data?.header?.config
        if (config?.provider && config?.model) {
          model = { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort }
        }
      } else if (event?.type === 'assistant/message') {
        const source = event.data?.message?.source
        if (source?.provider && source?.model) {
          model = { provider: source.provider, model: source.model }
        }
      }
    }
    const lastAssistantIndex = new Map()
    let lastAssistantEventIndex = -1
    events.forEach((event, index) => {
      if (event?.type !== 'assistant/message') return
      const text = extractText(event.data?.message?.content ?? event.data?.content).trim()
      if (text.length === 0) return
      lastAssistantEventIndex = index
      const turn = Number.isInteger(event.data?.turn) ? event.data.turn : `i${index}`
      lastAssistantIndex.set(turn, index)
    })
    const messages = []
    events.forEach((event, index) => {
      if (event?.type === 'user/message') {
        if (!includePending && index > lastAssistantEventIndex) return
        const text = cleanHistoryUserText(extractText(event.data?.content ?? event.data?.message?.content))
        if (text.length === 0 || isBridgeCommand(text)) return
        messages.push({ role: 'user', text, seq: event.seq })
        return
      }
      if (event?.type !== 'assistant/message') return
      const text = extractText(event.data?.message?.content ?? event.data?.content).trim()
      if (text.length === 0) return
      const turn = Number.isInteger(event.data?.turn) ? event.data.turn : `i${index}`
      if (lastAssistantIndex.get(turn) !== index) return
      messages.push({ role: 'assistant', text, seq: event.seq })
    })
    const entries = messages.slice(-this.options.historyMessages).map((message) => ({
      role: message.role,
      text: message.text,
      seq: message.seq,
    }))
    return {
      entries,
      model,
      hasMore: Boolean(page?.hasMore),
      oldestSeq: Number.isInteger(entries[0]?.seq) ? entries[0].seq : oldestSeq,
    }
  }

  async selectSession(chat, index, sessionIds = chat.menu.sessionIds) {
    const sessionId = sessionIds[index]
    if (sessionId === undefined) {
      await this.send(chat, '该序号无效，请回复 /cursession 或 /session 重新查看。')
      return
    }
    await this.selectSessionById(chat, sessionId)
  }

  workspaceForSession(sessionId) {
    for (const workspace of this.ctx.workspaceRegistry.list()) {
      if ((workspace.sessionIds ?? []).some((id) => String(id) === String(sessionId))) {
        return workspace
      }
    }
    return undefined
  }

  async selectSessionByRef(chat, ref) {
    let items = []
    try {
      const value = await this.ctx.sessionController.list({}, AbortSignal.timeout(20_000))
      items = Array.isArray(value?.items) ? value.items : []
    } catch (error) {
      await this.send(chat, `读取会话失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const archived = new Set((this.ctx.workspaceRegistry.archivedSessionIds ?? []).map(String))
    const query = String(ref).trim().toLowerCase()
    const matches = items.filter((item) => {
      const id = String(item.sessionId)
      if (archived.has(id) || item.origin === 'subagent') return false
      if (id.toLowerCase() === query) return true
      return id.toLowerCase().endsWith(query)
    })
    if (matches.length === 0) {
      await this.send(chat, `没有找到会话「${truncate(ref, 40)}」；发送 /cursession 或 /session 查看列表。`)
      return
    }
    if (matches.length > 1) {
      const names = matches.slice(0, 10).map((item) => `- ${sessionShortId(item.sessionId)}`)
      await this.send(chat, ['匹配到多个会话：', ...names, '请用更完整的会话ID。'].join('\n'))
      return
    }
    const item = matches[0]
    const workspace = this.workspaceForSession(item.sessionId)
    await this.selectSessionById(chat, item.sessionId, workspace?.id)
  }

  async selectSessionById(chat, sessionId, workspaceId) {
    if (sessionId === undefined) {
      await this.send(chat, '该会话无效，请重新查看列表。')
      return
    }
    const archived = new Set((this.ctx.workspaceRegistry.archivedSessionIds ?? []).map(String))
    if (archived.has(String(sessionId))) {
      await this.send(chat, '该会话已归档，无法进入。')
      return
    }
    let title = `会话 ${String(sessionId).slice(-6)}`
    let found
    try {
      const value = await this.ctx.sessionController.list({}, AbortSignal.timeout(20_000))
      found = (value?.items ?? []).find((item) => String(item.sessionId) === String(sessionId))
      if (found !== undefined) title = sessionLabel(found)
    } catch {
      found = undefined
    }
    if (found === undefined) {
      await this.send(chat, '该会话不存在或已被归档，请重新查看列表。')
      return
    }
    const workspace = workspaceId !== undefined
      ? this.ctx.workspaceRegistry.get(workspaceId)
      : this.workspaceForSession(sessionId)
    if (workspace !== undefined) {
      chat.workspaceId = workspace.id
      chat.workspaceTitle = workspace.title
    }
    this.bindSession(chat, sessionId, title)
    chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
    chat.sessionPageState = undefined
    const directory = resolveSessionDirectory(found, workspace)
    const [recent, branch] = await Promise.all([
      this.recentHistoryLines(chat, sessionId),
      this.currentBranch(directory),
    ])
    if (recent.model !== undefined) {
      chat.model = recent.model
      if (recent.model.reasoningEffort !== undefined) chat.reasoningEffort = recent.model.reasoningEffort
    }
    const entryLines = [
      `已进入会话「${truncate(title, 40)}」。`,
      `**🤖 当前模型：${chat.model ? modelLabel(chat.model) : '未知'}**`,
      `**🧠 思考等级：${chat.reasoningEffort ?? '默认'}**`,
    ]
    if (directory.length > 0) entryLines.push(`**📁 当前目录：${directory}**`)
    if (branch.length > 0) entryLines.push(`**🌿 当前分支：${branch}**`)
    const blocks = [
      entryLines.join('\n'),
    ]
    if (recent.entries.length > 0) {
      blocks.push('📜 最近消息：')
      for (const entry of recent.entries) {
        blocks.push({ label: entry.role === 'user' ? '👤 你' : '🤖 DSH', text: entry.text })
      }
    }
    blocks.push('直接发送文字即可对话。')
    chat.historyState = {
      pages: this.buildHistoryPages(blocks),
      page: 0,
      hasOlder: recent.hasMore,
      oldestSeq: recent.oldestSeq,
      kind: 'entry',
    }
    await this.showHistoryPage(chat, 0)
  }

  buildHistoryPages(blocks) {
    const limit = this.historyPageLimit()
    const pieces = []
    for (const block of blocks) {
      if (typeof block === 'string') {
        if (block.length > limit) pieces.push(...splitDiffPages(block, limit))
        else if (block.length > 0) pieces.push(block)
        continue
      }
      const label = block.label
      const full = `${label}\n\n${block.text}`
      if (full.length <= limit) {
        pieces.push(full)
        continue
      }
      const chunks = splitDiffPages(block.text, Math.max(200, limit - label.length - 30))
      chunks.forEach((chunk, index) => {
        pieces.push(`${label}${index > 0 ? '（续）' : ''}\n\n${chunk}`)
      })
    }
    const pages = []
    let current = ''
    for (const piece of pieces) {
      if (current.length > 0 && current.length + 2 + piece.length > limit) {
        pages.push(current)
        current = piece
      } else {
        current = current.length > 0 ? `${current}\n\n${piece}` : piece
      }
    }
    if (current.length > 0) pages.push(current)
    if (pages.length === 0) return ['']
    return pages.map((page, index) => (
      index === 0 ? page : page.replace(/(^|\n)(?:👤 你|🤖 DSH(?:（续）)?)\n\n/g, '$1')
    ))
  }

  async showHistoryPage(chat, page) {
    const state = chat.historyState
    if (state === undefined || state.pages.length === 0) return
    const index = Math.min(Math.max(page, 0), state.pages.length - 1)
    state.page = index
    const total = state.pages.length
    const controls = []
    if (index > 0) controls.push({ label: '上一页', data: '/history prev' })
    if (index < total - 1) controls.push({ label: '下一页', data: '/history next' })
    if (state.hasOlder === true) controls.push({ label: '更早', data: '/history older' })
    if (state.kind === 'older') controls.push({ label: '较新', data: '/history' })
    const title = state.kind === 'older' ? '更早的消息' : '会话历史'
    const header = total > 1 ? `**📜 ${title}（${index + 1}/${total}）**\n\n` : ''
    const body = `${header}${state.pages[index]}`
    if (controls.length > 0) await this.sendMenu(chat, body, [], controls)
    else await this.send(chat, body, { markdown: true })
  }

  async handleHistory(chat, action) {
    const state = chat.historyState
    const normalized = action.toLowerCase()
    if (state !== undefined && normalized === 'next') {
      if (state.page >= state.pages.length - 1) await this.send(chat, '已经是最后一页。')
      else await this.showHistoryPage(chat, state.page + 1)
      return
    }
    if (state !== undefined && normalized === 'prev') {
      if (state.page <= 0) await this.send(chat, '已经是第一页。')
      else await this.showHistoryPage(chat, state.page - 1)
      return
    }
    if (normalized === 'older') {
      await this.loadOlderHistory(chat)
      return
    }
    await this.refreshHistory(chat)
  }

  async loadOlderHistory(chat) {
    const state = chat.historyState
    if (state === undefined || state.hasOlder !== true || !Number.isInteger(state.oldestSeq)) {
      await this.send(chat, '没有更早的消息。')
      return
    }
    let cursor = state.oldestSeq
    let older
    for (let attempt = 0; attempt < 3; attempt += 1) {
      older = await this.recentHistoryLines(chat, chat.sessionId, {
        beforeSeq: cursor,
        includePending: true,
      })
      if (older.entries.length > 0) break
      if (older.hasMore !== true || !Number.isInteger(older.oldestSeq) || older.oldestSeq >= cursor) break
      cursor = older.oldestSeq
    }
    if (older === undefined || older.entries.length === 0) {
      await this.send(chat, '没有更早的消息。')
      return
    }
    const blocks = ['📜 更早的消息：']
    for (const entry of older.entries) {
      blocks.push({ label: entry.role === 'user' ? '👤 你' : '🤖 DSH', text: entry.text })
    }
    const pages = this.buildHistoryPages(blocks)
    chat.historyState = {
      pages,
      page: pages.length - 1,
      hasOlder: older.hasMore,
      oldestSeq: older.oldestSeq,
      kind: 'older',
    }
    await this.showHistoryPage(chat, pages.length - 1)
  }

  historyPageLimit() {
    return Math.max(400, this.options.maxReplyChars * MAX_SEND_PARTS - 200)
  }

  async refreshHistory(chat) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    const recent = await this.recentHistoryLines(chat, chat.sessionId)
    if (recent.model !== undefined) {
      chat.model = recent.model
      if (recent.model.reasoningEffort !== undefined) chat.reasoningEffort = recent.model.reasoningEffort
    }
    const blocks = ['📜 最近消息：']
    if (recent.entries.length === 0) {
      blocks.push('（暂无历史）')
    } else {
      for (const entry of recent.entries) {
        blocks.push({ label: entry.role === 'user' ? '👤 你' : '🤖 DSH', text: entry.text })
      }
    }
    chat.historyState = {
      pages: this.buildHistoryPages(blocks),
      page: 0,
      hasOlder: recent.hasMore,
      oldestSeq: recent.oldestSeq,
      kind: 'history',
    }
    await this.showHistoryPage(chat, 0)
  }

  async createSession(chat) {
    if (chat.workspaceId === undefined) {
      await this.showWorkspaces(chat, '请先选择工作区：')
      return
    }
    try {
      const request = { workspaceId: chat.workspaceId }
      if (this.options.agentPreset.length > 0) request.agentPreset = this.options.agentPreset
      const value = await this.ctx.sessionController.create(request)
      const sessionId = String(value.sessionId)
      this.bindSession(chat, sessionId, '新会话')
      chat.model = this.defaultModelSelection()
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId)
      const directory = resolveSessionDirectory(undefined, workspace)
      const branch = await this.currentBranch(directory)
      const entryLines = ['已新建会话。']
      if (directory.length > 0) entryLines.push(`**📁 当前目录：${directory}**`)
      if (branch.length > 0) entryLines.push(`**🌿 当前分支：${branch}**`)
      entryLines.push('直接发送文字开始对话。')
      await this.send(
        chat,
        entryLines.join('\n'),
      )
    } catch (error) {
      await this.send(chat, `新建会话失败：${truncate(errorMessage(error), 300)}`)
    }
  }

  async prompt(chat, text, attachments = []) {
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

  async downloadAttachment(attachment) {
    const url = asString(attachment?.url)
    if (!/^https?:\/\//i.test(url)) throw new Error('附件地址无效')
    const declared = Number(attachment?.size)
    if (Number.isFinite(declared) && declared > this.options.maxAttachmentBytes) {
      throw new Error(`附件超过 ${Math.round(this.options.maxAttachmentBytes / 1024 / 1024)} MB 限制`)
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`附件下载失败（HTTP ${response.status}）`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > this.options.maxAttachmentBytes) {
      throw new Error(`附件超过 ${Math.round(this.options.maxAttachmentBytes / 1024 / 1024)} MB 限制`)
    }
    return buffer
  }

  async uploadAttachment(sessionId, attachment) {
    if (typeof this.ctx.fileUploads?.uploadStream !== 'function') {
      throw new Error('当前 DSH 不支持附件上传')
    }
    const buffer = await this.downloadAttachment(attachment)
    const name = attachment.name || `附件-${Date.now()}`
    const mediaType = attachmentImageMediaType(attachment.contentType)
    if (mediaType !== undefined && typeof this.ctx.fileUploads.uploadImageStream === 'function') {
      const value = await this.ctx.fileUploads.uploadImageStream({
        sessionId,
        data: toAsyncChunks(buffer),
        mediaType,
        name,
      })
      return value.receiptId
    }
    const value = await this.ctx.fileUploads.uploadStream({
      sessionId,
      data: toAsyncChunks(buffer),
      name,
    })
    return value.receiptId
  }

  async runGit(args, cwd) {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    })
    return stdout
  }

  async currentBranch(cwd) {
    if (typeof cwd !== 'string' || cwd.length === 0) return ''
    try {
      return parseCurrentBranch(await this.runGit(['status', '--short', '--branch'], cwd))
    } catch {
      return ''
    }
  }

  async discoverRepos(root, depth = 0, seen = new Set()) {
    const repos = []
    let real
    try {
      real = await fsp.realpath(root)
    } catch {
      return repos
    }
    if (seen.has(real)) return repos
    seen.add(real)
    let entries
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return repos
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const repoPath = nodePath.join(root, entry.name)
      let stat
      try {
        stat = await fsp.stat(repoPath)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      let gitStat
      try {
        gitStat = await fsp.stat(nodePath.join(repoPath, '.git'))
      } catch {
        gitStat = undefined
      }
      if (gitStat !== undefined) {
        repos.push({ name: entry.name, path: repoPath })
        continue
      }
      if (depth < 2) repos.push(...await this.discoverRepos(repoPath, depth + 1, seen))
    }
    return repos.sort((left, right) => left.path.localeCompare(right.path))
  }

  async showRepoSelector(chat, workspace, repos) {
    chat.repoChoices = repos
    chat.menu = { mode: 'repos', workspaceIds: [], sessionIds: [] }
    const shown = repos
    const lines = [`📂 工作区「${workspace.title}」找到 ${repos.length} 个 git 仓库：`, '']
    shown.forEach((repo) => {
      const relative = nodePath.relative(workspace.path, repo.path) || repo.name
      lines.push(`<qqbot-cmd-input text="/change ${escapeCmdInput(relative)}" show="${escapeCmdInput(`📁 ${relative}`)}" reference="false"/>`)
    })
    await this.sendMenu(chat, lines.join('\n'), [], [
      { label: '返回', data: 'b' },
      { label: '取消', data: 'x' },
    ])
  }

  async handleRepoMenu(chat, text) {
    const raw = text.trim()
    const lower = raw.toLowerCase()
    if (lower === 'x') {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.repoChoices = []
      await this.send(chat, '已取消。')
      return
    }
    if (lower === 'b') {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.repoChoices = []
      await this.send(chat, '已返回。')
      return
    }
    const index = parseIndex(raw, chat.repoChoices.length)
    if (index === undefined) {
      await this.send(chat, '请点击仓库，或回复序号。')
      return
    }
    const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId)
    const repo = chat.repoChoices[index]
    chat.repoChoices = []
    if (workspace === undefined || repo === undefined) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '仓库上下文已失效，请重新执行 /change。')
      return
    }
    await this.showChanges(chat, nodePath.relative(workspace.path, repo.path))
  }

  async showChanges(chat, arg, parentArg) {
    if (chat.workspaceId === undefined) {
      await this.send(chat, '当前没有选择工作区。')
      return
    }
    const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId)
    if (workspace === undefined) {
      await this.send(chat, '当前工作区不存在，请重新选择。')
      return
    }
    chat.changeParent = parentArg
    const raw = String(arg ?? '').trim()
    let target = workspace.path
    let label = workspace.title
    if (raw.length > 0) {
      target = nodePath.resolve(workspace.path, raw)
      const relative = nodePath.relative(workspace.path, target)
      if (relative.startsWith('..') || nodePath.isAbsolute(relative)) {
        await this.send(chat, '子路径必须位于当前工作区内。')
        return
      }
      label = `${workspace.title}/${relative || '.'}`
    }
    let status
    try {
      status = await this.runGit(['status', '--short', '--branch'], target)
    } catch (error) {
      const message = errorMessage(error)
      if (raw.length > 0 || !/not a git repository/i.test(message)) {
        await this.send(chat, /not a git repository/i.test(message)
          ? `「${label}」不是 git 仓库。`
          : `读取工作区变更失败：${truncate(message, 300)}`)
        return
      }
      const repos = await this.discoverRepos(workspace.path)
      if (repos.length === 0) {
        await this.send(chat, `当前工作区「${workspace.title}」不是 git 仓库，也没有找到子仓库。`)
        return
      }
      if (repos.length > 1) {
        await this.showRepoSelector(chat, workspace, repos)
        return
      }
      target = repos[0].path
      label = `${workspace.title}/${repos[0].name}`
      try {
        status = await this.runGit(['status', '--short', '--branch'], target)
      } catch (repoError) {
        await this.send(chat, `读取工作区变更失败：${truncate(errorMessage(repoError), 300)}`)
        return
      }
    }
    const lines = String(status)
      .split('\n')
      .map((line) => line.replace(/\r$/, ''))
      .filter((line) => line.trim().length > 0)
    const branch = lines[0]?.startsWith('## ') ? lines.shift() : ''
    const files = []
    for (const line of lines) {
      const code = line.slice(0, 2)
      let filePath = line.slice(3).trim()
      let original
      let directory = false
      if (filePath.includes(' -> ')) {
        const parts = filePath.split(' -> ')
        original = parts[0]
        filePath = parts[1]
      }
      if (filePath.endsWith('/')) {
        directory = true
        filePath = filePath.replace(/\/+$/, '')
      }
      if (filePath.length === 0) continue
      let repo = false
      if (!directory && (code.trim() === '??')) {
        try {
          const entryStat = await fsp.stat(nodePath.join(target, filePath))
          if (entryStat.isDirectory()) directory = true
        } catch {
          // keep as a normal untracked entry
        }
      }
      if (directory) {
        try {
          await fsp.stat(nodePath.join(target, filePath, '.git'))
          repo = true
        } catch {
          repo = false
        }
      }
      files.push({ path: filePath, status: code.trim() || code, original, directory, repo })
    }
    if (files.length === 0) {
      await this.send(chat, `📂 「${label}」干净。${branch ? `\n${branch}` : ''}`)
      return
    }
    const root = { dirs: new Map(), files: [] }
    for (const file of files) {
      const parts = file.path.split('/')
      let node = root
      for (let index = 0; index < parts.length - 1; index += 1) {
        const name = parts[index]
        if (!node.dirs.has(name)) node.dirs.set(name, { dirs: new Map(), files: [] })
        node = node.dirs.get(name)
      }
      node.files.push({ ...file, name: parts[parts.length - 1] })
    }
    const treeLines = []
    const choices = []
    const render = (node, depth) => {
      const indent = '  '.repeat(depth)
      const directories = [...node.dirs.entries()].sort(([left], [right]) => left.localeCompare(right))
      for (const [name, child] of directories) {
        treeLines.push(`${indent}- **📁 ${name}/**`)
        render(child, depth + 1)
      }
      const files = node.files.slice().sort((left, right) => left.name.localeCompare(right.name))
      for (const file of files) {
        choices.push(file)
        const label = `📄 ${file.name}${file.directory ? '/' : ''}  ${file.repo ? '(git 仓库)' : file.status}`
        treeLines.push(`${indent}- <qqbot-cmd-input text="/diff ${escapeCmdInput(file.path)}" show="${escapeCmdInput(label)}" reference="false"/>`)
      }
    }
    render(root, 0)
    chat.changeFiles = choices
    chat.changeContext = { target, label }
    chat.changeArg = raw
    chat.menu = { mode: 'changes', workspaceIds: [], sessionIds: [] }
    const body = [
      `📂 「${label}」变更（${choices.length} 个文件）：`,
      ...(branch ? [`分支：${branch.replace(/^##\s*/, '')}`] : []),
      '',
      ...treeLines,
    ].join('\n')
    await this.sendMenu(chat, body, [], [
      { label: '返回', data: 'b' },
      { label: '取消', data: 'x' },
    ])
  }

  async handleChangesMenu(chat, text) {
    const raw = text.trim()
    const lower = raw.toLowerCase()
    if (lower === 'x') {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.changeFiles = []
      chat.changeContext = undefined
      await this.send(chat, '已取消。')
      return
    }
    if (lower === 'b') {
      if (chat.changeParent !== undefined) {
        const parent = chat.changeParent
        chat.changeParent = undefined
        await this.showChanges(chat, parent)
        return
      }
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.changeFiles = []
      chat.changeContext = undefined
      await this.send(chat, '已返回。')
      return
    }
    const index = parseIndex(raw, chat.changeFiles.length)
    if (index === undefined) {
      await this.send(chat, '请点击文件，或回复序号。')
      return
    }
    await this.showFileDiff(chat, chat.changeFiles[index])
  }

  async showFileDiffByRef(chat, ref) {
    const context = chat.changeContext
    if (context === undefined || !Array.isArray(chat.changeFiles) || chat.changeFiles.length === 0) {
      await this.send(chat, '变更列表已失效，请重新执行 /change。')
      return
    }
    const query = String(ref).trim().replace(/^\.\//, '')
    let file = chat.changeFiles.find((entry) => entry.path === query)
    if (file === undefined) {
      const absolute = nodePath.resolve(context.target, query)
      const relative = nodePath.relative(context.target, absolute)
      file = chat.changeFiles.find((entry) => entry.path === relative)
    }
    if (file === undefined) {
      await this.send(chat, `当前变更列表里没有「${truncate(query, 80)}」；请重新执行 /change。`)
      return
    }
    await this.showFileDiff(chat, file)
  }

  async showFileDiff(chat, file) {
    const context = chat.changeContext
    if (context === undefined) {
      await this.send(chat, '变更上下文已失效，请重新执行 /change。')
      return
    }
    let diff
    try {
      if (file.status === '??') {
        const full = nodePath.join(context.target, file.path)
        const stat = await fsp.stat(full)
        if (stat.isDirectory()) {
          let nestedGit
          try {
            nestedGit = await fsp.stat(nodePath.join(full, '.git'))
          } catch {
            nestedGit = undefined
          }
          if (nestedGit !== undefined) {
            const relative = nodePath.relative(context.target, full)
            await this.showChanges(chat, relative, chat.changeArg)
            return
          }
          const entries = await fsp.readdir(full, { withFileTypes: true })
          const names = entries.slice(0, 10).map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`)
          await this.send(chat, [
            `📂 ${file.path} 是未跟踪目录，不是单个文件。`,
            names.length > 0 ? `包含：${names.join('、')}${entries.length > names.length ? '…' : ''}` : '目录为空。',
            '未跟踪目录不做逐行 diff。',
          ].join('\n'))
          return
        }
        if (stat.size > 200_000) {
          await this.send(chat, `📄 ${file.path} 是未跟踪文件，大小 ${stat.size} 字节，超过 200 KB，未展开。`)
          return
        }
        const content = await fsp.readFile(full, 'utf8')
        diff = `diff --git a/${file.path} b/${file.path}\nnew file\n${content.split('\n').map((line) => `+${line}`).join('\n')}`
      } else {
        diff = await this.runGit(['diff', '--unified=2', 'HEAD', '--', file.path], context.target)
      }
    } catch (error) {
      await this.send(chat, `读取文件差异失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    if (String(diff).trim().length === 0) {
      await this.send(chat, `📄 ${file.path} 没有可显示的差异。`)
      return
    }
    const formatted = formatDiffForChat(diff)
    if (formatted.text.length === 0) {
      await this.send(chat, `📄 ${file.path} 没有可显示的差异。`)
      return
    }
    const limit = Math.max(400, this.options.maxReplyChars - 600)
    const pages = splitDiffPages(formatted.text, limit)
    chat.diff = {
      file,
      pages,
      page: 0,
      target: context.target,
      label: context.label,
      added: formatted.added,
      removed: formatted.removed,
      hunks: formatted.hunks,
    }
    chat.menu = { mode: 'diff', workspaceIds: [], sessionIds: [] }
    await this.showDiffPage(chat, 0)
  }

  async showDiffPage(chat, page) {
    const state = chat.diff
    if (state === undefined || state.pages.length === 0) {
      await this.send(chat, '差异上下文已失效，请重新执行 /change。')
      return
    }
    const index = Math.min(Math.max(page, 0), state.pages.length - 1)
    state.page = index
    const stats = index === 0
      ? ` · +${state.added} -${state.removed}${state.hunks > 0 ? ` · ${state.hunks} 处改动` : ''}`
      : ''
    const header = `📄 ${state.label}/${state.file.path}（${index + 1}/${state.pages.length}）${stats}`
    const controls = []
    if (index > 0) controls.push({ label: '上一页', data: 'p' })
    if (index < state.pages.length - 1) controls.push({ label: '下一页', data: 'n' })
    controls.push({ label: '返回', data: 'b' })
    const body = this.options.diffColors
      ? [
          header,
          '```diff',
          state.pages[index],
          '```',
          '',
          '也可以直接回复 n/p/b。',
        ].join('\n')
      : [
          header,
          state.pages[index],
          '',
          this.options.buttons ? '' : '回复 n 下一页，p 上一页，b 返回。',
        ].join('\n')
    await this.sendMenu(chat, body, [], controls)
  }

  async handleDiffMenu(chat, text) {
    const raw = text.trim()
    const lower = raw.toLowerCase()
    const state = chat.diff
    if (state === undefined) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '差异上下文已失效，请重新执行 /change。')
      return
    }
    if (lower === 'b') {
      chat.diff = undefined
      await this.showChanges(chat, chat.changeArg)
      return
    }
    if (lower === 'x') {
      chat.diff = undefined
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '已取消。')
      return
    }
    if (lower === 'n' || lower === 'next') {
      if (state.page >= state.pages.length - 1) {
        await this.send(chat, '已经是最后一页。')
        return
      }
      await this.showDiffPage(chat, state.page + 1)
      return
    }
    if (lower === 'p' || lower === 'prev') {
      if (state.page <= 0) {
        await this.send(chat, '已经是第一页。')
        return
      }
      await this.showDiffPage(chat, state.page - 1)
      return
    }
    await this.send(chat, '请点击翻页按钮，或回复 n/p。')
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
    const lines = [
      `📁 工作区：${chat.workspaceTitle ?? '(未选择)'}`,
      `💬 会话：${chat.sessionTitle ?? chat.sessionId}`,
      `${running === '运行中' ? '🟢' : running === '空闲' ? '⚪' : '❔'} 状态：${running}${pending}`,
      `🤖 模型：${chat.model ? `${chat.model.provider} / ${chat.model.model}` : '未知'}`,
      `🧠 思考等级：${chat.reasoningEffort ?? '(默认)'}`,
    ]
    if (directory.length > 0) lines.push(`📂 当前目录：${directory}`)
    if (branch.length > 0) lines.push(`🌿 当前分支：${branch}`)
    await this.send(chat, lines.join('\n'))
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
      const text = extractText(event.data?.message?.content).trim()
      if (text.length > 0) chat.buffer.push(text)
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
    if (text.length === 0) text = notice || '（本轮结束，没有文本输出）'
    else if (event.data?.reason?.kind === 'error') text = `${text}\n\n${notice}`
    void this.send(chat, text, { markdown: true, status: true })
  }

  async answerUserQuestion(request, next) {
    const questions = Array.isArray(request?.questions) ? request.questions : []
    if (questions.length === 0) return next()
    if (questions.some((question) => question?.intent !== undefined)) return next()
    const agentId = request?.agent?.id
    const chat = agentId === undefined ? undefined : this.chatForSession(String(agentId))
    if (chat === undefined || chat.userQuestion !== undefined) return next()

    let resolveQuestion
    let rejectQuestion
    const result = new Promise((resolve, reject) => {
      resolveQuestion = resolve
      rejectQuestion = reject
    })
    const state = {
      questions,
      index: 0,
      answers: [],
      settled: false,
      signal: request?.signal,
      abortListener: undefined,
    }
    state.settle = (kind, value) => {
      if (state.settled) return
      state.settled = true
      this.clearUserQuestion(chat, state)
      if (kind === 'resolve') resolveQuestion(value)
      else rejectQuestion(value)
    }
    chat.userQuestion = state
    chat.menu = { mode: 'question', workspaceIds: [], sessionIds: [] }
    if (state.signal && typeof state.signal.addEventListener === 'function') {
      state.abortListener = () => {
        if (state.settled) return
        state.settle('reject', new Error('ask_user_question was aborted before the user answered'))
        void this.send(chat, '提问已取消或超时。')
      }
      state.signal.addEventListener('abort', state.abortListener, { once: true })
    }

    let downstream
    try {
      downstream = typeof next === 'function' ? next() : undefined
    } catch {
      downstream = undefined
    }
    if (downstream !== undefined) {
      Promise.resolve(downstream).then((answer) => {
        if (state.settled) return
        state.settle('resolve', answer)
        void this.send(chat, '问题已在 DSH 中回答。')
      }).catch(() => {})
    }
    await this.showUserQuestion(chat, state)
    return result
  }

  cancelUserQuestion(chat) {
    const state = chat.userQuestion
    if (state === undefined || state.settled) return
    state.settle('reject', new Error('ask_user_question was cancelled'))
  }

  clearUserQuestion(chat, state) {
    if (chat.userQuestion === state) chat.userQuestion = undefined
    if (chat.menu.mode === 'question') chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
    if (state.signal && state.abortListener) {
      try {
        state.signal.removeEventListener('abort', state.abortListener)
      } catch {
        // ignore
      }
    }
    state.abortListener = undefined
  }

  async showUserQuestion(chat, state) {
    const question = state.questions[state.index]
    if (question === undefined) return
    const lines = []
    if (state.questions.length > 1) lines.push(`❓ **问题 ${state.index + 1}/${state.questions.length}**`, '')
    if (question.header) lines.push(`**${truncate(question.header, 60)}**`, '')
    lines.push(`**${question.question}**`)
    if (question.detail) lines.push('', truncate(question.detail, 1500))
    const options = Array.isArray(question.options) ? question.options : []
    if (options.length > 0) {
      lines.push('')
      options.forEach((option, index) => {
        const description = option.description ? ` — ${option.description}` : ''
        const label = `${index + 1}. ${option.label}${description}`
        lines.push(`<qqbot-cmd-input text="${index + 1}" show="${escapeCmdInput(label)}" reference="false"/>`)
      })
      lines.push('')
      lines.push(question.multiSelect ? '多个选项用逗号分隔；也可以直接回复文字作为自定义回答。' : '也可以直接回复文字作为自定义回答。')
    } else {
      lines.push('', '请直接回复文字。')
    }
    if (!this.options.buttons) {
      if (state.index > 0) lines.push('回复 b 返回上一题。')
      lines.push('回复 skip 跳过；x 取消。')
    }
    const controls = []
    if (state.index > 0) controls.push({ label: '上一题', data: 'b' })
    controls.push({ label: '跳过', data: 'skip' }, { label: '取消', data: 'x' })
    await this.sendMenu(chat, lines.join('\n'), [], controls)
  }

  async handleUserQuestionAnswer(chat, text) {
    const state = chat.userQuestion
    if (state === undefined) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      return
    }
    const raw = text.trim()
    const lower = raw.toLowerCase()
    if (lower === 'x') {
      const answers = [
        ...state.answers,
        ...state.questions.slice(state.index).map((question) => ({
          id: question.id,
          selected: [],
          custom: '用户取消了本次提问',
        })),
      ]
      state.settle('resolve', { answers })
      await this.send(chat, '已取消提问。')
      return
    }
    if (raw.length === 0) {
      await this.send(chat, '请回答问题，或回复 skip。')
      return
    }
    if (lower === 'b') {
      if (state.index <= 0) {
        await this.send(chat, '已经是第一题。')
        return
      }
      state.answers.pop()
      state.index -= 1
      await this.showUserQuestion(chat, state)
      return
    }
    const question = state.questions[state.index]
    if (lower === 'skip') {
      state.answers.push({ id: question.id, selected: [] })
    } else {
      state.answers.push(parseQuestionAnswer(question, raw))
    }
    state.index += 1
    if (state.index < state.questions.length) {
      await this.showUserQuestion(chat, state)
      return
    }
    const answers = state.answers
    state.settle('resolve', { answers })
  }

  onApproval(request, next) {
    const agentId = request?.agent?.id
    if (agentId === undefined) return next()
    const chat = this.chatForSession(agentId)
    if (chat === undefined) return next()
    if (this.options.autoApprove) {
      this.log('warn', `auto-approved ${String(request?.toolName)} for session ${String(agentId)}`)
      return 'allowed-once'
    }

    const downstream = typeof next === 'function' ? next() : undefined
    let approval
    const result = new Promise((resolve) => {
      approval = {
        resolve,
        settled: false,
        timer: undefined,
        toolName: String(request?.toolName ?? 'unknown'),
        abortListener: undefined,
        signal: request?.signal,
      }
      const settle = (outcome) => {
        if (approval.settled) return
        approval.settled = true
        if (approval.timer !== undefined) clearTimeout(approval.timer)
        if (approval.signal && approval.abortListener) {
          try {
            approval.signal.removeEventListener('abort', approval.abortListener)
          } catch {
            // ignore
          }
        }
        const position = chat.approvals.indexOf(approval)
        if (position >= 0) chat.approvals.splice(position, 1)
        resolve(outcome)
      }
      approval.settle = settle
      approval.timer = setTimeout(() => settle('unavailable'), this.options.approvalTimeoutMs)
      if (approval.signal && typeof approval.signal.addEventListener === 'function') {
        approval.abortListener = () => settle('cancelled')
        approval.signal.addEventListener('abort', approval.abortListener, { once: true })
      }
      chat.approvals.push(approval)
      const reason = asString(request?.displayReason?.zh)
        || asString(request?.displayReason?.en)
        || asString(request?.reason)
      const lines = [
        '🔐 DSH 需要你的授权',
        `工具：${approval.toolName}`,
      ]
      if (reason.length > 0) lines.push(`原因：${truncate(reason, 300)}`)
      if (chat.approvals.length > 1) lines.push(`待审批请求：${chat.approvals.length} 个`)
      if (!this.options.buttons) lines.push('回复 /y 允许一次，/n 拒绝。')
      const options = {}
      if (this.options.buttons) {
        options.markdown = true
        options.keyboard = this.keyboard([], [
          { label: '✅ 允许一次', data: '/y', style: 1 },
          { label: '❌ 拒绝', data: '/n', style: 0 },
        ])
      }
      void this.send(chat, lines.join('\n'), options)
    })

    if (downstream === undefined) return result
    downstream.then((outcome) => {
      if (outcome === 'unavailable') return
      approval.settle(outcome)
      const notice = outcome === 'allowed-once'
        ? '✅ 授权已在 DSH 中允许。'
        : outcome === 'rejected'
          ? '❌ 授权已在 DSH 中拒绝。'
          : '授权已在 DSH 中关闭。'
      void this.send(chat, notice)
    }).catch(() => {})
    return Promise.race([
      result,
      downstream.then((outcome) => (
        outcome === 'unavailable' ? new Promise(() => {}) : outcome
      )).catch(() => new Promise(() => {})),
    ])
  }

  async answerApproval(chat, allow) {
    const approval = chat.approvals.shift()
    if (approval === undefined) {
      await this.send(chat, '当前没有待审批的请求。')
      return
    }
    if (typeof approval.settle === 'function') approval.settle(allow ? 'allowed-once' : 'rejected')
    await this.send(chat, allow ? `✅ 已允许工具「${approval.toolName}」一次。` : `❌ 已拒绝工具「${approval.toolName}」。`)
  }

  settleApproval(approval, outcome) {
    if (typeof approval?.settle === 'function') {
      approval.settle(outcome)
      return
    }
    if (typeof approval?.resolve === 'function' && approval.settled !== true) {
      approval.settled = true
      approval.resolve(outcome)
    }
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
    for (let index = 0; index < count; index += 1) {
      let part = parts[index]
      if (index === count - 1 && omitted > 0) {
        part += `\n…（内容较长，已省略 ${omitted} 段）`
      }
      const partOptions = index === count - 1 ? options : { ...options, keyboard: undefined }
      await this.deliverOne(chat, part, partOptions)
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

export function apply(ctx, config) {
  const options = normalizeConfig(config)
  if (options.appId.length === 0 || options.clientSecret.length === 0) {
    ctx.logger?.warn?.(
      '[qq-bridge] 未配置 appId/clientSecret，插件保持空闲。请在插件配置中填入 QQ 开放平台的 AppID 与 ClientSecret。',
    )
    return
  }

  if (options.instanceLock) {
    let lock
    try {
      lock = acquireInstanceLock({
        lockDir: options.lockDir,
        appId: options.appId,
        instanceId: options.instanceId,
      })
    } catch (error) {
      ctx.logger?.error?.(`[qq-bridge] 获取实例锁失败：${errorMessage(error)}`)
      return
    }
    if (!lock.ok) {
      const holder = lock.holder
      ctx.logger?.error?.(
        `[qq-bridge] 机器人 ${options.appId} 已被另一个 DSH 实例占用`
        + `（${holder?.hostname ?? '?'} / PID ${holder?.pid ?? '?'} / ${holder?.instanceId ?? '?'}）。`
        + ' 本实例保持空闲；请停止另一个实例，或为新环境使用不同的机器人。',
      )
      return
    }
    ctx.effect(() => () => lock.release())
  }

  const logger = {
    info: (message) => ctx.logger?.info?.(message),
    warn: (message) => ctx.logger?.warn?.(message),
    error: (message) => ctx.logger?.error?.(message),
  }

  let bridge
  const gateway = new QQGateway({
    appId: options.appId,
    clientSecret: options.clientSecret,
    environment: options.environment,
    apiBase: options.apiBase || undefined,
    wsUrl: options.wsUrl || undefined,
    tokenUrl: options.tokenUrl || undefined,
    logger,
    onDispatch: (type, data) => bridge?.onDispatch(type, data),
    onReady: () => bridge?.onGatewayReady(),
  })
  bridge = new QQBridge(ctx, gateway, options)

  ctx.effect(() => {
    bridge.start()
    return () => bridge.stop()
  })

  ctx.on('session/event', (session, event) => {
    bridge.onSessionEvent(session, event)
  })

  ctx.on('approval/request', (request, next) => bridge.onApproval(request, next), { prepend: true })
  ctx.on('user-questions/request', (request, next) => bridge.answerUserQuestion(request, next), { prepend: true })

  ctx.logger?.info?.(
    `[qq-bridge] 已启动：${options.environment}，用户白名单 ${options.allowedOpenids.length} 个，群白名单 ${options.allowedGroupOpenids.length} 个。`,
  )
}

export { QQ_MENU_ITEMS, QQ_PANEL_ITEMS, QQBridge, normalizeConfig }
