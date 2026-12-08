import { titleOf } from './project.mjs'
import { governsProject, projectPurpose, projectPurposeReferences } from './project-purpose.mjs'
import { semanticContextLimit, semanticFreshness, semanticScopeBasis } from './project-semantics.mjs'
import { repositoryIdentity, repositoryIRContextResolver } from './repository-ir.mjs'
import { sdkBindingStatusResolver } from './repository-sdk.mjs'
import { repositoryDocumentation } from './repository-observation.mjs'
import { taskBasisChange } from './management.mjs'

export const researchContextLimit = 24_000
const selectionLimit = semanticContextLimit
const relationPriority = { contradicts: 0, constrains: 1, dependsOn: 2, supports: 3, candidate: 4 }
const significantKinds = new Set(['ir', 'constraint', 'evidence', 'requirement', 'reference'])
const clip = (text, limit) => text?.slice(0, limit).toWellFormed()
const unique = values => [...new Set(values.filter(Boolean))]
const compareId = (a, b) => a < b ? -1 : a > b ? 1 : 0
const knowledgeKinds = new Set(['fact', 'evidence', 'ir', 'hypothesis'])
const trustedLifecycles = new Set(['accepted', 'verified'])
const trustedStatuses = new Set(['verified', 'resolved'])
const closedQuestions = new Set(['verified', 'resolved', 'deferred'])
const workOrder = ['running', 'paused', 'queued']

export function drawingSummary(drawing, color) {
  if (!drawing) return
  const { type, fill, size, closed, points, anchors, rings } = drawing
  return { type, color, fill, size, closed, pointCount: points?.length ??
    rings?.reduce((count, ring) => count + ring.length, 0), anchorCount: anchors?.length, ringCount: rings?.length }
}

function fitRows(candidates, budget, limit, project, compact) {
  const result = []
  for (const candidate of candidates) {
    if (result.length >= limit || budget <= 0) break
    let row = project(candidate)
    let cost = JSON.stringify(row).length + 1
    if (cost > budget && compact) {
      row = compact(candidate)
      cost = JSON.stringify(row).length + 1
    }
    if (cost > budget) continue
    result.push(row)
    budget -= cost
  }
  return result
}

function nearby(world, index, objectId, focusIds, bindingStatus) {
  const focus = new Set(focusIds)
  const ranks = new Map()
  const record = (id, rank) => {
    if (id && !focus.has(id)) ranks.set(id, Math.min(rank, ranks.get(id) ?? Infinity))
  }
  for (const id of focusIds) {
    const node = index.get(id)
    for (const source of node.sources ?? []) record(objectId(source.objectId), 0)
    for (const location of node.semantic?.ir?.code ?? []) record(objectId(location.observed?.observationId), 0)
    for (const binding of node.semantic?.ir?.bindings ?? []) {
      record(objectId(binding.evidence?.objectId), 0)
      record(objectId(bindingStatus(binding).observationId), 0)
    }
  }
  const relations = []
  for (const relation of world.relations ?? []) {
    if (!Object.hasOwn(relationPriority, relation.meaning)) continue
    const from = objectId(relation.from), to = objectId(relation.to)
    if (!from || !to || from === to || (!focus.has(from) && !focus.has(to))) continue
    const neighbor = focus.has(from) ? to : from
    record(neighbor, 1 + relationPriority[relation.meaning] + (significantKinds.has(index.get(neighbor).kind) ? 0 : 5))
    relations.push({ id: relation.id, from, to, meaning: relation.meaning })
  }
  return {
    ids: [...ranks.keys()].sort((a, b) => ranks.get(a) - ranks.get(b) || compareId(a, b)),
    relations: relations.sort((a, b) => relationPriority[a.meaning] - relationPriority[b.meaning] || compareId(a.id, b.id)),
  }
}

function briefBinding(binding, bindingStatus, compact) {
  const { ecosystem, package: dependency, repository, version, symbol, signature, conditions, configuration, caveats, provenance, evidence } = binding
  return { ecosystem, package: dependency, repository: clip(repository, 160), version, symbol: clip(symbol, 160),
    status: bindingStatus(binding), ...(!compact && { signature: clip(signature, 420), import: clip(binding.import, 200),
      conditions: clip(conditions, 360), configuration: clip(configuration, 360), caveats: clip(caveats, 360),
      verification: binding.verification, provenance: clip(provenance, 240),
      evidence: evidence && { ...evidence, url: (evidence.url?.length ?? 0) <= 500 ? evidence.url : undefined } }) }
}

function implementationRows(code, implementation) {
  return code?.map((location, codeIndex) => ({ codeIndex, ...implementation(location) }))
}

function briefIr(ir, bindingStatus, implementation) {
  if (!ir) return undefined
  const code = ir.code?.slice(0, 3)
  return {
    version: ir.version, boundary: clip(ir.boundary, 240),
    interfaces: ir.interfaces?.slice(0, 3).map(row => ({ ...row, details: clip(row.details, 240) })),
    behaviors: ir.behaviors?.slice(0, 2).map(row => ({ ...row, when: clip(row.when, 200), effect: clip(row.effect, 200) })),
    dataFlows: ir.dataFlows?.slice(0, 3).map(row => ({ ...row, data: clip(row.data, 200) })),
    invariants: ir.invariants?.slice(0, 3).map(text => clip(text, 240)),
    acceptance: ir.acceptance?.slice(0, 3).map(text => clip(text, 240)),
    code, implementation: code?.length ? implementationRows(code, implementation) : undefined,
    bindings: ir.bindings?.slice(0, 3).map(binding => briefBinding(binding, bindingStatus, false)),
    ...(ir.bindings?.length && { bindingCount: ir.bindings.length }),
  }
}

function artifact(node, role, objectId, now, bindingStatus, verificationReview, implementation, compact = false) {
  const { id, kind, text, semantic } = node
  const limit = compact ? 100 : role === 'related' ? 600 : 1100
  const card = { id, role, kind, title: clip(titleOf(node), 120), text: clip(text, limit),
    ...(node.drawing && { drawing: drawingSummary(node.drawing, node.color) }),
    textTruncated: (text?.length ?? 0) > limit, freshness: semanticFreshness(node, now, verificationReview) }
  if (verificationReview) card.verificationReview = { revision: verificationReview.revision,
    causes: verificationReview.causes.slice(0, compact ? 1 : 5) }
  if (compact) {
    const binding = semantic?.ir?.bindings?.[0]
    const mappings = semantic?.ir?.code
    const code = mappings?.slice(0, 1)
    const sources = node.sources?.filter(source => source.experimentReference).slice(0, 2)
      .map(({ id, label, experimentReference }) => ({ id, label, experimentReference }))
    return { ...card, ...(sources?.length && { sources }),
      ...(semantic?.ir && { semantic: { ir: { version: semantic.ir.version,
        ...(code?.length && { code, codeCount: mappings.length, implementation: implementationRows(code, implementation) }),
        ...(binding && { bindingCount: semantic.ir.bindings.length, bindings: [briefBinding(binding, bindingStatus, true)] }),
      } } }) }
  }
  const { status, lifecycle, temporalClass, confidence, observedAt, checkedAt, expiresAt,
    revalidateWhen, verification, ir, repository } = semantic ?? {}
  return { ...card,
    sources: node.sources?.slice(0, 3).map(source => ({ id: source.id, label: source.label, url: source.url,
      objectId: objectId(source.objectId), messageId: source.messageId, page: source.page, excerpt: clip(source.excerpt, 320),
      experimentReference: source.experimentReference, reasoning: clip(source.reasoning, 240) })),
    semantic: semantic ? { status, lifecycle, temporalClass, confidence, observedAt, checkedAt, expiresAt,
      revalidateWhen: clip(revalidateWhen, 420), verification: clip(verification, 420), ir: briefIr(ir, bindingStatus, implementation),
      repository: repository && { name: repository.name, revision: repository.revision, ref: repository.ref } } : undefined,
  }
}

function contextualDiscussions(world, anchors, artifacts, index, objectId) {
  const root = new Set(anchors)
  const local = new Set(artifacts.map(row => row.id))
  const knownIds = row => unique((row.contextIds ?? []).map(objectId)).filter(id => local.has(id))
  const cited = new Set(artifacts.flatMap(row => (index.get(row.id).sources ?? []).map(source => source.messageId).filter(Boolean)))
  const threads = world.threads ?? []
  const relatedThreads = new Set(threads.filter(thread => knownIds(thread).length).map(thread => thread.id))
  const messages = []
  for (const message of [...(world.messages ?? [])].reverse()) {
    const contextIds = knownIds(message)
    // Unscoped messages belong only if cited, or if they are in a thread bound to this context.
    const rank = cited.has(message.id) ? 0 : contextIds.some(id => root.has(id)) ? 1 : contextIds.length ? 2
      : !message.contextIds?.length && relatedThreads.has(message.threadId) ? 3 : Infinity
    if (Number.isFinite(rank)) messages.push({ message, rank, contextIds })
  }
  messages.sort((a, b) => a.rank - b.rank)
  return { threads, messages, knownIds, relatedThreads }
}

function briefMessage({ message, contextIds }, compact = false) {
  const limit = compact ? 180 : 750
  const { id, threadId, sender, ts, contextRevision, text, citations } = message
  const row = { id, threadId, sender, ts, contextRevision, contextIds, text: clip(text, limit),
    textTruncated: (text?.length ?? 0) > limit }
  if (!citations?.length) return row
  const quoteLimit = compact ? 100 : 210
  return { ...row, citationCount: citations.length,
    citations: citations.slice(0, compact ? 1 : 3).map(({ messageId, sender, excerpt, sourceRevision, sourceTime, truncated }) => ({
      messageId, sender, sourceRevision, sourceTime, excerpt: clip(excerpt, quoteLimit), truncated: Boolean(truncated || excerpt.length > quoteLimit),
    })) }
}

function projectRepositories(nodes, now, relevant) {
  const observations = nodes.filter(node => !node.sourceId && node.semantic?.repository && node.semantic.status !== 'rejected')
  const key = node => repositoryIdentity(node.semantic.repository.path)
  const priority = new Set(observations.filter(node => relevant.has(node.id)).map(key))
  observations.sort((a, b) => Number(priority.has(key(b))) - Number(priority.has(key(a))) ||
      (Date.parse(b.semantic.observedAt) || 0) - (Date.parse(a.semantic.observedAt) || 0) || compareId(a.id, b.id))
  const seen = new Set()
  const repositories = []
  for (const node of observations) {
    const { observedAt, repository } = node.semantic
    const identity = key(node)
    if (seen.has(identity)) continue
    seen.add(identity)
    const { name, revision, ref, manifests, entrypoints, environment, dependencies, layout, npmScripts } = repository
    const documentation = repositoryDocumentation(node)
    const linkedDocumentCount = documentation?.links.filter(link => link.from).length ?? 0
    const excerpts = new Map((node.sources ?? []).map(({ id, excerpt }) => [id, excerpt]))
    repositories.push({ observationId: node.id, name, revision, ref, observedAt, freshness: semanticFreshness(node, now),
      environment: { platform: environment.platform, architecture: environment.architecture,
        node: environment.node, dotnetSdk: environment.dotnetSdk },
      manifests: manifests.slice(0, 4).map(path => clip(path, 150)), entrypoints: entrypoints.slice(0, 4).map(path => clip(path, 150)),
      ...(layout && { rootEntries: layout.entries.length, rootDirectories: layout.entries.filter(entry => entry.type === 'directory')
        .slice(0, 6).map(({ name }) => clip(name, 64)), ...(layout.truncated && { rootLayoutTruncated: true }) }),
      ...(npmScripts?.length && { npmScripts: npmScripts.slice(0, 8), npmScriptCount: npmScripts.length }),
      ...(dependencies.length && { dependencyCount: dependencies.length,
        dependencies: dependencies.slice(0, 6).map(({ name, version, ecosystem, locked, installed }) => ({
          name: clip(name, 100), declared: clip(version, 60), ecosystem: ecosystem ?? 'npm',
          locked: clip(locked?.version, 60), installed: clip(installed?.version, 60),
        })) }),
      ...(documentation && { documentation: { index: documentation.index, indexSourceId: documentation.indexSourceId,
        count: documentation.links.length, ...(linkedDocumentCount > 0 && { linkedDocumentCount }),
        truncated: documentation.truncated || documentation.links.length > 5 || undefined,
        links: documentation.links.slice(0, 5).map(({ path, label, line, state, sourceId, from, fromSourceId }) => ({
          path, label: clip(label, 100), line, state, sourceId, excerpt: clip(excerpts.get(sourceId), 320),
          ...(from && { from, fromSourceId }),
        })) } }) })
    if (repositories.length === 4) break
  }
  return repositories
}

function projectState(world, budget, now) {
  const commitments = [], findings = [], withdrawn = [], questions = []
  const questionReviews = new Set((world.questionReviews ?? []).map(row => row.id))
  const verificationReviews = new Map(world.verificationReviews?.map(row => [row.id, row]))
  for (const node of world.nodes) {
    if (node.sourceId) continue
    const { status, lifecycle } = node.semantic ?? {}
    if (status === 'rejected' || lifecycle === 'superseded') withdrawn.push(node)
    else if (node.kind === 'question' && (questionReviews.has(node.id) || !closedQuestions.has(status))) questions.push(node)
    else if (governsProject(node)) commitments.push(node)
    else if (knowledgeKinds.has(node.kind) && (status ? trustedStatuses.has(status)
      : trustedLifecycles.has(lifecycle) || node.kind === 'fact' && node.stable)) findings.push(node)
  }
  const byScope = (left, right) => Number(left.parentId !== null) - Number(right.parentId !== null) || compareId(left.id, right.id)
  const known = row => ({ id: row.id, kind: row.kind, scopeId: row.parentId, title: clip(titleOf(row), 104),
    status: row.semantic?.status, lifecycle: row.semantic?.lifecycle,
    freshness: semanticFreshness(row, now, verificationReviews.get(row.id)),
    ...(questionReviews.has(row.id) && { needsReview: true }) })
  function section(nodes, fraction, limit, compare = byScope) {
    return { total: nodes.length, items: fitRows(nodes.sort(compare), Math.floor(budget * fraction), limit,
      row => ({ ...known(row), excerpt: clip(row.text, 270), revalidateWhen: clip(row.semantic?.revalidateWhen, 150) }), known) }
  }
  const reviewFirst = (a, b) => Number(questionReviews.has(b.id)) - Number(questionReviews.has(a.id)) || byScope(a, b)
  const verificationFirst = (a, b) => Number(verificationReviews.has(b.id)) - Number(verificationReviews.has(a.id)) || byScope(a, b)
  const work = (world.management?.tasks ?? []).filter(task => workOrder.includes(task.status))
  const workCounts = Object.fromEntries(workOrder.map(status => [status, 0]))
  for (const task of work) workCounts[task.status] += 1
  work.sort((a, b) => workOrder.indexOf(a.status) - workOrder.indexOf(b.status) || compareId(a.id, b.id))
  const activeTask = task => ({ id: task.id, title: clip(task.title, 100), status: task.status, capability: task.capability,
    scopeId: task.scopeId, basisRevision: task.basisRevision, basisChangeRevision: taskBasisChange(task)?.revision })
  return {
    commitments: section(commitments, .28, 7, verificationFirst),
    findings: section(findings, .17, 5, verificationFirst),
    withdrawn: section(withdrawn, .16, 5),
    questions: section(questions, .18, 5, reviewFirst),
    work: { counts: workCounts, items: fitRows(work, Math.floor(budget * .17), 6, activeTask) },
  }
}

function purposeContext(outline, index, now, verificationReviews) {
  const purpose = projectPurpose(outline)
  if (!purpose) return null
  const text = outline.text ?? ''
  const links = projectPurposeReferences(outline, id => index.get(id)).sort((left, right) => Number(right.governs) - Number(left.governs))
  const seen = new Set()
  const references = links.filter(({ id, node }) => {
    const key = node?.id ?? id
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const summarize = ({ id, label, node, governs }) => node ? {
    id: node.id, ...(id !== node.id && { linkId: id }), label: clip(label, 120), title: clip(titleOf(node), 120),
    kind: node.kind, governs, scopeId: node.parentId, status: node.semantic?.status, lifecycle: node.semantic?.lifecycle,
    freshness: semanticFreshness(node, now, verificationReviews.get(node.id)),
  } : { id, label: clip(label, 120), unavailable: true }
  return { ...purpose, text: clip(text, 1800), textTruncated: text.length > 1800,
    ...(references.length && { referenceCount: references.length,
      references: fitRows(references, 2600, 8, row => ({ ...summarize(row), excerpt: clip(row.node?.text, 360) }), summarize) }) }
}

export function buildResearchContext(world, { scopeId = null, selectionIds = [], viewportIds = [], rootScope = false, now = Date.now() } = {}) {
  const index = new Map(world.nodes.map(node => [node.id, node]))
  const objectId = id => {
    const node = index.get(id)
    return node?.sourceId && index.has(node.sourceId) ? node.sourceId : node?.id
  }
  const selection = unique(selectionIds.map(objectId))
  const visible = unique(viewportIds.map(objectId))
  const scopeObjectId = objectId(scopeId)
  const scope = scopeObjectId ? { id: scopeId, objectId: scopeObjectId, title: clip(titleOf(index.get(scopeObjectId)), 120) } : null
  const focus = selection.length ? 'selection' : visible.length ? 'viewport' : scope || rootScope ? 'scope' : 'project'
  const rootMembers = focus === 'scope' && scopeId === null ? unique(world.nodes.filter(node => node.parentId === null).map(node => objectId(node.id))) : null
  const scopeBasis = focus === 'scope' ? rootMembers
    ? { ids: rootMembers.slice(0, selectionLimit), memberCount: rootMembers.length }
    : semanticScopeBasis(world.nodes)(scopeId) : null
  const anchors = scopeBasis?.ids ?? (selection.length ? selection : visible).slice(0, selectionLimit)
  if (scope && scopeBasis) scope.memberCount = scopeBasis.memberCount
  const bindingStatus = anchors.length ? sdkBindingStatusResolver(world.nodes) : undefined
  const linked = anchors.length ? nearby(world, index, objectId, anchors, bindingStatus) : { ids: [], relations: [] }
  const verificationReviews = new Map(world.verificationReviews?.map(row => [row.id, row]))
  const purpose = purposeContext(world.outline, index, now, verificationReviews)
  const repositories = fitRows(projectRepositories(world.nodes, now, new Set([...anchors, ...linked.ids])), 4900, 4, row => row,
    ({ observationId, name, revision, ref, observedAt, freshness, environment, dependencyCount, documentation }) =>
      ({ observationId, name, revision, ref, observedAt, freshness, environment, dependencyCount,
        documentation: documentation && { index: documentation.index, indexSourceId: documentation.indexSourceId,
          count: documentation.count, linkedDocumentCount: documentation.linkedDocumentCount } }))
  const project = { id: world.id, title: clip(world.title, 160), revision: world.revision, schemaVersion: world.schemaVersion, purpose,
    ...(repositories.length && { repositories }) }
  const local = { scope, focus, ...(rootMembers && { memberCount: rootMembers.length }), selectionIds: selection.slice(0, selectionLimit), selectionCount: selection.length,
    artifacts: [], relations: [], threads: [], messages: [] }
  const packet = { project, local }
  const stateBudget = Math.max(0, Math.min(6200, researchContextLimit - JSON.stringify(packet).length - 5000))
  project.state = projectState(world, stateBudget, now)
  if (!anchors.length) return packet

  const budget = researchContextLimit - JSON.stringify(packet).length
  const portion = fraction => Math.floor(budget * fraction)
  let resolveImplementation
  const implementation = location => (resolveImplementation ??= repositoryIRContextResolver(world.nodes))(location)
  const collect = (ids, fraction, role) => fitRows(ids, portion(fraction), selectionLimit,
    id => artifact(index.get(id), role, objectId, now, bindingStatus, verificationReviews.get(id), implementation),
    id => artifact(index.get(id), role, objectId, now, bindingStatus, verificationReviews.get(id), implementation, true))
  local.artifacts = [...collect(anchors, .39, focus), ...collect(linked.ids, .32, 'related')]
  const shown = new Set(local.artifacts.map(row => row.id))
  local.relations = fitRows(linked.relations.filter(row => shown.has(row.from) && shown.has(row.to)), portion(.09), 18, row => row)
  const conversationAnchors = scopeBasis ? anchors.filter(id => shown.has(id)) : anchors
  const { messages, threads, knownIds, relatedThreads } = contextualDiscussions(world, conversationAnchors, local.artifacts, index, objectId)
  local.messages = fitRows(messages, portion(.15), 6, briefMessage, row => briefMessage(row, true))
  const includedThreads = new Set(local.messages.map(message => message.threadId).filter(Boolean))
  local.threads = fitRows(threads.filter(thread => relatedThreads.has(thread.id) || includedThreads.has(thread.id)),
    portion(.05), 6, thread => ({ id: thread.id, title: clip(thread.title, 140), createdAt: thread.createdAt, contextIds: knownIds(thread) }))
  return packet
}
