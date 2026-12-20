import { cmdInputTag, errorMessage, truncate } from './format.js'
import { escapeCmdInput } from './utils.js'

export const permissionMethods = {
  async permissionService() {
    if (typeof this.ctx.get !== 'function') return undefined
    try {
      return this.ctx.get('permissionPresets')
    } catch {
      return undefined
    }
  },
  permissionLabel(catalog, value) {
    const option = catalog?.options?.find((item) => item.value === value)
    return option?.name && option.name !== value ? `${option.name}（${value}）` : value
  },
  async permissionCatalog(service) {
    if (typeof service?.catalog !== 'function') return undefined
    try {
      return await service.catalog()
    } catch {
      return undefined
    }
  },
  async currentPermissionPreset(chat, service, catalog) {
    let current
    try {
      const value = await this.ctx.sessionController.list({}, AbortSignal.timeout(20_000))
      const found = (value?.items ?? []).find((item) => String(item.sessionId) === String(chat.sessionId))
      current = found?.projections?.values?.permissions?.currentValue
    } catch {
      current = undefined
    }
    if (current === undefined && service !== undefined && typeof service.current === 'function') {
      try {
        const resolved = await this.ctx.sessionController.resolveAgent?.(chat.sessionId)
        const agent = resolved?.agent ?? (resolved?.id !== undefined ? resolved : undefined)
        if (agent?.session !== undefined) current = service.current(agent.session)
      } catch {
        current = undefined
      }
    }
    return current ?? catalog?.defaultPreset
  },
  async permissionLines(sessionId, found, options = {}) {
    const service = await this.permissionService()
    const catalog = await this.permissionCatalog(service)
    let preset = found?.projections?.values?.permissions?.currentValue
    if (preset === undefined && service !== undefined && typeof service.current === 'function') {
      try {
        const resolved = await this.ctx.sessionController.resolveAgent?.(sessionId)
        const agent = resolved?.agent ?? (resolved?.id !== undefined ? resolved : undefined)
        if (agent?.session !== undefined) preset = service.current(agent.session)
      } catch (error) {
        this.log('warn', `read permission preset failed: ${errorMessage(error)}`)
      }
    }
    if (preset === undefined) return []
    const label = `🔐 权限预设：${truncate(this.permissionLabel(catalog, preset), 80)}`
    return [options.clickable === true ? cmdInputTag('/permission', label) : label]
  },
  async showPermissionMode(chat) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    const service = await this.permissionService()
    const catalog = await this.permissionCatalog(service)
    if (catalog === undefined || !Array.isArray(catalog.options)) {
      await this.send(chat, '当前 DSH 不支持权限预设。')
      return
    }
    const current = await this.currentPermissionPreset(chat, service, catalog)
    const options = catalog.options
    const currentInOptions = options.some((option) => option.value === current)
    const lines = []
    if (current !== undefined && !currentInOptions) {
      lines.push(`🔐 ${this.permissionLabel(catalog, current)} ✅`)
    }
    for (const option of options) {
      const label = `🔐 ${option.name}${option.value === current ? ' ✅' : ''}`
      lines.push(`<qqbot-cmd-input text="/permission ${escapeCmdInput(option.value)}" show="${escapeCmdInput(label)}" reference="false"/>`)
    }
    await this.send(chat, lines.join('\n'), { markdown: true })
  },
  async setPermissionMode(chat, ref) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    const preset = String(ref).trim()
    if (preset.length === 0) {
      await this.send(chat, '请指定权限预设。')
      return
    }
    const service = await this.permissionService()
    if (typeof service?.setPreset !== 'function' && typeof service?.set !== 'function') {
      await this.send(chat, '当前 DSH 不支持切换权限预设。')
      return
    }
    try {
      let result
      if (typeof service.setPreset === 'function') {
        result = await service.setPreset({ sessionId: chat.sessionId, preset })
      } else {
        const resolved = await this.ctx.sessionController.resolveAgent?.(chat.sessionId)
        const agent = resolved?.agent ?? (resolved?.id !== undefined ? resolved : undefined)
        if (agent?.session === undefined) {
          await this.send(chat, '无法找到当前会话的 Agent，请先进入会话或稍后重试。')
          return
        }
        service.set(agent.session, preset)
      }
      const catalog = await this.permissionCatalog(service)
      const current = result?.currentValue ?? preset
      await this.send(chat, `✅ 已切换权限预设为 ${this.permissionLabel(catalog, current)}。`)
    } catch (error) {
      await this.send(chat, `切换权限预设失败：${truncate(errorMessage(error), 300)}`)
    }
  }
}
