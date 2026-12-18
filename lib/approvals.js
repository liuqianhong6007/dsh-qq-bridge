import { truncate } from './format.js'
import { asString } from './utils.js'


export const approvalMethods = {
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
  },
  async answerApproval(chat, allow) {
    const approval = chat.approvals.shift()
    if (approval === undefined) {
      await this.send(chat, '当前没有待审批的请求。')
      return
    }
    if (typeof approval.settle === 'function') approval.settle(allow ? 'allowed-once' : 'rejected')
    await this.send(chat, allow ? `✅ 已允许工具「${approval.toolName}」一次。` : `❌ 已拒绝工具「${approval.toolName}」。`)
  },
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
}
