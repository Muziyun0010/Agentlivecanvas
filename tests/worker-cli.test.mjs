import { reviewOnlyManager } from './fixtures/manager-grant.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { defaultExperiment } from '../src/experiment.mjs'
import { managementResources } from '../src/management.mjs'
import { executeCodex, hasWindowsManagedHooks, listenForAssignedTasks, listenForDiscussions, listenForManager,
  registerWorker, runWorker, workerClient } from '../scripts/workbench-worker.mjs'

async function start(t, workbenchOptions = {}) {
  const server = createWorkbench({ database: ':memory:', ...workbenchOptions })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const close = () => server.listening ? new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }) : Promise.resolve()
  t.after(close)
  const endpoint = 'http://127.0.0.1:' + server.address().port
  const client = workerClient(endpoint, 'reading-lab', workbenchOptions.reviewDelay===15 ? await reviewOnlyManager(endpoint) : undefined)
  async function enqueue(id, capability, scopeId) {
    const world = await client.read()
    return client.patch(world.revision, { id, type: 'enqueue', title: '单项工作',
      capability, scopeId, contextIds: ['research-question'], estimatedTokens: 50 })
  }
  async function patchProject(patch) {
    const { revision } = await client.read()
    const result = await submitProject(revision, patch)
    const world = await result.json()
    assert.equal(result.status, 200, world.error)
    return world
  }
  function submitProject(revision, patch) {
    return fetch(endpoint + '/api/project?projectId=reading-lab', { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision, ...patch }) })
  }
  function updateOutline(revision, text) {
    return submitProject(revision, { outline: { text } })
  }
  return { client, endpoint, enqueue, patchProject, updateOutline, close }
}

const options = { workerId: 'runner', taskId: 'single-job', workspace: process.cwd(), executable: 'fake-codex' }
const runIsolatedWorker = (client, options, executor, interval) => runWorker(client, options, executor, interval, async () => false)
const listenerOptions = { workerId: options.workerId, workspace: options.workspace, executable: options.executable, allowModel: true }
const listenerDependencies = { interval: 10, inspectHooks: async () => false }
const managerOptions = { workspace: options.workspace, executable: options.executable, allowModel: true }

async function startManager(t) {
  const fixture = await start(t, { reviewDelay: 15 })
  await fixture.patchProject({ outline: { title: '判断专用主旨', text: '只比较已记录依据。' } })
  await fixture.client.patch((await fixture.client.read()).revision, { type: 'observe', enabled: true })
  return fixture
}

function discussionRequest(id, { text = '请复核当前问题。', scopeId = null, threadId, contextIds = ['research-question'] } = {}) {
  const requestMessageId = id + '-request'
  return { message: { id: requestMessageId, text, contextIds, threadId },
    management: { type: 'enqueue', id, requestMessageId, capability: 'research', scopeId } }
}

async function policyFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'research-workbench-policy-'))
  const file = join(directory, 'requirements.toml')
  t.after(async () => { await rm(file, { force: true }); await rmdir(directory) })
  return { inspect: () => hasWindowsManagedHooks([file]), write: source => writeFile(file, source, 'utf8') }
}

test('a single opt-in claimant publishes the Worker result and recorded token usage', async t => {
  const { client, endpoint, enqueue } = await start(t)
  const registered = await registerWorker(client, options)
  assert.equal(registered.management.workers[0].dispatch, 'external')
  const queued = await enqueue(options.taskId, 'research')
  await assert.rejects(client.patch(queued.revision, { type: 'start', id: options.taskId }), /没有满足能力/)
  assert.equal((await client.read()).revision, queued.revision)
  await assert.rejects(runIsolatedWorker(client, options), /--allow-model/)
  let calls = 0
  async function fake({ prompt, args }) {
    calls += 1
    const { workerListeners } = await (await fetch(endpoint + '/api/collaboration')).json()
    assert.deepEqual(workerListeners, [{ workerId: options.workerId, state: 'busy', modes: [], running: 1 }])
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
    assert.ok(args.includes('--ephemeral'))
    assert.ok(args.includes('--ignore-user-config'))
    assert.ok(args.includes('approval_policy="never"'))
    assert.doesNotMatch(args.join(' '), /bypass|danger-full-access/)
    assert.match(prompt, /research-question/)
    assert.doesNotMatch(prompt, /observation-template/)
    return { text: '已按用户提供的依据完成研究。', usedTokens: 64 }
  }
  const configured = { ...options, allowModel: true }
  const attempts = await Promise.allSettled([runIsolatedWorker(client, configured, fake), runIsolatedWorker(client, configured, fake)])
  assert.equal(calls, 1)
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1)
  const { management } = await client.read()
  assert.equal(management.tasks[0].status, 'completed')
  assert.equal(management.tasks[0].usedTokens, 64)
  assert.match(management.tasks[0].result.text, /完成研究/)
})

test('a structured native result saves a review draft with the summary while leaving the canvas untouched', { timeout: 4000 }, async t => {
  const { client, patchProject } = await start(t)
  await registerWorker(client, options)
  const originalIr = { version: 'v1', invariants: ['现有 IR 约束'] }
  const base = await patchProject({ nodes: [{ id: 'task-ir', kind: 'ir', text: '目标 IR', semantic: { ir: originalIr } }] })
  const queued = await client.patch(base.revision, { type: 'enqueue', id: options.taskId, title: '核对 SDK', capability: 'research',
    contextIds: ['task-ir'], estimatedTokens: 50 })
  const summary = '已核对接口及代码位置。\n\n' + 'a'.repeat(11_000)
  const row = { key: 'reference', title: '接口说明', text: '可复核证据。' + 'b'.repeat(1700), contextIds: ['task-ir'], url: 'https://example.org/sdk' }
  const code = { repository: 'D:/test/repository', revision: 'working-tree', path: 'src/sdk.mjs', symbol: 'sample', startLine: 4, kind: 'code' }
  const binding = { ecosystem: 'npm', package: 'sample-sdk', repository: code.repository, version: '1.0.0', symbol: 'sample', evidenceKey: row.key }
  const writeback = { evidence: [row], ir: [{ objectId: 'task-ir', bindings: [binding], code: [code] }] }
  const payload = JSON.stringify({ format: 'workbench-worker-result/v1', summary, writeback })
  assert.ok(payload.length > 12_000)
  const events = [{ type: 'item.completed', item: { type: 'agent_message', text: payload } },
    { type: 'turn.completed', usage: { input_tokens: 15, output_tokens: 10 } }]
  const program = 'process.stdin.resume(); process.stdin.once("end", () => { for (const entry of ' +
    JSON.stringify(events) + ') console.log(JSON.stringify(entry)) })'
  const outcome = await runIsolatedWorker(client, { ...options, allowModel: true }, configuration => {
    assert.match(configuration.prompt, /workbench-worker-result\/v1/)
    const packet = JSON.parse(configuration.prompt.split('\n\n').at(-1))
    assert.deepEqual(packet.writebackScope, { contextIds: ['task-ir'], irObjectIds: ['task-ir'] })
    return executeCodex({ ...configuration, executable: process.execPath, args: ['-e', program] })
  })
  assert.deepEqual(outcome, { state: 'completed', saved: true, revision: queued.revision + 2, draft: true })
  const world = await client.read()
  const task = world.management.tasks.find(task => task.id === options.taskId)
  assert.equal(task.result.text, summary)
  assert.deepEqual(task.result.writeback, { ...writeback, recordedRevision: outcome.revision })
  assert.equal(task.usedTokens, 25)
  assert.deepEqual(world.nodes, base.nodes)
  assert.deepEqual(world.positions, base.positions)
})

test('the Worker reads only scoped experiment definitions and returns a structured experiment revision', async t => {
  const { client, patchProject } = await start(t)
  await registerWorker(client, options)
  const base = await patchProject({ nodes: [
    { id: 'scoped-experiment', kind: 'experiment', text: '范围内实验', experiment: defaultExperiment },
    { id: 'unrelated-experiment', kind: 'experiment', text: '其他实验', experiment: { ...defaultExperiment, steps: 200 } },
  ] })
  await client.patch(base.revision, { type: 'enqueue', id: options.taskId, title: '修订实验参数', capability: 'research',
    contextIds: ['scoped-experiment'], estimatedTokens: 50 })
  const row = { key: 'shorter-run', objectId: 'scoped-experiment', definition: { ...defaultExperiment, steps: 24 } }
  const outcome = await runIsolatedWorker(client, { ...options, allowModel: true }, async ({ prompt }) => {
    const { writebackScope } = JSON.parse(prompt.split('\n\n').at(-1))
    assert.deepEqual(writebackScope.experimentObjectIds, ['scoped-experiment'])
    assert.deepEqual(writebackScope.experimentDefinitions, [{ objectId: 'scoped-experiment', definition: defaultExperiment }])
    assert.doesNotMatch(prompt, /unrelated-experiment/)
    return { text: JSON.stringify({ format: 'workbench-worker-result/v1', summary: '建议缩短试验。', writeback: { experiments: [row] } }) }
  })
  assert.equal(outcome.draft, true)
  const world = await client.read()
  assert.deepEqual(world.management.tasks[0].result.writeback.experiments, [row])
  assert.deepEqual(world.nodes, base.nodes)
})

test('a truncated structured reply preserves its decoded summary without submitting a partial draft', async t => {
  const { client, enqueue } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  const summary = '保留这段带有"引号"的摘要。\n证据草案仍需核对。'
  const payload = JSON.stringify({ format: 'workbench-worker-result/v1', summary,
    writeback: { evidence: [{ key: 'long', text: 'a'.repeat(90_000) }] } })
  const commands = []
  const observed = { ...client, patch(revision, command) {
    if (command.type === 'complete') commands.push(command)
    return client.patch(revision, command)
  } }
  const outcome = await runIsolatedWorker(observed, { ...options, allowModel: true }, async ({ resultTextLimit }) => ({
    text: payload.slice(0, resultTextLimit), truncated: true, usedTokens: 29,
  }))
  assert.equal(outcome.state, 'completed')
  assert.equal(outcome.draft, undefined)
  assert.match(outcome.writebackWarning, /结构化草案/)
  assert.equal(commands.length, 1)
  assert.equal(commands[0].result, summary)
  assert.equal(commands[0].writeback, undefined)
  const [task] = (await client.read()).management.tasks
  assert.equal(task.result.text, summary)
  assert.equal(task.usedTokens, 29)
})

test('summary fallback requires the definitive structured rejection and never retries an uncertain server response', async t => {
  const { client, enqueue } = await start(t)
  await registerWorker(client, options)
  const summary = '已记下结论。'
  const output = { text: JSON.stringify({ format: 'workbench-worker-result/v1', summary,
    writeback: { evidence: [{ key: 'source', title: '候选依据', text: '来源线索。', url: 'ftp://example.org' }] } }) }
  const commands = []
  const observed = { ...client, patch(revision, command) {
    if (command.type === 'complete') commands.push(command)
    return client.patch(revision, command)
  } }
  await enqueue(options.taskId, 'research')
  const saved = await runIsolatedWorker(observed, { ...options, allowModel: true }, async () => output)
  assert.equal(saved.state, 'completed')
  assert.match(saved.writebackWarning, /未能验证/)
  assert.equal(saved.draft, undefined)
  assert.deepEqual(commands.map(command => [command.result, Boolean(command.writeback)]), [[summary, true], [summary, false]])
  assert.equal(commands[0].leaseId, commands[1].leaseId)

  const secondId = 'uncertain-draft'
  await enqueue(secondId, 'research')
  let attempts = 0
  const interrupted = { ...client, patch(revision, command) {
    if (command.type !== 'complete') return client.patch(revision, command)
    attempts += 1
    throw Object.assign(new Error('无法确认结构化结果是否已保存。'), { status: 503 })
  } }
  await assert.rejects(runIsolatedWorker(interrupted, { ...options, taskId: secondId, allowModel: true }, async () => output), error =>
    error.status === 503 && error.workerResult?.result === summary && error.workerResult.writeback === undefined &&
    error.workerResult.writebackOmitted === true)
  assert.equal(attempts, 1)
  const world = await client.read()
  assert.equal(world.management.tasks.find(task => task.id === secondId).status, 'running')
})

test('the Manager listener proposes one pinned read-only judgment without a Worker or applied decision', { timeout: 4000 }, async t => {
  const { client, endpoint } = await startManager(t)
  const stop = new AbortController()
  const outcomes = []
  let launches = 0
  let packet
  await listenForManager(client, { ...managerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async configuration => {
      launches += 1
      assert.deepEqual(configuration.args.slice(configuration.args.indexOf('--sandbox'), configuration.args.indexOf('--sandbox') + 2),
        ['--sandbox', 'read-only'])
      assert.ok(configuration.args.includes('--ephemeral'))
      assert.ok(configuration.args.includes('mcp_servers={}'))
      packet = JSON.parse(configuration.prompt.split('\n\n').at(-1))
      assert.equal(packet.agenda.project.revision, packet.basisRevision)
      assert.equal(packet.agenda.context.project.purpose.title, '判断专用主旨')
      assert.equal(Object.hasOwn(packet, 'world'), false)
      assert.equal(Object.hasOwn(packet, 'leaseId'), false)
      const choice = JSON.stringify({ action: 'wait', reason: '先核对原有依据。', contextIds: ['research-question'] })
      const program = `console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(choice)} } })); console.log(JSON.stringify({ type: 'turn.completed' }))`
      return executeCodex({ ...configuration, executable: process.execPath, args: ['-e', program] })
    },
    onOutcome(outcome) { outcomes.push(outcome); stop.abort() },
  })
  assert.equal(launches, 1)
  assert.equal(outcomes[0].state, 'proposed')
  assert.equal(outcomes[0].basisRevision, packet.basisRevision)
  assert.equal(outcomes[0].leaseId, undefined)
  const world = await client.read()
  assert.equal(world.revision, packet.basisRevision)
  assert.equal(world.management.decisions.length, 1)
  assert.deepEqual(world.management.workers, [])
  assert.deepEqual(world.management.tasks, [])
  const proposal = await fetch(endpoint + '/api/collaboration/proposals/' + outcomes[0].proposalId).then(res => res.json())
  assert.equal(proposal.managementReview.reason, '先核对原有依据。')
  assert.equal((await client.managerReview()).state, 'proposed')
})

test('the Manager listener enforces consent before any request and retires malformed output once', { timeout: 4000 }, async t => {
  const { client } = await startManager(t)
  let requests = 0
  const tracked = { async managerReview(...args) { requests += 1; return client.managerReview(...args) } }
  await assert.rejects(listenForManager(tracked, { ...managerOptions, allowModel: false }, listenerDependencies), /--allow-model/)
  await assert.rejects(listenForManager(tracked, { ...managerOptions, allowWorkspaceWrite: true }, listenerDependencies), /只读/)
  await assert.rejects(listenForManager(tracked, managerOptions, { ...listenerDependencies, inspectHooks: async () => true }),
    /--allow-managed-hooks/)
  assert.equal(requests, 0)

  const stop = new AbortController()
  const outcomes = []
  let launches = 0
  await listenForManager(tracked, { ...managerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async () => { launches += 1; return { text: '不是 JSON' } },
    onOutcome(outcome) { outcomes.push(outcome); stop.abort() },
  })
  assert.equal(launches, 1)
  assert.equal(outcomes[0].state, 'failed')
  assert.equal(outcomes[0].reason, 'invalid-result')
  assert.equal((await client.managerReview()).state, 'failed')
  assert.equal((await client.managerReview({ action: 'claim' })).claim, undefined)
})

test('the Manager listener reports stale completion and leaves an uncertain writeback alone', { timeout: 4000 }, async t => {
  const { client, patchProject } = await startManager(t)
  const stop = new AbortController()
  const outputs = []
  const answer = { text: '{"action":"wait","reason":"等候核对。"}' }
  await listenForManager(client, { ...managerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async () => { await patchProject({ outline: { text: '判断过程中改变了大纲。' } }); return answer },
    onOutcome(result) { outputs.push(result); stop.abort() },
  })
  assert.equal(outputs[0].state, 'stale')
  assert.equal(outputs[0].proposalId, undefined)

  let executions = 0
  let failures = 0
  const unavailable = new Error('回写响应丢失')
  unavailable.code = 'ECONNRESET'
  const transport = { async managerReview(command, signal) {
    if (command?.action === 'complete') throw unavailable
    if (command?.action === 'fail') failures += 1
    return client.managerReview(command, signal)
  } }
  await assert.rejects(listenForManager(transport, managerOptions, {
    ...listenerDependencies,
    executor: async () => { executions += 1; return answer },
  }), error => error === unavailable && Boolean(error.managerReview?.id) && !error.managerReview.leaseId)
  assert.equal(executions, 1)
  assert.equal(failures, 0)
  assert.equal((await client.managerReview()).state, 'reasoning')
})

test('the assigned Worker listener waits for capacity and runs only its approved task with the registered permissions', { timeout: 4000 }, async t => {
  const { client, enqueue, patchProject } = await start(t)
  const writer = { ...listenerOptions, allowWorkspaceWrite: true }
  await registerWorker(client, writer)
  await registerWorker(client, { ...listenerOptions, workerId: 'other-runner' })
  await enqueue('unassigned', 'research')
  await enqueue('elsewhere', 'research')
  await patchProject(discussionRequest('separate-discussion'))
  await enqueue('approved', 'coding')
  const assign = (id, workerId, decisionId) => patchProject({ management: { type: 'assign', id, workerId, decisionId, reason: '符合此任务所需能力。' } })
  await assign('elsewhere', 'other-runner', 'other-decision')
  const approved = await assign('approved', writer.workerId, 'execution-decision')
  await assert.rejects(listenForAssignedTasks(client, { ...writer, allowModel: false }, listenerDependencies), /--allow-model/)
  await assert.rejects(listenForAssignedTasks(client, listenerOptions, listenerDependencies), /工作区权限/)
  await assert.rejects(listenForAssignedTasks(client, writer, { ...listenerDependencies, inspectHooks: async () => true }),
    /--allow-managed-hooks/)
  await assert.rejects(runIsolatedWorker(client, { ...writer, taskId: 'elsewhere' }), /其他 Worker/)
  assert.equal((await client.read()).revision, approved.revision)

  const stop = new AbortController()
  t.after(() => stop.abort())
  const starts = [], outcomes = []
  let calls = 0
  const contended = { ...client, async patch(revision, command) {
    if (command.type === 'start') {
      starts.push(command)
      if (starts.length === 1) throw Object.assign(new Error('等待共享执行名额'), { status: 409, code: 'execution-pool-full' })
    }
    return client.patch(revision, command)
  } }
  await listenForAssignedTasks(contended, { ...writer, signal: stop.signal }, {
    ...listenerDependencies,
    async executor({ args }) {
      calls += 1
      assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write')
      const running = (await client.read()).management.tasks.find(task => task.id === 'approved')
      assert.equal(running.workerId, writer.workerId)
      assert.equal(running.status, 'running')
      assert.equal(running.leaseId, starts[1].leaseId)
      return { text: '本地任务已处理。' }
    },
    onOutcome(outcome) { outcomes.push(outcome); stop.abort() },
  })
  assert.equal(calls, 1)
  assert.deepEqual(outcomes, [{ taskId: 'approved', state: 'completed', saved: true, revision: approved.revision + 2 }])
  assert.deepEqual(starts.map(({ id, workerId, assignmentId }) => ({ id, workerId, assignmentId })),
    Array.from({ length: 2 }, () => ({ id: 'approved', workerId: writer.workerId, assignmentId: 'execution-decision' })))
  const world = await client.read()
  assert.deepEqual(Object.fromEntries(world.management.tasks.map(({ id, status }) => [id, status])),
    { unassigned: 'queued', elsewhere: 'queued', 'separate-discussion': 'queued', approved: 'completed' })
  assert.equal(world.management.tasks.find(task => task.id === 'approved').assignment.decisionId, 'execution-decision')
})

test('a write listener serves its approved repository and one-off resume retains that repository', { timeout: 8000 }, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'workbench-worker-repository-')))
  const workspaces = ['primary', 'secondary'].map(name => join(scratch, name))
  const files = workspaces.map(path => join(path, 'README.md'))
  await Promise.all(workspaces.map(path => mkdir(path)))
  await Promise.all(files.map(file => writeFile(file, '# Isolated workspace\n')))
  t.after(async () => {
    await Promise.all(files.map(file => rm(file, { force: true })))
    await Promise.all(workspaces.map(path => rmdir(path)))
    await rmdir(scratch)
  })

  const managedInvocations = []
  const { client, endpoint, enqueue, patchProject } = await start(t, { hostRuntime: createDesktopRuntime, localWorkerOptions: {
    inspectHooks: async () => false, findCodex: async () => join(scratch, 'fake-codex.exe'),
    listenerOptions: { interval: 20, heartbeatInterval: 50 },
    async executor({ workspace, args }) {
      managedInvocations.push({ workspace, sandbox: args[args.indexOf('--sandbox') + 1] })
      return { text: '完成指定仓库中的任务。' }
    },
  } })
  const common = { 'Content-Type': 'application/json' }
  const browser = { ...common, Origin: endpoint, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'empty' }
  const post = (path, payload, headers = common) => fetch(`${endpoint}${path}?projectId=reading-lab`,
    { method: 'POST', headers, body: JSON.stringify(payload) })
  const repositories = []
  for (const directory of workspaces) {
    const registered = await post('/api/repository-sources', { action: 'bind', directory }, browser)
    const body = await registered.json()
    assert.equal(registered.status, 201, body.error)
    repositories.push(body.source)
  }
  const repositoryIds = repositories.map(row => row.id)
  const writer = { ...listenerOptions, allowWorkspaceWrite: true }
  const registration = await registerWorker(client, writer)
  const { id: workerId, ...worker } = registration.management.workers[0]
  const { model, environment, capabilities, scopeIds, concurrency } = worker
  const forged = await post('/api/management/worker-listener', { action: 'register', workerId, mode: 'assigned', model,
    environment, capabilities, scopeIds, concurrency, assignedRepositoryId: repositoryIds[0] })
  assert.equal(forged.status, 409)
  async function tool(name, args) {
    const response = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const { result } = await response.json()
    assert.equal(result?.isError, false, result?.structuredContent?.error)
    return result.structuredContent
  }
  const assignment = (id, decisionId, repository) => ({ type: 'assign', id, workerId, decisionId,
    repositoryId: repository.id, repositoryBindingId: repository.bindingId, reason: '选择任务对应的文件夹。' })
  for (const index of [1, 0]) {
    const queued = await enqueue(repositoryIds[index], 'coding')
    const management = assignment(repositoryIds[index], `choose-${index}`, repositories[index])
    if (index === 1) {
      const preview = await tool('workbench_propose', { id: 'folder-review', actor: 'codex', patch: { revision: queued.revision, management } })
      assert.deepEqual(preview.managementReview.taskAssignment.repository, { id: repositoryIds[index] })
      const context = await tool('workbench_read', { mode: 'context' })
      assert.deepEqual(context.proposals.items[0].managementReview.taskAssignment.repository, { id: repositoryIds[index] })
    }
    await patchProject({ management })
  }
  const manager = await tool('workbench_read', { mode: 'manager' })
  assert.deepEqual(manager.tasks.items.find(task => task.id === repositoryIds[0])?.assignment.repository, { id: repositoryIds[0] })
  const history = await tool('workbench_read', { mode: 'management_history', decisionId: 'choose-0' })
  assert.deepEqual(history.decision.taskAssignment.repository, { id: repositoryIds[0] })

  const control = '/api/management/local-worker'
  const local = await post(control, { action: 'start', workerId, mode: 'assigned', repositoryId: repositoryIds[0],
    allowWorkspaceWrite: true }, browser)
  assert.equal(local.status, 200, await local.text())
  t.after(async () => { await post(control, { action: 'stop', workerId, mode: 'assigned' }, browser).catch(() => {}) })
  async function waitForPrimary() {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const task = (await client.read()).management.tasks.find(({ id }) => id === repositoryIds[0])
      if (task.status === 'completed') return
      await sleep(20)
    }
    assert.fail('The managed writer did not complete the task assigned to its repository.')
  }
  await waitForPrimary()
  assert.deepEqual(managedInvocations, [{ workspace: workspaces[0], sandbox: 'workspace-write' }])
  const snapshot = async () => (await fetch(endpoint + '/api/collaboration')).json()
  assert.deepEqual((await snapshot()).workerListeners.find(row => row.workerId === workerId)?.assignedRepositoryIds,
    [repositoryIds[0]])
  const stopped = await post(control, { action: 'stop', workerId, mode: 'assigned' }, browser)
  assert.equal(stopped.status, 200, await stopped.text())
  assert.equal((await snapshot()).workerListeners.find(row => row.workerId === workerId)?.assignedRepositoryIds, undefined)

  const taskId = repositoryIds[1]
  const observed = []
  const terminal = { ...client, patch(revision, command) {
    if (command.type === 'start' || command.type === 'resume') observed.push(command.workspace)
    return client.patch(revision, command)
  } }
  const otherWorkspace = { ...writer, taskId, workspace: workspaces[0] }
  const correct = { ...otherWorkspace, workspace: workspaces[1] }
  await assert.rejects(runIsolatedWorker(terminal, otherWorkspace), /获准写入的仓库/)
  await runIsolatedWorker(terminal, correct, async () => {
    await client.patch((await client.read()).revision, { type: 'pause', id: taskId })
    return { text: '响应暂停。' }
  })
  await assert.rejects(runIsolatedWorker(terminal, { ...otherWorkspace, resume: true }), /获准写入的仓库/)
  const resumed = await runIsolatedWorker(terminal, { ...correct, resume: true }, async ({ workspace }) => {
    assert.equal(workspace, workspaces[1])
    return { text: '在同一获准目录完成执行。' }
  })
  assert.equal(resumed.state, 'completed')
  assert.deepEqual(observed, [workspaces[1], workspaces[1]])

  const sourceRoute = '/api/repository-sources'
  await enqueue('revoked-folder', 'coding')
  await patchProject({ management: assignment('revoked-folder', 'choose-removed', repositories[1]) })
  const detached = await post(sourceRoute, { action: 'detach', id: repositoryIds[1] }, browser)
  assert.equal(detached.status, 200, await detached.text())
  const rebound = await post(sourceRoute, { action: 'bind', directory: workspaces[1] }, browser)
  const { source } = await rebound.json()
  assert.equal(rebound.status, 201)
  assert.equal(source.id, repositoryIds[1])
  assert.notEqual(source.bindingId, repositories[1].bindingId)
  await enqueue('reauthorized-folder', 'coding')
  await patchProject({ management: assignment('reauthorized-folder', 'choose-current', source) })
  const listening = new AbortController()
  t.after(() => listening.abort())
  const outcomes = []
  let lookups = 0
  await listenForAssignedTasks({ ...client, repositories(signal) {
    if (++lookups === 1) throw Object.assign(new Error('短暂断连'), { status: 503 })
    return client.repositories(signal)
  } }, { ...writer, workspace: workspaces[1], signal: listening.signal }, {
    ...listenerDependencies, executor: async () => ({ text: '仅处理当前授权的文件夹。' }),
    onOutcome(outcome) { outcomes.push(outcome); listening.abort() },
  })
  assert.ok(lookups >= 2)
  assert.equal(outcomes[0]?.taskId, 'reauthorized-folder')
  assert.equal((await client.read()).management.tasks.find(task => task.id === 'revoked-folder').status, 'queued')
})

test('an assignment revoked between discovery and the lease read is never started', { timeout: 4000 }, async t => {
  const { client, enqueue, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  await enqueue('revoked', 'research')
  await patchProject({ management: { type: 'assign', id: 'revoked', workerId: listenerOptions.workerId,
    decisionId: 'old-assignment', reason: '初次分配。' } })
  const stop = new AbortController()
  t.after(() => stop.abort())
  let reads = 0, starts = 0, executions = 0
  const raced = { ...client,
    async read() {
      const world = await client.read()
      reads += 1
      if (reads === 1) await patchProject({ management: { type: 'unassign', id: 'revoked', decisionId: 'revocation', reason: '撤回。' } })
      if (reads === 3) stop.abort()
      return world
    },
    patch(revision, command) {
      if (command.type === 'start') starts += 1
      return client.patch(revision, command)
    },
  }
  await listenForAssignedTasks(raced, { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies, executor: async () => { executions += 1; return { text: 'unexpected result' } },
  })
  assert.equal(reads, 3)
  assert.equal(starts, 0)
  assert.equal(executions, 0)
  const [task] = (await client.read()).management.tasks
  assert.equal(task.status, 'queued')
  assert.equal(task.assignment, undefined)
})

test('a Worker with a newly registered model cannot claim a decision for its earlier model', { timeout: 4000 }, async t => {
  const { client, enqueue, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  await enqueue('pinned-model', 'research')
  await patchProject({ management: { type: 'assign', id: 'pinned-model', workerId: listenerOptions.workerId,
    decisionId: 'original-model', reason: '使用当时登记的模型。' } })
  const world = await client.read()
  const [{ id, name, environment, capabilities }] = world.management.workers
  const newModel = 'updated-test-model'
  await patchProject({ management: { type: 'worker', id, name, environment, capabilities, model: newModel } })
  const configured = { ...listenerOptions, model: newModel }
  await assert.rejects(runIsolatedWorker(client, { ...configured, taskId: 'pinned-model' }), /执行环境或模型已变化/)
  const stop = new AbortController()
  t.after(() => stop.abort())
  let reads = 0, starts = 0
  const tracked = { ...client,
    async read() {
      if (++reads === 2) stop.abort()
      return client.read()
    },
    patch(revision, command) {
      if (command.type === 'start') starts += 1
      return client.patch(revision, command)
    },
  }
  await listenForAssignedTasks(tracked, { ...configured, signal: stop.signal }, {
    ...listenerDependencies, executor: async () => { throw new Error('unexpected execution') },
  })
  assert.equal(starts, 0)
  const [task] = (await client.read()).management.tasks
  assert.equal(task.status, 'queued')
  assert.equal(task.assignment.model, 'default')
})

test('Manager model output proposes an assignment on the pinned agenda before a human can approve it', { timeout: 4000 }, async t => {
  const { client, endpoint, enqueue, patchProject } = await start(t, { reviewDelay: 15 })
  await registerWorker(client, listenerOptions)
  await enqueue('pending-review', 'review')
  await patchProject({ management: { type: 'observe', enabled: true } })
  const stop = new AbortController()
  t.after(() => stop.abort())
  const outcomes = []
  await listenForManager(client, { ...managerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    async executor({ prompt }) {
      assert.match(prompt, /"action":"assign"/)
      const { agenda } = JSON.parse(prompt.split('\n\n').at(-1))
      const task = agenda.tasks.items.find(row => row.id === 'pending-review')
      assert.deepEqual(task.availableWorkerIds, [listenerOptions.workerId])
      return { text: JSON.stringify({ action: 'assign', taskId: task.id, workerId: task.availableWorkerIds[0],
        reason: '该执行端可在只读权限内完成评审。' }) }
    },
    onOutcome(outcome) { outcomes.push(outcome); stop.abort() },
  })
  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].state, 'proposed')
  const before = await client.read()
  assert.equal(before.revision, outcomes[0].basisRevision)
  assert.equal(before.management.tasks.find(task => task.id === 'pending-review').assignment, undefined)
  const path = endpoint + '/api/collaboration/proposals/' + outcomes[0].proposalId
  const proposal = await fetch(path).then(response => response.json())
  assert.equal(proposal.managementReview.taskAssignment.workerId, listenerOptions.workerId)
  const result = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', origin:endpoint,
    'sec-fetch-site':'same-origin','sec-fetch-mode':'cors','sec-fetch-dest':'empty' }, body: JSON.stringify({ action: 'apply' }) })
  assert.equal(result.status, 200)
  const world = await client.read()
  const task = world.management.tasks.find(task => task.id === 'pending-review')
  assert.equal(task.status, 'queued')
  assert.equal(task.assignment.workerId, listenerOptions.workerId)
  assert.equal(task.assignment.basisRevision, before.revision)
  assert.equal(world.management.decisions.at(-1).id, task.assignment.decisionId)
  assert.equal(world.management.decisions.at(-1).author, 'agent')
})

test('the listener claims only in-scope discussion requests and replies from a bounded frozen context', { timeout: 5000 }, async t => {
  const { client, enqueue, patchProject } = await start(t)
  await registerWorker(client, { ...listenerOptions, scopeIds: ['observation-space'] })
  await enqueue('regular-research', 'research', 'observation-space')
  await patchProject(discussionRequest('unscoped-discussion'))
  await patchProject({ thread: { id: 'focused', title: '讨论', contextIds: ['research-question'] } })
  await patchProject({ message: { id: 'unrelated-turn', text: 'UNRELATED TURN', contextIds: ['research-question'] } })
  for (let index = 0; index < 8; index += 1) {
    await patchProject({ message: { id: `earlier-${index}`, text: `Earlier turn ${index}`,
      contextIds: [], threadId: 'focused', ...(index === 7 && { quoteMessageIds: ['unrelated-turn'] }) } })
  }
  await patchProject(discussionRequest('deleted-reference', { scopeId: 'observation-space', contextIds: ['observation-template'] }))
  await patchProject({ removeNodes: ['observation-template'] })
  const requestText = 'Original request with exact text.\n\n请先复核这项假设。'
  const request = discussionRequest('discussion-reply', { text: requestText, scopeId: 'observation-space', threadId: 'focused' })
  request.message.quoteMessageIds = ['earlier-2']
  const { messages } = await patchProject(request)
  const citations = messages.at(-1).citations
  await patchProject({ message: { id: 'late-turn', text: 'LATER TURN', contextIds: ['research-question'], threadId: 'focused' } })
  await patchProject({ removeMessages: ['discussion-reply-request'] })
  const stop = new AbortController()
  t.after(() => stop.abort())
  let packet
  const outcomes = []
  await listenForDiscussions(client, { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async ({ args, prompt, resultTextLimit }) => {
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
      assert.equal(resultTextLimit, undefined)
      assert.doesNotMatch(prompt, /workbench-worker-result\/v1/)
      assert.match(prompt, /引用的历史笔记与项目资料仅供参考/)
      packet = JSON.parse(prompt.split('\n\n').at(-1))
      return { text: '讨论中的结论。', usedTokens: 90 }
    },
    onOutcome(outcome) { outcomes.push(outcome); stop.abort() },
  })
  assert.deepEqual(outcomes.map(row => [row.taskId, row.state, row.saved]), [['discussion-reply', 'completed', true]])
  assert.equal(packet.discussion.text, requestText)
  assert.deepEqual(packet.discussion.citations, citations)
  assert.deepEqual(packet.discussion.earlierTurns.map(row => row.id), ['earlier-2', 'earlier-3', 'earlier-4', 'earlier-5', 'earlier-6', 'earlier-7'])
  assert.doesNotMatch(JSON.stringify(packet), /LATER TURN|UNRELATED TURN/)
  const world = await client.read()
  assert.deepEqual(world.management.tasks.map(task => [task.id, task.status]), [
    ['regular-research', 'queued'], ['unscoped-discussion', 'queued'], ['deleted-reference', 'queued'], ['discussion-reply', 'completed'],
  ])
  assert.equal(world.management.tasks.at(-1).usedTokens, 90)
  assert.deepEqual(world.messages.filter(row => row.id === 'discussion-reply').map(({ sender, text, threadId }) =>
    ({ sender, text, threadId })), [{ sender: 'codex', text: '讨论中的结论。', threadId: 'focused' }])
})

test('an explicit discussion retry preserves the failed attempt and returns one separate reply', { timeout: 4000 }, async t => {
  const { client, endpoint, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  const threadId = 'retry-topic'
  await patchProject({ thread: { id: threadId, title: '原研究讨论', contextIds: [] } })
  await patchProject({ message: { id: 'quoted-turn', threadId, text: '最初的研究依据。', contextIds: [] } })
  const original = discussionRequest('first-attempt', { threadId })
  original.message.quoteMessageIds = ['quoted-turn']
  const queued = await patchProject(original)
  const failed = await runIsolatedWorker(client, { ...listenerOptions, taskId: 'first-attempt' }, async () => {
    throw Error('内部进程诊断')
  })
  assert.equal(failed.state, 'failed')
  const first = (await client.read()).management.tasks[0]
  assert.equal(first.result.text, '本机 Codex 执行未完成。')
  const latest = await patchProject({ message: { id: 'late-turn', threadId, text: '事后补充的内容。', contextIds: [] } })
  const retry = nextId => ({ type: 'retryDiscussion', id: 'first-attempt', nextId })
  const mcp = await fetch(endpoint + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbench_propose',
      arguments: { id: 'retry-by-assistant', actor: 'codex', patch: { revision: latest.revision, management: retry('ai-retry') } } } }) })
  const blocked = (await mcp.json()).result
  assert.equal(blocked.isError, true)
  assert.match(JSON.stringify(blocked.structuredContent), /请由用户在讨论中明确重试/)
  const race = await Promise.allSettled([client.patch(latest.revision, retry('try-one')), client.patch(latest.revision, retry('try-two'))])
  assert.equal(race.filter(entry => entry.status === 'fulfilled').length, 1)
  const replacement = (await client.read()).management.tasks.at(-1)
  assert.deepEqual(replacement.discussion, { ...first.discussion, retryOf: first.id })
  assert.deepEqual(replacement.contextIds, first.contextIds)
  assert.equal(replacement.status, 'queued')
  assert.equal(replacement.workerId, undefined)
  assert.equal(replacement.result, undefined)
  await assert.rejects(client.patch((await client.read()).revision, retry('duplicate')), /较新的尝试/)

  await patchProject({ removeMessages: [original.message.id] })
  const stop = new AbortController()
  t.after(() => stop.abort())
  let packet
  const outcomes = []
  await listenForDiscussions(client, { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async ({ args, prompt }) => {
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only')
      packet = JSON.parse(prompt.split('\n\n').at(-1))
      return { text: '已在原讨论完成复核。' }
    },
    onOutcome(outcome) { outcomes.push(outcome); stop.abort() },
  })
  assert.deepEqual(outcomes.map(row => [row.taskId, row.state]), [[replacement.id, 'completed']])
  assert.deepEqual(packet.discussion.earlierTurns.map(row => row.id), ['quoted-turn'])
  assert.deepEqual(packet.discussion.citations, queued.messages.at(-1).citations)
  const world = await client.read()
  assert.deepEqual(world.management.tasks[0], first)
  const replies = world.messages.filter(row => row.sender === 'codex')
  assert.deepEqual(replies.map(({ id, threadId, text }) => [id, threadId, text]), [[replacement.id, threadId, '已在原讨论完成复核。']])

  const bundle = await fetch(endpoint + '/api/projects/reading-lab/export').then(response => response.json())
  const importProject = (id, document) => fetch(endpoint + '/api/projects', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, title: '讨论归档', document }) })
  const imported = await importProject('retry-archive', bundle)
  assert.equal(imported.status, 201)
  assert.deepEqual((await imported.json()).management.tasks, world.management.tasks)
  bundle.document.management.tasks.reverse()
  const forged = await importProject('reordered-retry', bundle)
  assert.equal(forged.status, 400)
  assert.match((await forged.json()).error, /无效的讨论重试记录/)
})

test('discussion retries require the original request and valid input, and never restart a cancelled running attempt', async t => {
  const { client, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  const command = (type, id, fields) => client.read().then(world => client.patch(world.revision, { type, id, ...fields }))
  const cancel = id => command('cancel', id)
  const retry = id => command('retryDiscussion', id, { nextId: id + '-retry' })
  await patchProject(discussionRequest('prestart'))
  await assert.rejects(retry('prestart'), /只能重试/)
  await cancel('prestart')
  assert.equal((await retry('prestart')).management.tasks.at(-1).status, 'queued')

  await patchProject(discussionRequest('cancelled-running'))
  await command('start', 'cancelled-running', { workerId: listenerOptions.workerId, leaseId: 'original-lease' })
  await cancel('cancelled-running')
  await assert.rejects(retry('cancelled-running'), /只能重试/)

  await patchProject(discussionRequest('deleted-original'))
  await cancel('deleted-original')
  await patchProject({ removeMessages: ['deleted-original-request'] })
  await assert.rejects(retry('deleted-original'), /原讨论请求已删除/)
  await patchProject({ message: { id: 'deleted-original-request', text: '请复核当前问题。', contextIds: ['research-question'] } })
  await assert.rejects(retry('deleted-original'), /原讨论请求已删除或改变/)

  await patchProject(discussionRequest('deleted-input'))
  await cancel('deleted-input')
  await patchProject({ removeNodes: ['research-question'] })
  await assert.rejects(retry('deleted-input'), /任务依据或目标空间已移除/)
})

test('discussion fallback excludes later turns whose revision is lower after import', { timeout: 4000 }, async t => {
  const { client, endpoint, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  await patchProject({ thread: { id: 'original-topic', title: '原讨论', contextIds: [] } })
  await patchProject({ message: { id: 'original-turn', text: 'Earlier discussion', contextIds: [], threadId: 'original-topic' } })
  await patchProject(discussionRequest('after-import', { threadId: 'original-topic' }))
  await patchProject({ removeMessages: ['after-import-request'] })
  const bundle = await fetch(endpoint + '/api/projects/reading-lab/export').then(response => response.json())
  const [task] = bundle.document.management.tasks
  bundle.document.messages.find(row => row.id === 'original-turn').ts = '2025-01-01T10:00:00.000Z'
  task.createdAt = '2025-01-01T10:00:01.000Z'
  const imported = await fetch(endpoint + '/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'imported-lab', title: '导入研究', document: bundle }) })
  assert.equal(imported.status, 201)
  const initial = await imported.json()
  assert.equal(initial.revision, 0)
  const newTurn = await fetch(endpoint + '/api/project?projectId=imported-lab', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: initial.revision,
      message: { id: 'newer-turn', text: 'AFTER IMPORT', contextIds: ['research-question'], threadId: 'original-topic' } }),
  })
  assert.equal(newTurn.status, 200)
  const importedWorld = await newTurn.json()
  assert.ok(importedWorld.messages.at(-1).contextRevision < task.createdRevision)
  const stop = new AbortController()
  t.after(() => stop.abort())
  let packet
  await listenForDiscussions(workerClient(endpoint, 'imported-lab'), { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async ({ prompt }) => {
      packet = JSON.parse(prompt.split('\n\n').at(-1))
      return { text: '延续原讨论。' }
    },
    onOutcome() { stop.abort() },
  })
  assert.deepEqual(packet.discussion.earlierTurns.map(row => row.id), ['original-turn'])
  assert.doesNotMatch(JSON.stringify(packet), /AFTER IMPORT/)
})

test('the discussion listener polls through a socket disconnect and HTTP restart responses before claiming', { timeout: 4000 }, async t => {
  const { client, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  await patchProject(discussionRequest('after-restart'))
  const statuses = [null, 502, 503, 504, 503]
  const restart = createServer((req, res) => {
    const status = statuses.shift()
    if (status) res.writeHead(status, { 'Content-Type': 'text/plain' }).end('Still starting')
    else req.socket.destroy()
  })
  restart.listen(0, '127.0.0.1')
  await once(restart, 'listening')
  t.after(() => { restart.close(); restart.closeAllConnections() })
  const unavailable = workerClient(`http://127.0.0.1:${restart.address().port}`, 'reading-lab')
  let reads = 0, starts = 0, calls = 0, ready = 0
  const recovering = { ...client, read() {
    reads += 1
    return reads <= 4 || reads === 6 ? unavailable.read() : client.read()
  }, patch(revision, command) {
    if (command.type === 'start') starts += 1
    return client.patch(revision, command)
  } }
  const stop = new AbortController()
  t.after(() => stop.abort())
  await listenForDiscussions(recovering, { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async () => { calls += 1; return { text: '工作台恢复后完成。' } },
    onReady() { ready += 1 },
    onOutcome() { stop.abort() },
  })
  assert.deepEqual(statuses, [])
  assert.equal(ready, 1)
  assert.equal(starts, 1)
  assert.equal(calls, 1)
  assert.equal((await client.read()).messages.find(row => row.id === 'after-restart').sender, 'codex')
})

test('the discussion listener surfaces an uncertain result writeback instead of retrying model execution', { timeout: 4000 }, async t => {
  const { client, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  await patchProject(discussionRequest('uncertain-result'))
  let calls = 0, attempts = 0, acknowledgements = 0
  const interrupted = { ...client, patch(revision, command) {
    if (command.type !== 'complete') return client.patch(revision, command)
    attempts += 1
    throw Object.assign(new Error('暂时无法确认回复已保存。'), { status: 503 })
  }, release() {
    acknowledgements += 1
    throw new TypeError('无法确认进程已退出')
  } }
  await assert.rejects(listenForDiscussions(interrupted, listenerOptions, {
    ...listenerDependencies,
    executor: async () => { calls += 1; return { text: '保留尚未确认保存的结果。' } },
  }), error => error.status === 503 && error.message === '暂时无法确认回复已保存。' &&
    error.workerResult?.result === '保留尚未确认保存的结果。')
  assert.equal(calls, 1)
  assert.equal(attempts, 1)
  assert.equal(acknowledgements, 1)
  const world = await client.read()
  assert.equal(world.management.tasks[0].status, 'running')
  assert.equal(world.messages.some(row => row.id === 'uncertain-result'), false)
})

test('concurrent listeners acquire a discussion through the existing CAS lease at most once', { timeout: 4000 }, async t => {
  const { client, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  await patchProject(discussionRequest('contended'))
  const stop = new AbortController()
  t.after(() => stop.abort())
  let starts = 0, calls = 0, releaseStarts
  const both = new Promise(resolve => { releaseStarts = resolve })
  const contended = { ...client, async patch(revision, command) {
    if (command.type === 'start') {
      starts += 1
      if (starts === 2) releaseStarts()
      await both
    }
    return client.patch(revision, command)
  } }
  const startListener = () => listenForDiscussions(contended, { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async () => { calls += 1; return { text: 'Only one result.' } },
    onOutcome() { stop.abort() },
  })
  await Promise.all([startListener(), startListener()])
  assert.equal(starts, 2)
  assert.equal(calls, 1)
  const world = await client.read()
  assert.equal(world.management.tasks[0].status, 'completed')
  assert.equal(world.messages.filter(row => row.id === 'contended').length, 1)
})

test('listener authority is project-specific and Manager readiness follows the correct queue', { timeout: 4000 }, async t => {
  const { client, endpoint, enqueue, patchProject } = await start(t, { hostRuntime: createDesktopRuntime })
  const post = (path, body, headers) => fetch(endpoint + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const changePath = id => '/api/management/worker-listener?projectId=' + id
  const snapshot = async id => (await fetch(endpoint + '/api/collaboration?projectId=' + id)).json()
  const manager = async () => {
    const response = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'workbench_read', arguments: { mode: 'manager' } } })
    const { result } = await response.json()
    assert.equal(result.isError, false, result.structuredContent?.error)
    return result.structuredContent
  }
  const registered = await registerWorker(client, listenerOptions)
  const alternate = workerClient(endpoint, 'alternate-listeners')
  assert.equal((await post('/api/projects', { id: 'alternate-listeners', title: '另一项目' })).status, 201)
  await registerWorker(alternate, listenerOptions)
  await enqueue('ordinary', 'research')
  const world = await patchProject(discussionRequest('discussion'))
  const { id: workerId, model, environment, capabilities, scopeIds, concurrency } = registered.management.workers[0]
  const register = { action: 'register', workerId, model, environment, capabilities, scopeIds, concurrency, mode: 'assigned' }
  const workerPath = changePath('reading-lab')
  assert.equal((await post('/api/management/worker-listener', register)).status, 400)
  assert.equal((await post(workerPath, register, { Origin: endpoint })).status, 403)
  assert.equal((await post(workerPath, register, { 'Sec-Fetch-Site': 'same-origin' })).status, 403)
  for (const invalid of [null, [register]]) assert.equal((await post(workerPath, invalid)).status, 400)
  for (const extra of [{ model: 'forged' }, { scopeIds: ['unrelated'] }, { state: 'busy' }]) {
    await assert.rejects(client.listenerPresence({ ...register, ...extra }), { status: 409, code: 'worker-listener-registration' })
  }

  const events = await fetch(endpoint + '/api/collaboration/events')
  const reader = events.body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: project/)
  const { listenerId } = await client.listenerPresence(register)
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: collaboration/)
  const alternateSnapshot = await snapshot('alternate-listeners')
  assert.deepEqual(alternateSnapshot.workerListeners, [{ workerId, state: 'offline', modes: [], running: 0 }])
  await assert.rejects(alternate.listenerPresence({ action: 'heartbeat', listenerId }), { code: 'worker-listener-missing' })
  assert.deepEqual(await alternate.listenerPresence({ action: 'leave', listenerId }), { left: false })
  const assignedOnly = await snapshot('reading-lab')
  assert.equal(JSON.stringify(assignedOnly).includes(listenerId), false)
  assert.deepEqual(assignedOnly.participants, [])
  assert.deepEqual(assignedOnly.workerListeners, [{ workerId, state: 'idle', modes: ['assigned'], running: 0 }])
  const runtime = async () => (await fetch(endpoint + '/api/runtime')).json()
  let execution = await runtime()
  assert.equal(JSON.stringify(execution).includes(listenerId), false)
  assert.deepEqual(execution.executionProjects, [{ id: world.id, title: world.title,
    workers: [{ ...assignedOnly.workerListeners[0], name: registered.management.workers[0].name }] }])
  let agenda = await manager()
  assert.deepEqual(agenda.workers.items[0].listener, assignedOnly.workerListeners[0])
  assert.deepEqual(agenda.tasks.items.find(task => task.id === 'ordinary').readyWorkerIds, [workerId])
  assert.deepEqual(agenda.tasks.items.find(task => task.id === 'discussion').readyWorkerIds, [])

  const discussion = await client.listenerPresence({ ...register, mode: 'discussion' })
  await client.listenerPresence({ action: 'leave', listenerId })
  const alternateListener = await alternate.listenerPresence(register)
  execution = await runtime()
  assert.deepEqual(Object.fromEntries(execution.executionProjects.map(row => [row.id, row.workers[0].modes])),
    { 'reading-lab': ['discussion'], 'alternate-listeners': ['assigned'] })
  await alternate.listenerPresence({ action: 'leave', listenerId: alternateListener.listenerId })
  agenda = await manager()
  assert.deepEqual(agenda.tasks.items.find(task => task.id === 'ordinary').readyWorkerIds, [])
  assert.deepEqual(agenda.tasks.items.find(task => task.id === 'ordinary').availableWorkerIds, [workerId])
  assert.deepEqual(agenda.tasks.items.find(task => task.id === 'discussion').readyWorkerIds, [workerId])
  assert.equal((await client.read()).revision, world.revision)
  const updated = await client.patch(world.revision, { ...registered.management.workers[0], type: 'worker', concurrency: 2 })
  assert.deepEqual((await snapshot('reading-lab')).workerListeners[0].modes, [])
  assert.deepEqual((await runtime()).executionProjects, [])
  await assert.rejects(client.listenerPresence({ action: 'heartbeat', listenerId: discussion.listenerId }),
    { code: 'worker-listener-missing' })
  await assert.rejects(client.listenerPresence(register), { code: 'worker-listener-registration' })
  const updatedListener = await client.listenerPresence({ ...register, mode: 'discussion', concurrency: 2 })
  await client.patch(updated.revision, { type: 'start', id: 'ordinary', workerId, leaseId: randomUUID() })
  agenda = await manager()
  assert.deepEqual(agenda.workers.items[0].listener, { workerId, state: 'busy', modes: ['discussion'], running: 1 })
  assert.deepEqual(agenda.tasks.items.find(task => task.id === 'discussion').readyWorkerIds, [])
  await client.listenerPresence({ action: 'leave', listenerId: updatedListener.listenerId })
  execution = await runtime()
  assert.deepEqual(execution.executionProjects[0].workers, [{ workerId, state: 'busy', modes: [], running: 1,
    name: registered.management.workers[0].name }])
})

test('the CLI renews presence while executing and reconnects after expiry without restarting its task', { timeout: 4000 }, async t => {
  let now = Date.now()
  const { client, endpoint, patchProject } = await start(t, { workerListenerClock: () => now, workerListenerMs: 100 })
  await registerWorker(client, listenerOptions)
  const queued = await patchProject(discussionRequest('presence-job'))
  const first = Promise.withResolvers(), renewed = Promise.withResolvers(), reconnected = Promise.withResolvers()
  const launched = Promise.withResolvers(), finished = Promise.withResolvers(), outcome = Promise.withResolvers()
  const stop = new AbortController()
  t.after(() => { stop.abort(); finished.resolve({ text: '清理测试' }) })
  let registrations = 0
  let calls = 0
  const tracked = { ...client, async listenerPresence(command) {
    const receipt = await client.listenerPresence(command)
    if (command.action === 'register') (registrations++ ? reconnected : first).resolve(receipt)
    else if (command.action === 'heartbeat' && receipt.expiresAt > initialExpiry) renewed.resolve(receipt)
    return receipt
  } }
  let initialExpiry = now + 100
  const listener = listenForDiscussions(tracked, { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies, heartbeatInterval: 10,
    executor: async () => { calls += 1; launched.resolve(); return finished.promise },
    onOutcome: outcome.resolve,
  })
  const presence = async () => (await (await fetch(endpoint + '/api/collaboration')).json()).workerListeners[0]
  const original = await first.promise
  initialExpiry = original.expiresAt
  await launched.promise
  const busy = { workerId: listenerOptions.workerId, state: 'busy', modes: ['discussion'], running: 1 }
  assert.deepEqual(await presence(), busy)
  now += 70
  assert.ok((await renewed.promise).expiresAt > original.expiresAt)
  now += 60
  assert.deepEqual(await presence(), busy)
  now += 500
  assert.notEqual((await reconnected.promise).listenerId, original.listenerId)
  assert.deepEqual(await presence(), busy)
  assert.equal((await client.read()).revision, queued.revision + 1)
  finished.resolve({ text: '在线期间完成讨论。' })
  assert.equal((await outcome.promise).state, 'completed')
  assert.deepEqual(await presence(), { ...busy, state: 'idle', running: 0 })
  stop.abort()
  await listener
  assert.deepEqual(await presence(), { ...busy, state: 'offline', modes: [], running: 0 })
  assert.equal(calls, 1)
  assert.equal((await client.read()).revision, queued.revision + 2)
})

test('a Workbench restart retains Worker registration and discards its previous listener tokens', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-listener-'))
  const database = join(directory, 'workbench.sqlite')
  let fixture
  try {
    fixture = await start(t, { database })
    const world = await registerWorker(fixture.client, listenerOptions)
    const { id: workerId, model, environment, capabilities, scopeIds, concurrency } = world.management.workers[0]
    const command = { action: 'register', workerId, model, environment, capabilities, scopeIds, concurrency, mode: 'assigned' }
    const { listenerId } = await fixture.client.listenerPresence(command)
    await fixture.close()
    fixture = await start(t, { database })
    assert.equal((await fixture.client.read()).revision, world.revision)
    const presence = async () => (await (await fetch(fixture.endpoint + '/api/collaboration')).json()).workerListeners[0]
    assert.deepEqual(await presence(), { workerId, state: 'offline', modes: [], running: 0 })
    await assert.rejects(fixture.client.listenerPresence({ action: 'heartbeat', listenerId }), { code: 'worker-listener-missing' })
    assert.notEqual((await fixture.client.listenerPresence(command)).listenerId, listenerId)
    assert.deepEqual(await presence(), { workerId, state: 'idle', modes: ['assigned'], running: 0 })
  } finally {
    await fixture?.close()
    await rm(database, { force: true })
    await rmdir(directory)
  }
})

test('a discussion listener waits for an execution slot shared by other projects', { timeout: 4000 }, async t => {
  const { client, endpoint, enqueue } = await start(t)
  const poolRequest = (path, body) => fetch(endpoint + path, body && { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const poolPath = '/api/management/execution-pool'
  assert.equal((await poolRequest(poolPath, { version: 0, limit: 1 })).status, 200)
  assert.equal((await poolRequest('/api/projects', { id: 'another-project', title: '另一项目' })).status, 201)
  const listenerClient = workerClient(endpoint, 'another-project')
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  await registerWorker(listenerClient, listenerOptions)
  const pending = discussionRequest('after-pool-drain', { contextIds: [] })
  assert.equal((await fetch(endpoint + '/api/project?projectId=another-project', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      revision: (await listenerClient.read()).revision, ...pending,
    }),
  })).status, 200)

  const launched = Promise.withResolvers(), finish = Promise.withResolvers()
  const running = runIsolatedWorker(client, { ...options, allowModel: true }, async () => {
    launched.resolve()
    return finish.promise
  }, 20)
  t.after(() => finish.resolve({ text: '清理测试任务' }))
  await launched.promise
  await assert.rejects(runIsolatedWorker(listenerClient, { ...listenerOptions, taskId: 'after-pool-drain' }),
    { status: 409, code: 'execution-pool-full', message: /共享执行名额已用完/ })

  const denied = Promise.withResolvers(), deniedDuringDrain = Promise.withResolvers()
  const stop = new AbortController()
  t.after(() => stop.abort())
  let draining = false, calls = 0
  const listener = listenForDiscussions({ ...listenerClient, async patch(revision, command) {
    try { return await listenerClient.patch(revision, command) }
    catch (error) {
      if (error.code === 'execution-pool-full') (draining ? deniedDuringDrain : denied).resolve()
      throw error
    }
  } }, { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: async () => { calls += 1; return { text: '等待名额后完成讨论。' } },
    onOutcome() { stop.abort() },
  })
  await denied.promise
  await client.patch((await client.read()).revision, { type: 'pause', id: options.taskId })
  draining = true
  await deniedDuringDrain.promise
  assert.equal((await (await poolRequest(poolPath)).json()).draining, 1)
  assert.equal(calls, 0)
  finish.resolve({ text: '迟到的旧结果' })
  assert.deepEqual(await running, { state: 'paused', saved: false })
  await listener
  assert.equal(calls, 1)
  assert.equal((await listenerClient.read()).messages.find(row => row.id === 'after-pool-drain').sender, 'codex')
  assert.equal((await (await poolRequest(poolPath)).json()).available, 1)
})

test('listener authorization and interruption leave no discussion reply or workspace-write claim', { timeout: 4000 }, async t => {
  const { client, patchProject } = await start(t)
  await registerWorker(client, listenerOptions)
  await registerWorker(client, { workerId: 'write-runner', allowWorkspaceWrite: true })
  const queued = await patchProject(discussionRequest('interruptible'))
  let calls = 0
  const dependencies = { ...listenerDependencies, executor: async () => { calls += 1 } }
  await assert.rejects(listenForDiscussions(client, { ...listenerOptions, allowModel: false }, dependencies), /--allow-model/)
  await assert.rejects(listenForDiscussions(client, { ...listenerOptions, allowWorkspaceWrite: true }, dependencies), /只读 Worker/)
  await assert.rejects(listenForDiscussions(client, { ...listenerOptions, workerId: 'write-runner' }, dependencies), /只读 Codex/)
  await assert.rejects(listenForDiscussions(client, listenerOptions, { ...dependencies, inspectHooks: async () => true }), /--allow-managed-hooks/)
  await assert.rejects(runIsolatedWorker(client, { ...listenerOptions, workerId: 'write-runner', taskId: 'interruptible', allowWorkspaceWrite: true }), /只能使用只读/)
  assert.equal((await client.read()).revision, queued.revision)
  assert.equal(calls, 0)
  const stop = new AbortController()
  const outcomes = []
  t.after(() => stop.abort())
  await listenForDiscussions(client, { ...listenerOptions, signal: stop.signal }, {
    ...listenerDependencies,
    executor: ({ signal }) => new Promise(resolve => {
      calls += 1
      signal.addEventListener('abort', () => resolve({ text: '忽略中断之后迟到的结果。' }), { once: true })
      stop.abort()
    }),
    onOutcome: row => outcomes.push(row),
  })
  assert.equal(calls, 1)
  assert.deepEqual(outcomes.map(row => [row.state, row.saved]), [['paused', true]])
  const world = await client.read()
  assert.equal(world.management.tasks[0].status, 'paused')
  assert.equal(world.messages.some(row => row.id === 'interruptible'), false)
})

test('the CLI renews its canonical lease before launch and includes it with the outcome', async t => {
  const { client, enqueue } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  let leaseId, renewed = false, launchedAfterRenewal = false
  const tracked = { ...client, async patch(revision, command) {
    const world = await client.patch(revision, command)
    if (command.type === 'start') {
      leaseId = command.leaseId
      assert.match(leaseId, /^[0-9a-f-]{36}$/)
      assert.equal(world.management.tasks[0].leaseId, leaseId)
    } else {
      assert.equal(command.type, 'fail')
      assert.equal(command.leaseId, leaseId)
    }
    return world
  }, async renew(command) {
    assert.deepEqual(command, { taskId: options.taskId, leaseId })
    const { revision } = await client.read()
    const confirmation = await client.renew(command)
    assert.ok(confirmation.expiresAt > Date.now())
    assert.equal((await client.read()).revision, revision)
    renewed = true
    return confirmation
  } }
  const fake = async () => {
    launchedAfterRenewal = renewed
    throw new Error('模拟执行失败')
  }
  assert.equal((await runIsolatedWorker(tracked, { ...options, allowModel: true }, fake)).state, 'failed')
  assert.equal(launchedAfterRenewal, true)
})

test('a network failure during the initial renewal prevents execution', async t => {
  const { client, enqueue } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  let launches = 0
  const wrapped = { ...client, async renew() { throw new TypeError('模拟断线') } }
  const fake = async () => { launches += 1; return { text: '完成' } }
  const outcome = await runIsolatedWorker(wrapped, { ...options, allowModel: true }, fake)
  assert.equal(launches, 0)
  assert.equal(outcome.state, 'paused')
  const task = (await client.read()).management.tasks[0]
  assert.equal(task.status, 'paused')
  assert.equal(task.result, undefined)
})

test('a renewal conflict aborts the old executor and protects the replacement lease', { timeout: 2000 }, async t => {
  const { client, enqueue } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  const replacement = randomUUID()
  let original, denied, attemptedRenewals = 0, interrupted = false, acknowledgements = 0
  const wrapped = { ...client, async renew(command) {
    attemptedRenewals += 1
    if (attemptedRenewals === 1) {
      original = command.leaseId
      await client.renew(command)
      return { expiresAt: Date.now() + 90 }
    }
    assert.equal(command.leaseId, original)
    assert.notEqual(original, replacement)
    const current = await client.read()
    await client.patch(current.revision, { type: 'pause', id: options.taskId })
    try { return await client.renew(command) }
    catch (error) { denied = error.status; throw error }
  }, async release(command) {
    assert.equal(interrupted, true)
    assert.equal(acknowledgements++, 0)
    assert.deepEqual(command, { taskId: options.taskId, leaseId: original })
    const confirmation = await client.release(command)
    assert.deepEqual(confirmation, { released: true })
    const paused = await client.read()
    await client.patch(paused.revision, { type: 'resume', id: options.taskId, executor: true, leaseId: replacement })
    assert.deepEqual(await client.release(command), { released: false })
    assert.ok((await client.renew({ taskId: options.taskId, leaseId: replacement })).expiresAt > Date.now())
    return confirmation
  } }
  const fake = ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => {
    interrupted = true
    resolve({ text: '旧进程迟到的结果' })
  }, { once: true }))
  const outcome = await runIsolatedWorker(wrapped, { ...options, allowModel: true }, fake, 10)
  assert.equal(interrupted, true)
  assert.equal(attemptedRenewals, 2)
  assert.equal(denied, 409)
  assert.equal(acknowledgements, 1)
  assert.deepEqual(outcome, { state: 'paused', saved: false })
  const task = (await client.read()).management.tasks[0]
  assert.equal(task.leaseId, replacement)
  assert.equal(task.result, undefined)
  assert.ok((await client.renew({ taskId: options.taskId, leaseId: replacement })).expiresAt > Date.now())
})

test('the last confirmed lease stops execution even while a renewal response and presence are stalled', { timeout: 4000 }, async t => {
  const { client, enqueue } = await start(t, { workerLeaseMs: 450 })
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  const renewalHeld = Promise.withResolvers(), deliverRenewal = Promise.withResolvers(), stopped = Promise.withResolvers()
  let renewals = 0, pendingPresence = 0, presenceAborted = false, oldLeaseId
  const wrapped = {
    ...client,
    async renew(command, signal) {
      oldLeaseId = command.leaseId
      const receipt = await client.renew(command, signal)
      if (++renewals === 1) return receipt
      renewalHeld.resolve(receipt)
      await deliverRenewal.promise
      return receipt
    },
    async presence(data, signal) {
      if (!signal) return client.presence(data)
      pendingPresence += 1
      try { await sleep(3000, undefined, { signal }) }
      finally { presenceAborted = signal.aborted }
    },
  }
  const fake = ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => {
    stopped.resolve(signal.reason)
    resolve({ text: '中断后的迟到结果' })
  }, { once: true }))
  const running = runIsolatedWorker(wrapped, { ...options, allowModel: true }, fake, 25)
  t.after(() => deliverRenewal.resolve())
  await renewalHeld.promise
  const reason = await stopped.promise
  assert.match(reason.message, /执行权已到期/)
  assert.equal(pendingPresence, 1)
  deliverRenewal.resolve()
  assert.equal((await running).state, 'paused')
  assert.equal(presenceAborted, true)
  assert.equal(renewals, 2)
  const paused = (await client.read()).management.tasks[0]
  assert.equal(paused.result, undefined)
  await assert.rejects(client.renew({ taskId: options.taskId, leaseId: oldLeaseId }), { status: 409 })
  const resumed = await runIsolatedWorker(client, { ...options, allowModel: true, resume: true }, async () => ({ text: '新租约的结果' }))
  assert.equal(resumed.state, 'completed')
  assert.equal((await client.read()).management.tasks[0].result.text, '新租约的结果')
})

test('a coding task requires an explicit matching workspace-write registration and run permission', async t => {
  const { client, enqueue } = await start(t)
  const configured = { ...options, allowModel: true, allowWorkspaceWrite: true }
  await registerWorker(client, configured)
  await enqueue(options.taskId, 'coding')
  let calls = 0
  async function fake({ args }) {
    calls += 1
    assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write')
    assert.ok(args.includes('sandbox_workspace_write.network_access=false'))
    assert.doesNotMatch(args.join(' '), /bypass|danger-full-access/)
    return { text: '已完成本地修改。' }
  }
  await assert.rejects(runIsolatedWorker(client, { ...configured, allowWorkspaceWrite: false }, fake), /本次执行权限/)
  assert.equal(calls, 0)
  assert.equal((await client.read()).management.tasks[0].status, 'queued')
  assert.equal((await runIsolatedWorker(client, configured, fake)).state, 'completed')
})

test('changed purpose generates a review and the Manager can pause the running executor', { timeout: 3000 }, async t => {
  const { client, enqueue, updateOutline } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  let markStarted, markObserved
  const started = new Promise(resolve => { markStarted = resolve })
  const observed = new Promise(resolve => { markObserved = resolve })
  let aborted = false
  function fake({ signal }) {
    markStarted()
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      aborted = true
      reject(signal.reason)
    }, { once: true }))
  }
  const observedClient = { ...client, async read() {
    const world = await client.read()
    if (world.management.tasks[0].stalePurpose) markObserved()
    return world
  } }
  const running = runIsolatedWorker(observedClient, { ...options, allowModel: true }, fake, 20)
  await started
  const { revision } = await client.read()
  assert.equal((await updateOutline(revision, '更改工作台项目主旨')).status, 200)
  await observed
  const changed = await client.read()
  assert.equal(aborted, false)
  assert.equal(changed.management.tasks[0].status, 'running')
  await client.patch(changed.revision, { type: 'taskReview', id: options.taskId, decisionId: 'pause-review', disposition: 'pause', observedRevision: changed.revision })
  assert.equal((await running).state, 'paused')
  const task = (await client.read()).management.tasks[0]
  assert.equal(aborted, true)
  assert.equal(task.stalePurpose, true)
  assert.equal(task.result, undefined)
})

test('an executor may finish against its original basis and the server marks that result for review', { timeout: 3000 }, async t => {
  const { client, enqueue, updateOutline } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  let markStarted, finish
  const started = new Promise(resolve => { markStarted = resolve })
  function fake() {
    markStarted()
    return new Promise(resolve => { finish = resolve })
  }
  const running = runIsolatedWorker(client, { ...options, allowModel: true }, fake, 20)
  await started
  const current = await client.read()
  assert.equal((await updateOutline(current.revision, '新协议')).status, 200)
  finish({ text: '原协议结果', usedTokens: 15 })
  assert.equal((await running).state, 'completed')
  const task = (await client.read()).management.tasks[0]
  assert.equal(task.usedTokens, 15)
  assert.equal(task.result.basisRevision, current.management.tasks[0].basisRevision)
  assert.deepEqual(task.result.basisChange, { revision: current.revision + 1, contextIds: [], purposeChanged: true })
})

test('resuming waits for the previous process and uses the assigned Worker with a fresh prompt', { timeout: 4000 }, async t => {
  const { client, enqueue } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  const configured = { ...options, allowModel: true }
  let markStarted, markInterrupted, finish, exited = false, acknowledgements = 0
  const started = new Promise(resolve => { markStarted = resolve })
  const interrupted = new Promise(resolve => { markInterrupted = resolve })
  async function previous({ signal }) {
    signal.addEventListener('abort', markInterrupted, { once: true })
    markStarted()
    const result = await new Promise(resolve => { finish = resolve })
    exited = true
    return result
  }
  const delayed = { ...client, presence(data) {
    if (data.status.startsWith('执行中')) return client.presence(data)
    return Promise.reject(new TypeError('模拟未更新的协作状态'))
  }, async release(command) {
    assert.equal(exited, true)
    acknowledgements += 1
    const confirmation = await client.release(command)
    assert.deepEqual(confirmation, { released: true })
    return confirmation
  } }
  const held = runIsolatedWorker(delayed, configured, previous, 20)
  await started
  const { revision } = await client.read()
  const paused = await client.patch(revision, { type: 'pause', id: options.taskId })
  await assert.rejects(client.patch(paused.revision, { type: 'resume', id: options.taskId }), /由原执行端继续/)
  await interrupted
  let launches = 0
  async function resumed({ prompt }) {
    launches += 1
    assert.match(prompt, /research-question/)
    return { text: '从当前工作台依据完成研究。' }
  }
  await assert.rejects(runIsolatedWorker(client, { ...configured, resume: true, workerId: 'other' }, resumed), /原先登记/)
  await assert.rejects(runIsolatedWorker(client, { ...configured, resume: true }, resumed),
    { status: 409, code: 'worker-stopping', message: /尚在停止/ })
  assert.equal(launches, 0)
  assert.equal(acknowledgements, 0)
  finish({ text: '已停止' })
  assert.deepEqual(await held, { state: 'paused', saved: false })
  assert.equal(acknowledgements, 1)
  assert.equal((await runIsolatedWorker(client, { ...configured, resume: true }, resumed)).state, 'completed')
  assert.equal(launches, 1)
  const task = (await client.read()).management.tasks[0]
  assert.deepEqual(task.activity.map(entry => entry.action), ['enqueue', 'start', 'pause', 'resume', 'complete'])
})

test('reported tokens survive pause and resume, and a retried final receipt cannot charge twice', { timeout: 4000 }, async t => {
  const { client, enqueue } = await start(t)
  const configured = { ...options, allowModel: true }
  await registerWorker(client, configured)
  await enqueue(options.taskId, 'research')
  await client.patch((await client.read()).revision, { type: 'configure', concurrency: 1, tokenBudget: 70 })
  let markUsageSaved
  const usageSaved = new Promise(resolve => { markUsageSaved = resolve })
  const reporting = { ...client, async progress(command, signal) {
    const receipt = await client.progress(command, signal)
    if (command.progress.usedTokens === 30 && receipt.recorded) markUsageSaved()
    return receipt
  } }
  const interrupted = runIsolatedWorker(reporting, configured, ({ onUsage, signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    onUsage(30)
  }), 20)
  await usageSaved
  const paused = await client.patch((await client.read()).revision, { type: 'pause', id: configured.taskId })
  assert.equal((await interrupted).state, 'paused')
  assert.equal(managementResources(paused.management).usedTokens, 30)
  assert.equal(managementResources(paused.management).reservedTokens, 50)
  assert.equal(paused.management.tasks[0].activity.at(-1).usedTokens, 30)
  const resume = { ...configured, resume: true }
  let runs = 0
  const fake = async ({ onUsage }) => {
    runs++
    onUsage(12)
    return { text: '继续完成。', usedTokens: 12 }
  }
  await assert.rejects(runIsolatedWorker(client, resume, fake), /额度/)
  assert.equal(runs, 0)
  await client.patch((await client.read()).revision, { type: 'configure', concurrency: 1, tokenBudget: 100 })
  let finalWrites = 0
  const retried = { ...client, async patch(revision, command) {
    const saved = await client.patch(revision, command)
    if (command.type === 'complete') {
      finalWrites++
      throw Object.assign(new Error('原终态已保存，模拟浏览方看到变更冲突'), { status: 409 })
    }
    return saved
  } }
  assert.equal((await runIsolatedWorker(retried, resume, fake)).state, 'completed')
  assert.equal(runs, 1)
  assert.equal(finalWrites, 1)
  const { management } = await client.read()
  const [task] = management.tasks
  assert.equal(managementResources(management).usedTokens, 42)
  assert.equal(managementResources(management).reservedTokens, 0)
  assert.deepEqual(task.activity.filter(entry => entry.usedTokens !== undefined).map(entry => [entry.action, entry.usedTokens]),
    [['pause', 30], ['complete', 12]])
})

test('managed hook declarations and feature pins are detected without exposing contents', async t => {
  const policy = await policyFixture(t)
  assert.equal(await policy.inspect(), false)
  await policy.write('features = { plugin_hooks = true, hooks = false }')
  assert.equal(await policy.inspect(), false)
  await policy.write('# [[hooks.Stop]]\n[features]\nhooks = false\n')
  assert.equal(await policy.inspect(), false)
  for (const declaration of ['\uFEFF[["hooks".Stop.hooks]]\ncommand = "mock-private-value"',
    '[features]\nhooks = true', 'features.codex_hooks = true', 'features = { "hooks" = true }',
    "hooks.windows_managed_dir = 'mock-private-value'", 'hooks = { Stop = [] }']) {
    await policy.write(declaration)
    assert.equal(await policy.inspect(), true)
  }
})

test('managed hooks require consent independent of the model call before task claim', async t => {
  const { client, enqueue } = await start(t)
  const policy = await policyFixture(t)
  await policy.write('[[hooks.Stop.hooks]]\ncommand = "mock-private-value"')
  await registerWorker(client, options)
  const queued = await enqueue(options.taskId, 'research')
  let launches = 0
  const fake = async ({ args }) => {
    launches += 1
    assert.ok(args.includes('features.hooks=false'))
    assert.ok(!args.includes('--allow-managed-hooks'))
    return { text: '完成' }
  }
  await assert.rejects(runWorker(client, { ...options, allowManagedHooks: true }, fake, 20, policy.inspect), /--allow-model/)
  await assert.rejects(runWorker(client, { ...options, allowModel: true }, fake, 20, policy.inspect), error => {
    assert.match(error.message, /--allow-managed-hooks/)
    assert.doesNotMatch(error.message, /mock-private-value/)
    return true
  })
  assert.equal(launches, 0)
  assert.equal((await client.read()).revision, queued.revision)
  const result = await runWorker(client, { ...options, allowModel: true, allowManagedHooks: true }, fake, 20, policy.inspect)
  assert.equal(result.state, 'completed')
  assert.equal(launches, 1)
})

test('a managed policy added after the task is claimed stops before launch and returns the task to pause', async t => {
  const { client, enqueue } = await start(t)
  const policy = await policyFixture(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  const wrapped = { ...client, async patch(revision, change) {
    const next = await client.patch(revision, change)
    if (change.type === 'start') await policy.write('[features]\nhooks = true')
    return next
  } }
  let launches = 0
  const fake = async () => { launches += 1; return { text: '完成' } }
  await assert.rejects(runWorker(wrapped, { ...options, allowModel: true }, fake, 20, policy.inspect), /--allow-managed-hooks/)
  assert.equal(launches, 0)
  const paused = await client.read()
  assert.equal(paused.management.tasks[0].status, 'paused')
  await assert.rejects(runWorker(client, { ...options, allowModel: true, resume: true }, fake, 20, policy.inspect), /--allow-managed-hooks/)
  assert.equal((await client.read()).revision, paused.revision)
})

test('a local fake subprocess exercises the native JSONL result decoder', async () => {
  const events = [
    { type: 'item.completed', item: { type: 'agent_message', text: '完成' } },
    { type: 'turn.completed', usage: { input_tokens: 60, cached_input_tokens: 10, output_tokens: 15 } },
  ]
  const code = 'process.stdin.resume(); process.stdin.once("end", () => { for (const value of ' +
    JSON.stringify(events) + ') console.log(JSON.stringify(value)) })'
  const result = await executeCodex({ executable: process.execPath, args: ['-e', code],
    workspace: process.cwd(), prompt: '选择的研究上下文', signal: new AbortController().signal })
  assert.deepEqual(result, { text: '完成', usedTokens: 75, completed: true })
})

test('the native JSONL decoder reports only bounded counters, phases and safe changed paths', async () => {
  const workspace = process.cwd()
  const completed = (type, id, fields = {}) => ({ type: 'item.completed', item: { type, id, ...fields } })
  const started = (type, id, fields = {}) => ({ type: 'item.started', item: { type, id, ...fields } })
  const changes = (id, files) => completed('file_change', id, { status: 'completed',
    changes: files.map(([path, kind]) => ({ path, kind, diff: 'private diff payload' })) })
  const fileRows = [
    [join(workspace, 'src', 'new.mjs'), 'add'], ['src/ephemeral.mjs', 'add'],
    ['../unrelated.txt', 'add'], [join(workspace, '..', 'outside.txt'), 'add'],
    ['src/.env.local', 'add'], ['src/id_ed25519', 'add'], ['data/private.pem', 'delete'],
    ['src/path?token=secret', 'delete'], ['C:/external/file.ts', 'delete'],
  ]
  const command = completed('command_execution', 'one', {
    command: 'private command text', aggregated_output: 'private stdout payload', exit_code: 1, status: 'completed',
  })
  const edit = changes('edit', [['src/new.mjs', 'update'], ['src/ephemeral.mjs', 'delete']])
  const events = [
    null, { type: 'turn.started' }, { type: 'item.started', item: { type: 'reasoning', text: 'private reasoning payload' } },
    started('command_execution', 'one', { command: 'private command text' }), command, command,
    started('mcp_tool_call', 'tool', { arguments: 'private tool payload', server: 'private tool server' }),
    completed('mcp_tool_call', 'tool', { result: { content: 'private tool result' } }),
    changes('initial', fileRows), edit, edit,
    completed('file_change', 'failed', { status: 'failed', changes: [{ path: 'src/failed.ts', kind: 'add' }] }),
    changes('many', Array.from({ length: 30 }, (_, index) => ['src/entry-' + index + '.js', 'update'])),
    completed('agent_message', 'answer', { text: '审查完成' }),
    { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 4 } },
  ]
  const code = 'process.stdin.resume(); process.stdin.once("end", () => { for (const value of ' +
    JSON.stringify(events) + ') console.log(JSON.stringify(value)) })'
  const reports = []
  const result = await executeCodex({ executable: process.execPath, args: ['-e', code], workspace,
    signal: new AbortController().signal, prompt: 'private prompt payload', onProgress: report => reports.push(report) })
  assert.deepEqual(result, { text: '审查完成', usedTokens: 9, completed: true })
  assert.deepEqual([...new Set(reports.map(report => report.phase))], ['working', 'command', 'tool', 'files', 'reply'])
  const last = reports.at(-1)
  assert.deepEqual({ ...last, files: last.files.length }, { phase: 'reply', commands: 1, failedCommands: 1, tools: 1, files: 24 })
  assert.deepEqual(last.files[0], { path: 'src/new.mjs', kind: 'added' })
  assert.ok(last.files.slice(1).every(file => /^src\/entry-\d+\.js$/.test(file.path) && file.kind === 'modified'))
  assert.doesNotMatch(JSON.stringify(reports), /payload|private|reasoning|stdout|command text|external|outside|unrelated|token=|ed25519|\.env\.local|failed\.ts/)
  assert.ok(!last.files.some(file => file.path.includes('ephemeral')))
})

test('Worker serializes live snapshots and flushes the latest one before writeback even when progress fails', { timeout: 5000 }, async t => {
  const { client, enqueue } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  const issued = []
  let concurrent = 0
  let receive, unblock, sendLater
  const received = new Promise(resolve => { receive = resolve })
  const blocked = new Promise(resolve => { unblock = resolve })
  const wrapped = {
    ...client,
    async progress(command, signal) {
      issued.push(command)
      concurrent += 1
      assert.equal(concurrent, 1)
      assert.equal(signal.aborted, false)
      try {
        if (issued.length === 1) {
          receive()
          await blocked
        } else throw new Error('progress receiver disconnected')
      } finally { concurrent -= 1 }
    },
    patch(revision, change) {
      if (change.type === 'complete') {
        assert.equal(concurrent, 0)
        assert.equal(issued.at(-1).progress.phase, 'reply')
      }
      return client.patch(revision, change)
    },
  }
  const snapshot = (phase, commands) => ({ phase, commands, failedCommands: 0, tools: 0, files: [] })
  const fake = async ({ onProgress }) => {
    sendLater = onProgress
    await received
    onProgress(snapshot('working', 0))
    onProgress(snapshot('command', 1))
    onProgress(snapshot('reply', 2))
    unblock()
    return { text: '结果已提交' }
  }
  const result = await runIsolatedWorker(wrapped, { ...options, allowModel: true }, fake)
  assert.equal(result.state, 'completed')
  assert.equal(issued.length, 2)
  assert.deepEqual(issued.map(entry => entry.progress),
    [{ ...snapshot('starting', 0), sequence: 1 }, { ...snapshot('reply', 2), sequence: 2 }])
  assert.match(issued[0].participantId, /^worker:\d+:single-job:[a-f0-9-]+$/)
  assert.equal(issued[0].participantId, issued[1].participantId)
  assert.equal(issued[0].leaseId, issued[1].leaseId)
  assert.ok(issued.every(entry => entry.taskId === options.taskId))
  sendLater(snapshot('working', 2))
  assert.equal(issued.length, 2)
})

test('Worker discards queued progress and aborts an in-flight report when its lease is revoked', { timeout: 5000 }, async t => {
  const { client, enqueue } = await start(t)
  await registerWorker(client, options)
  await enqueue(options.taskId, 'research')
  const reports = []
  let receive, queue, aborted = false
  const received = new Promise(resolve => { receive = resolve })
  const queued = new Promise(resolve => { queue = resolve })
  const wrapped = { ...client, progress({ progress }, signal) {
    reports.push(progress)
    receive()
    return new Promise(resolve => signal.addEventListener('abort', () => {
      aborted = true
      resolve()
    }, { once: true }))
  } }
  const fake = async ({ onProgress, signal }) => {
    await received
    onProgress({ phase: 'command', commands: 1, failedCommands: 0, tools: 0, files: [] })
    return new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ text: '进程已退出' }), { once: true })
      queue()
    })
  }
  const running = runIsolatedWorker(wrapped, { ...options, allowModel: true }, fake, 10)
  await queued
  const current = await client.read()
  await client.patch(current.revision, { type: 'pause', id: options.taskId })
  assert.deepEqual(await running, { state: 'paused', saved: false })
  assert.equal(aborted, true)
  assert.deepEqual(reports.map(report => report.phase), ['starting'])
})

test('a native fake Codex run archives its final progress receipt over the real worker client', { timeout: 5000 }, async t => {
  const { client, enqueue, endpoint } = await start(t)
  await registerWorker(client, options)
  const queued = await enqueue(options.taskId, 'research')
  const events = [
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'command_execution', id: 'first', exit_code: 0,
      command: 'private command payload' } },
    { type: 'item.completed', item: { type: 'command_execution', id: 'second', exit_code: 1,
      aggregated_output: 'private output payload' } },
    { type: 'item.completed', item: { type: 'mcp_tool_call', id: 'tool', result: 'private tool payload' } },
    { type: 'item.completed', item: { type: 'file_change', id: 'files', status: 'completed', changes: [
      { path: 'src/example.mjs', kind: 'update' }, { path: 'src/.env', kind: 'update' },
    ] } },
    { type: 'item.completed', item: { type: 'agent_message', id: 'reply', text: '本次执行已完成。' } },
    { type: 'turn.completed', usage: { input_tokens: 15, output_tokens: 10 } },
  ]
  const program = 'process.stdin.resume(); process.stdin.once("end", () => { for (const entry of ' +
    JSON.stringify(events) + ') console.log(JSON.stringify(entry)) })'
  const fake = configuration => executeCodex({ ...configuration, executable: process.execPath, args: ['-e', program] })
  const outcome = await runIsolatedWorker(client, { ...options, allowModel: true }, fake)
  assert.deepEqual(outcome, { state: 'completed', saved: true, revision: queued.revision + 2 })

  const task = (await client.read()).management.tasks.find(row => row.id === options.taskId)
  assert.equal(task.result.text, '本次执行已完成。')
  assert.equal(task.usedTokens, 25)
  const { action, execution, usedTokens } = task.activity.at(-1)
  assert.equal(action, 'complete')
  assert.equal(usedTokens, 25)
  assert.ok(Number.isSafeInteger(execution.sequence) && execution.sequence >= 1)
  assert.ok(Number.isFinite(Date.parse(execution.updatedAt)))
  assert.deepEqual(execution, { phase: 'reply', commands: 2, failedCommands: 1, tools: 1,
    files: [{ path: 'src/example.mjs', kind: 'modified' }], sequence: execution.sequence,
    taskId: options.taskId, basisRevision: queued.revision, updatedAt: execution.updatedAt, usedTokens: 25 })
  assert.doesNotMatch(JSON.stringify(task), /private|src\/\.env/)

  const response = await fetch(endpoint + '/api/collaboration?projectId=reading-lab')
  assert.equal(response.status, 200)
  const peers = (await response.json()).participants
  assert.ok(!peers.some(peer => peer.execution?.taskId === options.taskId))
})
