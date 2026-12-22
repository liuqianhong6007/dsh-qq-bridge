import { homedir, hostname } from 'node:os'
import nodePath from 'node:path'
import { asString, clampInt, expandHomePath, stringList } from './utils.js'

export const PASSIVE_REPLY_LIMIT = 5
export const GROUP_PASSIVE_WINDOW_MS = 5 * 60 * 1000
export const C2C_PASSIVE_WINDOW_MS = 60 * 60 * 1000
export const MAX_SEND_PARTS = 5

export const HELP_TEXT = [
  'DSH QQ 桥使用说明',
  '/workspace（工作区）  切换工作区',
  '/session（会话）      先选择工作区，再查看该工作区会话',
  '/cursession（当前会话）  查看当前工作区会话',
  '/newsession（新建会话）  先选择工作区再新建会话',
  '/fork（分叉）         选择当前会话的已完成节点，分叉出新会话',
  '/newworkspace（新建工作区） <名称或绝对路径>  新建并进入工作区（仅私聊）',
  '/use（进入） <会话ID>  进入指定会话',
  '/status（状态）       查看当前会话状态',
  '/jobs（后台任务）      查看当前会话的后台任务',
  '/history（历史）       分页查看最近会话历史',
  '/change（变更）       查看文件变更树与单个文件差异',
  '/model（模型）        查看/切换当前模型',
  '/thinking（思考等级）  查看/切换当前模型的思考等级',
  '/permission（权限预设） 查看/切换当前会话的权限预设',
  '/stop（停止）         停止当前回合',
  '/more（继续）          继续发送当前过长的助手回复',
  '/unbind（解绑）       解除当前 QQ 与 DSH 会话的绑定（不结束 DSH 会话）',
  '/whoami（我是谁）     查看你的 OpenID',
  '/help（帮助）         显示本说明',
  '直接发送文字即可与当前会话对话。',
  '审批提示时回复 /y 允许一次，/n 拒绝。',
].join('\n')


export const QQ_MENU_ITEMS = [
  { type: 'send_message', name: '会话', send_message: '/session' },
  { type: 'send_message', name: '变更', send_message: '/change' },
  { type: 'send_message', name: '状态', send_message: '/status' },
  { type: 'send_message', name: '解绑', send_message: '/unbind' },
]


export const QQ_PANEL_ITEMS = [
  { type: 'command', name: 'workspace', desc: '切换工作区' },
  { type: 'command', name: 'session', desc: '选择工作区查看会话' },
  { type: 'command', name: 'newsession', desc: '新建会话' },
  { type: 'command', name: 'fork', desc: '分叉会话' },
  { type: 'command', name: 'newworkspace', desc: '创建目录' },
  { type: 'command', name: 'status', desc: '会话状态' },
  { type: 'command', name: 'change', desc: '查看文件变更' },
  { type: 'command', name: 'jobs', desc: '后台任务' },
  { type: 'command', name: 'model', desc: '切换模型' },
  { type: 'command', name: 'thinking', desc: '思考等级' },
  { type: 'command', name: 'permission', desc: '权限预设' },
  { type: 'command', name: 'help', desc: '命令帮助' },
  { type: 'command', name: 'unbind', desc: '解绑' },
]


export const STALE_CONTROL_TOKENS = new Set(['b', 'x', 'skip', 'next', 'prev', '0'])


export function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const secretEnv = asString(source.clientSecretEnv)
  const secret = asString(source.clientSecret)
    || (secretEnv ? asString(process.env[secretEnv]) : '')
  return {
    appId: asString(source.appId),
    clientSecret: secret,
    environment: source.environment === 'sandbox' ? 'sandbox' : 'production',
    apiBase: asString(source.apiBase),
    wsUrl: asString(source.wsUrl),
    tokenUrl: asString(source.tokenUrl),
    allowedOpenids: stringList(source.allowedOpenids),
    allowedGroupOpenids: stringList(source.allowedGroupOpenids),
    agentPreset: asString(source.agentPreset),
    maxReplyChars: clampInt(source.maxReplyChars, 200, 2000, 2000),
    approvalTimeoutMs: clampInt(source.approvalTimeoutMs, 30000, 1800000, 600000),
    autoApprove: source.autoApprove === true,
    allowActiveMessages: source.allowActiveMessages !== false,
    buttons: source.buttons !== false,
    menus: source.menus !== false,
    bottomMenu: source.bottomMenu !== false,
    commandPanel: source.commandPanel !== false,
    workspaceCreate: source.workspaceCreate !== false,
    instanceLock: source.instanceLock !== false,
    lockDir: asString(source.lockDir) || nodePath.join(homedir(), '.dsh', 'qq-bridge-locks'),
    instanceId: asString(source.instanceId) || `${hostname()}:${process.pid}`,
    workspaceRoot: (() => {
      const root = expandHomePath(source.workspaceRoot)
      return nodePath.isAbsolute(root) ? root : nodePath.join(homedir(), 'projects')
    })(),
    statusLine: source.statusLine !== false,
    modelInStatus: source.modelInStatus !== false,
    diffColors: source.diffColors !== false,
    persistBindings: source.persistBindings !== false,
    stateFile: asString(source.stateFile) || nodePath.join(
      homedir(),
      '.dsh',
      `qq-bridge-state-${String(source.appId ?? 'default').replace(/[^a-zA-Z0-9._-]/g, '_')}.json`,
    ),
    historyMessages: clampInt(source.historyMessages, 0, 20, 4),
    maxAttachmentBytes: clampInt(source.maxAttachmentBytes, 1024, 50 * 1024 * 1024, 20 * 1024 * 1024),
    historyInGroup: source.historyInGroup === true,
    verboseTools: source.verboseTools === true,
  }
}
