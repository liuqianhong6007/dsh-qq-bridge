import { errorMessage, truncate } from './format.js'
import { escapeCmdInput, modelLabel, parseIndex } from './utils.js'


export const modelMethods = {
  async findReasoningModel(chat, catalog) {
    const route = chat.model ?? catalog?.default
    if (route?.provider === undefined || route?.model === undefined) return undefined
    for (const group of catalog?.groups ?? []) {
      if (group?.id !== route.provider) continue
      for (const model of group?.models ?? []) {
        if (model?.id === route.model) return { route, model }
      }
    }
    return undefined
  },
  async showReasoning(chat) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (!this.hasModelCatalog()) {
      await this.send(chat, '当前 DSH 不支持模型目录。')
      return
    }
    let catalog
    try {
      catalog = await this.loadModelCatalog()
    } catch (error) {
      await this.send(chat, `读取模型目录失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const found = await this.findReasoningModel(chat, catalog)
    const reasoning = found?.model.reasoning
    if (reasoning === undefined || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) {
      await this.send(chat, '当前模型不支持设置思考等级。')
      return
    }
    const current = chat.reasoningEffort ?? reasoning.defaultEffort
    const currentName = reasoning.efforts.find((effort) => effort.id === current)?.name ?? current ?? '(默认)'
    const lines = [`**🧠 当前思考等级：${currentName}（模型：${found.route.model}）**`, '']
    for (const effort of reasoning.efforts) {
      const label = `🧠 ${effort.name ?? effort.id}`
      lines.push(`<qqbot-cmd-input text="/thinking ${escapeCmdInput(effort.id)}" show="${escapeCmdInput(label)}" reference="false"/>`)
    }
    await this.send(chat, lines.join('\n'), { markdown: true })
  },
  async setReasoning(chat, ref) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (typeof this.ctx.sessionController.selectModel !== 'function') {
      await this.send(chat, '当前 DSH 不支持切换模型。')
      return
    }
    let catalog
    try {
      catalog = await this.loadModelCatalog()
    } catch (error) {
      await this.send(chat, `读取模型目录失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const found = await this.findReasoningModel(chat, catalog)
    const reasoning = found?.model.reasoning
    if (reasoning === undefined || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) {
      await this.send(chat, '当前模型不支持设置思考等级。')
      return
    }
    const query = String(ref).trim().toLowerCase()
    let effort
    if (query === 'default' || query === '默认') {
      effort = reasoning.efforts.find((item) => item.id === reasoning.defaultEffort)
      if (effort === undefined) {
        await this.send(chat, '当前模型没有默认思考等级。')
        return
      }
    } else {
      effort = reasoning.efforts.find((item) => (
        String(item.id).toLowerCase() === query || String(item.name ?? '').toLowerCase() === query
      ))
      if (effort === undefined) {
        effort = reasoning.efforts.find((item) => (
          String(item.id).toLowerCase().includes(query) || String(item.name ?? '').toLowerCase().includes(query)
        ))
      }
    }
    if (effort === undefined) {
      const names = reasoning.efforts.map((item) => item.name ?? item.id).join(' / ')
      await this.send(chat, `没有找到思考等级「${truncate(ref, 40)}」；可选：${names}`)
      return
    }
    try {
      const result = await this.ctx.sessionController.selectModel({
        sessionId: chat.sessionId,
        provider: found.route.provider,
        model: found.route.model,
        reasoningEffort: effort.id,
      })
      chat.reasoningEffort = result?.selected?.reasoningEffort ?? effort.id
      if (result?.selected?.provider && result?.selected?.model) chat.model = result.selected
      await this.send(chat, `✅ 已切换思考等级为 ${effort.name ?? effort.id}。`)
    } catch (error) {
      await this.send(chat, `切换思考等级失败：${truncate(errorMessage(error), 300)}`)
    }
  },
  hasModelCatalog() {
    return typeof this.ctx.modelController?.catalog === 'function'
      || typeof this.ctx.settingsController?.catalog === 'function'
      || typeof this.ctx.sessionController?.modelCatalog === 'function'
  },
  async loadModelCatalog() {
    if (typeof this.ctx.modelController?.catalog === 'function') {
      return this.ctx.modelController.catalog()
    }
    if (typeof this.ctx.settingsController?.catalog === 'function') {
      return this.ctx.settingsController.catalog()
    }
    return this.ctx.sessionController.modelCatalog()
  },
  async showModels(chat) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (!this.hasModelCatalog()) {
      await this.send(chat, '当前 DSH 不支持模型目录。')
      return
    }
    let catalog
    try {
      catalog = await this.loadModelCatalog()
    } catch (error) {
      await this.send(chat, `读取模型目录失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const choices = []
    for (const group of catalog?.groups ?? []) {
      for (const model of group?.models ?? []) {
        choices.push({
          provider: group.id,
          providerName: group.name ?? group.id,
          model: model.id,
          name: model.name ?? model.id,
          reasoning: model.reasoning,
        })
      }
    }
    if (choices.length === 0) {
      await this.send(chat, '没有可用的模型。')
      return
    }
    const shown = choices
    chat.modelChoices = shown
    chat.menu = { mode: 'models', workspaceIds: [], sessionIds: [] }
    if (chat.model === undefined && catalog?.default?.provider && catalog?.default?.model) {
      chat.model = { provider: catalog.default.provider, model: catalog.default.model }
    }
    const lines = [`**🤖 当前模型：${modelLabel(chat.model ?? catalog?.default)}**`, '', '可用模型：', '']
    shown.forEach((choice) => {
      const label = `🧠 ${choice.name}（${choice.providerName}）`
      const text = `${choice.provider}/${choice.model}`
      lines.push(`<qqbot-cmd-input text="/model ${escapeCmdInput(text)}" show="${escapeCmdInput(label)}" reference="false"/>`)
    })
    await this.sendMenu(chat, lines.join('\n'), [], [
      { label: '返回', data: 'b' },
      { label: '取消', data: 'x' },
    ])
  },
  async handleModelMenu(chat, text) {
    const raw = text.trim()
    const lower = raw.toLowerCase()
    if (lower === 'b' || lower === 'x') {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.modelChoices = []
      await this.send(chat, lower === 'x' ? '已取消模型切换。' : '已返回。')
      return
    }
    const index = parseIndex(raw, chat.modelChoices.length)
    if (index === undefined) {
      await this.send(chat, '请点击模型，或回复模型序号。')
      return
    }
    await this.switchModel(chat, chat.modelChoices[index])
  },
  async switchModel(chat, choice) {
    if (chat.sessionId === undefined) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.modelChoices = []
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    if (typeof this.ctx.sessionController.selectModel !== 'function') {
      await this.send(chat, '当前 DSH 不支持切换模型。')
      return
    }
    try {
      const result = await this.ctx.sessionController.selectModel({
        sessionId: chat.sessionId,
        provider: choice.provider,
        model: choice.model,
      })
      chat.model = result?.selected ?? { provider: choice.provider, model: choice.model }
      chat.reasoningEffort = result?.selected?.reasoningEffort ?? choice.reasoning?.defaultEffort
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.modelChoices = []
      await this.send(chat, `✅ 已切换模型为 ${modelLabel(chat.model)}。`)
    } catch (error) {
      await this.send(chat, `切换模型失败：${truncate(errorMessage(error), 300)}`)
    }
  },
  async selectModelByRef(chat, ref) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。请先选择会话。')
      return
    }
    const numeric = parseIndex(String(ref).trim(), chat.modelChoices.length)
    if (numeric !== undefined) {
      await this.switchModel(chat, chat.modelChoices[numeric])
      return
    }
    if (!this.hasModelCatalog()) {
      await this.send(chat, '当前 DSH 不支持模型目录。')
      return
    }
    let catalog
    try {
      catalog = await this.loadModelCatalog()
    } catch (error) {
      await this.send(chat, `读取模型目录失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    const choices = []
    for (const group of catalog?.groups ?? []) {
      for (const model of group?.models ?? []) {
        choices.push({
          provider: group.id,
          providerName: group.name ?? group.id,
          model: model.id,
          name: model.name ?? model.id,
          reasoning: model.reasoning,
        })
      }
    }
    const query = String(ref).trim().toLowerCase()
    const fields = (choice) => [
      choice.model,
      choice.name,
      `${choice.provider}/${choice.model}`,
      `${choice.providerName}/${choice.name}`,
    ].map((value) => String(value).toLowerCase())
    let matches = choices.filter((choice) => fields(choice).includes(query))
    if (matches.length === 0) {
      matches = choices.filter((choice) => fields(choice).some((value) => value.includes(query)))
    }
    if (matches.length === 0) {
      await this.send(chat, `没有找到模型「${truncate(ref, 40)}」；发送 /model 查看列表。`)
      return
    }
    if (matches.length > 1) {
      const names = matches.slice(0, 10).map((choice) => `${choice.name}（${choice.providerName}/${choice.model}）`)
      await this.send(chat, [`匹配到多个模型：`, ...names, '请用更完整的 provider/model 名称。'].join('\n'))
      return
    }
    await this.switchModel(chat, matches[0])
  },
  defaultModelSelection() {
    try {
      const service = typeof this.ctx.get === 'function' ? this.ctx.get('agentDefaultModel') : undefined
      const selection = service?.currentSelection?.()
      if (selection?.provider && selection?.model) {
        return {
          provider: selection.provider,
          model: selection.model,
          ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        }
      }
    } catch {
      // the service may be absent or temporarily unavailable
    }
    return undefined
  }
}
