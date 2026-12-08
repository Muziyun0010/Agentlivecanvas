import { applyProjectPatch, defaultPlacement, InputError, resolveObject, titleOf } from './src/project.mjs'
import { groupBounds, scopeData } from './src/canvas-projection.mjs'
import { describeChanges } from './server-project-history.mjs'
import { recordedGraphMatches } from './server-proposal-renewal.mjs'

const collections = ['nodes', 'positions', 'relations', 'groups']
const nodeLimit = 14
const relationLimit = 24
const groupLimit = 8
const byId = rows => new Map(rows.map(row => [row.id, row]))
const subjectKey = (collection, id) => `${collection}:${id}`

function recordedSubjects(proposal, changes) {
  const subjects = new Map()
  for (const change of changes) {
    const collection = change.collection === 'positions' ? 'nodes' : change.collection
    const key = subjectKey(collection, change.id)
    if (!subjects.has(key) || change.collection !== 'positions') subjects.set(key, {
      collection, id: change.id, operation: change.operation, title: change.title,
    })
  }
  for (const view of proposal.affectedViews ?? []) {
    const key = subjectKey('nodes', view.id)
    if (!subjects.has(key)) subjects.set(key, { collection: 'nodes', id: view.id, operation: 'update' })
  }
  return subjects
}

function projectGraph(world) {
  return { id: world.id, title: world.title, ...Object.fromEntries(collections.map(key => [key, world[key] ?? []])) }
}

function indexCanvas(world, subjects) {
  const nodes = byId(world.nodes)
  const relations = byId(world.relations)
  const positions = byId(world.positions)
  const groups = byId(world.groups ?? [])
  const groupMembers = new Map()
  for (const position of world.positions) {
    for (const group of position.groups ?? []) {
      if (!groupMembers.has(group)) groupMembers.set(group, [])
      groupMembers.get(group).push(position.id)
    }
  }

  const operation = (collection, id) => subjects.get(subjectKey(collection, id))?.operation
  const placement = id => {
    const { x, y, w, h, angle, z } = { ...defaultPlacement, ...positions.get(id) }
    return { x, y, w, h, angle, z }
  }
  const canvasNode = node => {
    const { id, parentId, sourceId } = node
    const object = resolveObject(node, nodes)
    const collapsed = positions.get(id)?.groups?.some(group => groups.get(group)?.collapsed)
    return { id, parentId, sourceId, title: titleOf(object).slice(0, 160), kind: object.kind, color: object.color, ports: object.ports,
      shared: Boolean(sourceId), drawing: object.drawing?.type, operation: operation('nodes', id), position: placement(id),
      ...(collapsed && { hidden: true }) }
  }
  const canvasRelation = relation => ({ ...relation,
    label: (relation.label ?? '').slice(0, 160), operation: operation('relations', relation.id) })
  const canvasGroup = (group, chosen = []) => {
    const members = groupMembers.get(group.id) ?? []
    const chosenIds = new Set(chosen)
    const memberIds = [...members.filter(id => chosenIds.has(id)), ...members.filter(id => !chosenIds.has(id))].slice(0, nodeLimit)
    return { id: group.id, scope: group.scope, title: group.name || '编组', color: group.color,
      collapsed: Boolean(group.collapsed), memberIds, memberCount: members.length,
      bounds: groupBounds(members.map(placement), group.collapsed),
      operation: operation('groups', group.id) }
  }

  function focus({ collection, id }) {
    if (collection === 'nodes' && nodes.has(id)) return canvasNode(nodes.get(id))
    if (collection === 'relations' && relations.has(id)) {
      const relation = relations.get(id)
      return { ...canvasRelation(relation), endpoints: [nodes.get(relation.from), nodes.get(relation.to)].map(canvasNode) }
    }
    if (collection === 'groups' && groups.has(id)) return canvasGroup(groups.get(id))
  }

  function region(scope, anchors, subject) {
    if (scope !== null && !nodes.has(scope)) return
    const data = scopeData(world, scope)
    const anchorsHere = anchors.filter(anchor => anchor.parentId === scope)
    const preferred = new Set(anchorsHere.map(node => node.id))
    const related = new Set()
    for (const relation of data.relations) {
      if (preferred.has(relation.from)) related.add(relation.to)
      if (preferred.has(relation.to)) related.add(relation.from)
    }
    const distance = ({ x, y, w, h }) => anchorsHere.reduce((nearest, { position: center }) => Math.min(nearest,
      Math.hypot(x + w / 2 - center.x - center.w / 2, y + h / 2 - center.y - center.h / 2)), Infinity)
    const orderedNodes = data.nodes.map(canvasNode).map(node => ({ node, distance: distance(node.position) }))
      .sort((a, b) => Number(preferred.has(b.node.id)) - Number(preferred.has(a.node.id)) ||
        Number(related.has(b.node.id)) - Number(related.has(a.node.id)) ||
        a.distance - b.distance || a.node.id.localeCompare(b.node.id))
    const localNodes = orderedNodes.slice(0, nodeLimit).map(({ node }) => node)
    const ids = new Set(localNodes.map(node => node.id))
    const localRelations = data.relations.filter(edge => ids.has(edge.from) && ids.has(edge.to))
      .sort((a, b) => Number(b.id === subject.id) - Number(a.id === subject.id) ||
        Number(Boolean(operation('relations', b.id))) - Number(Boolean(operation('relations', a.id))) || a.id.localeCompare(b.id))
    const localGroups = data.groups.filter(group => group.id === (subject.collection === 'groups' && subject.id) ||
      groupMembers.get(group.id)?.some(id => ids.has(id)))
      .sort((a, b) => Number(b.id === subject.id) - Number(a.id === subject.id) || a.id.localeCompare(b.id))
    return { scope, spaceTitle: scope === null ? '根空间' : titleOf(nodes.get(scope)).slice(0, 160), nodes: localNodes,
      relations: localRelations.slice(0, relationLimit).map(canvasRelation),
      groups: localGroups.slice(0, groupLimit).map(group => canvasGroup(group, ids)),
      omitted: { nodes: data.nodes.length - localNodes.length, relations: data.relations.length - Math.min(localRelations.length, relationLimit),
        groups: data.groups.length - Math.min(localGroups.length, groupLimit) } }
  }

  const memberAnchors = group => group.memberIds.map(id => nodes.get(id)).filter(Boolean).map(canvasNode)
  return { focus, region, memberAnchors }
}

function footprint(index, focus, subject) {
  if (!focus) return { scopes: [], anchors: [] }
  if (subject.collection === 'groups') return { scopes: [focus.scope], anchors: index.memberAnchors(focus) }
  const anchors = subject.collection === 'relations' ? focus.endpoints : [focus]
  return { anchors, scopes: anchors.map(node => node.parentId) }
}

function replay(proposal, current, readHistorical) {
  const { basedOnRevision: basisRevision } = proposal
  const currentRevision = current.revision
  const stale = basisRevision !== currentRevision
  const state = { basisRevision, currentRevision, stale }
  const changes = proposal.changes.filter(change => collections.includes(change.collection))
  if (!changes.length) return { ...state, status: 'empty', changes }
  const basis = stale ? readHistorical(basisRevision) : current
  if (!basis || basis.id !== current.id || basis.revision !== basisRevision || proposal.patch?.revision !== basisRevision) {
    return { ...state, status: 'unavailable', changes, reason: 'missing-basis' }
  }
  const unavailable = { ...state, status: 'unavailable', changes, reason: 'proposal-cannot-be-replayed' }
  let proposed
  try {
    proposed = applyProjectPatch(basis, proposal.patch, { judgmentActor: proposal.actor, workerWriteback: Boolean(proposal.workerResult) })
  } catch (error) {
    if (error instanceof InputError) return unavailable
    throw error
  }
  // Validate older proposals against what was reviewed when they were recorded.
  const actual = describeChanges(projectGraph(basis), projectGraph(proposed))
  if (!recordedGraphMatches(changes,actual)) return {...unavailable,basis,proposed,changes:actual,status:'historical'}

  return { ...state, status: 'ready', basis, proposed, changes }
}

export function candidateProjection(proposal, current, readHistorical) {
  const { basis, proposed, changes, ...state } = replay(proposal, current, readHistorical)
  if (!basis) {
    // Even when a historical snapshot is missing or cannot be replayed by
    // today's schema, the authored draft can still be inspected. It is not a
    // validated patch and must never be accepted directly.
    if(!changes.length||!proposal.patch)return state
    const prior=readHistorical(proposal.basedOnRevision)
    const before={},after={}
    const visible=[]
    for(const key of collections) {
      before[key]=[];after[key]=[]
      const originals=byId(prior?.[key]??[]),live=byId(current[key]??[]),authored=byId(proposal.patch[key]??[])
      for(const change of changes.filter(c=>c.collection===key)) {
        const old=live.get(change.id)??originals.get(change.id),entry=authored.get(change.id)
        if(!old&&!entry)continue
        if(old)before[key].push(old)
        if(change.operation!=='remove'&&entry)after[key].push({...old,...entry,
          ...(key==='nodes'&&!old&&{parentId:entry.parentId??change.space??null}),
          ...(key==='positions'&&live.has(change.id)&&change.operation==='add'&&live.get(change.id))})
        else if(change.operation!=='remove'&&old)after[key].push(old)
        visible.push({...change,operation:change.operation==='add'&&live.has(change.id)?'update':change.operation})
      }
    }
    if(!visible.length)return {...state,changes}
    return {...state,status:'historical',changes:visible,before,after,affectedViews:proposal.affectedViews??[]}
  }
  const rows = new Set(changes.map(({ collection, id }) => subjectKey(collection, id)))
  const overlay = world => Object.fromEntries(collections.map(key =>
    [key, (world[key] ?? []).filter(row => rows.has(subjectKey(key, row.id)))]))
  return { ...state, changes:changes.map(({diff,...change})=>change), before: overlay(basis), after: overlay(proposed), affectedViews: proposal.affectedViews ?? [] }
}

export function proposalStructure(proposal, current, { collection, subjectId }, readHistorical) {
  const { basis, proposed, changes, ...state } = replay(proposal, current, readHistorical)
  const subjects = recordedSubjects(proposal, changes)
  const subject = collection === undefined ? subjects.values().next().value : subjects.get(subjectKey(collection, subjectId))
  if (collection !== undefined && !subject) return null
  if (!subject) return { ...state, status: 'empty' }
  if (!basis) return { ...state, subject }
  const unavailable = { ...state, status: 'unavailable', subject, reason: 'proposal-cannot-be-replayed' }
  const left = indexCanvas(basis, subjects), right = indexCanvas(proposed, subjects)
  const before = left.focus(subject), after = right.focus(subject)
  if (!before && !after) return unavailable
  const original = footprint(left, before, subject), next = footprint(right, after, subject)
  const side = (index, focus, own, other) => {
    const scopes = new Set([...own.scopes, ...other.scopes])
    return { focus, regions: [...scopes].map(scope => index.region(scope, [...own.anchors, ...other.anchors], subject)).filter(Boolean) }
  }
  return { ...state, status: 'ready', subject: { ...subject, title: after?.title || before?.title || after?.label || before?.label || subject.title },
    before: side(left, before, original, next), after: side(right, after, next, original) }
}
