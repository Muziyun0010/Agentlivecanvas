import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describeChanges } from '../server-project-history.mjs'
import { proposalStructure } from '../server-proposal-structure.mjs'
import { applyProjectPatch, defaultPlacement } from '../src/project.mjs'
import { defaultPorts } from '../src/editor-model.mjs'

const require = createRequire(import.meta.url)
const { ProposalStructureComparison: View, ProposalStructure } = await build({
  entryPoints: [fileURLToPath(new URL('../src/ProposalStructure.jsx', import.meta.url))],
  bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' },
}).then(({ outputFiles }) => {
  const module = { exports: {} }
  new Function('require', 'module', 'exports', outputFiles[0].text)(require, module, module.exports)
  return module.exports
})

const node = (id, text, parentId = null) => ({ id, parentId, kind: 'note', stable: false, text })
const position = (id, x, extra) => ({ ...defaultPlacement, id, x, ...extra })
const base = {
  id: 'proposal-review', title: '提案审阅', revision: 7,
  nodes: [node('current', '已有对象'), node('room', '实验空间'), node('inside', '局部依据', 'room')],
  positions: [position('current', 0), position('room', 550), position('inside', 180)],
  groups: [], relations: [], messages: [], threads: [],
}

test('review opened from a canvas target starts on the matching subject', () => {
  const patch = { revision: base.revision, nodes: [{ id: 'current', text: '提案正文' }],
    relations: [{ id: 'related-link', from: 'current', to: 'room', label: '选区相关新连线' }] }
  const detail = { id: 'selection-proposal', basedOnRevision: base.revision, reviewId: 'review-id',
    changes: describeChanges(base, applyProjectPatch(base, patch)) }
  const objects = new Map(base.nodes.map(row => [row.id, row]))
  const markup = renderToStaticMarkup(createElement(ProposalStructure, { detail, world: base, objects,
    initialSubject: 'relations:related-link', initialScope: null, read() {} }))
  assert.match(markup, /<details class="pane-fold proposal-structure" open="">/)
  assert.match(markup, /<span class="choice-value">新增连线 · 选区相关新连线<\/span>/)
  assert.match(markup, /正在读取提案依据/)
})

function compare(world, patch, collection, subjectId, current = world) {
  const change = { revision: world.revision, ...patch }
  const proposal = JSON.parse(JSON.stringify({ basedOnRevision: world.revision, patch: change, actor: 'codex',
    changes: describeChanges(world, applyProjectPatch(world, change)) }))
  const projection = proposalStructure(proposal, current, { collection, subjectId }, () => world)
  assert.equal(projection.status, 'ready')
  return renderToStaticMarkup(createElement(View, {
    projection, world: current, objects: new Map(current.nodes.map(row => [row.id, row])), onLocate() {},
  }))
}

test('the two proposal maps share one scale and an ID later added to the live project stays unlocatable in the proposal', () => {
  const current = { ...base, revision: 8, nodes: [...base.nodes, node('proposed', '其他研究者新增的同名对象')],
    positions: [...base.positions, position('proposed', 100)] }
  const ui = compare(base, { nodes: [node('proposed', '候选对象')], positions: [position('proposed', 1400)] }, 'nodes', 'proposed', current)
  const maps = [...ui.matchAll(/<svg viewBox="0 0 144 96"[^>]*>(.*?)<\/svg>/g)].map(match => match[1])
  assert.equal(maps.length, 2)
  const anchor = map => /<g data-focus="false" data-shared="false" transform="([^"]+)"/.exec(map)?.[1]
  assert.ok(anchor(maps[0]))
  assert.equal(anchor(maps[0]), anchor(maps[1]))
  assert.match(maps[1], /data-operation="add"/)
  assert.match(ui, /提案依据 r7/)
  assert.match(ui, /当前项目为 r8/)
  assert.match(ui, /候选对象/)
  assert.doesNotMatch(ui, /在当前画布定位 候选对象/)
})

test('moving an existing object shows both scopes and locating it stays independent of the proposed destination', () => {
  const ui = compare(base, { nodes: [{ id: 'current', parentId: 'room' }] }, 'nodes', 'current')
  assert.match(ui, /role="combobox" aria-label="受影响空间"/)
  assert.match(ui, /role="option"[^>]*aria-selected="true"[^>]*>根空间<\/div>/)
  assert.match(ui, /role="option"[^>]*aria-selected="false"[^>]*>实验空间<\/div>/)
  assert.match(ui, /对象位于另一空间/)
  assert.match(ui, /在当前画布定位 已有对象/)
})

test('a currently folded object can be reviewed without an action that would unfold its group', () => {
  const world = { ...base, groups: [{ id: 'group', scope: null, name: '实验材料', collapsed: true }],
    positions: [position('current', 0, { groups: ['group'] }), ...base.positions.slice(1)] }
  const ui = compare(world, { nodes: [{ id: 'current', text: '改写内容' }] }, 'nodes', 'current')
  assert.match(ui, /当前位于折叠编组/)
  assert.doesNotMatch(ui, /在当前画布定位/)

  const grouping = compare(world, { groups: [{ id: 'group', collapsed: false }] }, 'groups', 'group')
  assert.match(grouping, /实验材料 · 1 个成员 · 已折叠/)
  assert.equal((grouping.match(/class="canvas-structure-group"/g) ?? []).length, 2)
})

test('a route-only proposal renders its persisted control point and port geometry without decorative arrows', () => {
  const world = { ...base, nodes: [{ ...base.nodes[0], ports: [...defaultPorts,
    { id: 'lower', side: 'bottom', offset: 0.25, direction: 'out', name: '' }] }, ...base.nodes.slice(1)],
  relations: [{ id: 'link', from: 'current', to: 'room', fromPort: 'lower', label: '', path: 'straight' }] }
  const ui = compare(world, { relations: [{ id: 'link', path: 'polyline', control: [{ x: 180, y: 380 }],
    line: 'dash', direction: 'both' }] }, 'relations', 'link')
  const lines = [...ui.matchAll(/<polyline points="([^"]+)"([^>]+)/g)]
  assert.equal(lines.length, 2)
  const [straight, bent] = lines.map(([, points]) => points.split(' '))
  assert.equal(straight.length, 2)
  assert.equal(bent.length, 3)
  assert.equal(straight[0], bent[0])
  assert.equal(straight.at(-1), bent.at(-1))
  assert.doesNotMatch(lines[0][2], /marker-start|marker-end/)
  assert.match(lines[1][2], /stroke-dasharray="3 2"/)
  assert.doesNotMatch(lines[1][2], /marker-start|marker-end/)
})

test('a cross-space relation is shown at the local endpoint and identifies the other space', () => {
  const ui = compare(base, { relations: [{ id: 'link', from: 'current', to: 'inside', crossSpace: true,
    direction: 'forward', label: '依据' }] }, 'relations', 'link')
  const lines = [...ui.matchAll(/<polyline points="([^"]+)"([^>]+)/g)]
  assert.equal(lines.length, 1)
  assert.equal(lines[0][1].split(' ').length, 2)
  assert.match(lines[0][2], /stroke-dasharray="3 2"/)
  assert.doesNotMatch(lines[0][2], /marker-start|marker-end/)
  assert.match(ui, /已有对象 → 局部依据 · 依据 · 跨空间/)
  assert.match(ui, /role="option"[^>]*>实验空间<\/div>/)
})
