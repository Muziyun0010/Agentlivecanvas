import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { addRelation, makeBoard, portEnd } from '../src/board-store.mjs'
import { arrangePorts, defaultPorts, localPort, portsOf } from '../src/editor-model.mjs'
import { createNodeContour, visualEdgeGeometry, visualLocalPort, visualWorldPort } from '../src/node-fluid.mjs'

const port = (id, side, offset) => ({ id, side, offset, direction: 'out', name: id })

test('port arrangement preserves identity and visual order while centering only the requested sides', () => {
  const legacy = port('left', 'left', .27)
  const existing = [port('lower', 'right', .82), legacy, port('upper', 'right', .12), port('new', 'right', .5)]
  const arranged = arrangePorts(existing, 'right')
  assert.deepEqual(arranged.map(row => [row.id, row.offset]), [['lower', .74], ['left', .27], ['upper', .26], ['new', .5]])
  assert.equal(arranged[1], legacy)
  assert.deepEqual(arrangePorts(arranged, ['right']), arranged)
  assert.equal(arrangePorts(arranged.filter(row => ['left', 'upper'].includes(row.id)))[0].offset, .5)

  const crowded = arrangePorts(Array.from({ length: 64 }, (_, i) => port(String(i), 'top', .5)))
  assert.ok(crowded.every((row, i) => row.offset >= .14 && row.offset <= .86 && (!i || row.offset > crowded[i - 1].offset)))
  assert.equal(crowded[0].offset + crowded.at(-1).offset, 1)
})

test('rearranged, rotated ports share their recess and attached edge through a resize', async () => {
  const world = JSON.parse(await readFile(new URL('../examples/reading-lab.json', import.meta.url)))
  const store = makeBoard(world, null, undefined, () => null)
  const from = 'research-question', to = 'observation-space', relation = 'port-layout-edge'
  const other = port('alternate', 'right', .5)
  let node = store.getNode(from)
  store.updateNode(from, { angle: Math.PI / 6,
    data: { ...node.data, ports: arrangePorts([...defaultPorts, other], 'right') } })
  addRelation(store, from, to, '', relation, { fromPort: other.id })

  function check() {
    node = store.getNode(from)
    const socket = portsOf(node).find(row => row.id === other.id)
    const local = localPort(node, socket)
    const visible = visualLocalPort(store, node, local)
    const contour = createNodeContour(node.w, node.h, portsOf(node))
    assert.ok(contour.points.some(point => Math.hypot(point.x - visible.x, point.y - visible.y) < 1e-6))
    assert.deepEqual(portEnd(node, true, other.id).localOffset, local)
    const edge = store.getEdge(relation)
    assert.deepEqual(edge.source.localOffset, local)
    assert.deepEqual(visualEdgeGeometry(store, edge, store.getEdgeGeometry(relation)).source, visualWorldPort(store, node, local))
    return local.y / node.h
  }
  assert.equal(check(), .62)
  store.updateNode(from, { h: node.h * 1.6, data: { ...node.data,
    ports: arrangePorts(portsOf(node).filter(row => row.id !== 'out'), 'right') } })
  assert.equal(check(), .5)
})
