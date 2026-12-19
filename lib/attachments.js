import { promises as fsp } from 'node:fs'
import nodePath from 'node:path'
import { errorMessage, truncate } from './format.js'
import { asString, isInsideDirectory, parseIndex, resolveSessionDirectory } from './utils.js'

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
const QQ_DIRECT_UPLOAD_LIMIT = 5 * 1024 * 1024

export function attachmentImageMediaType(value) {
  const mediaType = String(value ?? '').split(';')[0].trim().toLowerCase()
  return IMAGE_MEDIA_TYPES.has(mediaType) ? mediaType : undefined
}

export function extractMediaBlocks(content) {
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if ((block.type === 'image' || block.type === 'file') && block.attachment !== undefined) {
      blocks.push({ type: block.type, attachment: block.attachment })
    }
  }
  return blocks
}

const MARKDOWN_LINK = /(!?)\[([^\]]*)\]\((?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g

export function extractLocalFileLinks(value) {
  const links = []
  const seen = new Set()
  const text = String(value ?? '').replace(MARKDOWN_LINK, (match, _image, label, angle, plain) => {
    let path = String(angle ?? plain ?? '').trim()
    if (path.length === 0 || /^(?:https?:|mailto:|#)/i.test(path)) return match
    if (path.startsWith('file://')) path = path.slice(7)
    else if (path.startsWith('sandbox:')) path = path.slice(8)
    try {
      if (/%[0-9a-f]{2}/i.test(path)) path = decodeURIComponent(path)
    } catch {
      // keep the literal path
    }
    if (!path.startsWith('/') && !path.startsWith('~/') && !path.startsWith('./') && !path.startsWith('../')) {
      return match
    }
    if (!seen.has(path)) {
      seen.add(path)
      links.push({ path, label: label.trim() })
    }
    return ''
  }).replace(/\n{3,}/g, '\n\n').trim()
  return { text, links }
}

export async function* toAsyncChunks(buffer) {
  const chunkSize = 64 * 1024
  for (let offset = 0; offset < buffer.length; offset += chunkSize) {
    yield buffer.subarray(offset, offset + chunkSize)
  }
}

export const attachmentMethods = {
  async downloadAttachment(attachment) {
    const url = asString(attachment?.url)
    if (!/^https?:\/\//i.test(url)) throw new Error('附件地址无效')
    const declared = Number(attachment?.size)
    if (Number.isFinite(declared) && declared > this.options.maxAttachmentBytes) {
      throw new Error(`附件超过 ${Math.round(this.options.maxAttachmentBytes / 1024 / 1024)} MB 限制`)
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`附件下载失败（HTTP ${response.status}）`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > this.options.maxAttachmentBytes) {
      throw new Error(`附件超过 ${Math.round(this.options.maxAttachmentBytes / 1024 / 1024)} MB 限制`)
    }
    return buffer
  },
  async uploadAttachment(sessionId, attachment) {
    if (typeof this.ctx.fileUploads?.uploadStream !== 'function') {
      throw new Error('当前 DSH 不支持附件上传')
    }
    const buffer = await this.downloadAttachment(attachment)
    const name = attachment.name || `附件-${Date.now()}`
    const mediaType = attachmentImageMediaType(attachment.contentType)
    if (mediaType !== undefined && typeof this.ctx.fileUploads.uploadImageStream === 'function') {
      const value = await this.ctx.fileUploads.uploadImageStream({
        sessionId,
        data: toAsyncChunks(buffer),
        mediaType,
        name,
      })
      return value.receiptId
    }
    const value = await this.ctx.fileUploads.uploadStream({
      sessionId,
      data: toAsyncChunks(buffer),
      name,
    })
    return value.receiptId
  },
  async readOutboundBlock(chat, block) {
    if (chat.sessionId === undefined) throw new Error('当前没有绑定会话')
    const limit = Math.min(this.options.maxAttachmentBytes, QQ_DIRECT_UPLOAD_LIMIT)
    if (block.type === 'image' && block.attachment !== undefined) {
      if (typeof this.ctx.sessionController.attachment !== 'function') {
        throw new Error('当前 DSH 不支持读取图片附件')
      }
      const value = await this.ctx.sessionController.attachment({
        sessionId: chat.sessionId,
        attachment: block.attachment,
      })
      const data = Buffer.from(asString(value?.data), 'base64')
      if (data.length === 0) throw new Error('图片附件内容为空')
      if (data.length > limit) throw new Error('图片超过 QQ 直传 5 MB 限制')
      return {
        fileType: 1,
        data,
        name: asString(block.attachment.name) || `image-${Date.now()}`,
      }
    }
    if (block.type === 'file' && block.attachment !== undefined) {
      const attachments = typeof this.ctx.get === 'function' ? this.ctx.get('attachments') : undefined
      let data
      if (typeof attachments?.readFileStream === 'function') {
        const chunks = []
        for await (const chunk of attachments.readFileStream(block.attachment)) {
          chunks.push(Buffer.from(chunk))
        }
        data = Buffer.concat(chunks)
      } else if (typeof attachments?.fileHostPath === 'function') {
        const hostPath = attachments.fileHostPath(block.attachment)
        if (typeof hostPath !== 'string') throw new Error('无法定位文件附件')
        data = await fsp.readFile(hostPath)
      } else {
        throw new Error('当前 DSH 不支持读取文件附件')
      }
      if (data.length === 0) throw new Error('文件附件内容为空')
      if (data.length > limit) throw new Error('文件超过 QQ 直传 5 MB 限制')
      return {
        fileType: 4,
        data,
        name: asString(block.attachment.name) || `file-${Date.now()}`,
      }
    }
    throw new Error('不支持的出站附件类型')
  },
  async sendMediaBlocks(chat, blocks) {
    if (chat.sessionId === undefined || !Array.isArray(blocks) || blocks.length === 0) return
    for (const block of blocks) {
      try {
        const media = await this.readOutboundBlock(chat, block)
        const uploaded = await this.gateway.uploadMedia(chat.scope, media)
        const fileInfo = asString(uploaded?.file_info)
        if (fileInfo.length === 0) throw new Error('QQ 未返回 file_info')
        await this.deliverMedia(chat, fileInfo)
      } catch (error) {
        this.log('warn', `outbound media failed: ${errorMessage(error)}`)
        await this.send(chat, `附件发送失败：${truncate(errorMessage(error), 300)}`)
      }
    }
  },
  async sendWorkspaceFile(chat, ref) {
    if (chat.sessionId === undefined) {
      await this.send(chat, '当前没有绑定会话。')
      return
    }
    const input = String(ref ?? '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim()
    if (input.length === 0) {
      await this.send(chat, '附件路径无效。')
      return
    }
    try {
      let found
      try {
        const value = await this.ctx.sessionController.list({}, AbortSignal.timeout(20_000))
        found = (value?.items ?? []).find((item) => String(item.sessionId) === String(chat.sessionId))
      } catch {
        found = undefined
      }
      const workspace = this.ctx.workspaceRegistry.get(chat.workspaceId) ?? this.workspaceForSession(chat.sessionId)
      const directory = resolveSessionDirectory(found, workspace)
      if (directory.length === 0) {
        await this.send(chat, '当前会话没有可用目录。')
        return
      }
      const canonicalDirectory = await fsp.realpath(directory).catch(() => directory)
      const target = nodePath.resolve(directory, input)
      let canonical
      try {
        canonical = await fsp.realpath(target)
      } catch {
        await this.send(chat, `文件不存在：${truncate(input, 80)}`)
        return
      }
      if (!isInsideDirectory(canonicalDirectory, canonical)) {
        await this.send(chat, '只能发送当前会话目录内的文件。')
        return
      }
      const stat = await fsp.stat(canonical)
      if (!stat.isFile()) {
        await this.send(chat, '该路径不是文件。')
        return
      }
      const limit = Math.min(this.options.maxAttachmentBytes, QQ_DIRECT_UPLOAD_LIMIT)
      if (stat.size > limit) {
        await this.send(chat, `文件超过 QQ 直传 ${Math.round(limit / 1024 / 1024)} MB 限制。`)
        return
      }
      const data = await fsp.readFile(canonical)
      const fileType = IMAGE_EXTENSIONS.has(nodePath.extname(canonical).toLowerCase()) ? 1 : 4
      let uploaded
      try {
        uploaded = await this.gateway.uploadMedia(chat.scope, {
          fileType,
          data,
          name: nodePath.basename(canonical),
        })
      } catch (error) {
        if (fileType !== 1) throw error
        uploaded = await this.gateway.uploadMedia(chat.scope, {
          fileType: 4,
          data,
          name: nodePath.basename(canonical),
        })
      }
      const fileInfo = asString(uploaded?.file_info)
      if (fileInfo.length === 0) throw new Error('QQ 未返回 file_info')
      await this.deliverMedia(chat, fileInfo)
    } catch (error) {
      await this.send(chat, `文件发送失败：${truncate(errorMessage(error), 300)}`)
    }
  },
  async sendPendingAttachment(chat, ref) {
    const index = parseIndex(String(ref ?? '').trim(), chat.pendingAttachments.length)
    if (index === undefined) {
      await this.send(chat, '请回复附件序号。')
      return
    }
    const item = chat.pendingAttachments[index]
    if (item.type === 'path') {
      await this.sendWorkspaceFile(chat, item.path)
      return
    }
    if (item.type === 'block') {
      await this.sendMediaBlocks(chat, [item.block])
      return
    }
    await this.send(chat, '该附件已失效。')
  }
}
