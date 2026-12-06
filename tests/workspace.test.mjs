import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { boardPatch, makeBoard } from '../src/board-store.mjs'
import { alignSelection, assertViewportSnapshot, attachCanvasHistoryShortcuts, captureViewportSnapshot, detailZoom, fitCamera, inspectorMode, spaceDirection, structureSelection,
  structureZoom, viewBookmarkKey, zoomTier } from '../src/workspace-view.mjs'

const seed = JSON.parse(await readFile(new URL('../examples/reading-lab.json', import.meta.url), 'utf8'))

test('canvas history shortcuts work after menus lose focus and preserve active text editing', () => {
  let handler
  const document = {
    addEventListener(type, listener, capture) { assert.equal(type, 'keydown'); assert.equal(capture, true); handler = listener },
    removeEventListener(type, listener, capture) { assert.equal(type, 'keydown'); assert.equal(capture, true); assert.equal(listener, handler); handler = null },
  }
  const actions = []
  const stop = attachCanvasHistoryShortcuts(document, direction => actions.push(direction))
  function send(fields = {}, target = { tagName: 'BODY' }) {
    const event = { key: 'z', ctrlKey: true, target, preventDefault() { this.defaultPrevented = true },
      stopPropagation() { this.stopped = true }, ...fields }
    handler(event)
    return event.stopped
  }
  assert.equal(send(), true)
  assert.equal(send({ shiftKey: true }, { tagName: 'BUTTON' }), true)
  assert.equal(send({}, { tagName: 'INPUT', type: 'range' }), true)
  assert.equal(send({ key: 'я', code: 'KeyZ' }), true)
  assert.equal(send({ ctrlKey: false, metaKey: true, key: 'Y', code: 'KeyZ' }), true)
  assert.equal(send({ repeat: true }), true)
  assert.equal(send({}, { tagName: 'TEXTAREA' }), undefined)
  assert.equal(send({}, { tagName: 'INPUT', type: 'number' }), undefined)
  assert.equal(send({}, { tagName: 'SPAN', isContentEditable: true }), undefined)
  assert.equal(send({ isComposing: true }), undefined)
  assert.equal(send({ keyCode: 229 }), undefined)
  assert.equal(send({ altKey: true }), undefined)
  assert.equal(send({ defaultPrevented: true }), undefined)
  assert.deepEqual(actions, ['undo', 'redo', 'undo', 'undo', 'redo'])
  stop()
  assert.equal(handler, null)
})

test('a bookmark uses one project and space key even for IDs matching the old separators', () => {
  const root = viewBookmarkKey('study', null)
  const room = viewBookmarkKey('study', 'room')
  const literalNull = viewBookmarkKey('study', 'null')
  const colonProject = viewBookmarkKey('study:branch', 'room')
  const colonRoom = viewBookmarkKey('study', 'branch:room')
  assert.equal(root, 'workbench:view:study:null')
  assert.equal(room, 'workbench:view:study:room')
  assert.equal(new Set([root, room, literalNull, colonProject, colonRoom]).size, 5)
})

test('native camera and semantic paint tiers do not commit data or replace the editing target', () => {
  const store = makeBoard(seed, null, null, () => null)
  const id = 'research-question'
  const node = store.getNode(id)
  const def = store.getNodeTypeDef(node.type)
  const painted = []
  const ctx = {
    beginPath() {}, roundRect() {}, fill() {}, stroke() {}, save() {}, clip() {}, restore() {}, fillRect() {}, translate() {}, rotate() {},
    fillText(text) { painted.push(text) },
    measureText(text) { return { width: text.length * 12 } },
  }
  assert.equal(def.lod.minZoomForReact, structureZoom)
  assert.deepEqual([.35, structureZoom, detailZoom].map(zoomTier), ['structure', 'relations', 'detail'])
  store.setSelection([id])
  store.beginEdit(id)
  const target = store.getInteractionState().editingTarget
  for (const z of [.35, structureZoom, detailZoom]) {
    store.setCamera({ x: 1, y: 2, z })
    painted.length = 0
    def.renderCanvas(ctx, node, { zoom: z })
    assert.ok(painted.includes('人在何时失去阅读线索？'))
    assert.equal(painted.some(text => text.includes('区分两种情形')), z >= structureZoom)
    assert.equal(boardPatch(seed, null, store), null)
    assert.deepEqual(store.getInteractionState().editingTarget, target)
    assert.deepEqual(store.getSelection(), [id])
  }
  store.cancelEdit()
  assert.equal(store.canUndo(), false)
})

test('object, relation, mixed and empty selections choose the appropriate inspector', () => {
  const store = makeBoard(seed, null)
  const node = store.getNode('research-question')
  const edge = store.getEdge('question-to-observations')
  assert.equal(inspectorMode([], []), 'overview')
  assert.equal(inspectorMode([node], []), 'node')
  assert.equal(inspectorMode([], [edge]), 'edge')
  assert.equal(inspectorMode([node], [edge]), 'selection')
})

test('bulk structure and alignment are atomic, undoable changes to the existing graph', () => {
  const store = makeBoard(seed, null)
  const ids = ['research-question', 'observation-space', 'question-to-observations']
  store.setSelection(ids)
  structureSelection(store, 'evidence', true)
  const changed = boardPatch(seed, null, store)
  assert.deepEqual(changed.nodes.map(n => [n.id, n.kind, n.stable]), ids.slice(0, 2).map(id => [id, 'evidence', true]))
  assert.equal(changed.positions.length, 2)
  assert.deepEqual(changed.relations, [])
  assert.equal(store.getEdge(ids[2]).source.localOffset.y, 108 / 2)
  assert.deepEqual(store.getSelection(), ids)
  assert.equal(store.undo(), true)
  assert.equal(boardPatch(seed, null, store), null)
  alignSelection(store)
  assert.deepEqual(boardPatch(seed, null, store).positions.map(({ id, y }) => [id, y]), [['observation-space', -217]])
  assert.equal(store.undo(), true)
  assert.equal(boardPatch(seed, null, store), null)
  structureSelection(store, 'question', false, [ids[0]])
  assert.equal(store.canUndo(), false)
})

test('fit respects rotated bounds and the visible canvas while scope direction follows ancestry', () => {
  const area = { x: 60, y: 100, width: 350, height: 380 }
  const camera = fitCamera([{ x: -10, y: 0, w: 100, h: 30, angle: Math.PI / 2 }], area, .18, 3)
  assert.equal(camera.z, 3)
  assert.equal((40 - camera.x) * camera.z, 235)
  assert.equal((15 - camera.y) * camera.z, 290)
  assert.equal(spaceDirection([], ['one']), 'enter')
  assert.equal(spaceDirection(['one', 'two'], ['one']), 'exit')
  assert.equal(spaceDirection(['one'], ['two']), 'switch')
})

test('viewport capture keeps the view that was painted and rejects a newer document on the same store', async () => {
  const camera = { x: -5, y: 7, z: 2 }
  const selection = ['research-question']
  const store = { getCamera: () => camera, getSelection: () => selection }
  const state = { world: { id: seed.id, revision: 2 }, scope: null, store }
  const session = { read: () => state, hasUnsaved: () => false }
  const size = { width: 800, height: 600 }
  const painted = Promise.withResolvers()
  const first = captureViewportSnapshot(session, store, size, (area, scale) => {
    assert.deepEqual(area, { x: -5, y: 7, w: 400, h: 300 })
    assert.equal(scale, 2.2)
    return painted.promise
  })
  camera.x = 35
  selection[0] = 'observation-space'
  painted.resolve('png')
  const snapshot = await first
  assert.deepEqual(snapshot, { projectId: seed.id, revision: 2, data: 'png', mimeType: 'image/png',
    view: { scope: null, camera: { x: -5, y: 7, z: 2 }, viewport: size, selection: ['research-question'] } })
  assert.doesNotThrow(() => assertViewportSnapshot(session, store, snapshot))

  const next = Promise.withResolvers()
  const rendering = captureViewportSnapshot(session, store, size, () => next.promise)
  state.world = { ...state.world, revision: 3 }
  next.resolve('png')
  await assert.rejects(rendering, /版本或空间已变化/)
  assert.throws(() => assertViewportSnapshot(session, store, snapshot), /版本或空间已变化/)
})
