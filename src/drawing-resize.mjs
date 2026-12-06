import { nodeLocalToWorld, worldToNodeLocal } from '@canvas-harness/core'

export function resolveDrawingResize(node, handle, pointer, { shift, alt }) {
  const horizontal = handle.includes('e') ? 1 : handle.includes('w') ? -1 : 0
  const vertical = handle.includes('s') ? 1 : handle.includes('n') ? -1 : 0
  const { w, h } = node
  const local = worldToNodeLocal(pointer, node)
  const fixedX = alt || !horizontal ? w / 2 : horizontal > 0 ? 0 : w
  const fixedY = alt || !vertical ? h / 2 : vertical > 0 ? 0 : h
  const multiplier = alt ? 2 : 1
  let width = horizontal ? Math.max(1, (local.x - fixedX) * horizontal * multiplier) : w
  let height = vertical ? Math.max(1, (local.y - fixedY) * vertical * multiplier) : h
  if (shift) {
    const factor = horizontal && vertical ? (width * w + height * h) / (w * w + h * h) :
      horizontal ? width / w : height / h
    const scale = Math.max(1 / w, 1 / h, factor)
    width = w * scale
    height = h * scale
  }
  const center = nodeLocalToWorld({
    x: fixedX + (alt ? 0 : horizontal * width / 2),
    y: fixedY + (alt ? 0 : vertical * height / 2),
  }, node)
  return { x: center.x - width / 2, y: center.y - height / 2, w: width, h: height }
}
