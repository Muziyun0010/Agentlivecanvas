import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Canvas, CanvasProvider } from '@canvas-harness/react'
import { createRenderer } from '@canvas-harness/core'
import { createWorkbench } from '../server.mjs'
import { createSession } from '../src/session.mjs'

test('installed Harness projects persistent canvas undo and programmatic updates through the same service', async t => {
  for (const name of ['core', 'react']) {
    const file = new URL(`../node_modules/@canvas-harness/${name}/package.json`, import.meta.url)
    const installed = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(installed.version, '0.2.0')
    assert.equal(installed.license, 'MIT')
  }
  assert.equal(typeof Canvas, 'function')
  assert.equal(typeof CanvasProvider, 'function')
  assert.equal(typeof createRenderer, 'function')

  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const nativeFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (path, init) => nativeFetch(new URL(path, origin), init))
  const session = createSession(() => null)
  await session.sync()
  const store = session.read().store
  const id = 'research-question'
  const previous = store.getNode(id)
  assert.equal(store.getNodeTypeDef(previous.type).kind, 'mixed')
  store.beginEdit(id)
  store.commitEdit('从画布编辑')
  store.updateNode(id, { x: previous.x + 51 })
  assert.equal(await session.save(), true)
  assert.equal(session.read().world.revision, 2)
  assert.equal(session.read().world.nodes.find(node => node.id === id).text, '从画布编辑')
  assert.equal(session.read().world.positions.find(node => node.id === id).x, previous.x + 51)
  await session.read().applyCanvasHistory('undo')
  assert.equal(store.getNode(id).x, previous.x)
  assert.equal(store.getNode(id).content, '从画布编辑')
  await session.read().applyCanvasHistory('redo')
  assert.equal(store.getNode(id).x, previous.x + 51)

  const camera = { x: -71, y: 23, z: 0.82 }
  store.setCamera(camera)
  store.setSelection([id])
  await session.open('observation-space')
  const child = session.read().store
  assert.equal(session.read().canvasHistory.canUndo, false)
  child.setSelection(['observation-source'])
  child.setCamera({ x: 14, y: -52, z: 1.4 })
  await session.open(null)
  assert.equal(session.read().store, store)
  assert.deepEqual(store.getCamera(), camera)
  assert.deepEqual(store.getSelection(), [id])
  assert.equal(session.read().canvasHistory.canUndo, true)
  const unrelated = await fetch('/api/project', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: session.read().world.revision, nodes: [{ id: 'side-note', text: '另一张便签' }] }),
  })
  assert.equal(unrelated.status, 200)
  await session.sync()
  assert.equal(session.read().store, store)
  assert.equal(store.getNode('side-note').content, '另一张便签')
  assert.equal(session.read().canvasHistory.canUndo, true)
  assert.deepEqual(store.getCamera(), camera)
  assert.deepEqual(store.getSelection(), [id])
  const changed = await fetch('/api/project', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: session.read().world.revision, nodes: [{ id, text: '从程序写入' }] }),
  })
  assert.equal(changed.status, 200)
  await session.sync()
  assert.equal(session.read().store.getNode(id).content, '从程序写入')
  // Undo the move even though the same object received unrelated new text.
  await session.read().applyCanvasHistory('undo')
  assert.equal(store.getNode(id).x, previous.x)
  assert.equal(store.getNode(id).content, '从程序写入')
  const revision = session.read().world.revision
  await assert.rejects(session.read().applyCanvasHistory('undo'), { status: 409 })
  assert.equal(session.read().world.revision, revision)
  assert.equal(store.getNode(id).content, '从程序写入')
  await session.open('observation-space')
  assert.equal(session.read().store, child)
  assert.deepEqual(child.getSelection(), ['observation-source'])
  assert.deepEqual(child.getCamera(), { x: 14, y: -52, z: 1.4 })
  assert.deepEqual(session.read().store.getAllNodes().map(node => node.id), ['observation-template', 'observation-source'])
  await session.open(null)
  assert.equal(session.read().store.getNode(id).content, '从程序写入')
})
