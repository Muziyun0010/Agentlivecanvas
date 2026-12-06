import { DEFAULT_MINIMAP_MAX_NODES, drawInkDraft, drawInkNode, drawWithNodeTransform,
  inflateRect, nodeAABB, unionRects, worldViewportFromCamera } from '@canvas-harness/core'
import { filledRegionType, paintFilledRegion } from './drawing-fill.mjs'
import { paintPenPath } from './pen-path.mjs'

const previewModes = new Set(['dragging', 'resizing', 'creating-shape', 'creating-ink', 'erasing-ink'])

function previewKey(state) {
  if (state.mode === 'erasing-ink') {
    const replacements = state.draftEraser?.replacements
    return replacements?.size ? replacements : null
  }
  return previewModes.has(state.mode) ? state : null
}

function inkBounds(ink) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const segment of ink.segments) {
    for (const { x, y } of segment) {
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x)
      bottom = Math.max(bottom, y)
    }
  }
  return Number.isFinite(left) ? inflateRect({ x: left, y: top, w: right - left, h: bottom - top }, ink.size) : null
}

function sceneFor(store) {
  const interaction = store.getInteractionState()
  const { mode, dragDelta, dragOriginals, draftInk, draftEraser, resizeDraft, createDraftRect, createDraftColor } = interaction
  const originals = mode === 'dragging' ? new Map(dragOriginals.map(node => [node.id, node])) : null
  const replacements = mode === 'erasing-ink' ? draftEraser?.replacements : null
  const nodes = store.getAllNodes().filter(node => !node.hidden).flatMap(node => {
    const original = originals?.get(node.id)
    if (original) return [{ ...node, x: original.x + dragDelta.x, y: original.y + dragDelta.y }]
    if (mode === 'resizing' && resizeDraft && node.id === dragOriginals[0]?.id) return [{ ...node, ...resizeDraft }]
    return replacements?.get(node.id) ?? [node]
  })
  const shape = mode === 'creating-shape' ? createDraftRect : null
  const ink = mode === 'creating-ink' ? draftInk : null
  const bounds = unionRects([...nodes.map(nodeAABB), shape, ink && inkBounds(ink)].filter(Boolean))
  return { nodes, bounds, shape, ink, createDraftColor }
}

function mapGeometry(bounds, width, height) {
  if (!bounds || !width || !height) return null
  const pad = Math.max(bounds.w, bounds.h, 1) * .05
  const scale = Math.min(width / (bounds.w + 2 * pad), height / (bounds.h + 2 * pad))
  return { scale, x: width / 2 - (bounds.x + bounds.w / 2) * scale,
    y: height / 2 - (bounds.y + bounds.h / 2) * scale }
}

function paintScene(ctx, scene, geometry, accent) {
  const { scale, x, y } = geometry
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(scale, scale)
  ctx.lineWidth = 1 / scale
  for (const node of [...scene.nodes].sort((a, b) => a.z - b.z || a.id.localeCompare(b.id))) {
    if (node.type === 'ink') {
      drawWithNodeTransform(ctx, node, () => drawInkNode(ctx, node))
      continue
    }
    drawWithNodeTransform(ctx, node, () => {
      if (node.type === filledRegionType) {
        paintFilledRegion(ctx, node)
        return
      }
      if (node.type === 'path') {
        paintPenPath(ctx, node)
        return
      }
      ctx.strokeStyle = node.style?.strokeColor || '#94a3b8'
      const fill = node.data?.drawing?.fill
      ctx.fillStyle = fill || node.data?.color || '#94a3b8'
      const width = Math.max(node.w, 1 / scale), height = Math.max(node.h, 1 / scale)
      if (node.type === 'ellipse') {
        ctx.beginPath()
        ctx.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, 2 * Math.PI)
        if (fill) ctx.fill()
        ctx.stroke()
      } else if (node.type === 'frame' || node.type === 'rect') {
        if (fill) ctx.fillRect(0, 0, width, height)
        ctx.strokeRect(0, 0, width, height)
      } else ctx.fillRect(0, 0, width, height)
    })
  }
  if (scene.shape) {
    ctx.strokeStyle = scene.createDraftColor ?? accent
    const { x, y, w, h } = scene.shape
    ctx.strokeRect(x, y, w, h)
  }
  if (scene.ink) {
    const { segments, size, color, opacity, options } = scene.ink
    for (const segment of segments) drawInkDraft(ctx, segment, size, color, opacity, options)
  }
  ctx.restore()
}

export function attachBoardMinimap(canvas, host, store, accent) {
  const ctx = canvas.getContext('2d')
  const cache = canvas.ownerDocument.createElement('canvas')
  const cached = cache.getContext('2d')
  if (!ctx || !cached) return () => {}
  const win = canvas.ownerDocument.defaultView
  const events = new AbortController()
  const { signal } = events
  let frame = null, rebuild = true, geometry, pointer = null

  function repaint() {
    frame = null
    const { clientWidth: width, clientHeight: height } = canvas
    if (!width || !height) return
    const dpr = win.devicePixelRatio || 1
    const pixelsWide = Math.ceil(width * dpr), pixelsHigh = Math.ceil(height * dpr)
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh || cache.width !== pixelsWide || cache.height !== pixelsHigh) {
      canvas.width = cache.width = pixelsWide
      canvas.height = cache.height = pixelsHigh
      rebuild = true
    }
    if (rebuild) {
      const overCapacity = store.getNodeCount() > DEFAULT_MINIMAP_MAX_NODES
      canvas.toggleAttribute('data-over-capacity', overCapacity)
      const scene = overCapacity ? null : sceneFor(store)
      geometry = mapGeometry(scene?.bounds, width, height)
      cached.setTransform(dpr, 0, 0, dpr, 0, 0)
      cached.clearRect(0, 0, width, height)
      if (geometry) paintScene(cached, scene, geometry, accent)
      rebuild = false
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(cache, 0, 0, width, height)
    if (geometry) {
      const visible = worldViewportFromCamera(store.getCamera(), host.clientWidth, host.clientHeight)
      const { scale, x, y } = geometry
      ctx.strokeStyle = accent
      ctx.lineWidth = 1.5
      ctx.strokeRect(x + visible.x * scale, y + visible.y * scale, visible.w * scale, visible.h * scale)
    }
  }

  const schedule = () => { if (frame === null) frame = win.requestAnimationFrame(repaint) }
  const updateScene = () => { rebuild = true; schedule() }
  let draftKey = previewKey(store.getInteractionState())
  const unsubscribe = [store.subscribe('change', updateScene), store.subscribe('camera', schedule),
    store.subscribe('interaction', state => {
      const next = previewKey(state)
      if (next !== draftKey) updateScene()
      draftKey = next
    })]
  const resize = new win.ResizeObserver(schedule)
  resize.observe(host)
  resize.observe(canvas)
  win.addEventListener('resize', schedule, { signal })

  function move(event) {
    if (!geometry || pointer !== event.pointerId) return
    const rect = canvas.getBoundingClientRect()
    const { z } = store.getCamera()
    const w = host.clientWidth / z, h = host.clientHeight / z
    const worldX = (event.clientX - rect.left - geometry.x) / geometry.scale
    const worldY = (event.clientY - rect.top - geometry.y) / geometry.scale
    store.setCamera({ x: worldX - w / 2, y: worldY - h / 2 })
  }
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pointer !== null || !geometry) return
    pointer = event.pointerId
    canvas.setPointerCapture(pointer)
    move(event)
  }, { signal })
  canvas.addEventListener('pointermove', move, { signal })
  function finish(event) {
    if (event.pointerId !== pointer) return
    pointer = null
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(type, finish, { signal })
  schedule()
  return () => {
    if (frame !== null) win.cancelAnimationFrame(frame)
    if (pointer !== null && canvas.hasPointerCapture(pointer)) canvas.releasePointerCapture(pointer)
    events.abort()
    resize.disconnect()
    unsubscribe.forEach(off => off())
  }
}
