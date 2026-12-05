#!/usr/bin/env node
/**
 * Local mock of the QQ Bot gateway + message API, used to verify the bridge
 * end-to-end without real QQ credentials.
 *
 * Run under the DSH Electron-as-Node runtime (it needs the `ws` package that
 * ships inside DSH):
 *
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/mock-qq-server.mjs
 *
 * The bridge is pointed at http://127.0.0.1:18123 via its plugin config.
 */
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'

const PORT = Number(process.env.MOCK_QQ_PORT || 18123)
const HOST = '127.0.0.1'
const SCENARIO = process.env.MOCK_QQ_SCENARIO === 'group' ? 'group' : 'c2c'
const INSTALL_DIR = process.env.DSH_INSTALL_DIR
const REPORT = path.join(import.meta.dirname, 'mock-report.json')

const requireFromDsh = createRequire(path.join(INSTALL_DIR ?? process.cwd(), 'index.js'))
let WebSocketServer
try {
  ({ WebSocketServer } = requireFromDsh('ws'))
} catch (error) {
  console.error(`cannot load ws from DSH installation: ${error.message}`)
  process.exit(1)
}

const outbound = []
const events = []
const result = {
  steps: [],
  outbound: [],
  error: undefined,
}

function log(message) {
  console.log(`[mock] ${message}`)
}

function step(name, detail = '') {
  result.steps.push({ name, detail, at: new Date().toISOString() })
  log(`STEP ${name}${detail ? ` — ${detail}` : ''}`)
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

const server = http.createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  let body = {}
  try {
    body = raw ? JSON.parse(raw) : {}
  } catch {
    body = { raw }
  }

  if (request.method === 'POST' && request.url === '/token') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ access_token: 'mock-access-token', expires_in: '7200' }))
    return
  }

  if (request.method === 'GET' && request.url === '/gateway') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ url: `ws://${HOST}:${PORT}/websocket` }))
    return
  }

  if (request.method === 'POST' && /^\/v2\/(users|groups)\/[^/]+\/messages$/.test(request.url)) {
    outbound.push({ path: request.url, body, at: Date.now() })
    result.outbound.push({ path: request.url, body })
    log(`HTTP ${request.url} content=${JSON.stringify(body.content ?? '').slice(0, 140)} msg_seq=${body.msg_seq ?? '-'}`)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ id: `mock-out-${outbound.length}`, timestamp: String(Date.now()) }))
    return
  }

  response.writeHead(404, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ code: 404, message: 'not found' }))
})

const wss = new WebSocketServer({ server, path: '/websocket' })
let sequence = 0
let scenarioStarted = false

function sendFrame(socket, payload) {
  try {
    socket.send(JSON.stringify(payload))
  } catch {
    // connection closed
  }
}

function sendEvent(socket, content, id) {
  sequence += 1
  const payload = {
    op: 0,
    s: sequence,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id,
      content,
      author: { user_openid: 'mock-user' },
      timestamp: new Date().toISOString(),
    },
  }
  events.push({ id, content })
  log(`WS event ${id}: ${JSON.stringify(content)}`)
  sendFrame(socket, payload)
}

function sendGroupEvent(socket, content, id) {
  sequence += 1
  const payload = {
    op: 0,
    s: sequence,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id,
      content,
      group_openid: 'mock-group',
      author: { member_openid: 'mock-member' },
      timestamp: new Date().toISOString(),
    },
  }
  events.push({ id, content, group: 'mock-group' })
  log(`WS group event ${id}: ${JSON.stringify(content)}`)
  sendFrame(socket, payload)
}

wss.on('connection', (socket) => {
  log('websocket connected; sending hello')
  sendFrame(socket, { op: 10, d: { heartbeat_interval: 45000 } })
  socket.on('message', (raw) => {
    let payload
    try {
      payload = JSON.parse(String(raw))
    } catch {
      return
    }
    if (payload.op === 2) {
      log('identify received; sending READY')
      sendFrame(socket, {
        op: 0,
        s: ++sequence,
        t: 'READY',
        d: { session_id: 'mock-session', user: { id: 'mock-bot', username: 'mock-bot' } },
      })
      if (!scenarioStarted) {
        scenarioStarted = true
        void runScenario(socket).catch((error) => {
          result.error = error.stack ?? String(error)
          console.error(`[mock] scenario FAILED: ${error.stack ?? error}`)
          finish(1)
        })
      }
      return
    }
    if (payload.op === 6) {
      log('resume received; sending RESUMED')
      sendFrame(socket, { op: 0, s: ++sequence, t: 'RESUMED', d: '' })
      return
    }
    if (payload.op === 1) {
      sendFrame(socket, { op: 11 })
    }
  })
})

function waitForText(needle, timeoutMs = 15000, from = 0, pathPrefix) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const poll = () => {
      for (let index = from; index < outbound.length; index += 1) {
        const entry = outbound[index]
        if (pathPrefix !== undefined && !String(entry?.path ?? '').startsWith(pathPrefix)) continue
        const content = String(entry?.body?.content ?? '')
        if (content.includes(needle)) {
          entry.consumed = true
          resolve({ index, content })
          return
        }
      }
      if (Date.now() > deadline) {
        reject(new Error(`timed out waiting for outbound text: ${needle}`))
        return
      }
      setTimeout(poll, 150)
    }
    poll()
  })
}

function nextCursor() {
  return outbound.length
}

async function runGroupScenario(socket) {
  const prefix = '/v2/groups/mock-group/messages'
  await sleep(400)

  sendGroupEvent(socket, '你好', 'mock-g1')
  const menu = await waitForText('选择工作区', 15000, 0, prefix)
  step('group workspace menu received', menu.content.slice(0, 120))

  sendGroupEvent(socket, '1', 'mock-g2')
  const list = await waitForText('回复序号进入会话', 15000, 0, prefix)
  step('group session list received', list.content.slice(0, 120))

  sendGroupEvent(socket, 'b', 'mock-g3')
  await waitForText('选择工作区', 15000, 0, prefix)
  step('group back to workspace menu')

  result.ok = true
  result.scenario = 'group'
  result.reply = menu.content
  finish(0)
}

async function runScenario(socket) {
  if (SCENARIO === 'group') return runGroupScenario(socket)
  await sleep(400)

  sendEvent(socket, '你好', 'mock-1')
  await waitForText('选择工作区')
  step('workspace menu received')

  sendEvent(socket, '1', 'mock-2')
  const sessionList = await waitForText('会话')
  step('session list received', sessionList.content.slice(0, 120))

  let selectedExisting = false
  if (!sessionList.content.includes('暂无会话')) {
    sendEvent(socket, '1', 'mock-3')
    await waitForText('已进入会话')
    step('existing session selected and bound')

    sendEvent(socket, '/status', 'mock-4')
    await waitForText('状态：')
    step('status replied')

    sendEvent(socket, '/end', 'mock-5')
    await waitForText('已结束当前会话')
    step('existing session unbound')
    selectedExisting = true
  }

  // Create a fresh session so the test never writes into an existing chat.
  sendEvent(socket, '/workspace', 'mock-6')
  await waitForText('选择工作区')
  sendEvent(socket, '1', 'mock-7')
  await waitForText('回复序号进入会话')
  sendEvent(socket, '0', 'mock-8')
  await waitForText('已新建会话')
  step('fresh session created')

  const prompt = '只回复一句：连接成功。不要调用任何工具。'
  sendEvent(socket, prompt, 'mock-9')
  await waitForText('已发送')
  step('prompt accepted')

  const reply = await waitForText('🤖', 300000, nextCursor() - 10)
  step('assistant reply received', reply.content.slice(0, 200))

  result.ok = true
  result.selectedExisting = selectedExisting
  result.prompt = prompt
  result.reply = reply.content
  finish(0)
}

function finish(code) {
  fs.writeFileSync(REPORT, `${JSON.stringify(result, null, 2)}\n`)
  log(`report written to ${REPORT}`)
  try {
    wss.close()
    server.close()
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(code), 300)
}

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT} (ws /websocket)`)
  log('waiting for the DSH qq-bridge plugin to connect...')
})

setTimeout(() => {
  if (!scenarioStarted) {
    result.error = 'no gateway connection from the plugin'
    console.error('[mock] TIMEOUT: plugin never connected')
    finish(2)
  }
}, 90_000).unref()
