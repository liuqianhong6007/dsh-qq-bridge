import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import { QQ_MENU_ITEMS, QQ_PANEL_ITEMS, QQBridge, normalizeConfig } from '../index.js'
import { nextForkTitle } from '../lib/forks.js'

/** Decode the URL-encoded `show` attributes of qqbot-cmd-input tags for readable assertions. */
function decoded(text) {
  return text.replace(/show="([^"]*)"/g, (_, value) => `show="${decodeURIComponent(value)}"`)
}

function createHarness(overrides = {}) {
  const sent = []
  const prompts = []
  const workspace = {
    id: 'w1',
    title: 'misc',
    path: '/tmp/misc',
    sessionIds: ['s1', 's2'],
  }
  const sessions = [
    {
      sessionId: 's1',
      updatedAt: Date.parse('2026-12-04T10:00:00+08:00'),
      running: false,
      blank: false,
      projections: { values: { title: '修登录' } },
    },
    {
      sessionId: 's2',
      updatedAt: Date.parse('2026-12-03T10:00:00+08:00'),
      running: true,
      blank: false,
      projections: { values: { title: '写文档' } },
    },
  ]
  const gateway = {
    sendText: async (scope, text, options = {}) => {
      sent.push({ scope, text, options, markdown: false })
      return { id: `out-${sent.length}` }
    },
    sendMarkdown: async (scope, text, options = {}) => {
      sent.push({ scope, text, options, markdown: true })
      return { id: `out-${sent.length}` }
    },
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    workspaceRegistry: {
      list: () => [workspace],
      get: (id) => (id === 'w1' ? workspace : undefined),
      archivedSessionIds: [],
    },
    sessionController: {
      list: async () => ({ items: sessions }),
      create: async () => ({ sessionId: 's3' }),
      prompt: async (request) => {
        prompts.push(request)
        return { accepted: true }
      },
      events: async () => ({ records: [] }),
      state: async () => ({ running: false, pendingInput: [] }),
      cancel: () => ({ accepted: true }),
      modelCatalog: async () => ({
        default: { provider: 'p', model: 'm' },
        groups: [
          {
            id: 'p',
            name: 'Provider P',
            models: [
              {
                id: 'm',
                name: 'Model M',
                reasoning: {
                  defaultEffort: 'medium',
                  efforts: [
                    { id: 'low', name: 'Low' },
                    { id: 'medium', name: 'Medium' },
                    { id: 'high', name: 'High' },
                  ],
                },
              },
              {
                id: 'm2',
                name: 'Model M2',
                reasoning: {
                  defaultEffort: 'medium',
                  efforts: [
                    { id: 'low', name: 'Low' },
                    { id: 'high', name: 'High' },
                  ],
                },
              },
            ],
          },
        ],
      }),
      selectModel: async (request) => ({
        selected: {
          provider: request.provider,
          model: request.model,
          ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
        },
      }),
    },
    get: (name) => (
      name === 'agentDefaultModel'
        ? { currentSelection: () => ({ provider: 'p', model: 'm' }) }
        : undefined
    ),
    ...overrides.ctx,
  }
  const options = normalizeConfig({
    appId: 'app',
    clientSecret: 'secret',
    persistBindings: false,
    ...overrides.config,
  })
  const bridge = new QQBridge(ctx, gateway, options)
  const scope = { kind: 'user', openid: 'u1' }
  const chat = overrides.createChat === false ? undefined : bridge.chat('c2c:u1', scope)
  if (chat !== undefined) {
    chat.inbound = { msgId: 'in-1', at: Date.now(), replies: 0, windowMs: 60 * 60 * 1000 }
  }
  return { bridge, gateway, ctx, options, chat, scope, sent, prompts, workspace, sessions }
}

test('menu flow lists workspace, session, then prompts the chosen session', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, prompts } = harness

  await bridge.handleMessage(chat, '你好')
  assert.match(sent.at(-1).text, /选择工作区/)
  assert.match(sent.at(-1).text, /misc/)
  assert.equal(chat.menu.mode, 'workspaces')
  assert.equal(sent.at(-1).markdown, true)
  assert.match(sent.at(-1).text, /qqbot-cmd-input/)
  assert.match(sent.at(-1).text, /\/workspace misc/)
  const workspaceControls = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
  assert.equal(workspaceControls[0].action.data, '/workspace')
  assert.equal(workspaceControls[0].render_data.label, '刷新')

  await bridge.handleMessage(chat, '1')
  assert.match(sent.at(-1).text, /修登录/)
  assert.match(sent.at(-1).text, /写文档/)
  assert.equal(chat.menu.mode, 'sessions')
  assert.deepEqual(chat.menu.sessionIds, ['s1', 's2'])
  const sessionData = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.action.data)
  assert.ok(sessionData.includes('0'))
  assert.ok(sessionData.includes('b'))
  const sessionRows = sent.at(-1).options.keyboard.content.rows
  assert.equal(sessionRows[0].buttons.length, 2)
  assert.equal(sessionRows.at(-1).buttons[0].render_data.style, 0)

  await bridge.handleMessage(chat, '1')
  assert.equal(chat.sessionId, 's1')
  assert.match(sent.at(-1).text, /已进入会话/)

  await bridge.handleMessage(chat, '帮我看下登录')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 's1')
  assert.deepEqual(prompts[0].content, [{ type: 'text', text: '帮我看下登录' }])
  assert.match(sent.at(-1).text, /已发送/)
})

test('assistant output is buffered and sent on turn/end', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, 'hi')

  bridge.onSessionEvent({ id: 's1' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '第一条' }] } },
  })
  bridge.onSessionEvent({ id: 's1' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '第二条' }] } },
  })
  assert.equal(chat.awaiting !== undefined, true)

  bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await chat.sendChain
  assert.equal(chat.awaiting, undefined)
  assert.match(sent.at(-1).text, /^📍 当前会话：misc \/ 修登录/)
  assert.match(sent.at(-1).text, /第一条/)
  assert.match(sent.at(-1).text, /第二条/)
  assert.equal(sent.at(-1).markdown, true)
})

test('long assistant replies can continue with /more', async () => {
  const harness = createHarness({ config: { maxReplyChars: 200 } })
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, 'hi')
  const before = sent.length
  bridge.onSessionEvent({ id: 's1' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '长回答'.repeat(500) }] } },
  })
  bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await chat.sendChain
  const first = sent.slice(before)
  assert.equal(first.length, 5)
  assert.doesNotMatch(first.at(-1).text, /已省略/)
  const labels = first.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.render_data.label)
  assert.equal(labels.includes('继续'), true)
  assert.equal(chat.replyContinuation.parts.length > 0, true)
  await bridge.handleMessage(chat, '/more')
  await chat.sendChain
  assert.equal(chat.replyContinuation, undefined)
  assert.doesNotMatch(sent.slice(before).map((message) => message.text).join('\n'), /已省略/)
})

test('assistant image blocks are sent to QQ as rich media', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx, gateway } = harness
  const uploads = []
  const media = []
  ctx.sessionController.attachment = async () => ({ data: Buffer.from('png-bytes').toString('base64') })
  gateway.uploadMedia = async (scope, upload) => {
    uploads.push(upload)
    return { file_info: 'image-info' }
  }
  gateway.sendMedia = async (scope, fileInfo) => {
    media.push(fileInfo)
    return { id: 'm1' }
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, 'hi')
  bridge.onSessionEvent({ id: 's1' }, {
    type: 'assistant/message',
    data: {
      message: {
        content: [
          { type: 'text', text: '看这张图' },
          { type: 'image', attachment: { mediaType: 'image/png', name: 'shot.png' } },
        ],
      },
    },
  })
  bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await chat.sendChain
  assert.equal(uploads.length, 0)
  assert.equal(chat.pendingAttachments.length, 1)
  assert.match(sent.at(-1).text, /\/attach 1/)
  await bridge.handleMessage(chat, '/attach 1')
  for (let attempt = 0; attempt < 50 && media.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].fileType, 1)
  assert.equal(media[0], 'image-info')
})

test('assistant replies with local Markdown file links send the files to QQ', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace, gateway } = harness
  const dir = await fsp.mkdtemp(path.join(tmpdir(), 'qq-link-'))
  const file = path.join(dir, 'report.png')
  try {
    await fsp.writeFile(file, 'fake-image')
    workspace.path = dir
    const uploads = []
    const media = []
    gateway.uploadMedia = async (scope, upload) => {
      uploads.push(upload)
      return { file_info: 'link-info' }
    }
    gateway.sendMedia = async (scope, fileInfo) => {
      media.push(fileInfo)
      return { id: 'm1' }
    }
    await bridge.handleMessage(chat, 'hi')
    await bridge.handleMessage(chat, '1')
    await bridge.handleMessage(chat, '1')
    await bridge.handleMessage(chat, 'hi')
    bridge.onSessionEvent({ id: 's1' }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: `[下载报告](<${file}>)` }] } },
    })
    bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await chat.sendChain
    assert.equal(uploads.length, 0)
    assert.equal(chat.pendingAttachments.length, 1)
    assert.match(sent.at(-1).text, /\/attach 1/)
    assert.match(sent.at(-1).text, /下载报告（report\.png）/)
    await bridge.handleMessage(chat, '/attach 1')
    for (let attempt = 0; attempt < 50 && media.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].fileType, 1)
    assert.equal(media[0], 'link-info')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('multiple reply attachments are listed with descriptions and selected individually', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace, gateway } = harness
  const dir = await fsp.mkdtemp(path.join(tmpdir(), 'qq-multi-'))
  const first = path.join(dir, 'one.png')
  const second = path.join(dir, 'two.png')
  try {
    await fsp.writeFile(first, 'one')
    await fsp.writeFile(second, 'two')
    workspace.path = dir
    const uploads = []
    const media = []
    gateway.uploadMedia = async (scope, upload) => {
      uploads.push(upload)
      return { file_info: 'multi-info' }
    }
    gateway.sendMedia = async (scope, fileInfo) => {
      media.push(fileInfo)
      return { id: 'm1' }
    }
    await bridge.handleMessage(chat, 'hi')
    await bridge.handleMessage(chat, '1')
    await bridge.handleMessage(chat, '1')
    await bridge.handleMessage(chat, 'hi')
    bridge.onSessionEvent({ id: 's1' }, {
      type: 'assistant/message',
      data: {
        message: {
          content: [{ type: 'text', text: `[一张](<${first}>)\n[二张](<${second}>)` }],
        },
      },
    })
    bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await chat.sendChain
    assert.equal(uploads.length, 0)
    assert.equal(chat.pendingAttachments.length, 2)
    assert.match(sent.at(-1).text, /一张（one\.png）/)
    assert.match(sent.at(-1).text, /二张（two\.png）/)
    assert.match(sent.at(-1).text, /\/attach 1/)
    assert.match(sent.at(-1).text, /\/attach 2/)

    await bridge.handleMessage(chat, '/attach 1')
    for (let attempt = 0; attempt < 50 && media.length < 1; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(uploads.length, 1)

    await bridge.handleMessage(chat, '/attach 2')
    for (let attempt = 0; attempt < 50 && media.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(uploads.length, 2)
    assert.equal(media.length, 2)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('markdown send failure falls back to plain text', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, gateway } = harness
  gateway.sendMarkdown = async () => {
    throw new Error('markdown not permitted')
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, 'hi')
  bridge.onSessionEvent({ id: 's1' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '降级回复' }] } },
  })
  bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await chat.sendChain
  assert.match(sent.at(-1).text, /降级回复/)
  assert.equal(sent.at(-1).markdown, false)
})

test('runtime context lines are stripped from history', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  ctx.sessionController.events = async () => ({
    records: [
      {
        type: 'event',
        event: {
          type: 'user/message',
          data: {
            content: [{
              type: 'text',
              text: [
                'Time sampled while preparing turn 6, step 1: 2026-12-06T01:29:05+08:00[Asia/Shanghai]',
                'Browser time zone for this request: Asia/Shanghai. Interpret otherwise-unqualified dates and times in this zone.',
                'Elapsed since the preceding model-visible message: 66d 23h 44m 58s.',
                '',
                '真正的问题',
              ].join('\n'),
            }],
          },
        },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          data: { turn: 1, message: { content: [{ type: 'text', text: '真正的问题的回答' }] } },
        },
      },
    ],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const text = sent.at(-1).text
  assert.match(text, /真正的问题/)
  assert.match(text, /真正的问题的回答/)
  assert.doesNotMatch(text, /Time sampled while preparing/)
  assert.doesNotMatch(text, /Browser time zone for this request/)
  assert.doesNotMatch(text, /Elapsed since the preceding model-visible message/)
})

test('history returns only the latest four entries without the opening', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  const user = (text) => ({ type: 'event', event: { type: 'user/message', data: { content: [{ type: 'text', text }] } } })
  const assistant = (turn, text) => ({
    type: 'event',
    event: { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } },
  })
  ctx.sessionController.events = async () => ({
    records: [
      user('最早的问题'), assistant(1, '最早回答'),
      user('第二个问题'), assistant(2, '第二回答'),
      user('第三个问题'), assistant(3, '第三回答'),
    ],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const text = sent.at(-1).text
  assert.doesNotMatch(text, /会话开头/)
  assert.doesNotMatch(text, /最早的问题/)
  assert.doesNotMatch(text, /最早回答/)
  assert.match(text, /第二个问题/)
  assert.match(text, /第二回答/)
  assert.match(text, /第三个问题/)
  assert.match(text, /第三回答/)
})

test('the latest unanswered user message is omitted from history', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  ctx.sessionController.events = async () => ({
    records: [
      {
        type: 'event',
        event: { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '已经回答的问题' }] } },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: 1,
          data: { turn: 1, message: { content: [{ type: 'text', text: '已经回答' }] } },
        },
      },
      {
        type: 'event',
        event: { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '刚发出还没回答的问题' }] } },
      },
    ],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const text = sent.at(-1).text
  assert.match(text, /已经回答的问题/)
  assert.match(text, /已经回答/)
  assert.doesNotMatch(text, /刚发出还没回答的问题/)
})

test('history keeps final replies and strips internal prompts', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  ctx.sessionController.events = async () => ({
    records: [
      {
        type: 'event',
        event: {
          type: 'user/message',
          data: { content: [{ type: 'text', text: '<system-reminder>内部</system-reminder>真正的问题' }] },
        },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          data: { turn: 1, message: { content: [{ type: 'text', text: '我先看看' }] } },
        },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          data: { turn: 1, message: { content: [{ type: 'text', text: '最终回答' }] } },
        },
      },
      { type: 'event', event: { type: 'user/message', data: { content: [{ type: 'text', text: '/workspace' }] } } },
      {
        type: 'event',
        event: { type: 'user/message', data: { content: [{ type: 'text', text: '第二个问题' }] } },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          data: { turn: 2, message: { content: [{ type: 'text', text: '第二回答' }] } },
        },
      },
    ],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const text = sent.at(-1).text
  assert.match(text, /真正的问题/)
  assert.match(text, /最终回答/)
  assert.match(text, /第二个问题/)
  assert.match(text, /第二回答/)
  assert.doesNotMatch(text, /我先看看/)
  assert.doesNotMatch(text, /system-reminder/)
  assert.doesNotMatch(text, /👤 你\n\n\/workspace/)
})

test('selecting an existing session includes the latest messages', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  ctx.sessionController.events = async () => ({
    records: [
      {
        type: 'event',
        event: { type: 'user/message', data: { content: [{ type: 'text', text: '之前的问题' }] } },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: '之前的回答' }] } },
        },
      },
    ],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  assert.match(sent.at(-1).text, /👤 你\n\n之前的问题/)
  assert.match(sent.at(-1).text, /🤖 DSH\n\n之前的回答/)
  assert.equal(sent.at(-1).markdown, true)
})

test('model command lists and switches the current model', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  let selected
  ctx.sessionController.selectModel = async (request) => {
    selected = request
    return { selected: { provider: request.provider, model: request.model } }
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')

  await bridge.handleMessage(chat, '/model')
  assert.equal(chat.menu.mode, 'models')
  assert.match(sent.at(-1).text, /Model M（Provider P） ✅/)
  assert.match(sent.at(-1).text, /Model M2/)
  assert.match(sent.at(-1).text, /qqbot-cmd-input/)
  assert.match(sent.at(-1).text, /\/model p\/m2/)

  await bridge.handleMessage(chat, '/model p/m2')
  assert.equal(selected.provider, 'p')
  assert.equal(selected.model, 'm2')
  assert.match(sent.at(-1).text, /已切换模型为 m2/)
  assert.equal(chat.model.model, 'm2')

  await bridge.handleMessage(chat, 'hi')
  assert.equal(chat.awaiting !== undefined, true)
  bridge.onSessionEvent({ id: 's1' }, {
    type: 'assistant/message',
    data: {
      turn: 1,
      message: {
        source: { provider: 'p', model: 'm2' },
        content: [{ type: 'text', text: '模型回复' }],
      },
    },
  })
  bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await chat.sendChain
  assert.match(sent.at(-1).text, /^📍 当前会话：misc \/ 修登录 · \*\*模型：m2\*\*/)
})

test('archived and subagent sessions are hidden from the session list', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  ctx.workspaceRegistry.archivedSessionIds = ['s2']
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  const text = sent.at(-1).text
  assert.match(text, /修登录/)
  assert.doesNotMatch(text, /写文档/)
})

test('session command chooses a workspace before listing its sessions', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx, workspace } = harness
  const second = { id: 'w2', title: 'fn-music', path: '/tmp/fn', sessionIds: ['s3'] }
  const cross = {
    sessionId: 's3',
    updatedAt: Date.parse('2026-12-05T00:00:00+08:00'),
    running: false,
    blank: false,
    projections: { values: { title: '跨区会话' } },
  }
  ctx.workspaceRegistry.list = () => [workspace, second]
  ctx.workspaceRegistry.get = (id) => (
    id === 'w1' ? workspace : id === 'w2' ? second : undefined
  )
  const baseList = ctx.sessionController.list
  ctx.sessionController.list = async () => ({ items: [...(await baseList()).items, cross] })

  await bridge.handleMessage(chat, '/session')
  assert.equal(chat.menu.mode, 'workspaces')
  assert.match(sent.at(-1).text, /选择工作区查看会话/)
  assert.match(sent.at(-1).text, /fn-music/)

  await bridge.handleMessage(chat, '2')
  assert.equal(chat.workspaceId, 'w2')
  assert.match(sent.at(-1).text, /跨区会话/)
  assert.match(sent.at(-1).text, /qqbot-cmd-input/)
  assert.match(sent.at(-1).text, /\/use s3/)

  await bridge.handleMessage(chat, '1')
  assert.equal(chat.sessionId, 's3')
  assert.match(sent.at(-1).text, /已进入会话「跨区会话」/)
})

test('/use resolves session IDs after entering a session', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  assert.match(sent.at(-1).text, /qqbot-cmd-input/)
  assert.match(sent.at(-1).text, /\/use s1/)
  await bridge.handleMessage(chat, '/use s1')
  assert.equal(chat.sessionId, 's1')
  await bridge.handleMessage(chat, '/use s2')
  assert.equal(chat.sessionId, 's2')
  assert.equal(chat.menu.mode, 'idle')
})

test('workspace session list paginates through every entry', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace, ctx } = harness
  const items = Array.from({ length: 25 }, (_, index) => ({
    sessionId: `s${index + 1}`,
    updatedAt: Date.parse('2026-12-01T00:00:00+08:00') - index * 60_000,
    running: false,
    blank: false,
    projections: { values: { title: `会话 ${index + 1}` } },
  }))
  workspace.sessionIds = items.map((item) => item.sessionId)
  ctx.sessionController.list = async () => ({ items })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  let text = sent.at(-1).text
  assert.match(text, /第 1\/3 页/)
  assert.doesNotMatch(text, /会话 25/)
  await bridge.handleMessage(chat, 'next')
  assert.match(sent.at(-1).text, /第 2\/3 页/)
  await bridge.handleMessage(chat, 'next')
  text = sent.at(-1).text
  assert.match(text, /第 3\/3 页/)
  assert.match(text, /会话 25/)
  assert.doesNotMatch(text, /仅显示前/)
})

test('session bindings persist and restore from the state file', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-bridge-state-'))
  const stateFile = path.join(dir, 'bindings.json')
  try {
    const first = createHarness({ config: { persistBindings: true, stateFile } })
    await first.bridge.handleMessage(first.chat, 'hi')
    await first.bridge.handleMessage(first.chat, '1')
    await first.bridge.handleMessage(first.chat, '/use s1')
    await first.bridge.persistBindings()
    const raw = JSON.parse(await fs.readFile(stateFile, 'utf8'))
    assert.equal(raw.chats['c2c:u1'].sessionId, 's1')

    const second = createHarness({ config: { persistBindings: true, stateFile } })
    await second.bridge.restoreBindings()
    const restored = second.bridge.chat('c2c:u1', { kind: 'user', openid: 'u1' })
    assert.equal(restored.sessionId, 's1')
    assert.equal(restored.workspaceId, 'w1')
    assert.equal(second.bridge.chatForSession('s1'), restored)
    await second.bridge.persistBindings()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('/newsession can create directly in a named workspace', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/newsession misc')
  assert.equal(chat.workspaceId, 'w1')
  assert.equal(chat.sessionId, 's3')
  assert.match(sent.at(-1).text, /已新建会话/)
})

test('long session history is paginated with /history controls', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  const longReply = '很长的历史回答。'.repeat(2000)
  ctx.sessionController.events = async () => ({
    records: [
      {
        type: 'event',
        event: { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '历史问题' }] } },
      },
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: 1,
          data: { turn: 1, message: { content: [{ type: 'text', text: longReply }] } },
        },
      },
    ],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/use s1')
  assert.equal(chat.historyState.pages.length > 1, true)
  const labels = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.render_data.label)
  assert.equal(labels.includes('下一页'), true)
  await bridge.handleMessage(chat, '先问一句')
  const before = sent.length
  await bridge.handleMessage(chat, '/history next')
  assert.equal(sent.slice(before).some((message) => /会话历史（2\//.test(message.text)), true)
  assert.equal(chat.historyState.pages.length > 1, true)
})

test('/history refreshes and shows a previously unanswered turn after it is answered', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  const user = (text) => ({ type: 'event', event: { type: 'user/message', data: { content: [{ type: 'text', text }] } } })
  const assistant = (turn, text) => ({
    type: 'event',
    event: { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } },
  })
  const base = [user('第一个问题'), assistant(1, '第一个回答'), user('第二个问题')]
  ctx.sessionController.events = async () => ({ records: base })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  assert.doesNotMatch(sent.at(-1).text, /第二个问题/)

  ctx.sessionController.events = async () => ({
    records: [...base, assistant(2, '第二个回答')],
  })
  await bridge.handleMessage(chat, '/history')
  const text = sent.at(-1).text
  assert.match(text, /第二个问题/)
  assert.match(text, /第二个回答/)
})

test('reasoning command lists and switches thinking levels', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  let selected
  ctx.sessionController.selectModel = async (request) => {
    selected = request
    return {
      selected: {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      },
    }
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/thinking')
  assert.match(sent.at(-1).text, /Medium ✅/)
  assert.match(sent.at(-1).text, /\/thinking high/)
  await bridge.handleMessage(chat, '/thinking high')
  assert.equal(selected.reasoningEffort, 'high')
  assert.equal(chat.reasoningEffort, 'high')
  await bridge.handleMessage(chat, '/status')
  assert.match(decodeURIComponent(sent.at(-1).text), /思考等级：high/)
})

test('/status shows the current directory and branch with icons', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace } = harness
  workspace.path = '/tmp/status-repo'
  const calls = []
  bridge.runGit = async (args, cwd) => {
    calls.push({ args, cwd })
    return '## feature/status...origin/feature/status\n M index.js\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/status')
  const text = sent.at(-1).text
  const visible = decodeURIComponent(text)
  assert.match(visible, /💬 会话：修登录/)
  assert.match(visible, /⚪ 状态：空闲/)
  assert.match(visible, /🤖 模型：p \/ m/)
  assert.match(visible, /🧠 思考等级：/)
  assert.match(visible, /\/model/)
  assert.match(visible, /\/thinking/)
  assert.match(text, /qqbot-cmd-input/)
  assert.match(visible, /📂 当前目录：\/tmp\/status-repo/)
  assert.match(visible, /🌿 当前分支：feature\/status\.\.\.origin\/feature\/status/)
  assert.deepEqual(calls.at(-1), { args: ['status', '--short', '--branch'], cwd: '/tmp/status-repo' })
})

test('/status prefers the session working directory and omits missing branch', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx, sessions, workspace } = harness
  workspace.path = '/tmp/status-workspace'
  ctx.sessionController.list = async () => ({ items: [{
    ...sessions[0],
    cwd: '/tmp/status-original',
    projections: { values: { title: '修登录', workingDirectory: '/tmp/status-worktree' } },
  }] })
  let seenCwd
  bridge.runGit = async (args, cwd) => {
    seenCwd = cwd
    return '## HEAD (no branch)\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/status')
  const text = sent.at(-1).text
  assert.match(decodeURIComponent(text), /📂 当前目录：\/tmp\/status-worktree/)
  assert.doesNotMatch(decodeURIComponent(text), /当前分支/)
  assert.equal(seenCwd, '/tmp/status-worktree')

  bridge.runGit = async () => { throw new Error('not a git repository') }
  await bridge.handleMessage(chat, '/status')
  assert.match(decodeURIComponent(sent.at(-1).text), /📂 当前目录：\/tmp\/status-worktree/)
  assert.doesNotMatch(decodeURIComponent(sent.at(-1).text), /当前分支/)
})

test('model catalog can come from modelController', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  delete ctx.sessionController.modelCatalog
  ctx.modelController = {
    catalog: async () => ({
      default: { provider: 'p', model: 'm' },
      groups: [{
        id: 'p',
        name: 'Provider P',
        models: [{
          id: 'm',
          name: 'Model M',
          reasoning: {
            defaultEffort: 'medium',
            efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
          },
        }],
      }],
    }),
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/thinking')
  assert.match(sent.at(-1).text, /\/thinking high/)
})

test('entering a session shows its current model and reasoning effort', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  ctx.sessionController.events = async () => ({
    records: [
      {
        type: 'event',
        event: {
          type: 'request/header',
          data: { header: { config: { provider: 'p', model: 'm', reasoningEffort: 'high' } } },
        },
      },
    ],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const statusText = decodeURIComponent(sent.at(-1).text)
  assert.match(statusText, /模型：m（p）/)
  assert.match(statusText, /思考等级：high/)
})

test('entering a session shows its directory and current branch', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace } = harness
  workspace.path = '/tmp/misc-repo'
  const calls = []
  bridge.runGit = async (args, cwd) => {
    calls.push({ args, cwd })
    return '## feature/login...origin/feature/login [ahead 1]\n M index.js\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const text = sent.at(-1).text
  assert.match(text, /\*\*📁 当前目录：\/tmp\/misc-repo\*\*/)
  assert.match(text, /\*\*🌿 当前分支：feature\/login\.\.\.origin\/feature\/login \[ahead 1\]\*\*/)
  assert.deepEqual(calls, [{ args: ['status', '--short', '--branch'], cwd: '/tmp/misc-repo' }])
})

test('session entry prefers the session working directory over the workspace root', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx, sessions } = harness
  const worktree = {
    ...sessions[0],
    cwd: '/tmp/misc-repo',
    projections: { values: { title: '修登录', workingDirectory: '/tmp/misc-worktree' } },
  }
  ctx.sessionController.list = async () => ({ items: [worktree, sessions[1]] })
  bridge.runGit = async (args, cwd) => {
    assert.deepEqual(args, ['status', '--short', '--branch'])
    assert.equal(cwd, '/tmp/misc-worktree')
    return '## main\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const text = sent.at(-1).text
  assert.match(text, /📁 当前目录：\/tmp\/misc-worktree/)
  assert.match(text, /🌿 当前分支：main/)
})

test('session entry omits the branch outside git and on a detached HEAD', async () => {
  const plain = createHarness()
  plain.bridge.runGit = async () => {
    throw new Error('fatal: not a git repository (or any of the parent directories): .git')
  }
  await plain.bridge.handleMessage(plain.chat, 'hi')
  await plain.bridge.handleMessage(plain.chat, '1')
  await plain.bridge.handleMessage(plain.chat, '1')
  assert.match(plain.sent.at(-1).text, /📁 当前目录：\/tmp\/misc/)
  assert.doesNotMatch(plain.sent.at(-1).text, /当前分支/)

  const detached = createHarness()
  detached.bridge.runGit = async () => '## HEAD (no branch)\n'
  await detached.bridge.handleMessage(detached.chat, 'hi')
  await detached.bridge.handleMessage(detached.chat, '1')
  await detached.bridge.handleMessage(detached.chat, '1')
  assert.match(detached.sent.at(-1).text, /📁 当前目录：\/tmp\/misc/)
  assert.doesNotMatch(detached.sent.at(-1).text, /当前分支/)
})

test('creating a session shows the workspace directory and current branch', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace } = harness
  workspace.path = '/tmp/fresh-repo'
  const calls = []
  bridge.runGit = async (args, cwd) => {
    calls.push({ args, cwd })
    return '## No commits yet on main\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/newsession misc')
  const text = sent.at(-1).text
  assert.match(text, /已新建会话/)
  assert.match(text, /📁 当前目录：\/tmp\/fresh-repo/)
  assert.match(text, /🌿 当前分支：main/)
  assert.deepEqual(calls, [{ args: ['status', '--short', '--branch'], cwd: '/tmp/fresh-repo' }])
})

test('QQ image and file attachments are uploaded and sent with the prompt', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, prompts, ctx } = harness
  const uploads = []
  ctx.fileUploads = {
    uploadImageStream: async (request) => {
      uploads.push({ type: 'image', ...request })
      return { receiptId: 'image-receipt' }
    },
    uploadStream: async (request) => {
      uploads.push({ type: 'file', ...request })
      return { receiptId: 'file-receipt' }
    },
  }
  bridge.downloadAttachment = async (attachment) => Buffer.from(`bytes:${attachment.name}`)
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '看看这些', [
    { url: 'https://example.test/a.png', contentType: 'image/png', name: 'a.png', size: 6 },
    { url: 'https://example.test/b.pdf', contentType: 'application/pdf', name: 'b.pdf', size: 6 },
  ])
  assert.equal(uploads.length, 2)
  assert.equal(uploads[0].type, 'image')
  assert.equal(uploads[0].mediaType, 'image/png')
  assert.equal(uploads[1].type, 'file')
  const request = prompts.at(-1)
  assert.deepEqual(request.content[0], { type: 'text', text: '看看这些' })
  assert.deepEqual(request.content.slice(1), [
    { type: 'file', receiptId: 'image-receipt' },
    { type: 'file', receiptId: 'file-receipt' },
  ])
  assert.match(sent.at(-1).text, /已发送 2 个附件/)
})

test('ask_user_question can be answered from QQ', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const request = {
    agent: { id: 's1' },
    questions: [{
      id: 'q1',
      question: '部署到哪个环境？',
      options: [{ label: 'staging' }, { label: 'production' }],
    }],
  }
  const pending = bridge.answerUserQuestion(request, () => new Promise(() => {}))
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(sent.at(-1).text, /部署到哪个环境/)
  assert.match(sent.at(-1).text, /production/)
  await bridge.handleMessage(chat, '2')
  const answer = await pending
  assert.deepEqual(answer, {
    answers: [{ id: 'q1', selected: ['production'] }],
  })
  assert.equal(chat.menu.mode, 'idle')
})

test('QQ user questions can go back to the previous question', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const request = {
    agent: { id: 's1' },
    questions: [
      { id: 'q1', question: '第一题', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: '第二题', options: [{ label: 'C' }, { label: 'D' }] },
    ],
  }
  const pending = bridge.answerUserQuestion(request, () => new Promise(() => {}))
  await new Promise((resolve) => setImmediate(resolve))
  await bridge.handleMessage(chat, '1')
  assert.match(sent.at(-1).text, /第二题/)
  const secondButtons = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.render_data.label)
  assert.deepEqual(secondButtons, ['上一题', '跳过', '取消'])
  const secondData = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.action.data)
  assert.deepEqual(secondData, ['b', 'skip', 'x'])
  assert.match(sent.at(-1).text, /qqbot-cmd-input text="1"/)
  await bridge.handleMessage(chat, 'b')
  assert.match(sent.at(-1).text, /第一题/)
  assert.match(sent.at(-1).text, /问题 1\/2/)
  await bridge.handleMessage(chat, '2')
  await bridge.handleMessage(chat, '1')
  const answer = await pending
  assert.deepEqual(answer, {
    answers: [
      { id: 'q1', selected: ['B'] },
      { id: 'q2', selected: ['C'] },
    ],
  })
})

test('cancelling a QQ question returns cancellation instead of a tool error', async () => {
  const harness = createHarness()
  const { bridge, chat } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const request = {
    agent: { id: 's1' },
    questions: [
      { id: 'q1', question: '第一题', options: [{ label: 'A' }, { label: 'B' }] },
      { id: 'q2', question: '第二题' },
    ],
  }
  const pending = bridge.answerUserQuestion(request, () => new Promise(() => {}))
  await new Promise((resolve) => setImmediate(resolve))
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, 'x')
  const answer = await pending
  assert.deepEqual(answer, {
    answers: [
      { id: 'q1', selected: ['A'] },
      { id: 'q2', selected: [], custom: '用户取消了本次提问' },
    ],
  })
  assert.equal(chat.menu.mode, 'idle')
})

test('unknown slash commands are not sent to the session', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, prompts } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const before = prompts.length
  await bridge.handleMessage(chat, '/sessions')
  assert.equal(prompts.length, before)
  assert.match(sent.at(-1).text, /未知命令/)
})

test('stale menu button values are not sent to the session', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, prompts } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const before = prompts.length
  await bridge.handleMessage(chat, 'skip')
  assert.equal(prompts.length, before)
  assert.match(sent.at(-1).text, /按钮已失效/)
})

test('history can load older messages with the older button', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  const user = (seq, text) => ({ type: 'user/message', seq, data: { content: [{ type: 'text', text }] } })
  const assistant = (seq, turn, text) => ({
    type: 'assistant/message',
    seq,
    data: { turn, message: { content: [{ type: 'text', text }] } },
  })
  const all = [
    user(1, '最早的问题'),
    assistant(2, 1, '最早的回答'),
    user(3, '第二个问题'),
    assistant(4, 2, '第二个回答'),
    user(5, '第三个问题'),
    assistant(6, 3, '第三个回答'),
  ]
  ctx.sessionController.events = async (request) => {
    if (request.beforeSeq !== undefined) {
      return { records: all.filter((event) => event.seq < request.beforeSeq), hasMore: false }
    }
    return { records: all, hasMore: true }
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const labels = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.render_data.label)
  assert.equal(labels.includes('更早'), true)
  await bridge.handleMessage(chat, '/history older')
  assert.match(sent.at(-1).text, /最早的问题/)
  assert.match(sent.at(-1).text, /最早的回答/)
  assert.equal(chat.historyState.kind, 'older')
  const olderLabels = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.render_data.label)
  assert.equal(olderLabels.includes('较新'), true)
})

test('/status shows the permission preset', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  ctx.sessionController.list = async () => ({
    items: [{
      sessionId: 's1',
      updatedAt: Date.now(),
      running: false,
      blank: false,
      projections: {
        values: {
          title: '权限测试',
          permissions: { currentValue: 'workspace-write' },
          approvalState: { policy: 'never', turnOpen: false },
        },
      },
    }],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  assert.match(sent.at(-1).text, /权限预设：workspace-write/)
  assert.doesNotMatch(sent.at(-1).text, /审核策略/)
  await bridge.handleMessage(chat, '/status')
  const statusText = decodeURIComponent(sent.at(-1).text)
  assert.match(statusText, /权限预设：workspace-write/)
  assert.match(statusText, /\/permission/)
  assert.doesNotMatch(statusText, /审核策略/)
})

test('permission command lists and switches permission presets', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  const calls = []
  const catalog = {
    options: [
      { value: 'workspace-write', name: '工作区内修改' },
      { value: 'danger-full-access', name: '完全权限' },
    ],
    defaultPreset: 'workspace-write',
  }
  const permissionPresets = {
    catalog: async () => catalog,
    setPreset: async (request) => {
      calls.push(request)
      return { currentValue: request.preset }
    },
  }
  const originalGet = ctx.get
  ctx.get = (name) => (name === 'permissionPresets' ? permissionPresets : originalGet(name))
  ctx.sessionController.list = async () => ({
    items: [{
      sessionId: 's1',
      updatedAt: Date.now(),
      running: false,
      blank: false,
      projections: { values: { title: '权限测试', permissions: { currentValue: 'workspace-write' } } },
    }],
  })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/permission')
  assert.match(sent.at(-1).text, /工作区内修改 ✅/)
  assert.doesNotMatch(sent.at(-1).text, /当前权限预设/)
  assert.match(sent.at(-1).text, /\/permission danger-full-access/)
  await bridge.handleMessage(chat, '/permission danger-full-access')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].preset, 'danger-full-access')
  assert.match(sent.at(-1).text, /已切换权限预设为 完全权限（danger-full-access）/)
})

test('workspace session list marks the current session after choosing a workspace', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  assert.equal(chat.sessionId, 's1')
  await bridge.handleMessage(chat, '/session')
  await bridge.handleMessage(chat, '1')
  assert.equal(chat.sessionId, undefined)
  assert.match(sent.at(-1).text, /💬 修登录[^\n]*✅/)
})

test('unbinding clears the previous workspace and change context', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  assert.equal(chat.workspaceId, 'w1')
  await bridge.handleMessage(chat, '/unbind')
  assert.equal(chat.workspaceId, undefined)
  await bridge.handleMessage(chat, '/change')
  assert.match(sent.at(-1).text, /当前没有选择工作区/)
})

test('unbinding cancels pending approvals from the previous session', async () => {
  const harness = createHarness()
  const { bridge, chat } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  let outcome
  const pending = bridge.onApproval(
    { agent: { id: 's1' }, toolName: 'bash' },
    () => Promise.resolve('unavailable'),
  ).then((value) => {
    outcome = value
  })
  await chat.sendChain
  assert.equal(chat.approvals.length, 1)
  await bridge.handleMessage(chat, '/unbind')
  await pending
  assert.equal(chat.approvals.length, 0)
  assert.equal(outcome, 'cancelled')
})

test('workspace list only marks the workspace of the bound session', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/workspace')
  assert.match(sent.at(-1).text, /📁 misc[^\n]*✅/)
  await bridge.handleMessage(chat, '/unbind')
  await bridge.handleMessage(chat, '/workspace')
  assert.doesNotMatch(sent.at(-1).text, /✅/)
})

test('/jobs lists background tasks, shows output, and can stop a running task', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, ctx } = harness
  const calls = []
  const jobs = [
    {
      id: 'bash-aaa', kind: 'bash', label: 'npm test', owner: 's1', status: 'running',
      progress: '2/3', startedAt: Date.now() - 5000, output: { total: 20, earliest: 0 },
    },
    {
      id: 'bash-bbb', kind: 'bash', label: 'build', owner: 's1', status: 'completed',
      startedAt: Date.now() - 20000, finishedAt: Date.now() - 10000, exitCode: 0,
      output: { total: 0, earliest: 0 },
    },
    {
      id: 'bash-ccc', kind: 'bash', label: 'broken', owner: 's1', status: 'completed',
      startedAt: Date.now() - 30000, finishedAt: Date.now() - 20000, exitCode: 1,
      output: { total: 0, earliest: 0 },
    },
  ]
  const service = {
    list: async (caller) => {
      calls.push(['list', caller])
      return jobs
    },
    get: async (id, caller) => {
      calls.push(['get', id, caller])
      const job = jobs.find((item) => item.id === id)
      if (job === undefined) throw new Error('not found')
      return job
    },
    readAt: async (id, from, caller) => {
      calls.push(['readAt', id, from, caller])
      return { chunks: [{ text: 'hello from job\n' }], next: 15, lossy: false }
    },
    kill: async (id, caller, reason) => {
      calls.push(['kill', id, caller, reason])
      return 'requested'
    },
  }
  const originalGet = ctx.get
  ctx.get = (name) => (name === 'jobs' ? service : originalGet(name))
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')

  await bridge.handleMessage(chat, '/jobs')
  let text = sent.at(-1).text
  assert.match(text, /后台任务：3 个（1 个运行中）/)
  assert.match(decodeURIComponent(text), /npm test/)
  assert.match(decodeURIComponent(text), /运行中/)
  assert.match(decodeURIComponent(text), /2\/3/)
  assert.match(decodeURIComponent(text), /\/jobs bash-aaa/)
  assert.equal(calls[0][0], 'list')
  assert.equal(calls[0][1], 's1')

  await bridge.handleMessage(chat, '/jobs bash-aaa')
  text = sent.at(-1).text
  assert.match(text, /后台任务/)
  assert.match(text, /hello from job/)
  assert.match(decodeURIComponent(text), /\/jobs stop bash-aaa/)

  await bridge.handleMessage(chat, '/jobs stop bash-aaa')
  assert.match(sent.at(-1).text, /已请求停止后台任务/)
  assert.deepEqual(calls.at(-1), ['kill', 'bash-aaa', 's1', 'cancelled from QQ'])

  await bridge.handleMessage(chat, '/status')
  const visible = decodeURIComponent(sent.at(-1).text)
  assert.match(visible, /后台任务：1 个运行中 \/ 共 3 个/)
  assert.match(visible, /\/jobs/)
})

test('new session reuses the selected workspace', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '0')
  assert.equal(chat.menu.mode, 'new-session')
  assert.match(sent.at(-1).text, /新建会话：先选择工作区/)
  assert.match(sent.at(-1).text, /\/newsession misc/)
  await bridge.handleMessage(chat, '1')
  assert.equal(chat.sessionId, 's3')
  assert.match(sent.at(-1).text, /已新建会话/)
})

test('unauthorized users get their OpenID back and create no chat', async () => {
  const harness = createHarness({ config: { allowedOpenids: ['someone-else'] }, createChat: false })
  const { bridge, sent } = harness
  bridge.onDispatch('C2C_MESSAGE_CREATE', {
    id: 'm-unauth',
    author: { user_openid: 'u1' },
    content: 'hi',
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(bridge.chats.size, 0)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /OpenID/)
})

test('changes command lists the current workspace status', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace } = harness
  bridge.runGit = async (args, cwd) => {
    assert.deepEqual(args, ['status', '--short', '--branch'])
    assert.equal(cwd, workspace.path)
    return '## main...origin/main\n M index.js\n?? new.js\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/change')
  const text = sent.at(-1).text
  assert.match(text, /「misc」变更/)
  assert.match(text, /分支：main\.\.\.origin\/main/)
  assert.match(text, /index\.js/)
  assert.match(text, /new\.js/)
})

test('changes menu shows the selected file diff', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  bridge.runGit = async (args) => {
    if (args[0] === 'status') return '## main\n M index.js\n M util.js\n'
    assert.deepEqual(args, ['diff', '--unified=2', 'HEAD', '--', 'util.js'])
    return 'diff --git a/util.js b/util.js\n-旧行\n+新增一行\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/change')
  assert.match(sent.at(-1).text, /qqbot-cmd-input/)
  assert.match(sent.at(-1).text, /\/diff util\.js/)
  const labels = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.render_data.label)
  assert.deepEqual(labels, ['返回', '取消'])
  const before = sent.length
  await bridge.handleMessage(chat, '/diff util.js')
  const diff = sent.slice(before).find((message) => (
    message.text.includes('util.js') && message.text.includes('+新增一行')
  ))
  assert.equal(diff !== undefined, true)
  assert.match(diff.text, /\+新增一行/)
  assert.match(diff.text, /```diff/)
  assert.match(diff.text, /-旧行/)
  assert.match(diff.text, /\+新增一行/)
})

test('long file diffs are paginated', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  const longDiff = [
    'diff --git a/index.js b/index.js',
    ...Array.from({ length: 300 }, (_, index) => `+第 ${index + 1} 行`),
  ].join('\n')
  bridge.runGit = async (args) => (args[0] === 'status' ? '## main\n M index.js\n' : longDiff)
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/change')
  await bridge.handleMessage(chat, '1')
  assert.match(sent.at(-1).text, /1\/\d+/)
  const firstButtons = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.render_data.label)
  assert.equal(firstButtons.includes('下一页'), true)
  await bridge.handleMessage(chat, 'n')
  assert.match(sent.at(-1).text, /2\/\d+/)
  const secondButtons = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.render_data.label)
  assert.equal(secondButtons.includes('上一页'), true)
  await bridge.handleMessage(chat, 'p')
  assert.match(sent.at(-1).text, /1\/\d+/)
})

test('changes offers a selector when the workspace has multiple repositories', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace } = harness
  const first = { name: 'a', path: `${workspace.path}/a` }
  const second = { name: 'b', path: `${workspace.path}/b` }
  bridge.discoverRepos = async () => [first, second]
  bridge.runGit = async (args, cwd) => {
    assert.deepEqual(args, ['status', '--short', '--branch'])
    if (cwd === workspace.path) throw new Error('fatal: not a git repository')
    assert.equal(cwd, second.path)
    return '## main\n M index.js\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/change')
  assert.equal(chat.menu.mode, 'repos')
  assert.match(sent.at(-1).text, /a/)
  assert.match(sent.at(-1).text, /b/)
  assert.match(sent.at(-1).text, /qqbot-cmd-input/)
  assert.match(sent.at(-1).text, /\/change b/)
  await bridge.handleMessage(chat, '2')
  assert.match(sent.at(-1).text, /b\/index\.js|index\.js/)
  assert.equal(chat.menu.mode, 'changes')
})

test('repository discovery follows symlinked directories', async () => {
  const harness = createHarness()
  const { bridge } = harness
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-changes-root-'))
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-changes-repo-'))
  try {
    await fs.mkdir(path.join(repo, '.git'))
    await fs.symlink(repo, path.join(root, 'linked'), 'dir')
    const repos = await bridge.discoverRepos(root)
    assert.equal(repos.length, 1)
    assert.equal(repos[0].name, 'linked')
    assert.equal(repos[0].path, path.join(root, 'linked'))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(repo, { recursive: true, force: true })
  }
})

test('selecting an untracked nested repository opens its changes', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace } = harness
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-changes-nested-'))
  const nested = path.join(root, 'csv-file')
  try {
    await fs.mkdir(path.join(nested, '.git'), { recursive: true })
    workspace.path = root
    bridge.runGit = async (args, cwd) => {
      assert.deepEqual(args, ['status', '--short', '--branch'])
      if (cwd === root) return '## main\n?? csv-file/\n'
      assert.equal(cwd, nested)
      return '## main\n M data.csv\n'
    }
    await bridge.handleMessage(chat, 'hi')
    await bridge.handleMessage(chat, '1')
    await bridge.handleMessage(chat, '/change')
    assert.match(sent.at(-1).text, /git 仓库/)
    await bridge.handleMessage(chat, '1')
    assert.match(sent.at(-1).text, /csv-file/)
    assert.match(sent.at(-1).text, /data\.csv/)
    assert.equal(chat.menu.mode, 'changes')
    await bridge.handleMessage(chat, 'b')
    assert.match(sent.at(-1).text, /csv-file/)
    assert.match(sent.at(-1).text, /git 仓库/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('selecting an untracked directory reports it instead of reading it', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace } = harness
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-changes-dir-'))
  try {
    await fs.mkdir(path.join(root, 'newdir'))
    workspace.path = root
    bridge.runGit = async (args) => {
      assert.deepEqual(args, ['status', '--short', '--branch'])
      return '## main\n?? newdir/\n'
    }
    await bridge.handleMessage(chat, 'hi')
    await bridge.handleMessage(chat, '1')
    await bridge.handleMessage(chat, '/change')
    await bridge.handleMessage(chat, '1')
    assert.match(sent.at(-1).text, /newdir/)
    assert.match(sent.at(-1).text, /未跟踪目录/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('changes command reports a clean workspace', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  bridge.runGit = async () => '## main\n'
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/change')
  assert.match(sent.at(-1).text, /干净/)
})

test('changes command reports a non-git workspace', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  bridge.runGit = async () => {
    throw new Error('fatal: not a git repository (or any of the parent directories): .git')
  }
  bridge.discoverRepos = async () => []
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/change')
  assert.match(sent.at(-1).text, /不是 git 仓库/)
})

test('changes command falls back to a single nested repository', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, workspace } = harness
  const nested = { name: 'dsh-qq-bridge', path: '/Users/liuqianhong/misc/dsh-qq-bridge' }
  bridge.discoverRepos = async () => [nested]
  bridge.runGit = async (args, cwd) => {
    assert.deepEqual(args, ['status', '--short', '--branch'])
    if (cwd === workspace.path) throw new Error('fatal: not a git repository')
    assert.equal(cwd, nested.path)
    return '## main\n M index.js\n'
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/change')
  const text = sent.at(-1).text
  assert.match(text, /misc\/dsh-qq-bridge/)
  assert.match(text, /index\.js/)
})

test('approval request can be allowed from QQ', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')

  let outcome
  const pending = bridge.onApproval(
    { agent: { id: 's1' }, toolName: 'bash', reason: '需要写文件' },
    () => Promise.resolve('unavailable'),
  ).then((value) => {
    outcome = value
  })
  await chat.sendChain
  assert.match(sent.at(-1).text, /bash/)
  assert.equal(sent.at(-1).markdown, true)
  const approvalData = sent.at(-1).options.keyboard.content.rows
    .flatMap((row) => row.buttons)
    .map((button) => button.action.data)
  assert.deepEqual(approvalData, ['/y', '/n'])

  await bridge.answerApproval(chat, true)
  await pending
  assert.equal(outcome, 'allowed-once')
})

test('a bare y answers a pending approval', async () => {
  const harness = createHarness()
  const { bridge, chat } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')

  let outcome
  const pending = bridge.onApproval(
    { agent: { id: 's1' }, toolName: 'bash', reason: '需要写文件' },
    () => Promise.resolve('unavailable'),
  ).then((value) => {
    outcome = value
  })
  await chat.sendChain
  await bridge.handleMessage(chat, 'y')
  await pending
  assert.equal(outcome, 'allowed-once')
})

test('approval is also offered to the downstream DSH answerer', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')

  let guiResolve
  const gui = new Promise((resolve) => {
    guiResolve = resolve
  })
  const pending = bridge.onApproval(
    { agent: { id: 's1' }, toolName: 'bash', reason: '需要写文件' },
    () => gui,
  )
  await chat.sendChain
  assert.match(sent.at(-1).text, /bash/)
  assert.equal(chat.approvals.length, 1)

  guiResolve('rejected')
  assert.equal(await pending, 'rejected')
  await chat.sendChain
  assert.equal(chat.approvals.length, 0)
  assert.match(sent.at(-1).text, /已在 DSH 中拒绝/)
})

test('approval for an unrelated session is passed to the next answerer', async () => {
  const harness = createHarness()
  const { bridge, chat } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  const result = bridge.onApproval(
    { agent: { id: 'other-session' }, toolName: 'bash' },
    () => Promise.resolve('rejected'),
  )
  assert.equal(await result, 'rejected')
})

test('normalizeConfig falls back to defaults and environment secret', () => {
  process.env.QQ_BRIDGE_TEST_SECRET = 'from-env'
  const options = normalizeConfig({ appId: 'a', clientSecretEnv: 'QQ_BRIDGE_TEST_SECRET' })
  assert.equal(options.persistBindings, true)
  assert.equal(options.diffColors, true)
  assert.equal(options.maxReplyChars, 2000)
  assert.equal(options.clientSecret, 'from-env')
  assert.equal(options.environment, 'production')
  assert.equal(options.autoApprove, false)
  assert.equal(options.buttons, true)
  assert.equal(options.menus, true)
  assert.equal(options.statusLine, true)
  assert.equal(options.bottomMenu, true)
  assert.equal(options.commandPanel, true)
  assert.equal(normalizeConfig({ appId: 'a', buttons: false }).buttons, false)
  assert.equal(normalizeConfig({ appId: 'a', menus: false }).menus, false)
  assert.equal(normalizeConfig({ appId: 'a', statusLine: false }).statusLine, false)
  assert.equal(normalizeConfig({ appId: 'a', bottomMenu: false }).bottomMenu, false)
  assert.equal(normalizeConfig({ appId: 'a', commandPanel: false }).commandPanel, false)
  assert.equal(normalizeConfig({ appId: 'a', workspaceCreate: false }).workspaceCreate, false)
  assert.equal(
    normalizeConfig({ appId: 'a', workspaceRoot: '~/projects' }).workspaceRoot,
    path.join(homedir(), 'projects'),
  )
  delete process.env.QQ_BRIDGE_TEST_SECRET
})

test('only assistant replies show the current binding and follow title updates', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness

  await bridge.handleMessage(chat, '你好')
  assert.doesNotMatch(sent.at(-1).text, /^📍/)

  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  assert.doesNotMatch(sent.at(-1).text, /^📍/)

  await bridge.handleMessage(chat, 'hi')
  assert.doesNotMatch(sent.at(-1).text, /^📍/)

  bridge.onSessionEvent({ id: 's1' }, { type: 'session/title', data: { title: '新标题' } })
  bridge.onSessionEvent({ id: 's1' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '回复' }] } },
  })
  bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await chat.sendChain
  assert.match(sent.at(-1).text, /^📍 当前会话：misc \/ 新标题/)
})

test('the status header can be disabled by config', async () => {
  const harness = createHarness({ config: { statusLine: false } })
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, 'hi')
  bridge.onSessionEvent({ id: 's1' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '回复' }] } },
  })
  bridge.onSessionEvent({ id: 's1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await chat.sendChain
  assert.doesNotMatch(sent.at(-1).text, /^📍/)
})

test('Chinese command aliases are rejected', async () => {
  const harness = createHarness()
  const { bridge, chat, sent, prompts } = harness
  const before = prompts.length
  await bridge.handleMessage(chat, '/工作区')
  assert.match(sent.at(-1).text, /未知命令/)
  await bridge.handleMessage(chat, '/状态')
  assert.match(sent.at(-1).text, /未知命令/)
  await bridge.handleMessage(chat, '/帮助')
  assert.match(sent.at(-1).text, /未知命令/)
  assert.equal(prompts.length, before)
})

test('the /workspace alias lists workspaces and accepts a name', async () => {
  const harness = createHarness()
  const { bridge, chat, sent } = harness
  await bridge.handleMessage(chat, '/workspace')
  assert.match(sent.at(-1).text, /选择工作区/)
  await bridge.handleMessage(chat, '/workspace misc')
  assert.match(sent.at(-1).text, /的会话/)
})

test('auto menu setup can skip the bottom menu or the command panels', async () => {
  const noPanels = createHarness({ config: { commandPanel: false } })
  const menuCalls = []
  noPanels.gateway.apiRequest = async (method, path) => {
    menuCalls.push(`${method} ${path}`)
    if (path === '/v2/menu') return { menu: { items: [] } }
    return {}
  }
  await noPanels.bridge.onGatewayReady()
  assert.deepEqual(menuCalls, ['GET /v2/menu', 'PUT /v2/menu'])

  const noMenu = createHarness({ config: { bottomMenu: false } })
  const panelCalls = []
  noMenu.gateway.apiRequest = async (method, path) => {
    panelCalls.push(`${method} ${path}`)
    if (path.startsWith('/v2/panels?scope=')) return { is_end: true }
    return { panel_id: 'p' }
  }
  await noMenu.bridge.onGatewayReady()
  assert.deepEqual(panelCalls, [
    'GET /v2/panels?scope=c2c',
    'POST /v2/panels',
    'GET /v2/panels?scope=group',
    'POST /v2/panels',
  ])
})

test('slash-prefixed Chinese exit command unbinds the session', async () => {
  const harness = createHarness()
  const { bridge, chat } = harness
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  assert.equal(chat.sessionId, 's1')
  await bridge.handleMessage(chat, '/unbind')
  assert.equal(chat.sessionId, undefined)
})

test('creates a workspace from an absolute path in private chat', async () => {
  const harness = createHarness({ config: { workspaceRoot: tmpdir() } })
  const { bridge, chat, sent, ctx, workspace } = harness
  const dir = path.join(tmpdir(), `dsh-qq-ws-${Date.now()}`)
  const created = { id: 'w2', title: 'qq-ws', path: dir, sessionIds: [] }
  ctx.workspaceRegistry.create = async (target, title) => {
    created.path = target
    created.title = title ?? 'qq-ws'
    return created
  }
  ctx.workspaceRegistry.get = (id) => (
    id === 'w1' ? workspace : id === 'w2' ? created : undefined
  )
  try {
    await bridge.handleMessage(chat, `/newworkspace ${dir}`)
    assert.equal(chat.workspaceId, 'w2')
    assert.match(sent.at(-1).text, /已创建工作区|暂无会话/)
    const stat = await fsp.stat(dir)
    assert.equal(stat.isDirectory(), true)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('creates a workspace by short name under workspaceRoot', async () => {
  const root = path.join(tmpdir(), `dsh-qq-root-${Date.now()}`)
  const harness = createHarness({ config: { workspaceRoot: root } })
  const { bridge, chat, ctx, workspace } = harness
  const created = { id: 'w4', title: 'demo', path: path.join(root, 'demo'), sessionIds: [] }
  ctx.workspaceRegistry.create = async (target, title) => {
    created.path = target
    created.title = title
    return created
  }
  ctx.workspaceRegistry.get = (id) => (
    id === 'w1' ? workspace : id === 'w4' ? created : undefined
  )
  try {
    await bridge.handleMessage(chat, '/newworkspace demo')
    assert.equal(chat.workspaceId, 'w4')
    assert.equal(await fsp.realpath(created.path), await fsp.realpath(path.join(root, 'demo')))
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('the new-workspace quick command opens the directory browser', async () => {
  const root = path.join(tmpdir(), `dsh-qq-usage-${Date.now()}`)
  await fsp.mkdir(path.join(root, 'existing'), { recursive: true })
  const harness = createHarness({ config: { workspaceRoot: root } })
  const { bridge, chat, sent } = harness
  try {
    await bridge.handleMessage(chat, '/newworkspace')
    assert.equal(chat.menu.mode, 'browse')
    assert.match(sent.at(-1).text, /根目录：/)
    assert.match(sent.at(-1).text, /qqbot-cmd-input/)
    assert.match(sent.at(-1).text, /\/browse /)
    assert.match(sent.at(-1).text, /existing/)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('the browser navigates and creates a subdirectory by name', async () => {
  const root = path.join(tmpdir(), `dsh-qq-browse-${Date.now()}`)
  await fsp.mkdir(path.join(root, 'alpha'), { recursive: true })
  const harness = createHarness({ config: { workspaceRoot: root } })
  const { bridge, chat, sent, ctx, workspace } = harness
  const created = { id: 'w7', title: 'demo', path: path.join(root, 'alpha', 'demo'), sessionIds: [] }
  ctx.workspaceRegistry.create = async (target, title) => {
    created.path = target
    created.title = title
    return created
  }
  ctx.workspaceRegistry.get = (id) => (
    id === 'w1' ? workspace : id === 'w7' ? created : undefined
  )
  try {
    await bridge.handleMessage(chat, '/newworkspace')
    assert.match(sent.at(-1).text, /alpha/)
    await bridge.handleMessage(chat, '1')
    assert.equal(chat.browse.path, await fsp.realpath(path.join(root, 'alpha')))
    await bridge.handleMessage(chat, 'n')
    assert.match(sent.at(-1).text, /请输入新目录名称/)
    await bridge.handleMessage(chat, 'demo')
    assert.equal(chat.workspaceId, 'w7')
    assert.equal(await fsp.realpath(created.path), await fsp.realpath(path.join(root, 'alpha', 'demo')))
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('new workspace outside workspaceRoot is rejected', async () => {
  const root = path.join(tmpdir(), `dsh-qq-contained-${Date.now()}`)
  const outside = path.join(tmpdir(), `dsh-qq-outside-${Date.now()}`)
  const harness = createHarness({ config: { workspaceRoot: root } })
  const { bridge, chat, sent, ctx } = harness
  let created = false
  ctx.workspaceRegistry.create = async () => {
    created = true
    return { id: 'w5', title: 'x', path: outside, sessionIds: [] }
  }
  try {
    await bridge.handleMessage(chat, `/newworkspace ${outside}`)
    assert.equal(created, false)
    assert.match(sent.at(-1).text, /只能在|之外/)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
    await fsp.rm(outside, { recursive: true, force: true })
  }
})

test('a symlink escaping workspaceRoot is rejected', async () => {
  const root = path.join(tmpdir(), `dsh-qq-sym-root-${Date.now()}`)
  const outside = path.join(tmpdir(), `dsh-qq-sym-out-${Date.now()}`)
  await fsp.mkdir(root, { recursive: true })
  await fsp.mkdir(outside, { recursive: true })
  await fsp.symlink(outside, path.join(root, 'escape'), 'dir')
  const harness = createHarness({ config: { workspaceRoot: root } })
  const { bridge, chat, sent, ctx } = harness
  let created = false
  ctx.workspaceRegistry.create = async () => {
    created = true
    return { id: 'w6', title: 'x', path: outside, sessionIds: [] }
  }
  try {
    await bridge.handleMessage(chat, `/newworkspace ${path.join(root, 'escape', 'new')}`)
    assert.equal(created, false)
    assert.match(sent.at(-1).text, /之外|拒绝/)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
    await fsp.rm(outside, { recursive: true, force: true })
  }
})

test('new workspace is rejected in group chats', async () => {
  const harness = createHarness()
  const { bridge, sent, ctx } = harness
  const groupChat = bridge.chat('group:g1', {
    kind: 'group',
    groupOpenid: 'g1',
    memberOpenid: 'm1',
  })
  groupChat.inbound = { msgId: 'g-1', at: Date.now(), replies: 0, windowMs: 60 * 60 * 1000 }
  let created = false
  ctx.workspaceRegistry.create = async () => {
    created = true
    return { id: 'w3', title: 'x', path: '/tmp/x', sessionIds: [] }
  }
  await bridge.handleMessage(groupChat, '/newworkspace /tmp/qq-ws-group')
  assert.equal(created, false)
  assert.match(sent.at(-1).text, /只能在私聊/)
})

test('auto configures the QQ menu and command panels', async () => {
  const harness = createHarness()
  const calls = []
  harness.gateway.apiRequest = async (method, path) => {
    calls.push(`${method} ${path}`)
    if (method === 'GET' && path === '/v2/menu') return { menu: { items: [] } }
    if (method === 'GET' && path.startsWith('/v2/panels?scope=')) return { is_end: true }
    if (method === 'PUT' && path === '/v2/menu') return { version: 1 }
    if (method === 'POST' && path === '/v2/panels') return { panel_id: 'p' }
    return {}
  }
  await harness.bridge.onGatewayReady()
  assert.deepEqual(calls, [
    'GET /v2/menu',
    'PUT /v2/menu',
    'GET /v2/panels?scope=c2c',
    'POST /v2/panels',
    'GET /v2/panels?scope=group',
    'POST /v2/panels',
  ])
  const count = calls.length
  await harness.bridge.onGatewayReady()
  assert.equal(calls.length, count)
})

test('auto menu setup updates a changed panel and skips identical menu', async () => {
  const harness = createHarness()
  const calls = []
  harness.gateway.apiRequest = async (method, path) => {
    calls.push(`${method} ${path}`)
    if (path === '/v2/menu') return { menu: { items: QQ_MENU_ITEMS } }
    if (path.startsWith('/v2/panels?scope=')) {
      const scope = path.endsWith('c2c') ? 'c2c' : 'group'
      return {
        records: [{
          panel_id: `p-${scope}`,
          panel: { remark: `dsh-qq-bridge-${scope}`, items: scope === 'c2c' ? [] : QQ_PANEL_ITEMS },
        }],
      }
    }
    if (method === 'PUT' && path.startsWith('/v2/panels/')) return { version: 2 }
    return {}
  }
  await harness.bridge.onGatewayReady()
  assert.deepEqual(calls, [
    'GET /v2/menu',
    'GET /v2/panels?scope=c2c',
    'PUT /v2/panels/p-c2c',
    'GET /v2/panels?scope=group',
  ])
})

test('auto menu setup never breaks the plugin when the platform rejects it', async () => {
  const harness = createHarness()
  harness.gateway.apiRequest = async () => {
    throw new Error('no permission')
  }
  await assert.doesNotReject(() => harness.bridge.onGatewayReady())
})

test('group @ message routes by the group allowlist and replies in the group', async () => {
  const harness = createHarness({
    config: { allowedOpenids: ['u1'], allowedGroupOpenids: ['g1'] },
    createChat: false,
  })
  harness.bridge.onDispatch('GROUP_AT_MESSAGE_CREATE', {
    id: 'g-1',
    group_openid: 'g1',
    author: { member_openid: 'member-1' },
    content: '你好',
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(harness.bridge.chats.has('group:g1'), true)
  assert.equal(harness.sent.at(-1).scope.kind, 'group')
  assert.equal(harness.sent.at(-1).scope.groupOpenid, 'g1')
  assert.match(harness.sent.at(-1).text, /选择工作区/)
})

test('group messages are ignored when only the user allowlist is configured', async () => {
  const harness = createHarness({
    config: { allowedOpenids: ['u1'] },
    createChat: false,
  })
  harness.bridge.onDispatch('GROUP_AT_MESSAGE_CREATE', {
    id: 'g-2',
    group_openid: 'g1',
    author: { member_openid: 'member-1' },
    content: '你好',
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(harness.bridge.chats.size, 0)
  assert.equal(harness.sent.length, 0)
})


test('/fork lists completed turn nodes newest first with prompts and replies', async () => {
  const { bridge, chat, sent, ctx } = createHarness()
  const ev = (seq, type, data) => ({ type: 'event', event: { seq, type, data } })
  const log = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'user/message', { content: [{ type: 'text', text: '修登录' }] }),
    ev(2, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '先看代码' }] } }),
    ev(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '登录已修好' }] } }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(5, 'turn/start', { turn: 2 }),
    ev(6, 'user/message', { content: [{ type: 'text', text: '写文档' }] }),
    ev(7, 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '文档写完了' }] } }),
    ev(8, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ev(9, 'turn/start', { turn: 3 }),
    ev(10, 'user/message', { content: [{ type: 'text', text: '正在处理的问题' }] }),
    ev(11, 'assistant/message', { turn: 3, message: { content: [{ type: 'text', text: '处理中' }] } }),
  ]
  const requests = []
  ctx.sessionController.fork = async () => ({ sessionId: 's-fork' })
  ctx.sessionController.events = async (request) => {
    requests.push(request)
    return { records: log, hasMore: false }
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/fork')
  const text = sent.at(-1).text
  assert.match(text, /分叉节点/)
  const shown = decoded(text)
  assert.match(shown, /🍴 第2轮：写文档 → 文档写完了/)
  assert.match(shown, /🍴 第1轮：修登录 → 登录已修好/)
  assert.doesNotMatch(shown, /#\d+/)
  assert.doesNotMatch(shown, /正在处理的问题/)
  assert.doesNotMatch(shown, /先看代码/)
  assert.match(text, /text="%2Ffork%201"/)
  assert.match(text, /text="%2Ffork%202"/)
  assert.equal(chat.forkState.nodes.length, 2)
  assert.equal(requests[0].address.sessionId, 's1')
})

test('/fork <序号> forks at the chosen completed node and enters the child', async () => {
  const { bridge, chat, sent, ctx, sessions, prompts } = createHarness()
  const ev = (seq, type, data) => ({ type: 'event', event: { seq, type, data } })
  ctx.sessionController.events = async () => ({
    records: [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'user/message', { content: [{ type: 'text', text: '第一轮问题' }] }),
      ev(2, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '第一轮回答' }] } }),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      ev(4, 'turn/start', { turn: 2 }),
      ev(5, 'user/message', { content: [{ type: 'text', text: '第二轮问题' }] }),
      ev(6, 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '第二轮回答' }] } }),
      ev(7, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ],
    hasMore: false,
  })
  const forks = []
  const renames = []
  ctx.sessionController.fork = async (request) => {
    forks.push(request)
    // Like DSH: the child first inherits the source's title, then the caller renames it.
    sessions.push({ sessionId: 's-fork', updatedAt: Date.now(), running: false, blank: false, projections: { values: { title: '修登录' } } })
    return { sessionId: 's-fork' }
  }
  ctx.sessionController.rename = async (request) => {
    renames.push(request)
    const child = sessions.find((item) => item.sessionId === request.sessionId)
    if (child !== undefined) child.projections = { values: { title: request.title } }
    return { title: request.title, seq: 1 }
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/fork')
  await bridge.handleMessage(chat, '/fork 2')
  assert.deepEqual(forks, [{ sessionId: 's1', atSeq: 3 }])
  assert.deepEqual(renames, [{ sessionId: 's-fork', title: '修登录 (1)' }])
  assert.equal(chat.sessionId, 's-fork')
  assert.equal(chat.sessionTitle, '修登录 (1)')
  assert.equal(chat.workspaceId, 'w1')
  assert.equal(chat.forkState, undefined)
  assert.match(sent.at(-2).text, /已从第 1 轮分叉出新会话/)
  assert.match(sent.at(-1).text, /已进入会话「修登录 \(1\)」/)
  // The new child is a normal bound session: prompts go to it.
  await bridge.handleMessage(chat, '继续这个方向')
  assert.equal(prompts.at(-1).sessionId, 's-fork')
})

test('/fork explains when the session has no completed turns or the node is unavailable', async () => {
  const { bridge, chat, sent, ctx } = createHarness()
  ctx.sessionController.events = async () => ({ records: [], hasMore: false })
  ctx.sessionController.fork = async () => {
    const error = new Error('unavailable')
    error.code = 'session/fork-unavailable'
    throw error
  }
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/fork')
  assert.match(sent.at(-1).text, /还没有已完成的轮次/)
  const ev = (seq, type, data) => ({ type: 'event', event: { seq, type, data } })
  ctx.sessionController.events = async () => ({
    records: [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'user/message', { content: [{ type: 'text', text: '问题' }] }),
      ev(2, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '回答' }] } }),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ],
    hasMore: false,
  })
  await bridge.handleMessage(chat, '/fork')
  await bridge.handleMessage(chat, '/fork 1')
  assert.match(sent.at(-1).text, /该节点已不可分叉/)
  assert.equal(chat.sessionId, 's1')
})

test('fork nodes paginate and stale node selections do not leak across sessions', async () => {
  const { bridge, chat, sent, ctx, sessions } = createHarness()
  const ev = (seq, type, data) => ({ type: 'event', event: { seq, type, data } })
  const records = []
  let seq = 0
  for (let turn = 1; turn <= 12; turn += 1) {
    records.push(ev(seq++, 'turn/start', { turn }))
    records.push(ev(seq++, 'user/message', { content: [{ type: 'text', text: `第${turn}个问题` }] }))
    records.push(ev(seq++, 'assistant/message', { turn, message: { content: [{ type: 'text', text: `第${turn}个回答` }] } }))
    records.push(ev(seq++, 'turn/end', { turn, reason: { kind: 'completed' } }))
  }
  ctx.sessionController.events = async () => ({ records, hasMore: false })
  ctx.sessionController.fork = async () => ({ sessionId: 's-fork' })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '/fork')
  const menuText = () => decoded(sent.slice(-3).map((entry) => entry.text).join(''))
  const menu = menuText()
  assert.match(menu, /第 1\/2 页/)
  assert.match(menu, /🍴 第12轮：第12个问题/)
  assert.doesNotMatch(menu, /第1个问题/)
  await bridge.handleMessage(chat, '/fork next')
  const second = menuText()
  assert.match(second, /第 2\/2 页/)
  assert.match(second, /🍴 第1轮：第1个问题/)
  const controls = sent.at(-1).options.keyboard.content.rows.flatMap((row) => row.buttons)
  assert.ok(controls.some((button) => button.action.data === '/fork prev'))
  await bridge.handleMessage(chat, '/fork prev')
  assert.match(menuText(), /第 1\/2 页/)
  // Switching sessions discards the cached node list.
  await bridge.handleMessage(chat, '/use s2')
  assert.equal(chat.forkState, undefined)
  const forks = []
  ctx.sessionController.fork = async (request) => {
    forks.push(request)
    return { sessionId: 's-child-2' }
  }
  await bridge.handleMessage(chat, '/fork 1')
  assert.equal(forks[0].sessionId, 's2')
  assert.equal(forks[0].atSeq, records.at(-1).event.seq)
})

test('nextForkTitle increments numbered titles or appends (1)', () => {
  assert.equal(nextForkTitle('修登录', new Set()), '修登录 (1)')
  assert.equal(nextForkTitle('修登录 (1)', new Set()), '修登录 (2)')
  assert.equal(nextForkTitle('修登录（2）', new Set()), '修登录（3）')
  assert.equal(nextForkTitle('修登录', new Set(['修登录 (1)', '修登录 (2)'])), '修登录 (3)')
})


test('fork nodes assemble completed turns across event pages in chronological order', async () => {
  const { bridge, chat, sent, ctx } = createHarness()
  const ev = (seq, type, data) => ({ type: 'event', event: { seq, type, data } })
  const log = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'user/message', { content: [{ type: 'text', text: '第一页的问题' }] }),
    ev(2, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '第一页的回答' }] } }),
    ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(4, 'turn/start', { turn: 2 }),
    ev(5, 'user/message', { content: [{ type: 'text', text: '跨页的问题' }] }),
    ev(6, 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '跨页的回答' }] } }),
    ev(7, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
  ]
  const pages = []
  ctx.sessionController.events = async (request) => {
    if (request.beforeSeq === undefined) {
      pages.push(request)
      return { records: log.slice(4), hasMore: true }
    }
    pages.push(request)
    return { records: log.slice(0, request.beforeSeq), hasMore: false }
  }
  ctx.sessionController.fork = async () => ({ sessionId: 's-fork' })
  await bridge.handleMessage(chat, 'hi')
  await bridge.handleMessage(chat, '1')
  await bridge.handleMessage(chat, '1')
  pages.length = 0
  await bridge.handleMessage(chat, '/fork')
  assert.deepEqual(pages.map((request) => request.beforeSeq), [undefined, 4])
  const text = decoded(sent.slice(-3).map((entry) => entry.text).join(''))
  assert.match(text, /🍴 第2轮：跨页的问题 → 跨页的回答/)
  assert.match(text, /🍴 第1轮：第一页的问题 → 第一页的回答/)
})
