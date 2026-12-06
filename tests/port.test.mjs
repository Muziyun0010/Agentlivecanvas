import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { buildInkOutline, cutSelectionToDataTransfer, hitTestAny, outlineFromInk, paste, readClipboardFromDataTransfer,
  worldToScreen, writeSelectionToDataTransfer } from '@canvas-harness/core'
import { applyProjectPatch } from '../src/project.mjs'
import { attachBoardInput } from '../src/board-input.mjs'
import { defaultDrawingRadii } from '../src/drawing-radius.mjs'
import { addBoardObject, boardPatch, drawingColors, makeBoard, portEnd } from '../src/board-store.mjs'
import { objectRemovalProblem } from '../src/editor-actions.mjs'
import { inkStrokeForErasing } from '../src/ink-erasure.mjs'
import { visualEdgeGeometry, visualWorldPort } from '../src/node-fluid.mjs'

// Exercise the viewport input adapter with actual Harness geometry, history
// and projection. Browser pointer capture and DOM composition have a CDP test.
test('port drafts stay transient and dropping on blank creates one undoable batch', async t => {
  const world = JSON.parse(await readFile(new URL('../examples/reading-lab.json', import.meta.url)))
  const store = makeBoard(world, null, { x: -510, y: -320, z: .75 }, () => null)
  const fixed = 'research-question'
  const other = 'observation-space'
  const viewport = new EventTarget()
  const host = new EventTarget()
  host.getBoundingClientRect = () => ({ left: 120, top: 64 })
  host.contains = item => item === host
  host.focus = () => {}
  const card = { dataset: { noteId: fixed }, removeAttribute() { delete this.dataset.snap } }
  host.querySelector = () => card
  viewport.querySelector = () => host
  viewport.dataset = {}
  let pointer
  viewport.hasPointerCapture = id => pointer === id
  viewport.setPointerCapture = id => { pointer = id }
  viewport.releasePointerCapture = () => { pointer = undefined }
  const doc = new EventTarget()
  doc.elementFromPoint = () => host
  const win = new EventTarget()
  const names = { document: doc, window: win, CSS: {escape: x => x} }
  for (const [name, value] of Object.entries(names)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis,name,{value,configurable:true})
    t.after(() => original ? Object.defineProperty(globalThis,name,original) : delete globalThis[name])
  }
  const port = { dataset: { port: 'out' }, closest: () => card }
  host.closest = () => null
  const button = { closest: selector => selector === '[data-port]' ? port : null }
  function fire(type, point, target = host) {
    const screen = worldToScreen(point, store.getCamera())
    const event = new Event(type, {cancelable: true})
    Object.assign(event, {clientX:screen.x + 120, clientY:screen.y + 64, pointerId:1, button:0, key:'Escape'})
    Object.defineProperty(event,'target',{value:target})
    viewport.dispatchEvent(event)
  }
  const clean = attachBoardInput(viewport, store)
  const batches = []
  store.subscribe('change', b => batches.push(b))
  function modifiedWheel() {
    const event = Object.assign(new Event('wheel', { cancelable: true }), { ctrlKey: true })
    viewport.dispatchEvent(event)
    return event.defaultPrevented
  }
  assert.equal(modifiedWheel(), false)
  store.beginEdit(fixed)
  assert.equal(modifiedWheel(), true)
  assert.equal(store.getInteractionState().editingTarget.id, fixed)
  store.cancelEdit()
  const n = store.getNode(fixed)
  const source = visualWorldPort(store,n,portEnd(n,true).localOffset)
  const targetNode = store.getNode(other)
  const target = visualWorldPort(store,targetNode,portEnd(targetNode,false).localOffset)
  const empty = {x:700,y:300}
  for (const action of ['keydown','pointercancel','blur','source','click']) {
    fire('pointerdown',source,button)
    if (action !== 'click') fire('pointermove',target)
    if (action === 'blur') win.dispatchEvent(new Event('blur'))
    else if (action === 'keydown' || action === 'pointercancel') fire(action,empty)
    fire('pointerup',source)
    assert.equal(pointer,undefined)
    assert.equal(store.getInteractionState().mode,'idle')
    assert.equal(batches.length,0,action)
    assert.equal(boardPatch(world,null,store),null)
  }
  fire('pointerdown',source,button)
  fire('pointermove',target)
  assert.equal(store.getInteractionState().draftEdge.snapTargetNodeId,other)
  fire('pointerup',target)
  const edge = store.getEdge(store.getSelection()[0])
  assert.equal(edge.source.nodeId,fixed)
  assert.equal(edge.target.nodeId,other)
  assert.equal(batches[0].ops.length,1)
  store.undo()
  fire('pointerdown',source,button)
  fire('pointermove',empty)
  fire('pointerup',empty)
  assert.deepEqual(batches.at(-1).ops.map(op=>op.type),['node.add','edge.add'])
  const id = store.getSelection()[0]
  const edgeId = store.getIncidentEdges(id)[0]
  const geometry = () => visualEdgeGeometry(store, store.getEdge(edgeId), store.getEdgeGeometry(edgeId))
  const painted = geometry()
  assert.deepEqual(painted.target,empty)
  assert.equal(hitTestAny(store,painted.target,.75,new Set(),new Set([edgeId])).kind,'target-handle')
  store.undo(); assert.equal(boardPatch(world,null,store),null)
  store.redo(); assert.equal(store.getEdge(edgeId).target.nodeId,id)
  store.updateNode(id,{h:320})
  assert.equal(store.getEdge(edgeId).target.localOffset.y,160)
  store.undo(); assert.deepEqual(geometry().target,empty)
  clean()
  for (let cycle = 0; cycle < 8; cycle++) attachBoardInput(viewport, store)()
  for (const [target, names] of [[viewport, ['dblclick', 'wheel', 'pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'focusout', 'keydown']], [win, ['blur']], [doc, ['visibilitychange', 'keydown']]]) {
    for (const name of names) assert.equal(getEventListeners(target, name).length, 0, name)
  }
})

test('drawings share the board gesture lifecycle and erase only valid object removals', async t => {
  const initial = JSON.parse(await readFile(new URL('../examples/reading-lab.json', import.meta.url)))
  const camera = { x: -120, y: -70, z: .5 }
  const viewport = new EventTarget(), host = new EventTarget(), doc = new EventTarget(), win = new EventTarget()
  viewport.dataset = { drawing: 'rect' }
  viewport.querySelector = () => host
  viewport.contains = target => target === host
  host.contains = target => target === host
  host.closest = () => null
  host.focus = () => {}
  host.getBoundingClientRect = () => ({ left: 20, top: 10, right: 1020, bottom: 610, width: 1000, height: 600 })
  const samplePixels = []
  host.querySelectorAll = () => [[32, 64, 96, 255], [160, 128, 96, 128]].map(rgba => ({
    width: 2000, height: 1200, getBoundingClientRect: host.getBoundingClientRect,
    getContext: () => ({ getImageData(x, y) { samplePixels.push([x, y]); return { data: rgba } } }),
  }))
  let capture, frame = 0
  const frames = new Map()
  viewport.setPointerCapture = id => { capture = id }
  viewport.hasPointerCapture = id => capture === id
  viewport.releasePointerCapture = () => { capture = undefined }
  const globals = {
    document: doc, window: win,
    requestAnimationFrame: callback => { frames.set(++frame, callback); return frame },
    cancelAnimationFrame: id => { frames.delete(id) },
  }
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name])
  }
  function flush() {
    for (const [id, callback] of [...frames]) { frames.delete(id); callback() }
  }
  function pointer(type, x, y, extra = {}, target = host) {
    const screen = worldToScreen({ x, y }, camera)
    const event = new Event(type, { cancelable: true })
    Object.assign(event, { clientX: screen.x + 20, clientY: screen.y + 10, pointerId: 1, button: 0, pointerType: 'touch', ...extra })
    Object.defineProperty(event, 'target', { value: target })
    viewport.dispatchEvent(event)
    return event
  }
  let store = makeBoard(initial, null, camera)
  let restrictions = {}
  const notices = []
  const samples = [], usedColors = []
  let foreground = drawingColors().strokeColor
  const radii = { ...defaultDrawingRadii }
  const options = {
    createDrawing: (type, rect, color) => addBoardObject(store, rect, { drawing: { type }, ports: [], color }),
    drawingColor: () => foreground,
    drawingRadius: kind => radii[kind],
    onUseColor: color => usedColors.push(color),
    onSampleColor: (color, manual) => { foreground = color; samples.push({ color, manual }) },
    removalProblem: id => objectRemovalProblem(id, restrictions),
    onNotice: message => notices.push(message),
  }
  let dispose = attachBoardInput(viewport, store, options)
  t.after(() => dispose())

  const minimapFrame = {}
  const minimap = { closest(selector) { return selector.split(', ').includes('.board-overview') ? minimapFrame : null } }
  assert.equal(pointer('pointerdown', 1500, 710, {}, minimap).defaultPrevented, false)
  pointer('pointermove', 1530, 735, {}, minimap)
  pointer('pointerup', 1530, 735, {}, minimap)
  assert.equal(capture, undefined)
  assert.equal(frames.size, 0)
  assert.equal(store.getInteractionState().mode, 'idle')
  assert.equal(boardPatch(initial, null, store), null)

  assert.equal(pointer('pointerdown', 1500, 710, { altKey: true, pointerType: 'mouse' }).defaultPrevented, true)
  assert.equal(pointer('click', 1500, 710, { detail: 1 }).defaultPrevented, true)
  assert.deepEqual(samples, [{ color: '#606060', manual: false }])
  assert.deepEqual(samplePixels, [[1620, 780], [1620, 780]])
  assert.deepEqual(usedColors, [])
  assert.equal(boardPatch(initial, null, store), null)

  pointer('pointerdown', 1500, 710)
  pointer('pointermove', 1530, 710)
  flush()
  assert.equal(store.getInteractionState().mode, 'creating-shape')
  assert.equal(store.getInteractionState().createDraftColor, '#606060')
  assert.equal(boardPatch(initial, null, store), null)
  pointer('pointercancel', 1530, 710)
  pointer('pointerup', 1530, 710)
  assert.equal(capture, undefined)
  assert.equal(store.getInteractionState().mode, 'idle')
  assert.equal(boardPatch(initial, null, store), null)
  pointer('pointerdown', 1500, 710)
  pointer('pointerup', 1530, 710)
  const shape = boardPatch(initial, null, store)
  assert.equal(shape.nodes[0].drawing.type, 'rect')
  assert.equal(shape.nodes[0].color, '#606060')
  assert.deepEqual(usedColors, ['#606060'])
  assert.equal(shape.positions[0].h, 1)
  assert.doesNotThrow(() => applyProjectPatch(initial, shape))
  store.undo()

  viewport.dataset.drawing = 'ellipse'
  pointer('pointerdown', 1500, 710)
  pointer('pointerup', 1460, 725, { shiftKey: true })
  const ellipse = boardPatch(initial, null, store)
  assert.equal(ellipse.nodes[0].drawing.type, 'ellipse')
  assert.deepEqual([ellipse.positions[0].w, ellipse.positions[0].h], [40, 40])
  viewport.dataset.drawing = 'bucket'
  foreground = '#a5b2c6'
  assert.equal(pointer('pointerdown', 1480, 730).defaultPrevented, true)
  assert.equal(store.getInteractionState().mode, 'idle')
  assert.equal(store.getNode(ellipse.nodes[0].id).style.backgroundColor, '#a5b2c6')
  assert.equal(store.getNode(ellipse.nodes[0].id).style.strokeColor, '#606060')
  assert.equal(usedColors.at(-1), '#a5b2c6')
  store.undo()
  assert.equal(store.getNode(ellipse.nodes[0].id).style.backgroundColor, 'transparent')
  foreground = '#606060'
  store.undo()

  viewport.dataset.drawing = 'text'
  pointer('pointerdown', 1500, 710)
  pointer('pointerup', 1500, 710)
  const annotation = boardPatch(initial, null, store)
  assert.equal(annotation.nodes[0].drawing.type, 'text')
  assert.equal(annotation.nodes[0].color, '#606060')
  assert.deepEqual([annotation.positions[0].w, annotation.positions[0].h], [180, 44])
  store.undo()

  viewport.dataset.drawing = 'ink'
  foreground = drawingColors().strokeColor
  for (const interruption of ['keydown', 'lostpointercapture']) {
    pointer('pointerdown', 1500, 710)
    pointer('pointermove', 1520, 714)
    flush()
    pointer(interruption, 1520, 714, { key: 'Escape' })
    pointer('pointerup', 1540, 714)
    assert.equal(store.getInteractionState().mode, 'idle')
    assert.equal(boardPatch(initial, null, store), null)
  }
  pointer('pointerdown', 1500, 710)
  pointer('pointercancel', 1505, 709, { pointerId: 2, isPrimary: false })
  pointer('pointermove', 1520, 714)
  flush()
  assert.equal(store.getInteractionState().draftInk.segments[0].length, 2)
  assert.equal(store.getInteractionState().draftInk.color, drawingColors().strokeColor)
  pointer('pointerup', 1540, 714)
  const ink = boardPatch(initial, null, store).nodes[0]
  assert.equal(ink.drawing.type, 'ink')
  assert.equal(ink.drawing.points.length, 3)
  assert.equal(ink.drawing.thinning, 0)
  assert.equal(ink.color, drawingColors().strokeColor)
  assert.equal(store.getNode(ink.id).style.strokeColor, drawingColors().strokeColor)
  pointer('pointerdown', 1500, 760, { pointerType: 'pen', pressure: .3 })
  pointer('pointerdown', 1500, 780, { pointerId: 2 })
  pointer('pointerup', 1540, 760, { pointerType: 'pen', pressure: .8 })
  pointer('pointerdown', 1500, 780)
  assert.equal(capture, undefined)
  const inks = boardPatch(initial, null, store)
  assert.equal(inks.nodes.length, 2)
  assert.deepEqual(inks.nodes[1].drawing.points.map(([, , pressure]) => pressure), [.3, .8])
  assert.equal(inks.nodes[1].drawing.thinning, .9)

  foreground = '#ad5100'
  pointer('pointerdown', 1500, 800, { pointerType: 'pen', pressure: 0 })
  flush()
  assert.equal(store.getInteractionState().draftInk.segments[0][0].pressure, 0)
  pointer('pointermove', 1501, 800, { pointerType: 'pen', pressure: .8 })
  pointer('pointermove', 1501, 800, { pointerType: 'pen', pressure: .95 })
  pointer('pointermove', 1530, 800, { pointerType: 'pen', pressure: -1 })
  flush()
  const pressureDraft = store.getInteractionState().draftInk
  assert.deepEqual(pressureDraft.segments[0].map(point => point.pressure), [0, .95, .95])
  assert.equal(pressureDraft.color, '#ad5100')
  foreground = '#ffffff'
  pointer('pointerup', 1530, 800, { pointerType: 'pen', pressure: 0 })
  const newStroke = store.getNode(boardPatch(initial, null, store).nodes.at(-1).id)
  assert.equal(newStroke.data.color, '#ad5100')
  const previewOutline = buildInkOutline(pressureDraft.segments[0], pressureDraft.size, pressureDraft.options)
  const paintedOutline = outlineFromInk(newStroke.data.ink).map(([x, y]) => [x + newStroke.x, y + newStroke.y])
  const rounded = outline => outline.map(point => point.map(value => Math.round(value * 1e6)))
  assert.deepEqual(rounded(paintedOutline), rounded(previewOutline))
  const line = pressure => Array.from({ length: 15 }, (_, index) => ({ x: index * 10, y: 0, pressure }))
  const paintedWidth = pressure => {
    const heights = buildInkOutline(line(pressure), pressureDraft.size, pressureDraft.options).map(([, y]) => y)
    return Math.max(...heights) - Math.min(...heights)
  }
  assert.ok(paintedWidth(.9) > paintedWidth(.1) * 4)
  store.undo()
  foreground = drawingColors().strokeColor

  const xy = segment => segment.map(({ x, y }) => [x, y])
  const originalFocus = host.focus
  host.focus = () => {
    radii.ink = 11
    host.focus = originalFocus
  }
  pointer('pointerdown', 1500, 800, { pointerType: 'mouse', shiftKey: true })
  pointer('pointermove', 1520, 868, { pointerType: 'mouse', shiftKey: true })
  pointer('pointermove', 1560, 816, { pointerType: 'mouse', shiftKey: true })
  flush()
  assert.deepEqual(xy(store.getInteractionState().draftInk.segments.at(-1)), [[1500, 800], [1560, 816]])
  assert.equal(store.getInteractionState().draftInk.size, 22)
  radii.ink = defaultDrawingRadii.ink
  pointer('pointerup', 1560, 816, { pointerType: 'mouse', shiftKey: false })
  let added = boardPatch(initial, null, store).nodes.slice(2)
  assert.equal(added.length, 1)
  assert.equal(added[0].drawing.points.length, 2)
  assert.equal(added[0].drawing.size, 22)
  store.undo()

  pointer('pointerdown', 1500, 800, { pointerType: 'mouse' })
  pointer('pointermove', 1520, 812, { pointerType: 'mouse' })
  pointer('pointermove', 1530, 860, { pointerType: 'mouse', shiftKey: true })
  pointer('pointermove', 1550, 829, { pointerType: 'mouse', shiftKey: true })
  flush()
  assert.deepEqual(xy(store.getInteractionState().draftInk.segments.at(-1)), [[1520, 812], [1550, 829]])
  pointer('pointermove', 1577, 853, { pointerType: 'mouse' })
  pointer('pointerup', 1580, 812, { pointerType: 'mouse' })
  added = boardPatch(initial, null, store).nodes.slice(2)
  assert.deepEqual(added.map(node => node.drawing.points.length), [2, 2, 3])
  store.undo()
  assert.deepEqual(boardPatch(initial, null, store), inks)
  viewport.dataset.drawing = 'eraser'
  radii.eraser = 6
  pointer('pointerdown', 1520, 737, { pointerType: 'mouse' })
  flush()
  assert.equal(store.getInteractionState().draftEraser.radius, 6 / camera.z)
  assert.deepEqual(store.getInteractionState().draftEraser.erasedIds, [])
  pointer('pointerup', 1520, 737, { pointerType: 'mouse' })
  radii.eraser = 20
  pointer('pointerdown', 1520, 737, { pointerType: 'mouse' })
  flush()
  assert.ok(store.getInteractionState().draftEraser.erasedIds.includes(ink.id))
  pointer('pointercancel', 1520, 737, { pointerType: 'mouse' })
  assert.deepEqual(boardPatch(initial, null, store), inks)
  radii.eraser = defaultDrawingRadii.eraser
  viewport.dataset.drawing = 'ink'
  const withAlias = applyProjectPatch(initial, { ...inks, nodes: [...inks.nodes, {
    id: 'shared-stroke', sourceId: ink.id, parentId: 'observation-space',
  }] })
  dispose()
  store = makeBoard(withAlias, null, camera)
  restrictions = { reusableCounts: new Map([[ink.id, 1]]), nodes: withAlias.nodes }
  dispose = attachBoardInput(viewport, store, options)
  pointer('pointerdown', 1520, 700, { pointerType: 'pen', button: 5, buttons: 32 })
  pointer('pointermove', 1520, 762, { pointerType: 'pen', button: -1, buttons: 32 })
  flush()
  assert.deepEqual(store.getInteractionState().draftEraser.erasedIds, [inks.nodes[1].id])
  assert.equal(boardPatch(withAlias, null, store), null)
  pointer('pointerup', 1520, 767, { pointerType: 'pen', button: 5 })
  assert.ok(store.getNode(ink.id))
  assert.match(notices[0], /复用视图/)
  const erasure = boardPatch(withAlias, null, store)
  assert.deepEqual(erasure.removeNodes, [inks.nodes[1].id])
  assert.doesNotThrow(() => applyProjectPatch(withAlias, erasure))
  store.undo()
  assert.equal(boardPatch(withAlias, null, store), null)

  pointer('pointerdown', 1500, 840, { pointerType: 'mouse' })
  pointer('pointerup', 1750, 840, { pointerType: 'mouse' })
  const longInkPatch = boardPatch(withAlias, null, store)
  const longInk = longInkPatch.nodes[0]
  const longWorld = applyProjectPatch(withAlias, longInkPatch)
  dispose()
  store = makeBoard(longWorld, null, camera)
  dispose = attachBoardInput(viewport, store, options)
  viewport.dataset.drawing = 'eraser'
  pointer('pointerdown', 1600, 805, { pointerType: 'mouse' })
  pointer('pointermove', 1600, 883, { pointerType: 'mouse' })
  flush()
  const preview = store.getInteractionState().draftEraser
  const fragments = preview.replacements.get(longInk.id)
  assert.equal(fragments.length, 2)
  assert.equal(boardPatch(longWorld, null, store), null)
  pointer('pointermove', 1600, 887, { pointerType: 'mouse' })
  flush()
  assert.equal(store.getInteractionState().draftEraser.replacements, preview.replacements)
  pointer('pointerup', 1600, 883, { pointerType: 'mouse' })
  const split = boardPatch(longWorld, null, store)
  assert.deepEqual(split.removeNodes, [])
  assert.equal(split.nodes.length, 2)
  assert.ok(split.nodes.some(node => node.id === longInk.id))
  const samplesOf = node => inkStrokeForErasing(node).paths[0].map(point =>
    [point.worldX, point.worldY, point.pressure].map(value => Math.round(value * 1e6)))
  assert.deepEqual(split.nodes.map(node => samplesOf(store.getNode(node.id))), fragments.map(samplesOf))
  assert.doesNotThrow(() => applyProjectPatch(longWorld, split))
  store.undo()
  assert.equal(boardPatch(longWorld, null, store), null)
  store.redo()
  assert.deepEqual(boardPatch(longWorld, null, store), split)
  store.undo()

  pointer('pointerdown', 1600, 805, { pointerType: 'mouse' })
  const coalesced = Array.from({ length: 80 }, (_, index) => {
    const screen = worldToScreen({ x: 1600, y: 806 + index }, camera)
    return { clientX: screen.x + 20, clientY: screen.y + 10 }
  })
  pointer('pointermove', 1600, 885, { pointerType: 'mouse', getCoalescedEvents: () => coalesced })
  pointer('pointerup', 1600, 885, { pointerType: 'mouse' })
  pointer('lostpointercapture', 1600, 885, { pointerType: 'mouse' })
  flush()
  assert.equal(boardPatch(longWorld, null, store), null)
  flush()
  assert.equal(boardPatch(longWorld, null, store), null)
  flush()
  assert.equal(store.getInteractionState().mode, 'idle')
  assert.equal(boardPatch(longWorld, null, store).nodes.length, 2)
  store.undo()
  assert.equal(boardPatch(longWorld, null, store), null)
})

test('Harness clipboard preserves internal links and produces a valid project patch', async () => {
  const world = JSON.parse(await readFile(new URL('../examples/reading-lab.json', import.meta.url)))
  const store = makeBoard(world, null, null, () => null)
  const entries = new Map()
  const transfer = { setData: (key,value) => entries.set(key,value), getData: key => entries.get(key) ?? '' }
  store.setSelection(['research-question', 'observation-space'])
  writeSelectionToDataTransfer(store, transfer)
  const clip = readClipboardFromDataTransfer(store, transfer)
  assert.equal(clip.nodes.length, 2)
  assert.equal(clip.edges.length, 1)
  await paste(store, clip, { at: { x: 500, y: 500 } })
  const patch = boardPatch(world, null, store)
  assert.equal(patch.nodes.length, 2)
  assert.equal(patch.relations.length, 1)
  assert.ok(patch.nodes.every(n => !world.nodes.some(old => old.id === n.id)))
  assert.deepEqual(new Set([patch.relations[0].from, patch.relations[0].to]), new Set(patch.nodes.map(n => n.id)))
  assert.equal(applyProjectPatch(world, patch).nodes.length, world.nodes.length + 2)
  cutSelectionToDataTransfer(store, transfer)
  assert.equal(boardPatch(world, null, store), null)
  store.undo()
  const restored = boardPatch(world, null, store)
  for (const key of Object.keys(patch)) assert.deepEqual(new Set(restored[key]), new Set(patch[key]))
  store.undo()
  assert.equal(boardPatch(world, null, store), null)
})
