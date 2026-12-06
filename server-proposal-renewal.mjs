import { isDeepStrictEqual as equal } from 'node:util'
import { applyProjectPatch, InputError, objectFields, resolveObject } from './src/project.mjs'
import { portById } from './src/editor-model.mjs'
import { describeChanges } from './server-project-history.mjs'

const collections = ['nodes', 'positions', 'relations', 'groups']
const removals = { nodes: 'removeNodes', relations: 'removeRelations', groups: 'removeGroups' }
const allowed = new Set(['revision', ...collections, ...Object.values(removals)])
const nodeIdentity = ['parentId', 'sourceId', 'kind']
const materialFields = ['text', 'format', 'drawing', 'media', 'sources', 'stable', 'semantic', 'experiment', 'experimentRun']
const keyOf = ({ collection, id }) => `${collection}:${id}`

export function canRenewProposal(proposal) {
  const patch = proposal?.patch
  return Boolean(patch && typeof patch === 'object' && !Array.isArray(patch) &&
    proposal.experimentRun === undefined && proposal.workerResult === undefined && proposal.managementReview === undefined &&
    Array.isArray(proposal.changes) && Object.keys(patch).every(key => allowed.has(key)))
}

function graph(world) {
  return Object.fromEntries(collections.map(collection => [collection, world[collection] ?? []]))
}

function indexed(world) {
  return Object.fromEntries(collections.map(collection => [collection, new Map((world[collection] ?? []).map(row => [row.id, row]))]))
}

function fieldDelta(before, after) {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])]
    .filter(key => key !== 'id' && !equal(before?.[key], after?.[key]))
}

function issue(collection, id, reason, fields, row) {
  const title = row?.text?.split('\n', 1)[0] || row?.label || row?.name
  return { collection, id, reason, ...(fields?.length && { fields }), ...(title && { title: title.slice(0, 120) }) }
}

function compare(basis, intended, current) {
  const target = Object.fromEntries(collections.map(collection => [collection, new Map(current[collection])]))
  const writes = [], conflicts = []
  for (const collection of collections) {
    for (const id of new Set([...basis[collection].keys(), ...intended[collection].keys()])) {
      const before = basis[collection].get(id), after = intended[collection].get(id), live = current[collection].get(id)
      if (equal(before, after) || equal(after, live)) continue
      if (!before || !after) {
        if (!equal(before, live)) {
          conflicts.push(issue(collection, id, before ? 'delete-overlap' : 'id-in-use', fieldDelta(before ?? after, live), live))
        } else {
          if (after) target[collection].set(id, after)
          else target[collection].delete(id)
          writes.push({ collection, id, before, after, fields: fieldDelta(before, after), entry: after })
        }
        continue
      }
      if (!live) {
        conflicts.push(issue(collection, id, 'row-removed', undefined, before))
        continue
      }
      const fields = fieldDelta(before, after).filter(key => !equal(after[key], live[key]))
      const overlap = fields.filter(key => !equal(before[key], live[key]))
      if (overlap.length) {
        conflicts.push(issue(collection, id, 'changed-field', overlap, live))
      } else if (fields.length) {
        const entry = { id, ...Object.fromEntries(fields.map(key => [key, after[key]])) }
        target[collection].set(id, { ...live, ...entry })
        writes.push({ collection, id, before, after, fields, entry })
      }
    }
  }
  return { target, writes, conflicts }
}

function selectedPort(nodes, relation, field) {
  const node = resolveObject(nodes.get(relation[field]), nodes)
  return node && portById(node, field === 'from' ? 'out' : 'in', relation[field + 'Port'])
}

function anchorIssues(intended, target, writes) {
  const issues = new Map()
  function add(collection, id, reason, fields, row) {
    const next = issue(collection, id, reason, fields, row)
    const prior = issues.get(keyOf(next))
    if (prior?.fields && next.fields) next.fields = [...new Set([...prior.fields, ...next.fields])]
    issues.set(keyOf(next), next)
  }
  function anchor(collection, id, fields) {
    if (!id) return
    const expected = intended[collection].get(id), actual = target[collection].get(id)
    if (expected && !actual) add(collection, id, 'dependency-missing', undefined, expected)
    if (!expected || !actual) return
    const drift = fields.filter(field => !equal(expected[field], actual[field]))
    if (drift.length) add(collection, id, 'dependency-changed', drift, actual)
  }
  const checkedViews = new Set()
  function view(id) {
    for (let expected = intended.nodes.get(id); expected && !checkedViews.has(expected.id);
      expected = intended.nodes.get(expected.parentId)) {
      checkedViews.add(expected.id)
      anchor('nodes', expected.id, nodeIdentity)
      anchor('nodes', expected.sourceId, nodeIdentity)
    }
  }
  function materialView(id) {
    const expected = intended.nodes.get(id)
    if (!expected) {
      const added = target.nodes.get(id)
      if (added) add('nodes', id, 'dependency-changed', undefined, added)
      return
    }
    view(id)
    anchor('nodes', expected.sourceId ?? id, materialFields)
  }

  const changedCanonical = new Set()
  const changedGroups = new Set()
  const removedNodes = new Set()
  for (const { collection, id, before, after, fields } of writes) {
    if (collection === 'groups' && (!before || !after || fields.includes('scope') || fields.includes('collapsed'))) changedGroups.add(id)
    if (collection === 'nodes' && !after) removedNodes.add(id)
    if (!after) continue
    if (collection === 'nodes' || collection === 'positions') view(id)
    if (collection === 'nodes' && !after.sourceId && fields.some(field => objectFields.includes(field))) changedCanonical.add(id)
    if (collection === 'nodes' && fields.some(field => materialFields.includes(field))) {
      for (const source of after.sources ?? []) materialView(source.objectId)
    }
    if (collection === 'positions') {
      anchor('positions', id, ['groups'])
      for (const group of after.groups ?? []) anchor('groups', group, ['scope', 'collapsed'])
    }
    if (collection === 'groups') view(after.scope)
    if (collection === 'relations') {
      anchor('relations', id, ['from', 'to', 'fromPort', 'toPort', 'crossSpace', 'meaning'])
      for (const field of ['from', 'to']) {
        if (after.meaning) materialView(after[field])
        else view(after[field])
        const merged = target.relations.get(id)
        // Compare the actual port, including the canonical port behind a reused view.
        if (!equal(selectedPort(intended.nodes, after, field), selectedPort(target.nodes, merged, field))) {
          add('relations', id, 'dependency-changed', [field + 'Port'], merged)
        }
      }
    }
  }
  for (const node of target.nodes.values()) {
    if (changedCanonical.has(node.sourceId)) {
      const projected = intended.nodes.get(node.id)
      if (!projected || projected.sourceId !== node.sourceId || projected.parentId !== node.parentId) {
        add('nodes', node.id, 'dependency-changed', ['parentId', 'sourceId'], node)
      }
    }
    for (const field of ['parentId', 'sourceId']) {
      if (node[field] && !target.nodes.has(node[field])) add('nodes', node.id, 'dependency-missing', [field], node)
    }
    if (removedNodes.size && node.sources?.some(source => removedNodes.has(source.objectId) &&
      !intended.nodes.get(node.id)?.sources?.some(previous => previous.id === source.id && previous.objectId === source.objectId))) {
      add('nodes', node.id, 'unreviewed-cascade', ['sources'], node)
    }
  }
  if (changedGroups.size) {
    for (const [id, position] of target.positions) {
      const expected = intended.positions.get(id)?.groups ?? []
      const actual = position.groups ?? []
      if ([...changedGroups].some(group => expected.includes(group) !== actual.includes(group))) {
        add('positions', id, 'dependency-changed', ['groups'], target.nodes.get(id))
      }
    }
  }
  // Missing dependents caused by a proposed removal are normally repaired by
  // the patch applicator. Here they would erase collateral absent from the review.
  for (const group of target.groups.values()) {
    if (group.scope && !target.nodes.has(group.scope)) add('groups', group.id, 'unreviewed-cascade', ['scope'], group)
  }
  for (const relation of target.relations.values()) {
    const { id, from, to, crossSpace } = relation
    const first = target.nodes.get(from), second = target.nodes.get(to)
    if (!first || !second) add('relations', id, 'unreviewed-cascade', [!first && 'from', !second && 'to'].filter(Boolean), relation)
    else if (!crossSpace && first.parentId !== second.parentId) add('relations', id, 'dependency-changed', ['crossSpace'], relation)
    else for (const field of ['from', 'to']) {
      if (!selectedPort(target.nodes, relation, field)) add('relations', id, 'dependency-changed', [field + 'Port'], relation)
    }
  }
  for (const [id, position] of target.positions) {
    if (!target.nodes.has(id)) add('positions', id, 'unreviewed-cascade', undefined, intended.nodes.get(id))
    else if (position.groups?.some(group => target.groups.get(group)?.scope !== target.nodes.get(id).parentId)) {
      add('positions', id, 'dependency-changed', ['groups'], target.nodes.get(id))
    }
  }
  return [...issues.values()]
}

function patchFor(writes, revision) {
  const patch = { revision }
  for (const { collection, id, entry } of writes) {
    if (entry) (patch[collection] ??= []).push(entry)
    else if (removals[collection]) (patch[removals[collection]] ??= []).push(id)
  }
  return JSON.parse(JSON.stringify(patch))
}

export function planProposalRenewal(proposal, basis, current) {
  const basisRevision = proposal?.basedOnRevision, currentRevision = current.revision
  const state = { basisRevision, currentRevision }
  if (!canRenewProposal(proposal)) return { ...state, status: 'unavailable', reason: 'unsupported-proposal' }
  if (basisRevision === currentRevision) return { ...state, status: 'current' }
  if (!basis || basis.id !== current.id || basis.revision !== basisRevision || proposal.patch.revision !== basisRevision) {
    return { ...state, status: 'unavailable', reason: 'missing-basis' }
  }
  const unreplayable = { ...state, status: 'unavailable', reason: 'proposal-cannot-be-replayed' }
  let proposed
  try { proposed = applyProjectPatch(basis, proposal.patch, { judgmentActor: proposal.actor }) }
  catch (error) { if (error instanceof InputError) return unreplayable; throw error }
  const expectedChanges = new Map(proposal.changes.filter(change => collections.includes(change.collection)).map(change => [keyOf(change), change]))
  const replayedChanges = describeChanges(graph(basis), graph(proposed)).map(change => [keyOf(change), JSON.parse(JSON.stringify(change))])
  if (!equal(expectedChanges, new Map(replayedChanges))) return unreplayable

  const prior = indexed(basis), intended = indexed(proposed), latest = indexed(current)
  const { target, writes, conflicts } = compare(prior, intended, latest)
  if (conflicts.length) return { ...state, status: 'conflict', conflicts }
  if (!writes.length) return { ...state, status: 'redundant' }
  const dependencies = anchorIssues(intended, target, writes)
  if (dependencies.length) return { ...state, status: 'conflict', conflicts: dependencies }

  const patch = patchFor(writes, currentRevision)
  let next
  try { next = applyProjectPatch(current, patch, { judgmentActor: proposal.actor }) }
  catch (error) {
    if (!(error instanceof InputError)) throw error
    return { ...state, status: 'conflict', conflicts: writes.map(({ collection, id, fields, after }) =>
      issue(collection, id, 'combined-patch-invalid', fields, after)) }
  }
  const expected = Object.fromEntries(collections.map(collection => [collection, [...target[collection].values()]]))
  const collateral = describeChanges(expected, graph(next))
  if (collateral.length) return { ...state, status: 'conflict', conflicts: collateral.map(({ collection, id, fields }) =>
    issue(collection, id, 'unreviewed-cascade', fields, target[collection].get(id))) }
  return { ...state, status: 'ready', patch, changes: describeChanges(current, next) }
}
