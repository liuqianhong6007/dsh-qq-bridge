#!/usr/bin/env node
/**
 * Standalone QQ Bot connectivity check.
 *
 * Usage:
 *   node scripts/check-gateway.mjs <AppID> <ClientSecret>
 * or set QQ_APP_ID and QQ_CLIENT_SECRET.
 *
 * Prints token acquisition, websocket connection, and READY, then exits.
 * Incoming C2C/group messages are printed while the check runs, so a message
 * sent to the bot during the 60-second window also verifies event delivery.
 */
import { QQGateway } from '../lib/qq-gateway.js'

const appId = process.env.QQ_APP_ID || process.argv[2] || ''
const clientSecret = process.env.QQ_CLIENT_SECRET || process.argv[3] || ''
const environment = process.env.QQ_ENV === 'sandbox' ? 'sandbox' : 'production'

if (appId.length === 0 || clientSecret.length === 0) {
  console.error('usage: node scripts/check-gateway.mjs <AppID> <ClientSecret>')
  process.exit(64)
}

const log = (level) => (...args) => console.error(`[${level}]`, ...args)
const gateway = new QQGateway({
  appId,
  clientSecret,
  environment,
  logger: { info: log('info'), warn: log('warn'), error: log('error') },
  onDispatch: (type, data) => {
    const id = data?.id
    const summary = type === 'C2C_MESSAGE_CREATE'
      ? { id, openid: data?.author?.user_openid, content: data?.content }
      : type === 'GROUP_AT_MESSAGE_CREATE'
        ? { id, group: data?.group_openid, member: data?.author?.member_openid, content: data?.content }
        : { id }
    console.log(`event ${type}: ${JSON.stringify(summary)}`)
  },
})

try {
  await gateway.getAccessToken()
  console.log('token: ok')
} catch (error) {
  console.error(`token: FAILED — ${error?.message ?? error}`)
  process.exit(1)
}

gateway.start()

const deadline = setTimeout(async () => {
  clearInterval(poller)
  console.error('gateway: TIMEOUT waiting for READY')
  await gateway.stop()
  process.exit(2)
}, 60_000)
if (typeof deadline.unref === 'function') deadline.unref()

const poller = setInterval(() => {
  if (!gateway.ready) return
  clearInterval(poller)
  clearTimeout(deadline)
  console.log(`gateway: READY (session ${gateway.sessionId ?? '?'})`)
  console.log('waiting 10s for incoming messages...')
  setTimeout(async () => {
    await gateway.stop()
    process.exit(0)
  }, 10_000)
}, 300)
