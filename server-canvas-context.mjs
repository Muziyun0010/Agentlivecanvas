import { buildResearchContext } from './src/research-context.mjs'
import { InputError, titleOf } from './src/project.mjs'
import { proposalsForSelection } from './src/proposal-targets.mjs'
import { semanticFreshness } from './src/project-semantics.mjs'
import { taskBasisChange } from './src/management.mjs'
import { sweepEvidenceSources } from './src/experiment-sweep-conditions.mjs'
import { maxSharedSelection } from './src/canvas-projection.mjs'
import { isId } from './server-collaboration.mjs'

const clip = (text, max = 120) => text?.slice(0, max).toWellFormed()
const unique = values => [...new Set(values.filter(id => id !== undefined && id !== null))]
const limit = 6
const list = (items, brief = value => value) => ({ items: items.slice(0, limit).map(brief), total: items.length })
const recent = rows => [...rows].reverse()

// Addresses are canvas IDs. Links and records refer to the canonical objects
// behind those views; nothing here creates nodes or confers permissions.
export function canvasContext(world, { scopeId, selectionIds = [], viewportIds = [], rootScope = false,
  collaboration, authority, now = Date.now() }) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const selected = new Set(selectionIds)
  const edges = selectionIds.some(id => !nodes.has(id))
    ? new Map(world.relations.filter(edge => selected.has(edge.id)).map(edge => [edge.id, edge]))
    : new Map()
  const canonical = id => nodes.get(id)?.sourceId ?? id
  const selectedEdges = selectionIds.map(id => edges.get(id)).filter(Boolean)
  const selectedObjects = unique(selectionIds.flatMap(id => {
    const edge = edges.get(id)
    return edge ? [edge.from, edge.to] : nodes.has(id) ? [id] : []
  }))
  const context = buildResearchContext(world, { scopeId, selectionIds: selectedObjects, viewportIds, rootScope, now })
  const { local } = context
  const inScope = local.focus === 'scope'
  scopeId ??= null
  const scopeObject = canonical(scopeId)
  const scopeNodes = inScope ? world.nodes.filter(node => node.parentId === scopeObject) : []
  const viewIds = unique([...selectedObjects, ...viewportIds, ...scopeNodes.map(node => node.id), ...(inScope ? [scopeId] : [])])
  const direct = new Set(viewIds.map(canonical))
  const near = new Set([...direct, ...local.artifacts.map(row => row.id)])
  const matches = ids => ids?.some(id => near.has(canonical(id)))
  const scopeMatches = id => inScope && id !== undefined && canonical(id) === scopeObject
  const folds = new Set(world.nodes.filter(node => near.has(canonical(node.id))).map(node => node.id))
  const relationIds = selectedEdges.map(edge => edge.id)
  const { proposals, participants } = collaboration
  const touching = new Map(proposalsForSelection(proposals, { nodes: [...folds], relations: relationIds }, world)
    .map(({ proposal, subject }) => [proposal.id, subject]))
  const active = new Map(participants.filter(row => row.taskId && row.execution).map(row => [row.taskId, row]))
  const tasks = recent(world.management?.tasks ?? []).filter(task => scopeMatches(task.scopeId) ||
    near.has(canonical(task.scopeId)) || matches(task.contextIds) || matches(task.result?.evidenceIds) ||
    matches(task.result?.writeback?.experimentIds) || matches(task.result?.writeback?.irIds))
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
  const taskIds = new Set(tasks.map(task => task.id))

  const relatedProposals = recent(proposals).flatMap(proposal => {
    const { id, reviewId, stale, actor, basedOnRevision, managementReview, workerResult, experimentEvidence, managerOrigin } = proposal
    const touch = touching.get(id)
    const sameSpace = inScope && proposal.changes.some(change =>
      (['nodes', 'groups'].includes(change.collection) && scopeMatches(change.space ?? null)) ||
      (change.collection === 'relations' && proposal.relationEndpoints?.[change.id]?.some(id => folds.has(id))))
    const taskId = workerResult?.taskId ?? managementReview?.taskReview?.taskId ?? managementReview?.taskPause?.taskId ?? managementReview?.taskAssignment?.taskId
    if (!touch && !sameSpace && !matches(managerOrigin?.anchorIds) && !matches(managementReview?.contextIds) && !taskIds.has(taskId) &&
        !near.has(canonical(experimentEvidence?.experimentId)) && !(experimentEvidence && scopeMatches(experimentEvidence.scopeId))) return []
    return [{ id, reviewId, actor, basedOnRevision, stale, subject: touch, taskId,
      kind: workerResult ? 'worker-result' : managementReview || managerOrigin ? 'manager-review' : experimentEvidence ? 'experiment-run' : 'project-change',
      approval: 'pending', changeCount: proposal.changes.length,
      ...(managerOrigin && { manager: { id: managerOrigin.managerId, action: managerOrigin.action,
        anchorIds: managerOrigin.anchorIds?.slice(0, limit) } }) }]
  })

  const suggestions = recent(world.management?.decisions ?? []).filter(({ proposal, contextIds }) =>
    proposal && (near.has(canonical(proposal.boardNodeId)) || matches(contextIds) || matches(proposal.contextIds)))
    .map(({ id, author, proposal, at, contextIds, feedback }) => ({ id, author, at, boardNodeId: proposal.boardNodeId,
      title: clip(proposal.title), capability: proposal.capability, contextIds: (contextIds ?? proposal.contextIds ?? []).slice(0, limit),
      timing: feedback?.timing }))
  const reviews = new Map(world.verificationReviews?.map(row => [row.id, row]))
  const definitions = [...near].map(id => nodes.get(id)).filter(node => node?.experiment)
  const runInfo = node => {
    if (node.sourceId) return
    if (node.experimentRun) return { id: node.id, experimentId: canonical(node.sources?.find(source => source.id === 'experiment')?.objectId),
      recordedAt: node.experimentRun.recordedAt, kind: 'run' }
    const sweep = sweepEvidenceSources(node)
    if (sweep) return { id: node.id, experimentId: canonical(nodes.get(sweep[0].objectId)?.sources?.find(source => source.id === 'experiment')?.objectId),
      recordedAt: sweep.at(-1).experimentReference.recordedAt, kind: 'sweep', runCount: sweep.length - 1 }
  }
  const runs = world.nodes.map(runInfo).filter(row => row && (near.has(row.id) || near.has(row.experimentId)))
    .sort((a, b) => (b.recordedAt ?? '').localeCompare(a.recordedAt ?? ''))
  const policy = authority?.policy
  const hasScope = policy && (!policy.scopeIds.length || policy.scopeIds.some(id => id === scopeObject || direct.has(id)))
  const approvals = ['questionReviews', 'verificationReviews'].flatMap(collection =>
    (world[collection] ?? []).filter(row => near.has(row.id)).map(({ id, revision }) => ({ type: collection, id, revision })))
  return { context, address: { scopeId, selectionIds: selectionIds.slice(0, 24), ...(selectionIds.length > 24 && { selectionCount: selectionIds.length }) },
    work: {
      proposals: list(relatedProposals), suggestions: list(suggestions), approvals: list(approvals),
      tasks: list(tasks, task => {
        const runner = active.get(task.id)
        const result = task.result
        const draft = result?.writeback
        return { id: task.id, title: clip(task.title), status: task.status, scopeId: task.scopeId,
          workerId: task.workerId, decisionId: task.decisionId, capability: task.capability, basisRevision: task.basisRevision,
          basisChangeRevision: taskBasisChange(task)?.revision, contextIds: task.contextIds.slice(0, limit),
          ...(runner && { live: { participantId: runner.id, phase: runner.execution.phase, updatedAt: runner.updatedAt, commands: runner.execution.commands } }),
          ...(result && { result: { summary: clip(result.text, 320), basisRevision: result.basisRevision, at: result.at,
            evidenceIds: result.evidenceIds?.slice(0, limit), ...(draft && { writeback: draft.appliedRevision === undefined ? 'pending-review' : 'applied' }) } }),
        }
      }),
      experiments: { definitions: list(definitions, node => ({ id: node.id, title: clip(titleOf(node)),
        freshness: semanticFreshness(node, now, reviews.get(node.id)) })), runs: list(runs) },
      ...(hasScope && { authorization: { id: authority.id, managerId: policy.managerId, actions: policy.actions,
        mode: policy.mode, expiresAt: policy.expiresAt, maxCalls: policy.maxCalls, usedCalls: authority.calls,
        status: authority.revoked ? 'revoked' : policy.expiresAt <= now ? 'expired' : authority.calls >= policy.maxCalls ? 'exhausted' : 'recorded' } }),
    },
  }
}

export function contextAddress(world, params) {
  const scopes = params.getAll('scopeId'), objects = params.getAll('nodeId'), selectionIds = params.getAll('selectionId')
  if (scopes.length > 1 || objects.length > 1 || objects.length && selectionIds.length ||
      selectionIds.length > maxSharedSelection || new Set(selectionIds).size !== selectionIds.length ||
      ![...objects, ...selectionIds, ...scopes.filter(Boolean)].every(isId)) {
    throw new InputError('请指定一个空间、一个对象或当前选区。')
  }
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const node = nodes.get(objects[0])
  const scope = scopes.length && scopes[0] ? nodes.get(scopes[0]) : null
  if ((objects.length && !node) || (scopes[0] && !scope) ||
      (scopes.length && node && node.parentId !== (scope?.sourceId ?? scope?.id ?? null))) {
    throw new InputError('找不到该对象或空间。')
  }
  const scopeId = scopes.length ? scope?.sourceId ?? scope?.id ?? null : node?.parentId ?? null
  if (!selectionIds.length) return { scopeId, selectionIds: node ? [node.id] : [], rootScope: true }
  const inside = new Set(world.nodes.filter(node => node.parentId === scopeId).map(node => node.id))
  const edges = new Set(world.relations.filter(edge => inside.has(edge.from) && inside.has(edge.to)).map(edge => edge.id))
  if (selectionIds.some(id => !inside.has(id) && !edges.has(id))) throw new InputError('选区 ID 不在该空间。')
  return { scopeId, selectionIds, rootScope: true }
}
