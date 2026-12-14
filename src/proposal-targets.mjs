export function proposalRelationEndpoints(change) {
  return [...new Set((change.diff ?? []).filter(row => row.field === 'from' || row.field === 'to')
    .flatMap(row => [row.before, row.after]).filter(row => row?.present && !row.truncated).map(row => row.value))]
}

// Pending objects may not exist in the formal graph yet. Resolve their
// locations from the proposal metadata, without turning them into real nodes.
export function proposalScopes(proposal, world) {
  const effective=proposal.remainingChanges??proposal.changes
  const nodes = new Map(world.nodes.map(node => [node.id,node]))
  const edges = new Map(world.relations.map(edge=>[edge.id,edge]))
  const changes = new Map(effective.filter(c=>c.collection==='nodes').map(c=>[c.id,c]))
  const scopes = new Set()
  function addScope(id) {
    const seen = new Set()
    while(id != null && !nodes.has(id)) {
      if(seen.has(id)) { id=null;break }
      seen.add(id);id=changes.get(id)?.space??null
    }
    scopes.add(id??null)
  }
  function addNode(id) {
    const node=nodes.get(id),change=changes.get(id)
    if(node) addScope(node.parentId)
    if(change && Object.hasOwn(change,'space')) addScope(change.space)
    else if(!node && change) addScope(null)
  }
  for(const c of effective) {
    if(c.collection==='nodes'||c.collection==='positions') addNode(c.id)
    else if(c.collection==='groups') addScope(world.groups?.find(g=>g.id===c.id)?.scope??c.space)
  }
  for(const v of proposal.affectedViews??[]) addNode(v.id)
  // Place a structural draft where its own changes are, rather than at every
  // distant endpoint of a cross-space reference. For a relation-only draft,
  // its endpoints are the natural locations.
  if(!scopes.size) {
    for(const c of effective.filter(c=>c.collection==='relations')) {
      const edge=edges.get(c.id)
      for(const id of [...(proposal.relationEndpoints?.[c.id]??proposalRelationEndpoints(c)),...(edge?[edge.from,edge.to]:[])]) addNode(id)
    }
  }
  if(!scopes.size) for(const id of [...(proposal.managerOrigin?.anchorIds??[]),...(proposal.managementReview?.contextIds??[])]) addNode(id)
  if(!scopes.size) scopes.add(null)
  return [...scopes]
}

export function proposalsForSelection(proposals, selection, world) {
  if (proposals.length === 0 || selection.nodes.length + selection.relations.length === 0) return []
  const nodeIds = new Set(selection.nodes), relationIds = new Set(selection.relations)
  const currentRelations = new Map((world.relations ?? []).map(relation => [relation.id, relation]))
  return proposals.flatMap(proposal => {
    const selected = proposal.changes.find(({ collection, id }) => collection === 'relations' ? relationIds.has(id) :
      (collection === 'nodes' || collection === 'positions') && nodeIds.has(id))
    if (selected) return [{ proposal, subject: `${selected.collection === 'positions' ? 'nodes' : selected.collection}:${selected.id}` }]

    const appearance = proposal.affectedViews?.find(view => nodeIds.has(view.id))
    if (appearance) return [{ proposal, subject: `nodes:${appearance.id}` }]

    const connection = proposal.changes.find(change => {
      if (change.collection !== 'relations') return false
      const endpoints = Object.hasOwn(proposal.relationEndpoints ?? {}, change.id)
        ? proposal.relationEndpoints[change.id] : proposalRelationEndpoints(change)
      if (endpoints.some(id => nodeIds.has(id))) return true
      if (proposal.basedOnRevision !== world.revision) return false
      const relation = currentRelations.get(change.id)
      return relation && (nodeIds.has(relation.from) || nodeIds.has(relation.to))
    })
    return connection ? [{ proposal, subject: `relations:${connection.id}` }] : []
  })
}

export function childPendingProposals(proposals, world, scope) {
  const counts = new Map()
  if (!proposals?.length || !world?.nodes?.length) return counts
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  for (const proposal of proposals) {
    if (!proposal.reviewId) continue
    for (const target of proposalScopes(proposal, world)) {
      if (target === scope || target === null) continue
      let child = nodes.get(target)
      const seen = new Set()
      while (child && child.parentId !== scope && !seen.has(child.id)) {
        seen.add(child.id)
        child = nodes.get(child.parentId)
      }
      if (child && child.id !== scope && child.parentId === scope) {
        counts.set(child.id, (counts.get(child.id) ?? 0) + 1)
      }
    }
  }
  return counts
}
