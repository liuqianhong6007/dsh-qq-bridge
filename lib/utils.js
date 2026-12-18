import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import nodePath from 'node:path'

export function sameItems(left, right, keyOf) {
  return JSON.stringify((left ?? []).map(keyOf)) === JSON.stringify(right.map(keyOf))
}

export function asString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export function expandHomePath(value) {
  const text = asString(value)
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~' + '\\')) {
    return nodePath.join(homedir(), text.slice(2))
  }
  return text
}

export function isInsideDirectory(root, candidate) {
  const relative = nodePath.relative(root, candidate)
  return relative === ''
    || (relative !== '..'
      && !relative.startsWith(`..${nodePath.sep}`)
      && !nodePath.isAbsolute(relative))
}

export async function nearestExistingPath(target) {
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

export function sessionShortId(sessionId) {
  const text = String(sessionId ?? '')
  return text.length > 12 ? text.slice(-8) : text
}

export function escapeCmdInput(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function modelLabel(selection) {
  if (selection === undefined || selection === null || typeof selection.model !== 'string') return '未知'
  return selection.provider ? `${selection.model}（${selection.provider}）` : selection.model
}

export function resolveSessionDirectory(item, workspace) {
  const projected = item?.projections?.values?.workingDirectory
  if (typeof projected === 'string' && projected.trim().length > 0) return projected.trim()
  const headerCwd = item?.cwd
  if (typeof headerCwd === 'string' && headerCwd.trim().length > 0) return headerCwd.trim()
  const workspacePath = workspace?.path
  if (typeof workspacePath === 'string' && workspacePath.trim().length > 0) return workspacePath.trim()
  return ''
}

export function parseCurrentBranch(status) {
  const firstLine = String(status ?? '').split(/\r?\n/)[0]?.trim() ?? ''
  if (!firstLine.startsWith('## ')) return ''
  const summary = firstLine.slice(3).trim()
  if (summary.length === 0 || /^HEAD(?: |$)/.test(summary)) return ''
  const unborn = summary.match(/^(?:No commits yet on|Initial commit on) (.+)$/)
  return unborn !== null ? unborn[1] : summary
}

export function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.map((item) => asString(String(item ?? ''))).filter((item) => item.length > 0)
}

export function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.floor(number)))
}

export function sessionLabel(item) {
  const projected = item?.projections?.values?.title
  if (typeof projected === 'string' && projected.trim().length > 0) return projected.trim()
  if (item?.blank === true) return '空白会话'
  const id = typeof item?.sessionId === 'string' ? item.sessionId : ''
  return id.length > 0 ? `会话 ${id.slice(-6)}` : '未命名会话'
}

export function parseIndex(text, length) {
  if (!/^\d{1,3}$/.test(text)) return undefined
  const value = Number(text)
  if (!Number.isInteger(value) || value < 1 || value > length) return undefined
  return value - 1
}
