export const maxMessageQuotes = 12
const excerptLimit = 600
const messageId = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/
const authors = new Set(['user', 'agent', 'gpt', 'codex'])

export function discussionMessageText(message) {
  return message.text || (message.citations ?? []).map(quote => quote.excerpt + (quote.truncated ? '…' : '')).join('\n\n')
}

export function discussionCitation(message) {
  const text = discussionMessageText(message)
  let end = Math.min(text.length, excerptLimit)
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end -= 1
  const excerpt = text.slice(0, end).toWellFormed()
  return { messageId: message.id, sender: message.sender ?? 'user', excerpt,
    sourceRevision: message.contextRevision, sourceTime: message.ts, ...(end < text.length && { truncated: true }) }
}

export const isDiscussionCitationSource = (citation, message) => Boolean(message && message.id === citation.messageId &&
  message.contextRevision === citation.sourceRevision && message.ts === citation.sourceTime)

export function discussionMessagePath(projectId, message) {
  return '/?' + new URLSearchParams({ projectId, message: message.id,
    messageRevision: String(message.contextRevision), messageTime: message.ts })
}

export function validDiscussionCitations(citations, ownId) {
  if (citations === undefined) return true
  if (!Array.isArray(citations) || citations.length > maxMessageQuotes) return false
  const seen = new Set([ownId])
  for (const cited of citations) {
    if (!cited || typeof cited !== 'object' || Array.isArray(cited) ||
        Object.keys(cited).some(key => !['messageId', 'sender', 'excerpt', 'truncated', 'sourceRevision', 'sourceTime'].includes(key)) ||
        typeof cited.messageId !== 'string' || !messageId.test(cited.messageId) || seen.has(cited.messageId) ||
        !authors.has(cited.sender) || typeof cited.excerpt !== 'string' || cited.excerpt.length > excerptLimit ||
        !Number.isSafeInteger(cited.sourceRevision) || typeof cited.sourceTime !== 'string' || !Number.isFinite(Date.parse(cited.sourceTime)) ||
        !cited.excerpt.isWellFormed() || (cited.truncated !== undefined && typeof cited.truncated !== 'boolean')) return false
    seen.add(cited.messageId)
  }
  return true
}
