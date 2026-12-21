/**
 * Pure formatting helpers used by the QQ bridge.
 * No DSH imports: this module is testable with a plain Node runtime.
 */

/** Convert an unknown thrown value into a short single-line message. */
/** Build a QQ inline command input tag with URL-encoded, length-limited attributes. */
export function cmdInputTag(command, label, maxChars = 99) {
  const text = truncate(command, 99)
  const shown = truncate(label, maxChars)
  return `<qqbot-cmd-input text="${encodeURIComponent(text)}" show="${encodeURIComponent(shown)}" reference="false"/>`
}

/** Wrap text in a Markdown code fence that cannot collide with its backticks. */
export function codeBlock(text) {
  const source = String(text ?? '')
  const runs = source.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}\n${source}\n${fence}`
}

export function errorMessage(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** Truncate a string to a maximum number of Unicode code points. */
export function truncate(value, max) {
  const text = String(value ?? '')
  if (max <= 0) return text
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, max).join('')}…`
}

/**
 * Split long text into chunks that fit one QQ message, preferring paragraph,
 * line, then space boundaries so code and prose stay readable.
 */
export function chunkText(text, maxChars) {
  const source = String(text ?? '')
  if (source.length === 0) return []
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 1500
  const chars = Array.from(source)
  if (chars.length <= limit) return [source]

  const chunks = []
  let rest = chars
  while (rest.length > 0) {
    if (rest.length <= limit) {
      chunks.push(rest.join(''))
      break
    }
    const lowest = Math.floor(limit * 0.6)
    let cut = -1
    for (let index = limit - 1; index >= lowest; index--) {
      if (rest[index] === '\n' && rest[index - 1] === '\n') {
        cut = index + 1
        break
      }
    }
    if (cut < 0) {
      for (let index = limit - 1; index >= lowest; index--) {
        if (rest[index] === '\n') {
          cut = index + 1
          break
        }
      }
    }
    if (cut < 0) {
      for (let index = limit - 1; index >= lowest; index--) {
        if (rest[index] === ' ' || rest[index] === '\t' || rest[index] === '，' || rest[index] === '。') {
          cut = index + 1
          break
        }
      }
    }
    if (cut <= 0) cut = limit
    chunks.push(rest.slice(0, cut).join(''))
    rest = rest.slice(cut)
  }
  return chunks
}

/** Read the visible text of an assistant or user message content list. */
export function extractText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

/** A short human notice for one turn/end reason. */
export function turnEndNotice(reason) {
  const kind = reason && typeof reason === 'object' ? reason.kind : undefined
  switch (kind) {
    case 'completed':
      return '(本轮没有文本输出)'
    case 'aborted':
      return '⏹ 本轮已结束。'
    case 'blocked':
      return '⛔ 本轮被阻止，未产生回复。'
    case 'error':
      return `⚠️ 本轮出错：${truncate(errorMessage(reason.error), 300)}`
    case 'max-tokens':
      return '⚠️ 输出达到模型长度上限，本轮提前结束。'
    case 'interrupted':
      return '⏹ 本轮被中断。'
    case 'forked':
      return '⏹ 本轮已分叉结束。'
    default:
      return ''
  }
}

/** Format a millisecond timestamp for menu rows. */
export function formatRelativeTime(milliseconds, now = Date.now()) {
  if (!Number.isFinite(milliseconds) || !Number.isFinite(now)) return ''
  const delta = Math.max(0, now - milliseconds)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  const month = 30 * day
  const year = 365 * day
  if (delta < minute) return '刚刚'
  if (delta < hour) return `${Math.floor(delta / minute)}分钟`
  if (delta < day) return `${Math.floor(delta / hour)}小时`
  if (delta < month) return `${Math.floor(delta / day)}天`
  if (delta < year) return `${Math.floor(delta / month)}个月`
  return `${Math.floor(delta / year)}年`
}
