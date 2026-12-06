import { parseMarkdown, researchObjectLinks } from './research-markdown.mjs'

const governingKinds = new Set(['requirement', 'constraint', 'decision'])

export function governsProject(node) {
  return governingKinds.has(node?.kind) && !['rejected', 'deferred'].includes(node.semantic?.status) &&
    node.semantic?.lifecycle !== 'superseded'
}

export function projectPurpose(outline) {
  if (!outline?.title?.trim()) return null
  const paragraphs = (outline.text ?? '').replace(/\r\n?/g, '\n').trim().split(/\n\s*\n/)
  const firstParagraph = paragraphs.map(block => block.replace(/^(?:#{1,6}[ \t]+[^\n]*\n?)+/, '').trim()).find(Boolean) ?? ''
  const excerpt = firstParagraph.length > 260 ? firstParagraph.slice(0, 260).trimEnd() + '…' : firstParagraph
  return { title: outline.title, excerpt }
}

export function projectPurposeReferences(outline, getNode) {
  if (!outline?.title?.trim() || !outline.text?.includes('object:')) return []
  return researchObjectLinks(parseMarkdown(outline.text)).map(({ id, label }) => {
    const linkTarget = getNode(id)
    const node = linkTarget?.sourceId ? getNode(linkTarget.sourceId) : linkTarget
    return { id, label, node, governs: governsProject(node) }
  })
}

export function projectPurposeBasis(world) {
  if (!world.outline?.text?.includes('object:')) return new Set()
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  return new Set(projectPurposeReferences(world.outline, id => nodes.get(id)).flatMap(({ node, governs }) => governs ? [node.id] : []))
}
