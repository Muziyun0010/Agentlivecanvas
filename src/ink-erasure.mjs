import { createInkGeometry, distanceToSegment, nodeLocalToWorld, readInkData } from '@canvas-harness/core'

const epsilon = 1e-8
const segmentBlockSize = 16
const preparedStrokes = new WeakMap()
const pathGeometry = new WeakMap()

export function inkStrokeForErasing(node) {
  const ink = readInkData(node)
  if (!ink?.points.length) return null
  const scaleX = node.w / Math.max(1, ink.intrinsicWidth)
  const scaleY = node.h / Math.max(1, ink.intrinsicHeight)
  const samples = ink.points.map(([x, y, pressure]) => {
    const world = nodeLocalToWorld({ x: x * scaleX, y: y * scaleY }, node)
    return { x, y, pressure, worldX: world.x, worldY: world.y }
  })
  return { node, ink, scaleX, scaleY, paths: [samples] }
}

function intersectRanges([start, end], [low, high]) {
  return [Math.max(start, low), Math.min(end, high)]
}

function axisRange(offset, direction, lower, upper) {
  if (direction === 0) return offset > lower && offset < upper ? [0, 1] : [1, 0]
  const near = (lower - offset) / direction
  const far = (upper - offset) / direction
  return [Math.min(near, far), Math.max(near, far)]
}

function circleInterval(x, y, dx, dy, lengthSquared, radius) {
  const closest = -(x * dx + y * dy) / lengthSquared
  const distance = (x + dx * closest) ** 2 + (y + dy * closest) ** 2
  const along = (radius * radius - distance) / lengthSquared
  if (along <= 0) return [1, 0]
  const half = Math.sqrt(along)
  return intersectRanges([closest - half, closest + half], [0, 1])
}

// The swept disk is a rectangle with two circular ends. Its intersection
// with a stroke segment is one interval, even between widely spaced samples.
function capsuleInterval(first, last, brush) {
  const { start, end, ux, uy, length, radius } = brush
  const dx = last.worldX - first.worldX, dy = last.worldY - first.worldY
  const x = first.worldX - start.x, y = first.worldY - start.y
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared === 0) {
    return distanceToSegment({ x: first.worldX, y: first.worldY }, start, end) <= radius ? [0, 1] : null
  }
  const initial = circleInterval(x, y, dx, dy, lengthSquared, radius)
  if (length === 0) return initial[1] - initial[0] > epsilon ? initial : null
  const final = circleInterval(first.worldX - end.x, first.worldY - end.y, dx, dy, lengthSquared, radius)
  const middle = intersectRanges(intersectRanges(
    axisRange(x * ux + y * uy, dx * ux + dy * uy, 0, length),
    axisRange(y * ux - x * uy, dy * ux - dx * uy, -radius, radius),
  ), [0, 1])
  const segments = [initial, middle, final].filter(([low, high]) => high > low)
  if (!segments.length) return null
  const low = Math.min(...segments.map(range => range[0])), high = Math.max(...segments.map(range => range[1]))
  return high - low > epsilon ? [low, high] : null
}

function sampleBetween(a, b, t) {
  const mix = key => a[key] + (b[key] - a[key]) * t
  return { x: mix('x'), y: mix('y'), pressure: mix('pressure'), worldX: mix('worldX'), worldY: mix('worldY') }
}

export function eraserBrush(start, end, radius) {
  const length = Math.hypot(end.x - start.x, end.y - start.y)
  return { start, end, length, radius, ux: length ? (end.x - start.x) / length : 0,
    uy: length ? (end.y - start.y) / length : 0, left: Math.min(start.x, end.x) - radius,
    right: Math.max(start.x, end.x) + radius, top: Math.min(start.y, end.y) - radius,
    bottom: Math.max(start.y, end.y) + radius }
}

// Fixed-size leaves keep spatial checks cheap without rasterizing long segments
// into a grid. Bounds stay valid for the full gesture because cuts are expressed
// as intervals on the original samples, never on rebuilt fragments.
function segmentBounds(samples, first = 0, last = samples.length - 1) {
  if (last - first > segmentBlockSize) {
    const middle = Math.floor((first + last) / 2)
    const a = segmentBounds(samples, first, middle), b = segmentBounds(samples, middle, last)
    return { left: Math.min(a.left, b.left), right: Math.max(a.right, b.right),
      top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom), children: [a, b] }
  }
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (let i = first; i <= last; i++) {
    const { worldX, worldY } = samples[i]
    left = Math.min(left, worldX); right = Math.max(right, worldX)
    top = Math.min(top, worldY); bottom = Math.max(bottom, worldY)
  }
  return { left, right, top, bottom, first, last }
}

function firstCutAfter(cuts, start) {
  let low = 0, high = cuts.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (cuts[middle][1] < start - epsilon) low = middle + 1
    else high = middle
  }
  return low
}

function addCut(cuts, start, end) {
  const first = firstCutAfter(cuts, start)
  const preceding = cuts[first]
  if (preceding && preceding[0] <= start + epsilon && preceding[1] >= end - epsilon) return false
  let last = first
  while (last < cuts.length && cuts[last][0] <= end + epsilon) {
    start = Math.min(start, cuts[last][0]); end = Math.max(end, cuts[last][1])
    last++
  }
  cuts.splice(first, last - first, [start, end])
  return true
}

function cutSegments(samples, bounds, cuts, brush) {
  if (bounds.left > brush.right || bounds.right < brush.left || bounds.top > brush.bottom || bounds.bottom < brush.top) return false
  let changed = false
  if (bounds.children) {
    for (const child of bounds.children) if (cutSegments(samples, child, cuts, brush)) changed = true
    return changed
  }
  for (let i = bounds.first; i < bounds.last; i++) {
    const first = samples[i], last = samples[i + 1]
    if (Math.min(first.worldX, last.worldX) > brush.right || Math.max(first.worldX, last.worldX) < brush.left ||
        Math.min(first.worldY, last.worldY) > brush.bottom || Math.max(first.worldY, last.worldY) < brush.top) continue
    const cut = cuts[firstCutAfter(cuts, i)]
    if (cut && cut[0] <= i && cut[1] >= i + 1) continue
    const erased = capsuleInterval(first, last, brush)
    if (erased && addCut(cuts, i + (erased[0] <= epsilon ? 0 : erased[0]), i + (erased[1] >= 1 - epsilon ? 1 : erased[1]))) changed = true
  }
  return changed
}

function cutPath(stroke, brush) {
  const { samples, bounds, cuts } = stroke
  if (samples.length !== 1) return cutSegments(samples, bounds, cuts, brush)
  if (cuts.length) return false
  const [{ worldX: x, worldY: y }] = samples
  return distanceToSegment({ x, y }, brush.start, brush.end) <= brush.radius && addCut(cuts, 0, 1)
}

function samplesInRange(samples, first, last) {
  const floorFirst = Math.floor(first), floorLast = Math.floor(last)
  const points = samples.slice(Math.ceil(first), floorLast + 1)
  if (floorFirst !== first) points.unshift(sampleBetween(samples[floorFirst], samples[floorFirst + 1], first - floorFirst))
  if (floorLast !== last) points.push(sampleBetween(samples[floorLast], samples[floorLast + 1], last - floorLast))
  return points
}

function survivingPaths(stroke) {
  const { samples, cuts } = stroke
  if (!cuts.length) return [samples]
  if (samples.length === 1) return []
  const paths = []
  const previous = stroke.survivors
  const survivors = new Map()
  function addRange(first, last) {
    if (last - first <= epsilon) return
    const old = previous?.get(first)
    const path = old?.last === last ? old.path : samplesInRange(samples, first, last)
    survivors.set(first, { last, path })
    paths.push(path)
  }
  let first = 0
  for (const [start, end] of cuts) {
    addRange(first, start)
    first = end
  }
  addRange(first, samples.length - 1)
  stroke.survivors = survivors
  return paths
}

export function startInkErasure(node) {
  let cached = preparedStrokes.get(node)
  if (!cached) {
    const original = inkStrokeForErasing(node)
    if (!original) return null
    const samples = original.paths[0]
    cached = { ...original, samples, bounds: segmentBounds(samples) }
    preparedStrokes.set(node, cached)
  }
  return { ...cached, cuts: [] }
}

export function sweepInkStroke(stroke, brushes) {
  let changed = false
  for (const brush of brushes) if (cutPath(stroke, brush)) changed = true
  if (changed) {
    stroke.paths = survivingPaths(stroke)
    stroke.preview = undefined
  }
  return changed
}

export function eraseInkSweep(paths, start, end, radius) {
  const brush = eraserBrush(start, end, radius)
  let changed = false
  const survivors = []
  for (const samples of paths) {
    const stroke = { samples, bounds: segmentBounds(samples), cuts: [] }
    if (cutPath(stroke, brush)) {
      changed = true
      survivors.push(...survivingPaths(stroke))
    } else {
      survivors.push(samples)
    }
  }
  return changed ? survivors : paths
}

function strokeLength(path) {
  let length = 0
  for (let i = 1; i < path.length; i++) {
    length += Math.hypot(path[i].worldX - path[i - 1].worldX, path[i].worldY - path[i - 1].worldY)
  }
  return length
}

// The renderer traces the same pressure outline at either origin. Keep the
// transient bounds cheap and defer tight outline bounds to the single commit.
function inkPreviewGeometry(path, ink) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const { x, y } of path) {
    left = Math.min(left, x); top = Math.min(top, y)
    right = Math.max(right, x); bottom = Math.max(bottom, y)
  }
  const x = left - ink.size / 2, y = top - ink.size / 2
  const w = Math.max(1, right - left + ink.size), h = Math.max(1, bottom - top + ink.size)
  return { x, y, w, h, ink: { ...ink, intrinsicWidth: w, intrinsicHeight: h,
    points: path.map(point => [point.x - x, point.y - y, point.pressure]) } }
}

export function inkErasureFragments({ node, ink, scaleX, scaleY, paths }, preview = false) {
  const ordered = paths.map(path => {
    let cached = pathGeometry.get(path)
    if (!cached) {
      cached = { length: strokeLength(path) }
      pathGeometry.set(path, cached)
    }
    const geometry = preview ? cached.preview ??= inkPreviewGeometry(path, ink)
      : cached.exact ??= createInkGeometry(path, ink.size, ink)
    return { length: cached.length, geometry }
  }).sort((a, b) => b.length - a.length)
  const fragments = []
  for (const { geometry } of ordered) {
    if (!geometry) continue
    const w = geometry.w * scaleX, h = geometry.h * scaleY
    const center = nodeLocalToWorld({ x: geometry.x * scaleX + w / 2, y: geometry.y * scaleY + h / 2 }, node)
    const patch = { x: center.x - w / 2, y: center.y - h / 2, w, h }
    const drawing = { drawing: geometry.ink, ink: geometry.ink }
    fragments.push(fragments.length
      ? { id: node.id, type: 'ink', ...patch, angle: node.angle, z: node.z, groups: node.groups, style: node.style, content: '',
        data: { kind: 'note', stable: false, ports: [], ...(node.data.color && { color: node.data.color }), ...drawing } }
      : { ...node, ...patch, data: { ...node.data, ...drawing } })
  }
  return fragments
}
