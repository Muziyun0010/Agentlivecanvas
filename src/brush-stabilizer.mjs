function windowSize(level) {
  if (typeof level === 'string' && /^S-[1-7]$/.test(level)) return 16 + Number(level.slice(2)) * 4
  const value = Number(level)
  return Number.isInteger(value) && value >= 0 && value <= 15 ? value + 1 : 1
}

function sharpReversal(samples, next) {
  if (samples.length < 3) return false
  const last = samples.at(-1), earlier = samples.at(-2), anchor = samples.at(-3)
  const dx = last.x - anchor.x, dy = last.y - anchor.y
  const travel = Math.hypot(last.x - earlier.x, last.y - earlier.y) + Math.hypot(earlier.x - anchor.x, earlier.y - anchor.y)
  const direct = Math.hypot(dx, dy)
  if (direct < travel * .78) return false
  const nx = next.x - last.x, ny = next.y - last.y
  const distance = Math.hypot(nx, ny)
  return distance >= travel * .18 && dx * nx + dy * ny < -.82 * direct * distance
}

// A bounded trailing window uses accepted samples rather than event times. The
// brush keeps each real pressure sample while only its position is filtered.
export function createBrushStabilizer(level) {
  const width = windowSize(level)
  if (width === 1) return { push: sample => [sample], finish: () => [] }
  const samples = []
  let output

  function finish() {
    const source = samples.at(-1)
    if (!source || (source.x === output.x && source.y === output.y)) return []
    const from = output
    const steps = Math.min(6, Math.max(2, Math.ceil(width / 6)))
    const tail = Array.from({ length: steps - 1 }, (_, index) => {
      const weight = 1 - (1 - (index + 1) / steps) ** 2
      return { x: from.x + (source.x - from.x) * weight, y: from.y + (source.y - from.y) * weight,
        pressure: source.pressure }
    })
    output = source
    tail.push(source)
    return tail
  }

  function push(sample) {
    const last = samples.at(-1)
    if (last?.x === sample.x && last.y === sample.y) {
      samples[samples.length - 1] = sample
      output = { ...output, pressure: sample.pressure }
      return [output]
    }
    const points = []
    if (sharpReversal(samples, sample)) {
      points.push(...finish())
      samples.splice(0, samples.length - 1)
    }
    samples.push(sample)
    if (samples.length > width) samples.shift()
    let x = 0, y = 0, total = 0
    for (const [index, point] of samples.entries()) {
      const weight = index + 1
      x += point.x * weight
      y += point.y * weight
      total += weight
    }
    output = { x: x / total, y: y / total, pressure: sample.pressure }
    points.push(output)
    return points
  }

  return { push, finish }
}
