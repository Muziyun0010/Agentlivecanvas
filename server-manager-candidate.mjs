import { isDeepStrictEqual } from 'node:util'
import { CollaborationError, isId } from './server-collaboration.mjs'
import { InputError, applyProjectPatch } from './src/project.mjs'
import { semanticRevisionChanges } from './src/project-semantics.mjs'
import { describeChanges } from './server-project-history.mjs'
import { planProposalRenewal } from './server-proposal-renewal.mjs'

const valid = (ok, message) => { if (!ok) throw new InputError(message) }
const fields = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k))
const bounded = x => x === undefined || Array.isArray(x) && x.length <= 64
export function candidatePatch(world, {anchorIds, patch}, policy) {
  if (!policy.actions.includes('candidate')) throw new CollaborationError(403, '未授权此 Manager 在画布上起草候选。')
  valid(Array.isArray(anchorIds) && anchorIds.length > 0 && anchorIds.length <= 32 &&
    new Set(anchorIds).size === anchorIds.length && anchorIds.every(isId), '候选必须引用已存在的依据对象。')
  const objects = new Map(world.nodes.map(n => [n.id,n]))
  if (!anchorIds.every(id => objects.has(id) && !objects.get(id).sourceId &&
    (!policy.scopeIds.length || policy.scopeIds.includes(id)))) throw new CollaborationError(403, '候选依据不属于本次授权。')
  valid(fields(patch, ['revision','nodes','positions','relations']) && patch.revision === world.revision &&
    [patch.nodes, patch.positions, patch.relations].every(bounded), '候选仅支持有界的研究对象、布局和连线。')
  const anchors = new Set(anchorIds), proposed = new Set(), links = []
  for (const n of patch.nodes ?? []) {
    valid(fields(n,['id','kind','text','parentId','format','color','tags','stable']) && (n.stable === undefined || n.stable === false) && isId(n.id) &&
      (!objects.has(n.id) || anchors.has(n.id)) && (n.kind===undefined || ['question','note','hypothesis','research','reference'].includes(n.kind)),
      '仅可起草研究对象；不能改写来源、执行记录或已采纳结论。')
    if (objects.has(n.id)) {
      valid(!objects.get(n.id).stable && ['question','note','hypothesis','research','reference'].includes(objects.get(n.id).kind) &&
        (n.parentId === undefined || n.parentId === objects.get(n.id).parentId), '不能移动正式对象的归属或改写非研究对象。')
    } else proposed.add(n.id)
    if (n.parentId) links.push([n.id,n.parentId])
  }
  const subjects = new Set([...anchors,...proposed])
  for (const p of patch.positions ?? []) {
    valid(fields(p,['id','x','y','w','h','angle','z']) && subjects.has(p.id), '候选布局越出对象范围。')
  }
  const relations = new Map(world.relations.map(r => [r.id,r]))
  for (const r of patch.relations ?? []) {
    const old = relations.get(r.id)
    valid(fields(r,['id','from','to','label','meaning','crossSpace','direction','fromPort','toPort','color','line','path']) &&
      (!old || subjects.has(old.from) && subjects.has(old.to)), '不能改写未授权对象的连线。')
    links.push([r.from ?? old?.from,r.to ?? old?.to])
  }
  valid(links.every(([a,b]) => subjects.has(a) && subjects.has(b)), '连线或层级越出候选的依据对象。')
  const connected = new Set(anchors)
  for (let size = -1; size !== connected.size;) {
    size = connected.size
    for (const [a,b] of links) if (connected.has(a) || connected.has(b)) { connected.add(a); connected.add(b) }
  }
  valid([...proposed].every(id => connected.has(id)), '新增研究对象必须关联到至少一个正式依据。')
  return patch
}

export function candidateAtLatest(original, current, choice, policy) {
  const patch = candidatePatch(original, choice, policy)
  if (current.revision === original.revision) return patch
  const watched = new Set([...choice.anchorIds, ...[...original.nodes, ...current.nodes]
    .filter(n => ['requirement','constraint','decision'].includes(n.kind)).map(n => n.id)])
  const changes = semanticRevisionChanges(original,current)
  if (!isDeepStrictEqual(original.outline,current.outline) || [...changes.changed,...changes.affected].some(r => watched.has(r.id))) return
  const intended = applyProjectPatch(original,patch,{judgmentActor:'agent'})
  const plan = planProposalRenewal({patch,actor:'agent',basedOnRevision:original.revision,
    changes:JSON.parse(JSON.stringify(describeChanges(original,intended)))},original,current)
  if (plan.status === 'ready') return plan.patch
}
