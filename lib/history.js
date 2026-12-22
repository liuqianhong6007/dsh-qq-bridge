import { errorMessage, extractText } from './format.js'
import { splitDiffPages } from './diff.js'
import { MAX_SEND_PARTS } from './config.js'

const BRIDGE_COMMANDS = new Set([
  'workspace', 'cursession', 'session', 'newsession', 'fork', 'use', 'resume', 'history', 'thinking',
  'status', 'changes', 'diff', 'jobs', 'stop', 'unbind', 'help', 'whoami', 'newworkspace', 'addworkspace', 'permission', 'more', 'attach',
  'model', 'models',
  'y', 'yes', 'n', 'no',
])

const INTERNAL_HISTORY_BLOCKS = /<(system-reminder|available_skills|environment_context|runtime-context|time-context)>[\s\S]*?<\/\1>/gi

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


export function cleanHistoryUserText(value) {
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

export function isBridgeCommand(value) {
  const first = String(value ?? '').trim().split(/\s+/)[0]?.toLowerCase()
  if (first === undefined || first.length === 0) return false
  return BRIDGE_COMMANDS.has(first) || BRIDGE_COMMANDS.has(first.replace(/^[／/]/, ''))
}

export const historyMethods = {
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
  },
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
  },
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
  },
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
  },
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
  },
  historyPageLimit() {
    return Math.max(400, this.options.maxReplyChars * MAX_SEND_PARTS - 200)
  },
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
}
