import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'

async function start(options) {
  const server = createWorkbench(options)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/api/project`
  return {
    async close() { if (server.listening) await new Promise(resolve => server.close(resolve)) },
    async read() {
      const response = await fetch(url)
      assert.equal(response.status, 200)
      return response.json()
    },
    async patch(body) {
      const response = await fetch(url, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    },
  }
}

test('structured writes survive a real restart and deletion removes dependent relations', async t => {
  const parent = fileURLToPath(new URL('../data/', import.meta.url))
  await mkdir(parent, { recursive: true })
  const scratch = await mkdtemp(join(parent, 'api-test-'))
  const database = join(scratch, 'test.sqlite')
  let api
  t.after(async () => {
    await api?.close()
    await unlink(database)
    await rmdir(scratch)
  })
  api = await start({ database })
  const example = await api.read()
  assert.equal(example.schemaVersion, 1)
  assert.equal(example.nodes.length, 6)
  const saved = await api.patch({ revision: example.revision,
    nodes: [{ id: 'acceptance-note', text: '补充记录\n来自程序写入', kind: 'ir', parentId: 'observation-space' }],
    positions: [{ id: 'acceptance-note', x: 77, y: 240 }],
    relations: [{ id: 'acceptance-link', from: 'observation-template', to: 'acceptance-note', label: '补充' }],
    message: { id: 'acceptance-message', text: '检查上下文', contextIds: ['acceptance-note'] },
  })
  assert.equal(saved.status, 200)
  await api.close()
  api = await start({ database })
  const restored = await api.read()
  assert.deepEqual(restored, saved.body)
  assert.equal(restored.nodes.find(node => node.id === 'acceptance-note').parentId, 'observation-space')
  assert.equal(restored.positions.find(pos => pos.id === 'acceptance-note').x, 77)
  assert.equal(restored.messages.at(-1).contextRevision, restored.revision)
  const removed = await api.patch({ revision: restored.revision, removeNodes: ['acceptance-note'] })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.relations.some(relation => relation.id === 'acceptance-link'), false)
  assert.deepEqual(removed.body.messages.at(-1).contextIds, ['acceptance-note'])
})

test('two writers with the same revision cannot overwrite each other', async t => {
  const api = await start({ database: ':memory:' })
  t.after(api.close)
  const { revision } = await api.read()
  const responses = await Promise.all(['并行甲', '并行乙'].map(text =>
    api.patch({ revision, nodes: [{ id: 'research-question', text }] })))
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409])
  const winner = responses.find(response => response.status === 200)
  assert.deepEqual(await api.read(), winner.body)
})

test('invalid batches leave the saved revision and graph intact', async t => {
  const api = await start({ database: ':memory:' })
  t.after(api.close)
  const before = await api.read()
  for (const patch of [
    { nodes: [{ id: 'observation-space', parentId: 'observation-template' }] },
    { removeNodes: ['observation-space'] },
    { relations: [{ id: 'cross-scope', from: 'research-question', to: 'observation-template' }] },
    { nodes: [{ id: 'unsaved', text: '批次中的有效节点' }], positions: [{ id: 'unsaved', w: 0 }] },
  ]) {
    assert.equal((await api.patch({ revision: before.revision, ...patch })).status, 400)
    assert.deepEqual(await api.read(), before)
  }
})

test('selected discussion messages are deleted in one revision and the other notes stay intact', async t => {
  const api = await start({ database: ':memory:' })
  t.after(api.close)
  let state = await api.read()
  for (const id of ['remove-this','retain-this','remove-this-too']) {
    const result = await api.patch({ revision:state.revision, message:{id,text:id,contextIds:[]} })
    assert.equal(result.status,200)
    state = result.body
  }
  const invalid = await api.patch({ revision:state.revision,removeMessages:['remove-this','unknown'] })
  assert.equal(invalid.status,400)
  assert.deepEqual(await api.read(),state)
  const removed = await api.patch({ revision:state.revision, removeMessages:['remove-this','remove-this-too'] })
  assert.equal(removed.status,200)
  assert.equal(removed.body.revision,state.revision+1)
  assert.deepEqual((await api.read()).messages,state.messages.filter(row=>row.id==='retain-this'))
  assert.deepEqual(removed.body.nodes,state.nodes)
})
