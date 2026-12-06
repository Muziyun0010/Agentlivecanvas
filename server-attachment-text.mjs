import { CollaborationError } from './server-collaboration.mjs'

const textLimit = 1024 * 1024
export const attachmentPageLength = 12_000

export function attachmentPage(value) {
  if (value === null) return 1
  const page = Number(value)
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(page)) {
    throw new CollaborationError(400, '页码须为正整数。')
  }
  return page
}

export const attachmentPageOutside = () => new CollaborationError(416, '超出附件可读取的范围。')
export const attachmentClosing = () => new CollaborationError(503, '工作台正在退出。')

export function attachmentBytes(asset, signal) {
  if (signal?.aborted) throw attachmentClosing()
  return Buffer.from(asset.bytes.buffer, asset.bytes.byteOffset, asset.bytes.byteLength)
}

export function readPlainAttachment(asset, page, signal) {
  const bytes = attachmentBytes(asset, signal)
  if (bytes.length > textLimit) throw new CollaborationError(413, '超过 1 MiB 的文本附件请下载后阅读。')
  let text
  try {
    let encoding = 'utf-8'
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
    if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(text)) throw new Error('Invalid text')
  } catch {
    throw new CollaborationError(422, '此附件的编码无法读取。支持 UTF-8 和带 BOM 的 UTF-16。')
  }
  const characters = Array.from(text)
  const pageCount = Math.max(1, Math.ceil(characters.length / attachmentPageLength))
  if (page > pageCount) throw attachmentPageOutside()
  return { kind: 'text', page, pageCount,
    text: characters.slice((page - 1) * attachmentPageLength, page * attachmentPageLength).join('') }
}
