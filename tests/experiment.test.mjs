import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureExperiment, defaultExperiment, ExperimentError, experimentEventLimit, experimentEvidenceText,
  experimentEventParameters, experimentFileLimit, experimentRunLength, formatExperimentFile, readExperimentFile, runExperiment,
  validateExperiment, validateExperimentRun } from '../src/experiment.mjs'
import { compareExperimentTraces } from '../src/experiment-trace-comparison.mjs'
import { createWorkbench } from '../server.mjs'

test('changing a parameter reruns a deterministic trajectory', () => {
  const baseline = runExperiment(defaultExperiment)
  const stronger = runExperiment(defaultExperiment, { stimulus: 2 })
  assert.equal(baseline.series[0].values.length, 49)
  assert.equal(baseline.series[0].values[0], 0)
  assert.equal(stronger.series[0].values[8], 2 * baseline.series[0].values[8])
  assert.ok(stronger.series[0].values[48] < stronger.series[0].values[8])
  assert.deepEqual(runExperiment(defaultExperiment, stronger.inputs), stronger)
})

test('each transition reads the previous state and the branch selected at that step', () => {
  const definition = {
    version: 1, steps: 3, parameters: [],
    states: [
      { id: 'a', initial: 1, update: 'b' },
      { id: 'b', initial: 3, update: 'a' },
    ],
    outputs: [{ id: 'readout', label: '读数', value: ['if', ['<', 'step', 4], 'a', ['/', 1, 0]] }],
  }
  assert.deepEqual(runExperiment(definition).series[0].values, [1, 3, 1, 3])
})

test('definitions and inputs obey a bounded numeric program schema', () => {
  assert.throws(() => validateExperiment({ ...defaultExperiment, steps: 241 }), ExperimentError)
  assert.throws(() => validateExperiment({ ...defaultExperiment, script: 'unexpected code' }), ExperimentError)
  const expression = Array.from({ length: 26 }).reduce(previous => ['abs', previous], 0)
  for (const value of [expression, ['fetch', 'activity'], 'constructor', ['+', 1]]) {
    assert.throws(() => validateExperiment({ ...defaultExperiment,
      outputs: [{ id: 'observation', label: '观察', value }] }), ExperimentError)
  }
  assert.throws(() => runExperiment(defaultExperiment, { stimulus: 3 }), ExperimentError)
  assert.throws(() => runExperiment(defaultExperiment, { stimulus: '1' }), ExperimentError)
  assert.throws(() => runExperiment(defaultExperiment, JSON.parse('{"__proto__":{}}')), ExperimentError)
  assert.throws(() => runExperiment({ ...defaultExperiment,
    outputs: [{ id: 'division', label: '读数', value: ['/', 1, 'step'] }] }), /第 0 步/)
})

test('experiment evidence contains reproducible inputs, source, and results', () => {
  const source = structuredClone(defaultExperiment)
  const run = captureExperiment(source, { retention: 0.5 })
  source.steps = 10
  assert.equal(run.definition.steps, 48)
  assert.equal(run.inputs.retention, 0.5)
  const stored = JSON.parse(JSON.stringify(run))
  assert.deepEqual(validateExperimentRun(stored), run)
  assert.match(experimentEvidenceText('刺激响应', run), /^刺激响应 · 实验记录\n运行 48 步/)
  stored.series[0].values[5] += 1
  assert.throws(() => validateExperimentRun(stored), /无法由实验记录重现/)
  delete stored.inputs.stimulus
  assert.throws(() => validateExperimentRun(stored), /完整输入/)
})

test('portable experiment definitions round trip without project state and replay under any result view', () => {
  for (const view of ['trace', 'table', 'summary']) {
    const presentation = { view, name: '活动残留', instructions: '改变保留系数，观察刺激停止后的活动。' }
    if (view === 'trace') presentation.defaultOutput = 'activation'
    const definition = { ...defaultExperiment, presentation }
    const imported = readExperimentFile('\uFEFF' + formatExperimentFile(definition))
    assert.deepEqual(imported, definition)
    assert.deepEqual(runExperiment(imported), runExperiment(defaultExperiment))
    assert.deepEqual(validateExperimentRun(captureExperiment(imported)).definition.presentation, presentation)
  }
  assert.deepEqual(readExperimentFile(formatExperimentFile(defaultExperiment)), defaultExperiment)
})

test('standalone imports reject oversized, nonportable, or nonstarting definitions', () => {
  assert.throws(() => readExperimentFile(' '.repeat(experimentFileLimit + 1)), /128 KiB/)
  assert.throws(() => readExperimentFile('一'.repeat(experimentFileLimit / 2)), /128 KiB/)
  assert.throws(() => readExperimentFile('{broken'), /有效的 JSON/)
  assert.throws(() => readExperimentFile(JSON.stringify(captureExperiment(defaultExperiment))), /未知字段/)
  for (const presentation of [{ view: 'external' }, { defaultOutput: 'missing' },
    { view: 'table', defaultOutput: 'activation' }, { script: 'unexpected code' }]) {
    assert.throws(() => readExperimentFile(JSON.stringify({ ...defaultExperiment, presentation })), ExperimentError)
  }
  const unusable = { ...defaultExperiment,
    outputs: [{ id: 'unstable', label: '未启动输出', value: ['/', 1, 'step'] }] }
  assert.throws(() => readExperimentFile(JSON.stringify(unusable)), /第 0 步/)
  assert.throws(() => formatExperimentFile(unusable), /第 0 步/)
})

const widget = {
  version: 2,
  presentation: { name: '交互传播', instructions: '调节输入，并按传播按钮观察状态变化。' },
  parameters: [{ id: 'gain', label: '输入', min: 0, max: 4, step: .1, default: 1 }],
  states: [{ id: 'left', initial: 1 }, { id: 'right', initial: 2 }],
  actions: [
    { id: 'spread', label: '传播', update: { left: ['+', 'right', 'gain'], right: 'left' } },
    { id: 'clear', label: '归零', update: { left: 0, right: 0 } },
  ],
  outputs: [
    { id: 'first', label: '左侧活动', value: 'left' }, { id: 'second', label: '右侧活动', value: 'right' },
    { id: 'timeline', label: '记录指针', value: 'step' },
  ],
  ui: { layout: 'grid', items: [{ type: 'readout', id: 'second' }, { type: 'parameter', id: 'gain', wide: true },
    { type: 'action', id: 'spread' }, { type: 'action', id: 'clear' }, { type: 'trace', id: 'first' }] },
}

const events = [{ type: 'set', id: 'gain', value: 3 }, { type: 'action', id: 'spread' },
  { type: 'action', id: 'spread' }, { type: 'action', id: 'clear' }]

test('widget controls drive named atomic state transitions and a deterministic ordered trajectory', () => {
  const standalone = readExperimentFile(formatExperimentFile(widget))
  assert.deepEqual(standalone, widget)
  assert.deepEqual(runExperiment(standalone, events), {
    inputs: { gain: 3 },
    series: [{ id: 'first', values: [1, 1, 5, 4, 0] }, { id: 'second', values: [2, 2, 1, 5, 0] },
      { id: 'timeline', values: [0, 1, 2, 3, 4] }],
  })
  assert.equal(runExperiment(standalone, events.slice(0, 2)).series[0].values.at(-1), 5)
})

test('widget evidence freezes and verifies its event order, inputs, and samples', () => {
  const definition = structuredClone(widget)
  const transcript = structuredClone(events)
  const run = captureExperiment(definition, transcript)
  transcript[0].value = 2
  definition.ui.items.reverse()
  assert.equal(run.events[0].value, 3)
  assert.equal(run.definition.ui.items[0].id, 'second')
  assert.equal(experimentRunLength(run), '交互 4 次')
  assert.deepEqual(validateExperimentRun(JSON.parse(JSON.stringify(run))), run)
  assert.deepEqual(validateExperimentRun(captureExperiment(widget)).events, [])
  assert.throws(() => validateExperimentRun({ ...run, inputs: { gain: 4 } }), /与事件回放不一致/)
  const reordered = [events[1], events[0], ...events.slice(2)]
  assert.throws(() => validateExperimentRun({ ...run, events: reordered }), /无法由实验记录重现/)
  assert.throws(() => validateExperimentRun({ ...run, events: undefined }), /实验交互记录/)
})

test('widget declarations and events stay inside the bounded model', () => {
  assert.throws(() => validateExperiment({ ...widget, ui: { layout: 'grid', items: [{ type: 'action', id: 'ghost' }] } }),
    /须引用已定义/)
  assert.throws(() => validateExperiment({ ...widget, ui: { layout: 'stack', items: [{ type: 'action', id: 'spread' }] } }),
    /至少需要一个读数/)
  assert.throws(() => validateExperiment({ ...widget, actions: [{ id: 'spread', label: '传播', update: { gain: 3 } }] }),
    /未知字段 gain/)
  assert.throws(() => validateExperiment({ ...widget, actions: [{ id: 'spread', label: '传播',
    update: { left: ['fetch', 'right'] } }, widget.actions[1]] }), /操作 fetch/)
  assert.throws(() => runExperiment(widget, [{ type: 'set', id: 'gain', value: 12 }]), /第 1 次交互/)
  assert.throws(() => runExperiment(widget, [{ type: 'action', id: 'ghost' }]), /已定义的动作/)
  assert.throws(() => runExperiment(widget, Array(experimentEventLimit + 1).fill(events[1])), /实验交互记录/)
  const nonstarting = { ...widget, states: [{ ...widget.states[0], initial: ['/', 1, 0] }, widget.states[1]] }
  assert.throws(() => validateExperiment(nonstarting), /第 0 次交互/)
})

const iterative = {
  version: 3,
  parameters: [{ id: 'count', label: '迭代次数', min: 0, max: 4, step: 1, default: 3 }],
  states: [{ id: 'estimate', initial: 1 }],
  functions: [
    { id: 'refine', args: ['steps', 'initial', 'target'], body:
      ['fold', 'steps', 'initial', 'index', 'estimate', ['call', 'newton', 'target', 'estimate']] },
    { id: 'newton', args: ['target', 'estimate'], body:
      ['let', 'estimate', ['+', 'estimate', ['/', 'target', 'estimate']], ['*', .5, 'estimate']] },
  ],
  actions: [{ id: 'refine', label: '求近似值', update: { estimate: ['call', 'refine', 'count', 'estimate', 9] } }],
  outputs: [{ id: 'value', label: '估计值', value: 'estimate' }],
  ui: { layout: 'stack', items: [{ type: 'parameter', id: 'count' }, { type: 'action', id: 'refine' },
    { type: 'trace', id: 'value' }] },
}
const refine = { type: 'action', id: 'refine' }

test('a v3 widget performs its own iteration and preserves one sample per input event', () => {
  const standalone = readExperimentFile(formatExperimentFile(iterative))
  assert.deepEqual(standalone, iterative)
  const transcript = [{ type: 'set', id: 'count', value: 0 }, refine,
    { type: 'set', id: 'count', value: 3 }, refine]
  let expected = 1
  for (let i = 0; i < 3; i++) expected = .5 * (expected + 9 / expected)
  const run = captureExperiment(standalone, transcript)
  assert.deepEqual(run.series[0].values, [1, 1, 1, 1, expected])
  assert.equal(run.inputs.count, 3)
  assert.equal(experimentRunLength(run), '交互 4 次')
  assert.deepEqual(validateExperimentRun(JSON.parse(JSON.stringify(run))), run)
  const changed = { ...run, events: transcript.map((event, index) => index === 2 ? { ...event, value: 1 } : event),
    inputs: { count: 1 } }
  assert.throws(() => validateExperimentRun(changed), /无法由实验记录重现/)
})

function replaceComputation(expr) {
  return { ...iterative, functions: [],
    actions: [{ ...iterative.actions[0], update: { estimate: expr } }] }
}

test('v3 local bindings are lexical and named calls are pure, checked and acyclic', () => {
  const sum = replaceComputation(['fold', 4, 0, 'index', 'value', ['+', 'index', 'value']])
  assert.deepEqual(runExperiment(sum, [refine]).series[0].values, [1, 6])
  const invalid = [
    ['let', 'bad-name', 1, 2],
    ['+', ['let', 'local', 1, 'local'], 'local'],
    ['fold', 2, 0, 'index', 'index', 'index'],
    ['fold', 'index', 0, 'index', 'value', 'value'],
    ['call', 'missing', 1],
    ['fetch', 1],
  ]
  for (const expr of invalid) assert.throws(() => validateExperiment(replaceComputation(expr)), ExperimentError)
  assert.throws(() => validateExperiment({ ...iterative, functions: [
    { id: 'readHidden', args: [], body: 'count' },
  ] }), /读取 count/)
  assert.throws(() => validateExperiment({ ...iterative, functions: [
    { id: 'a', args: [], body: ['call', 'b'] }, { id: 'b', args: [], body: ['call', 'a'] },
  ] }), /不能递归/)
  assert.throws(() => validateExperiment({ ...iterative, functions: [
    { id: 'repeat', args: ['value', 'value'], body: 'value' },
  ] }), /重复/)
  assert.throws(() => validateExperiment({ ...iterative, functions: [
    { id: 'a', args: ['value'], body: 'value' }, { id: 'b', args: [], body: ['call', 'a'] },
  ] }), /实参数量/)
  const v2 = { ...sum, version: 2 }
  delete v2.functions
  assert.throws(() => validateExperiment(v2), /操作 fold/)
})

test('v3 bounds folds, evaluates only chosen branches and shares one budget across a replay', () => {
  for (const count of [-1, 1.5, 513]) {
    const invalid = replaceComputation(['fold', count, 0, 'index', 'value', 'value'])
    assert.throws(() => runExperiment(invalid, [refine]), /第 1 次交互：fold 的迭代次数/)
  }
  assert.throws(() => runExperiment(iterative, [{ type: 'set', id: 'count', value: 9 }]), /超出范围/)
  assert.throws(() => runExperiment(iterative, [{ type: 'set', id: 'count', value: 1.5 }, refine]),
    /第 2 次交互：fold 的迭代次数/)
  const nested = ['fold', 512, 0, 'i', 'result', ['fold', 512, 'result', 'j', 'partial', 'partial']]
  assert.deepEqual(runExperiment(replaceComputation(['if', 0, nested, 7]), [refine]).series[0].values, [1, 7])
  assert.throws(() => runExperiment(replaceComputation(nested), [refine]), /第 1 次交互：实验计算超出本轮求值上限/)
  const addBatch = replaceComputation(['fold', 512, 'estimate', 'index', 'value', ['+', 'value', 1]])
  assert.equal(runExperiment(addBatch, Array(100).fill(refine)).series[0].values.at(-1), 1 + 512 * 100)
  assert.throws(() => runExperiment(addBatch, Array(160).fill(refine)), /次交互：实验计算超出本轮求值上限/)
  assert.deepEqual(runExperiment(replaceComputation(0), [refine]).series[0].values, [1, 0])
})

const activityRing = readExperimentFile(await readFile(new URL('../examples/activity-ring.experiment.json', import.meta.url), 'utf8'))
const pulse = { type: 'action', id: 'pulse' }
const advance = { type: 'action', id: 'advance' }

test('the v4 source artifact propagates 32 units with explicit deterministic inputs', () => {
  assert.deepEqual(readExperimentFile(formatExperimentFile(activityRing)), activityRing)
  const transcript = [pulse, advance, advance]
  const run = captureExperiment(activityRing, transcript)
  const [units, total] = run.series
  assert.deepEqual(units.values[0], Array(32).fill(0))
  assert.equal(units.values[1][0], 4169888526 / 2 ** 32)
  assert.equal(units.values[1].filter(value => value > 0).length, 4)
  let expected = units.values[1]
  for (const samples of units.values.slice(2)) {
    for (let tick = 0; tick < 4; tick++) {
      expected = expected.map((value, index, previous) => .75 * value + .25 * previous[(index + 31) % 32])
    }
    assert.deepEqual(samples, expected)
  }
  assert.equal(total.values[1], total.values[3])
  assert.notDeepEqual(runExperiment(activityRing, [{ type: 'set', id: 'seed', value: 13 }, pulse]).series[0].values[2], units.values[1])
  assert.deepEqual(validateExperimentRun(JSON.parse(JSON.stringify(run))), run)
  assert.match(experimentEvidenceText('传播', run), /各单元活动 32 个分量/)
  const altered = structuredClone(run)
  altered.series[0].values[3][0] += 1e-12
  assert.throws(() => validateExperimentRun(altered), /无法由实验记录重现/)
})

test('a bound vector uses replayable set events to select a wrapped stimulation site', () => {
  const target = { type: 'set', id: 'target', value: 31 }
  const transcript = [target, pulse, advance]
  const run = captureExperiment(activityRing, transcript)
  assert.deepEqual(run.events, transcript)
  assert.equal(run.inputs.target, 31)
  const stimulated = run.series[0].values[2].flatMap((value, index) => value > 0 ? [index] : [])
  assert.deepEqual(stimulated, [0, 1, 2, 31])
  assert.deepEqual(validateExperimentRun(JSON.parse(JSON.stringify(run))), run)

  const unbound = structuredClone(activityRing)
  delete unbound.ui.items.find(item => item.type === 'vector').select
  delete unbound.parameters.find(parameter => parameter.id === 'target').integer
  assert.deepEqual(runExperiment(unbound, transcript).series, run.series)
})

test('vector selection requires a declared zero-based integer input matching the output length', () => {
  for (const change of [{ integer: undefined }, { min: -1 }, { max: 30 }, { step: 2 }]) {
    const invalid = structuredClone(activityRing)
    Object.assign(invalid.parameters.find(parameter => parameter.id === 'target'), change)
    assert.throws(() => validateExperiment(invalid), /向量选择须绑定/)
  }
  const undeclared = structuredClone(activityRing)
  undeclared.ui.items.find(item => item.type === 'vector').select = 'missing'
  assert.throws(() => validateExperiment(undeclared), /向量选择须绑定/)
  assert.throws(() => runExperiment(activityRing, [{ type: 'set', id: 'target', value: 0.5 }]), /参数 target 须为整数/)
  assert.throws(() => runExperiment(activityRing, [{ type: 'set', id: 'target', value: 32 }]), /参数 target 超出范围/)
})

const spatialField = {
  version: 4,
  parameters: [
    { id: 'x', label: '横坐标', min: 0, max: 2, step: 1, default: 0, integer: true },
    { id: 'y', label: '纵坐标', min: 0, max: 1, step: 1, default: 0, integer: true },
  ],
  actions: [],
  outputs: [{ id: 'units', label: '单元活动' }, { id: 'clock', label: '交互次数' }],
  ui: { layout: 'stack', items: [{ type: 'field', id: 'units', columns: 3, select: { x: 'x', y: 'y' }, range: [0, 1] }] },
  program: { language: 'workbench/1', source: '(output units 6 (generate 6 i (= i (+ x (* 3 y))))) (output clock step)' },
}

test('spatial coordinates are applied in one event ordinal and replayed exactly', () => {
  assert.deepEqual(readExperimentFile(formatExperimentFile(spatialField)), spatialField)
  const point = { type: 'set-many', values: { x: 2, y: 1 } }
  assert.deepEqual(experimentEventParameters(point), [['x', 2], ['y', 1]])
  assert.deepEqual(experimentEventParameters({ type: 'action', id: 'unused' }), [])
  const run = captureExperiment(spatialField, [point])
  assert.deepEqual(run.inputs, point.values)
  assert.deepEqual(run.series, [
    { id: 'units', values: [[1, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 1]] },
    { id: 'clock', values: [0, 1] },
  ])
  assert.deepEqual(validateExperimentRun(JSON.parse(JSON.stringify(run))), run)
  const other = captureExperiment(spatialField, [{ ...point, values: { x: 2, y: 0 } }])
  const comparison = compareExperimentTraces(run, other)
  assert.equal(comparison.sameConditions, false)
  assert.equal(comparison.firstDifferentEvent, 1)
  assert.deepEqual(comparison.firstDifference, { index: 1, ids: ['units'] })
  const reordered = captureExperiment(spatialField, [{ ...point, values: { y: 1, x: 2 } }])
  assert.equal(compareExperimentTraces(run, reordered).firstDifferentEvent, null)
  const changed = structuredClone(run)
  changed.events[0].values.x = 1
  assert.throws(() => validateExperimentRun(changed), /输入与事件回放不一致/)
  const older = { ...widget, parameters: [...widget.parameters, { id: 'other', label: '另一个输入', min: 0, max: 1, step: 1, default: 0 }] }
  const twoInputs = captureExperiment(older, [{ type: 'set-many', values: { gain: 2, other: 1 } }, { type: 'action', id: 'spread' }])
  assert.deepEqual(twoInputs.inputs, { gain: 2, other: 1 })
  assert.deepEqual(twoInputs.series[0].values, [1, 1, 4])
  assert.equal(validateExperimentRun(twoInputs), twoInputs)
})

test('spatial field shape, display range, and joint input share the normal model validation', () => {
  const [field] = spatialField.ui.items
  const withField = item => ({ ...spatialField, ui: { ...spatialField.ui, items: [item] } })
  const { select, range, ...passive } = field
  assert.deepEqual(validateExperiment(withField(passive)), withField(passive))
  for (const columns of [0, 1, 4, 6, 2.5, null, { toString: 1, valueOf: 1 }]) {
    assert.throws(() => validateExperiment(withField({ ...field, columns })), /至少两行和两列/)
  }
  assert.throws(() => validateExperiment(withField({ ...field, id: 'clock' })), /引用向量输出/)
  for (const select of [{ x: 'x', y: 'x' }, { x: 'y', y: 'x' }, { x: 'x' }, { x: 'x', y: 'unknown' }]) {
    assert.throws(() => validateExperiment(withField({ ...field, select })), /整数坐标参数/)
  }
  for (const range of [[1, 1], [1, 0], [-1e308, 1e308], [0, Infinity], [0], ['0', 1]]) {
    assert.throws(() => validateExperiment(withField({ ...field, range })), /色阶范围/)
  }
  assert.throws(() => validateExperiment({ ...widget, ui: { layout: 'stack', items: [passive] } }), ExperimentError)
  for (const values of [{}, { x: 2 }, { x: 2, unknown: 1 }, { x: 2, y: .5 }, { x: 3, y: 1 }, [2, 1], null]) {
    assert.throws(() => runExperiment(spatialField, [{ type: 'set-many', values }]), /第 1 次交互/)
  }
  assert.throws(() => runExperiment(spatialField, [{ type: 'set-many', values: { x: 1, y: 1 }, value: 3 }]), /未知字段 value/)
})

function sourceWidget(source, lengthOutputs = ['units']) {
  return { version: 4, parameters: [], actions: [{ id: 'advance', label: '推进' }],
    outputs: lengthOutputs.map(id => ({ id, label: id })),
    ui: { layout: 'stack', items: [{ type: 'vector', id: lengthOutputs[0] }] },
    program: { language: 'workbench/1', source } }
}

test('delayed credit holds the timeline fixed across timing, matched, missing and mismatched feedback', async () => {
  const source = await readFile(new URL('../examples/delayed-credit.experiment.json', import.meta.url), 'utf8')
  const definition = readExperimentFile(source)
  const events = ['advance', 'advance', 'advance', 'distractor', 'advance', 'advance',
    'timing', 'matched', 'missing', 'mismatched'].map(id => ({ type: 'action', id }))
  const archive = captureExperiment(definition, events)
  const { clock, causalEligibility, distractorEligibility, credit } = Object.fromEntries(
    archive.series.map(({ id, values }) => [id, values]),
  )
  assert.deepEqual(clock, [0, 1, 2, 3, 3, 4, 5, 5, 5, 5, 5])
  assert.deepEqual(distractorEligibility.slice(0, 5), [0, 0, 0, 0, 1])
  const causal = causalEligibility[6], distractor = distractorEligibility[6]
  assert.ok(Math.abs(causal - Math.exp(-1)) < 1e-14)
  assert.ok(Math.abs(distractor - Math.exp(-0.4)) < 1e-14)
  assert.ok(causal < distractor)
  assert.deepEqual(causalEligibility.slice(-4), [causal, causal, causal, causal])
  assert.deepEqual(distractorEligibility.slice(-4), [distractor, distractor, distractor, distractor])
  assert.deepEqual(credit.slice(-4), [[causal, distractor], [causal, 0], [0, 0], [0, distractor]])

  const saved = JSON.parse(JSON.stringify(archive))
  assert.deepEqual(saved.events, events)
  assert.deepEqual(saved.definition, definition)
  assert.deepEqual(validateExperimentRun(saved), archive)
  assert.deepEqual(runExperiment(saved.definition, saved.events).series, archive.series)
})

test('v4 enforces source syntax, vector shape, seeded operation and aggregate limits', () => {
  for (const code of ['(output units 32', '(import host)', '(fn danger (x) (fetch x))',
    '(state value (sin 1))', '(state value (at (generate 2 i i) -1))',
    '(state value (random 2.5 1))', '(state value (generate 129 i 0))',
    '(state value (+ 1 (generate 2 i i)))', '(state value 3 (generate 2 i i))']) {
    const source = `(action advance (value value)) (output units 1 (generate 1 i 0)) ${code}`
    assert.throws(() => validateExperiment(sourceWidget(source)), ExperimentError)
  }
  const program = source => ({ ...activityRing, program: { ...activityRing.program, source } })
  assert.throws(() => validateExperiment(program(';'.repeat(32_769))), /32 KiB/)
  assert.throws(() => validateExperiment(program('x '.repeat(2049))), /词元上限/)
  assert.throws(() => validateExperiment({ ...activityRing, program: { ...activityRing.program, language: 'javascript' } }),
    /组件程序语言/)
  assert.throws(() => validateExperiment({ ...activityRing, ui: { layout: 'stack', items: [{ type: 'trace', id: 'units' }] } }),
    /界面元素须引用/)
  assert.throws(() => runExperiment(activityRing, [{ type: 'set', id: 'seed', value: .5 }, pulse]), /32 位无符号整数/)
  const costly = sourceWidget(`(state values 128 (generate 128 i 0))
    (action advance (values (fold 512 values epoch buffer (generate 128 i (+ 1 (at buffer i))))))
    (output units 128 values)`)
  assert.throws(() => runExperiment(costly, [advance]), /本轮求值上限/)
  const ids = ['first', 'second', 'third', 'fourth']
  const large = sourceWidget(`(state values 128 (generate 128 i 0))
    (action advance (values values)) ${ids.map(id => `(output ${id} 128 values)`).join(' ')}`, ids)
  assert.equal(runExperiment(large, Array(63).fill(advance)).series[0].values.length, 64)
  assert.throws(() => runExperiment(large, Array(64).fill(advance)), /本轮记录上限/)
})

test('v3 and v4 evidence survive normal save and restart, and invalid replay writes nothing', async t => {
  const parent = fileURLToPath(new URL('../data/', import.meta.url))
  await mkdir(parent, { recursive: true })
  const directory = await mkdtemp(join(parent, 'experiment-test-'))
  const database = join(directory, 'experiment.sqlite')
  let server
  async function start() {
    server = createWorkbench({ database })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return `http://127.0.0.1:${server.address().port}/api/project`
  }
  async function close() {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
  }
  t.after(async () => {
    await close()
    await unlink(database)
    await rmdir(directory)
  })
  async function patch(url, body) {
    return fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  }

  const url = await start()
  const { revision } = await (await fetch(url)).json()
  const run = captureExperiment(iterative, [refine])
  const evidence = { id: 'iteration-evidence', text: '迭代记录', kind: 'evidence', experimentRun: run,
    sources: [{ id: 'experiment', label: '牛顿迭代', objectId: 'iteration' }] }
  const ringRun = captureExperiment(activityRing, [{ type: 'set', id: 'target', value: 31 }, pulse, advance])
  const ringEvidence = { id: 'ring-evidence', text: '传播记录', kind: 'evidence', experimentRun: ringRun,
    sources: [{ id: 'experiment', label: '活动传播', objectId: 'activity-ring' }] }
  const saved = await patch(url, { revision, nodes: [
    { id: 'iteration', text: '牛顿迭代', kind: 'experiment', experiment: iterative }, evidence,
    { id: 'activity-ring', text: '活动传播', kind: 'experiment', experiment: activityRing }, ringEvidence,
  ] })
  assert.equal(saved.status, 200)
  const snapshot = await saved.json()
  await close()
  const nextUrl = await start()
  const restored = await (await fetch(nextUrl)).json()
  assert.deepEqual(restored, snapshot)
  assert.deepEqual(restored.nodes.find(node => node.id === 'iteration').experiment, iterative)
  assert.deepEqual(restored.nodes.find(node => node.id === 'activity-ring').experiment, activityRing)
  assert.deepEqual(validateExperimentRun(restored.nodes.find(node => node.id === evidence.id).experimentRun), run)
  assert.deepEqual(validateExperimentRun(restored.nodes.find(node => node.id === ringEvidence.id).experimentRun), ringRun)
  const altered = { ...run, series: [{ id: 'value', values: [1, 40] }] }
  const rejected = await patch(nextUrl, { revision: restored.revision, nodes: [{ ...evidence, experimentRun: altered }] })
  assert.equal(rejected.status, 400)
  const changedVector = structuredClone(ringRun)
  changedVector.series[0].values[2][0] += 1e-12
  const rejectedVector = await patch(nextUrl, { revision: restored.revision,
    nodes: [{ ...ringEvidence, experimentRun: changedVector }] })
  assert.equal(rejectedVector.status, 400)
  assert.deepEqual(await (await fetch(nextUrl)).json(), restored)
})
