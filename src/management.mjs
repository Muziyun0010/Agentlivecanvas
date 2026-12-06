import { semanticFreshness, semanticGraph, semanticRevisionChanges, semanticScopeBasis } from './project-semantics.mjs'
import { projectPurpose, projectPurposeBasis } from './project-purpose.mjs'
import { sdkBindingStatusResolver } from './repository-sdk.mjs'
import { repositoryIdentity } from './repository-ir.mjs'
import { experimentRevalidation } from './experiment-revalidation.mjs'
import { normalizeWorkerWriteback, workerWritebackContextIds, WorkerWritebackError } from './worker-writeback.mjs'
import { maxWorkerAttemptTokens } from './worker-progress.mjs'

export class ManagementError extends Error {}

export const managementCapabilities = {
  research: '研究', architecture: '设计', coding: '开发', test: '验证', review: '评审',
}
export const taskStates = {
  queued: '待分配', running: '执行中', paused: '已暂停', completed: '已完成', failed: '已失败', cancelled: '已取消',
}
export const codexReadTransport = 'codex-cli/read-only'
export const codexWriteTransport = 'codex-cli/workspace-write'
export const mcpWorkerTransport = 'mcp-session'
const codexResearchCapabilities = ['research', 'architecture', 'review']
export const codexWorkerCapabilities = {
  [codexReadTransport]: codexResearchCapabilities,
  [codexWriteTransport]: [...codexResearchCapabilities, 'coding', 'test'],
}
export const basisDispositions = {
  continue: '沿用原依据', pause: '暂停执行', replan: '采用当前依据重新安排',
  'keep-result': '将结果保留为历史记录', 'discard-result': '标记结果作废',
}

const active = task => task.status === 'running' || task.status === 'paused'
const finished = task => task.status === 'completed' || task.status === 'failed'
const resultDispositions = ['keep-result', 'discard-result']
const judgmentAuthors = new Set(['agent', 'gpt', 'codex'])
const supportsDiscussion = worker => worker.dispatch === 'external' && worker.environment === codexReadTransport
const unique = values => [...new Set(values)]
const initial = () => ({ resources: { concurrency: 2, tokenBudget: null }, workers: [], tasks: [], decisions: [] })
export const isProjectReview = decision => ['suggest', 'wait', 'ready'].includes(decision.action)

function ensure(condition, message) {
  if (!condition) throw new ManagementError(message)
}

function id(value) {
  ensure(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/.test(value), 'ID 格式无效。')
  return value
}

function text(value, limit, label, required = true) {
  ensure(typeof value === 'string' && value.length <= limit && (!required || value.trim()), `${label}须在 ${required ? 1 : 0} 至 ${limit} 字内。`)
  return value.trim()
}

function count(value, min, max, label) {
  ensure(Number.isSafeInteger(value) && value >= min && value <= max, `${label}须是 ${min} 至 ${max} 间的整数。`)
  return value
}

function ids(values, nodes, label) {
  ensure(Array.isArray(values) && values.length <= 64, `${label}最多可选 64 个对象。`)
  for (const value of values) ensure(nodes.has(id(value)), `找不到${label}对象 ${value}。`)
  return unique(values.map(value => nodes.get(value).sourceId ?? value))
}

const fields = {
  review: ['id', 'judgment'], feedback: ['id', 'value', 'direction', 'timing', 'note'],
  taskReview: ['id', 'decisionId', 'observedRevision', 'disposition', 'reason'],
  assign: ['id', 'workerId', 'decisionId', 'reason', 'repositoryId', 'repositoryBindingId'], unassign: ['id', 'decisionId', 'reason'],
  observe: ['enabled'],
  configure: ['concurrency', 'tokenBudget'],
  worker: ['id', 'name', 'model', 'environment', 'capabilities', 'scopeIds', 'concurrency', 'dispatch', 'tokenBudget'],
  enqueue: ['id', 'title', 'capability', 'scopeId', 'contextIds', 'estimatedTokens', 'decisionId', 'requestMessageId'],
  retryDiscussion: ['id', 'nextId'],
  start: ['id', 'workerId', 'leaseId', 'assignmentId', 'workspace'], pause: ['id', 'leaseId', 'usedTokens', 'decisionId', 'reason'],
  resume: ['id', 'executor', 'leaseId', 'workspace'],
  acknowledge: ['id'], interrupt: ['id', 'leaseId'], cancel: ['id', 'result', 'usedTokens'],
  complete: ['id', 'result', 'usedTokens', 'evidenceIds', 'leaseId', 'writeback'], fail: ['id', 'result', 'usedTokens', 'evidenceIds', 'leaseId'],
  publishWriteback: ['id', 'recordedRevision', 'evidenceIds', 'irIds', 'experimentIds'],
}

function checkCommand(command) {
  ensure(command && typeof command === 'object' && !Array.isArray(command), '管理操作须为 JSON 对象。')
  ensure(typeof command.type === 'string' && Object.hasOwn(fields, command.type), '管理操作类型无效。')
  for (const key of Object.keys(command)) ensure(key === 'type' || fields[command.type].includes(key), `未知管理字段 ${key}。`)
}

export function managementResources(management = initial()) {
  const running = [], workerUsage = new Map()
  let usedTokens = 0, reservedTokens = 0
  for (const task of management.tasks) {
    const used = task.usedTokens ?? 0
    const reserved = active(task) ? task.estimatedTokens : 0
    const isRunning = task.status === 'running'
    usedTokens += used
    reservedTokens += reserved
    if (isRunning) running.push(task)
    if (task.workerId) {
      const usage = workerUsage.get(task.workerId) ?? { usedTokens: 0, reservedTokens: 0, running: 0 }
      usage.usedTokens += used
      usage.reservedTokens += reserved
      usage.running += Number(isRunning)
      workerUsage.set(task.workerId, usage)
    }
  }
  return { ...management.resources, running, usedTokens, reservedTokens, workerUsage }
}

function executionCapacity(management) {
  const resources = managementResources(management)
  const remaining = resources.tokenBudget === null ? Infinity : resources.tokenBudget - resources.usedTokens - resources.reservedTokens
  return { projectFull: resources.running.length >= resources.concurrency, remaining, workerUsage: resources.workerUsage }
}

export function matchingWorkers(management = initial(), task) {
  return management.workers.filter(worker => worker.capabilities.includes(task.capability) &&
    (!task.discussion || supportsDiscussion(worker)) &&
    (!worker.scopeIds.length || worker.scopeIds.includes(task.scopeId)))
}

function fitsWorkerBudget(worker, task, usage) {
  if (worker.tokenBudget == null) return true
  const used = usage?.usedTokens ?? 0
  const reserved = usage?.reservedTokens ?? 0
  const ownReservation = task.status === 'paused' && task.workerId === worker.id ? task.estimatedTokens : 0
  const remaining = worker.tokenBudget - used - reserved + ownReservation
  return remaining > 0 && task.estimatedTokens <= remaining
}

function freeWorkers(workers, task, { projectFull, remaining, workerUsage }) {
  if (projectFull || (task.status === 'queued' && task.estimatedTokens > remaining)) return []
  const occupancy = worker => workerUsage.get(worker.id)?.running ?? 0
  return workers.filter(worker => occupancy(worker) < worker.concurrency &&
      fitsWorkerBudget(worker, task, workerUsage.get(worker.id)) &&
      !(task.status === 'paused' && worker.dispatch === 'external' && remaining < 0))
    .sort((a, b) => Number(b.scopeIds.includes(task.scopeId)) - Number(a.scopeIds.includes(task.scopeId)) ||
      occupancy(a) - occupancy(b) || a.id.localeCompare(b.id))
}

export function availableWorkers(management, task) {
  return freeWorkers(matchingWorkers(management, task), task, executionCapacity(management))
}

export function taskInputsAvailable(task, nodes) {
  return task.contextIds.every(id => nodes.has(id)) && (task.scopeId === null || nodes.has(task.scopeId))
}

export function canSupervisePause(task) {
  return task?.status === 'running' && Boolean(task.workerId) && !task.discussion && !taskBasisChange(task)
}

export function assignmentMatchesWorker(assignment, worker) {
  return Boolean(assignment && worker?.dispatch === 'external' && worker.id === assignment.workerId &&
    worker.model === assignment.model && worker.environment === assignment.environment)
}

export function taskRepositoryCurrent(task, repositories) {
  if (!repositories || task?.assignment?.environment !== codexWriteTransport) return true
  const repository = task.assignment.repository
  return repository ? repositories.some(row => row.id === repository.id && row.directory === repository.directory &&
    row.bindingId === repository.bindingId) : !repositories.length
}

export function taskAssignmentCurrent(management, task, repositories) {
  return Boolean(task?.assignment && !taskBasisChange(task) && matchingWorkers(management, task)
    .some(worker => assignmentMatchesWorker(task.assignment, worker)) && taskRepositoryCurrent(task, repositories))
}

export function assignableWorkers(management, task, nodes, repositories) {
  if (task?.status !== 'queued' || task.discussion || !taskInputsAvailable(task, nodes)) return []
  return availableWorkers(management, task).filter(worker => worker.dispatch === 'external' &&
    (!assignmentMatchesWorker(task.assignment, worker) || taskBasisChange(task) || !taskRepositoryCurrent(task, repositories) ||
      (worker.environment === codexWriteTransport && repositories?.some(row => row.id !== task.assignment.repository?.id))))
}

const closed = new Set(['verified', 'resolved', 'rejected', 'deferred'])
const caption = node => String(node.text ?? '').trim().split('\n', 1)[0].slice(0, 120) || node.id
const reviewable = node => !node.sourceId && !['rejected', 'deferred'].includes(node.semantic?.status)

export function taskBasisChange(task) {
  if (task && (task.staleContextIds?.length || task.stalePurpose)) return {
    revision: task.staleRevision ?? task.basisRevision ?? task.createdRevision,
    contextIds: task.staleContextIds ?? [], purposeChanged: Boolean(task.stalePurpose),
    ...(task.staleExpirations?.length && { expiredIds: task.staleExpirations.map(({ id }) => id) }),
  }
}

export function taskBasisOptions(task) {
  if (task?.status === 'running') return ['continue', 'pause', 'replan']
  if (task?.status === 'paused') return ['replan']
  if (task && finished(task)) return resultDispositions
  return []
}

function reviewsCurrentBasis(task, change, decision) {
  return Boolean(decision) && change.revision === decision.observed?.revision &&
    (finished(task) ? taskBasisOptions(task).includes(decision.disposition) : true)
}

function pendingExpirations(world) {
  const previousReview = Date.parse(world.management?.decisions?.findLast(isProjectReview)?.at) || 0
  return world.nodes.flatMap(node => {
    const expiresAt = Date.parse(node.semantic?.expiresAt)
    return reviewable(node) && expiresAt > previousReview ? [{ id: node.id, expiresAt }] : []
  })
}

export function managementReviewDeadline(world) {
  let deadline = Infinity
  for (const expiration of pendingExpirations(world)) deadline = Math.min(deadline, expiration.expiresAt)
  return Number.isFinite(deadline) ? deadline : undefined
}

function archivedResultIds(management) {
  return new Set((management.decisions ?? []).flatMap(({ taskReview }) =>
    resultDispositions.includes(taskReview?.disposition) ? [taskReview.taskId] : []))
}

function taskExpirations(world, cutoff) {
  const due = new Map()
  const management = world.management
  if (!management?.tasks?.length) return due
  const expirations = new Map(world.nodes.flatMap(node => {
    const expiresAt = Date.parse(node.semantic?.expiresAt)
    return reviewable(node) && expiresAt <= cutoff ? [[node.id, expiresAt]] : []
  }))
  if (!expirations.size) return due
  const archived = archivedResultIds(management)
  const { objects, links } = semanticGraph(world)
  const upstream = new Map()
  for (const { sourceId, targetId } of links) {
    if (!upstream.has(targetId)) upstream.set(targetId, [])
    upstream.get(targetId).push(sourceId)
  }
  const scopes = semanticScopeBasis(world.nodes)
  const purposeInputs = projectPurposeBasis(world)
  for (const task of management.tasks) {
    const assigned = task.status === 'queued' && task.assignment
    if (!assigned && !active(task) && !(task.status === 'completed' && task.result && !archived.has(task.id))) continue
    const basis = task.activity?.findLast(({ action }) => assigned ? action === 'assign' : ['start', 'acknowledge'].includes(action))
    const basedAt = Date.parse(basis?.at ?? task.createdAt)
    if (!Number.isFinite(basedAt)) continue
    const inputs = task.result?.writeback ? [...workerWritebackContextIds(task)] : [task.scopeId, ...task.contextIds]
    if (task.scopeId && !task.contextIds.length) inputs.push(...scopes(task.scopeId).ids)
    const pending = new Set([...purposeInputs, ...inputs.map(id => objects.get(id)).filter(Boolean)])
    const known = new Map(task.staleExpirations?.map(({ id, expiresAt }) => [id, expiresAt]))
    const changes = []
    for (const id of pending) {
      const expiresAt = expirations.get(id)
      if (expiresAt > basedAt && expiresAt !== known.get(id)) changes.push({ id, expiresAt })
      for (const source of upstream.get(id) ?? []) pending.add(source)
    }
    if (changes.length) due.set(task.id, changes)
  }
  return due
}

export function managementTaskExpiryDeadline(world) {
  let deadline = Infinity
  for (const changes of taskExpirations(world, Infinity).values()) {
    for (const { expiresAt } of changes) deadline = Math.min(deadline, expiresAt)
  }
  return Number.isFinite(deadline) ? deadline : undefined
}

export function observeTaskExpirations(world, now = Date.now()) {
  const due = taskExpirations(world, now)
  if (!due.size) return world.management
  const tasks = world.management.tasks.map(task => {
    const changes = due.get(task.id)
    if (!changes) return task
    const expirations = new Map((task.staleExpirations ?? []).map(row => [row.id, row]))
    for (const change of changes) expirations.set(change.id, change)
    return { ...task, staleRevision: world.revision + 1, staleExpirations: [...expirations.values()],
      staleContextIds: unique([...(task.staleContextIds ?? []), ...changes.map(({ id }) => id)]) }
  })
  return { ...world.management, tasks }
}

export function nativeCodexWorker(worker) {
  return worker?.dispatch === 'external' && Object.hasOwn(codexWorkerCapabilities, worker.environment)
}

export function idleCodexWorker(worker, task, listeners) {
  const listener = listeners.get(worker.id)
  return nativeCodexWorker(worker) && codexWorkerCapabilities[worker.environment].includes(task.capability) &&
    listener?.state === 'idle' && listener.modes.includes(task.discussion ? 'discussion' : 'assigned') &&
    (!task.assignment?.repository || listener.assignedRepositoryIds?.includes(task.assignment.repository.id))
}

function queueReadiness(management, nodes, executionPool, workerListeners, executionRepositories) {
  const tasks = management.tasks.filter(task => task.status === 'queued')
  if (!tasks.length) return undefined
  const capacity = executionCapacity(management)
  const { limit, active, draining, available } = executionPool
  const listeners = workerListeners && new Map(workerListeners.map(listener => [listener.workerId, listener]))
  const blocked = { basis: 0, registration: 0, project: 0, shared: 0 }
  if (listeners) blocked.listener = 0
  let ready = 0, next
  for (const task of tasks) {
    if (taskBasisChange(task) || !taskInputsAvailable(task, nodes)) { blocked.basis++; continue }
    const registered = matchingWorkers(management, task).filter(worker => !task.assignment || assignmentMatchesWorker(task.assignment, worker))
    if (!registered.length) { blocked.registration++; continue }
    const matching = registered.filter(worker => worker.environment !== codexWriteTransport ||
      (task.assignment ? taskRepositoryCurrent(task, executionRepositories) : !executionRepositories?.length))
    if (!matching.length) { blocked.repository = (blocked.repository ?? 0) + 1; continue }
    if (!matching.some(worker => fitsWorkerBudget(worker, task, capacity.workerUsage.get(worker.id)))) {
      blocked.workerBudget = (blocked.workerBudget ?? 0) + 1
      continue
    }
    const free = freeWorkers(matching, task, capacity)
    if (!free.length) { blocked.project++; continue }
    const eligible = available === 0 ? free.filter(worker => worker.dispatch !== 'external') : free
    if (!eligible.length) { blocked.shared++; continue }
    const workers = listeners ? eligible.filter(worker => !nativeCodexWorker(worker) || idleCodexWorker(worker, task, listeners)) : eligible
    if (!workers.length) { blocked.listener++; continue }
    ready++
    next ??= { id: task.id, title: task.title, workers: workers.slice(0, 6).map(({ id, model, environment, dispatch }) =>
      ({ id, model, environment, dispatch: dispatch ?? 'manual' })) }
  }
  return { ready, waiting: tasks.length - ready, blocked, next, pool: { limit, active, draining, available } }
}

export function managementExecution(world, { executionPool, workerListeners, executionRepositories } = {}) {
  if (!executionPool || !world.management) return undefined
  return queueReadiness(world.management, new Set(world.nodes.map(node => node.id)), executionPool, workerListeners, executionRepositories)
}

const questionReviewKey = ({ id, revision }) => `question-review:${id}:${revision}`

export function managementQuestionReview(world, proposal) {
  return proposal && world.questionReviews?.find(review => questionReviewKey(review) === proposal.key)
}

function contradictionsFor(world, nodes = new Map(world.nodes.map(node => [node.id, node]))) {
  const contradictions = new Map()
  if (!world.relations?.length) return contradictions
  for (const { sourceId, targetId, meaning } of semanticGraph(world).links) {
    if (meaning !== 'contradicts') continue
    const target = nodes.get(targetId), evidence = nodes.get(sourceId)
    if (!target || !evidence || ['resolved', 'rejected', 'deferred'].includes(target.semantic?.status) ||
        ['rejected', 'deferred'].includes(evidence.semantic?.status)) continue
    if (!contradictions.has(targetId)) contradictions.set(targetId, new Set())
    contradictions.get(targetId).add(sourceId)
  }
  return contradictions
}

function changedConflictBasis(world, readHistorical) {
  const compared = new Map()
  return (deferred, targetId, evidenceIds) => {
    const revision = deferred.basisRevision
    if (!compared.has(revision)) {
      const old = readHistorical?.(revision)
      compared.set(revision, old?.id === world.id && old.revision === revision ? {
        contradictions: contradictionsFor(old),
        changed: new Set(semanticRevisionChanges(old, world, { ignoreReviewMetadata: true }).changed
          .filter(({ change }) => change !== 'link' && change !== 'removed').map(({ id }) => id)),
      } : null)
    }
    const comparison = compared.get(revision)
    const former = comparison?.contradictions.get(targetId)
    if (!former) return []
    return [...evidenceIds].filter(id => !former.has(id) || comparison.changed.has(id))
  }
}

export function managementNeedsConflictHistory(world) {
  return world.relations?.some(relation => relation.meaning === 'contradicts') &&
    managementProposalFeedback(world.management).some(row => row.proposal.key.startsWith('contradiction:') &&
      row.feedback.timing === 'later' && !rejectsSuggestion(row.feedback))
}

export function managementAgenda(world, { now = Date.now(), executionPool, workerListeners, executionRepositories, readHistorical } = {}) {
  const management = world.management ?? initial()
  const candidates = new Map()
  const add = (key, priority, title, reason, contextIds, capability, taskId) => {
    candidates.set(key, { key, priority, title, reason, contextIds, capability, ...(taskId && { taskId }) })
  }
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const sdkStatus = sdkBindingStatusResolver(world.nodes)
  const feedback = new Map(managementProposalFeedback(management).map(row => [row.proposal.key, row]))
  const alreadyQueued = pendingProposals(management)
  const changedConflict = changedConflictBasis(world, readHistorical)
  const taskReviews = new Map()
  for (const decision of management.decisions) {
    if (decision.taskReview) taskReviews.set(decision.taskReview.taskId, decision.taskReview)
  }
  for (const task of management.tasks) {
    const change = taskBasisChange(task)
    if (!change || !taskBasisOptions(task).length || reviewsCurrentBasis(task, change, taskReviews.get(task.id))) continue
    const subject = finished(task) ? '复核旧依据结果' : '复核任务依据'
    const reason = change.purposeChanged ? '项目主旨发生变化。'
      : change.expiredIds?.length ? '任务依据已到有效期，请重新验证。' : '任务依赖的项目对象发生变化。'
    add(`task:${task.id}:${change.revision}${finished(task) ? ':result' : ''}`, 100, `${subject} · ${task.title}`, reason,
      unique([...task.contextIds, ...change.contextIds]), 'review', task.id)
  }
  for (const review of world.questionReviews ?? []) {
    const { id, evidenceIds, causes } = review
    const question = nodes.get(id)
    if (!question) continue
    const subject = question.semantic.status === 'deferred' ? '复核已搁置问题' : '复核已解决问题'
    const reason = causes?.length
      ? evidenceIds.length ? '问题关联了新证据，上游依据也发生变化。' : '问题的上游依据发生变化。'
      : '问题关联了新的证据。'
    const contextIds = unique([id, ...evidenceIds, ...(causes ?? []).map(cause => cause.id)]).filter(id => nodes.has(id))
    add(questionReviewKey(review), 88, `${subject} · ${caption(question)}`,
      `${reason}请核对现有结论或重新打开问题。`, contextIds, 'review')
  }
  const verificationReviews = new Map(world.verificationReviews?.map(row => [row.id, row]))
  for (const [targetId, evidenceIds] of contradictionsFor(world, nodes)) {
    const key = 'contradiction:' + targetId
    const previous = feedback.get(key)
    const changes = previous?.feedback.timing === 'later' && !rejectsSuggestion(previous.feedback) && !alreadyQueued.has(key)
      ? changedConflict(previous, targetId, evidenceIds) : []
    add(key, 90, '核对相互冲突的证据 · ' + caption(nodes.get(targetId)),
      changes.length ? '与此前暂缓的判断相比，矛盾证据有新增或更新。' : '存在指向该对象的矛盾证据。',
      unique([targetId, ...changes, ...evidenceIds]).slice(0, 64), 'review')
    if (changes.length) candidates.get(key).reopensDecisionId = previous.id
  }
  for (const { questionId, experimentId, evidenceIds, evidenceCount, sweep } of experimentRevalidation(world, { readHistorical })) {
    const title = (sweep ? '复验参数扫描 · ' : '用当前实验复核 · ') + caption(nodes.get(questionId))
    const reason = sweep ? `该问题关联的 ${evidenceCount} 组扫描证据使用了早期的计算定义。当前模型还没有用相同扫描条件和指标检验同一个证据关系。`
      : `该问题关联的 ${evidenceCount} 条实验记录使用了早期的计算定义，当前定义下还没有同条件、同用途的替代记录。`
    const key = (sweep ? 'experiment-sweep-revalidation:' : 'experiment-revalidation:') + JSON.stringify([questionId, experimentId])
    add(key, 84, title, reason,
      [questionId, experimentId, ...evidenceIds], 'test')
    if (sweep) candidates.get(key).sweepReview = { questionId, evidenceId: evidenceIds[0], experimentId }
  }
  for (const node of world.nodes) {
    if (!reviewable(node)) continue
    for (const [index, binding] of (node.semantic?.ir?.bindings ?? []).entries()) {
      const { state, reason, observedVersion, lockedVersion, observationId } = sdkStatus(binding)
      if (!['changed', 'unknown'].includes(state)) continue
      const subject = `${binding.package} · ${binding.symbol}`.slice(0, 132).toWellFormed()
      const why = state === 'changed' ? `观察到的依赖版本 ${observedVersion}${lockedVersion && lockedVersion !== observedVersion
        ? `（锁定 ${lockedVersion}）` : ''} 超出已确认的版本 ${binding.version}。` : reason === 'missing-evidence'
        ? '已验证绑定所引用的证据无法在当前项目中找到。' : '当前仓库观察无法确认这项绑定与依赖版本相符。'
      add(`sdk:${node.id}:${index}:${binding.version}:${state}:${reason}:${observedVersion ?? ''}:${lockedVersion ?? ''}`,
        state === 'changed' ? 85 : 60, `复核 SDK 接口 · ${subject}`, why, unique([node.id, observationId].filter(Boolean)), 'review')
    }
    const review = verificationReviews.get(node.id)
    const freshness = semanticFreshness(node, now, review)
    if (freshness === 'basis-changed') {
      add(`verification-basis:${node.id}:${review.revision}`, 86, '按当前依据复验 · ' + caption(node),
        '已验证内容或上游依据发生变化，请核对结论是否仍然成立。',
        unique([node.id, ...review.causes.map(cause => cause.id).filter(id => nodes.has(id))]), 'review')
    } else if (freshness === 'expired') {
      add('expiry:' + node.id, 80, '重新验证 · ' + caption(node), '该对象的有效期已经结束。', [node.id], 'test')
    } else if (node.semantic?.status === 'disputed') {
      add('dispute:' + node.id, 75, '复核争议 · ' + caption(node), '项目已记录此对象存在争议。', [node.id], 'review')
    } else if (freshness === 'unchecked') {
      add('verify:' + node.id, 65, '补充验证 · ' + caption(node), '该对象已经设定复验条件，尚无验证记录。', [node.id], 'test')
    } else if ((!node.stable || node.semantic?.status) && !closed.has(node.semantic?.status)) {
      if (node.kind === 'question') add('question:' + node.id, 55, '推进研究问题 · ' + caption(node), '研究问题仍待解决。', [node.id], 'research')
      if (node.kind === 'hypothesis') add('hypothesis:' + node.id, 45, '验证假设 · ' + caption(node), '项目尚未确认这条假设。', [node.id], 'test')
    }
  }
  const ranked = [...candidates.values()].filter(candidate => !alreadyQueued.has(candidate.key) &&
    (candidate.reopensDecisionId || !holdsSuggestion(feedback.get(candidate.key)?.feedback)))
    .sort((a, b) => b.priority - a.priority || a.key.localeCompare(b.key))
  const proposal = ranked[0]
  const purpose = projectPurpose(world.outline)
  const execution = executionPool && queueReadiness(management, nodes, executionPool, workerListeners, executionRepositories)
  let decision
  if (proposal) decision = { action: 'suggest', reason: proposal.reason, proposal }
  else if (execution?.next) decision = { action: 'ready', reason: '待分配任务已有符合能力、空间和额度的可用资源。' }
  else if (execution?.waiting) {
    let reason = '待分配任务目前缺少可用的依据或执行资源。'
    if (execution.blocked.shared) reason = '待分配任务在等待跨项目执行槽位释放。'
    else if (execution.blocked.listener) reason = '待分配任务在等待匹配的 Codex 监听，也可以手动启动。'
    else if (execution.blocked.repository) reason = '待分配任务需要确认可写入的项目文件夹。'
    else if (execution.blocked.workerBudget) reason = '符合条件的执行资源额度不足，任务正在等待。'
    decision = { action: 'wait', reason }
  }
  else decision = { action: 'wait', reason: candidates.size
    ? '已识别的事项正在处理，或已按反馈暂缓。' : '现有研究对象暂未出现需要推进的事项。' }
  return {
    candidates: ranked,
    decision: { ...decision, ...(purpose && { purpose }), ...(execution && { execution }) },
  }
}

export function reviewProject(world, options) {
  return managementAgenda(world, options).decision
}

function pendingProposals(management) {
  const byId = new Map(management.decisions.map(decision => [decision.id, decision.proposal?.key]))
  return new Set(management.tasks.filter(task => task.status === 'queued' || active(task)).map(task => byId.get(task.decisionId)).filter(Boolean))
}

const rejectsSuggestion = feedback => feedback?.value === 1 || feedback?.direction === 1
const holdsSuggestion = feedback => rejectsSuggestion(feedback) || feedback?.timing === 'later'

export function managementProposalFeedback(management) {
  const seen = new Set()
  return (management?.decisions ?? []).filter(row => row.proposal && row.feedback).reverse()
    .sort((left, right) => (Date.parse(right.feedback.at) || 0) - (Date.parse(left.feedback.at) || 0) ||
      (right.feedback.revision ?? right.basisRevision) - (left.feedback.revision ?? left.basisRevision))
    .filter(row => {
      if (seen.has(row.proposal.key)) return false
      seen.add(row.proposal.key)
      return true
    })
}

function appendDecision(management, world, decisionId, at, judgment) {
  const decisions = management.decisions
  ensure(!decisions.some(row => row.id === decisionId), '管理判断 ID 已存在。')
  ensure(decisions.length < 4096, '当前项目已保存 4096 条管理判断。')
  const purpose = projectPurpose(world.outline)
  decisions.push({ id: id(decisionId), basisRevision: world.revision, at, ...judgment, ...(purpose && { purpose }) })
}

function reviewModelChoice(judgment, actor, world, management, agenda) {
  ensure(judgmentAuthors.has(actor), 'AI 管理判断须通过协作提案交给用户核对。')
  ensure(judgment && typeof judgment === 'object' && !Array.isArray(judgment) &&
    Object.keys(judgment).every(key => ['action', 'reason', 'contextIds', 'candidateKey', 'opportunity'].includes(key)),
  '管理判断须给出行动、理由与依据。')
  const { action, candidateKey, opportunity } = judgment
  ensure(['wait', 'suggest'].includes(action), 'AI 管理判断只能提出等待或建议。')
  ensure(action === 'wait' ? candidateKey === undefined && opportunity === undefined
    : (candidateKey === undefined) !== (opportunity === undefined), '请为建议选择一项候选行动或提出一项新机会。')
  const reason = text(judgment.reason, 1000, '管理判断理由')
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const contextIds = ids(judgment.contextIds ?? [], nodes, '判断依据')
  let proposal
  if (candidateKey !== undefined) {
    const key = text(candidateKey, 1200, '候选行动标识')
    proposal = agenda.candidates.find(candidate => candidate.key === key)
    ensure(proposal, '候选行动已变化，请重新读取管理议程。')
  }
  if (opportunity !== undefined) {
    ensure(opportunity && typeof opportunity === 'object' && !Array.isArray(opportunity) &&
      Object.keys(opportunity).every(key => ['id', 'title', 'capability'].includes(key)),
    '请提供新机会的标识、名称与所需能力。')
    ensure(contextIds.length, '新机会至少需要一个项目依据对象。')
    ensure(Object.hasOwn(managementCapabilities, opportunity.capability), '新机会所需能力无效。')
    const key = 'opportunity:' + id(opportunity.id)
    ensure(!pendingProposals(management).has(key), '这项机会已有待分配或执行中的任务。')
    ensure(!holdsSuggestion(managementProposalFeedback(management).find(row => row.proposal.key === key)?.feedback), '这项机会已由用户暂缓。')
    proposal = { key, title: text(opportunity.title, 160, '机会名称'), capability: opportunity.capability, reason, contextIds }
  }
  const { purpose, execution } = agenda.decision
  const reviewedContext = unique([...(proposal?.contextIds ?? []), ...contextIds]).slice(0, 64)
  return { action, reason, author: actor, contextIds: reviewedContext, ...(proposal && { proposal }),
    ...(purpose && { purpose }), ...(execution && { execution }) }
}

function record(management, world, command, at, { executionPool, workerListeners, executionRepositories, readHistorical, judgmentActor, automated }) {
  const now = Date.parse(at)
  const agenda = managementAgenda({ ...world, management }, { now, executionPool, workerListeners, executionRepositories, readHistorical })
  const review = command.judgment === undefined ? agenda.decision
    : reviewModelChoice(command.judgment, judgmentActor, world, management, agenda)
  const expiredIds = pendingExpirations(world).filter(item => item.expiresAt <= now).map(item => item.id).slice(0, 256)
  let observation = management.observation
  if (expiredIds.length) {
    observation = { firstRevision: world.revision, lastRevision: world.revision, objectIds: [], outlineChanged: false,
      ...observation, expiredIds }
  }
  appendDecision(management, world, command.id, at, { ...review, ...(observation && { observation }),
    ...(automated && { automated: true }) })
  delete management.observation
}

function feedback(management, command, at, revision) {
  const decision = management.decisions.find(row => row.id === command.id)
  ensure(decision?.proposal, '找不到可评价的建议。')
  ensure(['early', 'now', 'later', 'late'].includes(command.timing), '请选择建议时机。')
  decision.feedback = { value: count(command.value, 1, 5, '建议价值'), direction: count(command.direction, 1, 5, '建议方向'),
    timing: command.timing, note: text(command.note ?? '', 1000, '评价备注', false), at, revision }
}

function updateWorker(management, command, nodes) {
  const workerId = id(command.id)
  const old = management.workers.find(worker => worker.id === workerId)
  ensure(old || management.workers.length < 64, '项目最多登记 64 个执行资源。')
  ensure(Array.isArray(command.capabilities) && command.capabilities.length > 0 && command.capabilities.length <= 5 &&
    command.capabilities.every(value => Object.hasOwn(managementCapabilities, value)), '请选择该执行资源的能力。')
  const dispatch = command.dispatch ?? old?.dispatch ?? 'manual'
  ensure(['manual', 'external'].includes(dispatch), '执行资源的领取方式无效。')
  const tokenBudget = !Object.hasOwn(command, 'tokenBudget') ? old?.tokenBudget : command.tokenBudget === null ? null
    : count(command.tokenBudget, 0, 1_000_000_000, '执行资源额度')
  const worker = { id: workerId, name: text(command.name, 120, '资源名称'), model: text(command.model, 120, '模型'),
    environment: text(command.environment, 240, '运行环境'), capabilities: unique(command.capabilities),
    scopeIds: ids(command.scopeIds ?? [], nodes, '适用空间'), concurrency: count(command.concurrency ?? 1, 1, 16, '资源并发'), dispatch,
    ...(tokenBudget !== undefined && { tokenBudget }) }
  if (old) {
    ensure(!management.tasks.some(task => active(task) && task.workerId === worker.id &&
      ((old.dispatch ?? 'manual') !== dispatch || !worker.capabilities.includes(task.capability) ||
        (task.discussion && !supportsDiscussion(worker)) ||
        worker.scopeIds.length && !worker.scopeIds.includes(task.scopeId))), '先处理分配给该资源的现有任务。')
    Object.assign(old, worker)
  } else management.workers.push(worker)
}

function newTaskId(management, value) {
  const taskId = id(value)
  ensure(!management.tasks.some(task => task.id === taskId), '任务 ID 已存在。')
  ensure(management.tasks.length < 4096, '当前项目已保存 4096 条任务记录。')
  return taskId
}

function appendQueuedTask(management, world, at, task) {
  management.tasks.push({ ...task, status: 'queued', createdAt: at, updatedAt: at, createdRevision: world.revision,
    activity: [{ action: 'enqueue', at, basisRevision: world.revision }] })
}

function enqueue(management, command, world, nodes, at) {
  const taskId = newTaskId(management, command.id)
  const decision = command.decisionId === undefined ? null : management.decisions.find(row => row.id === command.decisionId)
  ensure(command.decisionId === undefined || decision?.proposal && !decision.proposal.taskId, '找不到可转换为任务的建议。')
  ensure(!decision || !pendingProposals(management).has(decision.proposal.key), '这条建议已安排任务。')
  let request, discussion
  if (command.requestMessageId !== undefined) {
    const requestId = id(command.requestMessageId)
    request = world.messages.find(message => message.id === requestId)
    ensure(request?.sender === 'user', '只可将用户刚提交的讨论消息交给 Codex。')
    ensure(request.text.trim(), '请填写要交给 Codex 的问题或说明。')
    ensure(command.decisionId === undefined && command.contextIds === undefined, '讨论任务的依据由请求消息确定。')
    ensure(!world.messages.some(message => message.id === taskId), '任务 ID 已被讨论消息使用。')
    ensure(!management.tasks.some(task => task.discussion?.requestId === request.id), '这条讨论已经交给 Codex。')
    discussion = { requestId: request.id, threadId: request.threadId ?? null, text: request.text,
      ...(request.citations?.length && { citations: request.citations }) }
  }
  const capability = command.capability ?? (discussion ? 'research' : decision?.proposal.capability)
  ensure(Object.hasOwn(managementCapabilities, capability), '请选择任务所需能力。')
  ensure(!discussion || capability === 'research', '讨论中的 Codex 任务使用只读研究资源。')
  const contextIds = ids(request?.contextIds ?? command.contextIds ?? decision?.proposal.contextIds ?? [], nodes, '任务依据')
  const scopeId = command.scopeId === null || command.scopeId === undefined ? null : ids([command.scopeId], nodes, '目标空间')[0]
  const title = request ? '讨论研究 · ' + caption(request).toWellFormed() : command.title ?? decision?.proposal.title
  appendQueuedTask(management, world, at, { id: taskId, title: text(title, 160, '任务名称'),
    capability, contextIds, scopeId, estimatedTokens: count(command.estimatedTokens ?? (discussion ? 8000 : 0), 0, 1_000_000_000, '预计用量'),
    ...(decision && { decisionId: decision.id }), ...(discussion && { discussion }) })
}

export function retryableDiscussionTask(task) {
  return Boolean(task?.discussion && (task.status === 'failed' ||
    task.status === 'cancelled' && Array.isArray(task.activity) && task.activity[0]?.action === 'enqueue' &&
    task.activity.every(entry => entry?.action !== 'start')))
}

function retryDiscussion(management, command, world, nodes, at) {
  const previousId = id(command.id)
  const previous = management.tasks.find(task => task.id === previousId)
  ensure(retryableDiscussionTask(previous), '只能重试已失败或开始前已取消的讨论任务。')
  const { discussion, title, capability, contextIds, scopeId, estimatedTokens } = previous
  const original = management.tasks.find(task => task.discussion?.requestId === discussion.requestId)
  const latest = management.tasks.findLast(task => task.discussion?.requestId === discussion.requestId)
  ensure(previous === latest, '这条讨论已经有一次较新的尝试。')
  const request = world.messages.find(message => message.id === discussion.requestId)
  ensure(request?.sender === 'user' && request.contextRevision === original.createdRevision + 1 &&
    Date.parse(request.ts) <= Date.parse(original.createdAt) &&
    (request.threadId ?? null) === discussion.threadId && request.text === discussion.text, '原讨论请求已删除或改变。')
  ensure(taskInputsAvailable(previous, nodes), '任务依据或目标空间已移除，无法重试。')
  const taskId = newTaskId(management, command.nextId)
  ensure(!world.messages.some(message => message.id === taskId), '任务 ID 已被讨论消息使用。')
  appendQueuedTask(management, world, at, { id: taskId, title, capability, contextIds, scopeId, estimatedTokens,
    discussion: { ...discussion, retryOf: previous.id } })
}

function executionLease(leaseId) {
  ensure(leaseId !== undefined, '外部执行须提供执行租约。')
  return id(leaseId)
}

function matchExecutionLease(task, leaseId) {
  ensure(executionLease(leaseId) === task.leaseId, '执行租约已失效。')
}

function clearTaskBasisChanges(task) {
  delete task.staleContextIds
  delete task.staleExpirations
  delete task.stalePurpose
  delete task.staleRevision
}

function assignTask(management, command, world, nodes, at, judgmentActor, repositories) {
  const task = management.tasks.find(row => row.id === command.id)
  ensure(task?.status === 'queued' && !task.discussion, '只能分配尚未开始的普通任务。')
  const assigning = command.type === 'assign'
  const worker = assigning && assignableWorkers(management, task, nodes, repositories).find(row => row.id === command.workerId)
  ensure(assigning ? worker : task.assignment, assigning ? '当前 Worker 不符合分配条件。' : '该任务没有待执行的分配。')
  const reason = text(command.reason ?? '', 1000, '分配理由', judgmentActor !== undefined) ||
    (assigning ? '选择符合任务能力和空间要求的 Worker。' : '取消当前任务分配。')
  const decisionId = id(command.decisionId)
  const workerId = worker?.id ?? task.assignment.workerId
  const { model, environment } = worker || task.assignment
  let repository = task.assignment?.repository
  if (assigning) {
    const writable = environment === codexWriteTransport
    if (command.repositoryId !== undefined) {
      ensure(writable, '只有工作区写入任务需要选择执行文件夹。')
      const repositoryId = id(command.repositoryId)
      repository = repositories?.find(row => row.id === repositoryId)
      ensure(repository && repository.bindingId === command.repositoryBindingId,
        '工作目录绑定已变化，请重新选择当前项目的文件夹。')
      repository = { id: repository.id, directory: repository.directory, bindingId: repository.bindingId }
    } else {
      ensure(command.repositoryBindingId === undefined, '请同时指定项目文件夹。')
      ensure(!writable || !repositories?.length, '请确认此任务可以写入的项目文件夹。')
      repository = undefined
    }
  }
  const assignment = { workerId, model, environment, ...(repository && { repository }) }
  const workerName = worker?.name ?? management.workers.find(row => row.id === workerId)?.name ?? workerId
  const contextIds = unique([...task.contextIds, ...(task.scopeId === null ? [] : [task.scopeId])]).slice(0, 64)
  appendDecision(management, world, decisionId, at, { action: command.type, reason, contextIds,
    ...(judgmentActor && { author: judgmentActor }),
    taskAssignment: { ...assignment, taskId: task.id, title: task.title, workerName } })
  if (assigning) task.assignment = { ...assignment, decisionId, basisRevision: world.revision }
  else delete task.assignment
  clearTaskBasisChanges(task)
  task.updatedAt = at
  task.activity ??= []
  task.activity.push({ action: command.type, at, basisRevision: world.revision, workerId, decisionId })
}

function moveTask(management, command, world, nodes, at, repositories) {
  const task = management.tasks.find(row => row.id === command.id)
  ensure(task, '找不到任务。')
  const status = command.type
  const external = task.leaseId !== undefined || management.workers.some(worker => worker.id === task.workerId && worker.dispatch === 'external')
  const usedTokens = command.usedTokens === undefined ? undefined
    : count(command.usedTokens, 0, maxWorkerAttemptTokens, '实际用量')
  if (status === 'start' || status === 'resume') {
    ensure(task.status === (status === 'start' ? 'queued' : 'paused'), '当前任务无法开始或继续。')
    ensure(!taskBasisChange(task), '请先复核更新的任务依据。')
    ensure(task.contextIds.every(id => nodes.has(id)), '任务引用了已移除的对象。')
    ensure(task.scopeId === null || nodes.has(task.scopeId), '任务的目标空间已移除。')
    const workerId = status === 'resume' ? task.workerId : command.workerId
    const worker = availableWorkers(management, task).find(resource => workerId === undefined ? resource.dispatch !== 'external' : resource.id === workerId)
    ensure(worker, '当前没有满足能力、上下文、并发和额度的执行资源。')
    if (status === 'start') {
      ensure(task.assignment ? command.assignmentId === task.assignment.decisionId && assignmentMatchesWorker(task.assignment, worker)
        : command.assignmentId === undefined, '已确认的任务分配发生变化。')
    }
    const repository = task.assignment?.repository
    if (repository) {
      ensure(assignmentMatchesWorker(task.assignment, worker) && typeof command.workspace === 'string' &&
        command.workspace.length <= 1024 && repositoryIdentity(command.workspace) === repositoryIdentity(repository.directory),
        'Worker 的执行资源或工作目录与任务分配不符。')
    }
    if (worker.dispatch === 'external' && worker.environment === codexWriteTransport) {
      ensure(taskRepositoryCurrent(task, repositories) && (repository || !repositories?.length),
        '此任务须重新确认可写入的项目文件夹。')
    } else ensure(command.workspace === undefined, '只有工作区写入任务接受执行目录。')
    ensure(status !== 'resume' || worker.dispatch !== 'external' || command.executor === true, '由原执行端继续这个任务。')
    if (worker.dispatch === 'external') {
      const leaseId = executionLease(command.leaseId)
      ensure(!task.activity.some(entry => entry.leaseId === leaseId), '这个任务已经使用过该执行租约。')
      task.leaseId = leaseId
    } else ensure(command.leaseId === undefined, '只有外部执行资源可以领取执行租约。')
    task.workerId = worker.id
    task.status = 'running'
    if (status === 'start' || worker.dispatch === 'external') task.basisRevision = world.revision
  } else if (status === 'pause' || status === 'interrupt') {
    ensure(task.status === 'running', '只能暂停执行中的任务。')
    if (status === 'interrupt') ensure(external, '只能中断正在运行的外部任务。')
    if (usedTokens !== undefined) ensure(external && command.leaseId !== undefined, '只能由持有租约的执行端回报本次暂停用量。')
    if (command.leaseId !== undefined || (status === 'interrupt' && task.leaseId !== undefined)) {
      matchExecutionLease(task, command.leaseId)
    }
    task.status = 'paused'
    delete task.leaseId
  } else if (status === 'acknowledge') {
    ensure(task.status === 'paused' && taskBasisChange(task), '任务须先暂停，且存在待复核的依据。')
    ensure(taskInputsAvailable(task, nodes), '任务依据或目标空间已移除。请取消后按当前项目状态重新安排。')
    task.basisRevision = world.revision
    clearTaskBasisChanges(task)
  } else {
    const cancelling = status === 'cancel'
    ensure(cancelling ? task.status === 'queued' || active(task) : active(task), '当前状态无法结束任务。')
    if (!cancelling && (external || command.leaseId !== undefined)) {
      ensure(external && task.status === 'running', '只能回写仍在运行的外部任务。')
      matchExecutionLease(task, command.leaseId)
    }
    const evidenceIds = ids(command.evidenceIds ?? [], nodes, '回写证据')
    const result = text(command.result ?? '', 12_000, '执行结果', !cancelling)
    task.status = cancelling ? 'cancelled' : status === 'complete' ? 'completed' : 'failed'
    const basisChange = taskBasisChange(task)
    task.result = { text: result, evidenceIds, at, basisRevision: task.basisRevision ?? task.createdRevision, ...(basisChange && { basisChange }) }
    if (command.writeback !== undefined) {
      if (!external || task.discussion || status !== 'complete' || !task.leaseId) {
        throw new WorkerWritebackError('只有外部 Worker 已完成的普通任务可以提交结构化回写。')
      }
      task.result.writeback = { ...normalizeWorkerWriteback(command.writeback), recordedRevision: world.revision + 1 }
    }
    delete task.leaseId
  }
  if (usedTokens !== undefined) task.usedTokens = (task.usedTokens ?? 0) + usedTokens
  task.updatedAt = at
  task.activity.push({ action: status, at, basisRevision: world.revision, ...(task.workerId && { workerId: task.workerId }),
    ...(usedTokens !== undefined && { usedTokens }),
    ...((status === 'start' || status === 'resume') && task.leaseId && { leaseId: task.leaseId }) })
}

function pauseReviewedTask(management, command, world, nodes, at, judgmentActor) {
  ensure(command.leaseId === undefined && command.usedTokens === undefined, '暂停判断不能附带执行租约或用量回报。')
  const task = management.tasks.find(row => row.id === command.id)
  ensure(canSupervisePause(task), '只能复核暂停依据仍有效的普通运行任务。')
  const decisionId = id(command.decisionId)
  const reason = text(command.reason, 1000, '暂停理由')
  const { workerId, title, basisRevision: taskBasisRevision } = task
  const workerName = management.workers.find(row => row.id === workerId)?.name ?? workerId
  const contextIds = unique([...task.contextIds, ...(task.scopeId === null ? [] : [task.scopeId])]).slice(0, 64)
  appendDecision(management, world, decisionId, at, { action: 'pause', reason, contextIds,
    ...(judgmentActor && { author: judgmentActor }), taskPause: { taskId: task.id, title, workerId, workerName, taskBasisRevision } })
  moveTask(management, command, world, nodes, at)
  task.activity.at(-1).decisionId = decisionId
}

function publishWriteback(management, world, command, nodes, trusted) {
  ensure(trusted, '请通过对应 Worker 结果的协作提案采纳回写。')
  const task = management.tasks.find(row => row.id === command.id)
  const result = task?.result
  const draft = result?.writeback
  ensure(task?.status === 'completed' && draft && draft.recordedRevision === command.recordedRevision && draft.appliedRevision === undefined,
    '该 Worker 回写已变更或已经采纳。')
  ensure(!taskBasisChange(task) && !result.basisChange, '执行依据已变化，请用当前依据重新验证回写。')
  const evidenceIds = ids(command.evidenceIds, nodes, '回写证据')
  result.evidenceIds = unique([...result.evidenceIds, ...evidenceIds])
  draft.irIds = ids(command.irIds, nodes, '回写 IR')
  const experimentIds = ids(command.experimentIds ?? [], nodes, '回写实验')
  ensure(experimentIds.every(id => nodes.get(id)?.kind === 'experiment' && nodes.get(id).experiment), '回写须引用真实的实验对象。')
  if (experimentIds.length) draft.experimentIds = experimentIds
  draft.appliedRevision = world.revision + 1
}

function reviewTaskBasis(management, command, world, nodes, at, judgmentActor) {
  const task = management.tasks.find(row => row.id === command.id)
  const observed = taskBasisChange(task)
  const { disposition } = command
  ensure(observed && observed.revision === command.observedRevision, '任务依据已更新，请重新查看影响范围。')
  ensure(taskBasisOptions(task).includes(disposition), '当前任务状态无法采用该决策。')
  const latest = management.decisions.findLast(row => row.taskReview?.taskId === task.id)?.taskReview
  ensure(disposition === 'pause' || disposition === 'replan' || !reviewsCurrentBasis(task, observed, latest), '已经处理该版本的任务依据。')
  ensure(judgmentActor === undefined || judgmentAuthors.has(judgmentActor), 'AI 管理判断须通过协作提案交给用户核对。')
  const reason = text(command.reason ?? '', 1000, '决策理由', judgmentActor !== undefined) || basisDispositions[disposition]
  const contextIds = unique([...task.contextIds, ...(task.scopeId === null ? [] : [task.scopeId]), ...observed.contextIds]).slice(0, 64)
  appendDecision(management, world, command.decisionId, at, { action: 'task-review', reason,
    contextIds, ...(judgmentActor && { author: judgmentActor }),
    taskReview: { taskId: task.id, title: task.title, disposition, observed, taskBasisRevision: task.basisRevision } })
  if ((disposition === 'pause' || disposition === 'replan') && task.status === 'running') {
    moveTask(management, { type: 'pause', id: task.id }, world, nodes, at)
  }
  if (disposition === 'replan') moveTask(management, { type: 'acknowledge', id: task.id }, world, nodes, at)
}

export function applyManagementCommand(world, command, { now = Date.now(), executionPool, workerListeners, judgmentActor,
  automated = false, workerWriteback = false, executionRepositories, readHistorical } = {}) {
  checkCommand(command)
  const management = structuredClone(observeTaskExpirations(world, now) ?? initial())
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const at = new Date(now).toISOString()
  switch (command.type) {
    case 'review': record(management, world, command, at, { executionPool, workerListeners, executionRepositories, readHistorical, judgmentActor, automated }); break
    case 'taskReview': reviewTaskBasis(management, command, world, nodes, at, judgmentActor); break
    case 'assign':
    case 'unassign': assignTask(management, command, world, nodes, at, judgmentActor, executionRepositories); break
    case 'publishWriteback': publishWriteback(management, world, command, nodes, workerWriteback); break
    case 'observe':
      ensure(typeof command.enabled === 'boolean', '请指定是否持续观察。')
      management.reviewEnabled = command.enabled
      if (!command.enabled) delete management.observation
      else if (!world.management?.reviewEnabled) management.observation = {
        firstRevision: world.revision + 1, lastRevision: world.revision + 1, objectIds: [], outlineChanged: false,
      }
      break
    case 'feedback': feedback(management, command, at, world.revision + 1); break
    case 'configure': management.resources = { concurrency: count(command.concurrency, 1, 64, '项目并发'),
      tokenBudget: command.tokenBudget === null ? null : count(command.tokenBudget, 0, 1_000_000_000, '项目额度') }; break
    case 'worker': updateWorker(management, command, nodes); break
    case 'enqueue': enqueue(management, command, world, nodes, at); break
    case 'retryDiscussion':
      ensure(!judgmentActor && !automated, '请由用户在讨论中明确重试。')
      retryDiscussion(management, command, world, nodes, at)
      break
    case 'pause':
      if (command.decisionId !== undefined || command.reason !== undefined) pauseReviewedTask(management, command, world, nodes, at, judgmentActor)
      else moveTask(management, command, world, nodes, at, executionRepositories)
      break
    default: moveTask(management, command, world, nodes, at, executionRepositories)
  }
  return management
}

function changedRows(before = [], after = [], value = JSON.stringify) {
  const previous = new Map(before.map(row => [row.id, row]))
  const current = new Map(after.map(row => [row.id, row]))
  return unique([...previous.keys(), ...current.keys()]).filter(id => value(previous.get(id)) !== value(current.get(id)))
}

function latestIds(previous = [], ids, limit) {
  const updated = new Set(ids)
  return [...previous.filter(id => !updated.has(id)), ...updated].slice(-limit)
}

function changedPurposeInputs(previous, next, dirty) {
  const before = projectPurposeBasis(previous), after = projectPurposeBasis(next)
  return unique([...before, ...after].flatMap(id => {
    const causes = [...dirty.get(id) ?? []]
    if (before.has(id) !== after.has(id)) causes.push(id)
    return causes
  }))
}

export function observeManagementChanges(previous, next, pendingReplyId) {
  const management = next.management
  if (!management) return undefined
  const lastRevision = previous.revision + 1
  const previousTasks = new Map(previous.management?.tasks?.map(task => [task.id, task]))
  const archivedResults = archivedResultIds(management)
  const completedResult = task => {
    if (task.status !== 'completed' || !task.result || archivedResults.has(task.id)) return false
    const approved = task.result.writeback?.appliedRevision
    // Adopting a report can update its own input objects in the same commit.
    return approved !== lastRevision || approved === previousTasks.get(task.id)?.result?.writeback?.appliedRevision
  }
  const tracksBasis = task => active(task) || task.status === 'queued' && task.assignment || completedResult(task)
  if (!management.reviewEnabled && !management.tasks.some(tracksBasis) && !previous.management?.tasks?.some(active)) return management
  const { changed, affected } = semanticRevisionChanges(previous, next)
  const outlineChanged = (previous.outline?.title ?? '') !== (next.outline?.title ?? '') || (previous.outline?.text ?? '') !== (next.outline?.text ?? '')
  const observed = management.observation
  const dirty = new Map(changed.map(item => [item.id, new Set([item.id])]))
  for (const item of affected) {
    if (!dirty.has(item.id)) dirty.set(item.id, new Set())
    dirty.get(item.id).add(item.sourceId)
  }
  let priorScopes, currentScopes, purposeInputs
  const tasks = management.tasks.map(task => {
    const before = previousTasks.get(task.id)
    const justFinished = finished(task) && before && active(before)
    if (!tracksBasis(task) && !justFinished) return task
    const basisIds = task.result?.writeback ? [...workerWritebackContextIds(task)] : [...task.contextIds, task.scopeId]
    purposeInputs ??= changedPurposeInputs(previous, next, dirty)
    const affectedIds = [...purposeInputs, ...basisIds.flatMap(id => [...dirty.get(id) ?? []])]
    if (task.scopeId && !task.contextIds.length) {
      priorScopes ??= semanticScopeBasis(previous.nodes)
      currentScopes ??= semanticScopeBasis(next.nodes)
      const before = new Set(priorScopes(task.scopeId).ids)
      const after = new Set(currentScopes(task.scopeId).ids)
      for (const id of unique([...before, ...after])) {
        if (before.has(id) !== after.has(id)) affectedIds.push(id)
        affectedIds.push(...dirty.get(id) ?? [])
      }
    }
    if (!affectedIds.length && !outlineChanged) return task
    const nextTask = { ...task, staleRevision: lastRevision, staleContextIds: unique([...task.staleContextIds ?? [], ...affectedIds]),
      ...(outlineChanged && { stalePurpose: true }) }
    if (justFinished && nextTask.result) nextTask.result = { ...nextTask.result, basisChange: taskBasisChange(nextTask) }
    return nextTask
  })
  if (!management.reviewEnabled) return { ...management, tasks }
  const reviewChanges = changedRows(previous.questionReviews, next.questionReviews, row => row?.revision)
  const verificationChanges = changedRows(previous.verificationReviews, next.verificationReviews, row => row?.revision)
  const objectIds = [...dirty.keys(), ...reviewChanges, ...verificationChanges]
  const messageIds = changedRows(previous.messages, next.messages, row => row !== undefined)
  if (pendingReplyId) messageIds.push(pendingReplyId)
  const threadIds = changedRows(previous.threads, next.threads, row => row !== undefined)
  const taskIds = changedRows(previous.management?.tasks, tasks)
  const workerIds = changedRows(previous.management?.workers, management.workers)
  const resourcesChanged = JSON.stringify(previous.management?.resources ?? initial().resources) !== JSON.stringify(management.resources)
  if (!objectIds.length && !outlineChanged && !messageIds.length && !threadIds.length &&
    !taskIds.length && !workerIds.length && !resourcesChanged) return { ...management, tasks }
  const observation = {
    firstRevision: observed?.firstRevision ?? lastRevision, lastRevision,
    objectIds: latestIds(observed?.objectIds, objectIds, 256),
    outlineChanged: Boolean(outlineChanged || observed?.outlineChanged),
  }
  for (const [key, ids] of Object.entries({ taskIds, workerIds, threadIds, messageIds })) {
    if (ids.length || observed?.[key]?.length) observation[key] = latestIds(observed?.[key], ids, 64)
  }
  if (resourcesChanged || observed?.resourcesChanged) observation.resourcesChanged = true
  return { ...management, observation, tasks }
}
