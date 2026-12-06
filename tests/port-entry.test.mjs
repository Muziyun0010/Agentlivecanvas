import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyProjectPatch } from '../src/project.mjs'

const require = createRequire(import.meta.url)
const { CanvasProvider } = require('@canvas-harness/react')
const { outputFiles } = await build({
  stdin: { contents: `export { makeBoard } from './src/board-store.mjs';
    export { WorkspaceInspector } from './src/WorkspaceInspector.jsx';
    export { PortEditor, requestPortRemoval } from './src/EditorControls.jsx'`, resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
  bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' }, logOverride: { 'empty-import-meta': 'silent' },
})
const module = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(require, module, module.exports)
const { makeBoard, WorkspaceInspector, PortEditor, requestPortRemoval } = module.exports
const output = { id: 'check-out', name: '输出记录', direction: 'out', side: 'right', offset: .32 }
const single = { id: 'my-in', name: '输入记录', direction: 'in', side: 'left', offset: .32 }
const world = applyProjectPatch({ id: 'ports-test', title: '端口测试', revision: 0, nodes: [], positions: [], relations: [], messages: [] }, {
  nodes: [{ id: 'source', text: '源记录', ports: [output, single] }, { id: 'room', text: '子空间' }, { id: 'to', text: '目标' },
    { id: 'reuse', sourceId: 'source', parentId: 'room' }, { id: 'remote', parentId: 'room', text: '另一个目标' },
    { id: 'one', text: '一个端口', ports: [single] }],
  relations: [{ id: 'local-link', from: 'source', fromPort: output.id, to: 'to' },
    { id: 'remote-link', from: 'reuse', fromPort: output.id, to: 'remote' }],
})

test('the same deletion action discloses every connection before sending its exact confirmed IDs', async () => {
  const calls = []
  const edit = (id, action) => { calls.push([id, action]); return Promise.resolve(true) }
  assert.equal(await requestPortRemoval(world, 'reuse', output, edit, message => {
    assert.match(message, /输出记录.*2 条连接/)
    return false
  }), false)
  assert.deepEqual(calls, [])
  assert.equal(await requestPortRemoval(world, 'reuse', output, edit, () => true), true)
  assert.deepEqual(calls[0], ['reuse', { type: 'remove', portId: output.id, connectedIds: ['local-link', 'remote-link'] }])
  assert.equal(await requestPortRemoval(world, 'source', single, edit, () => assert.fail('Unconnected port required confirmation')), true)
  assert.deepEqual(calls[1], ['source', { type: 'remove', portId: single.id, connectedIds: [] }])
})

test('the actual inspector opens the port section, shows deletion, and offers arrangement for one port', t => {
  const react = require('react')
  const { useSyncExternalStore } = react
  t.mock.method(react, 'useSyncExternalStore', (subscribe, read, serverRead) => useSyncExternalStore(subscribe, read, serverRead ?? read))
  const store = makeBoard(world, 'room')
  store.setSelection(['reuse'])
  const inspector = renderToStaticMarkup(createElement(CanvasProvider, { store }, createElement(WorkspaceInspector, {
    view: { world, store, scope: 'room' }, childCounts: new Map(), reusableCounts: new Map(),
    portFocus: { id: 'reuse', portId: output.id }, editNodePort() {},
  })))
  assert.match(inspector, /aria-expanded="true"[^>]*>[^<]*<svg[^>]*>.*?<\/svg><span>端口<\/span>/)
  assert.match(inspector, /data-editor-port-id="check-out"/)
  assert.match(inspector, /aria-label="删除端口 输出记录，关联 2 条连接"[^>]*><svg[^>]*>.*?<\/svg>删除/)
  assert.match(inspector, /<div class="port-heading" tabindex="-1"/)

  const singlePort = renderToStaticMarkup(createElement(PortEditor, { world, node: world.nodes.find(node => node.id === 'one'), editNodePort() {} }))
  assert.match(singlePort, /自动排列端口/)
})
