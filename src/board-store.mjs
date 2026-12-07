import { asEdgeId, asNodeId, createCanvasStore, defineNode } from '@canvas-harness/core'
import { defaultPlacement, objectFields } from './project.mjs'
import { scopeData } from './canvas-projection.mjs'
import { placeholderZoom, structureZoom, zoomTier } from './workspace-view.mjs'
import { fonts, noteLayout, palette } from './theme.mjs'
import { defaultPorts, localPort, notePalette, portById, portIdFor } from './editor-model.mjs'
import { visualContour, surfaceState } from './node-fluid.mjs'
import { transformBubbleCanvas } from './silverwolf/bubble-surface.js'
import { cornerRadius } from './liquid-contour.mjs'
import { paintNodePrism } from './prism.mjs'
import { projectAttention } from './project-attention.mjs'
import { containsFilledRegion, filledRegionType, paintFilledRegion } from './drawing-fill.mjs'
import { hitPenPath, paintPenPath } from './pen-path.mjs'
import { kinds, titleOf, attentionLabels } from './ui-labels.mjs'
import { uiText } from './i18n.mjs'

export const accent = palette.accent
export const canvasBackground = { color: 'transparent', pattern: 'none' }
export const noteType = 'research-note'
export const noteStyle = { autoFit: false, fontFamily: 'sans-serif', textAlign: 'left', textColor: palette.ink, backgroundColor: palette.surface }
const canvasContours = new WeakMap()

function canvasContour(contour) {
  if (typeof Path2D === 'undefined') return null
  let path = canvasContours.get(contour)
  if (!path) {
    path = new Path2D(contour.path)
    canvasContours.set(contour, path)
  }
  return path
}

export const noteAttentionColor = '#f0c58c'
export function noteAttention(node) {
  const entry = node.data?.attention
  return entry && entry.id === (node.data?.sourceId ?? node.id) && Object.hasOwn(attentionLabels, entry.reason)
    ? entry.reason : undefined
}

export const noteUsesCompactLayout = node => node.data?.stable && node.h <= 116
export const noteIsFolded = node => noteUsesCompactLayout(node) && !noteAttention(node)
const compactReviewLayout = { ...noteLayout, top: 9, bottom: 8, gap: 4 }
export const noteFrameLayout = node => noteUsesCompactLayout(node) && noteAttention(node) ? compactReviewLayout : noteLayout

// The footer is a single row. If it cannot fit with the title (and at least
// one line of visible body when applicable), place the entire row outside.
export function noteFooterOutside(node, titleHeight, requiredWidth = 0, hasVisibleBody = false) {
  const { top, bottom, metaLine, footLine, inset, gap, bodyLine } = noteFrameLayout(node)
  const minimumHeight = top + bottom + metaLine + titleHeight + footLine + gap * 3 +
    (hasVisibleBody ? bodyLine : 0)
  return node.h < minimumHeight || requiredWidth > Math.max(0, node.w - inset * 2) + 1
}

function drawBody(ctx, body, x, y, width, height, layout) {
  const lastY = height - layout.bottom - layout.footLine - layout.gap - layout.bodyLine / 2
  for (const paragraph of body.split('\n')) {
    let line = ''
    for (const char of paragraph) {
      if (line && ctx.measureText(line + char).width > width) {
        ctx.fillText(line, x, y)
        y += layout.bodyLine
        line = ''
      }
      if (y > lastY) return
      line += char
    }
    if (y > lastY) return
    ctx.fillText(line, x, y)
    y += layout.bodyLine
  }
}

function ellipsize(ctx, text, width) {
  let visible = ''
  for (const char of text) {
    const next = visible + char
    if (ctx.measureText(next).width > width) {
      const chars = Array.from(visible)
      while (chars.length && ctx.measureText(chars.join('') + '…').width > width) chars.pop()
      return chars.join('') + '…'
    }
    visible = next
  }
  return visible
}

function titleLines(ctx,text,width,count) {
  if(count===1||ctx.measureText(text).width<=width)return [ellipsize(ctx,text,width)]
  const chars=Array.from(text)
  let first=''
  while(chars.length&&ctx.measureText(first+chars[0]).width<=width)first+=chars.shift()
  if(!first)return [ellipsize(ctx,text,width)]
  return [first,ellipsize(ctx,chars.join(''),width)]
}

function researchNote(view) {
  return defineNode({
    type: noteType,
    view,
    renderCanvas(ctx, node, env) {
      const kind = node.data?.kind ?? 'note'
      const colors = notePalette(kind, node.data?.color)
      const tier = zoomTier(env.zoom)
      const layout = noteFrameLayout(node)
      const { radius, inset, top, gap, meta, metaLine, title, titleLine, body, bodyLine } = layout
      const path=canvasContour(visualContour(env.fluidStore,node))
      const selected=env.isSelected||env.fluidStore?.getSelection().includes(node.id)
      const state=surfaceState(env.fluidStore,node)
      const focus=selected ? .96 : 0
      if (!path) {
        ctx.beginPath()
        ctx.roundRect(0, 0, node.w, node.h, cornerRadius(node.w,node.h,radius))
      }
      paintNodePrism(ctx,node.w,node.h,path,colors,{focus,surface:state})
      ctx.save()
      if(path)ctx.clip(path);else ctx.clip()
      transformBubbleCanvas(ctx, node.w, node.h, state?.pose)
      const maxWidth = Math.max(1, node.w - inset * 2)
      const text = node.content ?? ''
      ctx.textBaseline = 'middle'
      ctx.fillStyle = colors.cardAccent
      ctx.font = `600 ${meta}px ${fonts.sans}`
      const metaY = top + metaLine / 2
      const marker = kind === 'suggestion' ? 12 : 0
      const attention = noteAttention(node)
      if (marker) {
        ctx.strokeStyle = colors.cardAccent
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(inset + 2, metaY - 3)
        ctx.lineTo(inset + 5, metaY)
        ctx.lineTo(inset + 2, metaY + 3)
        ctx.stroke()
      }
      const kindLabel = kinds[kind]
      ctx.fillText(kindLabel + (!attention && node.data?.stable ? uiText(' · 已稳定') : ''), inset + marker, metaY, Math.max(1, maxWidth - marker))
      if (attention) {
        const statusX = inset + marker + ctx.measureText(kindLabel + ' · ').width
        const room = inset + maxWidth - statusX
        ctx.fillStyle = colors.dark ? noteAttentionColor : '#7c4106'
        if (room > 0) ctx.fillText(ellipsize(ctx, attentionLabels[attention], room), statusX, metaY, room)
      }
      ctx.fillStyle = colors.ink
      ctx.font = `650 ${title}px ${kind === 'ir' ? fonts.mono : fonts.sans}`
      const headings=titleLines(ctx,titleOf({text}),maxWidth,node.h>=150&&!noteIsFolded(node)?2:1)
      headings.forEach((line,i)=>ctx.fillText(line,inset,top+metaLine+gap+titleLine*(i+.5),maxWidth))
      if (tier !== 'structure' && !noteIsFolded(node)) {
        ctx.fillStyle = colors.muted
        ctx.font = `${body}px ${fonts.sans}`
        drawBody(ctx, text.trim().split('\n').slice(1).join('\n'), inset,
          top + metaLine + titleLine*headings.length + gap * 2 + bodyLine / 2, maxWidth, node.h, layout)
      }
      ctx.restore()
    },
    lod: { minZoomForReact: structureZoom, minZoomForPlaceholder: placeholderZoom },
  })
}

export { scopeData }

// Both the DOM handles and the scene use these local coordinates.
export function portEnd(node, outgoing, id) {
  const direction = outgoing ? 'out' : 'in'
  const port = portById(node, direction, id)
  if (!port) throw Error('端口不存在')
  return { nodeId: node.id, localOffset: localPort(node, port) }
}

export function relationStyle(color, direction) {
  // Direction remains part of the relation data, not a visible arrowhead.
  return { strokeColor: color ?? palette.edge, strokeWidth: 1.6, targetArrowhead: 'none',
    sourceArrowhead: 'none', fontFamily: 'sans-serif', fontSize: 'S',
    textColor: palette.secondary, labelBackground: 'none' }
}

export function relationShape(id, source, target, label, data = {}, control) {
  return { id, source: portEnd(source, true, data.fromPort), target: portEnd(target, false, data.toPort),
    pathStyle: data.path ?? 'bezier', groups: [], z: 0, content: label, control,
    data, style: relationStyle(data.color, data.direction) }
}

export function addRelation(store, from, to, label = '', id = asEdgeId(crypto.randomUUID()), data = {}) {
  store.addEdge(relationShape(id, store.getNode(from), store.getNode(to), label, data))
  return id
}

export function addNote(store, x, y) {
  return addBoardObject(store, { x, y }, { format: 'markdown' })
}

const dataFields = objectFields.filter(key => key !== 'text')
const relationFields = ['fromPort', 'toPort', 'color', 'crossSpace', 'direction', 'path', 'meaning', 'line']
const pick = (value, keys) => Object.fromEntries(keys.flatMap(key => value?.[key] === undefined ? [] : [[key, value[key]]]))

export function drawingColors(color) {
  const ink = color ?? palette.ink
  return { strokeColor: ink, textColor: ink }
}

function drawingStyle(data) {
  return { ...drawingColors(data.color), backgroundColor: data.drawing.fill ?? 'transparent' }
}

export function setDrawingFill(store, node, color) {
  const data = node.type === filledRegionType ? { ...node.data, color } :
    { ...node.data, drawing: { ...node.data.drawing, fill: color } }
  if (data.color === node.data.color && data.drawing.fill === node.data.drawing.fill) return false
  store.updateNode(node.id, { data, style: { ...node.style, ...drawingStyle(data) } })
  return true
}

function boardShape(record, position = {}, reason) {
  const data = pick(record, [...dataFields, 'sourceId'])
  if (reason && !data.drawing) data.attention = { id: data.sourceId ?? record.id, reason }
  if (data.drawing?.type === 'ink') data.ink = data.drawing
  const type = data.drawing?.type ?? noteType
  const style = type === noteType ? noteStyle : { autoFit: false, ...drawingStyle(data),
    strokeWidth: 2, textAlign: 'left' }
  return { ...defaultPlacement, groups: [], ...position, id: record.id, type, content: record.text,
    data, style }
}

export function addBoardObject(store, position, data = {}, text = '') {
  const id = asNodeId(crypto.randomUUID())
  const shape = boardShape({ kind: 'note', stable: false, ...data, id, text }, position)
  if (position.z === undefined) delete shape.z
  store.addNode(shape)
  return id
}

export function inkBoardNode({ id, geometry, color }) {
  const { x, y, w, h, ink } = geometry
  if (ink.points.length > 12000) return null
  const node = boardShape({ id, kind: 'note', stable: false, text: '', ports: [], drawing: ink, color }, { x, y, w, h })
  delete node.z
  return node
}

function applyProjection(store, ops) {
  if (ops.length) store.applyBatch({ id: store.generateId(), clientId: store.clientId,
    ts: Date.now(), origin: 'remote', ops })
}

// A clock tick or receipt can change the display while a local canvas edit is pending.
// Update only this projection field and leave the editable node and history intact.
export function applyBoardAttention(store, records) {
  const ops = []
  for (const node of store.getAllNodes()) {
    if (node.type !== noteType) continue
    const id = node.data.sourceId ?? node.id
    const reason = records.get(id)?.reason
    if (reason === noteAttention(node) && (reason || !node.data.attention)) continue
    const data = { ...node.data }
    if (reason) data.attention = { id, reason }
    else delete data.attention
    ops.push({ type: 'node.update', id: node.id, patch: { data }, prev: { data: node.data } })
  }
  applyProjection(store, ops)
}

export function reconcileBoard(store, world, scope) {
  const data = scopeData(world, scope)
  const { records } = projectAttention(world)
  const positions = new Map(data.positions.map(p => [p.id, p]))
  const desired = new Map(data.nodes.map(n => [n.id, boardShape(n, positions.get(n.id), records.get(n.sourceId ?? n.id)?.reason)]))
  const edges = new Map(data.relations.map(r => [r.id,
    relationShape(r.id, desired.get(r.from), desired.get(r.to), r.label, pick(r, relationFields), r.control ?? undefined)]))
  const ops = []
  const groups = new Map(data.groups.map(({ scope, ...group }) => [group.id, group]))
  for (const group of store.getAllGroups()) if (!groups.has(group.id)) ops.push({ type: 'group.remove', group })
  for (const group of groups.values()) {
    const prev = store.getGroup(group.id)
    if (JSON.stringify(group) !== JSON.stringify(prev)) ops.push({ type: 'group.upsert', group, prev })
  }
  for (const edge of store.getAllEdges()) if (!edges.has(edge.id)) ops.push({ type: 'edge.remove', edge })
  for (const node of store.getAllNodes()) if (!desired.has(node.id)) ops.push({ type: 'node.remove', node })
  function upsert(type, next, current, keys) {
    if (!current) { ops.push({ type: type + '.add', [type]: next }); return }
    const patch = {}, prev = {}
    for (const key of keys) {
      if (JSON.stringify(next[key]) === JSON.stringify(current[key])) continue
      patch[key] = next[key]
      prev[key] = current[key]
    }
    if (Object.keys(patch).length) ops.push({ type: type + '.update', id: next.id, patch, prev })
  }
  for (const node of desired.values()) upsert('node', node, store.getNode(node.id), ['type', 'content', 'data', 'groups', 'style', ...Object.keys(defaultPlacement)])
  for (const edge of edges.values()) upsert('edge', edge, store.getEdge(edge.id), ['source', 'target', 'content', 'data', 'style', 'pathStyle', 'control'])
  applyProjection(store, ops)
  const selection = store.getSelection()
  const kept = selection.filter(id => desired.has(id) || edges.has(id))
  if (kept.length !== selection.length) store.setSelection(kept)
  return ops
}

export function makeBoard(world, scope, camera, noteView) {
  const store = createCanvasStore({ nodeTypes: [researchNote(noteView), defineNode({
    type: filledRegionType, renderCanvas: paintFilledRegion, drawPlaceholder: paintFilledRegion,
    hitTest: containsFilledRegion,
  }), defineNode({
    type: 'path', renderCanvas: paintPenPath, drawPlaceholder: paintPenPath,
    hitTest: (node, point) => hitPenPath(node.data.drawing, { x: 0, y: 0, w: node.w, h: node.h }, point),
  })] })
  reconcileBoard(store, world, scope)
  store.subscribe('change', batch => {
    if (batch.ops.some(op => op.type.endsWith('.remove'))) {
      const ids = store.getSelection()
      const kept = ids.filter(id => store.getNode(id) || store.getEdge(id))
      if (kept.length !== ids.length) store.setSelection(kept)
    }
    if (batch.origin === 'remote') return
    const edges = new Set()
    const sharedChanges = new Map()
    for (const op of batch.ops) {
      if (op.type === 'node.update' && ('w' in op.patch || 'h' in op.patch || 'data' in op.patch)) {
        for (const id of store.getIncidentEdges(op.id)) edges.add(id)
      }
      if (op.type === 'node.update' && ('content' in op.patch || 'data' in op.patch)) {
        const node = store.getNode(op.id)
        if (node) sharedChanges.set(node.data?.sourceId ?? node.id, node)
      }
    }
    const ops = []
    if (sharedChanges.size) for (const node of store.getAllNodes()) {
      const updated = sharedChanges.get(node.data?.sourceId ?? node.id)
      if (!updated || updated.id === node.id) continue
      const data = { ...updated.data }
      if (node.data?.sourceId) data.sourceId = node.data.sourceId
      else delete data.sourceId
      const patch = { content: updated.content, data, ...(data.drawing && { style: { ...node.style, ...drawingStyle(data) } }) }
      const prev = { content: node.content, data: node.data, ...(data.drawing && { style: node.style }) }
      if (JSON.stringify(patch) === JSON.stringify(prev)) continue
      for (const id of store.getIncidentEdges(node.id)) edges.add(id)
      ops.push({ type: 'node.update', id: node.id, prev, patch })
    }
    applyProjection(store, ops.splice(0))
    for (const id of edges) {
      const e = store.getEdge(id)
      if (!e) continue
      const a = store.getNode(e.source.nodeId), b = store.getNode(e.target.nodeId)
      const from = portIdFor(e, 'out'), to = portIdFor(e, 'in')
      if (!a || !b || !portById(a, 'out', from) || !portById(b, 'in', to)) continue
      const source = portEnd(a, true, from), target = portEnd(b, false, to)
      if (JSON.stringify(source) === JSON.stringify(e.source) && JSON.stringify(target) === JSON.stringify(e.target)) continue
      ops.push({ type: 'edge.update', id, prev: { source: e.source, target: e.target },
        patch: { source, target } })
    }
    applyProjection(store, ops)
  })
  if (camera) store.setCamera(camera)
  return store
}

function changedEntries(current, committed) {
  const previous = new Map(committed.map(entry => [entry.id, entry]))
  return current.filter(entry => {
    const old = previous.get(entry.id)
    return !old || Object.keys(entry).some(key => JSON.stringify(old[key]) !== JSON.stringify(entry[key]))
  })
}

function removedIds(current, committed) {
  const ids = new Set(current.map(entry => entry.id))
  return committed.filter(entry => !ids.has(entry.id)).map(entry => entry.id)
}

export function boardPatch(world, scope, store) {
  const base = scopeData(world, scope)
  const committedNodes = new Map(base.nodes.map(n => [n.id,n]))
  const committedEdges = new Map(base.relations.map(e => [e.id,e]))
  const shapes = store.getAllNodes()
  const shared = new Map()
  for (const { id, content, data } of shapes) {
    const old = committedNodes.get(id)
    const sourceId = data?.sourceId
    if (!old && sourceId) {
      shared.set(id, { id, sourceId, parentId: scope })
      continue
    }
    const record = { text: content ?? '', kind: 'note', stable: false, ...pick(data, dataFields) }
    if (old?.ports !== undefined && record.ports === undefined) record.ports = defaultPorts
    if (old?.color !== undefined && record.color === undefined) record.color = null
    if (old?.tags !== undefined && record.tags === undefined) record.tags = []
    const changes = Object.fromEntries(Object.entries(record).filter(([key, value]) => JSON.stringify(old?.[key]) !== JSON.stringify(value)))
    if (!old) changes.parentId = scope
    const target = sourceId ?? id
    if (Object.keys(changes).length) shared.set(target, { id: target, ...shared.get(target), ...changes })
  }
  const oldPositions = new Map(base.positions.map(p => [p.id, p]))
  const positions = shapes.map(({ id, x, y, w, h, angle, z, groups }) => ({ id, x, y, w, h, angle, z,
    ...(groups.length || oldPositions.get(id)?.groups !== undefined ? { groups } : {}) }))
  const relations = store.getAllEdges().map(({ id, source, target, content, data, control }) => {
    const old = committedEdges.get(id)
    return { id, from: source.nodeId, to: target.nodeId, label: content ?? '',
      ...(data?.fromPort === undefined && old?.fromPort === undefined ? {} : { fromPort: data?.fromPort ?? 'out' }),
      ...(data?.toPort === undefined && old?.toPort === undefined ? {} : { toPort: data?.toPort ?? 'in' }),
      ...(data?.color === undefined && old?.color === undefined ? {} : { color: data?.color ?? null }),
      ...(control === undefined && old?.control === undefined ? {} : { control: control ?? null }),
      ...pick(data, relationFields.slice(3)) }
  })
  const groups = store.getAllGroups().map(group => ({ ...group, scope }))
  const patch = {
    nodes: [...shared.values()],
    positions: changedEntries(positions, base.positions),
    relations: changedEntries(relations, base.relations),
    removeNodes: removedIds(shapes, base.nodes),
    removeRelations: removedIds(relations, base.relations),
  }
  const changedGroups = changedEntries(groups, base.groups)
  const removedGroups = removedIds(groups, base.groups)
  if (changedGroups.length) patch.groups = changedGroups
  if (removedGroups.length) patch.removeGroups = removedGroups
  return Object.values(patch).some(entries => entries.length) ? patch : null
}
