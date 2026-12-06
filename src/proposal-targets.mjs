export function proposalRelationEndpoints(change) {
  return [...new Set((change.diff ?? []).filter(row => row.field === 'from' || row.field === 'to')
    .flatMap(row => [row.before, row.after]).filter(row => row?.present && !row.truncated).map(row => row.value))]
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
