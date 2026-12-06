import { useLayoutEffect, useRef } from 'react'
import { Glyph } from './Glyph.jsx'
import './drawing-cursor.css'

const glyphs = ['path', 'bucket', 'eyedropper', 'rect', 'ellipse', 'frame']
const drawingTools = new Set(['ink', 'eraser', 'text', ...glyphs])
const control = 'button, input, select, textarea, a, summary, [contenteditable], [role="button"], [role="slider"], [data-board-control], [data-port], .note-properties'

export function drawingCursorKind(dataset, pointer, interaction) {
  if (!pointer || !['mouse', 'pen'].includes(pointer.type) || dataset.hand === 'true' ||
      ['editing', 'panning'].includes(interaction) || dataset.eyedropper === 'native') return null
  if (interaction === 'erasing-ink') return 'eraser'
  if (dataset.eyedropper === 'local' || dataset.eyedropper === 'temporary' || (drawingTools.has(dataset.drawing) &&
      interaction === 'idle' && dataset.drawing !== 'eraser' && (dataset.drawing !== 'path' || dataset.penDraft !== 'true') &&
      pointer.alt && !pointer.modified && !pointer.shift)) return 'eyedropper'
  if (dataset.drawing === 'ink' && pointer.type === 'pen' && (pointer.button === 5 || (pointer.buttons & 32) !== 0)) return 'eraser'
  return drawingTools.has(dataset.drawing) ? dataset.drawing : null
}

export function attachDrawingCursor(overlay, store, radii) {
  const viewport = overlay.closest('.viewport')
  const host = viewport.querySelector('[data-canvas-host]')
  if (!host) return { refresh() {}, stop() {} }
  const doc = host.ownerDocument, window = doc.defaultView
  const life = new AbortController()
  const capture = { capture: true, passive: true, signal: life.signal }
  let pointer = null, frame = null, lastMode = store.getInteractionState().mode
  let lastDiameter, lastPosition

  function hide() {
    if (overlay.dataset.kind) delete overlay.dataset.kind
    if (host.dataset.drawingPointer) delete host.dataset.drawingPointer
  }

  function render() {
    frame = null
    const kind = drawingCursorKind(viewport.dataset, pointer, lastMode)
    if (!kind) { hide(); return }
    const { x, y, target, id, resolveTarget } = pointer
    const capture = host.hasPointerCapture?.(id) || viewport.hasPointerCapture?.(id)
    const surface = resolveTarget && !capture ? doc.elementFromPoint(x, y) : target
    const capturedByBoard = capture && (surface === viewport || surface === host)
    if (!capturedByBoard && (!surface || !host.contains(surface) || surface.closest?.(control))) { hide(); return }
    const bounds = viewport.getBoundingClientRect()
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) { hide(); return }
    if (kind === 'text') {
      delete overlay.dataset.kind
      host.dataset.drawingPointer = 'text'
      return
    }
    if (kind === 'ink' || kind === 'eraser') {
      const { brushRadius, eraserRadius } = radii()
      const diameter = 2 * (kind === 'ink' ? brushRadius * store.getCamera().z : eraserRadius)
      if (diameter !== lastDiameter) {
        overlay.style.setProperty('--drawing-cursor-diameter', `${diameter}px`)
        lastDiameter = diameter
      }
    }
    const position = `translate3d(${x - bounds.left}px,${y - bounds.top}px,0)`
    if (position !== lastPosition) { overlay.style.transform = position; lastPosition = position }
    if (overlay.dataset.kind !== kind) overlay.dataset.kind = kind
    if (host.dataset.drawingPointer !== 'overlay') host.dataset.drawingPointer = 'overlay'
  }

  function schedule(resolveTarget = true) {
    if (!pointer) return
    pointer.resolveTarget ||= resolveTarget
    if (frame === null) frame = window.requestAnimationFrame(render)
  }

  function clear() {
    pointer = null
    if (frame !== null) { window.cancelAnimationFrame(frame); frame = null }
    hide()
  }

  function point(event) {
    if (event.pointerType === 'touch') { clear(); return }
    if (!['mouse', 'pen'].includes(event.pointerType)) return
    const { clientX: x, clientY: y, pointerType: type, pointerId: id, target, button, buttons } = event
    pointer = { x, y, type, id, target, button: event.type === 'pointerdown' ? button : -1, buttons, alt: event.altKey,
      modified: event.ctrlKey || event.metaKey, shift: event.shiftKey, resolveTarget: false }
    if (!drawingCursorKind(viewport.dataset, pointer, lastMode)) { hide(); return }
    if ((!host.contains(target) && target !== viewport) || target.closest?.(control)) { hide(); return }
    schedule(false)
  }

  function modifiers(event) {
    if (!pointer) return
    pointer.alt = event.altKey
    pointer.modified = event.ctrlKey || event.metaKey
    pointer.shift = event.shiftKey
    schedule()
  }

  const refresh = () => schedule()
  const resize = new window.ResizeObserver(refresh)
  resize.observe(viewport)
  const attributes = new window.MutationObserver(refresh)
  attributes.observe(viewport, { attributes: true, attributeFilter: ['data-drawing', 'data-hand', 'data-eyedropper', 'data-pen-draft'] })
  const stopCamera = store.subscribe('camera', refresh)
  const stopInteraction = store.subscribe('interaction', () => {
    const { mode } = store.getInteractionState()
    if (mode === lastMode) return
    lastMode = mode
    refresh()
  })
  for (const type of ['pointerover', 'pointermove', 'pointerdown', 'pointerup']) window.addEventListener(type, point, capture)
  window.addEventListener('pointerout', event => { if (!event.relatedTarget) clear() }, capture)
  window.addEventListener('pointercancel', event => { if (event.pointerId === pointer?.id) clear() }, capture)
  window.addEventListener('lostpointercapture', refresh, capture)
  window.addEventListener('keydown', modifiers, capture)
  window.addEventListener('keyup', modifiers, capture)
  window.addEventListener('scroll', refresh, capture)
  window.addEventListener('blur', clear, capture)
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) clear() }, capture)

  return { refresh, stop() { life.abort(); resize.disconnect(); attributes.disconnect(); stopCamera(); stopInteraction(); clear() } }
}

export function DrawingCursor({ store, brushRadius, eraserRadius }) {
  const element = useRef(null), tracker = useRef(null)
  const radii = useRef({ brushRadius, eraserRadius })
  radii.current = { brushRadius, eraserRadius }
  useLayoutEffect(() => {
    const controller = attachDrawingCursor(element.current, store, () => radii.current)
    tracker.current = controller
    return () => { tracker.current = null; controller.stop() }
  }, [store])
  useLayoutEffect(() => { tracker.current?.refresh() }, [brushRadius, eraserRadius])
  return <span ref={element} className="drawing-cursor" aria-hidden="true">
    <i className="drawing-cursor-ring"/><i className="drawing-cursor-target"/>
    {glyphs.map(name => <i key={name} data-cursor-glyph={name}><Glyph name={name} size={16}/></i>)}
  </span>
}
