/**
 * DSH ⇄ QQ bridge (Host plugin) entry point.
 *
 * The bridge implementation lives in lib/qq-bridge.js; feature areas are
 * split into cohesive modules under lib/.
 */

import { acquireInstanceLock } from './lib/instance-lock.js'
import { QQGateway } from './lib/qq-gateway.js'
import { errorMessage } from './lib/format.js'
import { QQ_PANEL_ITEMS, QQ_MENU_ITEMS, normalizeConfig } from './lib/config.js'
import { QQBridge } from './lib/qq-bridge.js'

export const inject = ['sessionController', 'modelController', 'fileUploads', 'workspaceRegistry']

export function apply(ctx, config) {
  const options = normalizeConfig(config)
  if (options.appId.length === 0 || options.clientSecret.length === 0) {
    ctx.logger?.warn?.(
      '[qq-bridge] 未配置 appId/clientSecret，插件保持空闲。请在插件配置中填入 QQ 开放平台的 AppID 与 ClientSecret。',
    )
    return
  }

  if (options.instanceLock) {
    let lock
    try {
      lock = acquireInstanceLock({
        lockDir: options.lockDir,
        appId: options.appId,
        instanceId: options.instanceId,
      })
    } catch (error) {
      ctx.logger?.error?.(`[qq-bridge] 获取实例锁失败：${errorMessage(error)}`)
      return
    }
    if (!lock.ok) {
      const holder = lock.holder
      ctx.logger?.error?.(
        `[qq-bridge] 机器人 ${options.appId} 已被另一个 DSH 实例占用`
        + `（${holder?.hostname ?? '?'} / PID ${holder?.pid ?? '?'} / ${holder?.instanceId ?? '?'}）。`
        + ' 本实例保持空闲；请停止另一个实例，或为新环境使用不同的机器人。',
      )
      return
    }
    ctx.effect(() => () => lock.release())
  }

  const logger = {
    info: (message) => ctx.logger?.info?.(message),
    warn: (message) => ctx.logger?.warn?.(message),
    error: (message) => ctx.logger?.error?.(message),
  }

  let bridge
  const gateway = new QQGateway({
    appId: options.appId,
    clientSecret: options.clientSecret,
    environment: options.environment,
    apiBase: options.apiBase || undefined,
    wsUrl: options.wsUrl || undefined,
    tokenUrl: options.tokenUrl || undefined,
    logger,
    onDispatch: (type, data) => bridge?.onDispatch(type, data),
    onReady: () => bridge?.onGatewayReady(),
  })
  bridge = new QQBridge(ctx, gateway, options)

  ctx.effect(() => {
    bridge.start()
    return () => bridge.stop()
  })

  ctx.on('session/event', (session, event) => {
    bridge.onSessionEvent(session, event)
  })

  ctx.on('approval/request', (request, next) => bridge.onApproval(request, next), { prepend: true })
  ctx.on('user-questions/request', (request, next) => bridge.answerUserQuestion(request, next), { prepend: true })

  ctx.logger?.info?.(
    `[qq-bridge] 已启动：${options.environment}，用户白名单 ${options.allowedOpenids.length} 个，群白名单 ${options.allowedGroupOpenids.length} 个。`,
  )
}

export { QQ_MENU_ITEMS, QQ_PANEL_ITEMS, QQBridge, normalizeConfig }
