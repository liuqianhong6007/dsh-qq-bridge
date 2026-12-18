import { truncate } from './format.js'
import { escapeCmdInput } from './utils.js'

import { parseIndex } from './utils.js'

export function parseQuestionAnswer(question, raw) {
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

export const questionMethods = {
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
  },
  cancelUserQuestion(chat) {
    const state = chat.userQuestion
    if (state === undefined || state.settled) return
    state.settle('reject', new Error('ask_user_question was cancelled'))
  },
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
  },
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
  },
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
}
