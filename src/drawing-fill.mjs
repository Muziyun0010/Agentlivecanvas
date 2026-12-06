import { drawInkNode, drawWithNodeTransform, nodeAABB, worldToNodeLocal } from '@canvas-harness/core'
import { maxDrawingPoints } from './project.mjs'
import { penPathContains, tracePenPath } from './pen-path.mjs'

export const filledRegionType = 'fill'
const maskLimit = 1024

export function paintFilledRegion(ctx, node) {
  ctx.beginPath()
  for (const ring of node.data.drawing.rings) {
    ctx.moveTo(ring[0][0] * node.w, ring[0][1] * node.h)
    for (let i = 1; i < ring.length; i++) ctx.lineTo(ring[i][0] * node.w, ring[i][1] * node.h)
    ctx.closePath()
  }
  ctx.fillStyle = node.style.strokeColor
  ctx.fill('evenodd')
}

export function containsFilledRegion(node, point) {
  const x = point.x / node.w, y = point.y / node.h
  let inside = false
  for (const ring of node.data.drawing.rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[j], [bx, by] = ring[i]
      if ((ay > y) !== (by > y) && x < ax + (bx - ax) * (y - ay) / (by - ay)) inside = !inside
    }
  }
  return inside
}

function insideShape(node, point) {
  const local = worldToNodeLocal(point, node)
  if (node.type === 'fill') return containsFilledRegion(node, local)
  if (node.type === 'path') return penPathContains(node.data.drawing, { x: 0, y: 0, w: node.w, h: node.h }, local)
  if (node.type === 'ellipse') {
    return (2 * local.x / node.w - 1) ** 2 + (2 * local.y / node.h - 1) ** 2 <= 1
  }
  return local.x >= 0 && local.x <= node.w && local.y >= 0 && local.y <= node.h
}

const visible = (store, node) => node && !node.hidden && !node.groups.some(id => store.getGroup(id)?.collapsed)
const shapes = new Set(['rect', 'ellipse', 'path', filledRegionType])
const boundaries = new Set(['ink', 'rect', 'ellipse', 'path'])

export function drawingToFill(store, point) {
  let top
  for (const id of store.querySpatial({ point }).nodes) {
    const node = store.getNode(id)
    if (!visible(store, node) || !shapes.has(node.type) || !insideShape(node, point)) continue
    if (!top || node.z > top.z || node.z === top.z && node.id > top.id) top = node
  }
  return top
}

// Four-way fill requires a real enclosure. Contact with the edge of the
// working mask means the color would escape onto the infinite board.
export function enclosedFillRings(width, height, x, y, blocked) {
  if (x <= 0 || y <= 0 || x >= width - 1 || y >= height - 1) return null
  const seed = y * width + x
  if (blocked(seed)) return null
  const region = new Uint8Array(width * height)
  const queue = new Int32Array(region.length)
  let head = 0, size = 1
  queue[0] = seed
  region[seed] = 1
  while (head < size) {
    const cell = queue[head++], column = cell % width
    if (!column || column === width - 1 || cell < width || cell >= region.length - width) return null
    for (const next of [cell - 1, cell + 1, cell - width, cell + width]) {
      if (region[next] || blocked(next)) continue
      region[next] = 1
      queue[size++] = next
    }
  }

  const stride = width + 1
  const edges = new Uint8Array(stride * (height + 1))
  for (let i = 0; i < size; i++) {
    const cell = queue[i], vertex = cell + Math.floor(cell / width)
    if (!region[cell - width]) edges[vertex] |= 1
    if (!region[cell + 1]) edges[vertex + 1] |= 2
    if (!region[cell + width]) edges[vertex + stride + 1] |= 4
    if (!region[cell - 1]) edges[vertex + stride] |= 8
  }
  const step = [1, stride, -1, -stride]
  const rings = []
  let pointCount = 0
  for (let start = 0; start < edges.length; start++) while (edges[start]) {
    const ring = []
    let vertex = start, direction = Math.log2(edges[start] & -edges[start]), previous = -1
    do {
      if (direction !== previous) {
        ring.push([vertex % stride, Math.floor(vertex / stride)])
        if (++pointCount > maxDrawingPoints) return null
      }
      edges[vertex] &= ~(1 << direction)
      vertex += step[direction]
      if (vertex === start) break
      previous = direction
      // Walk with filled cells to the right. At a diagonal contact, follow
      // the current wall and leave the other loop for a later pass.
      direction = [(direction + 1) % 4, direction, (direction + 3) % 4]
        .find(next => edges[vertex] & 1 << next)
      if (direction === undefined) return null
    } while (vertex !== start)
    rings.push(ring)
  }
  return rings
}

function outline(ctx, node) {
  if (node.type === 'ink') {
    drawInkNode(ctx, node)
    return
  }
  ctx.beginPath()
  if (node.type === 'path') tracePenPath(ctx, node.data.drawing, { x: 0, y: 0, w: node.w, h: node.h })
  else if (node.type === 'ellipse') ctx.ellipse(node.w / 2, node.h / 2, node.w / 2, node.h / 2, 0, 0, 2 * Math.PI)
  else ctx.rect(0, 0, node.w, node.h)
  ctx.lineWidth = node.style?.strokeWidth ?? 2
  ctx.stroke()
}

export function traceDrawingRegion(store, point, viewport, canvas) {
  if (!viewport.width || !viewport.height) return null
  const zoom = store.getCamera().z
  const halfX = Math.min(2048, viewport.width / zoom), halfY = Math.min(2048, viewport.height / zoom)
  const search = { x: point.x - halfX, y: point.y - halfY, w: halfX * 2, h: halfY * 2 }
  const candidates = [...store.querySpatial({ rect: search }).nodes].map(id => store.getNode(id))
    .filter(node => visible(store, node) && boundaries.has(node.type))
  if (!candidates.length) return null

  let left = point.x, top = point.y, right = point.x, bottom = point.y, z = Infinity
  for (const node of candidates) {
    const box = nodeAABB(node)
    left = Math.min(left, box.x); top = Math.min(top, box.y)
    right = Math.max(right, box.x + box.w); bottom = Math.max(bottom, box.y + box.h)
    z = Math.min(z, node.z)
  }
  left = Math.max(left - 6, search.x); top = Math.max(top - 6, search.y)
  right = Math.min(right + 6, search.x + search.w); bottom = Math.min(bottom + 6, search.y + search.h)
  const scale = Math.min(Math.max(2, 1.5 * zoom), maskLimit / (right - left), maskLimit / (bottom - top))
  const width = canvas.width = Math.ceil((right - left) * scale)
  const height = canvas.height = Math.ceil((bottom - top) * scale)
  if (width < 3 || height < 3) return null
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.setTransform(scale, 0, 0, scale, -left * scale, -top * scale)
  for (const node of candidates) drawWithNodeTransform(ctx, node, () => outline(ctx, node))
  const pixels = ctx.getImageData(0, 0, width, height).data
  const rings = enclosedFillRings(width, height, Math.floor((point.x - left) * scale),
    Math.floor((point.y - top) * scale), cell => pixels[cell * 4 + 3] >= 96)
  if (!rings?.length) return null

  let minX = width, minY = height, maxX = 0, maxY = 0
  for (const ring of rings) for (const [x, y] of ring) {
    minX = Math.min(minX, x); minY = Math.min(minY, y)
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y)
  }
  const w = Math.max(1, (maxX - minX) / scale), h = Math.max(1, (maxY - minY) / scale)
  return { position: { x: left + minX / scale, y: top + minY / scale, w, h, z: z - 1 },
    drawing: { type: filledRegionType, rings: rings.map(ring => ring.map(([x, y]) =>
      [Math.min(1, (x - minX) / (w * scale)), Math.min(1, (y - minY) / (h * scale))])) } }
}
