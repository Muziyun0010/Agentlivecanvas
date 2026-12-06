import assert from 'node:assert/strict'
import test from 'node:test'
import { nodeLocalToWorld } from '@canvas-harness/core'
import { addBoardObject, boardPatch, makeBoard, setDrawingFill } from '../src/board-store.mjs'
import { containsFilledRegion, drawingToFill, enclosedFillRings } from '../src/drawing-fill.mjs'
import { resolveDrawingResize } from '../src/drawing-resize.mjs'
import { clampDrawingRadius, defaultDrawingRadii, stepDrawingRadius } from '../src/drawing-radius.mjs'
import { applyProjectPatch } from '../src/project.mjs'
import { penPathPlacement } from '../src/pen-path.mjs'

const empty = { version: 1, id: 'drawing-test', revision: 0, nodes: [], positions: [], relations: [] }
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} should equal ${b}`)

test('poured color is contained by the connected enclosure, preserving its hole', () => {
  const width = 12, height = 10
  const outside = (x, y) => x === 1 || x === 10 || y === 1 || y === 8
  const blocked = cell => {
    const x = cell % width, y = Math.floor(cell / width)
    return outside(x, y) || x === 5 && y >= 4 && y <= 5
  }
  const rings = enclosedFillRings(width, height, 3, 3, blocked)
  assert.equal(rings.length, 2)
  const node = { w: width, h: height, data: { drawing: { rings: rings.map(r =>
    r.map(([x, y]) => [x / width, y / height])) } } }
  assert.ok(containsFilledRegion(node, { x: 3, y: 3 }))
  assert.equal(containsFilledRegion(node, { x: 5.5, y: 4.5 }), false)
  assert.equal(containsFilledRegion(node, { x: 11, y: 4 }), false)
  assert.equal(enclosedFillRings(width, height, 3, 3, cell => cell !== 13 && cell !== 14 && blocked(cell)), null)
  assert.equal(enclosedFillRings(width, height, 5, 4, blocked), null)
})

test('bucket paint retains outlines and is undoable in the ordinary board store', () => {
  const store = makeBoard(empty, null)
  const id = addBoardObject(store, { x: 10, y: 15, w: 60, h: 30 },
    { drawing: { type: 'ellipse' }, color: '#112233', ports: [] })
  assert.equal(drawingToFill(store, { x: 11, y: 16 }), undefined)
  const target = drawingToFill(store, { x: 40, y: 30 })
  assert.equal(target.id, id)
  assert.equal(setDrawingFill(store, target, '#ccddee'), true)
  assert.equal(setDrawingFill(store, store.getNode(id), '#ccddee'), false)
  assert.equal(store.getNode(id).style.strokeColor, '#112233')
  assert.equal(store.getNode(id).style.backgroundColor, '#ccddee')
  const world = applyProjectPatch(empty, boardPatch(empty, null, store))
  assert.equal(makeBoard(world, null).getNode(id).style.backgroundColor, '#ccddee')
  store.undo()
  assert.equal(store.getNode(id).style.backgroundColor, 'transparent')

  const regionId = addBoardObject(store, { x: 160, y: 40, w: 45, h: 30 }, {
    drawing: { type: 'fill', rings: [[[0, 0], [1, 0], [1, 1], [0, 1]]] }, color: '#333333', ports: [],
  })
  const region = drawingToFill(store, { x: 180, y: 50 })
  assert.equal(region.id, regionId)
  assert.equal(store.getNodeTypeDef('fill').hitTest(region, { x: 4, y: 4 }), true)
  setDrawingFill(store, region, '#aabbcc')
  const filled = applyProjectPatch(empty, boardPatch(empty, null, store))
  assert.equal(makeBoard(filled, null).getNode(regionId).style.strokeColor, '#aabbcc')
})

test('the same bucket fills a closed pen path and leaves an open pen path alone', () => {
  const store = makeBoard(empty, null)
  const anchors = [{ x: 50, y: 50, dx: 0, dy: 0 }, { x: 100, y: 50, dx: 0, dy: 0 },
    { x: 75, y: 110, dx: 0, dy: 0 }]
  const closed = penPathPlacement(anchors, true)
  const open = penPathPlacement(anchors.map(anchor => ({ ...anchor, x: anchor.x + 200 })), false)
  const create = ({ position, drawing }) => addBoardObject(store, position, { drawing, color: '#445566', ports: [] })
  const closedId = create(closed)
  create(open)
  assert.equal(drawingToFill(store, { x: 275, y: 70 }), undefined)
  const target = drawingToFill(store, { x: 75, y: 70 })
  assert.equal(target.id, closedId)
  setDrawingFill(store, target, '#badada')
  const committed = applyProjectPatch(empty, boardPatch(empty, null, store))
  const loaded = makeBoard(committed, null).getNode(closedId)
  assert.equal(loaded.data.drawing.fill, '#badada')
  assert.equal(loaded.style.strokeColor, '#445566')
})

test('Shift locks both sideways and corner resizing in the object coordinate system', () => {
  const node = { x: 20, y: 30, w: 90, h: 30, angle: .55 }
  const point = (x, y) => nodeLocalToWorld({ x, y }, node)
  const shift = { shift: true, alt: false }
  const east = { ...node, ...resolveDrawingResize(node, 'e', point(180, 15), shift) }
  close(east.w, 180); close(east.h, 60)
  const westMiddle = nodeLocalToWorld({ x: 0, y: east.h / 2 }, east)
  close(westMiddle.x, point(0, 15).x); close(westMiddle.y, point(0, 15).y)

  const northwest = { ...node, ...resolveDrawingResize(node, 'nw', point(-45, -15), shift) }
  close(northwest.w, 135); close(northwest.h, 45)
  const opposite = nodeLocalToWorld({ x: northwest.w, y: northwest.h }, northwest)
  close(opposite.x, point(90, 30).x); close(opposite.y, point(90, 30).y)

  const centered = resolveDrawingResize(node, 'se', point(135, 45), { shift: true, alt: true })
  close(centered.w / centered.h, 3)
  close(centered.x + centered.w / 2, node.x + node.w / 2)
  close(centered.y + centered.h / 2, node.y + node.h / 2)

  const narrow = resolveDrawingResize(node, 'se', point(-5, -5), shift)
  close(narrow.h, 1); close(narrow.w, 3)
})

test('brush and eraser sizes have independent defaults and limits', () => {
  assert.deepEqual(defaultDrawingRadii, { ink: 3.5, eraser: 14 })
  assert.equal(clampDrawingRadius('ink', 5.74), 5.5)
  assert.equal(clampDrawingRadius('ink', -1), .5)
  assert.equal(clampDrawingRadius('eraser', 8.7), 9)
  assert.equal(clampDrawingRadius('eraser', Infinity), 14)
  assert.equal(stepDrawingRadius('ink', 3.5, 1), 4)
  assert.equal(stepDrawingRadius('eraser', 14, -1), 13)
  assert.equal(stepDrawingRadius('eraser', 128, 1), 128)
})
