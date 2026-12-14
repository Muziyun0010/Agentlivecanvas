import { createServer } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { InputError, applyProjectPatch } from './src/project.mjs'
import { CollaborationError, createCollaboration, isId } from './server-collaboration.mjs'
import { createWorkbenchMcp } from './server-mcp.mjs'
import { localMcpConnection } from './src/local-mcp.mjs'
import { canvasContext, contextAddress } from './server-canvas-context.mjs'
import { attachmentPage, readPlainAttachment } from './server-attachment-text.mjs'
import { createWebAttachmentReader } from './server-web-attachment.mjs'
import { createManagerGrants } from './server-manager-grants.mjs'
import { createManagerExecution } from './server-manager-execution.mjs'
import { CanvasHistoryConflict, applyCanvasHistory, canvasAddress, canvasGraphChanged, createRevisionHistory, describeChanges, restoreSelection } from './server-project-history.mjs'
import { createProjectStore, projectDocument } from './server-project-store.mjs'
import { createProposalStore } from './server-proposal-store.mjs'
import { branchExperimentEvidencePatch, compareBranchExperiments } from './server-branch-experiments.mjs'
import { branchExperimentAdoptions, branchMergeBases, describeBranchChanges, forkSelection, mergeSelection } from './server-project-branches.mjs'
import { createWorkerExecution, workerProgressFrom } from './server-worker-execution.mjs'
import { semanticRevisionChanges } from './src/project-semantics.mjs'
import { readableAttachmentKind } from './src/attachment-reading.mjs'
import { assignmentMatchesWorker, isProjectReview, managementExecution, managementReviewDeadline, managementTaskExpiryDeadline, mcpWorkerTransport,
  observeTaskExpirations, reviewProject, taskBasisChange, taskRepositoryCurrent } from './src/management.mjs'
import { planWorkerWriteback, WorkerWritebackError, workerWritebackContextIds } from './src/worker-writeback.mjs'

export { projectDocument }

const defaultDatabase = fileURLToPath(new URL('./data/project.sqlite', import.meta.url))
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/experiment-worker.js': ['experiment-worker.js', 'text/javascript; charset=utf-8'],
}
const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
const maxAssetBytes = 15 * 1024 * 1024

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const mediaType = req => req.headers['content-type']?.split(';')[0].trim().toLowerCase()

function hasForwardingHeaders(headers) {
  return Object.keys(headers).some(key =>
    /^(?:forwarded|via|x-forwarded-.+|x-real-ip|cf-connecting-ip|cf-ray|x-original-host)$/.test(key))
}

function localWorkbenchAction(headers, origin) {
  return !hasForwardingHeaders(headers) && headers.origin === origin && headers['sec-fetch-site'] === 'same-origin' &&
    ['cors', 'same-origin'].includes(headers['sec-fetch-mode']) && headers['sec-fetch-dest'] === 'empty'
}

function workbenchFailure(error) {
  if (error instanceof WorkerWritebackError) return { status: 400, details: { code: 'worker-writeback-invalid' } }
  if (error instanceof InputError) return { status: 400 }
  if (error instanceof CollaborationError) return { status: error.status, details: error.details }
}

function localRequestAccess(req, res) {
  const origin = `http://${req.headers.host}`
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
      !/^(localhost|127\.0\.0\.1):\d+$/.test(req.headers.host ?? '') ||
      (req.headers.origin && req.headers.origin !== origin)) {
    json(res, 403, { error: '只接受本机同源请求。' })
    return null
  }
  return origin
}

function hostUnavailable() {
  return new CollaborationError(404, '当前服务未接入该宿主功能。', { code: 'host-capability-unavailable' })
}

function defaultProject() {
  return typeof WORKBENCH_NO_DESKTOP !== 'undefined' && WORKBENCH_NO_DESKTOP
    ? projectDocument({ id: 'research', title: '研究项目' })
    : JSON.parse(readFileSync(new URL('./examples/reading-lab.json', import.meta.url), 'utf8'))
}

async function readBody(req, maxBytes) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maxBytes) {
      req.resume()
      throw new CollaborationError(413, '请求超过允许的大小。')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(req, maxBytes = 2_000_000) {
  if (mediaType(req) !== 'application/json') throw new InputError('写入需要 application/json。')
  const bytes = await readBody(req, maxBytes)
  let input
  try { input = JSON.parse(bytes.toString('utf8')) }
  catch { throw new InputError('JSON 格式无效。') }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('需要 JSON 对象。')
  return input
}

function inlineImage(mime, bytes) {
  const matches = (hex, offset = 0) => bytes.subarray(offset, offset + hex.length / 2).equals(Buffer.from(hex, 'hex'))
  switch (mime) {
    case 'image/png': return matches('89504e470d0a1a0a')
    case 'image/jpeg': return matches('ffd8ff')
    case 'image/gif': return matches('474946383761') || matches('474946383961')
    case 'image/webp': return matches('52494646') && matches('57454250', 8)
    case 'image/avif': return matches('66747970', 4) && (matches('61766966', 8) || matches('61766973', 8))
    default: return false
  }
}

function attachment(filename) {
  if (!filename) return 'attachment'
  return "attachment; filename*=UTF-8''" + encodeURIComponent(filename).replace(/['()*]/g,
    char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
}

function assetName(value) {
  if (!value) return ''
  try {
    return decodeURIComponent(value).split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 240).toWellFormed()
  } catch { throw new InputError('附件文件名编码无效。') }
}

export function createWorkbench({ database = defaultDatabase, seed, reviewDelay = 1600, webAttachmentOptions,
  workerLeaseMs = 30_000, mcpWorkerLeaseMs, workerLeaseClock = Date.now, workerListenerMs, workerListenerClock,
  hostRuntime, workerRuntimeDiagnostic, localWorkerOptions, selectDirectory,
  requestAccess = localRequestAccess, mcpAccess, canvasOrigin, localServiceToken } = {}) {
  if (database !== ':memory:') mkdirSync(dirname(database), { recursive: true })
  const db = new DatabaseSync(database)
  const startedAt = new Date().toISOString()
  const lifecycle = new AbortController()
  const helpers = new Map()
  function trackChild(role, child, context) {
    if (!child.pid) return
    helpers.set(child, { ...context, role, pid: child.pid, parentPid: process.pid, startedAt: new Date().toISOString() })
    child.once('close', () => helpers.delete(child))
  }
  db.exec(`PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS asset (
      id TEXT PRIMARY KEY, mime TEXT NOT NULL, name TEXT NOT NULL, bytes BLOB NOT NULL
    )`)
  const projects = createProjectStore(db, () => seed ?? defaultProject())
  const history = createRevisionHistory(db)
  for (const { id } of projects.list().projects) {
    const row = projects.row(id)
    history.record(id, row.revision, row.document, 'baseline')
  }
  const insertAsset = db.prepare('INSERT INTO asset (id, mime, name, bytes) VALUES (?, ?, ?, ?)')
  const hasAsset = db.prepare('SELECT 1 FROM asset WHERE id = ?')
  const selectAsset = db.prepare('SELECT mime, name, bytes FROM asset WHERE id = ?')
  const readWebAttachment = createWebAttachmentReader({ ...webAttachmentOptions, signal: lifecycle.signal })
  const workerExecution = createWorkerExecution(db, { clock: workerLeaseClock, leaseMs: workerLeaseMs, mcpLeaseMs: mcpWorkerLeaseMs })
  const managerGrants = createManagerGrants(db)
  const proposalStore = createProposalStore(db, { transact, readAt, readProject })
  const pendingReviews = new Map()
  const workerTimers = new Map()
  let lastExecutionPool, executionPoolTimer
  function readProject(id) {
    const project = projects.read(id)
    if (!project) throw new CollaborationError(404, '找不到该项目。')
    return project
  }

  const conflict = revision => new CollaborationError(409, '项目版本已更新。', { revision })
  function readAt(id, revision) {
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new InputError('请提供读取时的 revision。')
    }
    const current = readProject(id)
    if (revision !== current.revision) throw conflict(current.revision)
    return current
  }
  function requireAssets(nodes) {
    for (const node of nodes) {
      for (const media of node.media ?? []) {
        if (media.type !== 'link' && !hasAsset.get(media.url.split('/').at(-1))) {
          throw new InputError('找不到引用的本机附件，请先上传。')
        }
      }
    }
  }
  function preview(id, patch, judgmentActor, automated, workerWriteback = false, managerAuthority) {
    const current = readAt(id, patch?.revision)
    if (patch.management?.type === 'publishWriteback' && !workerWriteback) {
      throw new CollaborationError(403, '请通过对应 Worker 结果的协作提案采纳回写。')
    }
    const execution = patch.management?.type === 'review' ? managerReviewOptions(current) : undefined
    const executionRepositories = ['assign', 'start', 'resume'].includes(patch.management?.type)
      ? attachedRepositories(id, current) : undefined
    if (patch.management?.type === 'start' || patch.management?.type === 'resume') {
      const task = current.management?.tasks.find(row => row.id === patch.management.id)
      if (task?.assignment?.repository) requireActiveWorkerRepository(current, task, executionRepositories)
    }
    const next = applyProjectPatch(current, patch, { executionRepositories, ...execution, judgmentActor, automated, workerWriteback, managerAuthority })
    if (patch.management?.type === 'complete' && patch.management.writeback !== undefined) {
      const task = next.management.tasks.find(row => row.id === patch.management.id)
      const basis = history.read(id, task.result.basisRevision)
      if (!basis) throw new WorkerWritebackError('找不到原始执行依据，仍可保存文字报告。')
      planWorkerWriteback(basis, task)
    }
    requireAssets(patch.nodes ?? [])
    return { current, next }
  }
  function transact(work, { readOnly = false } = {}) {
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function commitWorld({ revision, ...document }, actor, canvas, withinCommit, merge) {
    transact(() => {
      if (withinCommit) {
        const currentRevision = projects.revision(document.id)
        if (currentRevision !== revision) throw conflict(currentRevision)
        withinCommit()
      }
      const body = JSON.stringify(document)
      if (projects.update(document.id, revision, body) !== 1) throw conflict(readProject(document.id).revision)
      if (history.record(document.id, revision + 1, body, actor, canvas, merge) !== 1) throw new Error('项目历史版本已存在。')
    })
    rooms.get(document.id)?.projectChanged(revision + 1)
    const saved = { ...document, revision: revision + 1 }
    reviewWhenQuiet(saved)
    watchWorkerLeases(saved)
    return saved
  }
  function executionPoolView() {
    const { limit, active, draining, available } = workerExecution.snapshot()
    return { limit, active, draining, available }
  }
  function managerReviewOptions(world) {
    const id = world.id
    return { executionPool: executionPoolView(), workerListeners: rooms.get(id)?.listenerSnapshot(world) ?? [],
      executionRepositories: attachedRepositories(id, world), readHistorical: revision => history.read(id, revision) }
  }
  function executionReviewMarker(world) {
    const management = world.management
    const previous = management?.decisions.findLast(isProjectReview)?.execution
    if (!management?.reviewEnabled || !previous?.pool || !management.workers.some(worker => worker.dispatch === 'external') ||
        !management.tasks.some(task => task.status === 'queued')) return undefined
    const pool = executionPoolView()
    const full = pool.available === 0
    const poolChanged = full !== (previous.pool.available === 0)
    const current = Number.isInteger(previous.blocked?.listener) ? managementExecution(world, {
      executionPool: pool, workerListeners: rooms.get(world.id)?.listenerSnapshot(world) ?? [],
      executionRepositories: attachedRepositories(world.id, world),
    }) : undefined
    const optionsChanged = current && (current.blocked.listener !== previous.blocked.listener ||
      current.blocked.repository !== previous.blocked.repository ||
      !isDeepStrictEqual(current.next, previous.next))
    if (poolChanged || optionsChanged) return JSON.stringify([full, current?.blocked.listener, current?.blocked.repository, current?.next])
  }
  function watchExecutionPool() {
    if (lifecycle.signal.aborted) return
    const pool = executionPoolView()
    const previous = lastExecutionPool
    lastExecutionPool = pool
    if (previous && !isDeepStrictEqual(previous, pool)) {
      for (const room of rooms.values()) room.executionPoolChanged()
    }
    if (previous && (previous.available === 0) !== (pool.available === 0)) {
      for (const { id } of projects.list().projects) reviewWhenQuiet(readProject(id))
    }
    clearTimeout(executionPoolTimer)
    executionPoolTimer = undefined
    const deadline = workerExecution.nextDrainExpiry()
    if (deadline !== undefined) {
      executionPoolTimer = setTimeout(watchExecutionPool, Math.min(2_147_483_647, Math.max(1, deadline - workerLeaseClock())))
      executionPoolTimer.unref()
    }
  }
  function timeDeadline(world, quietReviewPending) {
    const taskExpiry = managementTaskExpiryDeadline(world)
    const reviewExpiry = world.management?.reviewEnabled && !quietReviewPending ? managementReviewDeadline(world) : undefined
    if (taskExpiry === undefined) return reviewExpiry
    return Math.min(taskExpiry, reviewExpiry ?? Infinity)
  }
  function reviewWhenQuiet(world) {
    if (lifecycle.signal.aborted) return
    const id = world.id
    const enabled = world.management?.reviewEnabled
    const basis = enabled ? world.management.observation?.lastRevision : undefined
    const execution = executionReviewMarker(world)
    const quietReviewPending = basis !== undefined || execution !== undefined
    const deadline = timeDeadline(world, quietReviewPending)
    const previous = pendingReviews.get(id)
    if (previous?.basis === basis && previous?.deadline === deadline && previous?.execution === execution) return
    if (previous) clearTimeout(previous.timer)
    pendingReviews.delete(id)
    if (basis === undefined && deadline === undefined && execution === undefined) return
    const untilDeadline = deadline === undefined ? Infinity : Math.max(0, deadline - Date.now())
    const waitForDeadline = !quietReviewPending || untilDeadline <= reviewDelay
    const delay = waitForDeadline ? Math.min(2_147_483_647, untilDeadline) : reviewDelay
    const timer = setTimeout(() => {
      pendingReviews.delete(id)
      try {
        const latest = readProject(id)
        const liveBasis = latest.management?.reviewEnabled ? latest.management.observation?.lastRevision : undefined
        if (liveBasis !== basis || executionReviewMarker(latest) !== execution ||
            timeDeadline(latest, quietReviewPending) !== deadline || (waitForDeadline && Date.now() < deadline)) {
          reviewWhenQuiet(latest)
          return
        }
        if (latest.management?.reviewEnabled) {
          commit(id,{revision:latest.revision,management:{type:'review',id:randomUUID()}},'manager')
        } else {
          const management = observeTaskExpirations(latest)
          if (management !== latest.management) commitWorld({ ...latest, management }, 'time')
        }
      } catch (error) {
        if (error.status === 409) reviewWhenQuiet(readProject(id))
        else console.error('管理观察无法形成判断', error.message)
      }
    }, delay)
    timer.unref()
    pendingReviews.set(id,{basis,deadline,execution,timer})
  }
  function commit(id, patch, actor, proposal, persist, { mcpSession = false, managerAuthority, canvas } = {}) {
    const { current, next } = preview(id, patch, managerAuthority ? 'agent' : proposal?.actor, actor === 'manager', Boolean(proposal?.workerResult), managerAuthority)
    let leaseChange
    const withinCommit = (patch.management || proposal || persist) && (() => {
      if (proposal && !proposalStore.settle(id, proposal, 'applied', current.revision + 1, next)) {
        throw new CollaborationError(409, '提案已被处理或替换。')
      }
      if (patch.management) leaseChange = updateWorkerLease(current, next, patch.management, mcpSession ? actor : undefined)
      persist?.()
    })
    const saved = commitWorld(next, actor ?? patch.message?.sender ?? 'user', canvas, withinCommit)
    if (leaseChange) watchExecutionPool()
    if (leaseChange?.participantId) rooms.get(id)?.retireWorker(leaseChange.participantId)
    return saved
  }
  function runningExternalTasks(world) {
    const external = new Set(world.management?.workers.filter(worker => worker.dispatch === 'external').map(worker => worker.id))
    return world.management?.tasks.filter(task => task.status === 'running' && external.has(task.workerId)) ?? []
  }
  function expiresAt(projectId, task) {
    return task?.leaseId ? workerExecution.expiresAt(projectId, task.id, task.leaseId) : 0
  }
  const invalidWorkerLease = () => new CollaborationError(409, '该 Worker 的执行权已失效。', { code: 'worker-lease-invalid' })
  const mcpWorkerRequired = () => new CollaborationError(403, '此 Worker 的执行操作须通过 MCP 会话。', { code: 'mcp-worker-required' })

  function updateWorkerLease(previous, next, command, sessionActor) {
    const before = previous.management?.tasks.find(task => task.id === command.id)
    const after = next.management.tasks.find(task => task.id === command.id)
    const now = workerLeaseClock()
    const lease = before?.leaseId && workerExecution.details(previous.id, before.id, before.leaseId)
    const mcpLease = lease?.environment === mcpWorkerTransport
    const starting = command.type === 'start' || command.type === 'resume'
    const worker = starting && next.management.workers.find(row => row.id === after?.workerId)
    if (starting && !sessionActor && (worker?.environment === mcpWorkerTransport || after?.assignment?.environment === mcpWorkerTransport)) {
      throw mcpWorkerRequired()
    }
    if (starting) managerGrants.checkWorker(next,after)
    const reportsLease = ['complete', 'fail'].includes(command.type) || command.type === 'pause' && command.leaseId !== undefined
    if (mcpLease && reportsLease) {
      if (!sessionActor) throw mcpWorkerRequired()
      if (lease.actor !== sessionActor || expiresAt(previous.id, before) <= now) throw invalidWorkerLease()
    }
    if (command.type === 'assign' && after?.assignment?.repository) requireActiveWorkerRepository(next, after)
    if (command.type === 'interrupt' && expiresAt(previous.id, before) > now) {
      throw new CollaborationError(409, '该 Worker 的执行权仍在有效期内。')
    }
    const reportsResult = ['complete', 'fail'].includes(command.type) || command.type === 'pause' && command.usedTokens !== undefined
    if (reportsResult && before?.leaseId && expiresAt(previous.id, before) <= now) {
      throw new CollaborationError(409, '该 Worker 的执行权已过期。')
    }
    if (command.type === 'complete' && before?.leaseId) requireActiveWorkerRepository(previous, before)
    if (before?.leaseId === after?.leaseId) return undefined
    let progress
    if (before?.leaseId) {
      progress = workerExecution.progress(previous.id, before.id, before.leaseId)
      const terminal = command.type === 'taskReview' ? 'pause' : command.type
      const activity = after?.activity.findLast(entry => entry.action === terminal)
      if (progress && activity) {
        activity.execution = progress.execution
        const reported = progress.execution.usedTokens
        if (reported !== undefined && (activity.usedTokens === undefined || reported > activity.usedTokens)) {
          after.usedTokens = (after.usedTokens ?? 0) + reported - (activity.usedTokens ?? 0)
          activity.usedTokens = reported
        }
      }
      const exited = mcpLease || ['complete', 'fail', 'interrupt'].includes(command.type) ||
        (command.type === 'pause' && command.leaseId === before.leaseId)
      workerExecution.revoke(previous.id, before.id, before.leaseId, { drain: !exited })
    }
    if (after?.leaseId) {
      requireActiveWorkerRepository(next, after)
      const { model, environment } = next.management.workers.find(worker => worker.id === after.workerId)
      workerExecution.grant(next.id, after.id, after.leaseId, { model, environment, actor: sessionActor ?? null })
    }
    return { participantId: progress?.participantId }
  }
  function publishWorkerProgress(projectId, input, mcpSession) {
    const { taskId, leaseId, participantId } = input
    if (!isId(taskId) || !isId(leaseId) || !isId(participantId) || !participantId.startsWith('worker:') ||
        Object.keys(input).some(key => !['action', 'taskId', 'leaseId', 'participantId', 'progress'].includes(key))) {
      throw new InputError('请提供有效的执行租约、参与者和进度。')
    }
    const progress = workerProgressFrom(input.progress)
    const recorded = transact(() => {
      const task = readProject(projectId).management?.tasks.find(task => task.id === taskId)
      requireWorkerLease(projectId, task, leaseId, mcpSession)
      const execution = { ...progress, taskId, basisRevision: task.basisRevision, updatedAt: new Date().toISOString() }
      return workerExecution.recordProgress(projectId, { taskId, leaseId, participantId, execution })
    })
    if (recorded) rooms.get(projectId)?.progressChanged()
    return { recorded }
  }
  function requireWorkerLease(projectId, task, leaseId, mcpSession) {
    if (task?.status !== 'running' || task.leaseId !== leaseId) throw invalidWorkerLease()
    const details = workerExecution.details(projectId, task.id, leaseId)
    const hosted = details?.environment === mcpWorkerTransport
    if (hosted && !mcpSession) throw mcpWorkerRequired()
    const expiresAt = workerExecution.expiresAt(projectId, task.id, leaseId)
    if (hosted !== Boolean(mcpSession) || !expiresAt) throw invalidWorkerLease()
    return { expiresAt, actor: details?.actor }
  }
  function workerLeaseOperation(projectId, input, mcpSession = false) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('请提供有效的执行租约操作。')
    if (input.action === 'progress') return publishWorkerProgress(projectId, input, mcpSession)
    if (!isId(input.taskId) || !isId(input.leaseId) ||
        Object.keys(input).some(key => !['action', 'taskId', 'leaseId'].includes(key))) {
      throw new InputError('请提供有效的任务 ID 和执行租约 ID。')
    }
    const world = readProject(projectId)
    if (input.action === 'release') {
      const result = workerExecution.acknowledge(projectId, input.taskId, input.leaseId)
      if (result.released) watchExecutionPool()
      return result
    }
    if (input.action !== undefined && input.action !== 'renew') throw new InputError('执行租约操作无效。')
    const task = world.management?.tasks.find(task => task.id === input.taskId)
    const expiresAt = transact(() => {
      requireWorkerLease(projectId, task, input.leaseId, mcpSession)
      managerGrants.checkWorker(world,task)
      requireActiveWorkerRepository(world, task)
      return workerExecution.renew(projectId, task.id, input.leaseId)
    })
    watchWorkerLeases(world)
    return { expiresAt }
  }
  function confirmMcpAssignment(world, task, workerId) {
    const worker = world.management?.workers.find(row => row.id === workerId)
    const assignment = task.assignment
    const invalidAssignment = () => new CollaborationError(409, '此任务没有当前 MCP Worker 的已确认分配。', { code: 'mcp-worker-assignment' })
    if (task.discussion || worker?.environment !== mcpWorkerTransport || assignment?.repository ||
        !assignmentMatchesWorker(assignment, worker)) throw invalidAssignment()
    const { basisRevision, decisionId } = assignment
    if (!isId(decisionId) || !Number.isSafeInteger(basisRevision) || basisRevision < 0 || basisRevision >= world.revision) {
      throw invalidAssignment()
    }
    // A copied project can contain past decisions. A claim needs a decision actually accepted in this project's history.
    const before = history.read(world.id, basisRevision)
    const accepted = history.read(world.id, basisRevision + 1)
    const decision = accepted?.management?.decisions.find(row => row.id === decisionId)
    const assigned = accepted?.management?.tasks.find(row => row.id === task.id)?.assignment
    if (!before || before.management?.decisions.some(row => row.id === decisionId) ||
        decision?.action !== 'assign' || decision.basisRevision !== basisRevision || decision.taskAssignment?.taskId !== task.id ||
        !isDeepStrictEqual(assigned, assignment)) throw invalidAssignment()
  }
  function workerAction(projectId, args) {
    const { action, taskId, workerId, revision, actor, leaseId } = args
    if (!isId(taskId)) throw new InputError('请提供有效的任务 ID。')
    const starting = action === 'start' || action === 'resume'
    const terminal = ['pause', 'complete', 'fail'].includes(action)
    if ((starting || terminal) && !['gpt', 'codex', 'agent'].includes(actor)) {
      throw new InputError('请标明执行此任务的 AI 参与者。')
    }
    if ((action === 'start' && !isId(workerId)) || (!starting && !isId(leaseId))) {
      throw new InputError('请提供有效的 Worker ID 或执行租约。')
    }
    const world = starting || terminal ? readAt(projectId, revision) : readProject(projectId)
    const task = world.management?.tasks.find(row => row.id === taskId)
    if (!task) throw new CollaborationError(404, '找不到该任务。')
    const save = command => {
      const saved = commit(projectId, { revision, management: { ...command, type: action, id: taskId } },
        actor, undefined, undefined, { mcpSession: true })
      const current = saved.management.tasks.find(row => row.id === taskId)
      return { revision: saved.revision, taskId, workerId: current.workerId, status: current.status,
        basisRevision: current.basisRevision }
    }
    if (starting) {
      const selected = action === 'start' ? workerId : task.workerId
      confirmMcpAssignment(world, task, selected)
      const token = randomUUID()
      const command = action === 'start' ? { workerId, assignmentId: task.assignment.decisionId } : { executor: true }
      return { ...save({ ...command, leaseId: token }), leaseId: token, expiresAt: workerExecution.expiresAt(projectId, taskId, token) }
    }
    const lease = requireWorkerLease(projectId, task, leaseId, true)
    if (action === 'context') return { revision: world.revision, task, basis: historical(world, task.basisRevision), expiresAt: lease.expiresAt }
    if (action === 'renew') return workerLeaseOperation(projectId, { action, taskId, leaseId }, true)
    if (action === 'progress') {
      const participantId = workerExecution.progress(projectId, taskId, leaseId)?.participantId ?? `worker:mcp:${randomUUID()}`
      return workerLeaseOperation(projectId, { action, taskId, leaseId, participantId, progress: args.progress }, true)
    }
    if (!terminal) throw new InputError('Worker 执行操作无效。')
    if (lease.actor !== actor) throw invalidWorkerLease()
    const { usedTokens, evidenceIds, result, writeback } = args
    const command = { leaseId, ...(usedTokens !== undefined && { usedTokens }),
      ...(action !== 'pause' && { result, evidenceIds }), ...(action === 'complete' && { writeback }) }
    try {
      return { ...save(command), writebackPending: action === 'complete' && writeback !== undefined }
    } catch (error) {
      if (error instanceof WorkerWritebackError) throw new CollaborationError(400, error.message, { code: 'worker-writeback-invalid' })
      throw error
    }
  }
  function watchWorkerLeases(world, retryDelay = 0) {
    if (lifecycle.signal.aborted) return
    const deadline = Math.min(Infinity, ...runningExternalTasks(world).map(task => expiresAt(world.id, task)))
    const previous = workerTimers.get(world.id)
    if (previous?.deadline === deadline && !retryDelay) return
    if (previous) clearTimeout(previous.timer)
    workerTimers.delete(world.id)
    if (!Number.isFinite(deadline)) return
    const timer = setTimeout(() => {
      workerTimers.delete(world.id)
      let latest = readProject(world.id)
      try {
        for (const task of runningExternalTasks(latest)) {
          if (expiresAt(latest.id, task) <= workerLeaseClock()) {
            latest = commit(latest.id, { revision: latest.revision, management: {
              type: 'interrupt', id: task.id, ...(task.leaseId && { leaseId: task.leaseId }),
            } }, 'manager')
          }
        }
        watchWorkerLeases(latest)
      } catch (error) {
        if (error.status !== 409) console.error('Worker 执行租约无法结算', error.message)
        watchWorkerLeases(readProject(world.id), 250)
      }
    }, Math.max(retryDelay, deadline - workerLeaseClock()))
    timer.unref()
    workerTimers.set(world.id, { deadline, timer })
  }
  function historical(project, revision) {
    const saved = history.read(project.id, revision)
    if (!saved) throw new CollaborationError(404, '找不到该项目历史版本。')
    return saved
  }
  function readBranchBases(original, branch, originalBase, branchBase) {
    const receipts = history.branchMerges(original.id, branch.id, original.revision)
    return branchMergeBases(originalBase, branchBase, receipts, ({ revision, branchRevision }) => ({
      original: historical(original, revision), branch: historical(branch, branchRevision),
    }))
  }
  function readBranchExperimentsBasis(info, original, branch, includeChanges = false) {
    const branchBase = historical(branch, 0)
    const originalBase = historical(original, info.baseRevision)
    const bases = includeChanges ? readBranchBases(original, branch, originalBase, branchBase) : null
    const experimentAdoptions = bases?.experimentAdoptions ?? branchExperimentAdoptions(
      history.branchMerges(original.id, branch.id, original.revision), revision => historical(branch, revision))
    return { branchBase, originalBase, bases, experimentAdoptions }
  }
  function readBranchComparison(id, options = {}) {
    const { info, original, branch, branchBase, originalBase, bases, experimentAdoptions } = transact(() => {
      const info = projects.branch(id)
      if (!info) throw new CollaborationError(404, '找不到该研究分支。')
      const original = readProject(info.branchOf)
      const branch = readProject(id)
      return { info, original, branch, ...readBranchExperimentsBasis(info, original, branch, options.includeChanges !== false) }
    }, { readOnly: true })
    const describeProject = ({ id, title, revision }) => ({ id, title, revision })
    const experiments = compareBranchExperiments(original, branch, branchBase, { ...options, originalBase, experimentAdoptions })
    return { baseRevision: info.baseRevision, branchRevision: branch.revision,
      original: describeProject(original), branch: describeProject(branch),
      changes: bases ? describeBranchChanges(bases, branch, original) : [], ...experiments }
  }
  function canvasStatus(world, address) {
    const { undo, redo } = history.canvasCursor(world.id, world.revision, address)
    return { revision: world.revision, canUndo: undo !== undefined, canRedo: redo !== undefined }
  }
  function saveCanvas(projectId, { patch, ...input }) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
        Object.keys(input).some(key => key !== 'clientId' && key !== 'scope') ||
        Object.keys(patch).some(key => !['revision', 'nodes', 'positions', 'relations', 'groups',
          'removeNodes', 'removeRelations', 'removeGroups', 'message', 'thread', 'branchExperimentComparison'].includes(key)) ||
        (patch.message?.sender !== undefined && patch.message.sender !== 'user')) {
      throw new InputError('画布保存仅接受本机画布改动和用户讨论。')
    }
    let verifyOriginal
    if (patch.branchExperimentComparison !== undefined) {
      const selection = patch.branchExperimentComparison
      if (!selection || typeof selection !== 'object' || Array.isArray(selection) || Object.keys(patch).length !== 2) {
        throw new InputError('分支实验对照须独立保存。')
      }
      const branch = readAt(projectId, patch.revision)
      const address = canvasAddress(input, branch)
      const info = projects.branch(projectId)
      if (!info) throw new InputError('请选择研究分支中的两次实验运行。')
      verifyOriginal = () => readAt(info.branchOf, selection.originalRevision)
      const original = verifyOriginal()
      if (branch.nodes.some(node => node.id === selection.id)) throw new InputError('请使用新的对照证据 ID。')
      const { branchBase, originalBase, experimentAdoptions } = readBranchExperimentsBasis(info, original, branch)
      patch = { revision: branch.revision, ...branchExperimentEvidencePatch(original, branch, branchBase, selection,
        { scope: address.scope, originalBase, experimentAdoptions }) }
    }
    const { current, next } = preview(projectId, patch)
    const address = canvasAddress(input, current)
    const changed = canvasGraphChanged(current, next)
    const canvas = changed ? { ...address, action: 'edit' } : undefined
    const world = changed || patch.message || patch.thread ? commitWorld(next, changed ? 'canvas' : 'user', canvas, verifyOriginal) : current
    return { world, history: canvasStatus(world, address) }
  }
  function traverseCanvas(projectId, { revision, direction, ...input }) {
    if ((direction !== 'undo' && direction !== 'redo') || Object.keys(input).some(key => key !== 'clientId' && key !== 'scope')) {
      throw new InputError('画布历史操作须为撤销或重做。')
    }
    const current = readAt(projectId, revision)
    const address = canvasAddress(input, current)
    const cursor = history.canvasCursor(projectId, revision, address)
    const target = cursor[direction]
    if (target === undefined) throw new InputError(direction === 'undo' ? '没有可撤销的画布改动。' : '没有可重做的画布改动。')
    if (target.kind === 'dismiss') {
      if (direction === 'undo') {
        const archived = proposalStore.version(projectId, target.proposalId, target.reviewId)
        if (!archived) throw new CollaborationError(409, '找不到该提案的可恢复快照。')
        transact(() => {
          if (!proposalStore.reopen(projectId, target.proposalId, target.reviewId, 'dismissed', archived, 32)) {
            throw new CollaborationError(409, '该提案记录状态已变化，无法撤销。')
          }
          history.recordProposalAction(projectId, {
            ...address, atRevision: current.revision, action: 'undo',
            proposalId: target.proposalId, reviewId: target.reviewId, targetSeq: target.seq,
          })
        })
      } else {
        const pending = proposalStore.readPending(projectId, target.proposalId)
        if (!pending || pending.reviewId !== target.reviewId) {
          throw new CollaborationError(409, '该待审提案已变化，无法重做关闭。')
        }
        transact(() => {
          if (!proposalStore.settle(projectId, pending, 'dismissed', current.revision)) {
            throw new CollaborationError(409, '该待审提案已变化，无法重做关闭。')
          }
          history.recordProposalAction(projectId, {
            ...address, atRevision: current.revision, action: 'redo',
            proposalId: target.proposalId, reviewId: target.reviewId, targetSeq: target.seq,
          })
        })
      }
      rooms.get(projectId)?.progressChanged()
      return { world: current, history: canvasStatus(current, address) }
    }
    const targetRev = target.revision
    const previous = historical(current, targetRev - 1)
    const edited = historical(current, targetRev)
    let next
    try {
      next = direction === 'undo' ? applyCanvasHistory(current, edited, previous) : applyCanvasHistory(current, previous, edited)
    } catch (error) {
      if (error instanceof CanvasHistoryConflict) throw new CollaborationError(409, error.message, { revision })
      throw error
    }
    const priorNodes = new Map(current.nodes.map(node => [node.id, JSON.stringify(node.media)]))
    requireAssets(next.nodes.filter(node => JSON.stringify(node.media) !== priorNodes.get(node.id)))
    const meta = history.canvasEntry(projectId, targetRev)
    let withinCommit
    if (meta?.proposalId && meta?.reviewId) {
      if (direction === 'undo') {
        const archived = proposalStore.version(projectId, meta.proposalId, meta.reviewId)
        if (archived) {
          withinCommit = () => {
            if (proposalStore.readPending(projectId, meta.proposalId)) return
            const restored = current.revision === targetRev && archived.patch
              ? { ...archived, basedOnRevision: current.revision + 1, patch: { ...archived.patch, revision: current.revision + 1 } }
              : archived
            proposalStore.reopen(projectId, meta.proposalId, meta.reviewId, 'applied', restored, 32)
          }
        }
      } else {
        withinCommit = () => {
          const pending = proposalStore.readPending(projectId, meta.proposalId)
          if (pending && pending.reviewId === meta.reviewId) {
            proposalStore.settle(projectId, pending, 'applied', current.revision + 1, next)
          }
        }
      }
    }
    const world = commitWorld(next, 'canvas-' + direction, { ...address, action: direction, target: targetRev }, withinCommit)
    if (meta?.proposalId) rooms.get(projectId)?.progressChanged()
    return { world, history: canvasStatus(world, address) }
  }
  function exportProject(document) {
    const ids = new Set(document.nodes.flatMap(node => (node.media ?? []).filter(row => row.type !== 'link')
      .map(row => row.url.split('/').at(-1))))
    const assets = []
    for (const id of ids) {
      const row = selectAsset.get(id)
      if (!row) throw new CollaborationError(409, '项目含有缺失的附件，无法生成完整导出。')
      assets.push({ id, mime: row.mime, name: row.name, data: Buffer.from(row.bytes).toString('base64') })
    }
    return { version: 1, document, assets }
  }
  function createProject(input, branch, baseRevision) {
    const bundle = input.document?.version === 1 ? input.document : null
    if (bundle && (!bundle.document || !Array.isArray(bundle.assets))) throw new InputError('项目文件缺少文档或附件清单。')
    const document = projectDocument({ ...input, document: bundle ? bundle.document : input.document })
    const included = new Map()
    for (const row of bundle?.assets ?? []) {
      if (!/^[a-f0-9-]{36}$/.test(row?.id) || included.has(row.id) || typeof row.data !== 'string' ||
          row.data.length > Math.ceil(maxAssetBytes / 3) * 4 ||
          row.data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(row.data)) {
        throw new InputError('项目文件包含无效附件。')
      }
      const bytes = Buffer.from(row.data, 'base64')
      if (bytes.length > maxAssetBytes) throw new InputError('项目文件中的附件超过 15 MiB。')
      const mime = inlineImage(row.mime, bytes) ? row.mime : row.mime === 'application/pdf' ? row.mime : 'application/octet-stream'
      const name = typeof row.name === 'string' ? assetName(encodeURIComponent(row.name.toWellFormed())) : ''
      included.set(row.id, { id: randomUUID(), bytes, mime, name })
    }
    const created = transact(() => {
      for (const node of document.nodes) {
        for (const media of node.media ?? []) {
          if (media.type === 'link' || !bundle) continue
          const file = included.get(media.url.split('/').at(-1))
          if (!file) throw new InputError('项目文件缺少被引用的附件。')
          if (!file.inserted) {
            insertAsset.run(file.id, file.mime, file.name, file.bytes)
            file.inserted = true
          }
          media.url = '/api/assets/' + file.id
        }
      }
      requireAssets(document.nodes)
      const body = JSON.stringify(document)
      if (projects.insert(document.id, body) !== 1) throw new CollaborationError(409, '该项目 ID 已存在。')
      if (branch) projects.insertBranch(document.id, branch, baseRevision)
      if (history.record(document.id, 0, body, 'baseline') !== 1) throw new Error('项目历史版本已存在。')
      return { ...document, revision: 0 }
    })
    reviewWhenQuiet(created)
    watchWorkerLeases(created)
    return created
  }
  const rooms = new Map()
  function workerParticipants({ id, management }) {
    if (!management) return []
    const running = workerExecution.runningProgress(id)
    if (!running.length) return []
    const tasks = new Map(management.tasks.map(task => [task.id, task]))
    const workers = new Map(management.workers.map(worker => [worker.id, worker]))
    return running.flatMap(({ taskId, leaseId, actor, participantId, execution }) => {
      const task = tasks.get(taskId)
      if (task?.status !== 'running' || task.leaseId !== leaseId) return []
      const status = taskBasisChange(task) ? '执行中 · 依据已变化' : '执行中'
      return [{ id: participantId, taskId, actor: actor ?? 'codex', name: workers.get(task.workerId)?.name,
        scope: task.scopeId, selection: task.contextIds, status: `${status} · ${task.title}`, execution, updatedAt: execution.updatedAt }]
    })
  }
  function activeWorkers(world) {
    const now = workerLeaseClock()
    const active = new Map()
    for (const task of runningExternalTasks(world)) {
      if (expiresAt(world.id, task) > now) active.set(task.workerId, (active.get(task.workerId) ?? 0) + 1)
    }
    return active
  }
  function openProject(id = projects.primaryId) {
    if (typeof id !== 'string' || (!rooms.has(id) && !projects.has(id))) throw new CollaborationError(404, '找不到该项目。')
    const read = () => readProject(id)
    const propose = (patch, actor, workerWriteback, historical = false) => {
      if(!historical || patch.revision===read().revision)return preview(id,patch,actor,false,workerWriteback)
      const current=history.read(id,patch.revision)
      if(!current)throw new CollaborationError(409,'找不到该历史依据，无法核验这份修改。',{revision:read().revision})
      requireAssets(patch.nodes??[])
      return {current,next:applyProjectPatch(current,patch,{judgmentActor:actor})}
    }
    const write = (patch, actor, proposal, canvas) => commit(id, patch, actor, proposal, undefined, { canvas })
    if (!rooms.has(id)) rooms.set(id, createCollaboration({ readProject: read, readHistorical: revision => history.read(id, revision),
      preview: propose, commit: write,
      storage: proposalStore.project(id), liveWorkers: workerParticipants, runningWorkers: activeWorkers,
      workerListenerMs, workerListenerClock, onWorkerListenersChanged: () => reviewWhenQuiet(read()) }))
    return { readProject: read, preview: propose, commit: write, collaboration: rooms.get(id),
      readContextAuthority: () => managerGrants.current(id),
      commitManager: (patch,managerId,basis,persist,enqueuePolicy) => commit(id,patch,'agent',undefined,persist,{managerAuthority:{managerId,basis,enqueuePolicy}}),
      executionRepositories: world => attachedRepositories(id, world) }
  }
  function reviewWorkerWriteback(id, input) {
    if (!input || Object.keys(input).length !== 1 || !isId(input.taskId)) throw new InputError('请选择要审阅的 Worker 任务。')
    const project = openProject(id)
    const world = project.readProject()
    const task = observeTaskExpirations(world)?.tasks.find(row => row.id === input.taskId)
    const result = task?.result
    const draft = result?.writeback
    if (task?.status !== 'completed' || !draft) throw new CollaborationError(404, '找不到待审阅的 Worker 回写。')
    if (draft.appliedRevision !== undefined) throw new CollaborationError(409, '这份 Worker 回写已经采纳。')

    const recorded = Number.isSafeInteger(draft.recordedRevision) && draft.recordedRevision > 0 && history.read(id, draft.recordedRevision)
    const archived = recorded?.management?.tasks.find(row => row.id === task.id)?.result
    const basis = Number.isSafeInteger(result.basisRevision) && result.basisRevision >= 0 && history.read(id, result.basisRevision)
    if (!basis || !archived || !isDeepStrictEqual(archived.writeback, draft) || archived.basisRevision !== result.basisRevision) {
      throw new CollaborationError(409, '当前项目缺少这份 Worker 回写的原始执行记录。', { code: 'worker-writeback-history' })
    }
    const proposalId = 'worker-result:' + draft.recordedRevision

    const objects = new Map(basis.nodes.map(node => [node.id, node]))
    const contextIds = workerWritebackContextIds(task)
    for (const inputId of contextIds) {
      const sourceId = objects.get(inputId)?.sourceId
      if (sourceId) contextIds.add(sourceId)
    }
    const impact = semanticRevisionChanges(basis, world)
    if (taskBasisChange(task) || result.basisChange || (basis.outline?.title ?? '') !== (world.outline?.title ?? '') ||
      (basis.outline?.text ?? '') !== (world.outline?.text ?? '') ||
      impact.changed.some(row => contextIds.has(row.id)) || impact.affected.some(row => contextIds.has(row.id))) {
      throw new CollaborationError(409, '执行依据已变化。该结果仍可查阅，请用当前依据重新验证后再提交回写。', { code: 'worker-writeback-stale' })
    }
    const pending = proposalStore.readPending(id, proposalId)
    if (pending) {
      const source = pending.workerResult
      if (source?.taskId !== task.id || source.basisRevision !== result.basisRevision) {
        throw new CollaborationError(409, '已有提案使用这份回写的编号。')
      }
      return { proposalId }
    }
    const { nodes, positions, evidence, ir, experiments } = planWorkerWriteback(world, task)
    const management = { type: 'publishWriteback', id: task.id, recordedRevision: draft.recordedRevision,
      evidenceIds: evidence.map(row => row.id), irIds: ir.map(row => row.objectId),
      ...(experiments.length && { experimentIds: experiments.map(row => row.id) }) }
    const workerResult = { taskId: task.id, taskTitle: task.title, basisRevision: result.basisRevision, evidence, ir,
      ...(experiments.length && { experiments }) }
    const resultActor = history.actor(id, draft.recordedRevision)
    const actor = ['gpt', 'codex', 'agent'].includes(resultActor) ? resultActor : 'codex'
    project.collaboration.propose({ id: proposalId, actor, patch: { revision: world.revision, nodes, positions, management } }, () => {
      const current = projects.revision(id)
      if (current !== world.revision) throw conflict(current)
    }, workerResult)
    return { proposalId }
  }
  const host = hostRuntime?.({ db, readProject, transact, trackChild, signal: lifecycle.signal,
    commit: (id, patch, actor, persist) => commit(id, patch, actor, undefined, persist),
  }, { workerRuntimeDiagnostic, localWorkerOptions, selectDirectory })
  const repositorySources = host?.repositorySources
  const localWorkers = host?.localWorkers
  const capabilities = { host: {
    folders: Boolean(repositorySources), localWorker: Boolean(localWorkers),
    codexSetup: Boolean(repositorySources && host?.connectCodexWorkspace), runtime: Boolean(host), pdfReader: Boolean(host?.readPdf),
  } }
  const attachedRepositories = (id, world) => repositorySources?.attached(id, world) ?? []
  function requireActiveWorkerRepository(world, task, repositories) {
    if (!task.assignment?.repository) return
    if (!taskRepositoryCurrent(task, repositories ?? attachedRepositories(world.id, world))) {
      throw new CollaborationError(409, '该 Worker 的执行文件夹已移除或变更。', { code: 'worker-repository-unavailable' })
    }
  }
  async function localWorkerStatus(id) {
    const repositories = attachedRepositories(id).map(({ id, directory }) => ({ id, directory }))
    return { repositories, availability: await host.workerDiagnostic(), sessions: localWorkers.snapshot(id) }
  }
  function localWorkerClient(id, { mode, repository, allowWorkspaceWrite }) {
    const { readProject: read, commit: write, collaboration } = openProject(id)
    const own = operation => async (...args) => {
      try { return await operation(...args) }
      catch (error) {
        const failure = workbenchFailure(error)
        if (failure) Object.assign(error, { status: failure.status, code: failure.details?.code })
        throw error
      }
    }
    return {
      read: own(read), patch: own((revision, management) => write({ revision, management })),
      renew: own(lease => workerLeaseOperation(id, lease)),
      release: own(lease => workerLeaseOperation(id, { ...lease, action: 'release' })),
      progress: own((lease, signal) => {
        signal?.throwIfAborted()
        return workerLeaseOperation(id, { ...lease, action: 'progress' })
      }),
      presence: own(collaboration.presence),
      listenerPresence: own(data => collaboration.workerListener(data, {
        assignedRepositoryId: allowWorkspaceWrite && mode === 'assigned' ? repository.id : undefined,
      })),
    }
  }
  const readHistorical = (world, revision) => history.read(world.id, revision)
  const managerExecution = createManagerExecution(db, { openProject, transact, readHistorical,
    readProposal: proposalStore.readPending, executionPool: workerExecution.snapshot, grants:managerGrants })
  const mcp = createWorkbenchMcp({ openProject, hasProject: projects.has, listProjects: projects.list, readBranchComparison, readHistorical, workerAction,
    executionPool: workerExecution.snapshot, primaryId: projects.primaryId, toolScope: mcpAccess?.scope, canvasOrigin })
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', csp)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      const origin = requestAccess(req, res)
      if (!origin) {
        if (!res.headersSent) json(res, 403, { error: '当前请求没有工作台访问权限。' })
        return
      }
      if (lifecycle.signal.aborted) {
        res.setHeader('Connection', 'close')
        return json(res, 503, { error: '工作台正在退出。' })
      }
      const url = new URL(req.url, origin)
      const route = url.pathname
      if (req.headers['x-manager-token'] !== undefined && route !== '/api/management/model-review') {
        throw new CollaborationError(403, 'Manager 凭据不能代替用户身份执行其他接口。')
      }
      // Local lifecycle control is deliberately absent from portable deployments.
      // The launcher owns a random credential in the ignored local data directory.
      if (localServiceToken && (route === '/api/local-service/status' || route === '/api/local-service/stop')) {
        const supplied = Buffer.from(req.headers.authorization ?? '')
        const expected = Buffer.from('Bearer ' + localServiceToken)
        if (requestAccess !== localRequestAccess || hasForwardingHeaders(req.headers) ||
            req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined ||
            supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          return json(res, 403, { error: '仅允许本机启动器控制此服务。' })
        }
        if (route.endsWith('/status') && req.method === 'GET') {
          return json(res, 200, { application: 'Agentlivecanvas', pid: process.pid, startedAt })
        }
        if (route.endsWith('/stop') && req.method === 'POST') {
          res.setHeader('Connection', 'close')
          res.once('finish', () => {
            void server.shutdown().catch(error => {
              console.error('Agentlivecanvas shutdown:', error.message)
              process.exitCode = 1
            })
          })
          return json(res, 200, { stopping: true, pid: process.pid })
        }
        return json(res, 405, { error: '无效的服务控制方法。' })
      }
      const projectId = url.searchParams.get('projectId') ?? projects.primaryId
      if (route === '/api/capabilities') {
        if (req.method === 'GET') return json(res, 200, capabilities)
        res.setHeader('Allow', 'GET')
        return json(res, 405, { error: '运行能力支持 GET。' })
      }
      if (route === '/api/runtime') {
        if (!capabilities.host.runtime) throw hostUnavailable()
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET')
          return json(res, 405, { error: '本机运行状态支持 GET。' })
        }
        const site = req.headers['sec-fetch-site']
        if (hasForwardingHeaders(req.headers) || (site !== undefined && !['same-origin', 'none'].includes(site))) {
          return json(res, 403, { error: '仅允许当前工作台读取本机运行状态。' })
        }
        const executionProjects = []
        const connectedProjects = new Set(workerTimers.keys())
        for (const [id, room] of rooms) {
          if (room.hasWorkerListeners()) connectedProjects.add(id)
        }
        for (const id of connectedProjects) {
          const world = readProject(id)
          const listeners = openProject(id).collaboration.listenerSnapshot(world)
            .filter(worker => worker.modes.length || worker.running)
          if (!listeners.length) continue
          const names = new Map(world.management.workers.map(worker => [worker.id, worker.name]))
          executionProjects.push({ id, title: world.title, workers: listeners.map(worker => ({
            ...worker, name: names.get(worker.workerId),
          })) })
        }
        return json(res, 200, {
          application: 'Agentlivecanvas', pid: process.pid, startedAt, port: server.address()?.port,
          repository: repositorySources?.runtimeStatus(), managerTimers: pendingReviews.size,
          workerLeaseChecks: workerTimers.size, executionPoolTimer: Boolean(executionPoolTimer),
          collaborationStreams: [...rooms.values()].reduce((count, room) => count + room.eventStreamCount(), 0),
          helpers: [...helpers.values()], executionProjects, localWorkerSessions: localWorkers?.snapshot() ?? [],
        })
      }
      if (route === '/mcp') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST')
          return json(res, 405, { error: 'MCP 端点支持 POST。' })
        }
        const message = await readJson(req)
        if (mcpAccess && !await mcpAccess.authorize(req, res, message)) {
          if (!res.headersSent) json(res, 403, { error: '当前请求没有 MCP 工具权限。' })
          return
        }
        const { status, body } = mcp(message, req.headers, url.searchParams.getAll('projectId'))
        if (status === 202) return res.writeHead(status).end()
        return json(res, status, body)
      }
      if (route === '/api/collaboration/codex-setup') {
        if (!capabilities.host.codexSetup) throw hostUnavailable()
        const connection = localMcpConnection(origin, projectId)
        if (!connection) throw new InputError('无法识别当前画板的本机 MCP 地址。')
        if (req.method === 'GET') return json(res, 200, { workspaces: await host.codexWorkspaces(repositorySources.list(projectId), connection) })
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'GET, POST')
          return json(res, 405, { error: 'Codex 接入仅支持读取配置和确认接入。' })
        }
        if (!localWorkbenchAction(req.headers, origin)) {
          return json(res, 403, { error: '请从本机工作台确认 Codex 接入。' })
        }
        const input = await readJson(req, 2048)
        if (!input || Object.keys(input).length !== 1 || !isId(input.repositoryId)) throw new InputError('请选择当前项目已登记的仓库。')
        const repository = repositorySources.list(projectId).find(source => source.id === input.repositoryId)
        if (!repository) throw new CollaborationError(404, '该仓库尚未在当前项目登记。')
        return json(res, 200, { workspace: await host.connectCodexWorkspace(repository, connection) })
      }
      if (route === '/api/projects') {
        if (req.method === 'GET') return json(res, 200, projects.list())
        if (req.method === 'POST') return json(res, 201, createProject(await readJson(req, 128 * 1024 * 1024)))
      }
      if (route === '/api/repository-sources') {
        readProject(projectId)
        if (req.method === 'GET') return json(res, 200, { sources: repositorySources?.list(projectId) ?? [] })
        if (!capabilities.host.folders) throw hostUnavailable()
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'GET, POST')
          return json(res, 405, { error: '仓库观察支持读取和操作请求。' })
        }
        const { action, id, ...binding } = await readJson(req, 8192)
        if (action === 'pick' || action === 'bind') {
          if (!localWorkbenchAction(req.headers, origin)) {
            return json(res, 403, { error: '请从本机同源的 Agentlivecanvas 添加文件夹。' })
          }
          if (id !== undefined || Object.keys(binding).some(key => action === 'pick' || !['directory', 'scope'].includes(key))) {
            throw new InputError('添加文件夹只接收本机目录和可选目标空间。')
          }
          if (action === 'bind') {
            const { source, created } = await repositorySources.bind(projectId, binding)
            return json(res, created ? 201 : 200, { source })
          }
          res.setHeader('Connection', 'close')
          const disconnected = new AbortController()
          const signal = AbortSignal.any([disconnected.signal, lifecycle.signal])
          const close = () => { if (!res.writableEnded) disconnected.abort() }
          res.once('close', close)
          try {
            const selection = await host.pickDirectory(signal)
            if (signal.aborted) return
            const directory = selection === null ? null : await host.resolveRepositoryDirectory(selection)
            if (!signal.aborted) return json(res, 200, { directory })
          } catch (error) {
            if (!signal.aborted) throw error
          } finally {
            res.removeListener('close', close)
            if (lifecycle.signal.aborted && !res.destroyed && !res.writableEnded) {
              json(res, 503, { error: 'Agentlivecanvas 正在关闭。' })
            }
          }
          return
        }
        if (!isId(id)) throw new InputError('请提供仓库观察对象 ID。')
        if (action === 'register') {
          if (req.headers.origin !== undefined || req.headers['sec-fetch-mode'] !== undefined) {
            return json(res, 403, { error: '本地仓库目录须从本机终端登记。' })
          }
          const source = await repositorySources.register(projectId, { id, ...binding })
          return json(res, 201, { source })
        }
        if (action === 'sample' || action === 'unpin') {
          if (!localWorkbenchAction(req.headers, origin)) {
            return json(res, 403, { error: '请从本机同源的 Agentlivecanvas 管理仓库摘录。' })
          }
          if (Object.keys(binding).some(key => !['bindingId', 'path'].includes(key))) {
            throw new InputError('仓库摘录操作只接收绑定 ID 和仓库内文件路径。')
          }
          const source = await repositorySources.setSampleFile(projectId, id, binding, action === 'sample')
          return json(res, 200, { source })
        }
        if (Object.keys(binding).length) throw new InputError('仓库观察操作只接收已登记的对象 ID。')
        if (action === 'refresh') return json(res, 200, { source: await repositorySources.refresh(projectId, id) })
        if (action === 'detach') {
          repositorySources.detach(projectId, id)
          const stopped = localWorkers?.stopRepository(projectId, id)
          reviewWhenQuiet(readProject(projectId))
          await stopped
          return json(res, 200, { removed: id })
        }
        if (action === 'enable' || action === 'pause') {
          return json(res, 200, { source: await repositorySources.setEnabled(projectId, id, action === 'enable') })
        }
        throw new InputError('仓库观察操作无效。')
      }
      const projectRoute = /^\/api\/projects\/([a-zA-Z0-9_:-]+)(\/export)?$/.exec(route)
      if (projectRoute && req.method === 'GET') {
        const project = readProject(projectRoute[1])
        return json(res, 200, projectRoute[2] ? exportProject(project) : project)
      }
      const branchRoute = /^\/api\/projects\/([a-zA-Z0-9_:-]+)\/(branches|comparison|merge)$/.exec(route)
      if (branchRoute) {
        const [, id, action] = branchRoute
        if (action === 'comparison') {
          if (req.method !== 'GET') {
            res.setHeader('Allow', 'GET')
            return json(res, 405, { error: '研究方案比较支持 GET。' })
          }
          const query = url.searchParams
          function number(key) {
            if (!query.has(key)) return undefined
            const value = query.get(key)
            if (!/^\d+$/.test(value)) throw new InputError(`${key} 须为非负整数。`)
            return Number(value)
          }
          const offset = number('offset'), experimentId = query.get('experimentId') ?? undefined
          return json(res, 200, readBranchComparison(id, { offset, experimentId, runOffset: number('runOffset'),
            includeChanges: !offset && experimentId === undefined }))
        }
        if (action === 'branches' && req.method === 'GET') {
          readProject(id)
          return json(res, 200, { branches: projects.list().projects.filter(row => row.branchOf === id) })
        }
        if (req.method === 'POST') {
          const input = await readJson(req)
          if (action === 'branches') {
            const source = readAt(id, input.revision)
            return json(res, 201, createProject({ id: input.id, title: input.title,
              document: forkSelection(source, input) }, id, source.revision))
          }
          const info = projects.branch(id)
          if (!info) throw new CollaborationError(404, '找不到该研究分支。')
          const source = readAt(info.branchOf, input.revision)
          const candidate = readAt(id, input.branchRevision)
          const bases = readBranchBases(source, candidate, historical(source, info.baseRevision), historical(candidate, 0))
          const { next, changes, conflicts, accepted } = mergeSelection(source, candidate, bases, input)
          if (conflicts) throw new CollaborationError(409, '原项目已修改所选对象或关联内容。请结合原项目重新比较。', {
            revision: source.revision, branchRevision: candidate.revision, conflicts,
          })
          if (input.preview === true) return json(res, 200, { fromRevision: info.baseRevision, toRevision: source.revision,
            branchRevision: candidate.revision, changes, impact: semanticRevisionChanges(source, next) })
          if (!changes.length) throw new InputError('所选分支改动已经存在于原项目。')
          const receipt = { branchId: id, branchRevision: candidate.revision, accepted }
          return json(res, 200, commitWorld(next, 'merge', undefined, () => readAt(id, candidate.revision), receipt))
        }
      }
      if (route === '/api/project/context') {
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET')
          return json(res, 405, { error: '画布上下文支持 GET。' })
        }
        const { readProject: read, collaboration, readContextAuthority } = openProject(projectId)
        const world = read()
        const address = contextAddress(world, url.searchParams)
        return json(res, 200, canvasContext(world, { ...address, collaboration: collaboration.snapshot(world.revision, world),
          authority: readContextAuthority?.() }))
      }
      const { readProject: read, preview, commit, collaboration } =
        route === '/api/project' || route.startsWith('/api/project/') ||
        route === '/api/collaboration' || route.startsWith('/api/collaboration/') ? openProject(projectId) : {}
      if (route === '/api/collaboration/events' && req.method === 'GET') return collaboration.attach(res, read().revision)
      if (route === '/api/collaboration' && req.method === 'GET') {
        return json(res, 200, { ...collaboration.snapshot(), executionPool: executionPoolView() })
      }
      if (route === '/api/collaboration/presence' && req.method === 'POST') {
        return json(res, 200, collaboration.presence(await readJson(req)))
      }
      if (route === '/api/management/execution-pool') {
        if (req.method === 'GET') return json(res, 200, workerExecution.snapshot())
        if (req.method === 'POST') {
          const input = await readJson(req, 1024)
          const result = transact(() => workerExecution.configure(input))
          watchExecutionPool()
          return json(res, 200, result)
        }
        res.setHeader('Allow', 'GET, POST')
        return json(res, 405, { error: '本机执行资源接口支持 GET 和 POST。' })
      }
      if (route === '/api/management/local-worker-check') {
        if (!capabilities.host.localWorker) throw hostUnavailable()
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET')
          return json(res, 405, { error: '本机 Worker 检查支持 GET。' })
        }
        const site = req.headers['sec-fetch-site']
        if (site !== undefined && !['same-origin', 'none'].includes(site)) {
          return json(res, 403, { error: '仅允许当前工作台读取本机 Worker 检查。' })
        }
        if (url.search) throw new InputError('本机 Worker 检查无需参数。')
        res.setHeader('Cache-Control', 'no-store')
        return json(res, 200, await host.workerDiagnostic())
      }
      if (route === '/api/management/local-worker') {
        if (!capabilities.host.localWorker) throw hostUnavailable()
        const site = req.headers['sec-fetch-site']
        if (hasForwardingHeaders(req.headers) || (site !== undefined && !['same-origin', 'none'].includes(site))) {
          throw new CollaborationError(403, '仅允许直接连接当前工作台的本机浏览器管理监听。')
        }
        if (!isId(url.searchParams.get('projectId'))) throw new InputError('请明确指定监听的项目。')
        if (req.method === 'GET') return json(res, 200, await localWorkerStatus(projectId))
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'GET, POST')
          return json(res, 405, { error: '本机监听支持 GET 和 POST。' })
        }
        if (!localWorkbenchAction(req.headers, origin)) throw new CollaborationError(403, '请从本机工作台启动或停止监听。')
        const input = await readJson(req, 2048)
        const { action, workerId, mode, repositoryId, allowWorkspaceWrite } = input ?? {}
        const fields = ['action', 'workerId', 'mode', ...(action === 'start' ? ['repositoryId', 'allowWorkspaceWrite'] : [])]
        if (!input || Array.isArray(input) || !isId(workerId) || !['assigned', 'discussion'].includes(mode) ||
            !['start', 'stop'].includes(action) || Object.keys(input).some(field => !fields.includes(field))) {
          throw new InputError('请指定 Worker、监听模式和有效的操作。')
        }
        if (action === 'start') {
          if (!isId(repositoryId) || (allowWorkspaceWrite !== undefined && typeof allowWorkspaceWrite !== 'boolean')) {
            throw new InputError('请选择已绑定的仓库，并确认需要的执行权限。')
          }
          const worker = readProject(projectId).management?.workers.find(row => row.id === workerId)
          const repository = attachedRepositories(projectId).find(row => row.id === repositoryId)
          if (!worker || !repository) throw new CollaborationError(404, '本项目没有该执行资源或仓库绑定。')
          localWorkers.start({ projectId, worker, mode, repository,
            client: localWorkerClient(projectId, { mode, repository, allowWorkspaceWrite }), allowWorkspaceWrite })
        } else {
          readProject(projectId)
          await localWorkers.stop({ projectId, workerId, mode })
        }
        return json(res, 200, await localWorkerStatus(projectId))
      }
      if (route === '/api/management/agenda') {
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET')
          return json(res, 405, { error: '管理议程支持 GET。' })
        }
        const revision = url.searchParams.get('revision')
        if (revision === null || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) throw new InputError('请指定项目版本。')
        const world = readAt(projectId, Number(revision))
        return json(res, 200, { revision: world.revision, decision: reviewProject(world, managerReviewOptions(world)) })
      }
      if (route === '/api/management/manager-grant') {
        if (requestAccess !== localRequestAccess || !localWorkbenchAction(req.headers,origin)) {
          throw new CollaborationError(403,'请从本机同源工作台管理持续授权。')
        }
        const world=readProject(projectId)
        if(req.method==='GET') return json(res,200,{grant:managerGrants.current(world.id) ?? null})
        if(req.method!=='POST') return json(res,405,{error:'使用 GET 或 POST 管理授权。'})
        const input=await readJson(req,16384)
        return json(res,200,transact(()=>managerGrants.configure(readProject(projectId),input,attachedRepositories(projectId))))
      }
      if (route === '/api/management/model-review') {
        if (req.method === 'GET') return json(res, 200, managerExecution.status(projectId))
        if (req.method === 'POST') return json(res, 200, managerExecution.command(projectId, await readJson(req, 20 * 1024), req.headers['x-manager-token']))
        res.setHeader('Allow', 'GET, POST')
        return json(res, 405, { error: '本机模型评估接口支持 GET 和 POST。' })
      }
      if (route === '/api/management/worker-lease' && req.method === 'POST') {
        return json(res, 200, workerLeaseOperation(projectId, await readJson(req, 40 * 1024)))
      }
      if (route === '/api/management/worker-listener') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST')
          return json(res, 405, { error: 'Worker 监听接口支持 POST。' })
        }
        if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
          return json(res, 403, { error: 'Worker 监听须从本机终端登记。' })
        }
        if (!isId(url.searchParams.get('projectId'))) throw new InputError('请明确指定监听的项目 ID。')
        const input = await readJson(req, 8192)
        return json(res, 200, openProject(projectId).collaboration.workerListener(input))
      }
      if (route === '/api/management/worker-writeback') {
        if (req.method === 'POST') return json(res, 200, reviewWorkerWriteback(projectId, await readJson(req, 1024)))
        res.setHeader('Allow', 'POST')
        return json(res, 405, { error: 'Worker 回写审阅支持 POST 请求。' })
      }
      if (route === '/api/collaboration/proposal-receipts') {
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET')
          return json(res, 405, { error: '提案回执支持 GET。' })
        }
        const page = {}
        for (const key of ['offset', 'limit']) {
          if (!url.searchParams.has(key)) continue
          const value = url.searchParams.get(key)
          if (!/^\d+$/.test(value)) throw new InputError(`${key} 须为非负整数。`)
          page[key] = Number(value)
        }
        return json(res, 200, collaboration.proposalReceipts(page))
      }
      const [, proposalSegment, section] = /^\/api\/collaboration\/proposals\/([^/]+)(?:\/(structure|renewal|status|candidate))?$/.exec(route) ?? []
      if (proposalSegment && (section || req.method === 'GET' || req.method === 'POST')) {
        let proposalId
        try { proposalId = decodeURIComponent(proposalSegment) }
        catch { throw new InputError('提案 ID 格式无效。') }
        if (!/^[a-zA-Z0-9_:-]+$/.test(proposalId)) throw new InputError('提案 ID 格式无效。')
        if (section === 'status') {
          if (req.method !== 'GET') {
            res.setHeader('Allow', 'GET')
            return json(res, 405, { error: '提案审阅状态支持 GET。' })
          }
          return json(res, 200, collaboration.proposalStatus(proposalId, url.searchParams.get('reviewId') ?? undefined))
        }
        if (section === 'structure') {
          if (req.method !== 'GET') {
            res.setHeader('Allow', 'GET')
            return json(res, 405, { error: '提案画布比较支持 GET。' })
          }
          return json(res, 200, collaboration.structure(proposalId, {
            collection: url.searchParams.get('collection') ?? undefined,
            subjectId: url.searchParams.get('subjectId') ?? undefined,
          }))
        }
        if (section === 'candidate') {
          if (req.method === 'GET') return json(res, 200, collaboration.candidate(proposalId, url.searchParams.get('reviewId') ?? undefined))
          if (req.method === 'POST') {
            const sameOrigin = requestAccess === localRequestAccess ? localWorkbenchAction(req.headers, origin) : req.headers.origin === origin
            if (!sameOrigin) throw new CollaborationError(403, '请从当前工作台编辑候选修改。')
            return json(res, 200, collaboration.editCandidate(proposalId, await readJson(req)))
          }
          res.setHeader('Allow', 'GET, POST')
          return json(res, 405, { error: '候选修改支持 GET 和 POST。' })
        }
        if (section === 'renewal') {
          if (req.method === 'POST' && collaboration.proposal(proposalId).managerOrigin &&
              !localWorkbenchAction(req.headers, origin)) throw new CollaborationError(403,'请从画布确认候选依据。')
          if (req.method === 'GET') return json(res, 200, collaboration.renewal(proposalId))
          if (req.method === 'POST') return json(res, 200, collaboration.renewal(proposalId, await readJson(req, 1024)))
          res.setHeader('Allow', 'GET, POST')
          return json(res, 405, { error: '重新核对提案支持 GET 或 POST。' })
        }
        if (req.method === 'GET') return json(res, 200, collaboration.proposal(proposalId))
        if (collaboration.proposal(proposalId).managerOrigin &&
          !localWorkbenchAction(req.headers, origin)) throw new CollaborationError(403,'请由用户在画布上处理候选。')
        const { action, basisRevision, reviewId, clientId, scope } = await readJson(req)
        const address = clientId !== undefined ? canvasAddress({ clientId, scope: scope ?? null }, read()) : undefined
        const outcome = collaboration.resolve(proposalId, action, basisRevision, reviewId, address)
        if (action === 'dismiss' && address) {
          history.recordProposalAction(projectId, {
            ...address, atRevision: read().revision, action: 'dismiss',
            proposalId, reviewId: outcome.reviewId,
          })
        }
        return json(res, 200, outcome)
      }
      if (route === '/api/attachments/read-link') {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST')
          return json(res, 405, { error: '网页阅读支持 POST。' })
        }
        const sameOrigin = requestAccess === localRequestAccess ? localWorkbenchAction(req.headers, origin) : req.headers.origin === origin
        if (!sameOrigin) throw new CollaborationError(403, '请从当前工作台打开网页阅读。')
        const { objectId, url: requested } = await readJson(req, 4096)
        if (!isId(objectId) || typeof requested !== 'string') throw new InputError('请选择当前对象上的网页链接。')
        const { nodes } = readProject(projectId)
        const appearance = nodes.find(node => node.id === objectId)
        const object = appearance?.sourceId ? nodes.find(node => node.id === appearance.sourceId) : appearance
        const link = object?.media?.find(item => item.type === 'link' && item.url === requested)
        if (!link) throw new CollaborationError(404, '当前对象中找不到该网页链接。')
        const request = new AbortController()
        res.once('close', () => request.abort())
        const page = await readWebAttachment(link.url, request.signal)
        if (!res.destroyed) return json(res, 200, page)
        return
      }
      if (route === '/api/assets' && req.method === 'POST') {
        const bytes = await readBody(req, maxAssetBytes)
        if (!bytes.length) throw new InputError('附件不能为空。')
        const type = mediaType(req)
        const mime = inlineImage(type, bytes) ? type : type === 'application/pdf' ? type : 'application/octet-stream'
        const id = randomUUID()
        insertAsset.run(id, mime, assetName(req.headers['x-workbench-filename']), bytes)
        return json(res, 201, { url: '/api/assets/' + id })
      }
      const assetTextId = /^\/api\/assets\/([a-f0-9-]{36})\/text$/.exec(route)?.[1]
      if (assetTextId && req.method === 'GET') {
        const world = readProject(projectId)
        const requested = '/api/assets/' + assetTextId
        const references = world.nodes.flatMap(node => (node.media ?? []).filter(media => media.url === requested))
        const asset = references.length && selectAsset.get(assetTextId)
        if (!asset) throw new CollaborationError(404, '项目中找不到该附件。')
        const kinds = references.map(readableAttachmentKind)
        const kind = url.searchParams.get('kind') ?? (kinds.includes('pdf') ? 'pdf' : kinds.find(Boolean))
        if (!kind || !kinds.includes(kind)) throw new CollaborationError(415, '当前附件格式无法在工作台内读取。')
        const page = attachmentPage(url.searchParams.get('page'))
        if (kind === 'pdf' && !capabilities.host.pdfReader) throw hostUnavailable()
        const content = kind === 'pdf' ? await host.readPdf(asset, page) : readPlainAttachment(asset, page, lifecycle.signal)
        return json(res, 200, content)
      }
      const assetId = /^\/api\/assets\/([a-f0-9-]{36})$/.exec(route)?.[1]
      if (assetId && req.method === 'GET') {
        const asset = selectAsset.get(assetId)
        if (!asset) return json(res, 404, { error: '找不到附件。' })
        if (!asset.mime.startsWith('image/')) res.setHeader('Content-Disposition', attachment(asset.name))
        res.writeHead(200, { 'Content-Type': asset.mime, 'Content-Length': asset.bytes.length,
          'Cross-Origin-Resource-Policy': 'same-origin' })
        return res.end(asset.bytes)
      }
      if (route === '/api/project/preview' && req.method === 'POST') {
        return json(res, 200, preview(await readJson(req)).next)
      }
      if (route === '/api/project/history/canvas') {
        if (req.method === 'GET') {
          const world = read()
          const address = canvasAddress({ clientId: url.searchParams.get('clientId'), scope: url.searchParams.get('scope') }, world)
          return json(res, 200, canvasStatus(world, address))
        }
        if (req.method === 'PATCH') return json(res, 200, saveCanvas(projectId, await readJson(req)))
        if (req.method === 'POST') return json(res, 200, traverseCanvas(projectId, await readJson(req)))
        res.setHeader('Allow', 'GET, PATCH, POST')
        return json(res, 405, { error: '画布历史接口支持 GET、PATCH 和 POST。' })
      }
      if (route === '/api/project/history' && req.method === 'GET') {
        const { id, revision } = read()
        return json(res, 200, history.list(id, revision, Number(url.searchParams.get('offset') ?? 0),
          Number(url.searchParams.get('limit') ?? 20)))
      }
      const versionRoute = /^\/api\/project\/history\/(\d+)(?:\/(diff|restore))?$/.exec(route)
      if (versionRoute) {
        const [, number, action] = versionRoute
        const target = Number(number)
        if (req.method === 'GET' && action !== 'restore') {
          const current = read()
          const from = historical(current, target)
          if (!action && url.searchParams.get('view') === 'outline') {
            return json(res, 200, { revision: from.revision, outline: from.outline ?? null })
          }
          if (!action) return json(res, 200, from)
          const to = url.searchParams.has('to') ? historical(current, Number(url.searchParams.get('to'))) : current
          return json(res, 200, { fromRevision: from.revision, toRevision: to.revision,
            changes: describeChanges(from, to, { outlineFields: true }), impact: semanticRevisionChanges(from, to) })
        }
        if (req.method === 'POST' && action === 'restore') {
          const input = await readJson(req)
          const current = readAt(projectId, input.revision)
          const from = historical(current, target)
          const next = restoreSelection(current, from, input)
          const priorMedia = new Map(current.nodes.map(node => [node.id, JSON.stringify(node.media)]))
          requireAssets(next.nodes.filter(node => JSON.stringify(node.media) !== priorMedia.get(node.id)))
          const changes = describeChanges(current, next, { outlineFields: true })
          if (input.preview === true) return json(res, 200, {
            fromRevision: from.revision, toRevision: current.revision, changes,
            impact: semanticRevisionChanges(current, next),
          })
          if (!changes.length) throw new InputError('所选内容与该历史版本一致。')
          return json(res, 200, commitWorld(next, 'restore'))
        }
      }
      if (route === '/api/project') {
        if (req.method === 'GET') return json(res, 200, read())
        if (req.method === 'PATCH') return json(res, 200, commit(await readJson(req)))
        res.setHeader('Allow', 'GET, PATCH')
        return json(res, 405, { error: '此接口支持 GET 和 PATCH。' })
      }
      const asset = Object.hasOwn(assets, route) && assets[route]
      if (req.method !== 'GET' || !asset) return json(res, 404, { error: '路径不存在。' })
      try {
        const file = await readFile(new URL(`./dist/${asset[0]}`, import.meta.url))
        if (route === '/experiment-worker.js') res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'none'; script-src 'none'")
        res.writeHead(200, { 'Content-Type': asset[1] })
        res.end(file)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('前端尚未构建。请在项目目录运行 npm run build。')
      }
    } catch (error) {
      const failure = workbenchFailure(error)
      if (failure) return json(res, failure.status, { error: error.message, ...failure.details })
      console.error(error)
      return json(res, 500, { error: '项目状态暂时无法读取或保存。请查看本地服务日志。' })
    }
  })
  server.once('listening', () => {
    for (const { id } of projects.list().projects) {
      const world = readProject(id)
      reviewWhenQuiet(world)
      watchWorkerLeases(world)
    }
    repositorySources?.start()
    watchExecutionPool()
  })
  let backgroundStopping, databaseClosing
  function stopBackground() {
    if (backgroundStopping) return backgroundStopping
    lifecycle.abort()
    repositorySources?.close()
    for (const room of rooms.values()) room.close()
    clearTimeout(executionPoolTimer)
    for (const { timer } of pendingReviews.values()) clearTimeout(timer)
    pendingReviews.clear()
    for (const { timer } of workerTimers.values()) clearTimeout(timer)
    workerTimers.clear()
    backgroundStopping = Promise.resolve(localWorkers?.close()).then(() => {
      for (const room of rooms.values()) room.close()
    })
    return backgroundStopping
  }
  const closeDatabase = () => databaseClosing ??= stopBackground().then(() => db.close())
  const closeSocket = server.close.bind(server)
  server.close = callback => {
    stopBackground()
    // End streams gracefully first. A stalled HTTP client cannot keep the
    // listening process alive forever; worker cleanup still precedes db.close.
    const deadline = setTimeout(() => server.closeAllConnections(), 3000)
    deadline.unref()
    return closeSocket(error => {
      clearTimeout(deadline)
      void closeDatabase().then(() => {
        if (typeof callback === 'function') callback(error)
      }, failure => {
        if (typeof callback === 'function') callback(failure)
        else console.error('Agentlivecanvas 关闭项目数据库失败', failure.message)
      })
    })
  }
  let shutdown
  server.shutdown = () => shutdown ??= new Promise((resolve, reject) => {
    server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve())
  })
  return server
}

if ((typeof WORKBENCH_NO_DESKTOP === 'undefined' || !WORKBENCH_NO_DESKTOP) &&
    process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.WORKBENCH_PORT ?? 4317)
  process.title = 'Agentlivecanvas'
  const { createDesktopRuntime } = await import('./server-host-runtime.mjs')
  const server = createWorkbench({ hostRuntime: createDesktopRuntime, localServiceToken: process.env.WORKBENCH_LOCAL_SERVICE_TOKEN })
  let closing
  const shutdown = () => closing ??= server.shutdown().catch(error => {
    console.error('Agentlivecanvas 退出失败', error.message)
    process.exitCode = 1
  }).finally(() => {
    process.removeListener('SIGINT', shutdown)
    process.removeListener('SIGTERM', shutdown)
  })
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  server.once('error', error => {
    console.error('Agentlivecanvas 启动失败', error.message)
    process.exitCode = 1
    void shutdown()
  })
  server.listen(port, '127.0.0.1', function () {
    console.log(`Agentlivecanvas  PID ${process.pid}  http://127.0.0.1:${this.address().port}`)
  })
}
