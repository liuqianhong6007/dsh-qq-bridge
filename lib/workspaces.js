import { promises as fsp } from 'node:fs'
import nodePath from 'node:path'
import { errorMessage, formatRelativeTime, truncate } from './format.js'
import { escapeCmdInput, expandHomePath, isInsideDirectory, nearestExistingPath, parseIndex, sessionLabel, sessionShortId } from './utils.js'


export const workspaceMethods = {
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
  },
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
  },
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
  },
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
  },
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
  },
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
    const boundWorkspaceId = chat.sessionId === undefined
      ? undefined
      : (this.workspaceForSession(chat.sessionId)?.id ?? chat.workspaceId)
    const lines = [intro ?? '请选择工作区：', '']
    shown.forEach((workspace) => {
      const path = truncate(workspace.path ?? '', 70)
      const title = truncate(workspace.title || path, 40)
      const active = boundWorkspaceId !== undefined && workspace.id === boundWorkspaceId
      const label = `📁 ${title}${path ? ` · ${path}` : ''}${active ? ' ✅' : ''}`
      lines.push(`<qqbot-cmd-input text="/workspace ${escapeCmdInput(workspace.title || path)}" show="${escapeCmdInput(label)}" reference="false"/>`)
    })
    await this.sendMenu(chat, lines.join('\n'), [], [
      { label: '刷新', data: '/workspace' },
    ])
  },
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
  },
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
    const previousSessionId = chat.sessionId ?? chat.sessionHighlightId
    this.unbindSession(chat)
    chat.sessionHighlightId = previousSessionId
    chat.workspaceId = workspace.id
    chat.workspaceTitle = workspace.title
    chat.menu = { mode: 'sessions', workspaceIds: [], sessionIds: [] }
    await this.showSessions(chat)
  },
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
  },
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
  },
  async createSessionInWorkspace(chat, workspace) {
    chat.workspaceId = workspace.id
    chat.workspaceTitle = workspace.title
    await this.createSession(chat)
  },
  async selectWorkspace(chat, index) {
    const workspaceId = chat.menu.workspaceIds[index]
    const workspace = this.ctx.workspaceRegistry.get(workspaceId)
    if (workspace === undefined) {
      await this.showWorkspaces(chat, '该工作区已不存在，请重新选择：')
      return
    }
    const previousSessionId = chat.sessionId ?? chat.sessionHighlightId
    this.unbindSession(chat)
    chat.sessionHighlightId = previousSessionId
    chat.workspaceId = workspaceId
    chat.workspaceTitle = workspace.title
    chat.menu = { mode: 'sessions', workspaceIds: [], sessionIds: [] }
    await this.showSessions(chat)
  },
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
  },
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
        const activeSessionId = chat.sessionId ?? chat.sessionHighlightId
        const active = activeSessionId !== undefined && String(item.sessionId) === String(activeSessionId)
        const label = `💬 ${truncate(sessionLabel(item), 40)}${time ? ` · ${time}` : ''}${running}${active ? ' ✅' : ''}`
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
}
