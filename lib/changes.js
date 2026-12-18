import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import nodePath from 'node:path'
import { promisify } from 'node:util'
import { errorMessage, truncate } from './format.js'
import { formatDiffForChat, splitDiffPages } from './diff.js'
import { escapeCmdInput, parseCurrentBranch, parseIndex } from './utils.js'

const execFileAsync = promisify(execFile)


export const changeMethods = {
  async runGit(args, cwd) {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    })
    return stdout
  },
  async currentBranch(cwd) {
    if (typeof cwd !== 'string' || cwd.length === 0) return ''
    try {
      return parseCurrentBranch(await this.runGit(['status', '--short', '--branch'], cwd))
    } catch {
      return ''
    }
  },
  async discoverRepos(root, depth = 0, seen = new Set()) {
    const repos = []
    let real
    try {
      real = await fsp.realpath(root)
    } catch {
      return repos
    }
    if (seen.has(real)) return repos
    seen.add(real)
    let entries
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return repos
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const repoPath = nodePath.join(root, entry.name)
      let stat
      try {
        stat = await fsp.stat(repoPath)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      let gitStat
      try {
        gitStat = await fsp.stat(nodePath.join(repoPath, '.git'))
      } catch {
        gitStat = undefined
      }
      if (gitStat !== undefined) {
        repos.push({ name: entry.name, path: repoPath })
        continue
      }
      if (depth < 2) repos.push(...await this.discoverRepos(repoPath, depth + 1, seen))
    }
    return repos.sort((left, right) => left.path.localeCompare(right.path))
  },
  async showRepoSelector(chat, workspace, repos) {
    chat.repoChoices = repos
    chat.menu = { mode: 'repos', workspaceIds: [], sessionIds: [] }
    const shown = repos
    const lines = [`📂 工作区「${workspace.title}」找到 ${repos.length} 个 git 仓库：`, '']
    shown.forEach((repo) => {
      const relative = nodePath.relative(workspace.path, repo.path) || repo.name
      lines.push(`<qqbot-cmd-input text="/change ${escapeCmdInput(relative)}" show="${escapeCmdInput(`📁 ${relative}`)}" reference="false"/>`)
    })
    await this.sendMenu(chat, lines.join('\n'), [], [
      { label: '返回', data: 'b' },
      { label: '取消', data: 'x' },
    ])
  },
  async handleRepoMenu(chat, text) {
    const raw = text.trim()
    const lower = raw.toLowerCase()
    if (lower === 'x') {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.repoChoices = []
      await this.send(chat, '已取消。')
      return
    }
    if (lower === 'b') {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.repoChoices = []
      await this.send(chat, '已返回。')
      return
    }
    const index = parseIndex(raw, chat.repoChoices.length)
    if (index === undefined) {
      await this.send(chat, '请点击仓库，或回复序号。')
      return
    }
    const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId)
    const repo = chat.repoChoices[index]
    chat.repoChoices = []
    if (workspace === undefined || repo === undefined) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '仓库上下文已失效，请重新执行 /change。')
      return
    }
    await this.showChanges(chat, nodePath.relative(workspace.path, repo.path))
  },
  async showChanges(chat, arg, parentArg) {
    if (chat.workspaceId === undefined) {
      await this.send(chat, '当前没有选择工作区。')
      return
    }
    const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId)
    if (workspace === undefined) {
      await this.send(chat, '当前工作区不存在，请重新选择。')
      return
    }
    chat.changeParent = parentArg
    const raw = String(arg ?? '').trim()
    let target = workspace.path
    let label = workspace.title
    if (raw.length > 0) {
      target = nodePath.resolve(workspace.path, raw)
      const relative = nodePath.relative(workspace.path, target)
      if (relative.startsWith('..') || nodePath.isAbsolute(relative)) {
        await this.send(chat, '子路径必须位于当前工作区内。')
        return
      }
      label = `${workspace.title}/${relative || '.'}`
    }
    let status
    try {
      status = await this.runGit(['status', '--short', '--branch'], target)
    } catch (error) {
      const message = errorMessage(error)
      if (raw.length > 0 || !/not a git repository/i.test(message)) {
        await this.send(chat, /not a git repository/i.test(message)
          ? `「${label}」不是 git 仓库。`
          : `读取工作区变更失败：${truncate(message, 300)}`)
        return
      }
      const repos = await this.discoverRepos(workspace.path)
      if (repos.length === 0) {
        await this.send(chat, `当前工作区「${workspace.title}」不是 git 仓库，也没有找到子仓库。`)
        return
      }
      if (repos.length > 1) {
        await this.showRepoSelector(chat, workspace, repos)
        return
      }
      target = repos[0].path
      label = `${workspace.title}/${repos[0].name}`
      try {
        status = await this.runGit(['status', '--short', '--branch'], target)
      } catch (repoError) {
        await this.send(chat, `读取工作区变更失败：${truncate(errorMessage(repoError), 300)}`)
        return
      }
    }
    const lines = String(status)
      .split('\n')
      .map((line) => line.replace(/\r$/, ''))
      .filter((line) => line.trim().length > 0)
    const branch = lines[0]?.startsWith('## ') ? lines.shift() : ''
    const files = []
    for (const line of lines) {
      const code = line.slice(0, 2)
      let filePath = line.slice(3).trim()
      let original
      let directory = false
      if (filePath.includes(' -> ')) {
        const parts = filePath.split(' -> ')
        original = parts[0]
        filePath = parts[1]
      }
      if (filePath.endsWith('/')) {
        directory = true
        filePath = filePath.replace(/\/+$/, '')
      }
      if (filePath.length === 0) continue
      let repo = false
      if (!directory && (code.trim() === '??')) {
        try {
          const entryStat = await fsp.stat(nodePath.join(target, filePath))
          if (entryStat.isDirectory()) directory = true
        } catch {
          // keep as a normal untracked entry
        }
      }
      if (directory) {
        try {
          await fsp.stat(nodePath.join(target, filePath, '.git'))
          repo = true
        } catch {
          repo = false
        }
      }
      files.push({ path: filePath, status: code.trim() || code, original, directory, repo })
    }
    if (files.length === 0) {
      await this.send(chat, `📂 「${label}」干净。${branch ? `\n${branch}` : ''}`)
      return
    }
    const root = { dirs: new Map(), files: [] }
    for (const file of files) {
      const parts = file.path.split('/')
      let node = root
      for (let index = 0; index < parts.length - 1; index += 1) {
        const name = parts[index]
        if (!node.dirs.has(name)) node.dirs.set(name, { dirs: new Map(), files: [] })
        node = node.dirs.get(name)
      }
      node.files.push({ ...file, name: parts[parts.length - 1] })
    }
    const treeLines = []
    const choices = []
    const render = (node, depth) => {
      const indent = '  '.repeat(depth)
      const directories = [...node.dirs.entries()].sort(([left], [right]) => left.localeCompare(right))
      for (const [name, child] of directories) {
        treeLines.push(`${indent}- **📁 ${name}/**`)
        render(child, depth + 1)
      }
      const files = node.files.slice().sort((left, right) => left.name.localeCompare(right.name))
      for (const file of files) {
        choices.push(file)
        const label = `📄 ${file.name}${file.directory ? '/' : ''}  ${file.repo ? '(git 仓库)' : file.status}`
        treeLines.push(`${indent}- <qqbot-cmd-input text="/diff ${escapeCmdInput(file.path)}" show="${escapeCmdInput(label)}" reference="false"/>`)
      }
    }
    render(root, 0)
    chat.changeFiles = choices
    chat.changeContext = { target, label }
    chat.changeArg = raw
    chat.menu = { mode: 'changes', workspaceIds: [], sessionIds: [] }
    const body = [
      `📂 「${label}」变更（${choices.length} 个文件）：`,
      ...(branch ? [`分支：${branch.replace(/^##\s*/, '')}`] : []),
      '',
      ...treeLines,
    ].join('\n')
    await this.sendMenu(chat, body, [], [
      { label: '返回', data: 'b' },
      { label: '取消', data: 'x' },
    ])
  },
  async handleChangesMenu(chat, text) {
    const raw = text.trim()
    const lower = raw.toLowerCase()
    if (lower === 'x') {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.changeFiles = []
      chat.changeContext = undefined
      await this.send(chat, '已取消。')
      return
    }
    if (lower === 'b') {
      if (chat.changeParent !== undefined) {
        const parent = chat.changeParent
        chat.changeParent = undefined
        await this.showChanges(chat, parent)
        return
      }
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      chat.changeFiles = []
      chat.changeContext = undefined
      await this.send(chat, '已返回。')
      return
    }
    const index = parseIndex(raw, chat.changeFiles.length)
    if (index === undefined) {
      await this.send(chat, '请点击文件，或回复序号。')
      return
    }
    await this.showFileDiff(chat, chat.changeFiles[index])
  },
  async showFileDiffByRef(chat, ref) {
    const context = chat.changeContext
    if (context === undefined || !Array.isArray(chat.changeFiles) || chat.changeFiles.length === 0) {
      await this.send(chat, '变更列表已失效，请重新执行 /change。')
      return
    }
    const query = String(ref).trim().replace(/^\.\//, '')
    let file = chat.changeFiles.find((entry) => entry.path === query)
    if (file === undefined) {
      const absolute = nodePath.resolve(context.target, query)
      const relative = nodePath.relative(context.target, absolute)
      file = chat.changeFiles.find((entry) => entry.path === relative)
    }
    if (file === undefined) {
      await this.send(chat, `当前变更列表里没有「${truncate(query, 80)}」；请重新执行 /change。`)
      return
    }
    await this.showFileDiff(chat, file)
  },
  async showFileDiff(chat, file) {
    const context = chat.changeContext
    if (context === undefined) {
      await this.send(chat, '变更上下文已失效，请重新执行 /change。')
      return
    }
    let diff
    try {
      if (file.status === '??') {
        const full = nodePath.join(context.target, file.path)
        const stat = await fsp.stat(full)
        if (stat.isDirectory()) {
          let nestedGit
          try {
            nestedGit = await fsp.stat(nodePath.join(full, '.git'))
          } catch {
            nestedGit = undefined
          }
          if (nestedGit !== undefined) {
            const relative = nodePath.relative(context.target, full)
            await this.showChanges(chat, relative, chat.changeArg)
            return
          }
          const entries = await fsp.readdir(full, { withFileTypes: true })
          const names = entries.slice(0, 10).map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`)
          await this.send(chat, [
            `📂 ${file.path} 是未跟踪目录，不是单个文件。`,
            names.length > 0 ? `包含：${names.join('、')}${entries.length > names.length ? '…' : ''}` : '目录为空。',
            '未跟踪目录不做逐行 diff。',
          ].join('\n'))
          return
        }
        if (stat.size > 200_000) {
          await this.send(chat, `📄 ${file.path} 是未跟踪文件，大小 ${stat.size} 字节，超过 200 KB，未展开。`)
          return
        }
        const content = await fsp.readFile(full, 'utf8')
        diff = `diff --git a/${file.path} b/${file.path}\nnew file\n${content.split('\n').map((line) => `+${line}`).join('\n')}`
      } else {
        diff = await this.runGit(['diff', '--unified=2', 'HEAD', '--', file.path], context.target)
      }
    } catch (error) {
      await this.send(chat, `读取文件差异失败：${truncate(errorMessage(error), 300)}`)
      return
    }
    if (String(diff).trim().length === 0) {
      await this.send(chat, `📄 ${file.path} 没有可显示的差异。`)
      return
    }
    const formatted = formatDiffForChat(diff)
    if (formatted.text.length === 0) {
      await this.send(chat, `📄 ${file.path} 没有可显示的差异。`)
      return
    }
    const limit = Math.max(400, this.options.maxReplyChars - 600)
    const pages = splitDiffPages(formatted.text, limit)
    chat.diff = {
      file,
      pages,
      page: 0,
      target: context.target,
      label: context.label,
      added: formatted.added,
      removed: formatted.removed,
      hunks: formatted.hunks,
    }
    chat.menu = { mode: 'diff', workspaceIds: [], sessionIds: [] }
    await this.showDiffPage(chat, 0)
  },
  async showDiffPage(chat, page) {
    const state = chat.diff
    if (state === undefined || state.pages.length === 0) {
      await this.send(chat, '差异上下文已失效，请重新执行 /change。')
      return
    }
    const index = Math.min(Math.max(page, 0), state.pages.length - 1)
    state.page = index
    const stats = index === 0
      ? ` · +${state.added} -${state.removed}${state.hunks > 0 ? ` · ${state.hunks} 处改动` : ''}`
      : ''
    const header = `📄 ${state.label}/${state.file.path}（${index + 1}/${state.pages.length}）${stats}`
    const controls = []
    if (index > 0) controls.push({ label: '上一页', data: 'p' })
    if (index < state.pages.length - 1) controls.push({ label: '下一页', data: 'n' })
    controls.push({ label: '返回', data: 'b' })
    const body = this.options.diffColors
      ? [
          header,
          '```diff',
          state.pages[index],
          '```',
          '',
          '也可以直接回复 n/p/b。',
        ].join('\n')
      : [
          header,
          state.pages[index],
          '',
          this.options.buttons ? '' : '回复 n 下一页，p 上一页，b 返回。',
        ].join('\n')
    await this.sendMenu(chat, body, [], controls)
  },
  async handleDiffMenu(chat, text) {
    const raw = text.trim()
    const lower = raw.toLowerCase()
    const state = chat.diff
    if (state === undefined) {
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '差异上下文已失效，请重新执行 /change。')
      return
    }
    if (lower === 'b') {
      chat.diff = undefined
      await this.showChanges(chat, chat.changeArg)
      return
    }
    if (lower === 'x') {
      chat.diff = undefined
      chat.menu = { mode: 'idle', workspaceIds: [], sessionIds: [] }
      await this.send(chat, '已取消。')
      return
    }
    if (lower === 'n' || lower === 'next') {
      if (state.page >= state.pages.length - 1) {
        await this.send(chat, '已经是最后一页。')
        return
      }
      await this.showDiffPage(chat, state.page + 1)
      return
    }
    if (lower === 'p' || lower === 'prev') {
      if (state.page <= 0) {
        await this.send(chat, '已经是第一页。')
        return
      }
      await this.showDiffPage(chat, state.page - 1)
      return
    }
    await this.send(chat, '请点击翻页按钮，或回复 n/p。')
  }
}
