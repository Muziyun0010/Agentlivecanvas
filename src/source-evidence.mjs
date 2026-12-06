import { defaultPlacement, InputError, maxSourceReferences, titleOf } from './project.mjs'
import { assetUrl, parseMarkdown, researchWebLinks, webUrl } from './research-markdown.mjs'

export const excerptLimit = 4000
export const researchBody = (text = '') => text.trim().split('\n').slice(1).join('\n')

export function nextSourceReferenceId(sources) {
  let index = sources.length + 1
  while (sources.some(source => source.id === 'source-' + index)) index++
  return 'source-' + index
}

export function isCitableEvidence(node) {
  return node && !node.sourceId && (node.kind === 'evidence' || node.kind === 'fact' || Boolean(node.experimentRun))
}

export function canvasEvidenceReference(evidence, source) {
  const { url, accessedAt, messageId, page, excerpt } = source ?? {}
  return { objectId: evidence.id, label: (source?.label ?? titleOf(evidence)).slice(0, 160).toWellFormed(),
    ...(url && { url }), ...(url && accessedAt && { accessedAt }), ...(messageId && { messageId }),
    ...(page !== undefined && { page }), ...(excerpt !== undefined && { excerpt }) }
}

const referenceFields = ['objectId', 'label', 'url', 'accessedAt', 'messageId', 'page', 'excerpt']
const sameReference = (recorded, selected) => Boolean(recorded && referenceFields.every(key => recorded[key] === selected[key]))

export function citeCanvasEvidencePatch(world, { appearanceId, noteId, scope, evidenceId, sourceId, expected, insert }) {
  const appearance = world.nodes.find(node => node.id === appearanceId)
  const note = world.nodes.find(node => node.id === noteId && !node.sourceId)
  if (!note || note.drawing || note.kind === 'suggestion' || !appearance || appearance.parentId !== scope ||
      (appearance.sourceId ?? appearance.id) !== noteId) {
    throw new InputError('笔记的画布已变化。请在当前笔记中重新添加引用。')
  }
  const evidence = world.nodes.find(node => node.id === evidenceId)
  const source = sourceId === undefined ? undefined : evidence?.sources?.find(row => row.id === sourceId)
  if (!isCitableEvidence(evidence) || evidenceId === noteId || (sourceId !== undefined && !source)) {
    throw new InputError('所选证据或引用已变化。请重新选择。')
  }
  const reference = canvasEvidenceReference(evidence, source)
  if (!sameReference(expected, reference)) throw new InputError('所选来源已变化。请核对最新内容后再引用。')

  const sources = note.sources ?? []
  const existing = sources.find(row => sameReference(row, reference))
  if (!existing && sources.length >= maxSourceReferences) throw new InputError(`单个对象最多 ${maxSourceReferences} 条引用。`)
  const id = existing?.id ?? nextSourceReferenceId(sources)
  const update = { id: noteId, ...(!existing && { sources: [...sources, { id, ...reference }] }) }
  if (insert) {
    if (note.format !== 'markdown') throw new InputError('当前正文是纯文本。可以先保存来源，再切换到 Markdown 插入引用。')
    const current = note.text ?? '', marker = `[@${id}]`
    const last = parseMarkdown(researchBody(current)).at(-1)
    if (last?.type !== 'paragraph' || last.text !== marker) {
      const text = `${current.trim() ? current : titleOf(note)}\n\n${marker}`
      if (text.length > 20000) throw new InputError('已达到正文长度上限。仍可只保存来源。')
      const paragraph = parseMarkdown(researchBody(text)).at(-1)
      if (paragraph?.type !== 'paragraph' || paragraph.text !== marker) {
        throw new InputError('正文末尾的 Markdown 块还未结束。可以先保存来源。')
      }
      update.text = text
    }
  }
  return update.text === undefined && update.sources === undefined ? null : { nodes: [update] }
}

export function sourceEvidencePatch(world, { appearanceId, sourceId, scope, evidenceId, target, excerpt, page, reasoning }) {
  const appearance = world.nodes.find(node => node.id === appearanceId)
  const source = world.nodes.find(node => node.id === sourceId && !node.sourceId)
  if (!source || !appearance || appearance.parentId !== scope || (appearance.sourceId ?? appearance.id) !== sourceId) {
    throw new InputError('原对象已移走或删除。请从它当前所在的位置重新摘录。')
  }
  if (typeof excerpt !== 'string' || !excerpt.trim() || excerpt.length > excerptLimit) {
    throw new InputError(`请输入原文摘录，长度最多 ${excerptLimit} 字符。`)
  }
  if (reasoning !== undefined && (typeof reasoning !== 'string' || reasoning.length > excerptLimit)) {
    throw new InputError(`推导依据最多 ${excerptLimit} 字符。`)
  }

  let attachment, webSource
  if (target.kind === 'attachment') {
    const selected = target.media
    attachment = source.media?.find(item => item.type === selected.type && item.url === selected.url && item.name === selected.name)
    if (!attachment) throw new InputError('原附件已变化。请打开当前附件重新摘录。')
    const url = attachment.type === 'link' ? webUrl(attachment.url) : assetUrl(attachment.url)
    if (!url) throw new InputError('原附件地址无效。')
    if (attachment.type === 'link') {
      const snapshot = target.snapshot
      const capturedUrl = webUrl(snapshot?.url)
      if (snapshot && (!capturedUrl || typeof snapshot.accessedAt !== 'string' || !Number.isFinite(Date.parse(snapshot.accessedAt)))) {
        throw new InputError('网页读取结果无效。请重新打开链接后摘录。')
      }
      webSource = snapshot ? { url: capturedUrl, label: typeof snapshot.title === 'string' && snapshot.title || attachment.name, accessedAt: snapshot.accessedAt }
        : { url, label: attachment.name }
    }
  } else {
    const body = researchBody(source.text)
    if (target.kind !== 'body' || !target.text || body !== target.text || (source.format ?? 'plain') !== target.format) {
      throw new InputError('原正文已变化。请从当前正文重新摘录。')
    }
    if (target.url !== undefined) {
      const url = webUrl(target.url)
      webSource = source.format === 'markdown' && url && researchWebLinks(parseMarkdown(body)).find(link => link.url === url)
      if (!webSource) throw new InputError('所选网页链接不在当前正文中。请重新选择来源。')
    }
  }
  if (page !== undefined && (attachment?.type !== 'pdf' || !Number.isSafeInteger(page) || page < 1)) {
    throw new InputError('PDF 页码须为正整数。')
  }

  const label = (webSource?.label.trim() || attachment?.name.trim() || titleOf(source)).replace(/\s+/g, ' ').slice(0, 120).toWellFormed()
  const local = attachment && attachment.type !== 'link'
  const node = { id: evidenceId, parentId: scope, kind: 'evidence', format: 'markdown', text: `来源摘录 · ${label}\n\n[@excerpt]`,
    sources: [{ id: 'excerpt', label, objectId: sourceId, excerpt, ...(page !== undefined && { page }),
      ...(webSource && { url: webSource.url }), ...(webSource?.accessedAt && { accessedAt: webSource.accessedAt }),
      ...(reasoning?.trim() && { reasoning }) }],
    ...(local && { media: [attachment] }) }
  const origin = world.positions.find(position => position.id === appearanceId) ?? defaultPlacement
  return { nodes: [node], positions: [{ id: evidenceId, x: origin.x + origin.w + 64, y: origin.y, w: 322,
    h: attachment?.type === 'image' ? 292 : 170 }] }
}
