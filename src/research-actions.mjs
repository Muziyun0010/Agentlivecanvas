import { nodeAABB } from '@canvas-harness/core'
import { defaultPlacement, InputError, resolveObject } from './project.mjs'
import { portsOf } from './editor-model.mjs'
import { questionAssessment, sameIr, semanticRelationLabels } from './project-semantics.mjs'

export const objectDragType = 'application/x-workbench-objects'
export const layoutModes = Object.freeze({
  relation: '按关系布局',
  hierarchy: '按层级布局',
  workflow: '按流程布局',
})

export function readObjectDrag(data, projectId) {
  try {
    const payload = JSON.parse(data.getData(objectDragType))
    return payload.projectId === projectId && Array.isArray(payload.ids) && payload.ids.every(id=>typeof id==='string') ? payload.ids : []
  } catch { return [] }
}

export function transferDestinationProblem(objects, moving, destination, reuse = false) {
  if (destination === null) return null
  if (!objects.has(destination) || objects.get(destination).sourceId) return '请选择有效的目标空间。'
  for (let parent = destination; !reuse && parent !== null; parent = objects.get(parent).parentId) {
    if (moving.has(parent)) return '不能把空间移进自己的子空间。'
  }
  return null
}

export function transferObjects(world, ids, destination, reuse, point) {
  const selected = new Set(ids)
  const found = world.nodes.filter(node => selected.has(node.id) && (reuse || destination !== node.parentId))
  const objects = new Map(world.nodes.map(node => [node.id, node]))
  const placements = new Map(world.positions.map(position => [position.id, position]))
  if (!found.length) return null
  const moving = new Set(found.map(node => node.id))
  const problem = transferDestinationProblem(objects, moving, destination, reuse)
  if (problem) throw Error(problem)
  const completeGroups = new Set(found.flatMap(node => placements.get(node.id)?.groups ?? []))
  for (const position of world.positions) {
    if (!moving.has(position.id)) for (const group of position.groups ?? []) completeGroups.delete(group)
  }
  const groupIds = new Map()
  const groups = []
  for (const group of world.groups ?? []) {
    if (!completeGroups.has(group.id)) continue
    const id = reuse ? crypto.randomUUID() : group.id
    groupIds.set(group.id, id)
    groups.push(reuse ? { ...group, id, scope: destination } : { id, scope: destination })
  }
  const nodes = [], positions = []
  const origin = placements.get(found[0].id) ?? defaultPlacement
  const dx = point ? point.x - origin.x : reuse ? 24 : 0
  const dy = point ? point.y - origin.y : reuse ? 24 : 0
  for (const node of found) {
    const id = reuse ? crypto.randomUUID() : node.id
    nodes.push({ id, parentId: destination, ...(reuse ? { sourceId: node.sourceId ?? node.id } : {}) })
    const placement = placements.get(node.id) ?? defaultPlacement
    const membership = (placement.groups ?? []).filter(group => groupIds.has(group)).map(group => groupIds.get(group))
    const { x, y, w, h, angle, z } = placement
    positions.push({ id, x: x + dx, y: y + dy, w, h, angle, z, groups: membership })
  }
  const relations = []
  if (!reuse) for (const relation of world.relations) {
    const from = moving.has(relation.from), to = moving.has(relation.to)
    if (!from && !to) continue
    const fromScope = from ? destination : objects.get(relation.from).parentId
    const toScope = to ? destination : objects.get(relation.to).parentId
    if (fromScope !== toScope && !relation.crossSpace) relations.push({ id: relation.id, crossSpace: true })
    else if (from && to && (dx || dy) && relation.control?.length) {
      relations.push({ id: relation.id, control: relation.control.map(({ x, y }) => ({ x: x + dx, y: y + dy })) })
    }
  }
  return { nodes, positions, relations, ...(groups.length && { groups }) }
}

export function connectAcrossSpaces(world, from, to, meaning) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const source = nodes.get(from), target = nodes.get(to)
  if (!source || !target || source.parentId === target.parentId) throw Error('请选择另一个空间的现存对象。')
  return { relations: [createResearchRelation(resolveObject(source, nodes), resolveObject(target, nodes), meaning)] }
}

function createResearchRelation(source, target, meaning) {
  const fromPort = portsOf(source).find(port => port.direction === 'out')
  const toPort = portsOf(target).find(port => port.direction === 'in')
  if (!fromPort || !toPort) throw new InputError('连接的入口或出口已变化，请重新选择对象。')
  checkRelationMeaning(meaning, source, target)
  return { id: crypto.randomUUID(), from: source.id, to: target.id, fromPort: fromPort.id, toPort: toPort.id,
    ...(source.parentId !== target.parentId && { crossSpace: true }), ...(meaning && { meaning }) }
}

export function linkQuestionEvidence(world, evidenceAppearanceId, questionId, meaning, targetId = questionId) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const canonical = id => nodes.get(id)?.sourceId ?? id
  const evidence = nodes.get(canonical(evidenceAppearanceId))
  const question = nodes.get(canonical(questionId))
  const target = nodes.get(canonical(targetId))
  if (!evidence || (!['evidence', 'fact'].includes(evidence.kind) && !evidence.experimentRun)) throw new InputError('请使用当前项目中的证据。')
  if (question?.kind !== 'question') throw new InputError('请选择当前项目中的研究问题。')
  if (!target || (target.id !== question.id && !questionAssessment(world, question.id).candidates.some(link => link.sourceId === target.id))) {
    throw new InputError('请选择当前问题或仍关联的候选解释。')
  }
  if (meaning !== 'supports' && meaning !== 'contradicts') throw new InputError('请选择证据与问题的关系。')
  if (world.relations.some(relation => relation.meaning === meaning && canonical(relation.from) === evidence.id &&
    canonical(relation.to) === target.id)) return null
  return { relations: [createResearchRelation(evidence, target, meaning)] }
}

function checkRelationMeaning(meaning, source, target) {
  if (meaning == null) return
  if (!Object.hasOwn(semanticRelationLabels, meaning)) throw Error('请选择有效的关系语义。')
  if ((source.sourceId ?? source.id) === (target.sourceId ?? target.id)) {
    throw Error('请选择不同的原对象来建立语义关系。')
  }
}

export function changeRelationMeaning(world, expected, meaning) {
  const current = world.relations.find(row => row.id === expected.id)
  if (!current || current.from !== expected.from || current.to !== expected.to ||
      (current.meaning ?? null) !== (expected.meaning ?? null)) throw Error('连接已变化，请重新查看。')
  if ((current.meaning ?? null) === meaning) return null
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  checkRelationMeaning(meaning, nodes.get(current.from), nodes.get(current.to))
  return { relations: [{ id: current.id, meaning }] }
}

export function removeCrossSpaceRelation(world, expected) {
  const current = world.relations.find(row => row.id === expected.id)
  if (!sameIr(current, expected)) throw Error('连接已变化，请重新查看。')
  return { removeRelations: [expected.id] }
}

export function groupSelection(store) {
  const nodes = store.getSelection().map(id => store.getNode(id)).filter(Boolean)
  if (nodes.length < 2) return
  const id = crypto.randomUUID()
  const previous = new Set(nodes.flatMap(node => node.groups))
  store.batch(() => {
    store.upsertGroup({ id, name: '编组' })
    for (const node of nodes) store.updateNode(node.id, { groups: [id] })
    const used = new Set(store.getAllNodes().flatMap(node => node.groups))
    for (const old of previous) if (!used.has(old)) store.removeGroup(old)
  })
  return id
}

export function ungroupSelection(store) {
  const ids = new Set(store.getSelection().flatMap(id => store.getNode(id)?.groups ?? []))
  store.batch(() => {
    for (const node of store.getAllNodes()) {
      if (node.groups.some(id => ids.has(id))) store.updateNode(node.id, { groups: [] })
    }
    for (const id of ids) store.removeGroup(id)
  })
}

function connectedComponents(ids, edges) {
  const visited = new Set()
  const components = []
  for (const id of ids) {
    if (visited.has(id)) continue
    visited.add(id)
    const members = [id]
    for (const member of members) {
      for (const next of edges.get(member)) {
        if (visited.has(next)) continue
        visited.add(next)
        members.push(next)
      }
    }
    components.push(members)
  }
  return components
}

function reverseFinishOrder(ids, outgoing) {
  const seen = new Set()
  const finished = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    const path = [{ id, edges: outgoing.get(id).values() }]
    while (path.length) {
      const tail = path.at(-1)
      const { done, value } = tail.edges.next()
      if (done) {
        finished.push(path.pop().id)
      } else if (!seen.has(value)) {
        seen.add(value)
        path.push({ id: value, edges: outgoing.get(value).values() })
      }
    }
  }
  return finished.reverse()
}

function directedBands(ids, outgoing, incoming) {
  // A second traversal over reversed edges collapses each directed cycle into one rank.
  const components = connectedComponents(reverseFinishOrder(ids, outgoing), incoming)
  const componentOf = new Map()
  components.forEach((members, index) => {
    for (const id of members) componentOf.set(id, index)
  })
  const successors = components.map(() => new Set())
  const indegree = components.map(() => 0)
  for (const [id, targets] of outgoing) {
    const from = componentOf.get(id)
    for (const target of targets) {
      const to = componentOf.get(target)
      if (from === to || successors[from].has(to)) continue
      successors[from].add(to)
      indegree[to] += 1
    }
  }

  const levels = components.map(() => 0)
  const ready = [...indegree.keys()].filter(index => indegree[index] === 0)
  for (const from of ready) {
    for (const to of successors[from]) {
      levels[to] = Math.max(levels[to], levels[from] + 1)
      indegree[to] -= 1
      if (indegree[to] === 0) ready.push(to)
    }
  }
  const bands = []
  for (const id of ids) (bands[levels[componentOf.get(id)]] ??= []).push(id)
  return bands
}

function relationshipBands(ids, outgoing) {
  const readingIndex = new Map(ids.map((id, index) => [id, index]))
  return connectedComponents(ids, outgoing).map(members => {
    members.sort((a, b) => readingIndex.get(a) - readingIndex.get(b))
    const columns = Math.ceil(Math.sqrt(members.length))
    const rows = []
    for (let start = 0; start < members.length; start += columns) rows.push(members.slice(start, start + columns))
    return rows
  })
}

const nodeGap = 38
const levelGap = 96

function placeBands(store, bands, entries, left, top, vertical, gap) {
  let primary = vertical ? top : left
  for (const band of bands) {
    let secondary = vertical ? left : top
    let extent = 0
    for (const id of band) {
      const { node, bounds } = entries.get(id)
      const dx = (vertical ? secondary : primary) - bounds.x
      const dy = (vertical ? primary : secondary) - bounds.y
      if (Math.abs(dx) > 1e-8 || Math.abs(dy) > 1e-8) store.updateNode(id, { x: node.x + dx, y: node.y + dy })
      secondary += (vertical ? bounds.w : bounds.h) + nodeGap
      extent = Math.max(extent, vertical ? bounds.h : bounds.w)
    }
    primary += extent + gap
  }
  return primary - gap
}

export function layoutSelection(store, mode) {
  const arrangement = mode ?? 'workflow'
  if (!Object.hasOwn(layoutModes, arrangement)) throw new RangeError('未知的画布布局方式。')
  const selected = store.getSelection().map(id => store.getNode(id)).filter(Boolean)
  if (selected.length < 2) return
  const relation = arrangement === 'relation'
  const hierarchy = arrangement === 'hierarchy'
  const entries = selected.map(node => ({ node, bounds: nodeAABB(node) }))
  const byId = new Map(entries.map(row => [row.node.id, row]))
  entries.sort((a, b) => {
    // Keep visually aligned rotated nodes in reading order despite floating point round-off.
    const horizontal = Math.round(a.bounds.x * 1e6) - Math.round(b.bounds.x * 1e6)
    const vertical = Math.round(a.bounds.y * 1e6) - Math.round(b.bounds.y * 1e6)
    return (hierarchy ? horizontal || vertical : vertical || horizontal) || a.node.id.localeCompare(b.node.id)
  })
  const ids = entries.map(({ node }) => node.id)
  const outgoing = new Map(ids.map(id => [id, new Set()]))
  const incoming = new Map(ids.map(id => [id, new Set()]))
  for (const { source, target, data } of store.getAllEdges()) {
    let from = source.nodeId, to = target.nodeId
    if (!byId.has(from) || !byId.has(to) || from === to) continue
    if (hierarchy) {
      if (!Object.hasOwn(semanticRelationLabels, data?.meaning)) continue
      if (data.meaning === 'dependsOn') [from, to] = [to, from]
    } else if (!relation) {
      // Old callers treated an omitted direction as forward. Explicit workflow follows visible arrows.
      if (data?.direction !== 'forward' && !(mode === undefined && data?.direction === undefined)) continue
    }
    outgoing.get(from).add(to)
    if (relation) outgoing.get(to).add(from)
    else incoming.get(to).add(from)
  }
  const sections = relation ? relationshipBands(ids, outgoing) : [directedBands(ids, outgoing, incoming)]
  const left = entries.reduce((min, { bounds }) => Math.min(min, bounds.x), Infinity)
  let top = entries.reduce((min, { bounds }) => Math.min(min, bounds.y), Infinity)
  store.batch(() => {
    for (const bands of sections) {
      top = placeBands(store, bands, byId, left, top, relation || hierarchy, relation ? nodeGap : levelGap) + levelGap
    }
  })
}
