import { webUrl } from './research-markdown.mjs'

const noteTextLimit = 20_000
const urlLimit = 2048

export function boardTextIntake(data, linkDrag = false) {
  const plain = data.getData('text/plain')
  const addresses = data.getData('text/uri-list').split(/\r\n?|\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  const text = plain.trim() ? plain : addresses.join('\n')
  if (!text.trim()) return null
  const singleAddress = linkDrag && addresses.length === 1 && !/[\r\n]/.test(text.trim()) ? addresses[0] : text.trim()
  const url = singleAddress.length <= urlLimit && webUrl(singleAddress)
  if (url && url.length <= urlLimit) {
    const name = new URL(url).hostname.slice(0, 240)
    return { text: name, data: { format: 'markdown', media: [{ type: 'link', name, url }] } }
  }
  const lead = text.trimStart().split(/\r\n?|\n/, 1)[0].replace(/^#{1,6}[ \t]+/, '')
  const title = /^[\p{L}\p{N}]/u.test(lead) ? lead.slice(0, 80).trimEnd().toWellFormed() : '资料摘录'
  if (title.length + 2 + text.length > noteTextLimit) {
    return { error: '导入的文字超过便签容量，请分段粘贴。' }
  }
  // A node's first line is its label. Keep the complete imported text in its readable body.
  return { text: title + '\n\n' + text, data: { format: 'markdown' } }
}
