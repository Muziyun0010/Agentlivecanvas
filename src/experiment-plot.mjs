export const plotDomain = { start: 4, end: 316, top: 5, bottom: 71 }

export function rangePosition(value, min, max) {
  const magnitude = Math.max(Math.abs(min), Math.abs(max), 1)
  const floor = min / magnitude
  const span = max / magnitude - floor
  return (span ? (value / magnitude - floor) / span : (value - min) / (max - min)) * 100
}

function scale(value, { min, max }, start, end) {
  return min === max ? (start + end) / 2 : start + (end - start) * rangePosition(value, min, max) / 100
}

export function experimentPlotPoints(xValues, ySeries) {
  const { start, end, top, bottom } = plotDomain
  const x = xValues ? { min: Math.min(...xValues), max: Math.max(...xValues) }
    : { min: 0, max: ySeries[0].length - 1 }
  const y = { min: Math.min(...ySeries.map(values => Math.min(...values))),
    max: Math.max(...ySeries.map(values => Math.max(...values))) }
  return { x, y,
    points: ySeries.map(values => values.map((value, index) => ({
      x: scale(xValues ? xValues[index] : index, x, start, end), y: scale(value, y, bottom, top),
    }))),
  }
}

export function nearestPlotSample(series, pointer) {
  let nearest = null
  let distance = Infinity
  for (const points of series) {
    for (const [index, point] of points.entries()) {
      const candidate = ((point.x - pointer.x) * pointer.scaleX) ** 2 + ((point.y - pointer.y) * pointer.scaleY) ** 2
      if (candidate < distance || (candidate === distance && index > nearest)) {
        nearest = index
        distance = candidate
      }
    }
  }
  return nearest
}
