import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { applyProjectPatch, defaultPlacement, resolveObject } from '../src/project.mjs'
import { objectDragType, transferObjects } from '../src/research-actions.mjs'

const { outputFiles: [bundle] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/SpaceNavigator.jsx', import.meta.url))], bundle: true,
  jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
})
const require = createRequire(import.meta.url)
const module = { exports: {} }
let hooks, hookIndex
const react = {
  ...require('react'),
  useState(initial) {
    const index = hookIndex++
    if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
    return [hooks[index], value => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }]
  },
  useMemo: compute => compute(),
  useRef: current => ({ current }),
  useEffect() {},
}
new Function('require', 'module', 'exports', bundle.text)(name =>
  name === 'react' ? react : name === '@canvas-harness/react' ? { useSelection: () => [] } : require(name), module, module.exports)
const { SpaceNavigator } = module.exports

const node = (id, parentId = null) => ({ id, parentId, text: id, kind: 'note', stable: false })
const world = { schemaVersion: 1, id: 'lab', title: '研究项目', revision: 1, groups: [], messages: [], threads: [], relations: [],
  nodes: [node('origin'), node('sibling'), node('deep', 'sibling'), node('part', 'origin'),
    node('second', 'origin'), node('child', 'part'), { id: 'alias', parentId: 'origin', sourceId: 'part' }] }
world.positions = world.nodes.map((item, index) => ({ ...defaultPlacement, id: item.id, x: index * 200 }))
const objects = new Map(world.nodes.map(item => [item.id, item]))
const byParent = new Map()
for (const item of world.nodes) {
  const children = byParent.get(item.parentId) ?? []
  children.push(resolveObject(item, objects))
  byParent.set(item.parentId, children)
}

function find(tree, predicate) {
  if (Array.isArray(tree)) return tree.map(child => find(child, predicate)).find(Boolean)
  if (!tree?.props) return undefined
  if (predicate(tree)) return tree
  if (tree.type?.name === 'OutlineBranch') return find(tree.type(tree.props), predicate)
  return find(tree.props.children, predicate)
}

function navigator(draggedIds) {
  const slots = []
  let saved, transfer
  const props = {
    world, scope: 'origin', byParent, trail: [objects.get('origin')], visible: true, draggedIds,
    close() { props.visible = false },
    onTransfer(ids, destination) {
      transfer = { ids, destination }
      saved = applyProjectPatch(world, transferObjects(world, ids, destination, false))
    },
  }
  function render() {
    hooks = slots
    hookIndex = 0
    return SpaceNavigator(props)
  }
  return {
    render, props,
    get saved() { return saved },
    get transfer() { return transfer },
    selectProject: () => find(render(), element => element.props.children === '整个项目').props.onClick(),
    expand: id => find(render(), element => element.props.label === '展开 ' + id).props.onClick(),
    row(id) {
      const branch = find(render(), element => element.type?.name === 'OutlineBranch' && element.props.node.id === id)
      return find(branch.type(branch.props), element => element.props.className === 'nav-item')
    },
    parentRow: () => find(render(), element => element.props.className === 'nav-root'),
    query: value => find(render(), element => element.type === 'input').props.onChange({ target: { value } }),
  }
}

function dragEvent(ids, projectId = world.id, relatedTarget = null) {
  return {
    currentTarget: { contains: target => target === 'inside' },
    dataTransfer: {
      types: [objectDragType],
      getData: type => type === objectDragType ? JSON.stringify({ ids, projectId }) : '',
    },
    relatedTarget,
    preventDefault() { this.accepted = true },
    stopPropagation() { this.handled = true },
  }
}

test('project tree accepts the exact selection in a nested sibling and removes the active drop line on leave', () => {
  const n = navigator(['part', 'second'])
  n.selectProject()
  n.expand('sibling')
  const inspect = dragEvent(['part', 'second'])
  // The browser withholds the transfer data until drop.
  inspect.dataTransfer.getData = () => ''
  n.row('deep').props.onDragOver(inspect)
  assert.equal(inspect.accepted, true)
  assert.equal(inspect.dataTransfer.dropEffect, 'move')
  assert.equal(n.row('deep').props['data-drop-hover'], true)
  n.row('deep').props.onDragLeave(dragEvent([], world.id, 'inside'))
  assert.equal(n.row('deep').props['data-drop-hover'], true)
  n.row('deep').props.onDragLeave(dragEvent([]))
  assert.equal(n.row('deep').props['data-drop-hover'], undefined)

  for (const event of [dragEvent(['part'], world.id), dragEvent(['part', 'second'], 'other-project')]) {
    n.row('deep').props.onDrop(event)
    assert.equal(event.accepted, undefined)
    assert.equal(n.saved, undefined)
  }
  const drop = dragEvent(['part', 'second'])
  n.row('deep').props.onDrop(drop)
  assert.equal(drop.handled, true)
  assert.deepEqual(n.transfer, { ids: ['part', 'second'], destination: 'deep' })
  assert.equal(n.saved.nodes.find(item => item.id === 'part').parentId, 'deep')
  assert.equal(n.saved.nodes.find(item => item.id === 'second').parentId, 'deep')
  assert.equal(n.saved.nodes.find(item => item.id === 'child').parentId, 'part')
  assert.equal(n.saved.nodes.find(item => item.id === 'alias').sourceId, 'part')
})

test('self, descendant, reusable views of self, and current space cannot accept the drag', () => {
  const n = navigator(['part'])
  n.selectProject()
  n.expand('part')
  assert.equal(n.row('part').props.onDrop, undefined)
  assert.equal(n.row('child').props.onDrop, undefined)
  assert.equal(n.row('alias').props.onDrop, undefined)
  assert.equal(n.row('origin').props.onDrop, undefined)
  assert.throws(() => transferObjects(world, ['part'], 'child', false), /自己的子空间/)

  const alias = navigator(['alias'])
  assert.equal(alias.row('alias').props.onDrop, undefined)
  alias.selectProject()
  alias.row('sibling').props.onDrop(dragEvent(['alias']))
  assert.equal(alias.saved.nodes.find(item => item.id === 'alias').parentId, 'sibling')
  assert.equal(alias.saved.nodes.find(item => item.id === 'part').parentId, 'origin')
})

test('parent and search results remain direct targets, and Escape still closes the navigator', () => {
  const n = navigator(['second'])
  n.parentRow().props.onDrop(dragEvent(['second']))
  assert.equal(n.saved.nodes.find(item => item.id === 'second').parentId, null)

  const search = navigator(['second'])
  search.query('deep')
  const result = find(search.render(), element => element.props.className === 'nav-result')
  result.props.onDrop(dragEvent(['second']))
  assert.equal(search.saved.nodes.find(item => item.id === 'second').parentId, 'deep')
  search.render().props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: false } })
  assert.equal(search.render(), null)
  search.props.visible = true
  assert.ok(search.render())
})
