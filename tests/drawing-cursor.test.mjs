import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const { outputFiles: [source] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/DrawingCursor.jsx', import.meta.url))], bundle: true,
  jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false, loader: { '.css': 'empty' },
})
const module = { exports: {} }
new Function('require', 'module', 'exports', source.text)(require, module, module.exports)
const { attachDrawingCursor, drawingCursorKind } = module.exports

test('drawing cursor follows tool, pen tail, Alt, text and input state', () => {
  const mouse = { type: 'mouse' }, pen = { type: 'pen', button: 5 }
  for (const kind of ['ink', 'eraser', 'path', 'bucket', 'rect', 'ellipse', 'frame', 'text']) {
    assert.equal(drawingCursorKind({ drawing: kind }, mouse, 'idle'), kind)
  }
  assert.equal(drawingCursorKind({ drawing: 'ink' }, pen, 'idle'), 'eraser')
  assert.equal(drawingCursorKind({ drawing: 'ink' }, mouse, 'erasing-ink'), 'eraser')
  assert.equal(drawingCursorKind({ drawing: 'ink' }, { ...mouse, alt: true }, 'idle'), 'eyedropper')
  assert.equal(drawingCursorKind({ drawing: 'ink' }, { ...mouse, alt: true }, 'creating-ink'), 'ink')
  assert.equal(drawingCursorKind({ drawing: 'ink', eyedropper: 'native' }, mouse, 'idle'), null)
  assert.equal(drawingCursorKind({ drawing: 'ink', hand: 'true' }, mouse, 'idle'), null)
  assert.equal(drawingCursorKind({ drawing: 'ink' }, { type: 'touch' }, 'idle'), null)
  assert.equal(drawingCursorKind({ drawing: 'ink' }, mouse, 'editing'), null)
})

test('drawing overlay uses the canvas event surface, zoom, and captured pointer without React updates', () => {
  const events = new Map(), subscriptions = new Map()
  let zoom = 1.5, mode = 'idle', frame, pendingAttributes, captured = false, surface
  const canvas = { closest: () => null }, button = { closest: () => button }
  const window = {
    addEventListener(name, handler) { events.set(name, handler) },
    requestAnimationFrame(callback) { frame = callback; return 1 },
    cancelAnimationFrame() { frame = null },
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { constructor(callback) { pendingAttributes = callback } observe() {} disconnect() {} },
  }
  const doc = { defaultView: window, elementFromPoint: () => surface, addEventListener() {} }
  const host = { ownerDocument: doc, dataset: {}, contains: target => target === canvas || target === button || target === host }
  const viewport = {
    dataset: { drawing: 'ink' }, querySelector: () => host, hasPointerCapture: () => captured,
    getBoundingClientRect: () => ({ left: 20, top: 60, right: 420, bottom: 360 }), closest: () => null,
  }
  const overlay = { closest: () => viewport, dataset: {}, style: { setProperty(name, value) { this[name] = value } } }
  const store = {
    getCamera: () => ({ z: zoom }), getInteractionState: () => ({ mode }),
    subscribe(name, listener) { subscriptions.set(name, listener); return () => subscriptions.delete(name) },
  }
  const radii = { brushRadius: 6, eraserRadius: 10 }
  const controller = attachDrawingCursor(overlay, store, () => radii)
  const flush = () => { const callback = frame; frame = null; callback?.() }
  function pointer(type, temporary = {}) {
    surface = temporary.surface ?? temporary.target ?? canvas
    events.get(type)({ type, target: canvas, pointerType: 'mouse', pointerId: 7, clientX: 85, clientY: 112, ...temporary })
    flush()
  }

  pointer('pointerover')
  assert.equal(overlay.dataset.kind, 'ink')
  assert.equal(overlay.style['--drawing-cursor-diameter'], '18px')
  assert.equal(overlay.style.transform, 'translate3d(65px,52px,0)')
  zoom = .5
  subscriptions.get('camera')()
  flush()
  assert.equal(overlay.style['--drawing-cursor-diameter'], '6px')
  radii.brushRadius = 4
  controller.refresh()
  flush()
  assert.equal(overlay.style['--drawing-cursor-diameter'], '4px')

  events.get('keydown')({ altKey: true })
  flush()
  assert.equal(overlay.dataset.kind, 'eyedropper')
  events.get('keyup')({ altKey: false })
  flush()
  assert.equal(overlay.dataset.kind, 'ink')
  pointer('pointerdown', { pointerType: 'pen', button: 5, buttons: 32 })
  assert.equal(overlay.dataset.kind, 'eraser')
  assert.equal(overlay.style['--drawing-cursor-diameter'], '20px')
  captured = true
  mode = 'erasing-ink'
  subscriptions.get('interaction')()
  pointer('pointermove', { target: viewport, pointerType: 'pen', buttons: 32, clientX: 95 })
  assert.equal(overlay.dataset.kind, 'eraser')
  assert.equal(overlay.style.transform, 'translate3d(75px,52px,0)')
  pointer('pointerup', { target: viewport, pointerType: 'pen', button: 5, buttons: 0, surface: canvas })
  captured = false
  mode = 'idle'
  subscriptions.get('interaction')()
  events.get('lostpointercapture')()
  flush()
  assert.equal(overlay.dataset.kind, 'ink')

  viewport.dataset.drawing = 'text'
  pendingAttributes()
  flush()
  assert.equal(host.dataset.drawingPointer, 'text')
  assert.equal(overlay.dataset.kind, undefined)
  pointer('pointerover', { target: button })
  assert.equal(host.dataset.drawingPointer, undefined)
  pointer('pointerover', { pointerType: 'touch' })
  assert.equal(host.dataset.drawingPointer, undefined)
  viewport.dataset.drawing = 'path'
  pointer('pointerover')
  assert.equal(overlay.dataset.kind, 'path')
  viewport.dataset.hand = 'true'
  pendingAttributes()
  flush()
  assert.equal(host.dataset.drawingPointer, undefined)
  controller.stop()
  assert.equal(subscriptions.size, 0)
})
