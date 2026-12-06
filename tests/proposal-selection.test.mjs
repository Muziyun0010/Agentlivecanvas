import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { applyProjectPatch } from '../src/project.mjs'
import { proposalsForSelection } from '../src/proposal-targets.mjs'

const require = createRequire(import.meta.url)
const { CanvasProvider } = require('@canvas-harness/react')
const { outputFiles } = await build({
  stdin: { contents: `export { makeBoard } from './src/board-store.mjs'; export { WorkspaceInspector } from './src/WorkspaceInspector.jsx';
    export { CollaborationPanel } from './src/Collaboration.jsx'`, resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
  bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' }, logOverride: { 'empty-import-meta': 'silent' },
})
const module = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(require, module, module.exports)
const { WorkspaceInspector, CollaborationPanel, makeBoard } = module.exports
const world = applyProjectPatch({ id: 'selection-review', title: '选择审阅', revision: 5, nodes: [], positions: [], relations: [], messages: [] }, {
  nodes: [{ id: 'source', text: '依据' }, { id: 'nearby', text: '相关' }, { id: 'unrelated', text: '不相关' }],
  relations: [{ id: 'link', from: 'source', to: 'nearby' }],
})
const related = { id: 'targeted', actor: 'codex', basedOnRevision: 5, changes: [{ collection: 'relations', id: 'link', operation: 'update' }],
  relationEndpoints: { link: ['source', 'nearby'] } }
const other = { id: 'unrelated', actor: 'gpt', basedOnRevision: 5, changes: [{ collection: 'nodes', id: 'unrelated', operation: 'update' }] }

test('real inspector offers contextual review for nodes and edges, while the collaboration pane filters the selected context', t => {
  // The canvas hooks normally run in the browser. This render reads the same store snapshot without subscribing.
  const react = require('react')
  const { useSyncExternalStore } = react
  t.mock.method(react, 'useSyncExternalStore', (subscribe, read, serverRead) => useSyncExternalStore(subscribe, read, serverRead ?? read))
  const store = makeBoard(world, null)
  function inspector(selection) {
    store.setSelection(selection)
    const view = { world, store, scope: null }
    return renderToStaticMarkup(createElement(CanvasProvider, { store }, createElement(WorkspaceInspector, {
      view, childCounts: new Map(), reusableCounts: new Map(), proposals: [related], onReviewProposals() {},
    })))
  }
  assert.match(inspector(['source']), /aria-label="审阅 1 项相关提案">提案 1/)
  assert.match(inspector(['link']), /aria-label="审阅 1 项相关提案">提案 1/)
  assert.match(inspector(['source', 'link']), /aria-label="审阅 1 项相关提案">提案 1/)
  assert.doesNotMatch(inspector(['unrelated']), /相关提案/)

  const panel = renderToStaticMarkup(createElement(CollaborationPanel, { view: { world, projectId: world.id },
    proposalFocus: { selection: { nodes: ['source'], relations: [] }, scope: null },
    collaboration: { connected: true, participants: [], proposals: [other, related] }, onShowAllProposals() {} }))
  assert.match(panel, /选区相关提案.*1 项待审/)
  assert.match(panel, /查看全部提案/)
  assert.equal((panel.match(/class="inspect-item collaboration-proposal"/g) ?? []).length, 1)
})

test('legacy proposals use known endpoint changes and do not guess a stale relation from the current board', () => {
  const selection = { nodes: ['source'], relations: [] }
  const older = { ...related, relationEndpoints: undefined }
  assert.equal(proposalsForSelection([older], selection, world)[0].subject, 'relations:link')
  const latest = { ...world, revision: world.revision + 1 }
  assert.deepEqual(proposalsForSelection([older], selection, latest), [])
  const diff = [{ field: 'from', before: { present: true, value: 'source' }, after: { present: true, value: 'elsewhere' } }]
  const stored = { ...older, changes: [{ ...older.changes[0], diff }] }
  assert.equal(proposalsForSelection([stored], selection, latest)[0].subject, 'relations:link')
})
