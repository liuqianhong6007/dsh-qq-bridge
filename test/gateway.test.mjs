import test from 'node:test'
import assert from 'node:assert/strict'

import { GROUP_AND_C2C_INTENT, QQGateway } from '../lib/qq-gateway.js'

function fakeSocket() {
  return {
    readyState: 1,
    sent: [],
    closed: undefined,
    send(raw) {
      this.sent.push(JSON.parse(raw))
    },
    close(code) {
      this.closed = code
    },
  }
}

test('hello triggers identify for a fresh session', async () => {
  const gateway = new QQGateway({ appId: 'a', clientSecret: 's' })
  const socket = fakeSocket()
  try {
    await gateway.handleFrame(socket, 'token-1', { op: 10, d: { heartbeat_interval: 45000 } })
    assert.deepEqual(socket.sent[0], {
      op: 2,
      d: {
        token: 'QQBot token-1',
        intents: GROUP_AND_C2C_INTENT,
        shard: [0, 1],
        properties: { $os: 'linux', $browser: 'dsh-qq-bridge', $device: 'dsh-qq-bridge' },
      },
    })
  } finally {
    gateway.clearHeartbeat()
  }
})

test('hello resumes an existing session', async () => {
  const gateway = new QQGateway({ appId: 'a', clientSecret: 's' })
  const socket = fakeSocket()
  gateway.sessionId = 'session-1'
  gateway.seq = 42
  try {
    await gateway.handleFrame(socket, 'token-2', { op: 10, d: { heartbeat_interval: 45000 } })
    assert.deepEqual(socket.sent[0], {
      op: 6,
      d: { token: 'QQBot token-2', session_id: 'session-1', seq: 42 },
    })
  } finally {
    gateway.clearHeartbeat()
  }
})

test('READY and RESUMED mark the gateway ready and track seq', async () => {
  const gateway = new QQGateway({ appId: 'a', clientSecret: 's' })
  const socket = fakeSocket()
  await gateway.handleFrame(socket, 't', {
    op: 0,
    s: 7,
    t: 'READY',
    d: { session_id: 'sess-9', user: { username: 'bot' } },
  })
  assert.equal(gateway.ready, true)
  assert.equal(gateway.sessionId, 'sess-9')
  assert.equal(gateway.seq, 7)

  gateway.ready = false
  await gateway.handleFrame(socket, 't', { op: 0, s: 9, t: 'RESUMED', d: '' })
  assert.equal(gateway.ready, true)
  assert.equal(gateway.seq, 9)
})

test('READY and RESUMED invoke the ready callback', async () => {
  const calls = []
  const gateway = new QQGateway({
    appId: 'a',
    clientSecret: 's',
    onReady: (info) => calls.push(info),
  })
  const socket = fakeSocket()
  await gateway.handleFrame(socket, 't', { op: 0, s: 1, t: 'READY', d: { session_id: 's1', user: {} } })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(calls, [{ resumed: false }])
  await gateway.handleFrame(socket, 't', { op: 0, s: 2, t: 'RESUMED', d: '' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(calls, [{ resumed: false }, { resumed: true }])
})

test('heartbeat frames are acknowledged and dispatched events reach the callback', async () => {
  const received = []
  const gateway = new QQGateway({
    appId: 'a',
    clientSecret: 's',
    onDispatch: (type, data) => received.push({ type, data }),
  })
  const socket = fakeSocket()
  gateway.heartbeatAcked = false
  await gateway.handleFrame(socket, 't', { op: 11 })
  assert.equal(gateway.heartbeatAcked, true)

  gateway.seq = 12
  await gateway.handleFrame(socket, 't', { op: 1 })
  assert.deepEqual(socket.sent[0], { op: 1, d: 12 })

  await gateway.handleFrame(socket, 't', {
    op: 0,
    s: 13,
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } },
  })
  assert.deepEqual(received, [{ type: 'C2C_MESSAGE_CREATE', data: { id: 'm1', content: 'hi', author: { user_openid: 'u1' } } }])
})

test('op 7 and op 9 close the socket, and op 9 clears the resumable session', async () => {
  const gateway = new QQGateway({ appId: 'a', clientSecret: 's' })
  const socket = fakeSocket()
  gateway.sessionId = 'sess'
  gateway.seq = 3
  await gateway.handleFrame(socket, 't', { op: 7 })
  assert.equal(socket.closed, 4000)

  const second = fakeSocket()
  await gateway.handleFrame(second, 't', { op: 9 })
  assert.equal(second.closed, 4000)
  assert.equal(gateway.sessionId, undefined)
  assert.equal(gateway.seq, undefined)
})

test('access token is cached until close to expiry', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: init?.body })
    return new Response(JSON.stringify({ access_token: 'tok-1', expires_in: '7200' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const gateway = new QQGateway({ appId: 'app', clientSecret: 'secret' })
    assert.equal(await gateway.getAccessToken(), 'tok-1')
    assert.equal(await gateway.getAccessToken(), 'tok-1')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://bots.qq.com/app/getAppAccessToken')
    assert.deepEqual(JSON.parse(calls[0].body), { appId: 'app', clientSecret: 'secret' })

    await gateway.getAccessToken(true)
    assert.equal(calls.length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('access token errors include the platform message', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ message: '机器人不存在' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  try {
    const gateway = new QQGateway({ appId: 'x', clientSecret: 'y' })
    await assert.rejects(() => gateway.getAccessToken(), /机器人不存在/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('apiRequest retries once after a 401 with a fresh token', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, auth: init?.headers?.Authorization })
    if (url.endsWith('/token')) {
      return new Response(JSON.stringify({ access_token: 'renewed', expires_in: '7200' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (calls.filter((call) => call.url.includes('/v2/users/')).length === 1) {
      return new Response(JSON.stringify({ code: 11241, message: 'expired' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ id: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const gateway = new QQGateway({
      appId: 'app',
      clientSecret: 'secret',
      tokenUrl: 'http://127.0.0.1:9/token',
      apiBase: 'http://127.0.0.1:9',
    })
    const value = await gateway.sendText({ kind: 'user', openid: 'U' }, 'hi')
    assert.deepEqual(value, { id: 'ok' })
    const messageCalls = calls.filter((call) => call.url.includes('/v2/users/'))
    assert.equal(messageCalls.length, 2)
    assert.equal(messageCalls[1].auth, 'QQBot renewed')
  } finally {
    globalThis.fetch = originalFetch
  }
})
