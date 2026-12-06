import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { transform } from 'esbuild'
import * as harness from '@canvas-harness/core'
import * as boardStore from '../src/board-store.mjs'
import * as project from '../src/project.mjs'
import * as pen from '../src/pen-path.mjs'

const { worldToScreen } = harness
const { boardPatch, makeBoard } = boardStore
const { applyProjectPatch } = project
const { hitPenPath, paintPenPath, penPathBounds, penPathContains, penPathPlacement, penPathPoints } = pen

const moduleUrl = new URL('../src/PenPath.jsx', import.meta.url)
const { code } = await transform(await readFile(moduleUrl, 'utf8'), { loader: 'jsx', jsx: 'automatic', format: 'cjs' })
const module = { exports: {} }
const require = createRequire(moduleUrl)
const imports = new Map([['@canvas-harness/core', harness], ['./board-store.mjs', boardStore], ['./project.mjs', project], ['./pen-path.mjs', pen]])
new Function('require', 'module', 'exports', code)(name => imports.get(name) ?? require(name), module, module.exports)
const { attachPenPathInput } = module.exports
const anchor = (x, y, dx = 0, dy = 0) => ({ x, y, dx, dy })
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} ≈ ${expected}`)

test('Bezier path rendering, transformed stroke hits, and closed fill share the same geometry', () => {
  const { position, drawing } = penPathPlacement([anchor(0, 0, 0, 40), anchor(80, 0, 0, -40)], false)
  assert.deepEqual(penPathBounds(drawing, position), position)
  assert.deepEqual(penPathPoints(drawing, position, .1).find(point => point.x === 40), { x: 40, y: 30 })
  assert.equal(hitPenPath(drawing, position, { x: 40, y: 30 }, 2), true)
  assert.equal(hitPenPath(drawing, position, { x: 40, y: 16 }, 2), false)
  const closed = penPathPlacement([anchor(10, 10), anchor(90, 10), anchor(90, 90), anchor(10, 90)], true)
  const middle = { x: 50, y: 50 }
  assert.equal(penPathContains(closed.drawing, closed.position, middle), true)
  assert.equal(hitPenPath(closed.drawing, closed.position, middle), false)
  const filled = { ...closed.drawing, fill: '#224466' }
  assert.equal(hitPenPath(filled, closed.position, middle), true)
  const calls = []
  const ctx = Object.fromEntries(['save', 'beginPath', 'moveTo', 'lineTo', 'closePath', 'fill', 'stroke', 'restore']
    .map(method => [method, (...args) => calls.push([method, ...args])]))
  paintPenPath(ctx, { ...closed.position, data: { drawing: filled }, style: { strokeColor: '#ffffff', strokeWidth: 2 } })
  assert.deepEqual(calls.at(-4), ['closePath'])
  assert.deepEqual(calls.at(-3), ['fill', 'evenodd'])
  assert.equal(ctx.fillStyle, '#224466')
})

function penFixture() {
  const world = { schemaVersion: 1, id: 'pen', title: '钢笔', revision: 0, nodes: [], positions: [], relations: [], messages: [] }
  const board = makeBoard(world, null, null)
  board.setCamera({ x: 25, y: -8, z: 1.8 })
  const hostRect = { left: 27, top: 15 }
  const viewportListeners = new Map(), windowListeners = new Map()
  let captured, preview, uses = 0
  const host = {
    closest() { return null }, contains(target) { return target === this }, focus() {},
    getBoundingClientRect: () => hostRect,
    setPointerCapture(id) { captured = id }, hasPointerCapture(id) { return captured === id },
    releasePointerCapture() { captured = undefined },
  }
  const viewport = {
    dataset: {}, querySelector() { return host },
    addEventListener(type, handler) { viewportListeners.set(type, handler) },
    ownerDocument: { defaultView: { addEventListener(type, handler) { windowListeners.set(type, handler) } } },
  }
  const options = { active: true, color: '#224466', onUseColor() { uses++ } }
  const input = attachPenPathInput(viewport, board, () => options, next => { preview = next })
  function send(type, x, y, fields = {}) {
    const client = worldToScreen({ x, y }, board.getCamera())
    let consumed = false
    viewportListeners.get(type)({ button: 0, pointerId: 1, isPrimary: true, target: host,
      clientX: client.x + hostRect.left, clientY: client.y + hostRect.top, ...fields,
      stopImmediatePropagation() { consumed = true }, preventDefault() {} })
    return consumed
  }
  function key(name, fields) {
    let consumed = false
    windowListeners.get('keydown')({ key: name, target: host, ...fields,
      stopImmediatePropagation() { consumed = true }, preventDefault() {} })
    return consumed
  }
  function click(x, y, fields) {
    assert.equal(send('pointerdown', x, y, fields), true)
    send('pointerup', x, y, fields)
  }
  return { world, board, viewport, options, input, send, key, click,
    preview: () => preview, uses: () => uses }
}

test('canvas input persists only completed paths, preserves anchors during a mode switch, and creates one undo step', () => {
  const { world, board, options, input, send, key, click, preview, uses } = penFixture()
  assert.equal(send('pointerdown', 5, 8, { altKey: true }), false)
  click(20, 20)
  send('pointerdown', 100, 20)
  send('pointermove', 110, 55)
  send('pointerup', 110, 55)
  assert.equal(Math.round(preview().anchors[1].dy), 35)
  options.active = false
  input.suspend()
  assert.equal(send('pointerdown', 140, 55), false)
  options.active = true
  click(120, 100)
  assert.equal(key('Backspace'), true)
  assert.equal(preview().anchors.length, 2)
  assert.equal(board.getAllNodes().length, 0)
  assert.equal(key('Enter'), true)
  assert.equal(uses(), 1)
  const [path] = board.getAllNodes()
  assert.equal(path.data.drawing.closed, false)
  const origin = path.data.drawing.anchors[0]
  assert.equal(board.getNodeTypeDef(path.type).hitTest(path, { x: origin.x * path.w, y: origin.y * path.h }), true)
  const persisted = applyProjectPatch(world, boardPatch(world, null, board))
  assert.deepEqual(makeBoard(persisted, null, null).getNode(path.id).data.drawing, path.data.drawing)
  board.undo()
  assert.equal(board.getAllNodes().length, 0)

  click(20, 20)
  click(100, 20)
  click(100, 100)
  click(21, 20)
  assert.equal(board.getAllNodes()[0].data.drawing.closed, true)
  click(40, 55)
  assert.equal(key('Escape'), true)
  assert.equal(key('Escape'), false)
  assert.equal(board.getAllNodes().length, 1)
  input.stop()
})

test('Shift constrains placement and handles, Alt splits an incoming/outgoing pair, and right-click finishes one path', () => {
  const { world, board, viewport, input, send, click, preview } = penFixture()
  click(10, 10)
  assert.equal(viewport.dataset.penDraft, 'true')
  send('pointermove', 80, 30, { shiftKey: true })
  assert.equal(Math.round(preview().tail.y), 10)
  send('pointerdown', 80, 30, { shiftKey: true })
  send('pointermove', 100, 55, { shiftKey: true })
  send('pointerup', 100, 55, { shiftKey: true })
  let middle = preview().anchors[1]
  assert.equal(Math.round(middle.y), 10)
  near(middle.dx, middle.dy)
  const incoming = { x: -middle.dx, y: -middle.dy }
  const handle = { x: middle.x + middle.dx, y: middle.y + middle.dy }
  send('pointerdown', handle.x, handle.y, { altKey: true })
  send('pointermove', handle.x + 17, handle.y - 19, { altKey: true })
  send('pointerup', handle.x + 17, handle.y - 19, { altKey: true })
  middle = preview().anchors[1]
  assert.deepEqual(pen.penPathHandle(middle, 'in'), incoming)
  near(middle.dx, 39.5)
  near(middle.dy, 3.5)
  click(150, 100)
  send('pointerdown', middle.x, middle.y, { ctrlKey: true })
  send('pointerup', middle.x + 10, middle.y + 20, { ctrlKey: true })
  assert.equal(Math.round(preview().anchors[1].y), 30)
  assert.equal(board.getAllNodes().length, 0)
  assert.equal(send('contextmenu', 155, 102, { button: 2 }), true)
  assert.equal(viewport.dataset.penDraft, undefined)
  const [path] = board.getAllNodes()
  assert.equal(path.data.drawing.closed, false)
  assert.equal(path.data.drawing.anchors.length, 3)
  const persisted = applyProjectPatch(world, boardPatch(world, null, board))
  const restored = makeBoard(persisted, null, null).getNode(path.id)
  assert.equal(restored.data.drawing.anchors[1].inDx, path.data.drawing.anchors[1].inDx)
  const curves = []
  pen.tracePenPath({ beginPath() {}, moveTo() {}, lineTo() {}, bezierCurveTo(...args) { curves.push(args) } },
    restored.data.drawing, { x: restored.x, y: restored.y, w: restored.w, h: restored.h })
  assert.equal(curves.length, 2)
  const expected = [[10, 10, 67.5, 7.5, 90, 30], [129.5, 33.5, 150, 100, 150, 100]]
  expected.forEach((curve, index) => curve.forEach((value, point) => near(curves[index][point], value)))
  assert.equal(send('contextmenu', 155, 102, { button: 2 }), false)
  board.undo()
  assert.equal(board.getAllNodes().length, 0)
  input.stop()
})

test('Alt converts points and Delete removes the selected draft point without committing', () => {
  const { board, input, send, key, click, preview } = penFixture()
  click(20, 20)
  send('pointerdown', 100, 20)
  send('pointerup', 100, 60)
  assert.equal(Math.round(preview().anchors[1].dy), 40)
  click(100, 20, { altKey: true })
  assert.equal(preview().anchors[1].dy, 0)
  near(preview().anchors[1].inDy, -40)
  send('pointerdown', 100, 20, { altKey: true })
  send('pointerup', 100, 55, { altKey: true })
  assert.equal(Math.round(preview().anchors[1].dy), 35)
  near(preview().anchors[1].inDy, -40)
  click(130, 75)
  click(100, 20, { altKey: true })
  assert.deepEqual(pen.penPathHandle(preview().anchors[1], 'in'), { x: -0, y: -0 })
  assert.equal(preview().anchors[1].dy, 0)
  click(100, 20, { ctrlKey: true })
  assert.equal(key('Delete'), true)
  assert.deepEqual(preview().anchors.map(({ x }) => Math.round(x)), [20, 130])
  assert.equal(key('Escape'), true)
  assert.equal(board.getAllNodes().length, 0)
  input.stop()
})

test('the starting point may be dragged when closing, and command-enter completes an open path', () => {
  const { board, input, send, key, click } = penFixture()
  click(20, 20)
  click(120, 20)
  click(120, 100)
  send('pointerdown', 20, 20)
  send('pointerup', 20, -30)
  const [closed] = board.getAllNodes()
  assert.equal(closed.data.drawing.closed, true)
  near(closed.data.drawing.anchors[0].dy * closed.h, -50)
  click(170, 170)
  click(200, 190)
  assert.equal(key('Enter', { ctrlKey: true }), true)
  assert.equal(board.getAllNodes().at(-1).data.drawing.closed, false)
  input.stop()
})
