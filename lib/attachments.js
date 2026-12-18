const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function attachmentImageMediaType(value) {
  const mediaType = String(value ?? '').split(';')[0].trim().toLowerCase()
  return IMAGE_MEDIA_TYPES.has(mediaType) ? mediaType : undefined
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
  }
}
