/**
 * Minimal QQ Bot (QQ 开放平台 / Official Bot v2) client.
 *
 * - AccessToken: POST https://bots.qq.com/app/getAppAccessToken (2h TTL)
 * - Gateway:     WebSocket with Hello / Identify / Heartbeat / Resume
 * - Messages:    POST /v2/users/{openid}/messages and /v2/groups/{group_openid}/messages
 *
 * Uses only the WebSocket and fetch globals provided by the Host runtime.
 */

const PRODUCTION = {
  apiBase: 'https://api.bot.qq.com',
  wsUrl: 'wss://api.bot.qq.com/websocket/',
}

const SANDBOX = {
  apiBase: 'https://sandbox.api.sgroup.qq.com',
  wsUrl: 'wss://sandbox.api.sgroup.qq.com/websocket/',
}

export const GROUP_AND_C2C_INTENT = 1 << 25

const CLOSE_CLEAR_SESSION = new Set([4006, 4007, 4009, 4008])
const CLOSE_REFRESH_TOKEN = new Set([4004])

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export class QQGateway {
  /**
   * @param {object} options
   * @param {string} options.appId
   * @param {string} options.clientSecret
   * @param {string} [options.environment] "production" | "sandbox"
   * @param {string} [options.apiBase]
   * @param {string} [options.wsUrl]
   * @param {string} [options.tokenUrl]
   * @param {number} [options.intents]
   * @param {{ info: Function, warn: Function, error: Function }} [options.logger]
   * @param {(type: string, data: any) => void} [options.onDispatch]
   */
  constructor(options) {
    this.appId = options.appId
    this.clientSecret = options.clientSecret
    this.environment = options.environment === 'sandbox' ? 'sandbox' : 'production'
    const defaults = this.environment === 'sandbox' ? SANDBOX : PRODUCTION
    this.apiBase = String(options.apiBase || defaults.apiBase).replace(/\/+$/, '')
    this.wsUrl = options.wsUrl || defaults.wsUrl
    this.tokenUrl = options.tokenUrl || 'https://bots.qq.com/app/getAppAccessToken'
    this.intents = Number.isFinite(options.intents) && options.intents > 0
      ? Math.floor(options.intents)
      : GROUP_AND_C2C_INTENT
    this.logger = options.logger || { info() {}, warn() {}, error() {} }
    this.onDispatch = options.onDispatch || (() => {})
    this.onReady = options.onReady || (() => {})

    this.stopped = true
    this.ws = undefined
    this.sessionId = undefined
    this.seq = undefined
    this.token = undefined
    this.tokenExpiresAt = 0
    this.tokenPromise = undefined
    this.heartbeatTimer = undefined
    this.heartbeatAcked = true
    this.connected = false
    this.ready = false
    this.runPromise = undefined
    this.sleepTimer = undefined
    this.sleepResolve = undefined
  }

  log(level, message) {
    const fn = this.logger[level] || this.logger.info
    try {
      fn.call(this.logger, `[qq-bridge] ${message}`)
    } catch {
      // logging must never break the gateway
    }
  }

  start() {
    if (!this.stopped) return this.runPromise
    this.stopped = false
    this.runPromise = this.run().catch((error) => {
      this.log('error', `gateway loop failed: ${error?.message ?? error}`)
    })
    return this.runPromise
  }

  async stop() {
    this.stopped = true
    this.clearHeartbeat()
    this.ready = false
    this.wake()
    const socket = this.ws
    this.ws = undefined
    if (socket !== undefined) {
      try {
        socket.close(1000, 'bridge stopped')
      } catch {
        // ignore
      }
    }
    await this.runPromise?.catch(() => {})
    this.runPromise = undefined
  }

  interruptibleSleep(milliseconds) {
    return new Promise((resolve) => {
      this.sleepResolve = resolve
      this.sleepTimer = setTimeout(() => {
        this.sleepResolve = undefined
        this.sleepTimer = undefined
        resolve()
      }, milliseconds)
      if (typeof this.sleepTimer.unref === 'function') this.sleepTimer.unref()
    })
  }

  wake() {
    if (this.sleepTimer !== undefined) clearTimeout(this.sleepTimer)
    this.sleepTimer = undefined
    const resolve = this.sleepResolve
    this.sleepResolve = undefined
    resolve?.()
  }

  async run() {
    let backoff = 1000
    while (!this.stopped) {
      try {
        await this.connect()
      } catch (error) {
        this.log('warn', `connection attempt failed: ${error?.message ?? error}`)
      }
      if (this.stopped) break
      this.log('warn', `reconnecting in ${Math.round(backoff / 1000)}s`)
      await this.interruptibleSleep(backoff)
      backoff = Math.min(backoff * 2, 30000)
    }
  }

  async connect() {
    if (typeof WebSocket === 'undefined') {
      throw new Error('this Host runtime has no global WebSocket')
    }
    const token = await this.getAccessToken()
    const url = await this.getGatewayUrl()
    this.log('info', `connecting ${url}`)
    const socket = new WebSocket(url)
    this.ws = socket
    this.heartbeatAcked = true

    let opened = false
    let resolveClosed
    let helloTimer
    const closed = new Promise((resolve) => {
      resolveClosed = resolve
    })

    helloTimer = setTimeout(() => {
      if (!this.ready) {
        this.log('warn', 'gateway did not become ready in 30s; reconnecting')
        this.closeSocket(socket)
      }
    }, 30_000)
    if (typeof helloTimer.unref === 'function') helloTimer.unref()

    const cleanup = () => {
      if (helloTimer !== undefined) clearTimeout(helloTimer)
      this.clearHeartbeat()
      this.connected = false
      this.ready = false
      if (this.ws === socket) this.ws = undefined
    }

    socket.addEventListener('open', () => {
      opened = true
      this.connected = true
      this.log('info', 'websocket connected; waiting for hello')
    })

    socket.addEventListener('message', (event) => {
      const text = typeof event.data === 'string' ? event.data : String(event.data ?? '')
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        this.log('warn', 'ignored a non-JSON gateway frame')
        return
      }
      if (payload?.op === 10 && helloTimer !== undefined) {
        clearTimeout(helloTimer)
        helloTimer = undefined
      }
      this.handleFrame(socket, token, payload).catch((error) => {
        this.log('error', `frame handling failed: ${error?.message ?? error}`)
      })
    })

    socket.addEventListener('error', () => {
      // Close always follows; avoid duplicate logging here.
    })

    socket.addEventListener('close', (event) => {
      cleanup()
      const code = Number(event?.code)
      this.log('warn', `websocket closed (code ${Number.isFinite(code) ? code : '?'})`)
      if (CLOSE_CLEAR_SESSION.has(code)) {
        this.sessionId = undefined
        this.seq = undefined
        this.ready = false
      }
      if (CLOSE_REFRESH_TOKEN.has(code)) {
        this.token = undefined
        this.tokenExpiresAt = 0
      }
      resolveClosed()
    })

    await closed
    if (!opened) {
      this.log('warn', 'websocket never opened')
    }
  }

  async handleFrame(socket, token, payload) {
    const op = payload?.op
    if (op === 10) {
      const interval = Number(payload?.d?.heartbeat_interval) || 45000
      await this.authenticate(socket, token)
      this.beginHeartbeat(socket, interval)
      return
    }
    if (op === 11) {
      this.heartbeatAcked = true
      return
    }
    if (op === 1) {
      this.sendFrame(socket, { op: 1, d: this.seq ?? null })
      return
    }
    if (op === 7) {
      this.log('warn', 'gateway asked for a reconnect')
      this.closeSocket(socket)
      return
    }
    if (op === 9) {
      this.log('warn', 'invalid session; a full identify is required')
      this.sessionId = undefined
      this.seq = undefined
      this.ready = false
      this.closeSocket(socket)
      return
    }
    if (op !== 0) return

    if (typeof payload.s === 'number') this.seq = payload.s
    const type = payload.t
    if (type === 'READY') {
      this.sessionId = payload?.d?.session_id
      this.ready = true
      this.log('info', `ready as bot ${payload?.d?.user?.username ?? ''}`.trim())
      this.notifyReady(false)
      return
    }
    if (type === 'RESUMED') {
      this.ready = true
      this.log('info', 'session resumed')
      this.notifyReady(true)
      return
    }
    if (typeof type === 'string' && type.length > 0) {
      try {
        this.onDispatch(type, payload.d)
      } catch (error) {
        this.log('error', `dispatch handler failed for ${type}: ${error?.message ?? error}`)
      }
    }
  }

  notifyReady(resumed) {
    try {
      Promise.resolve(this.onReady({ resumed })).catch((error) => {
        this.log('warn', `ready handler failed: ${error?.message ?? error}`)
      })
    } catch (error) {
      this.log('warn', `ready handler failed: ${error?.message ?? error}`)
    }
  }

  async authenticate(socket, token) {
    if (this.sessionId !== undefined && this.seq !== undefined) {
      this.log('info', 'resuming gateway session')
      this.sendFrame(socket, {
        op: 6,
        d: {
          token: `QQBot ${token}`,
          session_id: this.sessionId,
          seq: this.seq,
        },
      })
      return
    }
    this.log('info', 'identifying gateway session')
    this.sendFrame(socket, {
      op: 2,
      d: {
        token: `QQBot ${token}`,
        intents: this.intents,
        shard: [0, 1],
        properties: {
          $os: 'linux',
          $browser: 'dsh-qq-bridge',
          $device: 'dsh-qq-bridge',
        },
      },
    })
  }

  beginHeartbeat(socket, interval) {
    this.clearHeartbeat()
    const period = Math.max(5000, Math.floor(interval))
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket) return
      if (!this.heartbeatAcked) {
        this.log('warn', 'heartbeat was not acknowledged; reconnecting')
        this.closeSocket(socket)
        return
      }
      this.heartbeatAcked = false
      try {
        this.sendFrame(socket, { op: 1, d: this.seq ?? null })
      } catch (error) {
        this.log('warn', `heartbeat send failed: ${error?.message ?? error}`)
        this.closeSocket(socket)
      }
    }, period)
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref()
  }

  clearHeartbeat() {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  sendFrame(socket, payload) {
    if (socket === undefined || socket.readyState !== 1) {
      throw new Error('websocket is not open')
    }
    socket.send(JSON.stringify(payload))
  }

  closeSocket(socket) {
    try {
      socket.close(4000, 'reconnect')
    } catch {
      // ignore
    }
  }

  async getGatewayUrl() {
    if (this.wsUrl) return this.wsUrl
    const result = await this.apiRequest('GET', '/gateway')
    if (!result || typeof result.url !== 'string' || result.url.length === 0) {
      throw new Error('gateway response did not contain a url')
    }
    return result.url
  }

  async getAccessToken(force = false) {
    if (!force && this.token !== undefined && Date.now() < this.tokenExpiresAt - 300_000) {
      return this.token
    }
    if (this.tokenPromise !== undefined) return this.tokenPromise
    this.tokenPromise = (async () => {
      const response = await fetch(this.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: this.appId, clientSecret: this.clientSecret }),
        signal: AbortSignal.timeout(15_000),
      })
      const text = await response.text()
      let data
      try {
        data = text ? JSON.parse(text) : {}
      } catch {
        data = {}
      }
      if (!response.ok || typeof data.access_token !== 'string' || data.access_token.length === 0) {
        const detail = data.message ?? data.msg ?? text.slice(0, 200)
        throw new Error(`access token request failed (${response.status}): ${detail}`)
      }
      const expiresIn = Number(data.expires_in) || 7200
      this.token = data.access_token
      this.tokenExpiresAt = Date.now() + expiresIn * 1000
      this.log('info', `access token acquired (ttl ${expiresIn}s)`)
      return this.token
    })()
    try {
      return await this.tokenPromise
    } finally {
      this.tokenPromise = undefined
    }
  }

  async apiRequest(method, path, body, attempt = 0) {
    const token = await this.getAccessToken()
    const headers = {
      Authorization: `QQBot ${token}`,
      'Content-Type': 'application/json',
    }
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(20_000),
    }
    if (body !== undefined) init.body = JSON.stringify(body)
    const response = await fetch(`${this.apiBase}${path}`, init)
    const text = await response.text()
    let data
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { raw: text }
    }

    if (response.status === 401 && attempt === 0) {
      this.token = undefined
      this.tokenExpiresAt = 0
      return this.apiRequest(method, path, body, 1)
    }
    if ((response.status === 429 || response.status >= 500) && attempt === 0) {
      await sleep(1000)
      return this.apiRequest(method, path, body, 1)
    }
    if (!response.ok) {
      const code = data?.code
      const message = data?.message ?? data?.msg ?? text.slice(0, 300)
      const error = new Error(`QQ API ${method} ${path} failed (${response.status}${code ? `/${code}` : ''}): ${message}`)
      error.status = response.status
      error.code = code
      error.path = path
      throw error
    }
    return data
  }

  /**
   * Send one Markdown message (msg_type 2).
   * @param {{ kind: 'user', openid: string } | { kind: 'group', groupOpenid: string }} scope
   * @param {string} content
   * @param {{ msgId?: string, msgSeq?: number }} [options]
   */
  async sendMarkdown(scope, content, options = {}) {
    const text = String(content ?? '').trim()
    if (text.length === 0) throw new Error('refusing to send an empty markdown message')
    if (!scope || typeof scope !== 'object') throw new Error('missing QQ message scope')

    const body = { msg_type: 2, markdown: { content: text } }
    if (options.keyboard !== undefined && options.keyboard !== null) {
      body.keyboard = options.keyboard
    }
    if (typeof options.msgId === 'string' && options.msgId.length > 0) {
      body.msg_id = options.msgId
      body.msg_seq = Number.isInteger(options.msgSeq) && options.msgSeq > 0 ? options.msgSeq : 1
    }
    return this.apiRequest('POST', this.messagePath(scope), body)
  }

  mediaPath(scope) {
    if (scope.kind === 'group') {
      return `/v2/groups/${encodeURIComponent(scope.groupOpenid)}/files`
    }
    if (scope.kind === 'user') {
      return `/v2/users/${encodeURIComponent(scope.openid)}/files`
    }
    throw new Error(`unsupported QQ scope kind: ${String(scope.kind)}`)
  }

  /**
   * Upload one image or file for later media delivery.
   * @param {{ kind: 'user', openid: string } | { kind: 'group', groupOpenid: string }} scope
   * @param {{ fileType: number, data: Buffer, name: string }} media
   */
  async uploadMedia(scope, media) {
    if (!scope || typeof scope !== 'object') throw new Error('missing QQ message scope')
    const fileType = Number(media?.fileType)
    if (!Number.isInteger(fileType) || fileType < 1 || fileType > 4) {
      throw new Error(`invalid QQ media file type: ${String(media?.fileType)}`)
    }
    const body = { file_type: fileType, srv_send_msg: false }
    if (typeof media.url === 'string' && /^https?:\/\//i.test(media.url)) {
      body.url = media.url
    } else {
      if (!Buffer.isBuffer(media.data) || media.data.length === 0) {
        throw new Error('QQ media upload requires non-empty file data')
      }
      body.file_name = String(media.name ?? 'file')
      body.file_data = media.data.toString('base64')
    }
    return this.apiRequest('POST', this.mediaPath(scope), body)
  }

  /**
   * Send one rich-media message (msg_type 7) using a file_info from uploadMedia.
   * @param {{ kind: 'user', openid: string } | { kind: 'group', groupOpenid: string }} scope
   * @param {string} fileInfo
   * @param {{ msgId?: string, msgSeq?: number }} [options]
   */
  async sendMedia(scope, fileInfo, options = {}) {
    if (!scope || typeof scope !== 'object') throw new Error('missing QQ message scope')
    if (typeof fileInfo !== 'string' || fileInfo.length === 0) throw new Error('missing QQ media file_info')
    const body = { msg_type: 7, media: { file_info: fileInfo } }
    if (typeof options.msgId === 'string' && options.msgId.length > 0) {
      body.msg_id = options.msgId
      body.msg_seq = Number.isInteger(options.msgSeq) && options.msgSeq > 0 ? options.msgSeq : 1
    }
    return this.apiRequest('POST', this.messagePath(scope), body)
  }

  messagePath(scope) {
    if (scope.kind === 'group') {
      return `/v2/groups/${encodeURIComponent(scope.groupOpenid)}/messages`
    }
    if (scope.kind === 'user') {
      return `/v2/users/${encodeURIComponent(scope.openid)}/messages`
    }
    throw new Error(`unsupported QQ scope kind: ${String(scope.kind)}`)
  }

  /**
   * Send one plain-text message.
   * @param {{ kind: 'user', openid: string } | { kind: 'group', groupOpenid: string }} scope
   * @param {string} content
   * @param {{ msgId?: string, msgSeq?: number }} [options]
   */
  async sendText(scope, content, options = {}) {
    const text = String(content ?? '').trim()
    if (text.length === 0) throw new Error('refusing to send an empty message')
    if (!scope || typeof scope !== 'object') throw new Error('missing QQ message scope')

    const body = { content: text, msg_type: 0 }
    if (typeof options.msgId === 'string' && options.msgId.length > 0) {
      body.msg_id = options.msgId
      body.msg_seq = Number.isInteger(options.msgSeq) && options.msgSeq > 0 ? options.msgSeq : 1
    }
    return this.apiRequest('POST', this.messagePath(scope), body)
  }
}
