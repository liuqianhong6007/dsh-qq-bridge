import test from 'node:test'
import assert from 'node:assert/strict'

import {
  chunkText,
  errorMessage,
  extractText,
  formatRelativeTime,
  formatTime,
  truncate,
  turnEndNotice,
} from '../lib/format.js'
import { QQGateway } from '../lib/qq-gateway.js'

test('chunkText keeps every character and respects the limit', () => {
  const text = '第一段内容。\n\n第二段更长的内容，包含一些中文与 English words。\n第三段。'.repeat(20)
  const chunks = chunkText(text, 120)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) assert.ok(Array.from(chunk).length <= 120)
})

test('chunkText returns one chunk for short text and none for empty text', () => {
  assert.deepEqual(chunkText('hello', 100), ['hello'])
  assert.deepEqual(chunkText('', 100), [])
})

test('extractText reads only text blocks', () => {
  const content = [
    { type: 'text', text: '你好' },
    { type: 'image', attachment: { attachmentId: 'a' } },
    { type: 'text', text: '，世界' },
  ]
  assert.equal(extractText(content), '你好，世界')
  assert.equal(extractText(undefined), '')
})

test('truncate counts code points', () => {
  assert.equal(truncate('abcdef', 3), 'abc…')
  assert.equal(truncate('abc', 3), 'abc')
  assert.equal(truncate('不截断的完整内容', 0), '不截断的完整内容')
})

test('turnEndNotice covers the important reasons', () => {
  assert.equal(turnEndNotice({ kind: 'aborted' }), '⏹ 本轮已结束。')
  assert.match(turnEndNotice({ kind: 'error', error: new Error('boom') }), /boom/)
  assert.equal(turnEndNotice(undefined), '')
})

test('errorMessage never throws on odd values', () => {
  assert.equal(errorMessage(new Error('x')), 'x')
  assert.equal(errorMessage('plain'), 'plain')
  assert.equal(errorMessage({ code: 1 }), '{"code":1}')
})

test('formatTime produces a short local timestamp', () => {
  assert.match(formatTime(Date.parse('2026-12-04T21:30:00+08:00')), /^12-04 \d{2}:\d{2}$/)
})

test('formatRelativeTime uses Chinese relative units', () => {
  const now = Date.parse('2026-12-07T12:00:00+08:00')
  assert.equal(formatRelativeTime(now - 10_000, now), '刚刚')
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5分钟')
  assert.equal(formatRelativeTime(now - 2 * 60 * 60_000, now), '2小时')
  assert.equal(formatRelativeTime(now - 3 * 24 * 60 * 60_000, now), '3天')
  assert.equal(formatRelativeTime(now - 35 * 24 * 60 * 60_000, now), '1个月')
  assert.equal(formatRelativeTime(now - 400 * 24 * 60 * 60_000, now), '1年')
})

test('sendText builds the C2C passive reply', async () => {
  const gateway = new QQGateway({ appId: '1', clientSecret: 's' })
  const calls = []
  gateway.apiRequest = async (method, path, body) => {
    calls.push({ method, path, body })
    return { id: 'msg' }
  }
  await gateway.sendText({ kind: 'user', openid: 'USER' }, 'hi', { msgId: 'M1', msgSeq: 2 })
  assert.deepEqual(calls, [{
    method: 'POST',
    path: '/v2/users/USER/messages',
    body: { content: 'hi', msg_type: 0, msg_id: 'M1', msg_seq: 2 },
  }])
})

test('sendText builds the group active message', async () => {
  const gateway = new QQGateway({ appId: '1', clientSecret: 's' })
  const calls = []
  gateway.apiRequest = async (method, path, body) => {
    calls.push({ method, path, body })
    return {}
  }
  await gateway.sendText({ kind: 'group', groupOpenid: 'GROUP' }, 'hi')
  assert.deepEqual(calls, [{
    method: 'POST',
    path: '/v2/groups/GROUP/messages',
    body: { content: 'hi', msg_type: 0 },
  }])
})

test('sendText rejects an empty message', async () => {
  const gateway = new QQGateway({ appId: '1', clientSecret: 's' })
  await assert.rejects(() => gateway.sendText({ kind: 'user', openid: 'U' }, '   '))
})

test('sendMarkdown builds a C2C passive markdown message', async () => {
  const gateway = new QQGateway({ appId: '1', clientSecret: 's' })
  const calls = []
  gateway.apiRequest = async (method, path, body) => {
    calls.push({ method, path, body })
    return { id: 'msg' }
  }
  await gateway.sendMarkdown({ kind: 'user', openid: 'USER' }, '# 标题\n**粗体**', { msgId: 'M1', msgSeq: 3 })
  assert.deepEqual(calls, [{
    method: 'POST',
    path: '/v2/users/USER/messages',
    body: { msg_type: 2, markdown: { content: '# 标题\n**粗体**' }, msg_id: 'M1', msg_seq: 3 },
  }])
})

test('sendMarkdown builds a group markdown message', async () => {
  const gateway = new QQGateway({ appId: '1', clientSecret: 's' })
  const calls = []
  gateway.apiRequest = async (method, path, body) => {
    calls.push({ method, path, body })
    return {}
  }
  await gateway.sendMarkdown({ kind: 'group', groupOpenid: 'GROUP' }, '**hi**')
  assert.deepEqual(calls, [{
    method: 'POST',
    path: '/v2/groups/GROUP/messages',
    body: { msg_type: 2, markdown: { content: '**hi**' } },
  }])
})

test('sendMarkdown attaches a keyboard', async () => {
  const gateway = new QQGateway({ appId: '1', clientSecret: 's' })
  const calls = []
  gateway.apiRequest = async (method, path, body) => {
    calls.push({ method, path, body })
    return {}
  }
  const keyboard = { content: { rows: [{ buttons: [{ id: 'b0', render_data: { label: '/workspace' }, action: { type: 2, data: '/workspace' } }] }] } }
  await gateway.sendMarkdown({ kind: 'user', openid: 'U' }, '# 菜单', { keyboard })
  assert.deepEqual(calls[0].body.keyboard, keyboard)
})

test('sendMarkdown rejects an empty message', async () => {
  const gateway = new QQGateway({ appId: '1', clientSecret: 's' })
  await assert.rejects(() => gateway.sendMarkdown({ kind: 'user', openid: 'U' }, '  '))
})
