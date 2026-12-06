import { RepositoryObservationError, validateRepositoryObservation } from './repository-observation.mjs'
import { changedRepositoryIR, isRepositoryExcerpt } from './repository-ir.mjs'
import { changedSdkBindings, dependencyEcosystems, isDependencyName } from './repository-sdk.mjs'

export const semanticStatuses = {
  open: '待解决', proposed: '待验证', verified: '已验证', disputed: '有争议',
  rejected: '已否定', deferred: '已搁置', resolved: '已解决',
}

export const semanticRelationLabels = {
  dependsOn: '依赖', supports: '支持', contradicts: '反驳', candidate: '候选解释', constrains: '约束',
}

export const semanticFreshnessLabels = {
  untracked: '未配置时效', unchecked: '待验证', current: '在有效期内', expired: '需要重新验证',
  'basis-changed': '依据已变化，待复验',
}

export const semanticBasisChangeLabels = {
  updated: '内容已更新', removed: '依据已移除', added: '新增依据', link: '语义关系已调整', repository: '仓库依据已变化',
}

export const temporalClasses = {
  static: '稳定', 'slow-changing': '缓慢变化', dynamic: '动态', ephemeral: '瞬时',
}

export const artifactLifecycles = {
  raw: '原始', interpreted: '已解释', proposed: '已提出', accepted: '已接受', superseded: '已取代',
  implemented: '已实现', verified: '已验证',
}

export class SemanticError extends Error {}

function expect(condition, message) {
  if (!condition) throw new SemanticError(message)
}

function fields(value, allowed, context) {
  expect(value !== null && typeof value === 'object' && !Array.isArray(value), `${context}须为 JSON 对象。`)
  for (const key of Object.keys(value)) expect(allowed.includes(key), `${context}包含未知字段 ${key}。`)
}

function shortText(value, limit, label) {
  expect(typeof value === 'string' && value.trim().length > 0 && value.length <= limit,
    `${label}须为 ${limit} 字符以内的非空文本。`)
}

function optionalText(value, limit, label) {
  if (value !== undefined) shortText(value, limit, label)
}

function timestamp(value, label) {
  if (value === undefined) return undefined
  const date = typeof value === 'string' ? Date.parse(value) : NaN
  expect(Number.isFinite(date) && new Date(date).toISOString() === value, `${label}须为 UTC 时间。`)
  return date
}

function list(value, max, label) {
  if (value === undefined) return []
  expect(Array.isArray(value) && value.length <= max, `${label}最多 ${max} 项。`)
  return value
}

function irEndpoint(id, ids) {
  expect(typeof id === 'string' && /^[a-zA-Z][a-zA-Z0-9_:-]{0,63}$/.test(id) && !ids.has(id), 'IR 端点 ID 无效或重复。')
  ids.add(id)
}

function codeLocation(location) {
  fields(location, ['repository', 'revision', 'path', 'symbol', 'startLine', 'endLine', 'kind', 'observed'], '文件映射')
  shortText(location.repository, 1024, '代码仓库')
  shortText(location.revision, 160, '代码版本')
  const path = location.path
  shortText(path, 1024, '文件路径')
  expect(!/[\\:\u0000-\u001f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..'),
    '代码映射须使用仓库内以 / 分隔的相对路径。')
  optionalText(location.symbol, 240, '代码符号')
  const { startLine, endLine } = location
  if (startLine !== undefined) expect(Number.isSafeInteger(startLine) && startLine > 0, '起始行号无效。')
  if (endLine !== undefined) expect(Number.isSafeInteger(endLine) && endLine >= startLine, '结束行号无效。')
  if (location.kind !== undefined) expect(['code', 'document'].includes(location.kind), '文件映射类型无效。')
  if (location.observed !== undefined) {
    fields(location.observed, ['observationId', 'sourceId', 'at'], '文件摘录依据')
    const { observationId, sourceId, at } = location.observed
    expect(typeof observationId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/.test(observationId) &&
      typeof sourceId === 'string' && isRepositoryExcerpt({ id: sourceId }), '文件摘录依据无效。')
    expect(timestamp(at, '摘录时间') !== undefined, '请提供摘录时间。')
  }
}

function validateIr(ir) {
  fields(ir, ['version', 'boundary', 'interfaces', 'behaviors', 'dataFlows', 'invariants', 'acceptance', 'code', 'bindings'], '结构化 IR')
  shortText(ir.version, 160, 'IR 版本')
  optionalText(ir.boundary, 1600, 'IR 边界')
  const ids = new Set()
  for (const entry of list(ir.interfaces, 40, 'IR 接口')) {
    fields(entry, ['id', 'direction', 'type', 'details'], 'IR 接口')
    irEndpoint(entry.id, ids)
    expect(['input', 'output', 'bidirectional'].includes(entry.direction), 'IR 接口方向无效。')
    shortText(entry.type, 240, '接口类型')
    optionalText(entry.details, 1600, '接口说明')
  }
  for (const entry of list(ir.behaviors, 40, 'IR 行为')) {
    fields(entry, ['id', 'when', 'effect'], 'IR 行为')
    irEndpoint(entry.id, ids)
    shortText(entry.when, 1600, '行为条件')
    shortText(entry.effect, 1600, '行为结果')
  }
  for (const entry of list(ir.dataFlows, 80, 'IR 数据流')) {
    fields(entry, ['from', 'to', 'data'], 'IR 数据流')
    expect(ids.has(entry.from) && ids.has(entry.to), '数据流须连接已声明的接口或行为。')
    shortText(entry.data, 1600, '流经数据')
  }
  for (const entry of list(ir.invariants, 40, 'IR 不变量')) shortText(entry, 1600, 'IR 不变量')
  for (const entry of list(ir.acceptance, 40, 'IR 验收条件')) shortText(entry, 1600, 'IR 验收条件')
  for (const entry of list(ir.code, 40, 'IR 代码映射')) codeLocation(entry)
  for (const entry of list(ir.bindings, 20, 'IR 的 API 与 SDK 绑定')) sdkBinding(entry)
}

function sdkBinding(binding) {
  fields(binding, ['ecosystem', 'package', 'repository', 'version', 'symbol', 'signature', 'import', 'conditions',
    'configuration', 'caveats', 'verification', 'provenance', 'evidence'], 'IR 的 API 与 SDK 绑定')
  expect(dependencyEcosystems.includes(binding.ecosystem) && isDependencyName(binding.ecosystem, binding.package), '依赖生态或名称无效。')
  shortText(binding.repository, 1024, '使用该依赖的仓库')
  shortText(binding.version, 120, '已确认的版本或范围')
  shortText(binding.symbol, 240, 'API 符号')
  for (const [key, label] of [['signature', '调用签名'], ['conditions', '使用条件'], ['configuration', '必要配置'], ['caveats', '兼容性说明']]) {
    optionalText(binding[key], 1600, label)
  }
  optionalText(binding.import, 600, '导入方式')
  optionalText(binding.provenance, 600, '验证过程')
  expect(binding.verification === undefined || ['verified', 'unverified'].includes(binding.verification), '绑定验证状态无效。')
  if (binding.evidence !== undefined) {
    fields(binding.evidence, ['url', 'objectId', 'sourceId'], '绑定证据')
    const { url, objectId, sourceId } = binding.evidence
    expect(url !== undefined || objectId !== undefined, '请填写证据网页或项目对象。')
    if (url !== undefined) {
      shortText(url, 2048, '证据地址')
      let parsed
      try { parsed = new URL(url) } catch { throw new SemanticError('证据须使用有效的 HTTP 或 HTTPS 地址。') }
      expect(['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password, '证据须使用有效的 HTTP 或 HTTPS 地址。')
    }
    const id = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/
    if (objectId !== undefined) expect(typeof objectId === 'string' && id.test(objectId), '绑定的证据对象 ID 无效。')
    if (sourceId !== undefined) expect(objectId && typeof sourceId === 'string' && id.test(sourceId), '证据引用须使用项目对象下的引用 ID。')
  }
  if (binding.verification === 'verified') expect(binding.provenance && binding.evidence, '标为已验证时须填写验证过程和证据。')
}

export function validateSemantic(semantic) {
  if (semantic == null) return semantic
  fields(semantic, ['status', 'lifecycle', 'temporalClass', 'confidence', 'observedAt', 'checkedAt', 'expiresAt',
    'revalidateWhen', 'verification', 'ir', 'repository'], '对象语义')
  for (const [value, allowed, label] of [[semantic.status, semanticStatuses, '语义状态'],
    [semantic.lifecycle, artifactLifecycles, '产物阶段'], [semantic.temporalClass, temporalClasses, '时间类型']]) {
    if (value !== undefined) expect(typeof value === 'string' && Object.hasOwn(allowed, value), `${label}无效。`)
  }
  if (semantic.confidence !== undefined) expect(Number.isFinite(semantic.confidence) && semantic.confidence >= 0
    && semantic.confidence <= 1, '置信度须在 0 至 1 内。')
  timestamp(semantic.observedAt, '观察时间')
  const checkedAt = timestamp(semantic.checkedAt, '上次验证时间')
  const expiresAt = timestamp(semantic.expiresAt, '有效期')
  expect(checkedAt === undefined || expiresAt === undefined || checkedAt <= expiresAt, '有效期早于上次验证。')
  optionalText(semantic.revalidateWhen, 1600, '重新验证条件')
  optionalText(semantic.verification, 3200, '验证方案')
  if (semantic.ir !== undefined) validateIr(semantic.ir)
  if (semantic.repository !== undefined) {
    try { validateRepositoryObservation(semantic.repository) }
    catch (error) {
      if (error instanceof RepositoryObservationError) throw new SemanticError(error.message)
      throw error
    }
  }
  return semantic
}

export function sameIr(left, right) {
  const canonical = value => JSON.stringify(value ?? null, (_key, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    return Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]]))
  })
  return left === right || canonical(left) === canonical(right)
}

export function editIrPatch(world, appearanceId, objectId, expected, ir) {
  const appearance = world.nodes.find(node => node.id === appearanceId)
  const node = world.nodes.find(node => node.id === objectId)
  expect(appearance && (appearance.sourceId ?? appearance.id) === objectId && node && !node.sourceId,
    '画布上已找不到这个 IR 对象。')
  expect(sameIr(node.semantic?.ir, expected), 'IR 已有更新。请核对最新版本后继续编辑。')
  if (sameIr(ir, expected)) return null
  const semantic = { ...node.semantic }
  if (ir == null) delete semantic.ir
  else semantic.ir = ir
  return { nodes: [{ id: objectId, semantic: Object.keys(semantic).length ? validateSemantic(semantic) : null }] }
}

export function semanticFreshness(node, now = Date.now(), verificationReview) {
  if (verificationReview) return 'basis-changed'
  const { observedAt, checkedAt, expiresAt, revalidateWhen, temporalClass } = node?.semantic ?? {}
  if (expiresAt && Date.parse(expiresAt) <= now) return 'expired'
  if (!expiresAt && (temporalClass === 'dynamic' || temporalClass === 'ephemeral')) return 'unchecked'
  if (checkedAt || observedAt) return 'current'
  if (expiresAt || revalidateWhen) return 'unchecked'
  return 'untracked'
}

export function semanticDue(world, now = Date.now()) {
  const reviews = new Set(world.verificationReviews?.map(review => review.id))
  return world.nodes.flatMap(node => {
    if (node.sourceId) return []
    const freshness = semanticFreshness(node, now, reviews.has(node.id))
    return ['unchecked', 'expired', 'basis-changed'].includes(freshness) ? [{ id: node.id, freshness }] : []
  })
}

export const semanticContextLimit = 12
const scopeBasisKinds = new Set(['constraint', 'requirement', 'decision', 'question', 'ir', 'evidence', 'fact'])

export function semanticScopeBasis(nodes) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const members = new Map()
  const basis = new Map()
  for (const node of nodes) {
    if (node.parentId == null) continue
    const object = node.sourceId ? byId.get(node.sourceId) : node
    if (!object) continue
    if (!members.has(node.parentId)) members.set(node.parentId, new Map())
    members.get(node.parentId).set(object.id, object)
  }
  return scopeId => {
    const scope = byId.get(scopeId)
    if (!scope) return { ids: [], memberCount: 0 }
    const canonical = scope.sourceId ?? scope.id
    if (!basis.has(canonical)) {
      const children = [...(members.get(canonical)?.values() ?? [])].filter(node => node.id !== canonical)
      children.sort((a, b) => Number(scopeBasisKinds.has(b.kind)) - Number(scopeBasisKinds.has(a.kind)) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      basis.set(canonical, { ids: [canonical, ...children.slice(0, semanticContextLimit - 1).map(node => node.id)],
        memberCount: children.length })
    }
    return basis.get(canonical)
  }
}

export function semanticGraph(world) {
  const objects = new Map(world.nodes.map(node => [node.id, node.sourceId ?? node.id]))
  const links = []
  for (const relation of world.relations) {
    if (!Object.hasOwn(semanticRelationLabels, relation.meaning)) continue
    const from = objects.get(relation.from)
    const to = objects.get(relation.to)
    if (!from || !to || from === to) continue
    const [sourceId, targetId] = relation.meaning === 'dependsOn' ? [to, from] : [from, to]
    links.push({ relationId: relation.id, sourceId, targetId, meaning: relation.meaning })
  }
  return { objects, links }
}

export function semanticLinks(world, id) {
  const { objects, links } = semanticGraph(world)
  const object = objects.get(id)
  return {
    upstream: links.filter(link => link.targetId === object),
    downstream: links.filter(link => link.sourceId === object),
  }
}

function questionLinks(links, object) {
  const candidates = links.get(object)?.filter(link => link.meaning === 'candidate') ?? []
  const targets = new Set([object, ...candidates.map(link => link.sourceId)])
  const evidence = [...targets].flatMap(target => links.get(target) ?? [])
  return {
    candidates,
    support: evidence.filter(link => link.meaning === 'supports'),
    counterevidence: evidence.filter(link => link.meaning === 'contradicts'),
  }
}

function incomingLinks(links) {
  const index = new Map()
  for (const link of links) {
    if (!index.has(link.targetId)) index.set(link.targetId, [])
    index.get(link.targetId).push(link)
  }
  return index
}

export function questionAssessment(world, id) {
  const { objects, links } = semanticGraph(world)
  return questionLinks(incomingLinks(links), objects.get(id))
}

const dormantQuestion = node => node?.kind === 'question' && ['deferred', 'resolved'].includes(node.semantic?.status)

function reviewEvidence(world, links) {
  const evidence = new Map()
  for (const node of world.nodes) {
    if (node.sourceId || !['evidence', 'fact'].includes(node.kind) || ['rejected', 'deferred'].includes(node.semantic?.status)) continue
    evidence.set(node.id, node)
  }
  return id => {
    const { support, counterevidence } = questionLinks(links, id)
    return new Map([...support, ...counterevidence].flatMap(({ sourceId, targetId, meaning }) =>
      evidence.has(sourceId) ? [[JSON.stringify([sourceId, targetId, meaning]), evidence.get(sourceId)]] : []))
  }
}

function evidenceContent(node) {
  const sources = (node.sources ?? []).map(({ url, objectId, messageId, excerpt, reasoning, page, repositoryFile, experimentReference }) =>
    JSON.stringify([url, objectId, messageId, excerpt, reasoning, page, repositoryFile, experimentReference])).sort()
  const media = (node.media ?? []).map(({ type, url }) => JSON.stringify([type, url])).sort()
  return JSON.stringify([node.kind, node.text?.trim(), sources, media, node.experimentRun, node.semantic?.status])
}

const questionBasisRelations = new Set(['dependsOn', 'candidate', 'constrains'])

function questionUpstream(links, id) {
  const seen = new Set([id])
  for (const target of seen) {
    for (const link of links.get(target) ?? []) {
      if (questionBasisRelations.has(link.meaning)) seen.add(link.sourceId)
    }
  }
  seen.delete(id)
  return seen
}

function questionBasisContent(node) {
  const { lifecycle, ir, confidence, repository } = node.semantic ?? {}
  const { files, mappedFiles, ...repositoryFacts } = repository ?? {}
  return [evidenceContent(node), lifecycle, confidence, ir, node.experiment, repositoryFacts]
}

export function reconcileQuestionReviews(previous, next) {
  const before = new Map(previous.nodes.filter(node => dormantQuestion(node)).map(node => [node.id, node.semantic.status]))
  if (!before.size) {
    delete next.questionReviews
    return
  }
  const oldLinks = incomingLinks(semanticGraph(previous).links)
  const newLinks = incomingLinks(semanticGraph(next).links)
  const olderEvidence = reviewEvidence(previous, oldLinks)
  const currentEvidence = reviewEvidence(next, newLinks)
  const oldNodes = new Map(previous.nodes.map(node => [node.id, node]))
  const newNodes = new Map(next.nodes.map(node => [node.id, node]))
  const pending = new Map((previous.questionReviews ?? []).map(review => [review.id, review]))
  const contentChanged = new Map()
  const upstreamChanges = new Map()
  let repositoryChanges
  const repositoryChange = id => (repositoryChanges ??= repositoryBasisChanges(previous.nodes, next.nodes)).get(id)
  function changeTo(id) {
    if (upstreamChanges.has(id)) return upstreamChanges.get(id)
    const old = oldNodes.get(id)
    const current = newNodes.get(id)
    const change = !current ? 'removed' : !old ? 'added'
      : !sameIr(questionBasisContent(old), questionBasisContent(current)) ? 'updated'
        : old.semantic?.ir || old.semantic?.repository ? repositoryChange(id) : undefined
    upstreamChanges.set(id, change)
    return change
  }
  const reviews = []
  for (const node of next.nodes) {
    if (!dormantQuestion(node) || node.semantic.status !== before.get(node.id)) continue
    const old = olderEvidence(node.id)
    const current = currentEvidence(node.id)
    const additions = new Set()
    for (const [key, evidence] of current) {
      if (!old.has(key)) {
        additions.add(evidence.id)
        continue
      }
      if (!contentChanged.has(evidence.id)) {
        contentChanged.set(evidence.id, evidenceContent(old.get(key)) !== evidenceContent(evidence) ||
          Boolean(evidence.semantic?.repository && repositoryChange(evidence.id)))
      }
      if (contentChanged.get(evidence.id)) additions.add(evidence.id)
    }
    const entry = pending.get(node.id)
    const stillLinked = new Set([...current.values()].map(evidence => evidence.id))
    const kept = entry?.evidenceIds.filter(id => stillLinked.has(id)) ?? []
    const evidenceIds = [...new Set([...additions, ...kept])].slice(0, 24)
    const formerlyUpstream = questionUpstream(oldLinks, node.id)
    const currentlyUpstream = questionUpstream(newLinks, node.id)
    const basisChanges = new Map()
    for (const id of currentlyUpstream) {
      const change = changeTo(id)
      if (change && !additions.has(id)) basisChanges.set(id, { id, change })
    }
    for (const id of formerlyUpstream) {
      if (!newNodes.has(id)) basisChanges.set(id, { id, change: 'removed' })
    }
    const priorCauses = entry?.causes ?? []
    const keptCauses = priorCauses.filter(({ id, change }) => !basisChanges.has(id) && !additions.has(id) &&
      (change === 'removed' ? !newNodes.has(id) : currentlyUpstream.has(id)))
    const causes = [...basisChanges.values(), ...keptCauses].slice(0, 12)
    if (!evidenceIds.length && !causes.length) continue
    if (!additions.size && kept.length === entry?.evidenceIds.length && !basisChanges.size && keptCauses.length === priorCauses.length) {
      reviews.push(entry)
    } else {
      reviews.push({ id: node.id, revision: previous.revision + 1, evidenceIds, ...(causes.length && { causes }) })
    }
  }
  if (reviews.length) next.questionReviews = reviews
  else delete next.questionReviews
}

export function semanticImpact(world, changedIds) {
  const { objects, links } = semanticGraph(world)
  const seeds = [...new Set(changedIds.map(id => objects.get(id)).filter(Boolean))]
  const outward = new Map()
  for (const link of links) {
    if (!outward.has(link.sourceId)) outward.set(link.sourceId, [])
    outward.get(link.sourceId).push(link)
  }
  const seen = new Set(seeds)
  const queue = seeds.map(id => ({ id, sourceId: id, distance: 0 }))
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index]
    for (const { targetId, relationId, meaning } of outward.get(current.id) ?? []) {
      if (seen.has(targetId)) continue
      seen.add(targetId)
      queue.push({ id: targetId, sourceId: current.sourceId, viaId: current.id, relationId, meaning,
        distance: current.distance + 1 })
    }
  }
  return queue.slice(seeds.length)
}

function semanticContent({ text, kind, semantic, sources, media, experiment, experimentRun }, ignoreReviewMetadata) {
  if (semantic?.repository) {
    const { observedAt, repository, ...assessment } = semantic
    const { files, mappedFiles, ...facts } = repository
    // The shared repository comparison handles sampled files and excerpts with paired evidence.
    semantic = { ...assessment, repository: facts }
    sources = (sources ?? []).filter(source => !isRepositoryExcerpt(source))
  }
  if (ignoreReviewMetadata && semantic) {
    const { checkedAt, expiresAt, revalidateWhen, ...assessment } = semantic
    semantic = Object.keys(assessment).length ? assessment : undefined
  }
  return JSON.stringify([text, kind, semantic, sources, media, experiment, experimentRun])
}

function repositoryBasisChanges(previous, next) {
  const changed = new Map()
  for (const { observationId, mappedIds } of changedRepositoryIR(previous, next)) {
    changed.set(observationId, 'updated')
    for (const id of mappedIds) if (!changed.has(id)) changed.set(id, 'repository')
  }
  for (const id of changedSdkBindings(previous, next)) if (!changed.has(id)) changed.set(id, 'repository')
  return changed
}

export function semanticRevisionChanges(previous, next, { ignoreReviewMetadata = false } = {}) {
  const before = new Map(previous.nodes.filter(node => !node.sourceId).map(node => [node.id, node]))
  const after = new Map(next.nodes.filter(node => !node.sourceId).map(node => [node.id, node]))
  const changed = new Map()
  for (const [id, node] of before) {
    if (!after.has(id)) changed.set(id, 'removed')
    else if (semanticContent(node, ignoreReviewMetadata) !== semanticContent(after.get(id), ignoreReviewMetadata)) changed.set(id, 'updated')
  }
  for (const id of after.keys()) if (!before.has(id)) changed.set(id, 'added')
  for (const [id, change] of repositoryBasisChanges(previous.nodes, next.nodes)) if (!changed.has(id)) changed.set(id, change)
  const formerLinks = new Map(semanticGraph(previous).links.map(link => [link.relationId, link]))
  const currentLinks = new Map(semanticGraph(next).links.map(link => [link.relationId, link]))
  for (const id of new Set([...formerLinks.keys(), ...currentLinks.keys()])) {
    const from = formerLinks.get(id), to = currentLinks.get(id)
    if (JSON.stringify(from) === JSON.stringify(to)) continue
    for (const link of [from, to]) {
      if (link && !changed.has(link.targetId)) changed.set(link.targetId, 'link')
    }
  }
  const seeds = [...changed.keys()]
  const affected = new Map()
  for (const entry of [...semanticImpact(previous, seeds), ...semanticImpact(next, seeds)]) {
    if (!after.has(entry.id)) continue
    const current = affected.get(entry.id)
    if (!current || current.distance >= entry.distance) affected.set(entry.id, entry)
  }
  const reactivatable = [...new Set([...affected.keys(), ...seeds.filter(id => changed.get(id) === 'link')])]
    .filter(id => after.get(id)?.kind === 'question' && ['deferred', 'resolved'].includes(after.get(id).semantic?.status))
  return { changed: [...changed].map(([id, change]) => ({ id, change })), affected: [...affected.values()], reactivatable }
}

export function verifiedArtifact(node) {
  if (node.sourceId) return false
  const { status, lifecycle, checkedAt } = node.semantic ?? {}
  if (lifecycle === 'superseded' || ['rejected', 'deferred', 'open', 'proposed', 'disputed'].includes(status)) return false
  return status === 'verified' || lifecycle === 'verified' || node.stable || Boolean(checkedAt)
}

export function reconcileVerificationReviews(previous, next, { acknowledgeVerification = true } = {}) {
  const before = new Map(previous.nodes.filter(verifiedArtifact).map(node => [node.id, node]))
  if (!before.size) {
    delete next.verificationReviews
    return
  }
  const { changed, affected } = semanticRevisionChanges(previous, next, { ignoreReviewMetadata: true })
  const changes = new Map(changed.map(row => [row.id, row.change]))
  const upstream = new Map(affected.map(row => [row.id, row.sourceId]))
  const pending = new Map(previous.verificationReviews?.map(row => [row.id, row]))
  const reviews = []
  for (const node of next.nodes) {
    if (!before.has(node.id) || !verifiedArtifact(node)) continue
    const checkedAt = before.get(node.id).semantic?.checkedAt
    const lastCheck = checkedAt ? Date.parse(checkedAt) : -Infinity
    if (acknowledgeVerification && Date.parse(node.semantic?.checkedAt) > lastCheck) continue
    const entry = pending.get(node.id)
    const sourceId = upstream.get(node.id)
    const causeId = sourceId ?? node.id
    const change = changes.get(causeId)
    if (change) {
      const cause = { id: causeId, change }
      const former = entry?.causes.filter(row => row.id !== cause.id || row.change !== cause.change) ?? []
      reviews.push({ id: node.id, revision: previous.revision + 1, causes: [cause, ...former].slice(0, 12) })
    } else if (entry) reviews.push(entry)
  }
  if (reviews.length) next.verificationReviews = reviews
  else delete next.verificationReviews
}
