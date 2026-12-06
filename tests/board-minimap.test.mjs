import assert from 'node:assert/strict'
import test from 'node:test'
import { createInkGeometry } from '@canvas-harness/core'
import { attachBoardMinimap } from '../src/board-minimap.mjs'
import { inkBoardNode, makeBoard, reconcileBoard } from '../src/board-store.mjs'
import { eraseInkSweep, inkErasureFragments, inkStrokeForErasing } from '../src/ink-erasure.mjs'
import { applyProjectPatch } from '../src/project.mjs'

function surface() {
  let pointer, ready, frame = 0, disconnected = false
  const frames = new Map(), attributes = new Set(), observed = new Set()
  class ResizeObserver {
    constructor(callback) { ready = callback }
    observe(element) { observed.add(element) }
    disconnect() { disconnected = true }
  }
  function context() {
    const calls = []
    const methods = ['setTransform', 'clearRect', 'drawImage', 'save', 'restore', 'translate', 'scale', 'rotate',
      'strokeRect', 'fillRect', 'beginPath', 'moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo', 'closePath',
      'ellipse', 'stroke']
    return { calls, ...Object.fromEntries(methods.map(name => [name, (...args) => calls.push([name, ...args])])),
      fill() { calls.push(['fill', this.globalAlpha]) } }
  }
  const display = context(), drawing = context()
  const cache = { width: 300, height: 150, getContext: () => drawing }
  const win = Object.assign(new EventTarget(), { ResizeObserver, devicePixelRatio: 1,
    requestAnimationFrame(callback) { frames.set(++frame, callback); return frame },
    cancelAnimationFrame: id => frames.delete(id),
  })
  const canvas = Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: win, createElement: () => cache },
    width: 172, height: 108, clientWidth: 172, clientHeight: 108, getContext: () => display,
    getBoundingClientRect: () => ({ left: 30, top: 10, width: 172, height: 108 }),
    toggleAttribute(name, active) { if (active) attributes.add(name); else attributes.delete(name) },
    setPointerCapture(id) { pointer = id },
    hasPointerCapture: id => pointer === id,
    releasePointerCapture() { pointer = undefined },
  })
  return { win, canvas, cache, display: display.calls, drawing: drawing.calls, observed, pending: () => frames.size,
    resize: () => ready(), disconnected: () => disconnected,
    flush() { for (const [id, callback] of [...frames]) { frames.delete(id); callback() } },
  }
}

function blank() {
  return { id: 'minimap', title: '小地图验证', revision: 0, nodes: [], positions: [], groups: [], relations: [], messages: [] }
}

function sendPointer(canvas, type, patch) {
  canvas.dispatchEvent(Object.assign(new Event(type), { button: 0, pointerId: 1, clientX: 116, clientY: 64, ...patch }))
}

test('one open map follows Harness drawing drafts, committed ink, erasure, rotation and remote group folding', () => {
  const initial = applyProjectPatch(blank(), { revision: 0,
    nodes: [{ id: 'frame', drawing: { type: 'frame' } }],
    positions: [{ id: 'frame', x: 0, y: 0, w: 220, h: 160, groups: ['drawings'] }],
    groups: [{ id: 'drawings', name: '图形' }],
  })
  const store = makeBoard(initial, null)
  const view = surface(), host = { clientWidth: 460, clientHeight: 300 }
  const dispose = attachBoardMinimap(view.canvas, host, store, '#94c9f0')
  view.flush()
  assert.ok(view.drawing.some(([op, x, y, w, h]) => op === 'strokeRect' && x === 0 && y === 0 && w === 220 && h === 160))
  assert.equal(view.cache.width, 172)
  assert.equal(view.cache.height, 108)

  const samples = [{ x: 24, y: 30, pressure: .5 }, { x: 50, y: 60, pressure: .5 }]
  const setInk = () => store.setInteractionState({ mode: 'creating-ink', draftInk: { segments: [samples], size: 5, color: '#fff' } })
  view.drawing.length = 0
  setInk()
  store.setInteractionState({ pointer: samples[1] })
  assert.equal(view.pending(), 1)
  view.flush()
  assert.ok(view.drawing.some(([op]) => op === 'fill'))
  assert.equal(store.getNodeCount(), 1)

  view.drawing.length = 0
  store.resetInteractionState()
  view.flush()
  assert.equal(view.drawing.some(([op]) => op === 'fill'), false)
  setInk()
  store.resetInteractionState()
  store.batch(() => store.addNode(inkBoardNode({ id: 'ink', geometry: createInkGeometry(samples, 5) })))
  view.flush()
  assert.ok(view.drawing.some(([op]) => op === 'fill'))

  view.drawing.length = 0
  store.setInteractionState({ mode: 'creating-shape', createDraftRect: { x: 80, y: 40, w: 30, h: 45 } })
  view.flush()
  assert.ok(view.drawing.some(([op, x, y, w, h]) => op === 'strokeRect' && x === 80 && y === 40 && w === 30 && h === 45))
  store.setInteractionState({ mode: 'dragging', dragOriginals: [store.getNode('frame')], dragDelta: { x: 75, y: 25 } })
  view.flush()
  assert.ok(view.drawing.some(([op, x, y]) => op === 'translate' && x === 75 && y === 25))
  assert.equal(store.getNode('frame').x, 0)
  store.setInteractionState({ mode: 'resizing', dragOriginals: [store.getNode('frame')],
    resizeDraft: { x: 0, y: 0, w: 220, h: 160, angle: Math.PI / 4 } })
  view.flush()
  assert.ok(view.drawing.some(([op, angle]) => op === 'rotate' && angle === Math.PI / 4))
  assert.equal(store.getNode('frame').angle, 0)

  view.drawing.length = 0
  const stroke = inkStrokeForErasing(store.getNode('ink'))
  const point = { x: 37, y: 45 }
  const paths = eraseInkSweep(stroke.paths, point, point, 5)
  const fragments = inkErasureFragments({ ...stroke, paths })
  const replacements = new Map([['ink', fragments]])
  store.setInteractionState({ mode: 'erasing-ink',
    draftEraser: { point, erasedIds: ['ink'], replacements } })
  view.flush()
  assert.equal(view.drawing.filter(([op, alpha]) => op === 'fill' && alpha === 1).length, 2)
  assert.equal(store.getNodeCount(), 2)
  view.drawing.length = 0
  store.setInteractionState({ draftEraser: { point: { x: 220, y: 220 }, erasedIds: ['ink'], replacements } })
  assert.equal(view.pending(), 0)
  assert.deepEqual(view.drawing, [])
  store.setInteractionState({ draftEraser: { erasedIds: ['ink'], replacements: new Map([['ink', []]]) } })
  view.flush()
  assert.equal(view.drawing.some(([op]) => op === 'fill'), false)
  assert.ok(store.getNode('ink'))
  store.resetInteractionState()
  store.removeNode('ink')
  view.drawing.length = 0
  view.flush()
  assert.equal(view.drawing.some(([op]) => op === 'fill'), false)

  const collapsed = applyProjectPatch(initial, { revision: initial.revision, groups: [{ id: 'drawings', collapsed: true }] })
  view.drawing.length = 0
  reconcileBoard(store, collapsed, null)
  view.flush()
  assert.equal(view.drawing.some(([op]) => op === 'strokeRect'), false)
  reconcileBoard(store, initial, null)
  view.flush()
  assert.ok(view.drawing.some(([op]) => op === 'strokeRect'))
  assert.equal(store.getNodeCount(), 1)

  store.setCamera({ x: 60 })
  assert.equal(view.pending(), 1)
  dispose()
  assert.equal(view.pending(), 0)
  assert.equal(view.disconnected(), true)
  store.updateNode('frame', { w: 270 })
  assert.equal(view.pending(), 0)
})

test('minimap camera and pointer coordinates use actual canvas host size across panel and DPR resize', () => {
  const world = applyProjectPatch(blank(), { revision: 0, nodes: [{ id: 'note' }],
    positions: [{ id: 'note', x: 0, y: 0, w: 800, h: 600 }] })
  const store = makeBoard(world, null, { x: 120, y: 90, z: 2 })
  const view = surface(), host = { clientWidth: 600, clientHeight: 400 }
  const dispose = attachBoardMinimap(view.canvas, host, store, '#94c9f0')
  view.flush()
  assert.ok(view.observed.has(host))
  const viewport = () => view.display.filter(([op]) => op === 'strokeRect').at(-1)
  const [, , , oldWidth, oldHeight] = viewport()
  const before = view.drawing.length
  host.clientWidth = 500
  host.clientHeight = 360
  view.resize()
  view.flush()
  const [, , , width, height] = viewport()
  assert.equal(width, oldWidth * 500 / 600)
  assert.equal(height, oldHeight * 360 / 400)
  assert.equal(view.drawing.length, before)

  sendPointer(view.canvas, 'pointerdown')
  assert.deepEqual(store.getCamera(), { x: 275, y: 210, z: 2 })
  sendPointer(view.canvas, 'pointercancel')
  sendPointer(view.canvas, 'pointermove', { clientX: 104 })
  assert.deepEqual(store.getCamera(), { x: 275, y: 210, z: 2 })
  view.win.devicePixelRatio = 2
  view.win.dispatchEvent(new Event('resize'))
  view.flush()
  assert.equal(view.canvas.width, 344)
  assert.equal(view.cache.height, 216)
  assert.ok(view.display.some(([op, scale]) => op === 'setTransform' && scale === 2))
  dispose()
})
