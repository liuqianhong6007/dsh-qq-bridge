/**
 * Per-bot, per-host single-instance lock.
 *
 * The lock is an exclusive file under `lockDir` keyed by AppID. It prevents two
 * DSH processes/profiles on the same host from connecting the same QQ bot at
 * the same time. It does NOT coordinate across machines; use one bot per
 * environment for that.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

/** Whether a process id currently exists on this host. */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function lockFile(lockDir, appId) {
  const safe = String(appId ?? '').replace(/[^A-Za-z0-9._-]/g, '_') || 'bot'
  return path.join(lockDir, `${safe}.lock`)
}

function release(file, token) {
  try {
    const holder = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (holder?.token === token) fs.unlinkSync(file)
  } catch {
    // already gone or unreadable; nothing to clean
  }
}

/**
 * Try to acquire the instance lock for one bot.
 * @param {object} options
 * @param {string} options.lockDir directory that holds lock files
 * @param {string} options.appId QQ Bot AppID
 * @param {string} [options.instanceId] human-readable owner label
 * @param {number} [options.pid]
 * @param {string} [options.hostname]
 * @returns {{ok: true, file: string, token: string, release: () => void} | {ok: false, file: string, holder?: object}}
 */
export function acquireInstanceLock(options) {
  const lockDir = options.lockDir
  const appId = String(options.appId ?? '')
  const instanceId = options.instanceId ?? ''
  const pid = options.pid ?? process.pid
  const host = options.hostname ?? os.hostname()
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  const file = lockFile(lockDir, appId)
  const token = randomUUID()
  const payload = { appId, pid, hostname: host, instanceId, token, startedAt: Date.now() }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify(payload))
      } finally {
        fs.closeSync(fd)
      }
      return { ok: true, file, token, release: () => release(file, token) }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let holder
      try {
        holder = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {
        holder = undefined
      }
      const sameProcess = holder?.hostname === host && holder?.pid === pid
      const stale = holder === undefined
        || sameProcess
        || (holder.hostname === host && !isProcessAlive(holder.pid))
      if (!stale) return { ok: false, file, holder }
      try {
        fs.unlinkSync(file)
      } catch (unlinkError) {
        if (unlinkError?.code !== 'ENOENT') throw unlinkError
      }
    }
  }
  return { ok: false, file }
}
