import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { captureExperiment, readExperimentFile, runExperiment } from '../src/experiment.mjs'

const { outputFiles: [bundle] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/Experiment.jsx', import.meta.url))], bundle: true,
  jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' }, logOverride: { 'empty-import-meta': 'silent' },
})
const require = createRequire(import.meta.url)
const module = { exports: {} }
let hooks
const react = {
  ...require('react'),
  useState(initial) {
    const { values } = hooks
    const index = hooks.index++
    if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial
    return [values[index], next => { values[index] = typeof next === 'function' ? next(values[index]) : next }]
  },
  useMemo: compute => compute(),
  useEffect() {},
}
new Function('require', 'module', 'exports', bundle.text)(name => name === 'react' ? react : require(name), module, module.exports)
const { Experiment, ExperimentRun } = module.exports

const definition = readExperimentFile(JSON.stringify({
  version: 4,
  parameters: [
    { id: 'x', label: '横向', min: 0, max: 2, step: 1, integer: true, default: 0 },
    { id: 'y', label: '纵向', min: 0, max: 1, step: 1, integer: true, default: 0 },
  ],
  actions: [], outputs: [{ id: 'activity', label: '活动', unit: 'Hz' }],
  program: { language: 'workbench/1', source: '(output activity 6 (generate 6 i (* 0.5 (+ i (+ x (* 3 y))))))' },
  ui: { layout: 'grid', items: [{ type: 'field', id: 'activity', columns: 3, range: [0, 2], select: { x: 'x', y: 'y' } }] },
}))

function render(Component, props, values = []) {
  hooks = { values, index: 0 }
  try { return Component(props) }
  finally { hooks = undefined }
}

function find(tree, predicate) {
  if (Array.isArray(tree)) return tree.map(child => find(child, predicate)).find(Boolean)
  return tree?.props && (predicate(tree) ? tree : find(tree.props.children, predicate))
}

function component(tree, name) {
  return find(tree, item => item.type?.name === name)
}

function at(tree, index) {
  return find(tree, item => item.props['data-field-index'] === index)
}

function gridCell(tree, index) {
  const grid = find(tree, item => item.props.role === 'grid')
  const row = grid.props.children[Math.floor(index / 3)]
  return row.props.children[index % 3]
}

function layoutOfWidget(definition, slots) {
  const widget = component(render(Experiment, { definition }), 'WidgetExperiment')
  return component(render(widget.type, widget.props, slots), 'WidgetLayout')
}

function fieldOfLayout(layout) {
  const item = component(render(layout.type, layout.props), 'ExperimentField')
  return { item, field: render(item.type, item.props) }
}

test('click and keyboard navigation of a field write complete coordinate pairs to the live experiment queue', () => {
  const start = runExperiment(definition)
  const slots = [{ events: [], queue: [], archivedCount: 0, run: start }]
  let { field } = fieldOfLayout(layoutOfWidget(definition, slots))
  assert.equal(at(field, 0).props.tabIndex, 0)
  assert.equal(at(field, 5).props['aria-label'], '横向 2，纵向 1 · 2.5 Hz')
  assert.equal(gridCell(field, 5).props.style['--field-tone'], '87%')

  let clickedFocus
  at(field, 4).props.onClick({ currentTarget: { focus: options => { clickedFocus = options } } })
  assert.deepEqual(clickedFocus, { preventScroll: true })
  assert.deepEqual(slots[0].queue, [{ type: 'set-many', values: { x: 1, y: 1 } }])
  ;({ field } = fieldOfLayout(layoutOfWidget(definition, slots)))
  assert.equal(gridCell(field, 4).props['aria-selected'], true)
  assert.equal(at(field, 4).props.tabIndex, 0)

  let focusedSelector
  const event = {
    key: 'ArrowLeft', nativeEvent: { isComposing: false },
    stopPropagation() { this.stopped = true }, preventDefault() { this.prevented = true },
    currentTarget: { closest: () => ({ querySelector: selector => ({ focus: () => { focusedSelector = selector } }) }) },
  }
  at(field, 4).props.onKeyDown(event)
  assert.equal(event.stopped, true)
  assert.equal(event.prevented, true)
  assert.equal(focusedSelector, '[data-field-index="3"]')
  assert.deepEqual(slots[0].queue, [
    { type: 'set-many', values: { x: 1, y: 1 } },
    { type: 'set-many', values: { x: 0, y: 1 } },
  ])
  const archive = captureExperiment(definition, slots[0].queue)
  assert.equal(archive.events.length, 2)
  assert.deepEqual(archive.inputs, { x: 0, y: 1 })
  assert.equal(archive.series[0].values.length, 3)
})

test('archived and unbound fields render exact readings without an active model action', () => {
  const archive = captureExperiment(definition, [{ type: 'set-many', values: { x: 2, y: 1 } }])
  const replay = component(render(ExperimentRun, { run: archive }), 'WidgetReplay')
  const replayMarkup = render(replay.type, replay.props)
  const caption = find(replayMarkup, item => item.type === 'output')
  assert.equal(caption.props.children.at(-1), '横向 2 · 纵向 1')
  const { item, field } = fieldOfLayout(component(replayMarkup, 'WidgetLayout'))
  assert.deepEqual(item.props.values, archive.series[0].values.at(-1))
  assert.equal(gridCell(field, 5).props['aria-selected'], true)
  assert.equal(gridCell(field, 5).props['aria-label'], '横向 2，纵向 1 · 5 Hz')
  assert.equal(gridCell(field, 5).props.style['--field-tone'], '87%')
  assert.equal(find(field, element => element.type === 'button'), undefined)

  const unbound = structuredClone(definition)
  delete unbound.ui.items[0].select
  delete unbound.ui.items[0].range
  const start = runExperiment(unbound)
  const { item: display } = fieldOfLayout(layoutOfWidget(unbound, [{ events: [], queue: [], archivedCount: 0, run: start }]))
  assert.deepEqual(display.props.range, [0, 2.5])
  assert.equal(display.props.onSelect, undefined)
})
