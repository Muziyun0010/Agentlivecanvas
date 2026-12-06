import { webUrl } from './research-markdown.mjs'

const localAttachment = /^\/api\/assets\/[0-9a-f-]{36}$/
const textExtension = /\.(?:txt|text|md|markdown|mdown)$/i

export function readableAttachmentKind(attachment) {
  if (attachment?.type === 'link' && webUrl(attachment.url)) return 'web'
  if (!localAttachment.test(attachment?.url)) return null
  if (attachment.type === 'pdf') return 'pdf'
  return attachment.type === 'file' && textExtension.test(attachment.name) ? 'text' : null
}

export function webAttachmentText(page, document) {
  let title, text = page.text
  if (page.format === 'html') {
    // Template contents stay inert. Only their text is passed to the reader.
    const template = document.createElement('template')
    template.innerHTML = text
    const contents = template.content
    title = contents.querySelector('title')?.textContent.replace(/\s+/g, ' ').trim().slice(0, 120).toWellFormed()
    for (const element of contents.querySelectorAll('title,script,style,template,noscript,iframe,object,svg,canvas,nav,footer,aside,[hidden]')) element.remove()
    const articles = contents.querySelectorAll('article')
    const body = contents.querySelector('main,[role="main"]') ?? (articles.length === 1 ? articles[0] : contents)
    for (const element of body.querySelectorAll('address,blockquote,br,dd,div,dt,h1,h2,h3,h4,h5,h6,hr,li,p,pre,section,tr')) {
      element.before('\n')
      element.after('\n')
    }
    for (const element of body.querySelectorAll('td,th')) element.after('\t')
    text = body.textContent.replace(/\n[\t ]*(?:\n[\t ]*){2,}/g, '\n\n')
  }
  text = text.trim()
  const limit = 60_000
  return { page: 1, ...page, title, text: text.slice(0, limit).toWellFormed(), truncated: text.length > limit }
}
