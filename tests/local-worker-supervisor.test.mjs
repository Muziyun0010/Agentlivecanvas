import assert from 'node:assert/strict'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createLocalWorkerSupervisor } from '../server-local-worker.mjs'
import { codexReadTransport, codexWriteTransport } from '../src/management.mjs'

const workspace = await realpath(fileURLToPath(new URL('.', import.meta.url)))
const worker = { id: 'codex-local', name: 'Codex Local', model: 'default', environment: codexReadTransport,
  dispatch: 'external', capabilities: ['research'], scopeIds: [], concurrency: 1 }
const repository = { id: 'source', directory: workspace }
const projectId = 'research'

async function waitFor(predicate) {
  const deadline = performance.now() + 2000
  while (!predicate()) {
    if (performance.now() >= deadline) assert.fail('Native listener state did not settle.')
    await delay(5)
  }
}

function isolate(t, options = {}) {
  const calls = []
  const client = {
    async read() { return { id: projectId, nodes: [], management: { workers: [worker], tasks: [] } } },
    async listenerPresence(command) {
      calls.push(command.action)
      return { listenerId: 'lease', expiresAt: Date.now() + 60_000 }
    },
    async patch() { assert.fail('No task or lease was authorized.') },
  }
  const supervisor = createLocalWorkerSupervisor({ inspectHooks: () => false,
    findCodex: () => join(workspace, 'codex-not-started'), listenerOptions: { interval: 5, heartbeatInterval: 50 },
    async executor() { assert.fail('No model process was authorized.') }, ...options })
  t.after(() => supervisor.close())
  return { supervisor, calls, args: { projectId, mode: 'assigned', worker, repository, client },
    key: { projectId, workerId: worker.id, mode: 'assigned' }, status: () => supervisor.snapshot(projectId)[0] }
}

test('local listener waits for confirmed registration and deletes state only after leave', async t => {
  const { supervisor, args, key, calls, status } = isolate(t)
  const registration = Promise.withResolvers()
  const leaving = Promise.withResolvers()
  const presence = args.client.listenerPresence
  args.client.listenerPresence = command => {
    const receipt = presence(command)
    if (command.action === 'register') return registration.promise.then(() => receipt)
    if (command.action === 'leave') return leaving.promise.then(() => receipt)
    return receipt
  }
  try {
    assert.deepEqual(supervisor.snapshot(), [])
    assert.deepEqual(calls, [])
    const started = supervisor.start(args)
    assert.equal(started.state, 'starting')
    assert.equal(started.repositoryId, repository.id)
    assert.ok(Number.isFinite(Date.parse(started.startedAt)))
    assert.throws(() => supervisor.start(args), { status: 409, details: { code: 'worker-local-active' } })
    await waitFor(() => calls.includes('register'))
    assert.equal(status().state, 'starting')
    registration.resolve()
    await waitFor(() => status()?.state === 'listening')
    assert.deepEqual(supervisor.snapshot('other'), [])
    assert.equal(status().directory, undefined)
    const stopped = supervisor.stop(key)
    assert.equal(status().state, 'stopping')
    await waitFor(() => calls.includes('leave'))
    assert.equal(status().state, 'stopping')
    leaving.resolve()
    assert.deepEqual(await stopped, { stopped: true })
    assert.deepEqual(await supervisor.stop(key), { stopped: false })
    assert.deepEqual(supervisor.snapshot(), [])
  } finally {
    registration.resolve()
    leaving.resolve()
  }
})

test('local state returns to starting while replacing a lost listener registration', async t => {
  const { supervisor, args, status } = isolate(t)
  const recovery = Promise.withResolvers()
  let registrations = 0, lost = false
  const presence = args.client.listenerPresence
  args.client.listenerPresence = async command => {
    if (command.action === 'heartbeat' && lost) {
      throw Object.assign(new Error('Listener was pruned.'), { status: 409, code: 'worker-listener-missing' })
    }
    if (command.action === 'register' && ++registrations > 1) await recovery.promise
    return presence(command)
  }
  try {
    supervisor.start(args)
    await waitFor(() => status()?.state === 'listening')
    lost = true
    await waitFor(() => registrations === 2 && status()?.state === 'starting')
    lost = false
    recovery.resolve()
    await waitFor(() => status()?.state === 'listening')
  } finally { recovery.resolve() }
})

test('managed hooks and unreadable policy fail closed before CLI or project operations', async t => {
  let policy = true
  let findings = 0
  const { supervisor, args, status, calls } = isolate(t, {
    inspectHooks() { if (policy) return true; throw new Error('private policy details') },
    findCodex() { findings++; return null },
  })
  supervisor.start(args)
  await waitFor(() => status()?.state === 'failed')
  assert.equal(status().code, 'worker-managed-hooks')
  assert.equal(findings, 0)
  assert.deepEqual(calls, [])
  policy = false
  supervisor.start(args)
  await waitFor(() => status()?.state === 'failed')
  assert.equal(status().code, 'worker-policy-unavailable')
  assert.doesNotMatch(JSON.stringify(status()), /private policy details/)
  assert.equal(findings, 0)
})

test('writable authorization matches the resource, and a waiting entry fails if its binding is removed', async t => {
  let bound = true
  const { supervisor, args, status, calls } = isolate(t, {
    isRepositoryCurrent(project, current) { return bound && project === projectId && current.id === repository.id },
  })
  const writeWorker = { ...worker, environment: codexWriteTransport }
  for (const bad of [{ worker: writeWorker }, { allowWorkspaceWrite: true },
    { worker: writeWorker, allowWorkspaceWrite: true, mode: 'discussion' }]) {
    assert.throws(() => supervisor.start({ ...args, ...bad }), { status: 409 })
  }
  supervisor.start(args)
  await waitFor(() => status()?.state === 'listening')
  bound = false
  await waitFor(() => status()?.state === 'failed')
  assert.equal(status().code, 'worker-repository-unavailable')
  assert.ok(calls.includes('leave'))
  await supervisor.close()
  assert.deepEqual(supervisor.snapshot(), [])
  assert.throws(() => supervisor.start(args), { status: 503 })
})

test('stopping during preflight never registers a listener, even when the CLI check completes', async t => {
  const discovering = Promise.withResolvers()
  let checking = false
  const { supervisor, args, calls, status, key } = isolate(t, {
    findCodex() { checking = true; return discovering.promise },
  })
  const executable = join(workspace, 'codex-not-started')
  try {
    supervisor.start(args)
    await waitFor(() => checking)
    const stopped = supervisor.stop(key)
    assert.equal(status().state, 'stopping')
    discovering.resolve(executable)
    assert.deepEqual(await stopped, { stopped: true })
    assert.deepEqual(calls, [])
    assert.deepEqual(supervisor.snapshot(), [])
  } finally { discovering.resolve(executable) }
})
