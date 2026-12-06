import { nodeIntersectsRect, worldViewportFromCamera } from '@canvas-harness/core'
import { resolveObject } from './project.mjs'

export const maxViewportDimension = 32768
export const maxSharedSelection = 200

export function validViewportSize(size) {
  return size && [size.width, size.height].every(value => Number.isFinite(value) && value > 0 && value <= maxViewportDimension)
}

export function viewportBounds(camera, size) {
  if (!camera || !validViewportSize(size)) return undefined
  const bounds = worldViewportFromCamera(camera, size.width, size.height)
  if (Number.isFinite(bounds.x + bounds.w) && Number.isFinite(bounds.y + bounds.h) && bounds.w > 0 && bounds.h > 0) return bounds
}

export function visibleScopeNodes(data, bounds) {
  const positions = new Map(data.positions.map(position => [position.id, position]))
  const centerX = bounds.x + bounds.w / 2, centerY = bounds.y + bounds.h / 2
  const distance = ({ x, y, w, h }) => Math.hypot(x + w / 2 - centerX, y + h / 2 - centerY)
  return data.nodes.flatMap(node => {
    const position = positions.get(node.id)
    return position && nodeIntersectsRect({ ...position, angle: position.angle ?? 0 }, bounds) ? [{ node, distance: distance(position) }] : []
  }).sort((a, b) => a.distance - b.distance || a.node.id.localeCompare(b.node.id)).map(({ node }) => node)
}

export function scopeData(world, scope) {
  const objects = new Map(world.nodes.map(node => [node.id, node]))
  const groups = (world.groups ?? []).filter(group => group.scope === scope)
  const collapsed = new Set(groups.filter(group => group.collapsed).map(group => group.id))
  const hidden = new Set(world.positions.filter(position => position.groups?.some(id => collapsed.has(id))).map(position => position.id))
  const nodes = world.nodes.filter(node => node.parentId === scope && !hidden.has(node.id)).map(node => resolveObject(node, objects))
  const ids = new Set(nodes.map(node => node.id))
  return {
    nodes,
    positions: world.positions.filter(position => ids.has(position.id)),
    relations: world.relations.filter(relation => ids.has(relation.from) && ids.has(relation.to)),
    groups,
  }
}

export function scopeTargetIds({ nodes, relations }) {
  return new Set([...nodes, ...relations].map(item => item.id))
}

export function groupBounds(members, collapsed) {
  if (!members.length) return undefined
  const pad = 18
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const { x, y, w, h, angle = 0 } of members) {
    const cosine = Math.abs(Math.cos(angle)), sine = Math.abs(Math.sin(angle))
    const centerX = x + w / 2, centerY = y + h / 2
    const halfWidth = (cosine * w + sine * h) / 2, halfHeight = (sine * w + cosine * h) / 2
    left = Math.min(left, centerX - halfWidth - pad)
    top = Math.min(top, centerY - halfHeight - pad)
    right = Math.max(right, centerX + halfWidth + pad)
    bottom = Math.max(bottom, centerY + halfHeight + pad)
  }
  return { left, top, right, bottom: collapsed ? top + 38 : bottom }
}
