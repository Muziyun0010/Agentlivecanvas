import { isDeepStrictEqual } from 'node:util'
import { semanticGraph, semanticRevisionChanges } from './src/project-semantics.mjs'
import { randomUUID } from 'node:crypto'
import { CollaborationError, isId } from './server-collaboration.mjs'
import { decisionBirth, managerSnapshot } from './server-mcp.mjs'
import { assignableWorkers, canSupervisePause, isProjectReview, taskAssignmentCurrent, taskBasisChange, taskBasisOptions } from './src/management.mjs'
import { InputError } from './src/project.mjs'

const leaseLifetime = 5 * 60_000
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const fields = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key))

export function createManagerExecution(db, { openProject, transact, readHistorical, readProposal, executionPool, grants }) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_manager_execution (
    project_id TEXT PRIMARY KEY,
    epoch_id TEXT NOT NULL, basis_revision INTEGER NOT NULL,
    lease_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
    state TEXT NOT NULL, proposal_id TEXT
  )`)
  if (!db.prepare('PRAGMA table_info(project_manager_execution)').all().some(r=>r.name==='grant_id')) {
    db.exec('ALTER TABLE project_manager_execution ADD COLUMN grant_id TEXT')
  }
  const read = db.prepare(`SELECT epoch_id AS epochId, basis_revision AS basisRevision, lease_id AS leaseId,
    expires_at AS expiresAt, grant_id AS grantId, state, proposal_id AS proposalId FROM project_manager_execution WHERE project_id = ?`)
  const acquire = db.prepare(`INSERT INTO project_manager_execution VALUES (?, ?, ?, ?, ?, 'reasoning', NULL, ?)
    ON CONFLICT(project_id) DO UPDATE SET epoch_id=excluded.epoch_id, basis_revision=excluded.basis_revision,
    lease_id=excluded.lease_id, expires_at=excluded.expires_at, state=excluded.state, proposal_id=NULL, grant_id=excluded.grant_id`)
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
    const grant=grants.current(world.id)
    const sameGrant=(attempt?.grantId ?? null)===(grant?.id ?? null)
    if (!world.management?.reviewEnabled) return { state: 'disabled' }
    if (sameGrant && (!grant || grants.live(grant)) && attempt?.state === 'reasoning' && attempt.expiresAt > Date.now()) {
      return { state: 'reasoning', epochId: attempt.epochId, basisRevision: attempt.basisRevision }
    }
    const pending = attempt?.state === 'proposed' && readProposal(world.id, attempt.proposalId)
    if (pending) {
      const state = world.revision === pending.basedOnRevision ? 'proposed' : 'stale'
      return { state, epochId: attempt.epochId, basisRevision: attempt.basisRevision, proposalId: attempt.proposalId }
    }
    if (!grant) return { state: 'unregistered' }
    const epoch = currentEpoch(world)
    if (!epoch) return { state: 'waiting' }
    if (grant && (!grants.live(grant) || grant.calls>=grant.policy.maxCalls)) {
      return {state: 'stopped',epochId:epoch.id}
    }
    if (attempt?.epochId !== epoch.id || (!sameGrant && ['reasoning','failed','stale'].includes(attempt?.state))) return { state: grant.policy.mode==='interactive' ? 'interactive' : 'ready', epochId: epoch.id, basisRevision: world.revision }
    const state = attempt.state === 'reasoning' ? 'failed' : attempt.state === 'proposed' ? 'waiting' : attempt.state
    return { state, epochId: epoch.id, basisRevision: attempt.basisRevision }
  }

  function claim(project, token, interactive) {
    return transact(() => {
      const world = project.readProject()
      const status = projectStatus(world, read.get(world.id))
      if (status.state !== (interactive ? 'interactive' : 'ready')) return status
      const grant = grants.authenticate(world.id, token)
      grants.charge(world.id,grant)
      const { epochId, basisRevision } = status
      const leaseId = randomUUID()
      const expiresAt = Math.min(Date.now() + leaseLifetime,grant.policy.expiresAt)
      const agenda = { project: { id: world.id, title: world.title, revision: basisRevision },
        ...managerSnapshot(world, project.collaboration, {}, executionPool(), project.executionRepositories?.(world), readHistorical) }
      acquire.run(world.id, epochId, basisRevision, leaseId, expiresAt, grant?.id ?? null)
      return { ...status, state: 'reasoning', claim: { id: epochId, leaseId, basisRevision, expiresAt, agenda, managerId:grant.policy.managerId, model:grant.policy.model, goal:grant.policy.goal, policy:grant.policy } }
    })
  }

  function complete(world, project, attempt, choice) {
    if (!record(choice) || !['wait', 'suggest', 'assign', 'unassign', 'task-review', 'task-pause', 'cancel'].includes(choice.action) ||
      (choice.contextIds !== undefined && (!Array.isArray(choice.contextIds) || !choice.contextIds.every(isId)))) throw new InputError('请给出明确的管理判断。')
    const { epochId, leaseId, basisRevision } = attempt
    const retire = (state, proposalId) => {
      if (finish.run(state, proposalId ?? null, world.id, epochId, leaseId).changes !== 1) {
        throw new CollaborationError(409, '模型评估的执行权已变化。')
      }
      return { state, epochId, basisRevision, ...(proposalId && { proposalId }) }
    }
    const grant = grants.current(world.id)
    const authorised = () => {
      const current=grants.current(world.id)
      if (current?.id !== attempt.grantId || !grants.live(current)) {
        throw new CollaborationError(403, 'Manager 授权已变更。')
      }
    }
    authorised()
    const basisIds=choice.basisIds ?? []
    if (!Array.isArray(basisIds) || basisIds.length>64 || !basisIds.every(isId)) throw new InputError('判断依据对象列表无效。')
    const {basisIds: ignored, ...decisionChoice}=choice
    const original = world.revision===basisRevision ? world : readHistorical(world,basisRevision)
    function stillCurrent(current) {
      if (!original || !current.management?.reviewEnabled) return false
      if (original.revision===current.revision) return currentEpoch(current)?.id===epochId
      // A whole-agenda judgment relies on its epoch. Layout edits don't change that epoch.
      if (!choice?.taskId) return currentEpoch(current)?.id===epochId
      // Task-specific decisions are narrower. Keep fresh unrelated observations for the next cycle.
      const task=original.management.tasks.find(t=>t.id===choice.taskId)
      const workerId=choice.workerId ?? task?.workerId ?? task?.assignment?.workerId
      const worker=w=>w.management.workers.find(r=>r.id===workerId)
      if (!task || !isDeepStrictEqual(task,current.management.tasks.find(t=>t.id===task.id)) ||
        !isDeepStrictEqual(worker(original),worker(current)) || !isDeepStrictEqual(original.management.resources,current.management.resources) ||
        !isDeepStrictEqual(original.outline,current.outline)) return false
      const ids=new Set([...basisIds,...task.contextIds,task.scopeId,...original.nodes.filter(n=>['requirement','constraint','decision'].includes(n.kind)).map(n=>n.id),
        ...current.nodes.filter(n=>['requirement','constraint','decision'].includes(n.kind)).map(n=>n.id)])
      const relations=w=>semanticGraph(w).links.filter(r=>ids.has(r.sourceId) || ids.has(r.targetId))
      if (!isDeepStrictEqual(relations(original), relations(current))) return false
      const {changed,affected}=semanticRevisionChanges(original,current)
      if ([...changed,...affected].some(r=>ids.has(r.id))) return false
      return ['questionReviews','verificationReviews'].every(k=>isDeepStrictEqual(
        original[k]?.filter(r=>ids.has(r.id)) ?? [],current[k]?.filter(r=>ids.has(r.id)) ?? []))
    }
    if (!stillCurrent(world)) return retire('stale')
    if (basisIds.some(id=>!original.nodes.some(n=>n.id===id && !n.sourceId))) throw new InputError('原始评估快照中缺少判断依据。')
    const management = managerChoice(original, decisionChoice, leaseId, project.executionRepositories?.(original))
    // Existing validation is applied again to current world by preview/commit.
    const task = world.management.tasks.find(t=>t.id===choice.taskId)
    const worker = world.management.workers.find(w => w.id === (choice.workerId ?? task?.workerId ?? task?.assignment?.workerId))
    const governing=original.nodes.filter(n=>['requirement','constraint','decision'].includes(n.kind)).map(n=>n.id)
    const localIds=[...new Set([...basisIds,...(task?.contextIds ?? []),...(choice.contextIds ?? []),...(task?.scopeId ? [task.scopeId] : [])])]
    const watched=new Set([...localIds,...governing])
    const basis={revision:basisRevision,epochId,objectIds:localIds,constraintIds:governing,
      relationIds:semanticGraph(original).links.filter(r=>watched.has(r.sourceId)||watched.has(r.targetId)).map(r=>r.relationId),
      ...(task && {taskId:task.id}), ...(worker && {workerId:worker.id})}
    const actor = 'agent'
    const scopedSuggestion = choice.action==='suggest' && grant
      ? project.preview({revision:world.revision,management},actor).next.management.decisions.at(-1).proposal : undefined
    const inScope = !scopedSuggestion || grant.policy.capabilities.includes(scopedSuggestion.capability) &&
      (!grant.policy.scopeIds.length || scopedSuggestion.contextIds.length && scopedSuggestion.contextIds.every(id=>grant.policy.scopeIds.includes(id)))
    if (grant && inScope && grants.scope(grant.policy,choice,task,worker)) {
      let result
      project.commitManager({revision:world.revision,management},grant.policy.managerId,basis,() => {
        authorised()
        if(choice.action==='assign') grants.link(world.id,management.decisionId,grant.id)
        result=retire('applied')
      }, choice.action==='suggest' && grant.policy.actions.includes('enqueue') ? grant.policy : undefined)
      return result
    }
    const proposalId = 'model:' + leaseId
    let result
    try {
      project.collaboration.propose({ id: proposalId, actor, patch: { revision: world.revision, management } }, () => {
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
    command(projectId, input, token) {
      const project = openProject(projectId)
      if (input?.action === 'claim' && fields(input, ['action','interactive']) && (input.interactive===undefined || input.interactive===true)) return claim(project, token,input.interactive)
      if (!['complete', 'fail'].includes(input?.action) || !fields(input, input.action === 'complete'
        ? ['action', 'id', 'leaseId', 'choice'] : ['action', 'id', 'leaseId']) || !isId(input.id) || !isId(input.leaseId)) {
        throw new InputError('请提供有效的模型评估操作和执行凭据。')
      }
      const world = project.readProject()
      const attempt = read.get(world.id)
      if (attempt?.epochId !== input.id || attempt.leaseId !== input.leaseId) throw new CollaborationError(409, '模型评估的执行权已变化。')
      const { state, epochId, basisRevision, proposalId } = attempt
      if (state !== 'reasoning') return { state, epochId, basisRevision, ...(proposalId && { proposalId }) }
      const grant = grants.authenticate(world.id, token)
      if ((grant?.id ?? null)!==attempt.grantId) throw new CollaborationError(409, '该评估属于之前的 Manager。')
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
  if (['cancel','unassign'].includes(choice?.action)) {
    if (!fields(choice,['action','reason','taskId']) || !isId(choice.taskId) || typeof choice.reason!=='string' || !choice.reason.trim() || choice.reason.length>1000)
      throw new InputError('请指定任务和管理理由。')
    return choice.action==='cancel' ? {type:'cancel',id:choice.taskId,result:choice.reason}
      : {type:'unassign',id:choice.taskId,decisionId,reason:choice.reason}
  }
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
