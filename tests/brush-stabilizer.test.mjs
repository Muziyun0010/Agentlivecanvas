import assert from 'node:assert/strict'
import test from 'node:test'
import { createBrushStabilizer } from '../src/brush-stabilizer.mjs'

const point = (x, y = 0, pressure = .5) => ({ x, y, pressure })

test('the off level passes samples through and active levels retain a pen tap and zero pressure', () => {
  const tap = point(120, -20, 0)
  const off = createBrushStabilizer('0')
  assert.equal(off.push(tap)[0], tap)
  assert.deepEqual(off.finish(), [])
  for (const level of ['1', '15', 'S-7']) {
    const brush = createBrushStabilizer(level)
    assert.deepEqual(brush.push(tap), [tap])
    assert.deepEqual(brush.push(point(tap.x, tap.y, .27)), [point(tap.x, tap.y, .27)])
    assert.deepEqual(brush.finish(), [])
  }
})

test('stronger levels reduce positional jitter, preserve samples’ pressure and finish at the raw endpoint', () => {
  const raw = Array.from({ length: 80 }, (_, index) => point(5 * index, index % 2 ? 3 : -3, (index % 17) / 16))
  const noise = level => {
    const brush = createBrushStabilizer(level)
    const filtered = raw.flatMap(sample => brush.push(sample))
    assert.equal(filtered.length, raw.length)
    assert.deepEqual(filtered.map(sample => sample.pressure), raw.map(sample => sample.pressure))
    const tail = brush.finish()
    assert.deepEqual(tail.at(-1), raw.at(-1))
    assert.deepEqual(brush.finish(), [])
    return filtered.slice(48).reduce((sum, sample) => sum + Math.abs(sample.y), 0)
  }
  assert.ok(noise('15') < noise('3'))
  assert.ok(noise('S-7') < noise('15'))
})

test('a sharp reversal reaches the physical turn before returning without overshoot', () => {
  const brush = createBrushStabilizer('S-7')
  const peak = point(30, 0, .83)
  for (const sample of [point(0), point(10), point(20), peak]) brush.push(sample)
  const turn = brush.push(point(16, 0, .42))
  assert.deepEqual(turn.at(-2), peak)
  assert.ok(turn.every(sample => sample.x <= peak.x))
  assert.ok(turn.at(-1).x < peak.x)
  assert.equal(turn.at(-1).pressure, .42)
  brush.push(point(-4, 0, .9))
  assert.deepEqual(brush.finish().at(-1), point(-4, 0, .9))
})

test('processing the same long samples in separate batches yields identical geometry', () => {
  const samples = Array.from({ length: 1200 }, (_, index) => point(index * 2, Math.cos(index / 13) * 20, .7))
  const run = batchSize => {
    const brush = createBrushStabilizer('S-3')
    const path = []
    for (let start = 0; start < samples.length; start += batchSize) {
      for (const sample of samples.slice(start, start + batchSize)) path.push(...brush.push(sample))
    }
    return path.concat(brush.finish())
  }
  assert.deepEqual(run(1), run(87))
  assert.deepEqual(run(87).at(-1), samples.at(-1))
})
