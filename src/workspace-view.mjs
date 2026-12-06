import { viewportBounds } from './canvas-projection.mjs'

export const structureZoom = 0.60
export const detailZoom = 1.12
export const placeholderZoom = 0.15

export function zoomTier(zoom) {
  if (zoom < structureZoom) return 'structure'
  return zoom < detailZoom ? 'relations' : 'detail'
}

export const tierNames = { structure: '结构', relations: '关系', detail: '细节' }

export function canvasHistoryControls(view, interaction) {
  const ready = interaction === 'idle' && !view.historyBusy && view.status !== 'conflict'
  return {
    canUndo: ready && (view.canvasPending || view.canvasHistory.canUndo),
    canRedo: ready && !view.canvasPending && view.canvasHistory.canRedo,
  }
}

const nonTextInputs = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'])

export function attachCanvasHistoryShortcuts(document, run) {
  function keyDown(event) {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || event.keyCode === 229) return
    const key = event.key.toLowerCase()
    const letter = /^[a-z]$/.test(key) ? key : event.code === 'KeyZ' ? 'z' : event.code === 'KeyY' ? 'y' : key
    if (letter !== 'z' && letter !== 'y') return
    const target = event.composedPath?.()[0] ?? event.target
    if (target?.isContentEditable || (!target?.readOnly && (target?.tagName === 'TEXTAREA' ||
        (target?.tagName === 'INPUT' && !nonTextInputs.has(target.type))))) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) run(letter === 'y' || event.shiftKey ? 'redo' : 'undo')
  }
  document.addEventListener('keydown', keyDown, true)
  return () => document.removeEventListener('keydown', keyDown, true)
}

export function viewBookmarkKey(projectId, scope) {
  // Keep existing keys for ordinary project and space IDs.
  if (projectId.includes(':') || scope === 'null' || scope?.includes(':')) {
    return 'workbench:view@2:' + JSON.stringify([projectId, scope])
  }
  return `workbench:view:${projectId}:${scope}`
}

export function nextAdjacentPosition(siblings, anchor, { width, height, gap }) {
  const x = anchor ? anchor.x + anchor.w + gap : siblings.reduce((right, item) => Math.max(right, item.x + item.w + gap), 0)
  let y = anchor?.y ?? 0
  const overlapping = siblings.filter(item => item.x < x + width + gap && item.x + item.w + gap > x)
    .sort((left, right) => left.y - right.y)
  for (const item of overlapping) {
    if (item.y >= y + height + gap) break
    y = Math.max(y, item.y + item.h + gap)
  }
  return { x, y }
}

export function fitCamera(nodes, area, minZoom, maxZoom) {
  let bounds
  for (const { x, y, w, h, angle = 0 } of nodes) {
    const halfWidth = (Math.abs(Math.cos(angle)) * w + Math.abs(Math.sin(angle)) * h) / 2
    const halfHeight = (Math.abs(Math.sin(angle)) * w + Math.abs(Math.cos(angle)) * h) / 2
    const cx = x + w / 2, cy = y + h / 2
    const rect = { left: cx - halfWidth, right: cx + halfWidth, top: cy - halfHeight, bottom: cy + halfHeight }
    bounds = bounds ? {
      left: Math.min(bounds.left, rect.left), right: Math.max(bounds.right, rect.right),
      top: Math.min(bounds.top, rect.top), bottom: Math.max(bounds.bottom, rect.bottom),
    } : rect
  }
  const { left, right, top, bottom } = bounds ?? { left: 0, right: 0, top: 0, bottom: 0 }
  const z = Math.max(minZoom, Math.min(maxZoom,
    area.width / Math.max(right - left, 1), area.height / Math.max(bottom - top, 1)))
  return {
    z,
    x: (left + right) / 2 - (area.x + area.width / 2) / z,
    y: (top + bottom) / 2 - (area.y + area.height / 2) / z,
  }
}

export function assertViewportSnapshot(session, store, snapshot) {
  const current = session.read()
  if (current.store !== store || current.world?.id !== snapshot.projectId ||
      current.world.revision !== snapshot.revision || current.scope !== snapshot.view.scope || session.hasUnsaved()) {
    throw Error('画布版本或空间已变化，请重新分享截图。')
  }
}

export async function captureViewportSnapshot(session, store, { width, height }, render) {
  const current = session.read()
  if (!current.world || current.store !== store) throw Error('画布已切换，请重新分享截图。')
  const camera = { ...store.getCamera() }
  const viewport = { width, height }
  const area = viewportBounds(camera, viewport)
  if (!area) throw Error('画布当前不可见。')
  const selection = [...store.getSelection().slice(0, 200)]
  const snapshot = { projectId: current.world.id, revision: current.world.revision,
    view: { scope: current.scope, camera, viewport, selection } }
  assertViewportSnapshot(session, store, snapshot)
  const data = await render(area, Math.min(900 / area.w, 660 / area.h))
  assertViewportSnapshot(session, store, snapshot)
  if (!data || data.length > 1_000_000) throw Error('截图超过共享大小上限，请缩小区域。')
  return { ...snapshot, mimeType: 'image/png', data }
}

export function spaceDirection(previous, current) {
  if (current.length > previous.length && previous.every((id, i) => current[i] === id)) return 'enter'
  if (previous.length > current.length && current.every((id, i) => previous[i] === id)) return 'exit'
  return 'switch'
}

export function inspectorMode(nodes, edges) {
  const count = nodes.length + edges.length
  if (count > 1) return 'selection'
  if (nodes.length) return 'node'
  return edges.length ? 'edge' : 'overview'
}

export function structureSelection(store, kind, stable, ids = store.getSelection()) {
  const nodes = ids.map(id => store.getNode(id)).filter(Boolean)
  store.batch(() => {
    for (const { id, data } of nodes) {
      const nextKind = kind === 'suggestion' || data.kind === 'suggestion' ? data.kind : kind ?? data.kind
      const next = { ...data, kind: nextKind, stable: stable ?? data.stable }
      if (next.kind === data.kind && next.stable === data.stable) continue
      store.updateNode(id, { data: next, ...(next.stable && !data.stable ? { h: 108 } : {}) })
    }
  })
}

export function alignSelection(store, mode = 'top') {
  const nodes = store.getSelection().map(id => store.getNode(id)).filter(Boolean)
  if (nodes.length < 2) return
  const bounds = n => {
    const cx=n.x+n.w/2, cy=n.y+n.h/2, c=Math.abs(Math.cos(n.angle)), s=Math.abs(Math.sin(n.angle))
    const w=c*n.w+s*n.h, h=s*n.w+c*n.h
    return { n, left:cx-w/2, right:cx+w/2, top:cy-h/2, bottom:cy+h/2, cx, cy, w, h }
  }
  const items=nodes.map(bounds)
  const horizontal=['left','right','center-x','distribute-x'].includes(mode)
  const lo=horizontal?'left':'top', hi=horizontal?'right':'bottom', mid=horizontal?'cx':'cy', size=horizontal?'w':'h', axis=horizontal?'x':'y'
  const min=Math.min(...items.map(n=>n[lo])), max=Math.max(...items.map(n=>n[hi]))
  const distribute=mode.startsWith('distribute-')
  if(distribute && items.length<3)return
  const gap=(max-min-items.reduce((sum,n)=>sum+n[size],0))/(items.length-1)
  let cursor=min
  store.batch(() => {
    for (const item of distribute ? items.sort((a,b)=>a[lo]-b[lo]) : items) {
      const delta=distribute ? cursor-item[lo]
        : mode===lo ? min-item[lo] : mode===hi ? max-item[hi] : (min+max)/2-item[mid]
      if(Math.abs(delta)>.0001)store.updateNode(item.n.id,{[axis]:item.n[axis]+delta})
      cursor+=item[size]+gap
    }
  })
}
