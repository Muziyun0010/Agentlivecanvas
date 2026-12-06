import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { harnessRendering } from '../scripts/harness-rendering.mjs'

test('the Workbench renderer repairs only changed ink and keeps cursor-only frames interactive', async t => {
  const { outputFiles } = await build({ bundle: true, platform: 'node', format: 'cjs', write: false,
    plugins: [harnessRendering], stdin: { resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `export { createRenderer, createInkGeometry, createCanvasStore } from '@canvas-harness/core';
        export { inkBoardNode } from './src/board-store.mjs';
        export { eraserBrush, inkErasureFragments, startInkErasure, sweepInkStroke } from './src/ink-erasure.mjs';` } })
  const module = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  const { createRenderer, createInkGeometry, createCanvasStore, inkBoardNode,
    eraserBrush, inkErasureFragments, startInkErasure, sweepInkStroke } = module.exports
  const frames = new Map()
  let nextFrame = 0
  const globals = { window: { devicePixelRatio: 1.25 }, document: { hidden: false, createElement: createSurface },
    requestAnimationFrame: callback => { frames.set(++nextFrame, callback); return nextFrame },
    cancelAnimationFrame: id => frames.delete(id) }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key])
  }
  function tick() {
    for (const [id, draw] of [...frames]) { frames.delete(id); draw() }
  }
  function createSurface() {
    const clear = [], drawn = []
    const ctx = new Proxy({ clearRect: (...args) => clear.push(args), globalAlpha: 1,
      fill: () => { if (!ctx.fillStyle?.startsWith?.('rgba(')) drawn.push(ctx.fillStyle) } },
    { get: (target, key) => target[key] ?? (() => {}) })
    return { clear, drawn, style: {}, getContext: () => ctx }
  }
  const store = createCanvasStore()
  const ink = (id, x, y) => inkBoardNode({ id, geometry: createInkGeometry([
    { x, y, pressure: .4 }, { x: x + 130, y, pressure: .8 },
  ], 5), color: id === 'target' ? '#6688cc' : '#eebb44' })
  store.addNode(ink('target', 20, 20))
  store.addNode(ink('distant', 300, 200))
  const stage = createSurface(), overlay = createSurface()
  const renderer = createRenderer({ store, directScene: true, staticCanvas: stage, interactiveCanvas: overlay,
    width: 420, height: 273, maxDpr: 2, background: { color: 'transparent', pattern: 'none' } })
  t.after(() => renderer.dispose())
  renderer.start()
  tick()
  assert.deepEqual(stage.clear.at(-1), [0, 0, 525, 341])

  const state = startInkErasure(store.getNode('target'))
  const point = { x: 70, y: 20 }
  sweepInkStroke(state, [eraserBrush(point, point, 12)])
  const replacements = new Map([['target', inkErasureFragments(state, true)]])
  stage.clear.length = 0
  stage.drawn.length = 0
  store.setInteractionState({ mode: 'erasing-ink', draftEraser: { replacements, erasedIds: ['target'], point, radius: 12 } })
  tick()
  assert.equal(stage.clear.length, 1)
  assert.ok(stage.clear[0][2] < stage.width / 2 && stage.clear[0][3] < stage.height / 3)
  assert.equal(renderer.getLastEraserPatchRects().length, 1)
  assert.equal(stage.drawn.filter(color => color === '#6688cc').length, 2)
  assert.ok(!stage.drawn.includes('#eebb44'))

  stage.clear.length = 0
  overlay.clear.length = 0
  store.setInteractionState({ draftEraser: { replacements, erasedIds: ['target'], point: { x: 71, y: 200 }, radius: 12 } })
  tick()
  assert.deepEqual(stage.clear, [])
  assert.equal(overlay.clear.length, 1)
  store.resetInteractionState()
  tick()
  assert.deepEqual(stage.clear.at(-1), [0, 0, 525, 341])
})
