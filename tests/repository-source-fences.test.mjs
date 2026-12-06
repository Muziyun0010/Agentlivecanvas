import assert from 'node:assert/strict'
import { mkdtemp, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRepositorySources } from '../server-repository-sources.mjs'
import { observeRepository } from '../scripts/observe-repository.mjs'
import { applyProjectPatch, schemaVersion } from '../src/project.mjs'

const project = 'repository-fences'
const id = 'repository-evidence'

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'workbench-repository-fences-')))
  const file = join(directory, 'README.md')
  await writeFile(file, 'Initial content\n')
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE project (id TEXT PRIMARY KEY); INSERT INTO project VALUES ('${project}');`)
  let world = { id: project, title: project, schemaVersion, revision: 0, nodes: [], positions: [], relations: [], messages: [] }
  let closed = false, failCommit = false, waitAfterCapture
  function transact(work) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const sources = createRepositorySources(db, {
    readProject: () => world,
    commit(projectId, patch, actor, persist) {
      assert.equal(projectId, project)
      assert.equal(actor, 'repository')
      assert.equal(patch.revision, world.revision)
      const next = applyProjectPatch(world, patch)
      transact(() => {
        persist()
        if (failCommit) throw Error('Project transaction aborted')
      })
      world = { ...next, revision: next.revision + 1 }
      return world
    },
    transact,
    async scan(...args) {
      const captured = await observeRepository(...args)
      const after = waitAfterCapture
      waitAfterCapture = undefined
      if (after) await after()
      return captured
    },
  })
  function close() {
    if (closed) return
    closed = true
    sources.close()
    db.close()
  }
  t.after(async () => { close(); await unlink(file); await rmdir(directory) })
  return {
    sources, close,
    bind: () => sources.register(project, { id, directory, files: ['README.md'] }),
    edit: value => writeFile(file, value + '\n'),
    read: () => world,
    fail: value => { failCommit = value },
    suspendNextScan() {
      const captured = Promise.withResolvers(), release = Promise.withResolvers()
      waitAfterCapture = () => { captured.resolve(); return release.promise }
      return { captured: captured.promise, release: release.resolve }
    },
  }
}

const content = fixture => fixture.read().nodes.find(node => node.id === id)?.sources[0].excerpt

test('registration rolls back the machine binding when the canonical project commit fails', async t => {
  const runtime = await fixture(t)
  runtime.fail(true)
  await assert.rejects(runtime.bind(), /Project transaction aborted/)
  assert.deepEqual(runtime.sources.list(project), [])
  assert.equal(runtime.read().revision, 0)
  assert.equal(content(runtime), undefined)
  runtime.fail(false)
  assert.equal((await runtime.bind()).enabled, true)
  assert.equal(runtime.read().revision, 1)
  assert.equal((await runtime.bind()).enabled, true)
  assert.equal(runtime.read().revision, 1)
})

test('captured scans cannot publish after pause, rebind, or service close', { timeout: 4000 }, async t => {
  const runtime = await fixture(t)
  const { sources } = runtime
  await runtime.bind()
  await runtime.edit('Snapshot while still enabled')
  const pausing = runtime.suspendNextScan()
  const first = sources.refresh(project, id)
  await pausing.captured
  assert.equal(sources.setEnabled(project, id, false).enabled, false)
  pausing.release()
  assert.equal((await first).enabled, false)
  assert.equal(content(runtime), 'Initial content\n')
  assert.equal(runtime.read().revision, 1)

  assert.equal(sources.setEnabled(project, id, true).enabled, true)
  const rebinding = runtime.suspendNextScan()
  const second = sources.refresh(project, id)
  await rebinding.captured
  await runtime.edit('New binding snapshot')
  assert.equal((await runtime.bind()).enabled, true)
  rebinding.release()
  await second
  assert.equal(content(runtime), 'New binding snapshot\n')
  assert.equal(runtime.read().revision, 2)

  await runtime.edit('Snapshot before server shutdown')
  const closing = runtime.suspendNextScan()
  const third = sources.refresh(project, id)
  await closing.captured
  runtime.close()
  closing.release()
  assert.equal(await third, null)
  assert.equal(content(runtime), 'New binding snapshot\n')
  assert.equal(runtime.read().revision, 2)
})
