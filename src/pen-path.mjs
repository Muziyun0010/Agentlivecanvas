import { distanceToSegment } from '@canvas-harness/core'

function worldAnchors(drawing, bounds) {
  return drawing.anchors.map(({ x, y, dx, dy, inDx, inDy }) => ({
    x: bounds.x + x * bounds.w, y: bounds.y + y * bounds.h,
    dx: dx * bounds.w, dy: dy * bounds.h,
    ...(inDx === undefined ? {} : { inDx: inDx * bounds.w, inDy: inDy * bounds.h }),
  }))
}

export function penPathHandle({ dx, dy, inDx, inDy }, side) {
  return side === 'in' ? { x: inDx ?? -dx, y: inDy ?? -dy } : { x: dx, y: dy }
}

function control(anchor, side) {
  const vector = penPathHandle(anchor, side)
  return { x: anchor.x + vector.x, y: anchor.y + vector.y }
}

export function constrainPenDirection({ x, y }) {
  const increment = Math.PI / 4
  const angle = Math.round(Math.atan2(y, x) / increment) * increment
  const axisX = Math.cos(angle), axisY = Math.sin(angle)
  const length = x * axisX + y * axisY
  return { x: Math.abs(axisX) < 1e-10 ? 0 : length * axisX, y: Math.abs(axisY) < 1e-10 ? 0 : length * axisY }
}

function eachSegment(anchors, closed, visit) {
  const count = closed ? anchors.length : anchors.length - 1
  for (let index = 0; index < count; index++) {
    const start = anchors[index], end = anchors[(index + 1) % anchors.length]
    visit(start, control(start, 'out'), control(end, 'in'), end)
  }
}

function anchorBounds(anchors, closed) {
  let left = anchors[0].x, right = left, top = anchors[0].y, bottom = top
  eachSegment(anchors, closed, (...points) => {
    for (const { x, y } of points) {
      left = Math.min(left, x); right = Math.max(right, x)
      top = Math.min(top, y); bottom = Math.max(bottom, y)
    }
  })
  const w = Math.max(1, right - left), h = Math.max(1, bottom - top)
  return { x: (left + right - w) / 2, y: (top + bottom - h) / 2, w, h }
}

export function penPathPlacement(anchors, closed) {
  if (anchors.length < (closed ? 3 : 2)) return null
  const position = anchorBounds(anchors, closed)
  const { x, y, w, h } = position
  const coordinate = value => Math.max(0, Math.min(1, value))
  // An unused end handle can extend much farther than an open path's bounds.
  // Used handles already lie within the control polygon that defines them.
  const handle = value => Math.max(-32, Math.min(32, value))
  return { position, drawing: { type: 'path', closed, anchors: anchors.map(anchor => ({
    x: coordinate((anchor.x - x) / w), y: coordinate((anchor.y - y) / h), dx: handle(anchor.dx / w), dy: handle(anchor.dy / h),
    ...(anchor.inDx === undefined ? {} : { inDx: handle(anchor.inDx / w), inDy: handle(anchor.inDy / h) }),
  })) } }
}

export function penPathBounds(drawing, bounds) {
  return anchorBounds(worldAnchors(drawing, bounds), drawing.closed)
}

export function tracePenPath(ctx, drawing, bounds) {
  const anchors = worldAnchors(drawing, bounds)
  ctx.beginPath()
  ctx.moveTo(anchors[0].x, anchors[0].y)
  eachSegment(anchors, drawing.closed, (start, outgoing, incoming, end) => {
    if (outgoing.x === start.x && outgoing.y === start.y && incoming.x === end.x && incoming.y === end.y) ctx.lineTo(end.x, end.y)
    else ctx.bezierCurveTo(outgoing.x, outgoing.y, incoming.x, incoming.y, end.x, end.y)
  })
  if (drawing.closed) ctx.closePath()
}

export function paintPenPath(ctx, node) {
  const drawing = node.data.drawing
  ctx.save()
  tracePenPath(ctx, drawing, { x: 0, y: 0, w: node.w, h: node.h })
  if (drawing.closed && drawing.fill) {
    ctx.fillStyle = drawing.fill
    ctx.fill('evenodd')
  }
  ctx.strokeStyle = node.style.strokeColor
  ctx.lineWidth = node.style.strokeWidth ?? 2
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.stroke()
  ctx.restore()
}

export function penPathSvg(anchors) {
  if (!anchors.length) return ''
  const commands = [`M${anchors[0].x} ${anchors[0].y}`]
  eachSegment(anchors, false, (start, outgoing, incoming, end) => {
    if (outgoing.x === start.x && outgoing.y === start.y && incoming.x === end.x && incoming.y === end.y) commands.push(`L${end.x} ${end.y}`)
    else commands.push(`C${outgoing.x} ${outgoing.y} ${incoming.x} ${incoming.y} ${end.x} ${end.y}`)
  })
  return commands.join(' ')
}

const midpoint = (a, b) => ({ x: a.x + (b.x - a.x) / 2, y: a.y + (b.y - a.y) / 2 })

function flattenCurve(points, a, b, c, d, tolerance, depth = 0) {
  if (depth === 9 || Math.max(distanceToSegment(b, a, d), distanceToSegment(c, a, d)) <= tolerance) {
    points.push({ x: d.x, y: d.y })
    return
  }
  const left = midpoint(a, b), middle = midpoint(b, c), right = midpoint(c, d)
  const inward = midpoint(left, middle), outward = midpoint(middle, right), center = midpoint(inward, outward)
  flattenCurve(points, a, left, inward, center, tolerance, depth + 1)
  flattenCurve(points, center, outward, right, d, tolerance, depth + 1)
}

export function penPathPoints(drawing, bounds, precision = .75) {
  const anchors = worldAnchors(drawing, bounds)
  const points = [{ x: anchors[0].x, y: anchors[0].y }]
  eachSegment(anchors, drawing.closed, (a, b, c, d) => flattenCurve(points, a, b, c, d, precision))
  return points
}

function inside(points, { x, y }) {
  let found = false
  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1], b = points[index]
    if ((a.y > y) !== (b.y > y) && x < a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y)) found = !found
  }
  return found
}

export function penPathContains(drawing, bounds, point) {
  return drawing.closed && inside(penPathPoints(drawing, bounds), point)
}

export function hitPenPath(drawing, bounds, point, tolerance = 4) {
  const points = penPathPoints(drawing, bounds, Math.max(.1, Math.min(.75, tolerance / 3)))
  for (let index = 1; index < points.length; index++) {
    if (distanceToSegment(point, points[index - 1], points[index]) <= tolerance) return true
  }
  return Boolean(drawing.closed && drawing.fill) && inside(points, point)
}
