import { asNodeId, createInkGeometry, createPalmRejectionState, hitTestAny,
  hitTestPoint, notePenActive, notePenInactive, rectFromPoints, screenToWorld,
  shouldRejectTouch } from '@canvas-harness/core'
import { addBoardObject, addNote, addRelation, drawingColors, inkBoardNode, portEnd, setDrawingFill } from './board-store.mjs'
import { drawingToFill, traceDrawingRegion } from './drawing-fill.mjs'
import { defaultPlacement } from './project.mjs'
import { isHexColor, localPort, notePalette, portById, portIdFor, portsOf } from './editor-model.mjs'
import { eraserBrush, inkErasureFragments, startInkErasure, sweepInkStroke } from './ink-erasure.mjs'
import { createBrushStabilizer } from './brush-stabilizer.mjs'
import { clampDrawingRadius, defaultDrawingRadii } from './drawing-radius.mjs'
import { surfaceAnchor, visualWorldPort } from './node-fluid.mjs'
import { palette } from './theme.mjs'

const inkColor = drawingColors().strokeColor
const mouseBrush = { thinning: 0 }
const penBrush = { thinning: .9 }
const inkSegmentLimit = 600
const eraserSamplesPerFrame = 32
const drawingPointer = new Set(['mouse', 'pen', 'touch'])

export function sampleDrawingColor(host, store, clientX, clientY, target) {
  // Rich notes mounted above the bitmap have their own authored color.
  const noteId = target?.closest('[data-note-id]')?.dataset.noteId
  const note = noteId && store.getNode(noteId)
  if (note) return notePalette(note.data.kind, note.data.color).bg

  const hostBounds = host.getBoundingClientRect()
  if (clientX < hostBounds.left || clientY < hostBounds.top || clientX >= hostBounds.right || clientY >= hostBounds.bottom) return
  let rgb = palette.canvas.slice(1).match(/../g).map(byte => parseInt(byte, 16))
  let sampled = false
  for (const layer of host.querySelectorAll(':scope > canvas')) {
    if (!layer.width || !layer.height) continue
    const box = layer.getBoundingClientRect()
    if (clientX < box.left || clientY < box.top || clientX >= box.right || clientY >= box.bottom) continue
    const x = Math.floor((clientX - box.left) * layer.width / box.width)
    const y = Math.floor((clientY - box.top) * layer.height / box.height)
    try {
      const pixel = layer.getContext('2d')?.getImageData(x, y, 1, 1).data
      if (!pixel) continue
      const opacity = pixel[3] / 255
      rgb = rgb.map((channel, index) => channel * (1 - opacity) + pixel[index] * opacity)
      sampled = true
    } catch { /* A layer that is not locally pixel-readable can still have a model color. */ }
  }
  if (sampled) return '#' + rgb.map(channel => Math.round(channel).toString(16).padStart(2, '0')).join('')
  const camera = store.getCamera()
  const point = screenToWorld({ x: clientX - hostBounds.left, y: clientY - hostBounds.top }, camera)
  const hit = hitTestAny(store, point, camera.z)
  const object = hit?.nodeId ? store.getNode(hit.nodeId) : hit?.edgeId ? store.getEdge(hit.edgeId) : undefined
  const color = object?.data?.color ?? object?.style?.strokeColor
  return isHexColor(color) ? color : undefined
}

// Harness owns camera gestures and paints drafts; this adapter owns drawings
// and the pointer gestures that use Workbench's object and port policies.
export function attachBoardInput(viewport, store, {
  createDrawing, drawingColor = () => inkColor, brushStabilizer = () => '0',
  drawingRadius = tool => defaultDrawingRadii[tool],
  onUseColor = () => {}, onSampleColor, removalProblem = () => '', onNotice = () => {},
} = {}) {
  const host = viewport.querySelector('[tabindex="0"]')
  const events = new AbortController()
  const capture = { capture: true, signal: events.signal }
  let gesture, nativePointer, snapped, samplingPointer, drawFrame = 0
  const palm = createPalmRejectionState()
  const point = (event, rect = host.getBoundingClientRect(), camera = store.getCamera()) =>
    screenToWorld({ x: event.clientX - rect.left, y: event.clientY - rect.top }, camera)
  function targetAt(world, outgoing) {
    const radius = 12 / store.getCamera().z
    const search=radius+24
    const near = store.querySpatial({ rect: { x: world.x - search, y: world.y - search, w: search * 2, h: search * 2 } })
    let closest, distance = radius
    for (const id of near.nodes) {
      const n = store.getNode(id)
      for (const port of portsOf(n).filter(p => p.direction === (outgoing ? 'out' : 'in'))) {
        const p = visualWorldPort(store,n,portEnd(n, outgoing, port.id).localOffset,false,port.id)
        const d = Math.hypot(world.x - p.x, world.y - p.y)
        if (d < distance) { closest = { node: n, port }; distance = d }
      }
    }
    if (closest) return closest
    const node = store.getNode(hitTestPoint(store, world, store.getCamera().z)?.nodeId)
    if (!node) return
    // Dropping on the card itself uses its nearest compatible port.
    distance = Infinity
    for (const port of portsOf(node).filter(p => p.direction === (outgoing ? 'out' : 'in'))) {
      const p = visualWorldPort(store,node,portEnd(node, outgoing, port.id).localOffset,false,port.id)
      const d = Math.hypot(world.x - p.x, world.y - p.y)
      if (d < distance) { closest = { node, port }; distance = d }
    }
    return closest
  }
  function reset() {
    const active = gesture
    gesture = null
    if (active?.pointerType === 'pen') notePenInactive(palm, Date.now())
    if (active && viewport.hasPointerCapture(active.pointer)) viewport.releasePointerCapture(active.pointer)
    if (drawFrame) cancelAnimationFrame(drawFrame)
    drawFrame = 0
    snapped?.removeAttribute('data-snap')
    snapped = null
    delete viewport.dataset.linking
    store.resetInteractionState()
  }
  function abort() {
    if (gesture) reset()
    if (nativePointer != null) {
      const id = nativePointer
      nativePointer = null
      store.resetInteractionState()
      host.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: id }))
    }
  }
  function angleAt(p, node) {
    return Math.atan2(p.y - node.y - node.h / 2, p.x - node.x - node.w / 2)
  }
  function processEraser(draw) {
    if (!draw.pending.length) return
    const brushes = draw.pending.splice(0, eraserSamplesPerFrame)
    const x = Math.min(...brushes.map(brush => brush.left)), y = Math.min(...brushes.map(brush => brush.top))
    const w = Math.max(...brushes.map(brush => brush.right)) - x, h = Math.max(...brushes.map(brush => brush.bottom)) - y
    const nearby = store.querySpatial({ rect: { x, y, w, h } })
    for (const id of nearby.nodes) {
      if (draw.blockedIds.has(id)) continue
      const node = store.getNode(id)
      if (node?.type !== 'ink' || node.hidden || node.groups.some(group => store.getGroup(group)?.collapsed)) continue
      const stroke = draw.strokes.get(id) ?? startInkErasure(node)
      if (!stroke || stroke.node !== node || !stroke.paths.length) continue
      if (!sweepInkStroke(stroke, brushes)) continue
      const problem = removalProblem(id)
      if (problem) {
        draw.blocked ||= problem
        draw.blockedIds.add(id)
        continue
      }
      draw.strokes.set(id, stroke)
    }
  }
  function prepareEraser(draw, final = false) {
    const previous = final ? new Map() : draw.replacements
    let replacements = previous
    for (const [id, stroke] of draw.strokes) {
      let fragments
      if (store.getNode(id) === stroke.node) {
        const problem = removalProblem(id)
        if (problem) draw.blocked ||= problem
        else if (stroke.node.data.sourceId && stroke.paths.length) {
          if (final) draw.blocked ||= '复用视图无法局部擦除，请先处理笔划复用。'
        } else {
          const result = final ? inkErasureFragments(stroke) : stroke.preview ??= inkErasureFragments(stroke, true)
          if (result.length === stroke.paths.length) fragments = result
        }
      }
      if (fragments === previous.get(id)) continue
      if (replacements === previous) replacements = new Map(previous)
      if (fragments) replacements.set(id, fragments)
      else replacements.delete(id)
    }
    draw.replacements = replacements
    return replacements
  }
  function finishEraser(draw) {
    reset()
    const replacements = prepareEraser(draw, true)
    if (replacements.size) store.batch(() => {
      for (const [id, [retained, ...added]] of replacements) {
        if (!retained) { store.removeNode(id); continue }
        const { x, y, w, h, data } = retained
        store.updateNode(id, { x, y, w, h, data })
        for (const fragment of added) store.addNode({ ...fragment, id: asNodeId(store.generateId()) })
      }
    })
    if (draw.blocked) onNotice(draw.blocked)
  }
  function appendBrushSample(draw, sample) {
    let segment = draw.segments.at(-1)
    const last = segment.at(-1)
    if (last?.x === sample.x && last.y === sample.y) {
      segment[segment.length - 1] = sample
      return
    }
    if (segment.length >= inkSegmentLimit) {
      segment = segment.slice(-3)
      draw.segments.push(segment)
    }
    segment.push(sample)
  }
  function flushBrush(draw) {
    for (const sample of draw.stabilizer.finish()) appendBrushSample(draw, sample)
  }
  function inkLineSamples({ anchor, tip }) {
    return anchor.x === tip.x && anchor.y === tip.y ? [tip] : [anchor, tip]
  }
  function commitInkLine(draw) {
    const { tip } = draw.line
    const samples = inkLineSamples(draw.line)
    if (samples.length > 1) draw.segments.push(samples)
    else if (draw.segments.length === 1 && draw.segments[0].length === 0) appendBrushSample(draw, tip)
    draw.line = null
    return tip
  }
  function pushInkSample(draw, sample, straight) {
    if (straight) {
      if (!draw.line) {
        flushBrush(draw)
        draw.line = { anchor: draw.lastInk ?? sample, tip: sample }
      } else draw.line.tip = sample
    } else {
      if (draw.line) {
        draw.resumeAt = commitInkLine(draw)
        draw.stabilizer = createBrushStabilizer(draw.stabilizerLevel)
        draw.segments.push([])
      }
      const previous = draw.resumeAt
      if (previous) {
        // Avoid an extra dot if the gesture ends immediately after Shift is released.
        if (sample.x === previous.x && sample.y === previous.y) {
          draw.resumeAt = sample
          draw.lastInk = sample
          return
        }
        for (const tip of draw.stabilizer.push(previous)) appendBrushSample(draw, tip)
        draw.resumeAt = null
      }
      for (const stabilized of draw.stabilizer.push(sample)) appendBrushSample(draw, stabilized)
    }
    draw.lastInk = sample
  }
  function publishDrawing() {
    drawFrame = 0
    const draw = gesture
    if (draw.drawing === 'ink') {
      const { segments, line } = draw
      const preview = [...segments.slice(0, -1), [...segments.at(-1)]]
      if (line) preview.push(inkLineSamples(line))
      store.setInteractionState({ draftInk: {
        segments: preview, ...draw.brush, color: draw.color, opacity: 100,
      } })
    } else if (draw.drawing === 'eraser') {
      processEraser(draw)
      if (draw.finishing && !draw.pending.length) { finishEraser(draw); return }
      const replacements = prepareEraser(draw)
      store.setInteractionState({ draftEraser: { point: draw.last, radius: draw.radius, pointerType: draw.pointerType,
        erasedIds: [...replacements.keys()], replacements } })
      if (draw.pending.length) drawFrame = requestAnimationFrame(publishDrawing)
    } else if (draw.moved) {
      store.setInteractionState({ createDraftRect: draw.rect, createDraftColor: draw.color })
    }
  }
  function updateDrawing(event, final = false) {
    const draw = gesture
    const bounds = host.getBoundingClientRect(), camera = store.getCamera()
    if (draw.drawing === 'ink' || draw.drawing === 'eraser') {
      for (const sample of [...(event.getCoalescedEvents?.() ?? []), event]) {
        const next = point(sample, bounds, camera)
        const previous = draw.last
        if (draw.drawing === 'ink') {
          const retained = draw.lastInk
          const pen = draw.pointerType === 'pen', ending = final && sample === event
          const straight = Boolean(sample.shiftKey ?? event.shiftKey)
          // Pointerup can report zero after contact has already ended. An
          // in-contact zero is still a valid initial or mid-stroke sample.
          const measured = Number.isFinite(sample.pressure) && sample.pressure >= 0 && sample.pressure <= 1 && (!ending || sample.pressure > 0)
          const pressure = pen && measured ? sample.pressure : retained?.pressure ?? .5
          if (retained && !straight && !draw.line) {
            const distance = Math.hypot(next.x - retained.x, next.y - retained.y)
            if (distance === 0 && pressure === retained.pressure) continue
            const spacing = Math.abs(pressure - retained.pressure) >= .08 ? .3 : 1.5
            if (distance > 0 && !ending && distance * camera.z < spacing) continue
          }
          pushInkSample(draw, { ...next, pressure }, straight)
        } else {
          const radius = draw.radius = draw.screenRadius / camera.z
          if (!previous || previous.x !== next.x || previous.y !== next.y) draw.pending.push(eraserBrush(previous ?? next, next, radius))
        }
        draw.last = next
      }
    } else {
      const next = point(event, bounds, camera)
      const dx = next.x - draw.start.x, dy = next.y - draw.start.y
      draw.moved ||= Math.max(Math.abs(dx), Math.abs(dy)) * camera.z >= 5
      if (event.shiftKey && ['rect', 'ellipse'].includes(draw.drawing)) {
        const side = Math.max(Math.abs(dx), Math.abs(dy))
        next.x = draw.start.x + (dx < 0 ? -side : side)
        next.y = draw.start.y + (dy < 0 ? -side : side)
      }
      draw.rect = rectFromPoints(draw.start, next)
    }
    if (!final && !drawFrame) drawFrame = requestAnimationFrame(publishDrawing)
  }
  function startDrawing(event, tool) {
    if (!drawingPointer.has(event.pointerType) || event.isPrimary === false) return
    const pen = event.pointerType === 'pen'
    const penEraser = pen && (event.button === 5 || (event.buttons & 32) !== 0)
    if ((event.button !== 0 && !penEraser) || (event.pointerType === 'touch' && shouldRejectTouch(palm, Date.now()))) return
    const drawing = tool === 'ink' && penEraser ? 'eraser' : tool
    if (event.button !== 0 && drawing !== 'eraser') return
    if (pen) notePenActive(palm)
    host.focus({ preventScroll: true })
    const stabilizerLevel = drawing === 'ink' ? brushStabilizer() : undefined
    const draft = drawing === 'ink' ? { segments: [[]],
      brush: { size: 2 * clampDrawingRadius(drawing, drawingRadius(drawing)), options: pen ? penBrush : mouseBrush },
      stabilizerLevel, stabilizer: createBrushStabilizer(stabilizerLevel) }
      : drawing === 'eraser' ? { screenRadius: clampDrawingRadius(drawing, drawingRadius(drawing)),
        strokes: new Map(), replacements: new Map(), pending: [], blockedIds: new Set(), blocked: '' }
        : { start: point(event) }
    gesture = { drawing, pointer: event.pointerId, pointerType: event.pointerType, color: drawingColor(), ...draft }
    viewport.setPointerCapture(event.pointerId)
    const mode = drawing === 'ink' ? 'creating-ink' : drawing === 'eraser' ? 'erasing-ink' : 'creating-shape'
    store.setInteractionState({ mode, createTool: mode === 'creating-shape' ? drawing : null })
    updateDrawing(event)
  }
  function finishDrawing(event) {
    updateDrawing(event, true)
    const draw = gesture
    if (draw.drawing === 'ink') {
      if (draw.line) commitInkLine(draw)
      else flushBrush(draw)
    }
    if (draw.drawing === 'eraser') {
      draw.finishing = true
      if (draw.pending.length <= eraserSamplesPerFrame) {
        processEraser(draw)
        finishEraser(draw)
      } else if (!drawFrame) drawFrame = requestAnimationFrame(publishDrawing)
      return
    }
    const { drawing, segments, rect, moved, start, color } = draw
    reset()
    if (drawing === 'ink') {
      let created = false
      store.batch(() => {
        for (const segment of segments) {
          const geometry = createInkGeometry(segment, draw.brush.size, draw.brush.options)
          const node = geometry && inkBoardNode({ id: asNodeId(store.generateId()), geometry, color })
          if (node) { store.addNode(node); created = true }
        }
      })
      if (created) onUseColor(color)
    } else if (moved) {
      createDrawing(drawing, { ...rect, w: Math.max(1, rect.w), h: Math.max(1, rect.h) }, color)
      onUseColor(color)
    } else if (drawing === 'text') {
      createDrawing(drawing, { ...start, w: 180, h: 44 }, color)
      onUseColor(color)
    }
  }
  function start(event) {
    samplingPointer = undefined
    if (gesture) {
      event.stopPropagation()
      if (gesture.drawing) event.preventDefault()
      else abort()
      return
    }
    if (event.target.closest('.board-bottom, .board-overview, .drawing-options, textarea')) return
    if (store.getInteractionState().mode === 'editing') return
    const { tool = 'select', drawing, eyedropper } = viewport.dataset
    const temporarySample = drawing && drawing !== 'eraser' && viewport.dataset.hand !== 'true' &&
      event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (drawing !== 'path' || viewport.dataset.penDraft !== 'true')
    if (onSampleColor && (temporarySample || eyedropper === 'local') && event.button === 0 && host.contains(event.target) &&
        !event.target.closest('input, select, [contenteditable]') && store.getInteractionState().mode === 'idle') {
      event.preventDefault()
      event.stopPropagation()
      samplingPointer = event.pointerId
      host.focus({ preventScroll: true })
      onSampleColor(sampleDrawingColor(host, store, event.clientX, event.clientY, event.target), eyedropper === 'local')
      return
    }
    if (drawing === 'path') return
    const port = event.target.closest('[data-port]')
    if (!port && event.target.closest('button, summary, a, input, [data-board-control], .note-properties')) { event.stopPropagation(); return }
    if (viewport.dataset.hand === 'true') return
    if (drawing === 'bucket' && event.button === 0 && event.isPrimary !== false && host.contains(event.target)) {
      event.preventDefault()
      event.stopPropagation()
      host.focus({ preventScroll: true })
      if (event.target.closest('[data-note-id]')) return
      const bounds = host.getBoundingClientRect()
      const world = point(event, bounds)
      const hit = hitTestPoint(store, world, store.getCamera().z)
      if (hit && store.getNode(hit.nodeId)?.type === 'research-note') return
      const color = drawingColor()
      const target = drawingToFill(store, world)
      if (target) {
        if (setDrawingFill(store, target, color)) onUseColor(color)
        return
      }
      const filled = traceDrawingRegion(store, world, bounds, host.ownerDocument.createElement('canvas'))
      if (filled) {
        addBoardObject(store, filled.position, { drawing: filled.drawing, color, ports: [] })
        onUseColor(color)
      } else onNotice('这里没有可填充的封闭区域。')
      return
    }
    if (createDrawing && drawing && event.button !== 1) {
      event.preventDefault()
      event.stopPropagation()
      startDrawing(event, drawing)
      return
    }
    if (event.button !== 0 || tool !== 'select') return
    const selection = store.getSelection()
    const hit = hitTestAny(store, point(event), store.getCamera().z,
      new Set(selection.filter(id => store.getNode(id))), new Set(selection.filter(id => store.getEdge(id))))
    let fixed, fixedPort, outgoing, edge
    if (!port && hit?.kind === 'rotate-handle') {
      // 0.2.0's rotate gesture commits on every move. Its geometry draft
      // supports angle as well as bounds and keeps this a single operation.
      const n = store.getNode(hit.nodeId)
      gesture = { rotate: n, pointer: event.pointerId, initial: angleAt(point(event), n) }
      event.stopPropagation()
      event.preventDefault()
      viewport.setPointerCapture(event.pointerId)
      host.focus({ preventScroll: true })
      store.setInteractionState({ mode: 'resizing', draggedIds: [n.id], dragOriginals: [n], resizeDraft: n })
      return
    }
    if (port) {
      fixed = port.dataset.portNode ?? port.closest('[data-note-id]').dataset.noteId
      outgoing = port.dataset.port === 'out'
      fixedPort = port.dataset.portId ?? (outgoing ? 'out' : 'in')
    } else if (hit?.kind === 'source-handle' || hit?.kind === 'target-handle') {
      edge = store.getEdge(hit.edgeId)
      outgoing = hit.kind === 'target-handle'
      fixed = (outgoing ? edge.source : edge.target).nodeId
      fixedPort = portIdFor(edge, outgoing ? 'out' : 'in')
    } else if (hit?.kind === 'label') {
      event.stopPropagation()
      host.focus({ preventScroll: true })
      store.setSelection([hit.edgeId])
      return
    } else {
      nativePointer = event.pointerId
      return
    }
    if (!portById(store.getNode(fixed), outgoing ? 'out' : 'in', fixedPort)) return
    event.stopPropagation()
    event.preventDefault()
    host.focus({ preventScroll: true })
    gesture = { pointer: event.pointerId, x: event.clientX, y: event.clientY, outgoing, fixed, fixedPort, edge, moved: false }
    viewport.setPointerCapture(event.pointerId)
    viewport.dataset.linking = outgoing ? 'out' : 'in'
    preview(event)
  }
  function preview(event) {
    if (!gesture || event.pointerId !== gesture.pointer) return
    event.stopPropagation()
    if (gesture.finishing) return
    if (gesture.drawing) { event.preventDefault(); updateDrawing(event); return }
    if (gesture.rotate) {
      const n = gesture.rotate
      const angle = n.angle + angleAt(point(event), n) - gesture.initial
      const increment = Math.PI / 12
      store.setInteractionState({ resizeDraft: { x: n.x, y: n.y, w: n.w, h: n.h,
        angle: event.shiftKey ? Math.round(angle / increment) * increment : angle } })
      return
    }
    const { fixed, fixedPort, outgoing, edge } = gesture
    const world = point(event)
    const target = targetAt(world, !outgoing)
    const node = target?.node
    const fixedEnd = portEnd(store.getNode(fixed), outgoing, fixedPort)
    const attached = node && node.id !== fixed
    const freeEnd = attached ? portEnd(node, !outgoing, target.port.id) : { worldPoint: world }
    gesture.moved ||= Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 5
    store.setInteractionState({ mode: edge ? 'reconnecting-edge' : 'creating-edge', draftEdge: {
      source: outgoing ? fixedEnd : freeEnd, target: outgoing ? freeEnd : fixedEnd,
      reconnectingId: edge?.id ?? null, snapTargetNodeId: attached ? node.id : null } })
    const card = attached && host.querySelector('[data-note-id="' + CSS.escape(node.id) + '"]')
    if (card !== snapped) {
      snapped?.removeAttribute('data-snap')
      snapped = card || null
      if (snapped) snapped.dataset.snap = 'true'
    }
  }
  function finish(event) {
    nativePointer = null
    if (!gesture || event.pointerId !== gesture.pointer) return
    event.stopPropagation()
    if (gesture.finishing) return
    if (gesture.drawing) { event.preventDefault(); finishDrawing(event); return }
    if (gesture.rotate) {
      const n = gesture.rotate
      const { angle } = store.getInteractionState().resizeDraft
      reset()
      if (angle !== n.angle) store.updateNode(n.id, { angle })
      return
    }
    const { fixed, fixedPort, outgoing, edge, moved, x, y } = gesture
    const world = point(event)
    const target = targetAt(world, !outgoing)
    const node = target?.node
    const under = document.elementFromPoint(event.clientX, event.clientY)
    reset()
    if (!moved || Math.hypot(event.clientX - x, event.clientY - y) < 5 || !host.contains(under) || node?.id === fixed || (edge && !node)) return
    if (!node && hitTestAny(store, world, store.getCamera().z)) return
    let created, id
    store.batch(() => {
      if (!node) {
        const port = portById(defaultPlacement, outgoing ? 'in' : 'out')
        const anchor = surfaceAnchor(defaultPlacement, localPort(defaultPlacement, port))
        created = addNote(store, world.x - anchor.x, world.y - anchor.y)
      }
      const other = node?.id ?? created
      if (edge) {
        const end = outgoing ? 'target' : 'source'
        const key = outgoing ? 'toPort' : 'fromPort'
        if (edge[end].nodeId !== other || portIdFor(edge, outgoing ? 'in' : 'out') !== target.port.id) {
          store.updateEdge(edge.id, { [end]: portEnd(node, !outgoing, target.port.id),
            data: { ...edge.data, [key]: target.port.id } })
        }
        id = edge.id
      } else {
        const fromPort = outgoing ? fixedPort : target?.port.id ?? 'out'
        const toPort = outgoing ? target?.port.id ?? 'in' : fixedPort
        const data = { ...(fromPort === 'out' ? {} : { fromPort }), ...(toPort === 'in' ? {} : { toPort }) }
        id = addRelation(store, outgoing ? fixed : other, outgoing ? other : fixed, '', undefined, data)
      }
    })
    store.setSelection([created ?? id])
  }
  viewport.addEventListener('dblclick', event => {
    if (event.target.closest('button, select, input, textarea, .port')) event.stopPropagation()
  }, capture)
  viewport.addEventListener('wheel', event => {
    if (gesture?.drawing) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (event.ctrlKey || event.metaKey) {
      if (store.getInteractionState().mode === 'editing') event.preventDefault()
      return
    }
    if (viewport.dataset.hand === 'true') return
    const field = event.target?.closest?.('.experiment-field-scroll')
    if (field) {
      const horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)
      const delta = horizontal ? event.deltaX || event.deltaY : event.deltaY
      const offset = horizontal ? field.scrollLeft : field.scrollTop
      const extent = horizontal ? field.scrollWidth - field.clientWidth : field.scrollHeight - field.clientHeight
      if (delta < 0 ? offset > 0 : delta > 0 && offset < extent - 1) {
        event.stopPropagation()
        return
      }
    }
    if (event.shiftKey || !event.deltaY || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return
    const body = event.target?.closest?.('.note-description[data-experiment="true"]')
    // Preserve native scrolling and keep vertical momentum in the card at its edges.
    if (body && body.scrollHeight > body.clientHeight + 1) event.stopPropagation()
  }, { ...capture, passive: false })
  viewport.addEventListener('pointerdown', start, capture)
  viewport.addEventListener('click', event => {
    if (samplingPointer == null || event.detail === 0 || (event.pointerId != null && event.pointerId !== samplingPointer)) return
    samplingPointer = undefined
    event.preventDefault()
    event.stopPropagation()
  }, capture)
  viewport.addEventListener('pointermove', preview, capture)
  viewport.addEventListener('pointerup', finish, capture)
  viewport.addEventListener('pointercancel', event => {
    if (gesture && gesture.pointer !== event.pointerId) return
    if (gesture) reset()
    else if (nativePointer != null) store.resetInteractionState()
    nativePointer = null
  }, capture)
  viewport.addEventListener('lostpointercapture', event => {
    if (gesture?.pointer === event.pointerId && !gesture.finishing) reset()
  }, capture)
  viewport.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (gesture || nativePointer != null)) {
      event.stopPropagation()
      event.preventDefault()
      abort()
    }
  }, capture)
  viewport.addEventListener('focusout', event => {
    if (!viewport.contains(event.relatedTarget) && (gesture || nativePointer != null)) abort()
  }, capture)
  // Harness 0.2.0 binds shortcuts on window. Let controls handle their own
  // keys first, then stop canvas shortcuts originating outside its surface.
  document.addEventListener('keydown', event => {
    const key = event.key
    if (!['Escape', 'Delete', 'Backspace', ' ', '[', ']'].includes(key)) return
    if (!host.contains(event.target) || event.target.closest?.('input, textarea, button, select, summary, [contenteditable], [role="slider"]')) {
      event.stopPropagation()
    }
  }, { signal: events.signal })
  window.addEventListener('blur', abort, { signal: events.signal })
  document.addEventListener('visibilitychange', () => { if (document.hidden) abort() }, { signal: events.signal })
  return () => { abort(); events.abort() }
}
