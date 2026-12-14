import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { InputError } from './src/project.mjs'
import { describeChanges } from './server-project-history.mjs'
import { basisDispositions, codexReadTransport, codexWriteTransport, nativeCodexWorker } from './src/management.mjs'
import { semanticRevisionChanges } from './src/project-semantics.mjs'
import { prepareExperimentEvidence, previewExperimentChanges, validateExperimentRequest } from './server-experiments.mjs'
import { sweepEvidenceSources } from './src/experiment-sweep-conditions.mjs'
import { candidateProjection, proposalStructure } from './server-proposal-structure.mjs'
import { canRenewProposal, planProposalRenewal } from './server-proposal-renewal.mjs'
import { activityLabels, activityTargetLimit, activityTargets } from './src/collaboration-activity.mjs'
import { scopeData, viewportBounds } from './src/canvas-projection.mjs'
import { proposalRelationEndpoints } from './src/proposal-targets.mjs'

const presenceLifetime = 30_000
const sharedCameraLifetime = 5 * 60_000
const screenshotLifetime = 5 * 60_000
const proposalLimit = 32
const participantsLimit = 24
const workerListenerLimit = 128
const workerListenerModes = ['assigned', 'discussion']
const actors = new Set(['user', 'agent', 'gpt', 'codex'])
const aiActors = new Set(['agent', 'gpt', 'codex'])
export const isId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/.test(value)

export class CollaborationError extends Error {
  constructor(status, message, details = {}) {
    super(message)
    this.status = status
    this.details = details
  }
}

function textField(value, length) {
  return value === undefined || (typeof value === 'string' && value.length <= length)
}

function validCamera(camera) {
  return camera === undefined || (camera && [camera.x, camera.y, camera.z].every(Number.isFinite) && camera.z > 0)
}

function copyViewport(viewport) {
  return viewport && { width: viewport.width, height: viewport.height }
}

function validActivity(activity) {
  return activity == null || (typeof activity === 'object' && !Array.isArray(activity) &&
    Object.keys(activity).every(key => key === 'kind' || key === 'ids') &&
    typeof activity.kind === 'string' && Object.hasOwn(activityLabels, activity.kind) &&
    Array.isArray(activity.ids) && activity.ids.length <= activityTargetLimit && activity.ids.every(isId))
}

function screenshotFrom(screenshot, world, view, now) {
  const { mimeType, data } = screenshot ?? {}
  if (!['image/jpeg', 'image/png'].includes(mimeType) || typeof data !== 'string' ||
      data.length > 1_000_000 || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
      !Number.isSafeInteger(screenshot.revision) || screenshot.revision < 0 || screenshot.revision > world.revision) {
    throw new InputError('请提供有效的 PNG 或 JPEG 截图及其画布版本。')
  }
  const capture = screenshot.view
  const capturedView = capture === undefined ? view : capture
  if (capture !== undefined) {
    if (!capture || screenshot.projectId !== world.id || capture.scope !== view.scope || !capture.camera ||
        !validCamera(capture.camera) || (capture.viewport !== undefined && !viewportBounds(capture.camera, capture.viewport)) ||
        !Array.isArray(capture.selection) || capture.selection.length > 200 ||
        !capture.selection.every(isId)) {
      throw new InputError('截图的项目、空间、视角或选区无效。')
    }
    if (screenshot.revision !== world.revision) {
      throw new CollaborationError(409, '画布版本已变化，请重新分享截图。', { revision: world.revision })
    }
  }
  const bytes = Buffer.from(data, 'base64')
  const signature = mimeType === 'image/png' ? '89504e470d0a1a0a' : 'ffd8ff'
  if (!bytes.subarray(0, signature.length / 2).equals(Buffer.from(signature, 'hex'))) {
    throw new InputError('截图内容与声明格式不符。')
  }
  const camera = capturedView.camera && { x: capturedView.camera.x, y: capturedView.camera.y, z: capturedView.camera.z }
  return { data, mimeType, revision: screenshot.revision, capturedAt: new Date(now).toISOString(),
    scope: capturedView.scope, camera, ...(capturedView.viewport && { viewport: copyViewport(capturedView.viewport) }),
    selection: [...new Set(capturedView.selection)] }
}

export function proposalExperimentEvidence(proposal, committedWorld) {
  if (!proposal.experimentRun) return
  const planned = proposal.patch?.nodes ?? []
  const rows = committedWorld?.nodes ?? planned
  const find = id => rows.find(node => node.id === id)
  const isTrial = node => node?.kind === 'evidence' && !node.sourceId && Boolean(node.experimentRun)
  const sourceObject = (node, sourceId) => node.sources?.find(source => source.id === sourceId)?.objectId
  if (proposal.experimentRun.sweep) {
    const proposedSummary = planned.find(node => sweepEvidenceSources(node)?.[0].experimentSweep)
    const summary = proposedSummary && find(proposedSummary.id)
    const sources = sweepEvidenceSources(summary)
    if (!sources?.[0].experimentSweep) return
    const [baseline, ...references] = sources
    const trials = references.map(({ objectId }) => find(objectId))
    if (!trials.every((node, index) => isTrial(node) && node.parentId === summary.id &&
      node.experimentRun.recordedAt === references[index].experimentReference.recordedAt)) return
    const experimentId = sourceObject(trials[0], 'experiment')
    return { id: summary.id, scopeId: summary.parentId ?? null, referenceEvidenceId: baseline.objectId,
      ...(isId(experimentId) && { experimentId }),
      trials: trials.map(({ id, experimentRun }) => ({ id, recordedAt: experimentRun.recordedAt })) }
  }
  const first = planned.find(isTrial)
  const node = first && find(first.id)
  if (!isTrial(node)) return
  const experimentId = sourceObject(node, 'experiment')
  const referenceEvidenceId = sourceObject(node, 'reference-run')
  return { id: node.id, scopeId: node.parentId ?? null, recordedAt: node.experimentRun.recordedAt,
    ...(isId(experimentId) && { experimentId }), ...(isId(referenceEvidenceId) && { referenceEvidenceId }) }
}

function proposalAt(proposal, revision) {
  const { patch, experimentRun, submittedPatch, predecessorReviewId, ...row } = proposal
  const experimentEvidence = proposalExperimentEvidence(proposal)
  return { ...row, stale: row.basedOnRevision !== revision, ...(canRenewProposal(proposal) && { renewable: true }),
    ...(experimentEvidence && { experimentEvidence }) }
}

export function proposalIdentity(proposal) {
  const { id, actor, reviewId, basedOnRevision, createdAt, workerResult, managementReview, changes } = proposal
  const subject = [workerResult?.taskTitle, managementReview?.title, changes?.[0]?.title]
    .find(title => typeof title === 'string' && title.trim())
    ?.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160).toWellFormed()
  const taskId = workerResult?.taskId ?? managementReview?.taskReview?.taskId ?? managementReview?.taskAssignment?.taskId ??
    managementReview?.taskPause?.taskId
  return { id, actor, ...(reviewId && { reviewId }), basedOnRevision, createdAt,
    ...(proposal.managerOrigin && { managerOrigin: proposal.managerOrigin }),
    ...(subject && { subject }), ...(isId(taskId) && { taskId }) }
}

function summarizeProposal(proposal, revision) {
  const { experimentChanges, ...row } = proposalAt(proposal, revision)
  const { workerResult } = row
  const relationEndpoints = row.relationEndpoints ?? Object.fromEntries(row.changes.filter(change => change.collection === 'relations')
    .map(change => [change.id, proposalRelationEndpoints(change)]).filter(([, endpoints]) => endpoints.length))
  return { ...row, changes: row.changes.map(({ diff, ...change }) => change),
    ...(Object.keys(relationEndpoints).length && { relationEndpoints }), ...(workerResult && {
    workerResult: { taskId: workerResult.taskId, taskTitle: workerResult.taskTitle, basisRevision: workerResult.basisRevision,
      evidenceCount: workerResult.evidenceCount, irCount: workerResult.irCount, experimentCount: workerResult.experimentCount },
  }) }
}

function proposalEffects(current, next, changes) {
  const changedNodes = new Set(changes.filter(change => change.collection === 'nodes').map(change => change.id))
  const experiments = previewExperimentChanges(current, next, changedNodes)
  const affectedViews = next.nodes.filter(node => !changedNodes.has(node.id) && changedNodes.has(node.sourceId))
    .map(node => ({ id: node.id, sourceId: node.sourceId, space: node.parentId }))
  const before = new Map(current.relations.map(row => [row.id, row]))
  const after = new Map(next.relations.map(row => [row.id, row]))
  const relationEndpoints = Object.fromEntries(changes.filter(change => change.collection === 'relations').map(change => {
    const endpointIds = new Set()
    for (const relation of [before.get(change.id), after.get(change.id)]) {
      if (relation) { endpointIds.add(relation.from); endpointIds.add(relation.to) }
    }
    return [change.id, [...endpointIds]]
  }))
  return { changes, affectedViews, impact: semanticRevisionChanges(current, next),
    ...(Object.keys(relationEndpoints).length && { relationEndpoints }),
    ...(experiments.total && { experimentChanges: experiments.items, experimentChangeCount: experiments.total }) }
}

// Positions and node contents are two aspects of the same candidate object.  The
// review still covers the exact same set of object/edge/group operations after an edit.
function canvasSubjects(changes) {
  const result = new Map()
  for (const { collection, id, operation } of changes) {
    if (!['nodes', 'positions', 'relations', 'groups'].includes(collection)) continue
    const key = (collection === 'positions' ? 'nodes' : collection) + ':' + id
    if (collection !== 'positions' || !result.has(key)) result.set(key, collection === 'positions' ? 'update' : operation)
  }
  return result
}

function checkEditScope(previous, patch, changes) {
  const subjects = canvasSubjects(previous.changes)
  const scopeError = () => new CollaborationError(409, '修改候选时须保留已审阅的对象 ID 和操作类型；其他变更请另建提案。')
  if(!isDeepStrictEqual(previous.patch.outline,patch.outline))throw scopeError()
  if (!isDeepStrictEqual(subjects, canvasSubjects(changes))) throw scopeError()
  for (const [key, collection, remove] of [['nodes', 'nodes'], ['positions', 'nodes'], ['relations', 'relations'], ['groups', 'groups'],
    ['removeNodes', 'nodes', true], ['removeRelations', 'relations', true], ['removeGroups', 'groups', true]]) {
    for (const entry of patch[key] ?? []) {
      const action = subjects.get(collection + ':' + (remove ? entry : entry.id))
      if (!action || (remove && action !== 'remove')) throw scopeError()
    }
  }
  // These fields record where data came from or the actual execution record,
  // not an editable interpretation. Do not silently substitute new provenance.
  const provenance = node => Object.fromEntries(['sourceId', 'sources', 'experimentRun']
    .filter(key => Object.hasOwn(node, key)).map(key => [key, node[key]]))
  const previousNodes = new Map((previous.patch.nodes ?? []).map(node => [node.id, provenance(node)]))
  const nextNodes = new Map((patch.nodes ?? []).map(node => [node.id, provenance(node)]))
  for (const id of new Set([...previousNodes.keys(), ...nextNodes.keys()])) {
    if (!isDeepStrictEqual(previousNodes.get(id) ?? {}, nextNodes.get(id) ?? {})) {
      throw new CollaborationError(403, '不能在修改候选时改写来源或已记录的实验运行。')
    }
  }
}

function publicRenewal({ patch, changes, ...result }) {
  return { ...result, ...(changes && { changeCount: changes.length }) }
}

function listenerConfiguration({ model, environment, capabilities, scopeIds, concurrency }) {
  return { model, environment, capabilities, scopeIds, concurrency }
}

export function createCollaboration({ readProject, readHistorical, preview, commit, storage, liveWorkers = () => [],
  runningWorkers = () => new Map(), workerListenerMs = presenceLifetime, workerListenerClock = Date.now,
  presenceClock = () => Date.now(), onWorkerListenersChanged = () => {} }) {
  const participants = new Map()
  const workerListeners = new Map()
  const streams = new Map()
  let attentionOrder = 0
  let listenerDeadline, listenerChange
  let planRevision
  const renewalPlans=new Map()
  function reviewPlan(proposal,world) {
    if(!canRenewProposal(proposal)||proposal.basedOnRevision===world.revision)return null
    if(planRevision!==world.revision){planRevision=world.revision;renewalPlans.clear()}
    const key=proposal.id+':'+proposal.reviewId
    if(!renewalPlans.has(key)){
      if(renewalPlans.size>=proposalLimit*2)renewalPlans.clear()
      try { renewalPlans.set(key,planProposalRenewal(proposal,readHistorical(proposal.basedOnRevision),world,{humanReview:true})) }
      catch(error){
        console.warn('Could not project candidate '+proposal.id,error.message)
        renewalPlans.set(key,{status:'unavailable',reason:'proposal-cannot-be-replayed',basisRevision:proposal.basedOnRevision,currentRevision:world.revision})
      }
    }
    return renewalPlans.get(key)
  }
  function settleReflected(world) {
    for(const proposal of storage.list()) {
      // A fully reflected draft no longer needs a second approval. Keep
      // its review version and record why it closed, without claiming that
      // the user accepted that particular proposal.
      try {
        if(reviewPlan(proposal,world)?.status==='redundant')storage.dismiss(proposal,'already-reflected')
      } catch(error){console.warn('Could not reconcile candidate '+proposal.id,error.message)}
    }
  }

  function releaseStream(stream) {
    clearInterval(streams.get(stream))
    streams.delete(stream)
  }

  function endStream(stream) {
    releaseStream(stream)
    stream.shouldKeepAlive = false
    if (!stream.destroyed && !stream.writableEnded) {
      const socket = stream.socket
      stream.end(() => socket?.end())
    }
  }

  function broadcast(event, data = {}) {
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const stream of streams.keys()) {
      if (stream.writableEnded || stream.destroyed) releaseStream(stream)
      else if (!stream.write(message)) endStream(stream)
    }
  }

  function hasListenerCoverage({ workerId, mode, assignedRepositoryId }) {
    for (const row of workerListeners.values()) {
      if (row.workerId === workerId && row.mode === mode &&
        (assignedRepositoryId === undefined || row.assignedRepositoryId === assignedRepositoryId)) return true
    }
    return false
  }

  function listenerModesChanged() {
    broadcast('collaboration')
    if (listenerChange) return
    listenerChange = setImmediate(() => {
      listenerChange = undefined
      onWorkerListenersChanged()
    })
    listenerChange.unref()
  }

  function watchListenerDeadline() {
    const deadline = Math.min(Infinity, ...[...workerListeners.values()].map(row => row.expiresAt))
    if (listenerDeadline?.deadline === deadline) return
    clearTimeout(listenerDeadline?.timer)
    listenerDeadline = undefined
    if (!Number.isFinite(deadline)) return
    const timer = setTimeout(() => {
      listenerDeadline = undefined
      pruneListeners()
      watchListenerDeadline()
    }, Math.min(2_147_483_647, Math.max(1, deadline - workerListenerClock())))
    timer.unref()
    listenerDeadline = { deadline, timer }
  }

  function pruneListeners(world) {
    if (!workerListeners.size) return
    const workers = new Map(((world ?? readProject()).management?.workers ?? []).map(worker => [worker.id, worker]))
    const now = workerListenerClock()
    const removed = []
    for (const [id, row] of workerListeners) {
      const worker = workers.get(row.workerId)
      if (row.expiresAt > now && nativeCodexWorker(worker) &&
          isDeepStrictEqual(row.configuration, listenerConfiguration(worker))) continue
      workerListeners.delete(id)
      removed.push(row)
    }
    if (!removed.length) return
    watchListenerDeadline()
    if (removed.some(row => !hasListenerCoverage(row))) listenerModesChanged()
  }

  function workerListenerStates(world) {
    const active = runningWorkers(world)
    const coverage = new Map()
    for (const { workerId, mode, assignedRepositoryId } of workerListeners.values()) {
      if (!coverage.has(workerId)) coverage.set(workerId, { modes: new Set(), repositories: new Set() })
      const { modes, repositories } = coverage.get(workerId)
      modes.add(mode)
      if (assignedRepositoryId !== undefined) repositories.add(assignedRepositoryId)
    }
    return (world.management?.workers ?? []).filter(nativeCodexWorker).map(({ id: workerId }) => {
      const worker = coverage.get(workerId)
      const modes = workerListenerModes.filter(mode => worker?.modes.has(mode))
      const assignedRepositoryIds = worker?.repositories.size ? [...worker.repositories].sort() : undefined
      const running = active.get(workerId) ?? 0
      return { workerId, state: running ? 'busy' : modes.length ? 'idle' : 'offline', modes, running,
        ...(assignedRepositoryIds && { assignedRepositoryIds }) }
    })
  }

  function prune(world, now = presenceClock()) {
    let changed = false
    for (const [id, row] of participants) {
      const inactive = now - Date.parse(row.updatedAt) >= presenceLifetime
      if (row.cameraExpiresAt && Date.parse(row.cameraExpiresAt) <= now) {
        delete row.camera
        delete row.viewport
        delete row.cameraExpiresAt
        changed = true
      }
      if (inactive && !row.cameraExpiresAt) {
        participants.delete(id)
        if (!row.left) changed = true
        continue
      }
      if (inactive && row.online) {
        row.online = false
        delete row.activity
        delete row.status
        changed = true
      }
      if (row.screenshot && now - Date.parse(row.screenshot.capturedAt) > screenshotLifetime) {
        delete row.screenshot
        changed = true
      }
    }
    pruneListeners(world)
    if (changed) broadcast('collaboration')
  }

  function snapshot(revision, world = readProject()) {
    prune(world)
    const rows = new Map(participants)
    for (const worker of liveWorkers(world)) {
      const presence = rows.get(worker.id)
      const view = presence?.actor === 'codex' ? presence : {}
      rows.set(worker.id, { ...view, ...worker, online: true,
        ...(view.camera && { scope: view.scope, selection: view.selection }) })
    }
    const present = Array.from(rows.values()).filter(row => !row.left).sort((left, right) => {
      const humansFirst = Number(right.actor === 'user') - Number(left.actor === 'user')
      if (humansFirst || left.actor !== 'user') return humansFirst
      return Number(right.foreground === true) - Number(left.foreground === true) || right.attention - left.attention || left.id.localeCompare(right.id)
    })
    const knownNodes = new Set(world.nodes.map(node => node.id))
    const scopeTargets = new Map()
    const visibleTargets = scope => {
      if (!scopeTargets.has(scope)) {
        const { nodes, relations } = scopeData(world, scope)
        scopeTargets.set(scope, new Set([...nodes, ...relations].map(item => item.id)))
      }
      return scopeTargets.get(scope)
    }
    const { items: proposalReceipts, total: proposalReceiptCount } = storage.receipts(0, 8)
    return {
      participants: present.map(({ screenshot, attention, sequence, activity, ...row }) => {
        if (row.selection.length && !row.execution) {
          const visible = row.scope === null || knownNodes.has(row.scope) ? visibleTargets(row.scope) : knownNodes
          row.selection = row.selection.filter(id => visible.has(id))
        }
        if (activity) {
          const ids = activity.ids.filter(id => visibleTargets(row.scope).has(id))
          row.activity = { kind: activity.kind, ids }
        }
        if (screenshot) {
          const { data, ...description } = screenshot
          row.screenshot = description
        }
        return row
      }),
      workerListeners: workerListenerStates(world),
      proposals: storage.list().flatMap(proposal => {
        const plan=reviewPlan(proposal,world)
        if(plan?.status==='redundant')return []
        const summary=summarizeProposal(proposal,revision??world.revision)
        return [{...summary,...(plan&&{reviewState:plan.status}),
          ...(plan?.changes&&{remainingChanges:plan.changes.map(({diff,...change})=>change)})}]
      }),
      proposalReceipts, proposalReceiptCount,
    }
  }

  function savePresence(id, row) {
    if (!participants.has(id) && participants.size >= participantsLimit * 2) {
      const oldestLeave = Array.from(participants.values()).filter(entry => entry.left)
        .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))[0]
      participants.delete(oldestLeave.id)
    }
    participants.set(id, row)
  }

  return {
    snapshot,
    listenerSnapshot(world = readProject()) {
      pruneListeners(world)
      return workerListenerStates(world)
    },
    hasWorkerListeners: () => workerListeners.size !== 0,
    close() {
      clearTimeout(listenerDeadline?.timer)
      clearImmediate(listenerChange)
      for (const stream of streams.keys()) endStream(stream)
    },
    eventStreamCount: () => streams.size,
    workerListener(input, { assignedRepositoryId } = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('Worker 监听会话操作无效。')
      const { action, workerId, mode, listenerId, ...configuration } = input
      const world = readProject()
      prune(world)
      if (action === 'register') {
        if (!isId(workerId) || !workerListenerModes.includes(mode) || listenerId !== undefined) throw new InputError('请提供 Worker ID 和监听模式。')
        const worker = world.management?.workers.find(row => row.id === workerId)
        if (!nativeCodexWorker(worker) || !isDeepStrictEqual(listenerConfiguration(worker), configuration) ||
            (mode === 'discussion' && (worker.environment !== codexReadTransport || !worker.capabilities.includes('research'))) ||
            (assignedRepositoryId !== undefined && (mode !== 'assigned' || worker.environment !== codexWriteTransport || !isId(assignedRepositoryId)))) {
          throw new CollaborationError(409, 'Worker 的登记与监听配置不匹配。', { code: 'worker-listener-registration' })
        }
        if (workerListeners.size >= workerListenerLimit) throw new CollaborationError(429, '本项目的 Worker 监听会话数量已达上限。')
        const id = randomUUID()
        const expiresAt = workerListenerClock() + workerListenerMs
        const row = { workerId, mode, configuration, expiresAt, assignedRepositoryId }
        const wasOnline = hasListenerCoverage(row)
        workerListeners.set(id, row)
        watchListenerDeadline()
        if (!wasOnline) listenerModesChanged()
        return { listenerId: id, expiresAt }
      }
      if (!['heartbeat', 'leave'].includes(action) || !isId(listenerId) ||
          Object.keys(input).some(key => !['action', 'listenerId'].includes(key))) throw new InputError('Worker 监听会话操作无效。')
      if (action === 'leave') {
        const row = workerListeners.get(listenerId)
        if (!row) return { left: false }
        workerListeners.delete(listenerId)
        watchListenerDeadline()
        if (!hasListenerCoverage(row)) listenerModesChanged()
        return { left: true }
      }
      const row = workerListeners.get(listenerId)
      if (!row) throw new CollaborationError(409, 'Worker 监听会话已过期或登记已变化。', { code: 'worker-listener-missing' })
      row.expiresAt = workerListenerClock() + workerListenerMs
      watchListenerDeadline()
      return { expiresAt: row.expiresAt }
    },
    attach(stream, revision) {
      if (streams.size >= 24) throw new CollaborationError(429, '实时连接数量已达上限。')
      stream.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
      stream.write(`retry: 1200\nevent: project\ndata: ${JSON.stringify({ revision })}\n\n`)
      const heartbeat = setInterval(() => {
        prune()
        if (stream.writableEnded || stream.destroyed) releaseStream(stream)
        else if (!stream.write(': heartbeat\n\n')) endStream(stream)
      }, 10_000)
      heartbeat.unref()
      streams.set(stream, heartbeat)
      stream.once('close', () => releaseStream(stream))
    },
    projectChanged(revision) {
      const hadPending=storage.count()>0
      if(hadPending)settleReflected(readProject())
      broadcast('project', { revision })
      if (hadPending) broadcast('collaboration')
    },
    progressChanged() { broadcast('collaboration') },
    executionPoolChanged() { broadcast('collaboration') },
    retireWorker(id) {
      if (participants.get(id)?.actor === 'codex') participants.delete(id)
      broadcast('collaboration')
    },
    presence(input, fromAI = false) {
      const { id, actor, name, scope, selection, camera, viewport, status, activity, screenshot, action, foreground, engaged, sequence } = input ?? {}
      const leaving = action === 'leave'
      const humanUpdate = !fromAI && actor === 'user'
      const hasHumanSignals = foreground !== undefined || engaged !== undefined || sequence !== undefined
      const leaveFields = fromAI ? ['id', 'actor', 'action', 'projectId'] : ['id', 'actor', 'action', 'sequence']
      const validAttention = (foreground === undefined || typeof foreground === 'boolean') &&
        (engaged === undefined || typeof engaged === 'boolean') && (engaged !== true || foreground === true)
      const validSequence = sequence === undefined || Number.isSafeInteger(sequence) && sequence > 0
      if (!isId(id) || !(fromAI ? aiActors : actors).has(actor) || (action !== undefined && !leaving) ||
          (hasHumanSignals && !humanUpdate) || !validAttention || !validSequence ||
          (leaving && ((!fromAI && (!humanUpdate || sequence === undefined)) ||
            Object.keys(input).some(key => !leaveFields.includes(key)))) ||
          (!leaving && (!(scope === null || isId(scope)) || !Array.isArray(selection) ||
            selection.length > 200 || !selection.every(isId) || !textField(name, 100) || !textField(status, 500) ||
            !validCamera(camera) || (viewport !== undefined && !viewportBounds(camera, viewport)) ||
            !validActivity(activity) || (screenshot !== undefined && actor !== 'user')))) {
        throw new InputError('参与者、视角、选区或活动格式无效。')
      }
      const now = presenceClock()
      prune(undefined, now)
      const previous = participants.get(id)
      if (previous && previous.actor !== actor) throw new CollaborationError(409, '参与者 ID 已被占用。')
      if (previous?.sequence !== undefined && (sequence === undefined || sequence <= previous.sequence)) return snapshot()
      const updatedAt = new Date(now).toISOString()
      if (leaving) {
        if (fromAI) participants.delete(id)
        else savePresence(id, { id, actor, sequence, left: true, updatedAt })
        if (previous && !previous.left) broadcast('collaboration')
        return snapshot()
      }
      if ((!previous || previous.left) && Array.from(participants.values()).filter(row => !row.left).length >= participantsLimit) {
        throw new CollaborationError(429, '参与者数量已达上限。')
      }
      const row = { id, actor, name, scope, selection: [...new Set(selection)], online: true,
        camera: camera && { x: camera.x, y: camera.y, z: camera.z }, ...(viewport && { viewport: copyViewport(viewport) }), status }
      if (fromAI && camera) row.cameraExpiresAt = new Date(now + sharedCameraLifetime).toISOString()
      else if (fromAI && previous?.cameraExpiresAt && scope === previous.scope) {
        row.camera = previous.camera
        if (previous.viewport) row.viewport = previous.viewport
        row.cameraExpiresAt = previous.cameraExpiresAt
      }
      if (activity && foreground !== false) row.activity = { kind: activity.kind, ids: activityTargets(activity.ids) }
      if (screenshot !== null) row.screenshot = screenshot === undefined ? previous?.screenshot
        : screenshotFrom(screenshot, readProject(), row, now)
      if (humanUpdate) {
        row.foreground = foreground ?? previous?.foreground
        const legacyViewChanged = sequence === undefined && (scope !== previous?.scope || !isDeepStrictEqual(row.selection, previous?.selection))
        row.attention = engaged || (foreground === true && previous?.foreground !== true) || legacyViewChanged
          ? ++attentionOrder : previous?.attention ?? 0
      }
      const { updatedAt: previousAt, sequence: previousSequence, ...priorState } = previous ?? {}
      savePresence(id, { ...row, sequence, updatedAt })
      if (!isDeepStrictEqual(priorState, row)) broadcast('collaboration')
      return snapshot()
    },
    screenshot(id) {
      if (!isId(id)) throw new InputError('参与者 ID 格式无效。')
      prune()
      const image = participants.get(id)?.screenshot
      if (!image) throw new CollaborationError(404, '没有该参与者目前分享的截图。')
      return image
    },
    propose({ id, actor = 'agent', patch, experimentRun, reviewId }, withinInsert, workerResult, managerOrigin) {
      if (!isId(id) || !aiActors.has(actor) || (patch === undefined) === (experimentRun === undefined) ||
          (patch !== undefined && (!patch || typeof patch !== 'object' || Array.isArray(patch)))) {
        throw new InputError('提案需要独立 ID、AI 来源和项目修改数据。')
      }
      if (experimentRun !== undefined) validateExperimentRequest(experimentRun, true)
      if (patch) patch = { ...patch }
      if (!workerResult && (id.startsWith('worker-result:') || patch?.management?.type === 'publishWriteback' || patch?.management?.writeback !== undefined)) {
        throw new CollaborationError(403, '结构化回写须来自对应 Worker 的执行结果。')
      }
      if (patch && Object.hasOwn(patch, 'questionReview')) throw new CollaborationError(403, '研究问题的本次复核需要在工作台中确认。')
      const taskReview = patch?.management?.type === 'taskReview'
      const taskDispatch = ['assign', 'unassign'].includes(patch?.management?.type)
      const taskPauseReview = patch?.management?.type === 'pause' && patch.management.decisionId !== undefined
      const managerReview = patch?.management?.type === 'review' && patch.management.judgment !== undefined
      if (patch?.message && typeof patch.message === 'object' && !Array.isArray(patch.message)) {
        patch.message = { ...patch.message, sender: actor }
      }
      const matches = proposal => proposal?.actor === actor && (experimentRun
        ? isDeepStrictEqual(proposal.experimentRun, experimentRun)
        : proposal.experimentRun === undefined && isDeepStrictEqual(proposal.submittedPatch ?? proposal.patch, patch))
      const previous = storage.get(id)
      if (previous) {
        if(matches(previous))return summarizeProposal(previous,readProject().revision)
        // A follow-up to an existing draft uses its exact review ID. Merge
        // the amended fields, keeping the rest of that draft and its identity.
        if(reviewId!==previous.reviewId||actor!==previous.actor||previous.managerOrigin||managerOrigin||workerResult||withinInsert||
          !canRenewProposal(previous)||!canRenewProposal({patch,changes:[]})||experimentRun)
          throw new CollaborationError(409,'提案已有内容；修订时请读取当前 reviewId。')
        const world=readProject()
        if(patch.revision!==world.revision)throw new CollaborationError(409,'修订已有候选时请读取当前项目。',{revision:world.revision})
        const plan=reviewPlan(previous,world)
        if(plan&&!['ready','redundant'].includes(plan.status))throw new CollaborationError(409,'已有候选仍有待选择的变更，请先核对。')
        const merged=structuredClone(plan?.patch??(plan?.status==='redundant'?{revision:world.revision}:previous.patch))
        merged.revision=world.revision
        if(patch.outline)merged.outline={...merged.outline,...patch.outline}
        for(const [key,remove] of [['nodes','removeNodes'],['positions'],['relations','removeRelations'],['groups','removeGroups']]){
          const rows=new Map((merged[key]??[]).map(row=>[row.id,row]))
          const removed=new Set(remove?merged[remove]??[]:[])
          for(const row of patch[key]??[]){rows.set(row.id,{...rows.get(row.id),...row});removed.delete(row.id)}
          for(const id of remove?patch[remove]??[]:[]){rows.delete(id);removed.add(id)}
          if(rows.size)merged[key]=[...rows.values()];else delete merged[key]
          if(remove){if(removed.size)merged[remove]=[...removed];else delete merged[remove]}
        }
        if(merged.removeNodes)merged.positions=merged.positions?.filter(row=>!merged.removeNodes.includes(row.id))??[]
        const {current,next}=preview(merged,actor,false)
        const changes=describeChanges(current,next)
        if(!changes.length)throw new InputError('修订后没有新增变更。')
        const revised={id,actor,createdAt:previous.createdAt,basedOnRevision:current.revision,reviewId:randomUUID(),
          predecessorReviewId:previous.reviewId,reviewedBy:actor,reviewChangedAt:new Date().toISOString(),
          ...proposalEffects(current,next,changes),patch:merged,submittedPatch:patch}
        if(!storage.replace(previous,revised))throw new CollaborationError(409,'候选已有新修订，请重新读取。')
        broadcast('collaboration')
        return summarizeProposal(revised,current.revision)
      }
      if(reviewId!==undefined)throw new CollaborationError(409,'该待审版本已不存在。')
      if (storage.count() >= proposalLimit) {
        settleReflected(readProject())
        if(storage.count()>=proposalLimit)throw new CollaborationError(429,'待处理提案数量已达上限。')
      }
      if (experimentRun) {
        const world = readProject()
        if (world.revision !== experimentRun.revision) {
          throw new CollaborationError(409, '实验依据版本已变化，请重新读取当前定义。', { revision: world.revision })
        }
        patch = prepareExperimentEvidence(world, experimentRun)
      }
      const historical=!experimentRun&&!workerResult&&!managerOrigin&&!withinInsert&&canRenewProposal({patch,changes:[]})
      const { current, next } = preview(patch, actor, Boolean(workerResult),historical)
      const changes = describeChanges(current, next)
      if (!changes.length) throw new InputError('提案没有修改项目内容。')
      const decision = (managerReview || taskReview || taskDispatch || taskPauseReview) && next.management.decisions.at(-1)
      const taskBasis = decision?.taskReview
      const taskAssignment = decision?.taskAssignment
      const taskPause = decision?.taskPause
      const managementReview = decision && { action: decision.action, reason: decision.reason, contextIds: decision.contextIds,
        title: taskBasis ? basisDispositions[taskBasis.disposition] + ' · ' + taskBasis.title : taskAssignment
          ? `${decision.action === 'assign' ? '分配' : '撤回分配'} · ${taskAssignment.title}` : taskPause
            ? '暂停 · ' + taskPause.title : decision.proposal?.title,
        ...(decision.proposal?.boardNodeId && { suggestionId: decision.proposal.boardNodeId }),
        ...(taskAssignment && { taskAssignment }),
        ...(taskPause && { taskPause }),
        ...(taskBasis && { taskReview: { taskId: taskBasis.taskId, disposition: taskBasis.disposition,
          taskBasisRevision: taskBasis.taskBasisRevision, observedRevision: taskBasis.observed.revision,
          purposeChanged: taskBasis.observed.purposeChanged } }) }
      const proposal = { id, actor, reviewId: randomUUID(), basedOnRevision: current.revision, createdAt: new Date().toISOString(),
        ...proposalEffects(current, next, changes), patch, ...(managerOrigin && { managerOrigin }),
        ...(experimentRun && { experimentRun }),
        ...(managementReview && { managementReview }),
        ...(workerResult && { workerResult: { ...workerResult, evidenceCount: workerResult.evidence.length, irCount: workerResult.ir.length,
          ...(workerResult.experiments?.length && { experimentCount: workerResult.experiments.length }) } }) }
      try { storage.insert(proposal, proposalLimit, withinInsert) }
      catch (error) {
        if (error.status !== 409) throw error
        const inserted = storage.get(id)
        if (!matches(inserted)) throw error
        return summarizeProposal(inserted, readProject().revision)
      }
      broadcast('collaboration')
      return summarizeProposal(proposal, readProject().revision)
    },
    proposal(id) {
      const proposal = storage.get(id)
      if (!proposal) throw new CollaborationError(404, '提案不存在或已处理。')
      return proposalAt(proposal, readProject().revision)
    },
    proposalStatus(id, reviewId) {
      if (!isId(id) || (reviewId !== undefined && !isId(reviewId))) throw new InputError('请提供有效的提案和审阅标识。')
      const pending = storage.get(id)
      if (pending && (reviewId === undefined || pending.reviewId === reviewId)) {
        const experimentEvidence = proposalExperimentEvidence(pending)
        return { ...proposalIdentity(pending), status: 'pending', ...(experimentEvidence && { experimentEvidence }) }
      }
      const receipt = storage.receipt(id, reviewId)
      if (!receipt) throw new CollaborationError(404, '找不到这次提案审阅。')
      return receipt
    },
    proposalReceipts({ offset = 0, limit = 12 } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 30) {
        throw new InputError('offset 须为非负整数，limit 须为 1 至 30。')
      }
      return storage.receipts(offset, limit)
    },
    structure(id, { collection, subjectId }) {
      if ((collection !== undefined || subjectId !== undefined) &&
        (!['nodes', 'relations', 'groups'].includes(collection) || !isId(subjectId))) {
        throw new InputError('请指定提案中已变化的对象、连接或编组。')
      }
      const proposal = storage.get(id)
      if (!proposal) throw new CollaborationError(404, '提案不存在或已处理。')
      const result = proposalStructure(proposal, readProject(), { collection, subjectId }, readHistorical)
      if (!result) throw new CollaborationError(404, '提案没有涉及该画布对象。')
      return { ...result, ...(proposal.reviewId && { reviewId: proposal.reviewId }) }
    },
    candidate(id, reviewId) {
      if (reviewId !== undefined && !isId(reviewId)) throw new InputError('候选审阅标识无效。')
      const head = storage.get(id)
      const pending = Boolean(head && (reviewId === undefined || reviewId === head.reviewId))
      const proposal = pending ? head : reviewId && storage.version(id, reviewId)
      if (!proposal) throw new CollaborationError(404, '找不到这版候选修改。')
      const editable = canRenewProposal(proposal)
      const world = readProject()
      const plan = pending ? reviewPlan(proposal,world) : null
      // A compatible draft can be projected onto the latest World without
      // altering its stored review or silently accepting any of its changes.
      const projected = ['ready','review'].includes(plan?.status)
        ? { ...proposal, basedOnRevision: world.revision, patch: plan.patch, changes: JSON.parse(JSON.stringify(plan.changes)) } : proposal
      const projection = candidateProjection(projected, world, readHistorical)
      const { status: projectionStatus, ...overlay } = projection
      return { ...proposalIdentity(proposal), ...overlay, basisRevision:proposal.basedOnRevision,
        projectionRevision:projected.basedOnRevision, projectionStatus,
        renewalStatus:plan?.status ?? (proposal.basedOnRevision===world.revision?'current':'unavailable'),
        ...(plan?.status==='conflict' && { conflicts:plan.conflicts }),
        ...(plan?.alternatives && { alternatives:plan.alternatives }),
        ...(projected.patch?.outline && { outlineChange:{before:world.outline,after:{...world.outline,...projected.patch.outline}} }),
        editable: pending && editable && Boolean(proposal.reviewId) && projectionStatus === 'ready',
        status: pending ? 'pending' : storage.receipt(id, reviewId)?.status ?? 'superseded',
        ...(editable && { patch: proposal.patch }), previousReviewId: proposal.predecessorReviewId ?? null,
        reviewedBy: proposal.reviewedBy ?? proposal.actor, changedAt: proposal.reviewChangedAt ?? proposal.renewedAt ?? proposal.createdAt }
    },
    editCandidate(id, command, managerEdit) {
      if (!command || typeof command !== 'object' || Array.isArray(command) ||
          Object.keys(command).some(key => !['reviewId', 'basisRevision', 'patch', 'rebase'].includes(key)) ||
          !isId(command.reviewId) || !Number.isSafeInteger(command.basisRevision) || command.basisRevision < 0 ||
          (command.rebase !== undefined && typeof command.rebase !== 'boolean')) throw new InputError('请提供画布当前显示的审阅标识和依据版本。')
      const previous = storage.get(id)
      if (!previous) throw new CollaborationError(404, '候选修改已不在待处理列表中。')
      if (previous.reviewId !== command.reviewId || previous.basedOnRevision !== command.basisRevision) {
        throw new CollaborationError(409, '候选修改已更新，请核对新版本。', { reviewId: previous.reviewId, basisRevision: previous.basedOnRevision })
      }
      if (managerEdit && (!previous.managerOrigin || previous.managerOrigin.managerId !== managerEdit.managerId ||
          previous.managerOrigin.action !== 'candidate' || command.rebase)) throw new CollaborationError(403, '只能修改自身当前版本的候选。')
      if (!canRenewProposal(previous) || !canRenewProposal({ ...previous, patch: command.patch })) {
        throw new CollaborationError(403, '只有普通画布提案支持就地编辑。')
      }
      const world = readProject()
      const stale = previous.basedOnRevision !== world.revision
      if (command.patch.revision !== world.revision || (stale && !command.rebase)) {
        throw new CollaborationError(409, '项目依据已变化，请核对最新变更后再修改候选。', { currentRevision: world.revision })
      }
      if (!stale && isDeepStrictEqual(command.patch, previous.patch)) {
        managerEdit?.finish()
        return this.candidate(id, previous.reviewId)
      }
      const { current, next } = preview(command.patch, previous.actor, false)
      const changes = describeChanges(current, next)
      if (!changes.length) throw new InputError('候选修改没有效果；如不再需要请拒绝提案。')
      checkEditScope(previous, command.patch, changes)
      // Keep the original proposer; editing a draft is neither executing it nor accepting its claims.
      const edited = { id, actor: previous.actor, createdAt: previous.createdAt, submittedPatch: previous.submittedPatch ?? previous.patch,
        basedOnRevision: current.revision, predecessorReviewId: previous.reviewId, reviewId: randomUUID(),
        reviewedBy: managerEdit ? 'manager:' + managerEdit.managerId : 'user', reviewChangedAt: new Date().toISOString(),
        ...(previous.managerOrigin && {managerOrigin:previous.managerOrigin}), ...proposalEffects(current, next, changes), patch: command.patch }
      if (!storage.replace(previous, edited, managerEdit?.finish)) throw new CollaborationError(409, '编辑期间候选发生了变化，请重新核对。')
      broadcast('collaboration')
      return this.candidate(id, edited.reviewId)
    },
    renewal(id, command) {
      const proposal = storage.get(id)
      if (!proposal) throw new CollaborationError(404, '提案不存在或已处理。')
      const current = readProject()
      const basisRevision = proposal.basedOnRevision
      const currentRevision = current.revision
      if (command !== undefined) {
        if (!command || Object.keys(command).some(key => !['revision', 'basisRevision', 'reviewId','acceptAlternatives'].includes(key)) ||
            (command.acceptAlternatives!==undefined && typeof command.acceptAlternatives!=='boolean') ||
            !Number.isSafeInteger(command.revision) || command.revision < 0 ||
            !Number.isSafeInteger(command.basisRevision) || command.basisRevision < 0 ||
            (command.reviewId !== undefined && !isId(command.reviewId))) {
          throw new InputError('请指定重新核对时的提案依据和项目版本。')
        }
        if (command.revision === currentRevision && basisRevision === currentRevision &&
            proposal.renewedFromRevision === command.basisRevision &&
            proposal.predecessorReviewId === command.reviewId) return proposalAt(proposal, currentRevision)
        if (command.revision !== currentRevision || command.basisRevision !== basisRevision || proposal.reviewId !== command.reviewId) {
          throw new CollaborationError(409, '项目或提案版本已变化，请重新核对。', { basisRevision, currentRevision, reviewId: proposal.reviewId })
        }
      }
      const basis = basisRevision === currentRevision ? current : readHistorical(basisRevision)
      const plan = planProposalRenewal(proposal, basis, current, {humanReview:true})
      if (command === undefined) return publicRenewal({ ...plan, reviewId: proposal.reviewId })
      if (plan.status !== 'ready' && !(plan.status==='review'&&command.acceptAlternatives===true)) {
        throw new CollaborationError(409, '这份提案需要重新修改或核对。', publicRenewal(plan))
      }
      const { current: verified, next } = preview(plan.patch, proposal.actor, false)
      const changes = describeChanges(verified, next)
      if (!isDeepStrictEqual(changes, plan.changes)) {
        throw new CollaborationError(409, '提案重新生成的效果已变化，请重新核对。', { basisRevision, currentRevision })
      }
      const { experimentChanges, experimentChangeCount, ...previous } = proposal
      const renewed = { ...previous, ...proposalEffects(verified, next, changes), patch: plan.patch, reviewId: randomUUID(),
        submittedPatch: previous.submittedPatch ?? proposal.patch,
        predecessorReviewId: proposal.reviewId, reviewedBy: 'user', reviewChangedAt: new Date().toISOString(),
        basedOnRevision: currentRevision, renewedFromRevision: basisRevision, renewedAt: new Date().toISOString() }
      if (!storage.replace(proposal, renewed)) throw new CollaborationError(409, '提案已更新，请重新核对。')
      broadcast('collaboration')
      return proposalAt(renewed, currentRevision)
    },
    resolve(id, action, basisRevision, reviewId, canvas) {
      if (!['apply', 'dismiss'].includes(action)) throw new InputError('提案操作须为 apply 或 dismiss。')
      if (basisRevision !== undefined && (!Number.isSafeInteger(basisRevision) || basisRevision < 0)) {
        throw new InputError('请提供复核的提案依据版本。')
      }
      if (reviewId !== undefined && !isId(reviewId)) throw new InputError('请提供当前提案审阅标识。')
      const proposal = storage.get(id)
      if (!proposal) throw new CollaborationError(404, '提案不存在或已处理。')
      const exactReview = proposal.managerOrigin?.action === 'candidate' || proposal.renewedAt || proposal.predecessorReviewId
      if (((basisRevision !== undefined || exactReview) && basisRevision !== proposal.basedOnRevision) ||
          ((reviewId !== undefined || exactReview) && reviewId !== proposal.reviewId)) {
        throw new CollaborationError(409, '提案依据已更新，请重新审阅。', { basisRevision: proposal.basedOnRevision })
      }
      if (action === 'apply') {
        const canvasEntry = canvas && { ...canvas, action: 'edit', proposalId: proposal.id, reviewId: proposal.reviewId }
        const result = commit(proposal.patch, proposal.actor, proposal, canvasEntry)
        broadcast('collaboration')
        return result
      }
      if (!storage.dismiss(proposal)) throw new CollaborationError(409, '提案已更新，请重新核对。')
      broadcast('collaboration')
      return { id, status: 'dismissed', reviewId: proposal.reviewId }
    },
  }
}
