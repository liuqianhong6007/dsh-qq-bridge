import { errorMessage, truncate } from './format.js'
import { modelLabel, resolveSessionDirectory, sessionLabel, sessionShortId } from './utils.js'


export const sessionMethods = {
  async selectSession(chat, index, sessionIds = chat.menu.sessionIds) {
    const sessionId = sessionIds[index]
    if (sessionId === undefined) {
      await this.send(chat, '该序号无效，请回复 /cursession 或 /session 重新查看。')
      return
    }
    await this.selectSessionById(chat, sessionId)
  },
  workspaceForSession(sessionId) {
    for (const workspace of this.ctx.workspaceRegistry.list()) {
      if ((workspace.sessionIds ?? []).some((id) => String(id) === String(sessionId))) {
        return workspace
      }
    }
    return undefined
  },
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
  },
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
    const [recent, branch, permissionLines] = await Promise.all([
      this.recentHistoryLines(chat, sessionId),
      this.currentBranch(directory),
      this.permissionLines(sessionId, found),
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
    entryLines.push(...permissionLines)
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
  },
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
      const [branch, permissionLines] = await Promise.all([
        this.currentBranch(directory),
        this.permissionLines(sessionId),
      ])
      const entryLines = ['已新建会话。']
      if (directory.length > 0) entryLines.push(`**📁 当前目录：${directory}**`)
      if (branch.length > 0) entryLines.push(`**🌿 当前分支：${branch}**`)
      entryLines.push(...permissionLines)
      entryLines.push('直接发送文字开始对话。')
      await this.send(
        chat,
        entryLines.join('\n'),
      )
    } catch (error) {
      await this.send(chat, `新建会话失败：${truncate(errorMessage(error), 300)}`)
    }
  }
}
