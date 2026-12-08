import { isDeepStrictEqual as equal } from 'node:util'
import { applyProjectPatch, InputError, objectFields, resolveObject } from './src/project.mjs'
import { portById } from './src/editor-model.mjs'
import { describeChanges } from './server-project-history.mjs'

const collections = ['nodes', 'positions', 'relations', 'groups']
const removals = { nodes: 'removeNodes', relations: 'removeRelations', groups: 'removeGroups' }
const allowed = new Set(['revision', 'outline', ...collections, ...Object.values(removals)])
const nodeIdentity = ['parentId', 'sourceId', 'kind']
const materialFields = ['text', 'format', 'drawing', 'media', 'sources', 'stable', 'semantic', 'experiment', 'experimentRun']
const keyOf = ({ collection, id }) => `${collection}:${id}`

// A review's title is derived presentation, not part of the historical edit.
// Older versions did not attach node titles to position changes.
export function recordedGraphMatches(recorded, actual) {
  const index = changes => new Map(changes.filter(c=>collections.includes(c.collection)).map(c=>{
    const { title, ...change } = JSON.parse(JSON.stringify(c))
    return [keyOf(change),change]
  }))
  return equal(index(recorded),index(actual))
}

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

function compare(basis, intended, current, proposal, humanReview) {
  const target = Object.fromEntries(collections.map(collection => [collection, new Map(current[collection])]))
  const writes = [], conflicts = [], alternatives = []
  for (const collection of collections) {
    for (const id of new Set([...basis[collection].keys(), ...intended[collection].keys()])) {
      const before = basis[collection].get(id), after = intended[collection].get(id), live = current[collection].get(id)
      if (equal(before, after) || equal(after, live)) continue
      if (humanReview && !before && after && live) {
        // A stable ID has since entered the formal World. Treat the draft as
        // an update to that object, not as another object at its old position.
        if (collection === 'positions') continue
        const authored = proposal.patch[collection]?.find(row=>row.id===id)
        const sameIdentity = collection==='nodes' ? live.sourceId===after.sourceId
          : collection==='relations' ? live.from===after.from && live.to===after.to
          : collection==='groups' ? live.scope===after.scope : false
        if(authored && sameIdentity) {
          // The old create's scope and geometry describe its original
          // placement, not an instruction to move an existing object back.
          const values={...after}
          if(collection==='nodes'&&Array.isArray(authored.sources)&&Array.isArray(live.sources)){
            const sources=new Map(live.sources.map(source=>[source.id,source]))
            for(const source of after.sources??[])sources.set(source.id,source)
            values.sources=[...sources.values()]
          }
          const fields=Object.keys(authored).filter(key=>key!=='id'&&!(collection==='nodes'&&key==='parentId')&&!equal(values[key],live[key]))
          // Execution records are evidence, not replaceable interpretations.
          if(collection==='nodes'&&fields.includes('experimentRun')&&live.experimentRun) {
            conflicts.push(issue(collection,id,'execution-record-changed',['experimentRun'],live));continue
          }
          if(fields.length) {
            const entry={id,...Object.fromEntries(fields.map(key=>[key,values[key]]))}
            target[collection].set(id,{...live,...entry})
            writes.push({collection,id,before:live,after:target[collection].get(id),fields,entry})
            alternatives.push(issue(collection,id,'existing-object-update',fields,live))
          }
          continue
        }
      }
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
      const merged={}
      if(humanReview)for(const key of fields.filter(key=>key==='text'||key==='label')) {
        if(!equal(before[key],live[key])&&[before[key],after[key],live[key]].every(v=>typeof v==='string')) {
          const value=mergeText(before[key],after[key],live[key])
          if(value!==undefined)merged[key]=value
        }
      }
      const overlap = fields.filter(key => !equal(before[key], live[key]) && !Object.hasOwn(merged,key))
      if (overlap.length && (!humanReview || overlap.some(key=>['sourceId','parentId','experimentRun'].includes(key)))) {
        conflicts.push(issue(collection, id, 'changed-field', overlap, live))
      } else if (fields.length) {
        if(overlap.length) alternatives.push(issue(collection,id,'changed-field',overlap,live))
        const entry = { id, ...Object.fromEntries(fields.map(key => [key, Object.hasOwn(merged,key)?merged[key]:after[key]])) }
        target[collection].set(id, { ...live, ...entry })
        writes.push({ collection, id, before, after, fields, entry })
      }
    }
  }
  return { target, writes, conflicts, alternatives }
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

// Merge a single changed span from each side when their ranges are disjoint.
// Ambiguous text edits stay explicit alternatives; never guess semantic intent.
function mergeText(base, proposed, live) {
  const span=(before,after)=>{
    let start=0,end=before.length,tail=after.length
    while(start<end&&start<tail&&before[start]===after[start])start++
    while(end>start&&tail>start&&before[end-1]===after[tail-1]){end--;tail--}
    return {start,end,text:after.slice(start,tail)}
  }
  const a=span(base,proposed),b=span(base,live)
  if(a.end<=b.start && a.start!==b.start)return base.slice(0,a.start)+a.text+base.slice(a.end,b.start)+b.text+base.slice(b.end)
  if(b.end<=a.start && a.start!==b.start)return base.slice(0,b.start)+b.text+base.slice(b.end,a.start)+a.text+base.slice(a.end)
}

export function planProposalRenewal(proposal, basis, current, { humanReview = false } = {}) {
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
  if (!recordedGraphMatches(proposal.changes, describeChanges(graph(basis), graph(proposed)))) return unreplayable

  const prior = indexed(basis), intended = indexed(proposed), latest = indexed(current)
  const { target, writes, conflicts, alternatives } = compare(prior, intended, latest, proposal, humanReview)
  if (conflicts.length) return { ...state, status: 'conflict', conflicts }
  const outline={}
  if(proposal.patch.outline) for(const field of ['title','text']) {
    const before=basis.outline?.[field]??'',after=proposed.outline?.[field]??'',live=current.outline?.[field]??''
    if(before===after||after===live)continue
    if(before===live){outline[field]=after;continue}
    const merged=field==='text'?mergeText(before,after,live):undefined
    if(merged!==undefined){outline[field]=merged;continue}
    const item=issue('outline',current.id,'changed-field',[field],{title:current.outline?.title})
    if(!humanReview)return {...state,status:'conflict',conflicts:[item]}
    alternatives.push(item);outline[field]=after
  }
  if (!writes.length && !Object.keys(outline).length) return { ...state, status: 'redundant' }
  const dependencies = anchorIssues(intended, target, writes)
  const blocking=dependencies.filter(item=>!humanReview||item.reason!=='dependency-changed')
  if (blocking.length) return { ...state, status: 'conflict', conflicts: blocking }
  if(humanReview)alternatives.push(...dependencies)

  const patch = patchFor(writes, currentRevision)
  if(Object.keys(outline).length)patch.outline=outline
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
  return { ...state, status: alternatives.length?'review':'ready', patch, changes: describeChanges(current, next),
    ...(alternatives.length&&{alternatives}) }
}
