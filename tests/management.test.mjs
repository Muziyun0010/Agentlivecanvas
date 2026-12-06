import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { applyManagementCommand, availableWorkers, codexReadTransport, managementResources, managementTaskExpiryDeadline,
  reviewProject, taskBasisChange } from '../src/management.mjs'
import { captureExperiment, readExperimentFile } from '../src/experiment.mjs'
import { applyProjectPatch } from '../src/project.mjs'
import { projectDocument } from '../server-project-store.mjs'

const blank = () => ({ schemaVersion: 1, revision: 0, id: 'managed-project', nodes: [], positions: [], relations: [], messages: [] })

function commit(world, patch) {
  return { ...applyProjectPatch(world, { revision: world.revision, ...patch }), revision: world.revision + 1 }
}

const command = (world, type, payload = {}) => commit(world, { management: { type, ...payload } })

test('an approved Worker cannot claim an expired basis before the background observation runs', () => {
  const expiry = Date.parse('2026-12-06T12:00:00Z')
  let world = { ...blank(), nodes: [{ id: 'reading', kind: 'evidence', text: '短时观测', parentId: null,
    semantic: { expiresAt: new Date(expiry).toISOString() } }] }
  const apply = (type, payload, now = expiry - 1) => {
    const management = applyManagementCommand(world, { type, ...payload }, { now })
    world = { ...world, management, revision: world.revision + 1 }
  }
  apply('worker', { id: 'executor', name: '测试执行端', model: 'fixture', environment: 'local', dispatch: 'external', capabilities: ['test'] })
  apply('enqueue', { id: 'queued', title: '复核观测', capability: 'test', contextIds: ['reading'] })
  apply('assign', { id: 'queued', workerId: 'executor', decisionId: 'first-approval' })
  const claim = { id: 'queued', workerId: 'executor', assignmentId: 'first-approval', leaseId: 'claim' }
  assert.equal(managementTaskExpiryDeadline(world), expiry)
  assert.throws(() => apply('start', claim, expiry), /请先复核更新的任务依据/)
  assert.equal(world.management.tasks[0].status, 'queued')

  apply('assign', { id: 'queued', workerId: 'executor', decisionId: 'reviewed-approval' }, expiry + 1)
  assert.equal(managementTaskExpiryDeadline(world), undefined)
  apply('start', { ...claim, assignmentId: 'reviewed-approval' }, expiry + 2)
  assert.equal(world.management.tasks[0].status, 'running')
})

test('management records wait, suggestions and independent feedback without creating workers or tasks', () => {
  let world = command({ ...blank(), outline: { title: 'Experiment aim', text: 'Find effects worth measuring.\n\nPrivate protocol appendix.' } }, 'review', { id: 'wait' })
  assert.equal(world.management.decisions[0].action, 'wait')
  assert.deepEqual(world.management.decisions[0].purpose, { title: 'Experiment aim', excerpt: 'Find effects worth measuring.' })
  world = { ...world, outline: { title: 'New aim', text: 'Broaden the comparison.' } }
  world = commit(world, { nodes: [{ id: 'question', text: 'What would count as evidence?', kind: 'question' }] })
  assert.equal(reviewProject(world).proposal.capability, 'research')
  world = command(world, 'review', { id: 'suggestion' })
  world = command(world, 'feedback', { id: 'suggestion', value: 5, direction: 4, timing: 'later', note: 'Revisit after the baseline.' })
  const suggestion = world.management.decisions.at(-1)
  assert.equal(suggestion.action, 'suggest')
  assert.equal(suggestion.purpose.title, 'New aim')
  assert.equal(world.management.decisions[0].purpose.title, 'Experiment aim')
  assert.deepEqual([suggestion.feedback.value, suggestion.feedback.direction, suggestion.feedback.timing], [5, 4, 'later'])
  assert.equal(reviewProject(world).action, 'wait')
  assert.deepEqual(world.management.tasks, [])
  assert.deepEqual(world.management.workers, [])
})

test('a management epoch records new discussion and execution inputs without treating them as commands', () => {
  let world = commit(blank(), { nodes: [{ id: 'study', text: '实验范围' }] })
  world = command(world, 'observe', { enabled: true })
  world = command(world, 'review', { id: 'begin-observing' })
  assert.equal(world.management.observation, undefined)
  world = commit(world, { thread: { id: 'discussion', title: '初步结果', contextIds: ['study'] } })
  const firstRevision = world.revision
  world = commit(world, { message: { id: 'report', threadId: 'discussion', text: '观察到一个趋势。', contextIds: ['study'] } })
  assert.deepEqual(world.management.tasks, [])
  assert.equal(world.management.observation.lastRevision, world.revision)
  world = command(world, 'worker', { id: 'reader', name: '观察员', model: 'fixture', environment: 'local', capabilities: ['research'] })
  world = command(world, 'configure', { concurrency: 3, tokenBudget: 10000 })
  world = command(world, 'enqueue', { id: 'planned-study', title: '复测', capability: 'research', contextIds: ['study'] })
  const lastRevision = world.revision
  world = commit(world, { positions: [{ id: 'study', x: 50 }] })
  assert.equal(world.management.observation.lastRevision, lastRevision)
  world = command(world, 'review', { id: 'first-epoch' })
  const epoch = world.management.decisions.at(-1)
  assert.deepEqual(epoch.observation, { firstRevision, lastRevision, objectIds: [], outlineChanged: false,
    taskIds: ['planned-study'], workerIds: ['reader'], threadIds: ['discussion'], messageIds: ['report'], resourcesChanged: true })
  assert.equal(epoch.basisRevision, lastRevision + 1)
  assert.equal(world.management.tasks[0].status, 'queued')
  assert.equal(world.management.observation, undefined)
})

test('a question backed by an earlier experiment computation gets a grounded revalidation opportunity', async () => {
  const original = readExperimentFile(await readFile(new URL('../examples/damped-phase.experiment.json', import.meta.url), 'utf8'))
  const events = [{ type: 'action', id: 'advance' }]
  const revised = structuredClone(original)
  revised.program.source = revised.program.source.replace('(state position 1)', '(state position 2)')
  const source = { id: 'experiment', label: '振子实验', objectId: 'oscillator' }
  let world = commit(blank(), { nodes: [
    { id: 'study', kind: 'question', text: '阻尼会改变稳定状态吗？', semantic: { status: 'open' } },
    { id: 'oscillator', kind: 'experiment', text: '振子实验', experiment: revised },
    { id: 'old-run', kind: 'evidence', text: '历史实验记录', experimentRun: captureExperiment(original, events), sources: [source] },
  ], relations: [{ id: 'supports-question', from: 'old-run', to: 'study', meaning: 'supports' }] })
  const review = reviewProject(world)
  assert.match(review.proposal.title, /用当前实验复核/)
  assert.deepEqual(review.proposal.contextIds, ['study', 'oscillator', 'old-run'])
  assert.equal(review.proposal.capability, 'test')
  world = commit(world, { nodes: [
    { id: 'new-run', kind: 'evidence', text: '当前实验记录', experimentRun: captureExperiment(revised, events), sources: [source] },
  ], relations: [{ id: 'current-support', from: 'new-run', to: 'study', meaning: 'supports' }] })
  assert.equal(reviewProject(world).proposal.key, 'question:study')
  assert.ok(world.nodes.some(row => row.id === 'old-run'))
})

test('worker leases respect capability, concurrency and budget and retain resource accounting across pause', () => {
  let world = command(blank(), 'configure', { concurrency: 1, tokenBudget: 100 })
  world = command(world, 'worker', { id: 'researcher', name: 'Research', model: 'manual', environment: 'local', capabilities: ['research'] })
  world = command(world, 'worker', { id: 'reviewer', name: 'Review', model: 'manual', environment: 'local', capabilities: ['review'] })
  world = command(world, 'enqueue', { id: 'first', title: 'Research', capability: 'research', estimatedTokens: 70 })
  world = command(world, 'enqueue', { id: 'second', title: 'Review', capability: 'review', estimatedTokens: 60 })
  assert.throws(() => command(world, 'start', { id: 'first', workerId: 'reviewer' }), /没有满足/)
  world = command(world, 'start', { id: 'first' })
  assert.equal(world.management.tasks[0].workerId, 'researcher')
  assert.throws(() => command(world, 'start', { id: 'second' }), /没有满足/)
  world = command(world, 'pause', { id: 'first' })
  assert.equal(managementResources(world.management).running.length, 0)
  assert.equal(managementResources(world.management).reservedTokens, 70)
  assert.throws(() => command(world, 'start', { id: 'second' }), /没有满足/)
  world = command(world, 'resume', { id: 'first' })
  world = command(world, 'complete', { id: 'first', result: 'Completed comparison', usedTokens: 30 })
  assert.equal(managementResources(world.management).reservedTokens, 0)
  assert.equal(managementResources(world.management).usedTokens, 30)
  world = command(world, 'start', { id: 'second' })
  assert.equal(world.management.tasks[1].workerId, 'reviewer')
})

test('upstream changes flag a live worker and require explicit basis acknowledgment before resuming', () => {
  let world = commit(blank(), { nodes: [{ id: 'upstream', text: 'Starting point' }, { id: 'design', kind: 'ir', text: 'Design' },
    { id: 'result', kind: 'evidence', text: 'Measurement' }], relations: [{ id: 'dependency', from: 'design', to: 'upstream', meaning: 'dependsOn' }] })
  world = command(world, 'worker', { id: 'worker', name: 'Design', model: 'manual', environment: 'local', capabilities: ['architecture'] })
  world = command(world, 'enqueue', { id: 'job', title: 'Review implementation', capability: 'architecture', contextIds: ['design'] })
  world = command(world, 'start', { id: 'job' })
  world = commit(world, { positions: [{ id: 'upstream', x: 40 }] })
  assert.equal(world.management.tasks[0].staleContextIds, undefined)
  world = commit(world, { nodes: [{ id: 'upstream', text: 'Updated requirement' }] })
  assert.deepEqual(world.management.tasks[0].staleContextIds, ['upstream'])
  assert.equal(world.management.tasks[0].status, 'running')
  assert.equal(reviewProject(world).proposal.taskId, 'job')
  world = command(world, 'pause', { id: 'job' })
  assert.throws(() => command(world, 'resume', { id: 'job' }), /复核/)
  world = command(world, 'acknowledge', { id: 'job' })
  const basis = world.management.tasks[0].basisRevision
  world = command(world, 'resume', { id: 'job' })
  world = command(world, 'complete', { id: 'job', result: 'Validation passed', evidenceIds: ['result'] })
  assert.deepEqual(world.management.tasks[0].result.evidenceIds, ['result'])
  assert.equal(world.management.tasks[0].result.basisRevision, basis)
})

test('a Manager decision applies only to the reviewed impact and leaves the original execution basis intact', () => {
  let world = commit(externalJob(), { outline: { text: 'Original problem' } })
  world = command(world, 'start', { id: 'job', workerId: 'runner', leaseId: 'first-run' })
  const basis = world.management.tasks[0].basisRevision
  world = commit(world, { outline: { text: 'A refined problem' } })
  const changedAt = world.revision
  const review = (current, disposition, decisionId, observedRevision = changedAt) => command(current, 'taskReview', {
    id: 'job', decisionId, observedRevision, disposition, reason: 'Keep the baseline comparable.',
  })
  assert.equal(reviewProject(world).proposal.taskId, 'job')
  assert.throws(() => command(world, 'acknowledge', { id: 'job' }), /先暂停/)
  world = review(world, 'continue', 'continue-first')
  assert.equal(reviewProject(world).action, 'wait')
  assert.equal(world.management.tasks[0].basisRevision, basis)
  assert.equal(world.management.tasks[0].leaseId, 'first-run')
  const decision = world.management.decisions.at(-1)
  assert.equal(decision.reason, 'Keep the baseline comparable.')
  assert.deepEqual(decision.taskReview.observed, { revision: changedAt, contextIds: [], purposeChanged: true })

  world = commit(world, { nodes: [{ id: 'unrelated', text: 'Unrelated observation' }] })
  assert.equal(taskBasisChange(world.management.tasks[0]).revision, changedAt)
  assert.equal(reviewProject(world).action, 'wait')
  world = commit(world, { outline: { text: 'Change the target protocol' } })
  const latestChange = world.revision
  assert.equal(reviewProject(world).proposal.taskId, 'job')
  assert.throws(() => review(world, 'pause', 'outdated'), /重新查看影响范围/)
  world = review(world, 'pause', 'pause-first', latestChange)
  assert.equal(world.management.tasks[0].status, 'paused')
  assert.equal(world.management.tasks[0].leaseId, undefined)
  assert.equal(reviewProject(world).action, 'wait')
  const replanBasis = world.revision
  world = review(world, 'replan', 'replan-first', latestChange)
  assert.equal(taskBasisChange(world.management.tasks[0]), undefined)
  assert.equal(world.management.tasks[0].basisRevision, replanBasis)
  world = command(world, 'resume', { id: 'job', executor: true, leaseId: 'second-run' })
  assert.equal(world.management.tasks[0].leaseId, 'second-run')
})

test('a completion saved with a simultaneous change preserves its old basis for Manager review', () => {
  let world = command(externalJob(), 'start', { id: 'job', workerId: 'runner', leaseId: 'first-run' })
  const basis = world.management.tasks[0].basisRevision
  world = commit(world, { outline: { text: 'Later protocol' },
    management: { type: 'complete', id: 'job', leaseId: 'first-run', result: 'Baseline before protocol changed' } })
  const task = world.management.tasks[0]
  assert.equal(task.result.basisRevision, basis)
  assert.deepEqual(task.result.basisChange, { revision: world.revision, contextIds: [], purposeChanged: true })
  assert.match(reviewProject(world).proposal.title, /复核旧依据结果/)
  world = command(world, 'taskReview', { id: 'job', decisionId: 'discard-result', disposition: 'discard-result', observedRevision: world.revision })
  assert.deepEqual(world.management.tasks[0].result, task.result)
  assert.equal(world.management.decisions.at(-1).taskReview.disposition, 'discard-result')
  assert.equal(reviewProject(world).action, 'wait')
})

test('completed results follow later upstream changes until they are retained as history', () => {
  let world = commit(blank(), { nodes: [{ id: 'upstream', kind: 'constraint', text: '初始条件' },
    { id: 'design', kind: 'ir', text: '使用该条件的测试接口' }, { id: 'unrelated', text: '无关对象' }],
    relations: [{ id: 'logic', from: 'design', to: 'upstream', meaning: 'dependsOn' }] })
  world = command(world, 'worker', { id: 'analyst', name: '验证', model: 'manual', environment: 'local', capabilities: ['test'] })
  world = command(world, 'enqueue', { id: 'report', title: '验证测试接口', capability: 'test', contextIds: ['design'] })
  world = command(world, 'start', { id: 'report' })
  world = command(world, 'complete', { id: 'report', result: '初始条件下验证通过' })
  const get = () => world.management.tasks[0]
  const recorded = get().result
  world = commit(world, { positions: [{ id: 'upstream', x: 120 }], nodes: [{ id: 'unrelated', text: '新的无关内容' }] })
  assert.equal(taskBasisChange(get()), undefined)

  world = commit(world, { nodes: [{ id: 'upstream', text: '条件变更' }] })
  assert.deepEqual(taskBasisChange(get()), { revision: world.revision, contextIds: ['upstream'], purposeChanged: false })
  assert.deepEqual(get().result, recorded)
  assert.equal(get().status, 'completed')
  assert.equal(reviewProject(world).proposal.taskId, 'report')
  world = command(world, 'taskReview', { id: 'report', decisionId: 'archive-report', disposition: 'keep-result', observedRevision: world.revision })
  const lastChange = taskBasisChange(get())
  world = commit(world, { nodes: [{ id: 'upstream', text: '再次变更' }] })
  assert.deepEqual(taskBasisChange(get()), lastChange)
  assert.notEqual(reviewProject(world).proposal?.taskId, 'report')
})

function discuss(world, overrides = {}) {
  return commit(world, {
    message: { id: 'request', threadId: 'thread', text: 'Compare the old baseline.', contextIds: ['design'], ...overrides },
    management: { type: 'enqueue', id: 'response', capability: 'research', requestMessageId: 'request' },
  })
}

test('a discussion and task share one commit, and only the assigned read-only lease can reply', () => {
  let world = commit(blank(), { nodes: [{ id: 'design', text: 'Baseline design' }] })
  world = commit(world, { thread: { id: 'thread', title: 'Baseline', contextIds: ['design'] } })
  const resource = { name: 'Research', model: 'test', capabilities: ['research'] }
  world = command(world, 'worker', { ...resource, id: 'reader', dispatch: 'external', environment: codexReadTransport })
  world = command(world, 'worker', { ...resource, id: 'writer', dispatch: 'external', environment: 'codex-cli/workspace-write' })
  world = command(world, 'worker', { ...resource, id: 'manual', environment: 'local' })
  assert.throws(() => discuss(world, { sender: 'gpt' }), /用户刚提交/)
  assert.throws(() => command(world, 'enqueue', { id: 'response', requestMessageId: 'request' }), /一起提交/)

  world = discuss(world)
  const queued = world.management.tasks[0]
  assert.deepEqual(queued.discussion, { requestId: 'request', threadId: 'thread', text: 'Compare the old baseline.' })
  assert.deepEqual(queued.contextIds, ['design'])
  assert.deepEqual(world.messages.map(row => row.id), ['request'])
  assert.deepEqual(availableWorkers(world.management, queued).map(worker => worker.id), ['reader'])
  assert.throws(() => command(world, 'start', { id: 'response', workerId: 'writer', leaseId: 'wrong-worker' }), /没有满足/)
  assert.throws(() => commit(world, { message: { id: 'response', text: 'Forged response', contextIds: [] } }), /已用于 Codex/)

  const claimRevision = world.revision
  world = command(world, 'start', { id: 'response', workerId: 'reader', leaseId: 'live' })
  world = commit(world, { nodes: [{ id: 'design', text: 'Later design' }], removeMessages: ['request'] })
  assert.throws(() => command(world, 'complete', { id: 'response', leaseId: 'expired', result: 'Late' }), /租约已失效/)
  const report = '完成😀'.repeat(2700)
  world = command(world, 'complete', { id: 'response', leaseId: 'live', result: report })
  assert.equal(world.messages.length, 1)
  const [reply] = world.messages
  assert.equal(reply.id, 'response')
  assert.equal(reply.threadId, 'thread')
  assert.equal(reply.sender, 'codex')
  assert.equal(reply.contextRevision, world.revision)
  assert.deepEqual(reply.contextIds, ['design'])
  assert.ok(reply.text.startsWith(`> 此回复基于项目 r${claimRevision}`))
  assert.ok(reply.text.endsWith('完整结果见 Worker 任务。'))
  assert.ok(reply.text.length <= 10000 && reply.text.isWellFormed())
  assert.equal(world.management.tasks[0].result.text, report)
  assert.throws(() => command(world, 'complete', { id: 'response', leaseId: 'live', result: 'Duplicate' }), /无法结束任务/)

  const copy = projectDocument({ id: 'linked-import', title: 'Imported', document: world })
  assert.deepEqual(copy.management.tasks[0].discussion, queued.discussion)
  const damaged = structuredClone(world)
  damaged.management.tasks[0].discussion.threadId = 'another-thread'
  assert.throws(() => projectDocument({ id: 'bad-linked-import', title: 'Damaged', document: damaged }), /讨论任务关联/)
})

test('an unsuccessful top-level discussion task keeps its original request without fabricating a Codex reply', () => {
  let world = command(blank(), 'worker', { id: 'reader', name: 'Research', model: 'test', capabilities: ['research'],
    dispatch: 'external', environment: codexReadTransport })
  world = commit(world, { message: { id: 'request', text: 'Top-level research?', contextIds: [] },
    management: { type: 'enqueue', id: 'response', requestMessageId: 'request' } })
  assert.equal(world.management.tasks[0].discussion.threadId, null)
  world = command(world, 'start', { id: 'response', workerId: 'reader', leaseId: 'live' })
  world = command(world, 'fail', { id: 'response', leaseId: 'live', result: 'Model unavailable' })
  assert.equal(world.management.tasks[0].status, 'failed')
  assert.deepEqual(world.messages.map(row => row.id), ['request'])
})

function externalJob() {
  const world = command(blank(), 'worker', { id: 'runner', name: 'Research', model: 'test',
    environment: 'local', capabilities: ['research'], dispatch: 'external' })
  return command(world, 'enqueue', { id: 'job', title: 'Research', capability: 'research', estimatedTokens: 60 })
}

test('external result and scoped pause belong to the current execution lease', () => {
  let world = externalJob()
  const start = { id: 'job', workerId: 'runner' }
  assert.throws(() => command(world, 'start', start), /执行租约/)
  assert.throws(() => command(world, 'start', { ...start, leaseId: 'bad id' }), /ID 格式/)
  world = command(world, 'start', { ...start, leaseId: 'first-run' })
  assert.equal(world.management.tasks[0].leaseId, 'first-run')
  assert.throws(() => command(world, 'pause', { id: 'job', leaseId: 'different-run' }), /租约已失效/)
  assert.throws(() => command(world, 'complete', { id: 'job', result: 'No lease' }), /执行租约/)
  world = command(world, 'pause', { id: 'job' })
  assert.equal(world.management.tasks[0].leaseId, undefined)
  assert.equal(managementResources(world.management).reservedTokens, 60)
  assert.equal(managementResources(world.management).running.length, 0)
  for (const type of ['complete', 'fail']) {
    assert.throws(() => command(world, type, { id: 'job', leaseId: 'first-run', result: 'Too late' }), /仍在运行/)
  }
  assert.throws(() => command(world, 'resume', { id: 'job', leaseId: 'second-run' }), /原执行端/)
  assert.throws(() => command(world, 'resume', { id: 'job', executor: true }), /执行租约/)
  assert.throws(() => command(world, 'resume', { id: 'job', executor: true, leaseId: 'first-run' }), /已经使用过/)
  world = command(world, 'resume', { id: 'job', executor: true, leaseId: 'second-run' })
  assert.throws(() => command(world, 'pause', { id: 'job', leaseId: 'first-run' }), /租约已失效/)
  for (const type of ['complete', 'fail']) {
    assert.throws(() => command(world, type, { id: 'job', leaseId: 'first-run', result: 'Old execution' }), /租约已失效/)
  }
  world = command(world, 'complete', { id: 'job', leaseId: 'second-run', result: 'Finished', usedTokens: 30 })
  const task = world.management.tasks[0]
  assert.equal(task.status, 'completed')
  assert.equal(task.leaseId, undefined)
  assert.deepEqual(task.activity.filter(entry => entry.leaseId).map(entry => [entry.action, entry.leaseId]),
    [['start', 'first-run'], ['resume', 'second-run']])
  assert.equal(managementResources(world.management).reservedTokens, 0)
  assert.equal(managementResources(world.management).usedTokens, 30)
})

test('external interruption clears the live lease and recovers older tasks while reserving their budgets', () => {
  const world = command(externalJob(), 'start', { id: 'job', workerId: 'runner', leaseId: 'first-run' })
  assert.throws(() => command(world, 'interrupt', { id: 'job' }), /执行租约/)
  assert.throws(() => command(world, 'interrupt', { id: 'job', leaseId: 'wrong-run' }), /租约已失效/)
  let next = command(world, 'interrupt', { id: 'job', leaseId: 'first-run' })
  assert.equal(next.management.tasks[0].leaseId, undefined)
  assert.equal(next.management.tasks[0].status, 'paused')
  assert.equal(next.management.tasks[0].activity.at(-1).action, 'interrupt')
  assert.equal(managementResources(next.management).running.length, 0)
  assert.equal(managementResources(next.management).reservedTokens, 60)
  next = command(next, 'resume', { id: 'job', leaseId: 'second-run', executor: true })
  const failed = command(next, 'fail', { id: 'job', leaseId: 'second-run', result: 'Model error' })
  assert.equal(failed.management.tasks[0].leaseId, undefined)
  assert.equal(failed.management.tasks[0].status, 'failed')
  const cancelled = command(next, 'cancel', { id: 'job' })
  assert.equal(cancelled.management.tasks[0].leaseId, undefined)
  assert.equal(cancelled.management.tasks[0].status, 'cancelled')

  const legacy = structuredClone(world)
  delete legacy.management.tasks[0].leaseId
  delete legacy.management.tasks[0].activity.at(-1).leaseId
  assert.equal(command(legacy, 'interrupt', { id: 'job' }).management.tasks[0].status, 'paused')
  legacy.management.workers[0].dispatch = 'manual'
  assert.throws(() => command(legacy, 'interrupt', { id: 'job' }), /只能中断正在运行的外部任务/)
})
