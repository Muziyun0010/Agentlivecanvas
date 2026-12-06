import { isDeepStrictEqual } from 'node:util'
import { InputError } from './src/project.mjs'
import { describeChanges, restoreSelection, selectedIds } from './server-project-history.mjs'

export function forkSelection(source, input) {
  const selected = selectedIds(input.objectIds)
  if (!selected.length) throw new InputError('请选择要复制的研究对象。')
  const entities = new Map(source.nodes.map(node => [node.id, node]))
  const children = new Map()
  for (const node of entities.values()) {
    const siblings = children.get(node.parentId) ?? []
    siblings.push(node.id)
    children.set(node.parentId, siblings)
  }
  if (selected.some(id => !entities.has(id))) throw new InputError('所选对象已变更，请刷新项目。')
  const included = new Set(selected)
  const include = id => { if (id && !included.has(id)) included.add(id) }
  for (const id of included) {
    for (const child of children.get(id) ?? []) include(child)
  }
  for (const id of included) {
    const { parentId, sourceId } = entities.get(id)
    include(parentId)
    include(sourceId)
  }
  const positions = source.positions.filter(position => included.has(position.id))
  const groupIds = new Set(positions.flatMap(position => position.groups ?? []))
  const verificationReviews = source.verificationReviews?.filter(review => included.has(review.id))
  return {
    schemaVersion: source.schemaVersion,
    outline: source.outline,
    nodes: source.nodes.filter(node => included.has(node.id)),
    positions,
    relations: source.relations.filter(relation => included.has(relation.from) && included.has(relation.to)),
    groups: (source.groups ?? []).filter(group => groupIds.has(group.id)),
    ...(verificationReviews?.length && { verificationReviews }),
    messages: [],
  }
}

const editable = ['nodes', 'positions', 'relations', 'groups']
const selectionCollections = {
  objectIds: ['nodes', 'positions'],
  relationIds: ['relations'],
  groupIds: ['groups'],
}

function indexed(project) {
  return Object.fromEntries(editable.map(key => [key, new Map((project[key] ?? []).map(row => [row.id, row]))]))
}

function withFields(row, source, fields) {
  const next = { ...row }
  for (const field of fields) {
    if (Object.hasOwn(source, field)) next[field] = source[field]
    else delete next[field]
  }
  return next
}

function applyAccepted(rows, id, accepted, source) {
  if (accepted === null) {
    if (source) rows.set(id, source)
    else rows.delete(id)
  } else {
    rows.set(id, withFields(rows.get(id), source, accepted))
  }
}

function adoptedDefinitionIds(accepted) {
  // A run can be accepted separately. Only a model definition joins the experiment lineages.
  return accepted.filter(({ collection, fields }) => collection === 'nodes' &&
    (fields === null || fields.includes('experiment'))).map(({ id }) => id)
}

function collectExperimentAdoptions(result, ids, nodes) {
  for (const id of ids) {
    const node = nodes.get(id)
    if (node?.experiment && !node.sourceId) result.add(id)
  }
}

export function branchExperimentAdoptions(receipts, readBranch) {
  const adoptions = new Set()
  for (const { accepted, branchRevision } of receipts) {
    const ids = adoptedDefinitionIds(accepted).filter(id => !adoptions.has(id))
    if (!ids.length) continue
    const nodes = new Map(readBranch(branchRevision).nodes.map(node => [node.id, node]))
    collectExperimentAdoptions(adoptions, ids, nodes)
  }
  return adoptions
}

export function branchMergeBases(originalBase, branchBase, receipts, readSnapshots) {
  const original = indexed(originalBase)
  const forked = indexed(branchBase)
  const mergedIds = Object.fromEntries(editable.map(key => [key, new Set()]))
  const experimentAdoptions = new Set()
  for (const receipt of receipts) {
    const { original: originalSnapshot, branch: branchSnapshot } = readSnapshots(receipt)
    const originalRows = indexed(originalSnapshot)
    const branchRows = indexed(branchSnapshot)
    collectExperimentAdoptions(experimentAdoptions, adoptedDefinitionIds(receipt.accepted), branchRows.nodes)
    for (const { collection, id, fields } of receipt.accepted) {
      applyAccepted(original[collection], id, fields, originalRows[collection].get(id))
      applyAccepted(forked[collection], id, fields, branchRows[collection].get(id))
      mergedIds[collection].add(id)
    }
  }
  return { original, forked, mergedIds, experimentAdoptions }
}

// Undefined means there is no change. Null is a whole-row add or delete.
function branchFields(forked, candidate) {
  if (isDeepStrictEqual(forked, candidate)) return undefined
  if (!forked || !candidate) return null
  return [...new Set([...Object.keys(forked), ...Object.keys(candidate)])].filter(field =>
    !isDeepStrictEqual(forked[field], candidate[field]))
}

function pendingFields(forked, candidate, latest) {
  if (isDeepStrictEqual(latest, candidate)) return undefined
  const changed = branchFields(forked, candidate)
  if (!Array.isArray(changed) || !latest) return changed
  const fields = changed.filter(field => !isDeepStrictEqual(latest[field], candidate[field]))
  return fields.length ? fields : undefined
}

function mergeChoices(input, forked, candidate, mergedIds) {
  const choices = indexed({})
  const legacy = Object.entries(selectionCollections).map(([key, collections]) => [selectedIds(input[key]), collections])
  const hasChange = (collection, id) => mergedIds[collection].has(id) ||
    branchFields(forked[collection].get(id), candidate[collection].get(id)) !== undefined
  if (!Object.hasOwn(input, 'selectedChanges')) {
    for (const [ids, collections] of legacy) {
      for (const id of ids) {
        if (!collections.some(collection => hasChange(collection, id))) throw new InputError(`分支中没有 ID ${id} 的变更。`)
        for (const collection of collections) choices[collection].set(id, null)
      }
    }
    return choices
  }

  if (legacy.some(([ids]) => ids.length)) throw new InputError('请使用同一种方式选择分支改动。')
  if (!Array.isArray(input.selectedChanges)) throw new InputError('分支改动必须按对象或字段选择。')
  for (const item of input.selectedChanges) {
    if (!item || !editable.includes(item.collection)) throw new InputError('该类分支改动不能单独合并。')
    const { collection, id, fields } = item
    selectedIds([id])
    if (choices[collection].has(id)) throw new InputError(`分支改动 ${id} 重复选择。`)
    if (!hasChange(collection, id)) throw new InputError(`分支中没有 ID ${id} 的变更。`)
    const changed = branchFields(forked[collection].get(id), candidate[collection].get(id))
    if (fields !== undefined && (!Array.isArray(changed) || !Array.isArray(fields) || !fields.length ||
      new Set(fields).size !== fields.length || !fields.every(field => changed.includes(field)))) {
      throw new InputError(`请选择 ${id} 实际修改的字段。新增和删除需要选择整个对象。`)
    }
    choices[collection].set(id, fields ? new Set(fields) : null)
  }

  for (const [collection, other] of [['nodes', 'positions'], ['positions', 'nodes']]) {
    for (const id of choices[collection].keys()) {
      if (branchFields(forked[collection].get(id), candidate[collection].get(id)) === null) choices[other].set(id, null)
    }
  }
  return choices
}

export function describeBranchChanges({ forked }, branch, current) {
  const candidate = indexed(branch)
  const latest = indexed(current)
  const before = {}, after = {}
  for (const collection of editable) {
    before[collection] = []
    after[collection] = []
    for (const id of new Set([...forked[collection].keys(), ...candidate[collection].keys()])) {
      const base = forked[collection].get(id)
      const row = candidate[collection].get(id)
      const pending = pendingFields(base, row, latest[collection].get(id))
      if (pending === undefined) continue
      if (base) before[collection].push(base)
      if (row) after[collection].push(pending === null ? row : withFields(base, row, pending))
    }
  }
  return describeChanges(before, after)
}

const mergeConflict = Symbol('branch merge conflict')

function mergeRow(original, latest, forked, candidate, selectedFields) {
  let pending = pendingFields(forked, candidate, latest)
  if (pending === undefined) return latest
  if (selectedFields && Array.isArray(pending)) {
    pending = pending.filter(field => selectedFields.has(field))
    if (!pending.length) return latest
  }
  if (!forked) return latest === undefined ? candidate : mergeConflict
  if (!candidate) return isDeepStrictEqual(original, latest) ? undefined : mergeConflict
  if (!original || !latest) return mergeConflict
  if (pending.some(field => !isDeepStrictEqual(original[field], latest[field]))) return mergeConflict
  return withFields(latest, candidate, pending)
}

function removedNodeDependencies(original, latest, selected) {
  const removedIds = new Set()
  for (const [id, planned] of selected) {
    if (!planned && latest.has(id)) removedIds.add(id)
  }
  if (!removedIds.size) return []

  const conflicts = []
  for (const [id, current] of latest) {
    const remaining = selected.has(id) ? selected.get(id) : current
    if (!remaining) continue
    const before = original.get(id)
    const dependsOnRemoval = ['parentId', 'sourceId'].some(field => {
      const target = remaining[field]
      return removedIds.has(target) && current[field] === target && before?.[field] !== target
    })
    if (dependsOnRemoval) conflicts.push({ collection: 'nodes', id })
  }
  return conflicts
}

export function mergeSelection(current, branch, { original, forked, mergedIds }, input) {
  const latest = indexed(current)
  const candidate = indexed(branch)
  const choices = mergeChoices(input, forked, candidate, mergedIds)
  if (!editable.some(collection => choices[collection].size)) throw new InputError('请选择要合并的分支改动。')
  const selection = {}
  const selectedRows = indexed({})
  const conflicts = []
  for (const [key, collections] of Object.entries(selectionCollections)) {
    const changed = new Set()
    const ids = new Set(collections.flatMap(collection => [...choices[collection].keys()]))
    for (const id of ids) {
      for (const collection of collections) {
        if (!choices[collection].has(id)) continue
        const existing = latest[collection].get(id)
        const fields = choices[collection].get(id)
        const merged = mergeRow(original[collection].get(id), existing, forked[collection].get(id), candidate[collection].get(id), fields)
        if (merged === mergeConflict) conflicts.push({ collection, id })
        else {
          selectedRows[collection].set(id, merged)
          if (!isDeepStrictEqual(existing, merged)) changed.add(id)
        }
      }
    }
    selection[key] = [...changed]
  }
  if (conflicts.length) return { conflicts }
  if (!Object.values(selection).some(ids => ids.length)) return { next: current, changes: [] }
  const dependencyConflicts = removedNodeDependencies(original.nodes, latest.nodes, selectedRows.nodes)
  if (dependencyConflicts.length) return { conflicts: dependencyConflicts }
  const merged = {}
  for (const [key, collections] of Object.entries(selectionCollections)) {
    for (const collection of collections) {
      merged[collection] = selection[key].map(id => selectedRows[collection].has(id)
        ? selectedRows[collection].get(id) : latest[collection].get(id)).filter(Boolean)
    }
  }
  const next = restoreSelection(current, merged, selection)
  const changes = describeChanges(current, next)
  const final = indexed(next)
  const unselectedConflicts = changes.filter(({ collection, id, operation, fields }) => {
    if (!editable.includes(collection)) return false
    const before = original[collection].get(id)
    const existing = latest[collection].get(id)
    const explicitlySelected = selectedRows[collection].has(id)
    const planned = selectedRows[collection].get(id)
    const saved = final[collection].get(id)
    if (explicitlySelected && isDeepStrictEqual(planned, saved)) return false
    if (operation !== 'update') return !isDeepStrictEqual(before, existing)
    const implicitFields = explicitlySelected ? fields.filter(field => !isDeepStrictEqual(planned?.[field], saved[field])) : fields
    return implicitFields.some(field => !isDeepStrictEqual(before?.[field], existing?.[field]))
  })
  if (unselectedConflicts.length) {
    return { conflicts: unselectedConflicts.map(({ collection, id }) => ({ collection, id })) }
  }
  const accepted = []
  function acceptFields(collection, id, implicitChange) {
    const proposed = candidate[collection].get(id)
    const saved = final[collection].get(id)
    const changed = branchFields(forked[collection].get(id), proposed)
    if (changed === undefined) return
    if (changed === null) {
      if (implicitChange?.operation !== 'update' && isDeepStrictEqual(saved, proposed)) accepted.push({ collection, id, fields: null })
      return
    }
    if (!saved || (implicitChange && implicitChange.operation !== 'update')) return
    const selectedFields = choices[collection].get(id)
    const fields = changed.filter(field => (!selectedFields || selectedFields.has(field)) &&
      (!implicitChange || implicitChange.fields.includes(field)) &&
      isDeepStrictEqual(saved[field], proposed[field]))
    if (fields.length) accepted.push({ collection, id, fields })
  }
  // An explicit selection accepts matching branch fields even when they have already converged.
  for (const collection of editable) {
    for (const id of selectedRows[collection].keys()) acceptFields(collection, id)
  }
  for (const change of changes) {
    const { collection, id } = change
    if (editable.includes(collection) && !selectedRows[collection].has(id)) acceptFields(collection, id, change)
  }
  return { next, changes, accepted }
}
