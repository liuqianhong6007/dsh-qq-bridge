import { cmdInputTag, codeBlock, errorMessage, truncate } from './format.js'
import { asString } from './utils.js'

const JOB_OUTPUT_LIMIT = 3000

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function jobState(job) {
  if (job?.status === 'completed' && Number.isFinite(job.exitCode) && job.exitCode !== 0) {
    return { icon: '❌', text: '失败' }
  }
  const states = {
    running: { icon: '⏳', text: '运行中' },
    stopping: { icon: '⏹️', text: '停止中' },
    completed: { icon: '✅', text: '已完成' },
    killed: { icon: '🛑', text: '已取消' },
    failed: { icon: '❌', text: '失败' },
  }
  return states[job?.status] ?? { icon: '❔', text: oneLine(job?.status) || '未知' }
}

function isActiveJob(job) {
  return job?.status === 'running' || job?.status === 'stopping'
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000))
  if (total < 1) return '<1s'
  if (total < 60) return `${total}s`
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`
}

function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value < 0) return ''
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

function jobElapsed(job) {
  if (!Number.isFinite(job?.startedAt)) return ''
  const end = Number.isFinite(job.finishedAt) ? job.finishedAt : Date.now()
  return formatDuration(end - job.startedAt)
}

function jobDetails(job) {
  const state = jobState(job)
  const details = [state.text]
  if (job.progress) details.push(oneLine(job.progress))
  if (job.detail) details.push(oneLine(job.detail))
  if (Number.isFinite(job.exitCode)) details.push(`exit ${job.exitCode}`)
  const elapsed = jobElapsed(job)
  if (elapsed) details.push(isActiveJob(job) ? `已运行 ${elapsed}` : `耗时 ${elapsed}`)
  if (Number(job.output?.total) > 0) details.push(`输出 ${formatBytes(job.output.total)}`)
  return details.filter((part) => part.length > 0).join(' · ')
}

function sortJobs(jobs) {
  return [...jobs].sort((left, right) => {
    const leftActive = isActiveJob(left)
    const rightActive = isActiveJob(right)
    if (leftActive !== rightActive) return leftActive ? -1 : 1
    const leftTime = leftActive ? (left.startedAt ?? 0) : (left.finishedAt ?? left.startedAt ?? 0)
    const rightTime = rightActive ? (right.startedAt ?? 0) : (right.finishedAt ?? right.startedAt ?? 0)
    return rightTime - leftTime
  })
}

function jobName(job) {
  return oneLine(job?.label || job?.kind || job?.id || '后台任务')
}

export const jobMethods = {
  async jobService() {
    if (typeof this.ctx.get !== 'function') return undefined
    try {
      return this.ctx.get('jobs')
    } catch {
      return undefined
    }
  },
  async statusJobsLine(chat) {
    if (chat.sessionId === undefined) return undefined
    const service = await this.jobService()
    if (typeof service?.list !== 'function') return undefined
    let jobs
    try {
      jobs = await service.list(chat.sessionId)
    } catch {
      return undefined
    }
    if (!Array.isArray(jobs) || jobs.length === 0) return undefined
    const active = jobs.filter(isActiveJob).length
    const label = active > 0
      ? `⏳ 后台任务：${active} 个运行中 / 共 ${jobs.length} 个`
      : `📋 后台任务：共 ${jobs.length} 个`
    return cmdInputTag('/jobs', label)
  },
  async showJobs(chat, service) {
    let jobs
    try {
      jobs = await service.list(chat.sessionId)
    } catch (error) {
      await this.send(chat, `读取后台任务失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    if (!Array.isArray(jobs) || jobs.length === 0) {
      await this.send(chat, '当前没有后台任务。')
      return
    }
    const sorted = sortJobs(jobs)
    const active = sorted.filter(isActiveJob).length
    const lines = [`📋 后台任务：${sorted.length} 个（${active} 个运行中）`, '']
    for (const job of sorted) {
      const state = jobState(job)
      const label = `${state.icon} ${truncate(jobName(job), 40)}`
      const show = `${label} · ${jobDetails(job)}`
      lines.push(cmdInputTag(`/jobs ${job.id}`, show))
    }
    await this.send(chat, lines.join('\n'), { markdown: true })
  },
  async showJob(chat, service, id) {
    let job
    try {
      job = await service.get(id, chat.sessionId)
    } catch {
      await this.send(chat, `没有找到后台任务：${truncate(id, 80)}`)
      return
    }
    const state = jobState(job)
    const lines = [
      `${state.icon} 后台任务`,
      `ID：${job.id}`,
      `名称：${truncate(jobName(job), 200)}`,
      `状态：${state.text}${job.progress ? ` · ${oneLine(job.progress)}` : ''}`,
    ]
    if (job.detail) lines.push(`详情：${truncate(oneLine(job.detail), 300)}`)
    if (Number.isFinite(job.exitCode)) lines.push(`退出码：${job.exitCode}`)
    if (Number.isFinite(job.startedAt)) lines.push(`开始：${new Date(job.startedAt).toLocaleString('zh-CN', { hour12: false })}`)
    const elapsed = jobElapsed(job)
    if (elapsed) lines.push(`${isActiveJob(job) ? '已运行' : '耗时'}：${elapsed}`)
    if (Number(job.output?.total) > 0) lines.push(`输出大小：${formatBytes(job.output.total)}`)

    if (Number(job.output?.total) > 0 && typeof service.readAt === 'function') {
      try {
        const from = Number.isFinite(job.output.earliest) ? job.output.earliest : 0
        const read = await service.readAt(job.id, from, chat.sessionId)
        const text = (read?.chunks ?? []).map((chunk) => asString(chunk?.text)).join('')
        const chars = Array.from(text)
        const clipped = chars.length > JOB_OUTPUT_LIMIT
        const shown = clipped ? chars.slice(-JOB_OUTPUT_LIMIT).join('') : text
        if (shown.length > 0) {
          lines.push('', clipped ? '输出（仅显示末尾）：' : '输出：', codeBlock(shown))
        }
        if (read?.lossy === true) lines.push('', '部分输出已超出保留窗口。')
      } catch (error) {
        lines.push('', `读取输出失败：${truncate(errorMessage(error), 200)}`)
      }
    }
    const actions = []
    if (isActiveJob(job)) actions.push(cmdInputTag(`/jobs stop ${job.id}`, '🛑 停止任务'))
    actions.push(cmdInputTag('/jobs', '🔄 刷新任务列表'))
    lines.push('', ...actions)
    await this.send(chat, lines.join('\n'), { markdown: true })
  },
  async stopJob(chat, service, id) {
    if (id.length === 0) {
      await this.send(chat, '用法：/jobs stop <任务ID>')
      return
    }
    try {
      await service.get(id, chat.sessionId)
      const result = await service.kill(id, chat.sessionId, 'cancelled from QQ')
      await this.send(chat, result === 'requested'
        ? `⏹ 已请求停止后台任务：${truncate(id, 80)}`
        : '该后台任务已经结束。')
    } catch (error) {
      await this.send(chat, `停止后台任务失败：${truncate(errorMessage(error), 300)}`)
    }
  },
  async runJobsCommand(chat, rest) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    const service = await this.jobService()
    if (typeof service?.list !== 'function') {
      await this.send(chat, '当前 DSH 不支持后台任务。')
      return
    }
    const arg = String(rest ?? '').trim()
    if (arg.length === 0) {
      await this.showJobs(chat, service)
      return
    }
    const stopMatch = arg.match(/^stop(?:\s+([\s\S]+))?$/i)
    if (stopMatch !== null) {
      await this.stopJob(chat, service, String(stopMatch[1] ?? '').trim())
      return
    }
    await this.showJob(chat, service, arg)
  }
}
