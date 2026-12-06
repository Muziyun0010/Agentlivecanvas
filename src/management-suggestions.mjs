import { nextAdjacentPosition } from './workspace-view.mjs'

const cardWidth = 286
const cardHeight = 170
const cardGap = 48

function suggestionPlacement(world, contextIds) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const basis = contextIds.map(id => {
    const node = nodes.get(id)
    return node?.sourceId ? nodes.get(node.sourceId) : node
  }).find(Boolean)
  const parentId = basis?.parentId ?? null
  const siblings = world.positions.filter(position => nodes.get(position.id)?.parentId === parentId)
  const anchor = siblings.find(position => position.id === basis?.id)
  return { parentId, ...nextAdjacentPosition(siblings, anchor, { width: cardWidth, height: cardHeight, gap: cardGap }) }
}

function plannedSuggestion(world, decision) {
  if (decision?.action !== 'suggest' || !decision.proposal) return
  const prefix = 'suggestion:' + decision.id.slice(0, 64)
  const occupied = new Set([...world.nodes, ...world.relations, ...(world.groups ?? [])].map(row => row.id))
  let id = prefix
  for (let suffix = 2; occupied.has(id); suffix++) id = `${prefix}:${suffix}`
  const { parentId, x, y } = suggestionPlacement(world, decision.contextIds ?? decision.proposal.contextIds ?? [])
  const title = decision.proposal.title.replace(/\s+/g, ' ').trim()
  return {
    node: { id, parentId, kind: 'suggestion', stable: false, format: 'plain', text: title + '\n\n' + decision.reason,
      suggestion: { projectId: world.id, decisionId: decision.id } },
    position: { id, x, y, w: cardWidth, h: cardHeight, angle: 0, z: 0 },
  }
}

export function publishManagementSuggestion(world, decision) {
  if (!decision?.proposal || world.management.decisions.some(row => row.proposal?.key === decision.proposal.key && row.proposal.boardNodeId)) return
  const draft = plannedSuggestion(world, decision)
  if (!draft) return
  world.nodes.push(draft.node)
  world.positions.push(draft.position)
  decision.proposal.boardNodeId = draft.node.id
}

export function managementSuggestionNode(world, decision) {
  const id = decision?.proposal?.boardNodeId
  if (!id) return
  return world.nodes.find(node => node.id === id && node.kind === 'suggestion' && !node.sourceId &&
    node.suggestion?.projectId === world.id && node.suggestion?.decisionId === decision.id)
}

export function managementSuggestionDecision(world, node) {
  const reference = node?.kind === 'suggestion' && node.suggestion
  if (!reference || reference.projectId !== world.id) return
  const decision = world.management?.decisions.find(row => row.id === reference.decisionId)
  if (decision?.proposal?.boardNodeId === node.id) return decision
}

function sameRecord(left, right) {
  if (!left || Object.keys(left).length !== Object.keys(right).length) return false
  return Object.entries(right).every(([key, value]) => typeof value === 'object' && value !== null
    ? sameRecord(left[key], value) : Object.is(left[key], value))
}

export function managementDecisionContent(world, { basis, decision } = {}) {
  const { revision, management, ...document } = world
  if (!basis || !decision?.proposal?.boardNodeId) return document
  const expected = plannedSuggestion(basis, decision)
  const recorded = managementSuggestionNode(world, decision)
  const position = world.positions.find(row => row.id === recorded?.id)
  if (!expected || !sameRecord(recorded, expected.node) || !sameRecord(position, expected.position)) return document
  return { ...document, nodes: world.nodes.filter(node => node !== recorded), positions: world.positions.filter(row => row !== position) }
}
