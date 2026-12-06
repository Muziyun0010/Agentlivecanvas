import assert from 'node:assert/strict'
import test from 'node:test'
import { createInkGeometry, nodeLocalToWorld } from '@canvas-harness/core'
import { inkBoardNode } from '../src/board-store.mjs'
import { eraseInkSweep, inkErasureFragments, inkStrokeForErasing } from '../src/ink-erasure.mjs'

function stroke(points, options) {
  const geometry = createInkGeometry(points.map(([x, y, pressure = .5]) => ({ x, y, pressure })), 5, options)
  return { ...inkBoardNode({ id: 'ink-1', geometry }), z: 5 }
}

const round = value => Math.round(value * 1000) / 1000
const xs = paths => paths.map(path => path.map(point => round(point.worldX)))

test('a stationary brush cuts a sparse ink segment and interpolates new endpoint pressures', () => {
  const { paths } = inkStrokeForErasing(stroke([[0, 0, .2], [100, 0, .8]]))
  const center = { x: 50, y: 0 }
  const cut = eraseInkSweep(paths, center, center, 10)
  assert.deepEqual(xs(cut), [[0, 40], [60, 100]])
  assert.deepEqual(cut.map(points => points.map(point => round(point.pressure))), [[.2, .44], [.56, .8]])
  assert.equal(eraseInkSweep(cut, center, center, 10), cut)
  const missed = { x: 50, y: 11 }
  assert.equal(eraseInkSweep(paths, missed, missed, 10), paths)
})

test('fast motion trims only the swept capsule, and full coverage also erases a dot', () => {
  const { paths } = inkStrokeForErasing(stroke([[0, 0], [100, 0]]))
  const cut = eraseInkSweep(paths, { x: 15, y: -200 }, { x: 15, y: 200 }, 20)
  assert.deepEqual(xs(cut), [[35, 100]])
  const recut = eraseInkSweep(cut, { x: 65, y: -200 }, { x: 65, y: 200 }, 10)
  assert.deepEqual(xs(recut), [[35, 55], [75, 100]])
  const lateral = eraseInkSweep(paths, { x: -5, y: 6 }, { x: 30, y: 6 }, 10)
  assert.deepEqual(xs(lateral), [[38, 100]])
  assert.deepEqual(eraseInkSweep(paths, { x: 0, y: 0 }, { x: 100, y: 0 }, 10), [])
  const dot = inkStrokeForErasing(stroke([[5, 5]])).paths
  assert.deepEqual(eraseInkSweep(dot, { x: 0, y: 5 }, { x: 10, y: 5 }, 2), [])
})

test('fragment positions preserve rotated ink, scale, pressure, style, and original references', () => {
  const node = stroke([[0, 0, .25], [100, 0, .75]], { smoothing: .6, streamline: .3, thinning: .4 })
  node.w *= 1.8
  node.h *= .6
  node.angle = Math.PI / 3
  node.groups = ['group']
  node.content = '保留原始记录'
  node.style = { ...node.style, strokeColor: '#90afce' }
  node.data = { ...node.data, kind: 'evidence', color: '#90afce', sources: [{ id: 'source', label: '记录' }] }
  const original = inkStrokeForErasing(node)
  const cutPoint = nodeLocalToWorld({
    x: (original.paths[0][0].x + 35) * original.scaleX,
    y: original.paths[0][0].y * original.scaleY,
  }, node)
  const paths = eraseInkSweep(original.paths, cutPoint, cutPoint, 12)
  const [retained, extra] = inkErasureFragments({ ...original, paths })
  assert.ok(retained && extra)
  assert.equal(retained.id, node.id)
  assert.equal(retained.content, node.content)
  assert.deepEqual(retained.data.sources, node.data.sources)
  assert.equal(extra.data.sources, undefined)
  assert.equal(extra.data.kind, 'note')
  for (const fragment of [retained, extra]) {
    assert.equal(fragment.angle, node.angle)
    assert.equal(fragment.z, node.z)
    assert.deepEqual(fragment.groups, node.groups)
    assert.equal(fragment.style.strokeColor, node.style.strokeColor)
    assert.equal(fragment.data.drawing.smoothing, .6)
    assert.equal(fragment.data.drawing.streamline, .3)
    assert.equal(fragment.data.drawing.thinning, .4)
  }
  const rebuilt = [extra, retained].map(fragment => inkStrokeForErasing(fragment).paths[0])
  const positions = shapes => shapes.map(path => path.map(point => [round(point.worldX), round(point.worldY), round(point.pressure)]))
  assert.deepEqual(positions(rebuilt), positions(paths))
})
