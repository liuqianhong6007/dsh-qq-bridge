import { cmdInputTag, errorMessage, extractText, truncate } from './format.js'
import { sessionLabel, sessionShortId } from './utils.js'
import { cleanHistoryUserText } from './history.js'

const FORK_PAGE_SIZE = 10
const FORK_EVENT_PAGE = 200
const FORK_MAX_PAGES = 20

/** Strip trailing whitespace and collapse previews to one line. */
function previewText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return truncate(text, max)
}

/** Increment a fork title like the DSH desktop client: a trailing number in half-width or full-width parentheses, otherwise append (1). */
export function nextForkTitle(title, taken) {
  const increment = (value) => {
    const ascii = /^(.*?)\((\d+)\)$/u.exec(value)
    if (ascii) return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
    const full = /^(.*?)（(\d+)）$/u.exec(value)
    if (full) return `${full[1]}（${BigInt(full[2]) + 1n}）`
    return `${value} (1)`
  }
  let candidate = increment(String(title ?? '').trim() || '会话')
  while (taken.has(candidate)) candidate = increment(candidate)
  return candidate
}

export const forkMethods = {
  /** Read the complete stored log newest-first by pages and return completed turn nodes, newest first. */
  async readForkNodes(sessionId) {
    const controller = this.ctx.sessionController
    if (typeof controller.events !== 'function') return { supported: false, nodes: [] }
    const pages = []
    let beforeSeq
    let truncated = false
    for (let page = 0; page < FORK_MAX_PAGES; page += 1) {
      const request = { address: { kind: 'session', sessionId }, maxMessages: FORK_EVENT_PAGE }
      if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
      const value = await controller.events(request, AbortSignal.timeout(20_000))
      const records = Array.isArray(value?.records) ? value.records : []
      const events = records.map((record) => (record?.type === 'event' ? record.event : record))
      if (events.length === 0) break
      pages.unshift(events)
      if (value?.hasMore !== true) break
      const firstSeq = events[0]?.seq
      if (!Number.isInteger(firstSeq) || firstSeq <= 0) break
      if (beforeSeq !== undefined && firstSeq >= beforeSeq) break
      beforeSeq = firstSeq
      if (page === FORK_MAX_PAGES - 1) truncated = true
    }
    const nodes = []
    let current
    for (const events of pages) {
      for (const event of events) {
        if (event === undefined || typeof event !== 'object') continue
        if (event.type === 'turn/start') {
          current = { turn: event.data?.turn, prompt: '', response: '', boundary: undefined }
          continue
        }
        if (current === undefined) continue
        if (event.type === 'user/message') {
          if (current.prompt.length > 0) continue
          const text = cleanHistoryUserText(extractText(event.data?.content ?? event.data?.message?.content))
          if (text.length > 0) current.prompt = previewText(text, 60)
          continue
        }
        if (event.type === 'assistant/message') {
          const text = extractText(event.data?.message?.content ?? event.data?.content).trim()
          if (text.length > 0) current.response = previewText(text, 60)
          continue
        }
        if (event.type === 'turn/end') {
          if (Number.isInteger(event.seq)) {
            current.boundary = event.seq
            nodes.push(current)
          }
          current = undefined
        }
      }
    }
    nodes.reverse()
    return { supported: true, nodes, truncated }
  },
  async handleFork(chat, action) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (typeof this.ctx.sessionController.fork !== 'function') {
      await this.send(chat, '当前 DSH 不支持分叉会话。')
      return
    }
    const normalized = action.trim().toLowerCase()
    let state = chat.forkState
    if (state !== undefined && state.sessionId !== chat.sessionId) state = undefined
    if ((normalized === 'next' || normalized === 'prev') && state !== undefined) {
      const pages = Math.max(1, Math.ceil(state.nodes.length / FORK_PAGE_SIZE))
      const delta = normalized === 'next' ? 1 : -1
      const target = state.page + delta
      if (target < 0) {
        await this.send(chat, '已经是第一页。')
        return
      }
      if (target >= pages) {
        await this.send(chat, '已经是最后一页。')
        return
      }
      state.page = target
      await this.renderForkNodes(chat)
      return
    }
    if (/^\d+$/.test(normalized)) {
      if (state === undefined) {
        state = await this.loadForkState(chat)
        if (state === undefined) return
        chat.forkState = state
      }
      const index = Number(normalized)
      const node = state.nodes[index - 1]
      if (node === undefined) {
        await this.send(chat, `该序号无效，请回复 /fork 查看已完成节点（1-${state.nodes.length}）。`)
        return
      }
      await this.forkAtNode(chat, node, index)
      return
    }
    if (normalized.length > 0) {
      await this.send(chat, '用法：/fork 查看节点列表；/fork <序号> 分叉对应节点；/fork next / prev 翻页。')
      return
    }
    state = await this.loadForkState(chat)
    if (state === undefined) return
    if (state.nodes.length === 0) {
      await this.send(chat, '当前会话还没有已完成的轮次，无法分叉。完成至少一轮对话后再试。')
      return
    }
    chat.forkState = state
    await this.renderForkNodes(chat)
  },
  async loadForkState(chat) {
    let result
    try {
      result = await this.readForkNodes(chat.sessionId)
    } catch (error) {
      await this.send(chat, `读取会话节点失败：${truncate(errorMessage(error), 300)}`)
      return undefined
    }
    if (!result.supported) {
      await this.send(chat, '当前 DSH 不支持分叉会话。')
      return undefined
    }
    return { sessionId: chat.sessionId, nodes: result.nodes, page: 0, truncated: result.truncated }
  },
  async renderForkNodes(chat) {
    const state = chat.forkState
    if (state === undefined) return
    const pages = Math.max(1, Math.ceil(state.nodes.length / FORK_PAGE_SIZE))
    const page = Math.min(Math.max(state.page, 0), pages - 1)
    state.page = page
    const slice = state.nodes.slice(page * FORK_PAGE_SIZE, (page + 1) * FORK_PAGE_SIZE)
    const lines = [
      `**🍴 分叉节点：${escapeBold(sessionLabelForChat(chat))}**（第 ${page + 1}/${pages} 页）`,
      '选择已完成的轮次，将以其为结尾复刻出一个独立的新会话。',
      '',
    ]
    slice.forEach((node, offset) => {
      const index = page * FORK_PAGE_SIZE + offset + 1
      const prompt = node.prompt || '（无文本提问）'
      const response = node.response ? ` → ${truncate(node.response, 36)}` : ''
      const label = `🍴 第${node.turn ?? '?'}轮：${truncate(prompt, 36)}${response}`
      lines.push(cmdInputTag(`/fork ${index}`, label))
    })
    if (state.truncated) lines.push('', '（历史较长，仅列出最近读取到的节点）')
    const controls = []
    if (page > 0) controls.push({ label: '上一页', data: '/fork prev' })
    if (page < pages - 1) controls.push({ label: '下一页', data: '/fork next' })
    await this.sendMenu(chat, lines.join('\n'), [], controls)
  },
  async forkAtNode(chat, node, index) {
    const sourceId = chat.sessionId
    let items = []
    try {
      const value = await this.ctx.sessionController.list({}, AbortSignal.timeout(20_000))
      items = Array.isArray(value?.items) ? value.items : []
    } catch {
      items = []
    }
    const source = items.find((item) => String(item.sessionId) === String(sourceId))
    const sourceTitle = source !== undefined
      ? sessionLabel(source)
      : (chat.sessionTitle ?? `会话 ${sessionShortId(sourceId)}`)
    let childId
    try {
      const result = await this.ctx.sessionController.fork({ sessionId: sourceId, atSeq: node.boundary })
      childId = String(result?.sessionId ?? '')
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined
      if (code === 'session/fork-unavailable') {
        await this.send(chat, '该节点已不可分叉（会话没有已完成的轮次），请回复 /fork 刷新节点列表。')
        return
      } else if (code === 'session/migration-required') {
        await this.send(chat, '该会话需要先在 DSH 中打开并完成迁移，之后才能分叉。')
        return
      } else if (code === 'session/workspace-attach-failed' && typeof error.details?.sessionId === 'string') {
        // The Host already created the child before attaching it to a workspace failed.
        childId = error.details.sessionId
      } else {
        await this.send(chat, `分叉失败：${truncate(errorMessage(error), 300)}`)
        return
      }
    }
    if (childId.length === 0) {
      await this.send(chat, '分叉失败：DSH 没有返回新会话。')
      return
    }
    // Give the child its own title, matching the DSH desktop fork.
    const taken = new Set(items.map((item) => sessionLabel(item)))
    const title = nextForkTitle(sourceTitle, taken)
    if (typeof this.ctx.sessionController.rename === 'function') {
      try {
        await this.ctx.sessionController.rename({ sessionId: childId, title })
      } catch (error) {
        this.log('warn', `rename fork child failed: ${errorMessage(error)}`)
      }
    }
    chat.forkState = undefined
    await this.send(chat, `🍴 已从第 ${node.turn ?? index} 轮分叉出新会话，正在进入…`)
    await this.selectSessionById(chat, childId, chat.workspaceId)
  },
}

function sessionLabelForChat(chat) {
  return chat.sessionTitle ?? `会话 ${sessionShortId(chat.sessionId)}`
}

function escapeBold(value) {
  return String(value ?? '').replace(/\*/g, '\\*')
}
