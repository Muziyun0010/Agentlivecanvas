import assert from 'node:assert/strict'
import test from 'node:test'
import { codexReadTransport } from '../src/management.mjs'
import { discussionWorkerWait, workerListenerReadiness, workerListenerState } from '../src/worker-listener-status.mjs'

const worker = { id: 'reader', model: 'test-model', environment: codexReadTransport, dispatch: 'external',
  capabilities: ['research'], scopeIds: [], concurrency: 1 }
const job = { id: 'research-job', status: 'queued', capability: 'research', scopeId: null, contextIds: [], estimatedTokens: 8000,
  discussion: { requestId: 'discussion-question' } }
const project = { resources: { concurrency: 2, tokenBudget: null }, workers: [worker], tasks: [job] }
const nodes = new Map()

test('a listener status applies only to its own Worker and mode, and a one-off run is not a listener', () => {
  const listeners = [
    { workerId: worker.id, state: 'busy', modes: ['discussion'], running: 1 },
    { workerId: 'solo', state: 'busy', modes: [], running: 1 },
  ]
  assert.equal(workerListenerState(listeners, worker.id, 'assigned'), 'offline')
  assert.equal(workerListenerState(listeners, worker.id, 'discussion'), 'busy')
  assert.equal(workerListenerState(listeners, 'solo', 'assigned'), 'offline')
  assert.equal(workerListenerState(undefined, worker.id, 'assigned'), 'unknown')
  const idle = { workerId: 'other', state: 'idle', modes: ['discussion'], running: 0 }
  assert.equal(workerListenerReadiness([...listeners, idle], [worker, { id: 'other' }], 'discussion'), 'idle')
})

test('discussion wait separates registration, matching connectivity, project resources, and input validity', () => {
  const snapshot = mode => [{ workerId: worker.id, state: 'idle', modes: [mode], running: 0 }]
  assert.equal(discussionWorkerWait({ ...project, workers: [] }, job, nodes, []), '等待登记适用的只读 Worker')
  assert.equal(discussionWorkerWait(project, job, nodes, snapshot('assigned')), '等待适用的讨论监听接入')
  assert.equal(discussionWorkerWait(project, job, nodes, snapshot('discussion')), '讨论监听空闲，等待领取')
  assert.equal(discussionWorkerWait(project, job, nodes), '暂未读到讨论监听状态')
  const busyListener = [{ workerId: worker.id, state: 'busy', modes: ['discussion'], running: 1 }]
  assert.equal(discussionWorkerWait({ ...project, workers: [{ ...worker, concurrency: 2 }] }, job, nodes, busyListener), '适用的讨论监听忙碌')
  const busy = { ...job, id: 'running-job', status: 'running', workerId: worker.id, startedAt: '2026-12-06T01:00:00Z' }
  assert.equal(discussionWorkerWait({ ...project, tasks: [job, busy] }, job, nodes, busyListener), '等待项目执行资源')
  assert.equal(discussionWorkerWait(project, { ...job, contextIds: ['gone'] }, nodes, snapshot('discussion')), '缺少任务依据')
})
