import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { acquireInstanceLock, isProcessAlive } from '../lib/instance-lock.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-qq-lock-'))
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
}

test('a different host holding the same bot is rejected', () => {
  const dir = tempDir()
  try {
    const first = acquireInstanceLock({
      lockDir: dir,
      appId: 'bot-1',
      instanceId: 'environment-a',
      pid: process.pid,
      hostname: 'host-a',
    })
    assert.equal(first.ok, true)
    const second = acquireInstanceLock({
      lockDir: dir,
      appId: 'bot-1',
      instanceId: 'environment-b',
      pid: process.pid,
      hostname: 'host-b',
    })
    assert.equal(second.ok, false)
    assert.equal(second.holder?.instanceId, 'environment-a')
    first.release()
    const third = acquireInstanceLock({
      lockDir: dir,
      appId: 'bot-1',
      instanceId: 'environment-c',
      pid: process.pid,
      hostname: 'host-c',
    })
    assert.equal(third.ok, true)
    third.release()
  } finally {
    cleanup(dir)
  }
})

test('a dead lock from the same host is replaced', () => {
  const dir = tempDir()
  try {
    const file = path.join(dir, 'bot-2.lock')
    fs.writeFileSync(file, JSON.stringify({
      appId: 'bot-2',
      pid: 999_999,
      hostname: 'host-a',
      instanceId: 'dead',
      token: 'stale-token',
      startedAt: Date.now() - 60_000,
    }))
    const acquired = acquireInstanceLock({
      lockDir: dir,
      appId: 'bot-2',
      instanceId: 'new',
      pid: process.pid,
      hostname: 'host-a',
    })
    assert.equal(acquired.ok, true)
    assert.equal(acquired.token === 'stale-token', false)
    acquired.release()
  } finally {
    cleanup(dir)
  }
})

test('re-acquiring from the same process replaces the lock and old release is a no-op', () => {
  const dir = tempDir()
  try {
    const first = acquireInstanceLock({
      lockDir: dir,
      appId: 'bot-3',
      instanceId: 'reload-1',
      pid: process.pid,
      hostname: 'host-a',
    })
    assert.equal(first.ok, true)
    const second = acquireInstanceLock({
      lockDir: dir,
      appId: 'bot-3',
      instanceId: 'reload-2',
      pid: process.pid,
      hostname: 'host-a',
    })
    assert.equal(second.ok, true)
    first.release()
    assert.equal(fs.existsSync(second.file), true)
    second.release()
    assert.equal(fs.existsSync(second.file), false)
  } finally {
    cleanup(dir)
  }
})

test('different bots use independent locks', () => {
  const dir = tempDir()
  try {
    const first = acquireInstanceLock({ lockDir: dir, appId: 'bot-a', pid: process.pid, hostname: 'host-a' })
    const second = acquireInstanceLock({ lockDir: dir, appId: 'bot-b', pid: process.pid, hostname: 'host-a' })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    first.release()
    second.release()
  } finally {
    cleanup(dir)
  }
})

test('isProcessAlive recognizes the current process and a missing pid', () => {
  assert.equal(isProcessAlive(process.pid), true)
  assert.equal(isProcessAlive(999_999), false)
})
