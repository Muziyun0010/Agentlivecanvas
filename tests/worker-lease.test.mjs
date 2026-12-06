import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createWorkbench } from '../server.mjs'
import { managementResources } from '../src/management.mjs'

async function start(options) {
  const server = createWorkbench(options)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  async function request(path, method = 'GET', body) {
    const response = await fetch(origin + path, { method,
      ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  return {
    origin,
    close: () => server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve(),
    request,
    async read() { return (await request('/api/project')).body },
    update: (world, management) => request('/api/project', 'PATCH', { revision: world.revision, management }),
    renew: (taskId, leaseId) => request('/api/management/worker-lease', 'POST', { taskId, leaseId }),
    history: () => request('/api/project/history'),
  }
}

test('execution progress streams outside the canvas revision and archives with the proper lease generation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-worker-progress-'))
  const database = join(directory, 'workbench.sqlite')
  let api = await start({ database })
  t.after(async () => { await api.close(); await unlink(database); await rmdir(directory) })
  async function update(management) {
    const reply = await api.update(await api.read(), management)
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return reply.body
  }
  await update({ type: 'worker', id: 'runner', name: 'Fixture', model: 'test', environment: 'test',
    capabilities: ['coding'], dispatch: 'external' })
  await update({ type: 'enqueue', id: 'job', title: 'Develop', capability: 'coding' })
  const running = await update({ type: 'start', id: 'job', workerId: 'runner', leaseId: 'first' })
  const participantId = 'worker:fixture:first'
  const files = [{ path: 'src/example.mjs', kind: 'modified' }]
  const progress = { sequence: 2, phase: 'files', commands: 2, failedCommands: 1, tools: 1, files, usedTokens: 20 }
  function report(snapshot, fields) {
    return api.request('/api/management/worker-lease', 'POST', { action: 'progress', taskId: 'job', leaseId: 'first',
      participantId, progress: snapshot, ...fields })
  }
  const peers = async () => (await api.request('/api/collaboration')).body.participants
  assert.equal((await report({ ...progress, files: [{ path: '.codex/auth.json', kind: 'modified' }] })).status, 400)
  assert.equal((await report({ ...progress, files: [{ path: 'C:/outside.mjs', kind: 'added' }] })).status, 400)
  assert.equal((await report({ ...progress, reasoning: 'untrusted' })).status, 400)
  for (const usedTokens of [-1, 1.5, '20', 1_000_000_001]) {
    assert.equal((await report({ ...progress, usedTokens })).status, 400)
  }
  assert.equal((await report(progress, { leaseId: 'unauthorized' })).status, 409)
  assert.deepEqual(await peers(), [])
  const events = await fetch(api.origin + '/api/collaboration/events', { signal: AbortSignal.timeout(3000) })
  const stream = events.body.getReader()
  try {
    assert.match(new TextDecoder().decode((await stream.read()).value), /event: project/)
    assert.deepEqual(await report(progress), { status: 200, body: { recorded: true } })
    assert.match(new TextDecoder().decode((await stream.read()).value), /event: collaboration/)
  } finally { await stream.cancel() }
  assert.deepEqual(await report({ ...progress, sequence: 1, phase: 'working' }), { status: 200, body: { recorded: false } })
  assert.deepEqual(await report({ ...progress, usedTokens: 300 }), { status: 200, body: { recorded: false } })
  assert.equal((await report({ ...progress, sequence: 3, usedTokens: 19 })).body.code, 'worker-progress-conflict')
  assert.equal((await report({ ...progress, sequence: 3, usedTokens: undefined })).body.code, 'worker-progress-conflict')
  assert.equal((await report({ ...progress, sequence: 3, commands: 1 })).body.code, 'worker-progress-conflict')
  assert.equal((await report({ ...progress, sequence: 3 }, { participantId: 'worker:fixture:wrong' })).status, 409)
  const execution = (await peers()).find(row => row.id === participantId).execution
  assert.deepEqual(execution, { ...progress, taskId: 'job', basisRevision: running.revision - 1, updatedAt: execution.updatedAt })
  assert.equal((await api.read()).revision, running.revision)
  await api.request('/api/collaboration/presence', 'POST', { id: participantId, actor: 'codex', scope: null, selection: [], status: 'heartbeat' })
  assert.deepEqual((await peers()).find(row => row.id === participantId).execution, execution)
  await api.close()
  api = await start({ database })
  assert.deepEqual((await peers()).find(row => row.id === participantId).execution, execution)
  const paused = await update({ type: 'pause', id: 'job' })
  assert.deepEqual(paused.management.tasks[0].activity.at(-1).execution, execution)
  assert.equal(paused.management.tasks[0].activity.at(-1).usedTokens, 20)
  assert.equal(managementResources(paused.management).usedTokens, 20)
  assert.deepEqual(await peers(), [])
  assert.equal((await report({ ...progress, sequence: 4 })).status, 409)
  assert.equal((await api.request('/api/management/worker-lease', 'POST', { taskId: 'job', leaseId: 'first', action: 'release' })).status, 200)
  await update({ type: 'resume', id: 'job', leaseId: 'second', executor: true })
  assert.deepEqual(await peers(), [])
  const continued = { ...progress, sequence: 1, phase: 'reply', commands: 0, failedCommands: 0, tools: 0, files: [], usedTokens: 7 }
  const second = 'worker:fixture:second'
  assert.equal((await report(continued, { leaseId: 'second', participantId: second })).status, 200)
  assert.equal((await report({ ...progress, sequence: 5 })).status, 409)
  const completed = await update({ type: 'complete', id: 'job', leaseId: 'second', result: 'Done', usedTokens: 9 })
  const receipts = completed.management.tasks[0].activity.filter(entry => entry.execution)
  assert.deepEqual(receipts.map(({ action, execution }) => [action, execution.sequence, execution.phase]), [['pause', 2, 'files'], ['complete', 1, 'reply']])
  assert.deepEqual(receipts.map(entry => entry.usedTokens), [20, 9])
  assert.equal(managementResources(completed.management).usedTokens, 29)
  assert.deepEqual(await peers(), [])
  await api.close()
  api = await start({ database })
  assert.deepEqual((await api.read()).management.tasks[0].activity.filter(entry => entry.execution), receipts)
})

test('a reviewed AI Manager decision changes Worker execution only at its checked project revision', async t => {
  const api = await start({ database: ':memory:' })
  t.after(api.close)
  async function patch(values) {
    const { revision } = await api.read()
    const response = await api.request('/api/project', 'PATCH', { revision, ...values })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    return response.body
  }
  const command = management => patch({ management })
  const task = world => world.management.tasks.find(row => row.id === 'managed-job')
  await patch({ nodes: [{ id: 'manager-upstream', text: '初始条件' }, { id: 'manager-ir', kind: 'ir', text: '实验设计' }],
    relations: [{ id: 'manager-dependency', from: 'manager-ir', to: 'manager-upstream', meaning: 'dependsOn' }] })
  await command({ type: 'worker', id: 'manager-runner', name: '测试 Worker', model: 'fixture', environment: 'loopback',
    capabilities: ['research'], dispatch: 'external' })
  await command({ type: 'enqueue', id: 'managed-job', title: '复测基线', capability: 'research', contextIds: ['manager-ir'] })
  const started = await command({ type: 'start', id: 'managed-job', workerId: 'manager-runner', leaseId: 'manager-lease' })
  const changed = await patch({ nodes: [{ id: 'manager-upstream', text: '更新后的条件' }] })
  const pending = task(changed).staleRevision

  function review(world, name, disposition, reason) {
    const decision = { type: 'taskReview', id: 'managed-job', decisionId: name, disposition, reason, observedRevision: task(world).staleRevision }
    return { id: name + '-proposal', actor: 'codex', patch: { revision: world.revision, management: decision } }
  }
  const propose = async proposal => (await api.request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'workbench_propose', arguments: proposal } })).body.result
  const accept = proposal => api.request('/api/collaboration/proposals/' + proposal.id, 'POST', { action: 'apply' })

  const unreasoned = review(changed, 'unreasoned', 'continue', ' ')
  assert.equal((await propose(unreasoned)).isError, true)
  const invalid = await api.request('/api/project', 'PATCH', { revision: changed.revision,
    outline: { text: '不能把这一改动藏在判断依据里' }, management: { type: 'review', id: 'mixed-review' } })
  assert.equal(invalid.status, 400)
  const stale = review(changed, 'stale-pause', 'pause', '先确认待验证的基线。')
  const preview = (await propose(stale)).structuredContent.managementReview
  assert.equal(preview.taskReview.observedRevision, pending)
  assert.deepEqual(preview.contextIds, ['manager-ir', 'manager-upstream'])
  assert.equal(task(await api.read()).leaseId, 'manager-lease')
  const moved = await patch({ positions: [{ id: 'manager-ir', x: 80 }] })
  assert.equal((await accept(stale)).status, 409)
  assert.equal(task(await api.read()).status, 'running')

  const keep = review(moved, 'continue-basis', 'continue', '保留原始条件供之后对照。')
  assert.equal((await propose(keep)).isError, false)
  assert.equal((await accept(keep)).status, 200)
  const kept = await api.read()
  assert.equal(task(kept).basisRevision, task(started).basisRevision)
  assert.equal(task(kept).leaseId, 'manager-lease')
  assert.equal(kept.management.decisions.at(-1).author, 'codex')
  assert.equal(kept.management.decisions.at(-1).basisRevision, moved.revision)

  const refined = await patch({ outline: { text: '切换到对照实验任务' } })
  const pause = review(refined, 'pause-basis', 'pause', '项目主旨改变，等待重新确定基准。')
  assert.equal((await propose(pause)).isError, false)
  assert.equal((await accept(pause)).status, 200)
  const paused = await api.read()
  assert.equal(task(paused).status, 'paused')
  assert.equal(task(paused).leaseId, undefined)
  assert.equal((await api.renew('managed-job', 'manager-lease')).status, 409)
  const original = (await api.request('/api/project/history/' + refined.revision)).body
  assert.equal(task(original).status, 'running')
  assert.ok(!original.management.decisions.some(row=>row.id === pause.patch.management.decisionId))

  const replan = review(paused, 'replan-basis', 'replan', '用当前主旨重新建立运行依据。')
  assert.equal((await propose(replan)).isError, false)
  assert.equal((await accept(replan)).status, 200)
  const replanned = await api.read()
  assert.equal(task(replanned).basisRevision, paused.revision)
  assert.equal(task(replanned).staleRevision, undefined)
  assert.equal(task(replanned).status, 'paused')
})

test('shared admission and Manager decisions use the same execution capacity across projects', async t => {
  const api = await start({ database: ':memory:', reviewDelay: 10 })
  t.after(api.close)
  const path = '/api/management/execution-pool'
  const pool = async () => (await api.request(path)).body
  const project = id => '/api/project?projectId=' + id
  const read = async id => (await api.request(project(id))).body
  const lease = (id, taskId, leaseId, action) => api.request(`/api/management/worker-lease?projectId=${id}`, 'POST',
    { taskId, leaseId, action })
  async function command(id, management) {
    const { revision } = await read(id)
    return api.request(project(id), 'PATCH', { revision, management })
  }
  for (const id of ['lab-a', 'lab-b', 'lab-manual']) {
    assert.equal((await api.request('/api/projects', 'POST', { id, title: id })).status, 201)
    const worker = await command(id, { type: 'worker', id: 'runner', name: 'Runner', model: 'fixture-model',
      environment: 'isolated', capabilities: ['research'], dispatch: id === 'lab-manual' ? 'manual' : 'external' })
    assert.equal(worker.status, 200)
    assert.equal((await command(id, { type: 'enqueue', id: 'job', title: 'Compare', capability: 'research' })).status, 200)
  }
  assert.deepEqual(await pool(), { version: 0, limit: null, active: 0, draining: 0, available: null, resources: [] })
  const configured = await api.request(path, 'POST', { version: 0, limit: 1 })
  assert.equal(configured.body.available, 1)
  const staleConfig = await api.request(path, 'POST', { version: 0, limit: 3 })
  assert.equal(staleConfig.status, 409)
  assert.equal(staleConfig.body.code, 'execution-pool-version')
  assert.equal((await read('lab-a')).revision, 2)

  const left = ['lab-a', 'lease-a'], right = ['lab-b', 'lease-b']
  const acquire = ([id, leaseId], type = 'start') => command(id, { type, id: 'job', leaseId,
    ...(type === 'start' ? { workerId: 'runner' } : { executor: true }) })
  const claims = await Promise.all([acquire(left), acquire(right)])
  assert.deepEqual(claims.map(reply => reply.status).sort(), [200, 409])
  const [owner, contender] = claims[0].status === 200 ? [left, right] : [right, left]
  assert.equal(claims.find(reply => reply.status === 409).body.code, 'execution-pool-full')
  assert.equal((await read(contender[0])).revision, 2)
  assert.equal((await lease(owner[0], 'job', owner[1], 'release')).body.released, false)
  assert.deepEqual((await pool()).resources, [{ model: 'fixture-model', environment: 'isolated', active: 1, draining: 0 }])

  const latest = async (id, decisionId) => {
    const review = await command(id, { type: 'review', id: decisionId })
    assert.equal(review.status, 200)
    return review.body.management.decisions.at(-1)
  }
  const waiting = await latest(contender[0], 'while-full')
  assert.equal(waiting.action, 'wait')
  assert.equal(waiting.execution.blocked.shared, 1)
  assert.equal(waiting.execution.pool.available, 0)
  assert.equal((await latest('lab-manual', 'manual-readiness')).action, 'ready')

  const paused = await command(owner[0], { type: 'pause', id: 'job' })
  assert.equal(paused.body.management.tasks[0].status, 'paused')
  assert.deepEqual((await pool()).resources, [{ model: 'fixture-model', environment: 'isolated', active: 0, draining: 1 }])
  assert.equal((await lease(owner[0], 'job', owner[1])).status, 409)
  assert.equal((await acquire([owner[0], 'premature-resume'], 'resume')).body.code, 'worker-stopping')
  assert.equal((await acquire(contender)).body.code, 'execution-pool-full')
  assert.equal((await lease(owner[0], 'job', 'another-lease', 'release')).body.released, false)

  const observed = await command(contender[0], { type: 'observe', enabled: true })
  assert.equal(observed.status, 200)
  async function afterReview(revision) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = await read(contender[0])
      if (current.revision > revision) return current
      await sleep(10)
    }
    assert.fail(`Manager did not review after revision ${revision}`)
  }
  const full = await afterReview(observed.body.revision)
  assert.equal(full.management.decisions.at(-1).execution.blocked.shared, 1)
  assert.equal((await lease(owner[0], 'job', owner[1], 'release')).body.released, true)
  assert.equal((await pool()).available, 1)
  const reopened = await afterReview(full.revision)
  const ready = reopened.management.decisions.at(-1)
  assert.equal(ready.basisRevision, full.revision)
  assert.equal(ready.action, 'ready')
  assert.equal(ready.execution.next.id, 'job')
  assert.equal(ready.execution.next.workers[0].model, 'fixture-model')
  assert.equal(reopened.management.tasks[0].status, 'queued')
  assert.equal((await command(contender[0], { type: 'observe', enabled: false })).status, 200)
  assert.equal((await acquire(contender)).status, 200)
  assert.equal((await lease(owner[0], 'job', owner[1], 'release')).body.released, false)
  assert.equal((await command(contender[0], { type: 'complete', id: 'job', leaseId: contender[1], result: 'Done' })).status, 200)
  assert.equal((await pool()).available, 1)
})

test('a Worker lease survives restart, expires without a heartbeat, and fences late writeback', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-worker-lease-'))
  const database = join(directory, 'workbench.sqlite')
  let time = 10_000
  const options = { database, workerLeaseClock: () => time }
  let api = await start(options)
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(directory)
  })
  const update = async command => {
    const result = await api.update(await api.read(), command)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  await update({ type: 'configure', concurrency: 1, tokenBudget: null })
  await update({ type: 'worker', id: 'runner', name: 'Runner', model: 'test', environment: 'test',
    capabilities: ['research'], dispatch: 'external' })
  for (const id of ['first', 'second']) await update({ type: 'enqueue', id, title: id, capability: 'research' })
  const first = await update({ type: 'start', id: 'first', workerId: 'runner', leaseId: 'initial' })
  const progress = { sequence: 1, phase: 'reply', commands: 0, failedCommands: 0, tools: 0, files: [], usedTokens: 15 }
  const report = () => api.request('/api/management/worker-lease', 'POST', { action: 'progress', taskId: 'first',
    leaseId: 'initial', participantId: 'worker:expired:initial', progress })
  assert.deepEqual(await report(), { status: 200, body: { recorded: true } })
  assert.equal((await api.renew('first', 'unknown')).status, 409)
  assert.equal((await api.update(first, { type: 'interrupt', id: 'first', leaseId: 'initial' })).status, 409)
  assert.equal((await api.update(first, { type: 'start', id: 'second', workerId: 'runner', leaseId: 'second' })).status, 400)

  time += 15_000
  assert.deepEqual(await api.renew('first', 'initial'), { status: 200, body: { expiresAt: 55_000 } })
  assert.equal((await api.read()).revision, first.revision)
  await api.close()
  time = 45_000
  api = await start(options)
  assert.equal((await api.read()).management.tasks[0].status, 'running')

  time = 55_001
  assert.equal((await api.renew('first', 'initial')).status, 409)
  assert.equal((await api.update(first, { type: 'complete', id: 'first', leaseId: 'initial', result: 'Too late' })).status, 409)
  assert.equal((await api.update(first, { type: 'pause', id: 'first', leaseId: 'initial', usedTokens: 200 })).status, 409)
  assert.equal((await report()).status, 409)
  assert.equal((await api.read()).revision, first.revision)
  await api.close()
  api = await start(options)
  let recovered
  for (let attempt = 0; attempt < 40; attempt++) {
    recovered = await api.read()
    if (recovered.management.tasks[0].status === 'paused') break
    await sleep(10)
  }
  assert.equal(recovered.revision, first.revision + 1)
  assert.equal(recovered.management.tasks[0].status, 'paused')
  assert.equal(recovered.management.tasks[0].activity.at(-1).action, 'interrupt')
  assert.equal(recovered.management.tasks[0].activity.at(-1).usedTokens, 15)
  assert.equal(managementResources(recovered.management).usedTokens, 15)
  assert.equal(recovered.management.tasks[0].leaseId, undefined)
  const second = await update({ type: 'start', id: 'second', workerId: 'runner', leaseId: 'second' })
  assert.equal(second.management.tasks[1].status, 'running')
  await update({ type: 'complete', id: 'second', leaseId: 'second', result: 'Finished' })
  await update({ type: 'resume', id: 'first', leaseId: 'recovered', executor: true })
  assert.equal((await api.renew('first', 'initial')).status, 409)
  const current = await api.read()
  assert.equal((await api.update(current, { type: 'complete', id: 'first', leaseId: 'initial', result: 'Old process' })).status, 400)
  const completed = await update({ type: 'complete', id: 'first', leaseId: 'recovered', result: 'Recovered', usedTokens: 9 })
  assert.equal(completed.management.tasks[0].result.text, 'Recovered')
  assert.equal(managementResources(completed.management).usedTokens, 24)
  assert.equal((await api.renew('first', 'recovered')).status, 409)
  assert.equal((await api.history()).status, 200)
})

test('a running service records a lost Worker without a follow-up command', async t => {
  let time = 10_000
  const api = await start({ database: ':memory:', workerLeaseMs: 60, workerLeaseClock: () => time })
  t.after(() => api.close())
  const commands = [
    { type: 'worker', id: 'runner', name: 'Runner', model: 'test', environment: 'test',
      capabilities: ['research'], dispatch: 'external' },
    { type: 'enqueue', id: 'job', title: 'Job', capability: 'research' },
    { type: 'start', id: 'job', workerId: 'runner', leaseId: 'first-run' },
  ]
  let world = await api.read()
  for (const command of commands) {
    const response = await api.update(world, command)
    assert.equal(response.status, 200)
    world = response.body
  }
  const running = world.revision
  time += 60
  for (let attempt = 0; attempt < 40 && world.revision === running; attempt++) {
    await sleep(10)
    world = await api.read()
  }
  assert.equal(world.revision, running + 1)
  assert.equal(world.management.tasks[0].status, 'paused')
  assert.equal(world.management.tasks[0].activity.at(-1).action, 'interrupt')
})

test('an unacknowledged stop releases capacity at its deadline and wakes the Manager', async t => {
  let time = 10_000
  const leaseMs = 150
  const api = await start({ database: ':memory:', reviewDelay: 10, workerLeaseMs: leaseMs, workerLeaseClock: () => time })
  t.after(api.close)
  assert.equal((await api.request('/api/management/execution-pool', 'POST', { version: 0, limit: 1 })).status, 200)
  const commands = [
    { type: 'worker', id: 'runner', name: 'Runner', model: 'test', environment: 'test',
      capabilities: ['research'], dispatch: 'external' },
    { type: 'enqueue', id: 'first', title: 'First', capability: 'research' },
    { type: 'enqueue', id: 'second', title: 'Second', capability: 'research' },
    { type: 'start', id: 'first', workerId: 'runner', leaseId: 'first-run' },
    { type: 'pause', id: 'first' },
    { type: 'observe', enabled: true },
  ]
  let world = await api.read()
  for (const command of commands) {
    const update = await api.update(world, command)
    assert.equal(update.status, 200)
    world = update.body
  }
  async function decisionAfter(revision) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const latest = await api.read()
      if (latest.revision > revision) return latest.management.decisions.at(-1)
      await sleep(10)
    }
    assert.fail(`Manager did not review after revision ${revision}`)
  }
  const blocked = await decisionAfter(world.revision)
  assert.equal(blocked.execution.pool.draining, 1)
  assert.equal(blocked.execution.blocked.shared, 1)
  time += leaseMs
  const ready = await decisionAfter(blocked.basisRevision + 1)
  assert.equal(ready.execution.pool.draining, 0)
  assert.equal(ready.execution.next.id, 'second')
  assert.deepEqual((await api.read()).management.tasks.map(task => task.status), ['paused', 'queued'])
})
