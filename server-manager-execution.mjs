import { randomUUID } from 'node:crypto'
import { CollaborationError, isId } from './server-collaboration.mjs'
import { decisionBirth, managerSnapshot } from './server-mcp.mjs'
import { assignableWorkers, canSupervisePause, isProjectReview, taskAssignmentCurrent, taskBasisChange, taskBasisOptions } from './src/management.mjs'
import { InputError } from './src/project.mjs'

const leaseLifetime = 5 * 60_000
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const fields = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key))

export function createManagerExecution(db, { openProject, transact, readHistorical, readProposal, executionPool }) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_manager_execution (
    project_id TEXT PRIMARY KEY,
    epoch_id TEXT NOT NULL, basis_revision INTEGER NOT NULL,
    lease_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
    state TEXT NOT NULL, proposal_id TEXT
  )`)
  const read = db.prepare(`SELECT epoch_id AS epochId, basis_revision AS basisRevision, lease_id AS leaseId,
    expires_at AS expiresAt, state, proposal_id AS proposalId FROM project_manager_execution WHERE project_id = ?`)
  const acquire = db.prepare(`INSERT INTO project_manager_execution VALUES (?, ?, ?, ?, ?, 'reasoning', NULL)
    ON CONFLICT(project_id) DO UPDATE SET epoch_id=excluded.epoch_id, basis_revision=excluded.basis_revision,
    lease_id=excluded.lease_id, expires_at=excluded.expires_at, state=excluded.state, proposal_id=NULL`)
  const finish = db.prepare(`UPDATE project_manager_execution SET state=?, proposal_id=?
    WHERE project_id=? AND epoch_id=? AND lease_id=? AND state='reasoning'`)
  const verified = new Map()

  function currentEpoch(world) {
    if (world.management.observation) return
    const epoch = world.management.decisions.findLast(isProjectReview)
    if (!epoch?.automated) return
    if (verified.get(world.id) !== epoch.id) {
      const entry = decisionBirth(world, epoch, readHistorical)
      if (!entry?.original.automated) return
      verified.set(world.id, epoch.id)
    }
    return epoch
  }

  function projectStatus(world, attempt) {
    if (!world.management?.reviewEnabled) return { state: 'disabled' }
    if (attempt?.state === 'reasoning' && attempt.expiresAt > Date.now()) {
      return { state: 'reasoning', epochId: attempt.epochId, basisRevision: attempt.basisRevision }
    }
    if (attempt?.state === 'proposed' && readProposal(world.id, attempt.proposalId)) {
      const state = world.revision === attempt.basisRevision ? 'proposed' : 'stale'
      return { state, epochId: attempt.epochId, basisRevision: attempt.basisRevision, proposalId: attempt.proposalId }
    }
    const epoch = currentEpoch(world)
    if (!epoch) return { state: 'waiting' }
    if (attempt?.epochId !== epoch.id) return { state: 'ready', epochId: epoch.id, basisRevision: world.revision }
    const state = attempt.state === 'reasoning' ? 'failed' : attempt.state === 'proposed' ? 'waiting' : attempt.state
    return { state, epochId: epoch.id, basisRevision: attempt.basisRevision }
  }

  function claim(project) {
    return transact(() => {
      const world = project.readProject()
      const status = projectStatus(world, read.get(world.id))
      if (status.state !== 'ready') return status
      const { epochId, basisRevision } = status
      const leaseId = randomUUID()
      const expiresAt = Date.now() + leaseLifetime
      const agenda = { project: { id: world.id, title: world.title, revision: basisRevision },
        ...managerSnapshot(world, project.collaboration, {}, executionPool(), project.executionRepositories?.(world), readHistorical) }
      acquire.run(world.id, epochId, basisRevision, leaseId, expiresAt)
      return { ...status, state: 'reasoning', claim: { id: epochId, leaseId, basisRevision, expiresAt, agenda } }
    })
  }

  function complete(world, project, attempt, choice) {
    const { epochId, leaseId, basisRevision } = attempt
    const retire = (state, proposalId) => {
      if (finish.run(state, proposalId ?? null, world.id, epochId, leaseId).changes !== 1) {
        throw new CollaborationError(409, '模型评估的执行权已变化。')
      }
      return { state, epochId, basisRevision, ...(proposalId && { proposalId }) }
    }
    function stillCurrent(current) {
      return current.revision === basisRevision && current.management?.reviewEnabled && currentEpoch(current)?.id === epochId
    }
    if (!stillCurrent(world)) return retire('stale')
    const management = managerChoice(world, choice, leaseId, project.executionRepositories?.(world))
    const proposalId = 'model:' + leaseId
    let result
    try {
      project.collaboration.propose({ id: proposalId, actor: 'codex', patch: { revision: basisRevision, management } }, () => {
        if (!stillCurrent(project.readProject())) throw new CollaborationError(409, '模型评估期间项目版本已变化。')
        result = retire('proposed', proposalId)
      })
    } catch (error) {
      if (error.status === 409 && !stillCurrent(project.readProject())) return retire('stale')
      throw error
    }
    if (result) return result
    const saved = read.get(world.id)
    if (saved?.leaseId === leaseId && saved.state === 'proposed') {
      return { state: 'proposed', epochId, basisRevision, proposalId: saved.proposalId }
    }
    throw new CollaborationError(409, '模型评估的执行权已变化。')
  }

  return {
    status(projectId) {
      const world = openProject(projectId).readProject()
      return projectStatus(world, read.get(projectId))
    },
    command(projectId, input) {
      const project = openProject(projectId)
      if (input?.action === 'claim' && fields(input, ['action'])) return claim(project)
      if (!['complete', 'fail'].includes(input?.action) || !fields(input, input.action === 'complete'
        ? ['action', 'id', 'leaseId', 'choice'] : ['action', 'id', 'leaseId']) || !isId(input.id) || !isId(input.leaseId)) {
        throw new InputError('请提供有效的模型评估操作和执行凭据。')
      }
      const world = project.readProject()
      const attempt = read.get(world.id)
      if (attempt?.epochId !== input.id || attempt.leaseId !== input.leaseId) throw new CollaborationError(409, '模型评估的执行权已变化。')
      const { state, epochId, basisRevision, proposalId } = attempt
      if (state !== 'reasoning') return { state, epochId, basisRevision, ...(proposalId && { proposalId }) }
      if (attempt.expiresAt <= Date.now()) throw new CollaborationError(409, '模型评估的执行权已过期。')
      if (input.action === 'complete') return complete(world, project, attempt, input.choice)
      if (finish.run('failed', null, world.id, epochId, input.leaseId).changes !== 1) {
        throw new CollaborationError(409, '模型评估的执行权已变化。')
      }
      return { state: 'failed', epochId, basisRevision }
    },
  }
}

function managerChoice(world, choice, leaseId, executionRepositories) {
  const decisionId = 'manager:' + leaseId
  if (choice?.action === 'task-pause') {
    if (!fields(choice, ['action', 'reason', 'taskId'])) throw new InputError('暂停判断包含未知字段。')
    const task = world.management.tasks.find(row => row.id === choice.taskId)
    if (!canSupervisePause(task)) throw new InputError('当前管理议程中无法对该任务建议暂停。')
    return { type: 'pause', id: task.id, decisionId, reason: choice.reason }
  }
  if (choice?.action === 'assign') {
    if (!fields(choice, ['action', 'reason', 'taskId', 'workerId', 'repositoryId', 'repositoryBindingId'])) throw new InputError('任务分配包含未知字段。')
    const { taskId, workerId, reason } = choice
    const { management } = world
    const task = management.tasks.find(row => row.id === taskId)
    if (taskAssignmentCurrent(management, task, executionRepositories)) {
      throw new InputError('该任务已经确认分配给 Worker。')
    }
    const nodes = new Set(world.nodes.map(node => node.id))
    if (!assignableWorkers(management, task, nodes, executionRepositories).slice(0, 6).some(worker => worker.id === workerId)) {
      throw new InputError('管理议程中没有该任务和 Worker 的可分配组合。')
    }
    const { repositoryId, repositoryBindingId } = choice
    return { type: 'assign', id: taskId, workerId, decisionId, reason,
      ...(repositoryId !== undefined && { repositoryId }), ...(repositoryBindingId !== undefined && { repositoryBindingId }) }
  }
  if (choice?.action === 'task-review') {
    if (!fields(choice, ['action', 'reason', 'taskId', 'disposition'])) throw new InputError('任务依据判断包含未知字段。')
    const task = world.management.tasks.find(row => row.id === choice.taskId)
    const change = taskBasisChange(task)
    if (!change || !taskBasisOptions(task).includes(choice.disposition)) {
      throw new InputError('该任务当前不能采用这个依据判断。')
    }
    return { type: 'taskReview', id: task.id, decisionId, reason: choice.reason,
      observedRevision: change.revision, disposition: choice.disposition }
  }
  return { type: 'review', id: decisionId, judgment: choice ?? null }
}
