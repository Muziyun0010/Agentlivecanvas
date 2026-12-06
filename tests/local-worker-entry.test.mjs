import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { registerWorker, workerClient } from '../scripts/workbench-worker.mjs'

async function waitFor(read, check) {
  let value
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    value = await read()
    if (check(value)) return value
    await sleep(20)
  }
  assert.fail('最后读取的状态：' + JSON.stringify(value))
}

test('local Codex starts only on explicit authority, replies in scope, and drains on stop or shutdown', { timeout: 15_000 }, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'workbench-local-worker-')))
  const workspace = join(scratch, 'repository')
  const anotherWorkspace = join(scratch, 'another-repository')
  const database = join(scratch, 'project.sqlite')
  await Promise.all([mkdir(workspace), mkdir(anotherWorkspace)])
  const readme = join(workspace, 'README.md')
  const anotherReadme = join(anotherWorkspace, 'README.md')
  await Promise.all([writeFile(readme, '# Isolated discussion workspace\n'), writeFile(anotherReadme, '# Another workspace\n')])
  const executable = join(workspace, 'fixture-codex.exe')
  const finish = Promise.withResolvers()
  const stopping = Promise.withResolvers()
  const allowExit = Promise.withResolvers()
  let executions = 0, managedHooks = true, invocation, reopened
  const server = createWorkbench({ database, hostRuntime: createDesktopRuntime, localWorkerOptions: {
    inspectHooks: async () => managedHooks,
    findCodex: async () => executable,
    listenerOptions: { interval: 20, heartbeatInterval: 30 },
    executor: async options => {
      const child = new EventEmitter()
      child.pid = 28016 + ++executions
      options.onChild(child)
      invocation = options
      try {
        if (executions === 1) return await finish.promise
        await once(options.signal, 'abort')
        stopping.resolve()
        await allowExit.promise
        throw options.signal.reason
      }
      finally { child.emit('close', 0, null) }
    },
  } })
  t.after(async () => {
    finish.resolve({ text: '测试清理。' })
    allowExit.resolve()
    await server.shutdown()
    await reopened?.shutdown()
    await Promise.all([readme, anotherReadme, database, database + '-wal', database + '-shm'].map(path => rm(path, { force: true })))
    await Promise.all([rmdir(workspace), rmdir(anotherWorkspace)])
    await rmdir(scratch)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  const projectId = 'local-worker-lab', workerId = 'bound-codex', mode = 'discussion'
  const scopeId = 'research-scope', threadId = 'research-thread', taskId = 'research-reply'
  const pathFor = path => path + '?projectId=' + projectId

  async function request(path, method = 'GET', data, headers = {}) {
    const response = await new Promise((resolve, reject) => {
      const outgoing = httpRequest(origin + path, { method, headers: { 'Content-Type': 'application/json', ...headers },
        signal: AbortSignal.timeout(4000) }, resolve)
      outgoing.on('error', reject)
      outgoing.end(data === undefined ? undefined : JSON.stringify(data))
    })
    const chunks = []
    for await (const chunk of response) chunks.push(chunk)
    return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  }
  async function success(path, method, data, headers) {
    const { status, body } = await request(path, method, data, headers)
    assert.ok(status >= 200 && status < 300, JSON.stringify({ status, body }))
    return body
  }

  await success('/api/projects', 'POST', { id: projectId, title: '隔离研究项目' })
  const client = workerClient(origin, projectId)
  async function patch(fields) {
    return success(pathFor('/api/project'), 'PATCH', { revision: (await client.read()).revision, ...fields })
  }
  const repositoryPath = pathFor('/api/repository-sources')
  const bind = directory => success(repositoryPath, 'POST', { action: 'bind', directory, scope: scopeId }, browser)
  await patch({ nodes: [{ id: scopeId, text: '研究空间' }] })
  const { source } = await bind(workspace)
  await registerWorker(client, { workerId, scopeIds: [scopeId] })
  await patch({
    thread: { id: threadId, title: '长期观察', contextIds: [scopeId] },
    message: { id: 'research-request', threadId, text: '请比较重复观测得到的结果。', contextIds: [scopeId] },
    management: { type: 'enqueue', id: taskId, requestMessageId: 'research-request', capability: 'research', scopeId },
  })

  const controlPath = pathFor('/api/management/local-worker')
  const receipts = () => success(controlPath)
  const runtime = () => success('/api/runtime')
  const collaboration = () => success(pathFor('/api/collaboration'))
  const run = { action: 'start', workerId, mode, repositoryId: source.id }
  const stop = (selectedMode = mode) => success(controlPath, 'POST', { action: 'stop', workerId, mode: selectedMode }, browser)
  const command = data => success(controlPath, 'POST', data, browser)
  const initial = await receipts()
  assert.deepEqual(initial.sessions, [])
  assert.ok(initial.repositories.some(repository => repository.id === source.id))
  assert.ok(initial.availability)
  assert.equal((await client.read()).management.tasks[0].status, 'queued')
  assert.equal(executions, 0)

  for (const headers of [{}, { ...browser, Origin: 'http://wrong.example' }, { ...browser, Forwarded: 'host=wrong.example' }]) {
    assert.equal((await request(controlPath, 'POST', run, headers)).status, 403)
  }
  const spoofed = await request(controlPath, 'POST', { ...run, executable: 'unregistered.exe' }, browser)
  assert.equal(spoofed.status, 400)
  assert.equal((await request(controlPath, 'POST', { ...run, allowWorkspaceWrite: true }, browser)).status, 409)
  const outside = await request('/api/management/local-worker?projectId=reading-lab', 'POST', run, browser)
  assert.ok(outside.status >= 400 && outside.status < 500, JSON.stringify(outside))

  await command(run)
  const blocked = await waitFor(receipts, result => result.sessions.some(row => row.state === 'failed'))
  assert.equal(blocked.sessions[0].code, 'worker-managed-hooks')
  assert.equal(executions, 0)
  assert.equal((await client.read()).management.tasks[0].status, 'queued')
  await stop()
  managedHooks = false

  const started = await command(run)
  assert.equal(started.sessions[0].repositoryId, source.id)
  assert.equal(started.sessions[0].projectId, projectId)
  const options = await waitFor(() => invocation, Boolean)
  assert.equal(options.executable, executable)
  assert.equal(options.workspace, workspace)
  assert.ok(options.args.includes('read-only'))
  assert.match(options.prompt, /请比较重复观测得到的结果。/)
  assert.match(options.prompt, /隔离研究项目/)
  const executing = await runtime()
  assert.ok(executing.localWorkerSessions.some(row => row.projectId === projectId && row.workerId === workerId))
  assert.ok(executing.helpers.some(row => row.pid === 28017 && row.role === 'codex-worker'))
  await waitFor(collaboration, snapshot => snapshot.workerListeners.some(row => row.workerId === workerId && row.state === 'busy'))

  finish.resolve({ text: '已核对两次观测，重复结果一致。' })
  const completed = await waitFor(client.read, world => world.messages.some(row => row.id === taskId))
  const reply = completed.messages.find(row => row.id === taskId)
  assert.equal(reply.threadId, threadId)
  assert.equal(reply.sender, 'codex')
  assert.equal(reply.text, '已核对两次观测，重复结果一致。')
  assert.equal(completed.management.tasks.find(row => row.id === taskId).status, 'completed')
  assert.equal(executions, 1)

  assert.deepEqual((await stop()).sessions, [])
  await waitFor(receipts, result => result.sessions.length === 0)
  const stopped = await waitFor(collaboration, snapshot => snapshot.workerListeners.some(row => row.workerId === workerId && row.state === 'offline'))
  assert.deepEqual(stopped.workerListeners[0].modes, [])
  const cleared = await runtime()
  assert.ok(!cleared.localWorkerSessions.some(row => row.workerId === workerId))
  assert.ok(!cleared.helpers.some(row => row.pid === 28017))

  const { source: anotherSource } = await bind(anotherWorkspace)
  await command(run)
  await command({ ...run, mode: 'assigned', repositoryId: anotherSource.id })
  await waitFor(collaboration, snapshot => snapshot.workerListeners[0]?.modes.length === 2)
  assert.deepEqual(await success(repositoryPath, 'POST', { action: 'detach', id: source.id }, browser), { removed: source.id })
  const afterDetach = await receipts()
  assert.deepEqual(afterDetach.sessions.map(row => row.repositoryId), [anotherSource.id])
  assert.deepEqual((await collaboration()).workerListeners[0].modes, ['assigned'])
  await stop('assigned')
  const { source: rebound } = await bind(workspace)

  const interruptedId = 'interrupted-reply'
  await patch({
    message: { id: 'interrupted-request', threadId, text: '停止时保留本次研究状态。', contextIds: [scopeId] },
    management: { type: 'enqueue', id: interruptedId, requestMessageId: 'interrupted-request', capability: 'research', scopeId },
  })
  await command({ ...run, repositoryId: rebound.id })
  await waitFor(runtime, result => result.helpers.some(row => row.pid === 28018 && row.role === 'codex-worker'))
  let closed = false
  const closing = server.shutdown().then(() => { closed = true })
  await stopping.promise
  assert.equal(closed, false)
  // HTTP is already closed. Inspect only the isolated database while the child is still draining.
  const duringShutdown = new DatabaseSync(database, { readOnly: true })
  try {
    const lease = duringShutdown.prepare('SELECT state FROM worker_lease WHERE project_id = ? AND task_id = ?')
      .get(projectId, interruptedId)
    assert.ok(['active', 'draining'].includes(lease?.state))
  } finally {
    duringShutdown.close()
    allowExit.resolve()
  }
  await closing

  reopened = createWorkbench({ database })
  reopened.listen(0, '127.0.0.1')
  await once(reopened, 'listening')
  const restored = await workerClient('http://127.0.0.1:' + reopened.address().port, projectId).read()
  const interrupted = restored.management.tasks.find(row => row.id === interruptedId)
  assert.equal(interrupted.status, 'paused')
  assert.equal(interrupted.activity.at(-1).action, 'pause')
  assert.ok(!restored.messages.some(row => row.id === interruptedId))
})
