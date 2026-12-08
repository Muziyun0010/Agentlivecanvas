import { reviewOnlyManager } from './fixtures/manager-grant.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'

const managerPath = '/api/management/model-review'
const proposalPath = id => `/api/collaboration/proposals/${encodeURIComponent(id)}`

async function start(database = ':memory:') {
  const server = createWorkbench({ database, reviewDelay: 300 })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`

  const token=await reviewOnlyManager(origin)

  async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json', ...(path===managerPath && {'x-manager-token':token}),
        ...(path.startsWith('/api/collaboration/proposals/') && {origin,'sec-fetch-site':'same-origin','sec-fetch-mode':'cors','sec-fetch-dest':'empty'}) }, body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }

  async function ok(path, body, method) {
    const response = await request(path, body, method)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    return response.body
  }

  return {
    request, ok,
    state: () => ok(managerPath),
    claim: () => ok(managerPath, { action: 'claim' }),
    world: () => ok('/api/project'),
    async patch(fields) {
      const { revision } = await ok('/api/project')
      return ok('/api/project', { revision, ...fields }, 'PATCH')
    },
    close: () => server.listening ? new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve(),
  }
}

async function ready(api, precedingEpoch) {
  const deadline = Date.now() + 6000
  let status
  do {
    status = await api.state()
    if (status.state === 'ready' && status.epochId !== precedingEpoch) return status
    await delay(15)
  } while (Date.now() < deadline)
  assert.fail(`No subsequent ready Manager epoch (${JSON.stringify(status)}).`)
}

function completion(claim, reason, contextIds = []) {
  return { action: 'complete', id: claim.id, leaseId: claim.leaseId,
    choice: { action: 'wait', reason, contextIds } }
}

test('one model lease claims a coalesced Manager epoch and stages one collaboration proposal', async t => {
  const api = await start()
  t.after(api.close)
  assert.equal((await api.state()).state, 'disabled')
  assert.equal((await api.claim()).claim, undefined)

  const observed = await api.patch({ management: { type: 'observe', enabled: true } })
  await api.patch({ nodes: [{ id: 'manager-scope', kind: 'question', text: '确定模拟范围' }] })
  const changed = await api.patch({ nodes: [{ id: 'manager-measurement', kind: 'evidence', text: '保留原始测量' }] })
  const epoch = await ready(api)
  const world = await api.world()
  const decisions = world.management.decisions
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].id, epoch.epochId)
  assert.equal(decisions[0].observation.firstRevision, observed.revision)
  assert.equal(decisions[0].observation.lastRevision, changed.revision)
  assert.deepEqual([...decisions[0].observation.objectIds].sort(), ['manager-measurement', 'manager-scope'])
  assert.equal(world.revision, changed.revision + 1)

  const responses = await Promise.all([api.claim(), api.claim()])
  const claims = responses.flatMap(result => result.claim ? [result.claim] : [])
  assert.equal(claims.length, 1)
  const [claim] = claims
  assert.equal(claim.id, epoch.epochId)
  assert.equal(claim.basisRevision, world.revision)
  assert.ok(claim.leaseId)
  assert.ok(claim.expiresAt)
  assert.ok(claim.agenda)
  assert.equal((await api.state()).state, 'reasoning')
  assert.equal((await api.world()).revision, world.revision)

  const choice = completion(claim, '证据仍需整理，等下一次观察。', ['manager-measurement'])
  const invalid = await api.request(managerPath, { ...choice, leaseId: 'deadbeef-dead-4bad-8bad-deadbeef0000' })
  assert.equal(invalid.status, 409)
  assert.equal((await api.state()).state, 'reasoning')

  const staged = await api.ok(managerPath, choice)
  assert.equal(staged.state, 'proposed')
  assert.ok(staged.proposalId)
  const retry = await api.ok(managerPath, choice)
  assert.equal(retry.proposalId, staged.proposalId)
  assert.equal((await api.world()).revision, world.revision)
  const snapshot = await api.ok('/api/collaboration')
  assert.deepEqual(snapshot.proposals.map(item => item.id), [staged.proposalId])
  const detail = await api.ok(proposalPath(staged.proposalId))
  assert.deepEqual(await api.ok(`/api/collaboration/proposals/${staged.proposalId}`), detail)
  assert.equal(detail.stale, false)
  assert.equal(detail.managementReview.action, 'wait')
  assert.deepEqual(detail.managementReview.contextIds, ['manager-measurement'])

  const applied = await api.ok(proposalPath(staged.proposalId), { action: 'apply' })
  assert.equal(applied.revision, world.revision + 1)
  assert.equal(applied.management.decisions.length, 2)
  assert.equal(applied.management.decisions.at(-1).reason, choice.choice.reason)
  assert.equal(applied.management.decisions.at(-1).action, 'wait')
  assert.deepEqual(applied.management.tasks, [])
  assert.equal((await api.request(proposalPath(staged.proposalId), { action: 'apply' })).status, 404)
  assert.equal((await api.claim()).claim, undefined)
})

test('stale Manager results make no proposal and a dismissed one cannot be recreated after restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'research-workbench-manager-'))
  const database = join(directory, 'workbench.sqlite')
  let api
  t.after(async () => {
    await api?.close()
    await unlink(database)
    await rmdir(directory)
  })
  api = await start(database)
  await api.patch({ management: { type: 'observe', enabled: true } })
  const originalEpoch = await ready(api)
  const { claim: old } = await api.claim()
  const edited = await api.patch({ nodes: [{ id: 'new-evidence', kind: 'evidence', text: '新的研究观察' }] })
  assert.ok(edited.revision > old.basisRevision)

  const stale = await api.ok(managerPath, completion(old, '这项判断来自已经过时的观察。'))
  assert.equal(stale.state, 'stale')
  assert.equal(stale.proposalId, undefined)
  assert.deepEqual((await api.ok('/api/collaboration')).proposals, [])

  const newEpoch = await ready(api, originalEpoch.epochId)
  const { claim: current } = await api.claim()
  assert.equal(current.id, newEpoch.epochId)
  const choice = completion(current, '保存新的判断供检查。', ['new-evidence'])
  const proposed = await api.ok(managerPath, choice)
  assert.equal(proposed.state, 'proposed')
  const detail = await api.ok(proposalPath(proposed.proposalId))
  const beforeRestart = await api.world()
  assert.equal(beforeRestart.revision, current.basisRevision)

  await api.close()
  api = await start(database)
  assert.deepEqual(await api.ok(proposalPath(proposed.proposalId)), detail)
  assert.equal((await api.claim()).claim, undefined)
  assert.equal((await api.ok(managerPath, choice)).proposalId, proposed.proposalId)
  await api.ok(proposalPath(proposed.proposalId), { action: 'dismiss' })
  assert.equal((await api.world()).revision, beforeRestart.revision)

  await api.close()
  api = await start(database)
  assert.equal((await api.request(proposalPath(proposed.proposalId))).status, 404)
  assert.equal((await api.claim()).claim, undefined)
  assert.equal((await api.ok(managerPath, choice)).proposalId, proposed.proposalId)
  assert.deepEqual((await api.ok('/api/collaboration')).proposals, [])
  assert.equal((await api.world()).revision, beforeRestart.revision)
})

test('failure settles only the claimed epoch and creates neither a proposal nor a project revision', async t => {
  const api = await start()
  t.after(api.close)
  await api.patch({ management: { type: 'observe', enabled: true } })
  await ready(api)
  const { claim } = await api.claim()
  const failure = { action: 'fail', id: claim.id, leaseId: claim.leaseId }
  const result = await api.ok(managerPath, failure)
  assert.equal(result.state, 'failed')
  assert.equal((await api.state()).state, 'failed')
  assert.equal((await api.claim()).claim, undefined)
  assert.equal((await api.world()).revision, claim.basisRevision)
  assert.deepEqual((await api.ok('/api/collaboration')).proposals, [])

  const updated = await api.patch({ nodes: [{ id: 'updated-input', text: '新的研究输入' }] })
  const next = await ready(api, claim.id)
  assert.ok(next.basisRevision > updated.revision)
  const fresh = (await api.claim()).claim
  assert.notEqual(fresh.leaseId, claim.leaseId)
})

test('a pending human review holds the next model claim even after its proposal goes stale', async t => {
  const api = await start()
  t.after(api.close)
  await api.patch({ management: { type: 'observe', enabled: true } })
  await ready(api)
  const { claim } = await api.claim()
  const proposed = await api.ok(managerPath, completion(claim, '由用户复核这次判断。'))
  const changed = await api.patch({ nodes: [{ id: 'new-observation', text: '收到新测量。' }] })
  const deadline = Date.now() + 6000
  let world = await api.world()
  while (world.revision === changed.revision && Date.now() < deadline) {
    await delay(15)
    world = await api.world()
  }
  assert.ok(world.revision > changed.revision)
  assert.equal((await api.ok(proposalPath(proposed.proposalId))).stale, true)
  assert.deepEqual(await api.ok(managerPath), { ...proposed, state: 'stale' })
  assert.equal((await api.claim()).claim, undefined)
  assert.equal((await api.request(proposalPath(proposed.proposalId), { action: 'apply' })).status, 409)

  await api.ok(proposalPath(proposed.proposalId), { action: 'dismiss' })
  const next = await ready(api, claim.id)
  assert.equal((await api.claim()).claim.id, next.epochId)
})

const assignmentWorker = (id, model = 'review-model') => ({ type: 'worker', id, name: id, model,
  dispatch: 'external', environment: 'codex-cli/read-only', capabilities: ['review'], scopeIds: [], concurrency: 1 })
const assignmentTask = world => world.management.tasks.find(task => task.id === 'compare-evidence')

async function createAssignmentTask(api) {
  await api.patch({ nodes: [{ id: 'assignment-basis', kind: 'evidence', text: '第一轮观测' }] })
  await api.patch({ management: assignmentWorker('reviewer-one') })
  await api.patch({ management: assignmentWorker('reviewer-two') })
  return api.patch({ management: { type: 'enqueue', id: 'compare-evidence', title: '复核观测', capability: 'review',
    contextIds: ['assignment-basis'] } })
}

test('a model dispatch requires approval and grants a lease only to the reviewed Worker and assignment', async t => {
  const api = await start()
  t.after(api.close)
  await createAssignmentTask(api)
  await api.patch({ management: { type: 'observe', enabled: true } })
  await ready(api)
  const { claim } = await api.claim()
  const task = claim.agenda.tasks.items.find(task => task.id === 'compare-evidence')
  assert.deepEqual(task.availableWorkerIds, ['reviewer-one', 'reviewer-two'])
  const command = { action: 'complete', id: claim.id, leaseId: claim.leaseId, choice: {
    action: 'assign', taskId: task.id, workerId: 'reviewer-two', reason: '复核当前观测需要评审能力。',
  } }
  const invalid = await api.request(managerPath, { ...command, choice: { ...command.choice, workerId: 'unregistered' } })
  assert.equal(invalid.status, 400)
  const { proposalId } = await api.ok(managerPath, command)
  assert.equal(assignmentTask(await api.world()).assignment, undefined)
  const detail = await api.ok(proposalPath(proposalId))
  assert.equal(detail.managementReview.taskAssignment.workerId, 'reviewer-two')
  const approved = await api.ok(proposalPath(proposalId), { action: 'apply' })
  const { assignment } = assignmentTask(approved)
  assert.equal(assignmentTask(approved).status, 'queued')
  assert.equal(approved.management.decisions.at(-1).author, 'agent')
  assert.equal(assignment.basisRevision, claim.basisRevision)
  assert.equal((await api.ok('/api/management/execution-pool')).active, 0)

  const startTask = { type: 'start', id: task.id, workerId: 'reviewer-two', leaseId: 'correct-lease', assignmentId: assignment.decisionId }
  const startAt = command => api.request('/api/project', { revision: approved.revision, management: command }, 'PATCH')
  assert.equal((await startAt({ ...startTask, workerId: 'reviewer-one' })).status, 400)
  assert.equal((await startAt({ ...startTask, assignmentId: undefined })).status, 400)
  const outcomes = await Promise.all([startAt(startTask), startAt({ ...startTask, leaseId: 'competing-lease' })])
  assert.deepEqual(outcomes.map(row => row.status).sort(), [200, 409])
  const running = assignmentTask(outcomes.find(row => row.status === 200).body)
  assert.equal(running.status, 'running')
  assert.deepEqual(running.assignment, assignment)
  assert.equal((await api.ok('/api/management/execution-pool')).active, 1)
})

test('queued assignment approval is pinned to project basis and resource registration, and does not transfer on import', async t => {
  const api = await start()
  t.after(api.close)
  await createAssignmentTask(api)
  const assign = decisionId => api.patch({ management: { type: 'assign', id: 'compare-evidence', workerId: 'reviewer-one', decisionId } })
  const tryStart = ({ revision }, assignmentId) => api.request('/api/project', { revision, management: {
    type: 'start', id: 'compare-evidence', workerId: 'reviewer-one', leaseId: 'lease', assignmentId,
  } }, 'PATCH')

  const approved = await assign('approve-one')
  const imported = await api.request('/api/projects', { id: 'assignment-copy', title: '导入测试', document: approved })
  assert.equal(imported.status, 201)
  const copy = await api.ok('/api/projects/assignment-copy')
  assert.equal(assignmentTask(copy).assignment, undefined)
  assert.equal(copy.management.decisions.at(-1).id, 'approve-one')

  const moved = await api.patch({ nodes: [{ id: 'unrelated-basis', kind: 'evidence', text: '旁支观测' }] })
  assert.equal(assignmentTask(moved).staleRevision, undefined)
  const changed = await api.patch({ nodes: [{ id: 'assignment-basis', text: '修订原始观测' }] })
  assert.equal(assignmentTask(changed).staleRevision, changed.revision)
  assert.deepEqual(assignmentTask(changed).staleContextIds, ['assignment-basis'])
  assert.equal((await tryStart(changed, 'approve-one')).status, 400)

  const refreshed = await assign('approve-two')
  assert.equal(assignmentTask(refreshed).staleRevision, undefined)
  assert.equal((await tryStart(refreshed, 'approve-one')).status, 400)
  const registration = await api.patch({ management: assignmentWorker('reviewer-one', 'new-model') })
  assert.equal((await tryStart(registration, 'approve-two')).status, 400)
  const reassigned = await assign('approve-three')
  assert.equal(assignmentTask(reassigned).assignment.model, 'new-model')
  const revoked = await api.patch({ management: { type: 'unassign', id: 'compare-evidence', decisionId: 'revoke-one' } })
  assert.equal(assignmentTask(revoked).assignment, undefined)
  assert.equal(revoked.management.decisions.at(-1).action, 'unassign')
  assert.equal((await tryStart(revoked, 'approve-three')).status, 400)
})

test('an approved Manager pause retires the exact running Worker lease and records the decision', async t => {
  const api = await start()
  t.after(api.close)
  await createAssignmentTask(api)
  const taskId = 'compare-evidence'
  const leaseId = 'running-worker-lease'
  await api.patch({ management: { type: 'start', id: taskId, workerId: 'reviewer-one', leaseId } })
  await api.patch({ management: { type: 'observe', enabled: true } })
  await ready(api)

  const { claim } = await api.claim()
  const running = claim.agenda.tasks.items.find(task => task.id === taskId)
  assert.equal(running.pauseAllowed, true)
  const reason = '并行测量尚未收到，先暂停以免继续占用执行资源。'
  const { proposalId } = await api.ok(managerPath, { action: 'complete', id: claim.id, leaseId: claim.leaseId,
    choice: { action: 'task-pause', taskId, reason },
  })
  const review = await api.ok(proposalPath(proposalId))
  assert.deepEqual(review.managementReview.taskPause, { taskId, title: '复核观测', workerId: 'reviewer-one',
    workerName: 'reviewer-one', taskBasisRevision: running.basisRevision })
  const leasePath = '/api/management/worker-lease'
  assert.equal((await api.request(leasePath, { taskId, leaseId })).status, 200)
  assert.equal(assignmentTask(await api.world()).status, 'running')

  const accepted = await api.ok(proposalPath(proposalId), { action: 'apply', reviewId: review.reviewId,
    basisRevision: claim.basisRevision,
  })
  const task = assignmentTask(accepted)
  const decision = accepted.management.decisions.at(-1)
  assert.equal(task.status, 'paused')
  assert.equal(task.leaseId, undefined)
  assert.equal(task.activity.at(-1).decisionId, decision.id)
  assert.equal(decision.reason, reason)
  assert.equal(decision.author, 'agent')
  assert.equal((await api.request(leasePath, { taskId, leaseId })).status, 409)
  const late = await api.request('/api/project', { revision: accepted.revision,
    management: { type: 'complete', id: taskId, leaseId, result: '先前执行端的迟到结果。' },
  }, 'PATCH')
  assert.equal(late.status, 400)
  assert.equal((await api.world()).revision, accepted.revision)
  const poolPath = '/api/management/execution-pool'
  assert.equal((await api.ok(poolPath)).draining, 1)
  await api.ok(leasePath, { action: 'release', taskId, leaseId })
  assert.equal((await api.ok(poolPath)).draining, 0)
})
