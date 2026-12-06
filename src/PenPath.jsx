import { uiText } from './i18n.mjs'
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { screenToWorld, worldToScreen } from '@canvas-harness/core'
import { addBoardObject, drawingColors } from './board-store.mjs'
import { constrainPenDirection, penPathHandle, penPathPlacement, penPathSvg } from './pen-path.mjs'
import { maxDrawingPoints } from './project.mjs'

const emptyDraft = { anchors: [], tail: null, finish: null, selected: -1, hover: null }
const canvasControl = 'button, summary, a, input, textarea, [contenteditable="true"], [data-board-control], [data-port]'
const anchorRadius = 8
const vector = (from, to) => ({ x: to.x - from.x, y: to.y - from.y })
const offset = (point, move) => ({ x: point.x + move.x, y: point.y + move.y })
const nonzero = point => point.x !== 0 || point.y !== 0

function nearestTarget(anchors, point, zoom) {
  let closest, distance = anchorRadius / zoom
  function consider(target, position, radius) {
    const next = Math.hypot(point.x - position.x, point.y - position.y)
    if (next <= radius / zoom && next < distance) { closest = target; distance = next }
  }
  for (const [index, anchor] of anchors.entries()) {
    consider({ index }, anchor, anchorRadius)
  }
  if (closest) return closest
  for (const [index, anchor] of anchors.entries()) {
    for (const side of ['in', 'out']) {
      const handle = penPathHandle(anchor, side)
      if (nonzero(handle)) consider({ index, side }, offset(anchor, handle), 7)
    }
  }
  return closest
}

const smoothAnchor = ({ x, y }, { x: dx, y: dy }) => ({ x, y, dx, dy })
const cornerAnchor = ({ x, y }) => ({ x, y, dx: 0, dy: 0 })

function withHandle(anchor, side, handle, separate, other = anchor) {
  if (!separate) return smoothAnchor(anchor, side === 'out' ? handle : { x: -handle.x, y: -handle.y })
  const outgoing = side === 'out' ? handle : penPathHandle(other, 'out')
  const incoming = side === 'in' ? handle : penPathHandle(other, 'in')
  return { ...smoothAnchor(anchor, outgoing), inDx: incoming.x, inDy: incoming.y }
}

export function attachPenPathInput(viewport, store, options, onPreview) {
  const host = viewport.querySelector('[data-canvas-host]')
  const window = viewport.ownerDocument.defaultView
  const life = new AbortController()
  const capture = { capture: true, signal: life.signal }
  let draft = emptyDraft, pointer = null

  function publish(next) {
    draft = next
    if (next.anchors.length) viewport.dataset.penDraft = 'true'
    else delete viewport.dataset.penDraft
    onPreview(next)
  }

  function available() {
    return options().active && viewport.dataset.hand !== 'true' && !viewport.dataset.eyedropper &&
      store.getInteractionState().mode !== 'editing'
  }

  function worldPoint(event) {
    const rect = host.getBoundingClientRect()
    return screenToWorld({ x: event.clientX - rect.left, y: event.clientY - rect.top }, store.getCamera())
  }

  function finishAt(target) {
    if (!target || target.side) return null
    if (target.index === 0 && draft.anchors.length >= 3) return 'closed'
    if (target.index === draft.anchors.length - 1 && draft.anchors.length >= 2) return 'open'
    return null
  }

  function release() {
    const current = pointer
    pointer = null
    if (current && host.hasPointerCapture?.(current.id)) host.releasePointerCapture(current.id)
    return current
  }

  function suspend() {
    const current = release()
    if (current || draft.tail || draft.hover) {
      publish({ ...(current?.before ?? draft), tail: null, finish: null, hover: null })
    }
  }

  function finish(closed) {
    const result = penPathPlacement(draft.anchors, closed)
    if (!result) return
    const { color, onUseColor, onNotice } = options()
    try { addBoardObject(store, result.position, { color, drawing: result.drawing, ports: [] }) }
    catch (error) { onNotice?.(error.message); return }
    publish(emptyDraft)
    onUseColor?.(color)
  }

  function start(event) {
    if (!available() || pointer || event.button !== 0 || event.isPrimary === false ||
        !host.contains(event.target) || event.target.closest?.(canvasControl)) return
    const raw = worldPoint(event)
    const { anchors } = draft
    const target = nearestTarget(anchors, raw, store.getCamera().z)
    const direct = event.ctrlKey || event.metaKey
    if ((direct && !anchors.length) || (event.altKey && !target)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    host.focus({ preventScroll: true })

    const completion = !event.altKey && !direct ? finishAt(target) : null
    const mode = target?.side ? 'handle' : event.altKey ? 'convert'
      : direct && !target ? 'accept' : completion === 'closed' ? 'close'
      : completion === 'open' ? 'last' : target ? 'move' : 'add'
    if (mode === 'add' && anchors.length >= maxDrawingPoints) {
      options().onNotice?.(uiText('路径锚点已达上限。请点击末端或按 Enter 完成。'))
      return
    }
    const index = target?.index ?? anchors.length
    const previous = anchors.at(-1)
    const position = mode === 'add' && event.shiftKey && previous
      ? offset(previous, constrainPenDirection(vector(previous, raw))) : raw
    const anchor = mode === 'add' ? cornerAnchor(position) : anchors[index]
    pointer = { id: event.pointerId, before: draft, mode, index, raw, anchor, side: target?.side,
      separate: event.altKey || anchor?.inDx !== undefined }
    host.setPointerCapture(event.pointerId)
    publish({ anchors: mode === 'add' ? [...anchors, anchor] : anchors,
      tail: mode === 'close' ? anchor : null, finish: mode === 'close' ? 'closed' : null,
      selected: anchor ? index : draft.selected, hover: target })
  }

  function updateAnchor(event) {
    const { mode, anchor, index, side } = pointer
    if (!anchor) return
    let delta = vector(pointer.raw, worldPoint(event))
    const moving = Math.hypot(delta.x, delta.y) * store.getCamera().z >= 3
    pointer.dragged ||= moving
    if (!pointer.dragged && mode !== 'convert') return
    let changed
    if (mode === 'move') {
      if (event.shiftKey) delta = constrainPenDirection(delta)
      changed = { ...anchor, ...offset(anchor, delta) }
    } else {
      if (mode === 'handle') delta = offset(penPathHandle(anchor, side), delta)
      if (event.shiftKey) delta = constrainPenDirection(delta)
      if (mode === 'handle') {
        if (event.altKey && !pointer.separate) pointer.other = draft.anchors[index]
        pointer.separate ||= event.altKey
        changed = withHandle(anchor, side, delta, pointer.separate, pointer.other)
      } else if (mode === 'convert') {
        const outgoing = moving ? delta : { x: 0, y: 0 }
        const extending = index > 0 && index === draft.anchors.length - 1
        changed = extending ? withHandle(anchor, 'out', outgoing, true) : smoothAnchor(anchor, outgoing)
      } else {
        if (event.altKey && !pointer.incoming) pointer.incoming = penPathHandle(draft.anchors[index], 'in')
        changed = smoothAnchor(anchor, delta)
        if (pointer.incoming) changed = { ...changed, inDx: pointer.incoming.x, inDy: pointer.incoming.y }
      }
    }
    const anchors = [...draft.anchors]
    anchors[index] = changed
    publish({ ...draft, anchors })
  }

  function move(event) {
    if (pointer?.id === event.pointerId) {
      event.stopImmediatePropagation()
      if (available()) updateAnchor(event)
      return
    }
    if (!available() || !draft.anchors.length || !host.contains(event.target) || event.target.closest?.(canvasControl)) return
    const raw = worldPoint(event)
    const target = nearestTarget(draft.anchors, raw, store.getCamera().z)
    const finish = !event.altKey && !event.ctrlKey && !event.metaKey ? finishAt(target) : null
    const previous = draft.anchors.at(-1)
    const tail = event.altKey || event.ctrlKey || event.metaKey || (target && !finish) ? null
      : event.shiftKey && !finish ? offset(previous, constrainPenDirection(vector(previous, raw))) : raw
    publish({ ...draft, tail, finish, hover: target })
  }

  function up(event) {
    if (!pointer || pointer.id !== event.pointerId) return
    event.preventDefault()
    event.stopImmediatePropagation()
    if (!available()) { suspend(); return }
    updateAnchor(event)
    const { mode, dragged } = release()
    if (mode === 'close') finish(true)
    else if ((mode === 'accept' || (mode === 'last' && !dragged)) && draft.anchors.length >= 2) finish(false)
  }

  function cancel(event) {
    if (pointer?.id === event.pointerId) suspend()
  }

  function contextMenu(event) {
    if (!available() || !draft.anchors.length || !host.contains(event.target) || event.target.closest?.(canvasControl)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    suspend()
    if (draft.anchors.length >= 2) finish(false)
  }

  function key(event) {
    if (!available() || !host.contains(event.target) || event.target.closest?.(canvasControl) ||
        event.isComposing || event.altKey || ((event.ctrlKey || event.metaKey) && event.key !== 'Enter') ||
        !draft.anchors.length ||
        !['Escape', 'Enter', 'Backspace', 'Delete'].includes(event.key)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    if (event.key === 'Escape') {
      release()
      publish(emptyDraft)
    } else if (event.key === 'Backspace' || event.key === 'Delete') {
      const current = release()
      if (current) publish({ ...current.before, tail: null, finish: null, hover: null })
      else {
        const remove = event.key === 'Delete' && draft.selected >= 0 ? draft.selected : draft.anchors.length - 1
        const anchors = draft.anchors.filter((_, index) => index !== remove)
        publish({ ...emptyDraft, anchors, selected: Math.min(remove, anchors.length - 1) })
      }
    } else if (!pointer) finish(false)
  }

  if (host) {
    viewport.addEventListener('pointerdown', start, capture)
    viewport.addEventListener('pointermove', move, capture)
    viewport.addEventListener('pointerup', up, capture)
    viewport.addEventListener('pointercancel', cancel, capture)
    viewport.addEventListener('lostpointercapture', cancel, capture)
    viewport.addEventListener('contextmenu', contextMenu, capture)
    viewport.addEventListener('pointerleave', () => { if (!pointer) suspend() }, capture)
    window.addEventListener('keydown', key, capture)
    window.addEventListener('blur', suspend, capture)
  }
  return { suspend, stop() { life.abort(); release(); delete viewport.dataset.penDraft } }
}

export function PenPath({ active, enabled = active, store, color, width = 2, onUseColor, onNotice }) {
  const overlay = useRef(null), input = useRef(null)
  const options = useRef({ active, color, onUseColor, onNotice })
  options.current = { active, color, onUseColor, onNotice }
  const [draft, setDraft] = useState(emptyDraft)
  const subscribe = useCallback(callback => enabled ? store.subscribe('camera', callback) : () => {}, [enabled, store])
  const readCamera = useCallback(() => store.getCamera(), [store])
  const camera = useSyncExternalStore(subscribe, readCamera, readCamera)

  useLayoutEffect(() => {
    setDraft(emptyDraft)
    if (!enabled) return
    const controller = attachPenPathInput(overlay.current.closest('.viewport'), store, () => options.current, setDraft)
    input.current = controller
    return () => { input.current = null; controller.stop() }
  }, [enabled, store])

  useLayoutEffect(() => { if (!active) input.current?.suspend() }, [active])

  const points = enabled ? draft.anchors.map(anchor => ({ ...worldToScreen(anchor, camera),
    dx: anchor.dx * camera.z, dy: anchor.dy * camera.z,
    ...(anchor.inDx === undefined ? {} : { inDx: anchor.inDx * camera.z, inDy: anchor.inDy * camera.z }),
  })) : []
  const tail = active && draft.tail ? { ...worldToScreen(draft.tail, camera), dx: 0, dy: 0 } : null
  const guides = !tail || draft.finish === 'open' ? points : [...points, draft.finish === 'closed' ? points[0] : tail]
  const stroke = drawingColors(color).strokeColor
  return <svg ref={overlay} aria-hidden="true" focusable="false" width="100%" height="100%"
    style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 2 }}>
    {points.length > 0 && <g strokeLinecap="round" strokeLinejoin="round">
      <path d={penPathSvg(points)} fill="none" stroke={stroke} strokeWidth={Math.max(1, width * camera.z)}/>
      {guides.length > points.length && <path d={penPathSvg(guides.slice(-2))} fill="none" stroke={stroke}
        strokeWidth={Math.max(1, width * camera.z)} strokeDasharray="4 4" opacity=".78"/>}
      {points.map((point, index) => {
        const { x, y } = point
        const selected = index === draft.selected
        const hovered = index === draft.hover?.index
        return <g key={index} stroke="var(--scan-color)" strokeWidth="1">
          {['in', 'out'].map(side => {
            const handle = penPathHandle(point, side)
            if (!nonzero(handle)) return null
            const endpoint = offset(point, handle)
            const focused = hovered && draft.hover.side === side
            return <g key={side} opacity={selected || hovered ? 1 : .55}>
              <path d={`M${x} ${y} L${endpoint.x} ${endpoint.y}`} opacity=".68"/>
              <circle cx={endpoint.x} cy={endpoint.y} r={focused ? 4 : 2.8}
                fill={focused ? 'var(--scan-color)' : 'var(--canvas)'}/>
            </g>
          })}
          <rect x={x-3} y={y-3} width="6" height="6" fill={selected ? 'var(--scan-color)' : 'var(--canvas)'}/>
          {active && hovered && !draft.hover.side && <circle cx={x} cy={y} r={draft.finish ? 7 : 5} fill="none"/>}
        </g>
      })}
    </g>}
  </svg>
}
