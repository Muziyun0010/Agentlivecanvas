import { drawingColors, relationStyle } from './board-store.mjs'
import { arrangePorts, directions, newPort, portsOf } from './editor-model.mjs'
import { InputError } from './project.mjs'

export function objectRemovalProblem(id, { childCounts, reusableCounts, nodes } = {}, removing) {
  if (childCounts?.get(id)) return '该节点包含子空间，请先处理内部对象。'
  if (reusableCounts?.get(id) && (!removing || nodes.some(node => node.sourceId === id && !removing.has(node.id)))) {
    return '原对象仍在其他位置使用，请先处理复用视图。'
  }
  return ''
}

export function removeObjects(store, ids, options = {}) {
  const removing = new Set(ids)
  for (const id of removing) {
    const problem = objectRemovalProblem(id, options, removing)
    if (problem) {
      options.onNotice?.(problem)
      return false
    }
  }
  store.batch(() => {
    for (const id of ids) if (store.getEdge(id)) store.removeEdge(id)
    for (const id of ids) if (store.getNode(id)) store.removeNode(id)
  })
  store.setSelection(store.getSelection().filter(id => store.getNode(id) || store.getEdge(id)))
  return true
}

export function clearEdgeLabel(store, id) {
  if (store.getEdge(id)?.content) store.updateEdge(id, { content: '' })
}

export function setObjectColor(store, ids, color) {
  store.batch(() => {
    for (const id of ids) {
      const node = store.getNode(id), edge = store.getEdge(id)
      if (node && (node.data.color ?? null) !== color)
        store.updateNode(id, { data: { ...node.data, color },
          ...(node.data.drawing && { style: { ...node.style, ...drawingColors(color) } }) })
      if (edge && (edge.data?.color ?? null) !== color)
        store.updateEdge(id, { data: { ...edge.data, color }, style: { ...edge.style, ...relationStyle(color, edge.data?.direction) } })
    }
  })
}

export function portEdges(world, appearanceId, portId) {
  const appearance = world.nodes.find(node => node.id === appearanceId)
  if (!appearance) return []
  const canonical = appearance.sourceId ?? appearance.id
  const instances = new Set(world.nodes.filter(node => node.id === canonical || node.sourceId === canonical).map(node => node.id))
  return world.relations.filter(({ from, fromPort, to, toPort }) =>
    (instances.has(from) && (fromPort ?? 'out') === portId) ||
    (instances.has(to) && (toPort ?? 'in') === portId))
}

export function portEditPatch(world, appearanceId, action) {
  const appearance = world.nodes.find(node => node.id === appearanceId)
  const node = appearance?.sourceId ? world.nodes.find(row => row.id === appearance.sourceId) : appearance
  if (!node || node.drawing) throw new InputError('该节点已移除或不支持连接端口。')
  const ports = portsOf(node)
  let next, removeRelations
  if (action.type === 'add') {
    if (!Object.hasOwn(directions, action.direction)) throw new InputError('请选择入口或出口。')
    if (ports.length >= 64) throw new InputError('单个节点最多 64 个端口。')
    const port = newPort(node, action.direction)
    next = arrangePorts([...ports, port], port.side)
  } else if (action.type === 'arrange') {
    next = arrangePorts(ports)
  } else {
    const port = ports.find(row => row.id === action.portId)
    if (!port) throw new InputError('端口已删除，请重新选择。')
    if (action.type === 'remove') {
      removeRelations = portEdges(world, appearanceId, port.id).map(relation => relation.id)
      const confirmed = new Set(action.connectedIds ?? [])
      if (confirmed.size !== removeRelations.length || removeRelations.some(id => !confirmed.has(id))) {
        throw new InputError('端口的连线已变化，请查看当前连线后重试。')
      }
      next = arrangePorts(ports.filter(row => row.id !== port.id), port.side)
    } else if (action.type === 'update') {
      const { name = port.name, side = port.side, offset = port.offset } = action.changes
      next = ports.map(row => row === port ? { ...port, name, side, offset } : row)
      if (side !== port.side) next = arrangePorts(next, [port.side, side])
    } else throw new InputError('未知的端口操作。')
  }
  if (JSON.stringify(next) === JSON.stringify(ports)) return null
  return { nodes: [{ id: node.id, ports: next }], ...(removeRelations?.length && { removeRelations }) }
}

export function detachSuggestionCopy(node) {
  if (node?.data?.kind !== 'suggestion' && !node?.data?.suggestion) return node
  const data = { ...node.data, kind: 'note', format: 'plain' }
  delete data.suggestion
  delete data.sourceId
  return { ...node, data }
}

export function duplicateObjects(store, ids = store.getSelection()) {
  const copies = new Map()
  const edges = store.getAllEdges().filter(e => ids.includes(e.source.nodeId) && ids.includes(e.target.nodeId))
  store.batch(() => {
    for (const id of ids) {
      const node = store.getNode(id)
      if (!node) continue
      const next = 'n-' + crypto.randomUUID()
      copies.set(id, next)
      const copy = detachSuggestionCopy(structuredClone(node))
      delete copy.data.sourceId
      store.addNode({ ...copy, groups: [], id: next, x: node.x + 32, y: node.y + 32 })
    }
    for (const edge of edges) {
      const copy = structuredClone(edge)
      store.addEdge({ ...copy, id: 'e-' + crypto.randomUUID(),
        source: { ...copy.source, nodeId: copies.get(edge.source.nodeId) },
        target: { ...copy.target, nodeId: copies.get(edge.target.nodeId) },
        ...(copy.control ? { control: copy.control.map(p => ({x:p.x+32,y:p.y+32})) } : {}) })
    }
  })
  if (copies.size) store.setSelection([...copies.values()])
}
