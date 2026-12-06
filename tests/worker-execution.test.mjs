import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createWorkerExecution } from '../server-worker-execution.mjs'
import { InputError } from '../src/project.mjs'

const resource = { model: 'coding-model', environment: 'local' }
const blocked = code => error => error.status === 409 && error.details.code === code

test('migrates existing worker leases and preserves the configured version on reopening the module', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE worker_lease (
      project_id TEXT NOT NULL, task_id TEXT NOT NULL, lease_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, task_id)
    );
    INSERT INTO worker_lease VALUES ('old-project', 'task', 'legacy-lease', 150);
    INSERT INTO worker_lease VALUES ('old-project', 'expired-task', 'expired-lease', 99)
  `)
  const options = { clock: () => 100, leaseMs: 80 }
  const execution = createWorkerExecution(db, options)
  assert.deepEqual(execution.snapshot(), {
    version: 0, limit: null, active: 1, draining: 0, available: null,
    resources: [{ model: null, environment: null, active: 1, draining: 0 }],
  })
  assert.equal(execution.expiresAt('old-project', 'expired-task', 'expired-lease'), 0)
  assert.equal(execution.expiresAt('old-project', 'task', 'legacy-lease'), 150)
  assert.equal(execution.renew('old-project', 'task', 'legacy-lease'), 180)
  assert.equal(execution.configure({ version: 0, limit: 1 }).available, 0)

  const reopened = createWorkerExecution(db, options)
  assert.deepEqual(reopened.snapshot(), execution.snapshot())
  assert.throws(() => reopened.configure({ version: 0, limit: null }), {
    details: { code: 'execution-pool-version', pool: execution.snapshot() },
  })
  for (const input of [null, {}, { version: -1, limit: 1 }, { version: 1 }, { version: 1, limit: 1.5 },
    { version: 1, limit: 65 }, { version: 1, limit: true }, { version: 1, limit: 2, task: 'not a config' }]) {
    assert.throws(() => reopened.configure(input), InputError)
  }
})

test('counts active and draining leases across projects and never frees a replacement lease from an old acknowledgement', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let time = 100
  const execution = createWorkerExecution(db, { clock: () => time, leaseMs: 80 })
  execution.configure({ version: 0, limit: 2 })
  assert.equal(execution.grant('project-a', 'shared-id', 'lease-a', resource), 180)
  assert.equal(execution.grant('project-b', 'shared-id', 'lease-b', resource), 180)
  assert.deepEqual(execution.snapshot().resources, [{ ...resource, active: 2, draining: 0 }])
  assert.equal(execution.configure({ version: 1, limit: 1 }).active, 2)
  assert.throws(() => execution.grant('project-c', 'new-id', 'lease-c', resource), blocked('execution-pool-full'))
  assert.throws(() => execution.grant('project-a', 'shared-id', 'different', resource), blocked('worker-lease-active'))
  assert.equal(execution.revoke('project-a', 'shared-id', 'other', { drain: true }), false)
  assert.deepEqual(execution.acknowledge('project-a', 'shared-id', 'lease-a'), { released: false })
  assert.equal(execution.revoke('project-a', 'shared-id', 'lease-a', { drain: true }), true)
  assert.equal(execution.expiresAt('project-a', 'shared-id', 'lease-a'), 0)
  assert.throws(() => execution.renew('project-a', 'shared-id', 'lease-a'), blocked('worker-lease-invalid'))
  assert.deepEqual(execution.snapshot().resources, [{ ...resource, active: 1, draining: 1 }])
  assert.throws(() => execution.grant('project-a', 'shared-id', 'replacement', resource), blocked('worker-stopping'))

  execution.revoke('project-b', 'shared-id', 'lease-b')
  assert.throws(() => execution.grant('project-c', 'new-id', 'lease-c', resource), blocked('execution-pool-full'))
  assert.deepEqual(execution.acknowledge('project-b', 'shared-id', 'lease-a'), { released: false })
  assert.deepEqual(execution.acknowledge('project-a', 'shared-id', 'lease-a'), { released: true })
  assert.equal(execution.snapshot().available, 1)
  assert.equal(execution.grant('project-a', 'shared-id', 'replacement', resource), 180)
  assert.deepEqual(execution.acknowledge('project-a', 'shared-id', 'lease-a'), { released: false })
  assert.equal(execution.revoke('project-a', 'shared-id', 'replacement', { drain: true }), true)

  time = 180
  assert.equal(execution.snapshot().active, 0)
  assert.equal(execution.snapshot().draining, 0)
  assert.equal(execution.grant('project-a', 'shared-id', 'after-expiry', resource), 260)
  assert.equal(execution.expiresAt('project-a', 'shared-id', 'after-expiry'), 260)
  assert.deepEqual(execution.acknowledge('project-a', 'shared-id', 'replacement'), { released: false })
})

test('lease admission rolls back with the calling project transaction', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const execution = createWorkerExecution(db, { clock: () => 100, leaseMs: 80 })
  execution.configure({ version: 0, limit: 1 })
  db.exec('BEGIN IMMEDIATE')
  execution.grant('project-a', 'task', 'lease-a', resource)
  assert.equal(execution.snapshot().available, 0)
  db.exec('ROLLBACK')
  assert.equal(execution.snapshot().available, 1)
  assert.equal(execution.expiresAt('project-a', 'task', 'lease-a'), 0)
  assert.equal(execution.grant('project-b', 'task', 'lease-b', resource), 180)
})
