import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { codexReadTransport, codexWorkerCapabilities, isProjectReview } from '../src/management.mjs'

const id = 'listener-readiness'
const workerId = 'research-worker'
const ordinaryId = 'ordinary-task'
const discussionId = 'discussion-task'
const reviewDelay = 75
const listenerMs = 360
const worker = { type: 'worker', id: workerId, name: '隔离 Codex', model: 'default', dispatch: 'external',
  environment: codexReadTransport, capabilities: codexWorkerCapabilities[codexReadTransport], scopeIds: [], concurrency: 2 }

async function start(t, options = {}) {
  const server = createWorkbench({ database: ':memory:', reviewDelay, workerListenerMs: listenerMs,
    seed: { schemaVersion: 1, id, title: '隔离观察', revision: 0, nodes: [], positions: [], relations: [], messages: [] },
    ...options })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })

  const path = route => route + '?projectId=' + id
  const request = (route, payload, method = payload === undefined ? 'GET' : 'POST') =>
    fetch('http://127.0.0.1:' + server.address().port + path(route), {
      method, signal: AbortSignal.timeout(6000),
      ...(payload === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
    })
  async function json(route, payload, method) {
    const response = await request(route, payload, method)
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    return result
  }
  const world = () => json('/api/project')
  const patch = async fields => json('/api/project', { revision: (await world()).revision, ...fields }, 'PATCH')
  const listener = payload => json('/api/management/worker-listener', payload)
  const register = (mode, resource = worker) => {
    const { id: workerId, model, environment, capabilities, scopeIds, concurrency } = resource
    return listener({ action: 'register', workerId, model, environment, capabilities, scopeIds, concurrency, mode })
  }
  const read = async (mode = 'manager', args = {}) => {
    const { result } = await json('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'workbench_read', arguments: { projectId: id, mode, ...args } } })
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent))
    return result.structuredContent
  }
  await patch({ management: worker })
  return { world, patch, read, listener, register, request, snapshot: () => json('/api/collaboration') }
}

async function nextReview(api, action, afterRevision = -1) {
  const deadline = Date.now() + 4500
  let current
  do {
    current = await api.world()
    const decision = current.management.decisions.findLast(isProjectReview)
    if (decision?.action === action && decision.basisRevision > afterRevision) return { current, decision }
    await delay(12)
  } while (Date.now() < deadline)
  assert.fail(`Manager did not record ${action} after r${afterRevision}: ${JSON.stringify(current.management.decisions)}`)
}

function taskFrom(agenda, taskId = ordinaryId) {
  const task = agenda.tasks.items.find(row => row.id === taskId)
  assert.ok(task, `Missing task ${taskId}`)
  return task
}

function waiting(agenda, taskId = ordinaryId) {
  assert.equal(agenda.recommended.action, 'wait')
  assert.equal(agenda.recommended.execution.blocked.listener, 1)
  assert.deepEqual(taskFrom(agenda, taskId).readyWorkerIds, [])
}

const enqueue = (api, taskId = ordinaryId) =>
  api.patch({ management: { type: 'enqueue', id: taskId, title: '验证采样', capability: 'research' } })

async function event(reader, expectName) {
  let data = ''
  do {
    const frame = await reader.read()
    assert.equal(frame.done, false)
    data += new TextDecoder().decode(frame.value)
  } while (!data.includes('event: ' + expectName + '\n'))
}

test('offline external Worker waits for automatic dispatch but permits an explicit assigned start', async t => {
  const api = await start(t)
  await enqueue(api)
  let agenda = await api.read()
  waiting(agenda)
  assert.deepEqual(taskFrom(agenda).availableWorkerIds, [workerId])
  assert.deepEqual(agenda.workers.items[0].listener, { workerId, state: 'offline', modes: [], running: 0 })

  const assignmentId = 'approved-one-off'
  const assigned = await api.patch({ management: { type: 'assign', id: ordinaryId, workerId, decisionId: assignmentId,
    reason: '用户将在本地单次运行' } })
  assert.equal(assigned.management.tasks[0].assignment.decisionId, assignmentId)
  waiting(await api.read())

  const leaseId = randomUUID()
  const started = await api.patch({ management: { type: 'start', id: ordinaryId, workerId, assignmentId, leaseId } })
  assert.equal(started.management.tasks[0].status, 'running')
  assert.equal(started.management.tasks[0].leaseId, leaseId)
  const snapshot = await api.snapshot()
  assert.deepEqual(snapshot.workerListeners, [{ workerId, state: 'busy', modes: [], running: 1 }])
  const second = 'ordinary-task-after-start'
  await enqueue(api, second)
  await api.register('assigned')
  agenda = await api.read()
  waiting(agenda, second)
  assert.equal(agenda.recommended.execution.blocked.project, 0)
  assert.equal(agenda.workers.items[0].listener.state, 'busy')
  assert.equal(agenda.resources.shared.active, 1)
  assert.deepEqual(agenda.resources.shared, snapshot.executionPool)
})

test('a matching idle listener opens an automatic dispatch window and leaving or expiring closes it', async t => {
  let clock = Date.now()
  const api = await start(t, { workerListenerClock: () => clock })
  await enqueue(api)
  await api.patch({ management: { type: 'observe', enabled: true } })
  const offline = await nextReview(api, 'wait')
  assert.equal(offline.decision.execution.blocked.listener, 1)

  const stream = await api.request('/api/collaboration/events')
  assert.equal(stream.status, 200)
  const reader = stream.body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  await event(reader, 'project')

  await api.register('discussion')
  await event(reader, 'collaboration')
  waiting(await api.read())

  const assigned = await api.register('assigned')
  await event(reader, 'collaboration')
  const ready = await nextReview(api, 'ready', offline.decision.basisRevision)
  assert.equal(ready.decision.execution.blocked.listener, 0)
  assert.equal(ready.current.management.tasks[0].status, 'queued')
  assert.equal(ready.current.management.tasks[0].assignment, undefined)
  const agenda = await api.read()
  assert.deepEqual(taskFrom(agenda).readyWorkerIds, [workerId])
  assert.deepEqual(agenda.workers.items[0].listener, { workerId, state: 'idle', modes: ['assigned', 'discussion'], running: 0 })
  const snapshot = await api.snapshot()
  assert.deepEqual(snapshot.workerListeners[0], agenda.workers.items[0].listener)
  assert.deepEqual(snapshot.executionPool, agenda.resources.shared)
  assert.deepEqual(Object.keys(snapshot.executionPool).sort(), ['active', 'available', 'draining', 'limit'])

  clock += 30
  const renewed = await api.listener({ action: 'heartbeat', listenerId: assigned.listenerId })
  assert.ok(renewed.expiresAt > assigned.expiresAt)
  await delay(reviewDelay * 2)
  assert.equal((await api.world()).revision, ready.current.revision)

  assert.deepEqual(await api.listener({ action: 'leave', listenerId: assigned.listenerId }), { left: true })
  const withdrawn = await nextReview(api, 'wait', ready.decision.basisRevision)
  assert.equal(withdrawn.decision.execution.blocked.listener, 1)
  waiting(await api.read())
  assert.deepEqual((await api.snapshot()).workerListeners[0].modes, ['discussion'])

  await api.register('assigned')
  const secondReady = await nextReview(api, 'ready', withdrawn.decision.basisRevision)
  await reader.cancel()
  clock += listenerMs + 1
  // Poll only canonical project history. The room timer must notice listener expiry.
  const expired = await nextReview(api, 'wait', secondReady.decision.basisRevision)
  assert.equal(expired.decision.execution.blocked.listener, 1)
  assert.deepEqual((await api.snapshot()).workerListeners, [{ workerId, state: 'offline', modes: [], running: 0 }])
  waiting(await api.read())

  for (const { decision } of [offline, ready, withdrawn, secondReady, expired]) {
    const historical = await api.read('management_history', { decisionId: decision.id })
    assert.deepEqual(historical.decision.execution, decision.execution)
    assert.equal(historical.basis.available, true)
    assert.equal(historical.basis.revision, decision.basisRevision)
  }
})

test('a discussion task is reachable through a discussion listener only', async t => {
  const api = await start(t)
  await api.patch({
    message: { id: 'discussion-request', text: '比较现有观测', contextIds: [] },
    management: { type: 'enqueue', id: discussionId, capability: 'research', requestMessageId: 'discussion-request' },
  })
  await api.register('assigned')
  waiting(await api.read(), discussionId)
  await api.register('discussion')
  const supported = await api.read()
  assert.equal(supported.recommended.action, 'ready')
  assert.deepEqual(taskFrom(supported, discussionId).readyWorkerIds, [workerId])
})

test('Manager records a changed dispatch option when the queue stays ready', async t => {
  const api = await start(t, { workerListenerMs: 5000 })
  const substitute = { ...worker, id: 'substitute-worker' }
  await api.patch({ management: substitute })
  await enqueue(api)
  const firstListener = await api.register('assigned')
  await api.patch({ management: { type: 'observe', enabled: true } })
  const before = await nextReview(api, 'ready')
  await api.register('assigned', substitute)
  await api.listener({ action: 'leave', listenerId: firstListener.listenerId })
  const after = await nextReview(api, 'ready', before.decision.basisRevision)
  assert.equal(after.decision.execution.ready, before.decision.execution.ready)
  assert.equal(after.decision.execution.blocked.listener, before.decision.execution.blocked.listener)
  assert.deepEqual(before.decision.execution.next.workers.map(row => row.id), [workerId])
  assert.deepEqual(after.decision.execution.next.workers.map(row => row.id), [substitute.id])
})
