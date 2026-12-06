export const defaultDrawingRadii = Object.freeze({ ink: 3.5, eraser: 14 })

export function clampDrawingRadius(tool, value) {
  const precision = tool === 'eraser' ? 1 : 2
  if (!Number.isFinite(value)) return defaultDrawingRadii[tool]
  const radius = Math.round(value * precision) / precision
  return Math.max(1 / precision, Math.min(128, radius))
}

export function stepDrawingRadius(tool, value, direction) {
  const radius = clampDrawingRadius(tool, value)
  const step = radius < 8 ? (tool === 'eraser' ? 1 : .5) : radius < 24 ? 1 : radius < 64 ? 2 : 4
  return clampDrawingRadius(tool, radius + Math.sign(direction) * step)
}
