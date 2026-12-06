import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { compareBranchExperiments } from '../server-branch-experiments.mjs'
import { captureExperiment, defaultExperiment, readExperimentFile } from '../src/experiment.mjs'
import { InputError } from '../src/project.mjs'

const world = (...nodes) => ({ nodes })
const experiment = (id, definition = defaultExperiment) => ({ id, text: id, kind: 'experiment', experiment: definition })
const evidence = (id, objectId, experimentRun) => ({
  id, text: id, kind: 'evidence', experimentRun, sources: [{ id: 'experiment', label: '归档实验', objectId }],
})
const archiveAt = (run, day) => ({ ...run, recordedAt: new Date(Date.UTC(2026, 0, day)).toISOString() })

test('retains archived experiment lineages beyond deletion and pages their evidence without importing unrelated runs', () => {
  const oldRun = archiveAt(captureExperiment(defaultExperiment), 1)
  const baseline = evidence('baseline', 'archived-alias', oldRun)
  const historic = world(experiment('shared'), { id: 'archived-alias', sourceId: 'shared' })
  const fork = world(baseline)
  const original = world(experiment('branch-only'), evidence('unrelated', 'branch-only', oldRun),
    baseline, evidence('origin-new', 'shared', archiveAt(captureExperiment(defaultExperiment, { stimulus: 1.4 }), 2)))
  const candidate = world(experiment('branch-only'), baseline,
    evidence('candidate-new', 'shared', archiveAt(captureExperiment(defaultExperiment, { retention: 0.4 }), 3)))

  const page = compareBranchExperiments(original, candidate, fork, { originalBase: historic, limit: 1 })
  assert.equal(page.experimentCount, 2)
  assert.equal(page.nextExperimentOffset, 1)
  assert.equal(page.experiments[0].id, 'branch-only')
  assert.equal(page.experiments[0].shared, false)
  assert.equal(page.experiments[0].original.exists, false)
  assert.equal(page.experiments[0].original.runCount, 0)

  const first = compareBranchExperiments(original, candidate, fork, {
    originalBase: historic, offset: page.nextExperimentOffset, runLimit: 1,
  })
  assert.equal(first.nextExperimentOffset, null)
  const [shared] = first.experiments
  assert.equal(shared.id, 'shared')
  assert.equal(shared.title, '归档实验')
  assert.equal(shared.shared, true)
  assert.equal(shared.original.exists, false)
  assert.equal(shared.branch.exists, false)
  assert.equal(shared.original.runCount, 2)
  assert.equal(shared.branch.runCount, 2)
  assert.equal(shared.original.runs[0].id, 'origin-new')
  assert.equal(shared.branch.runs[0].id, 'candidate-new')
  assert.equal(shared.branch.runs[0].inBase, false)
  assert.equal(shared.original.runs[0].mode, 'timed')
  assert.equal(shared.original.runs[0].steps, defaultExperiment.steps)
  assert.equal(shared.original.runs[0].sourceVersion, 1)
  assert.equal(shared.original.runs[0].definitionDigest, shared.branch.runs[0].definitionDigest)
  assert.notEqual(shared.original.runs[0].inputDigest, shared.branch.runs[0].inputDigest)
  assert.equal(shared.nextRunOffset, 1)

  const last = compareBranchExperiments(original, candidate, fork, {
    originalBase: historic, experimentId: 'shared', runOffset: shared.nextRunOffset, runLimit: 1,
  }).experiments[0]
  assert.equal(last.nextRunOffset, null)
  assert.equal(last.original.runs[0].id, 'baseline')
  assert.equal(last.branch.runs[0].inBase, true)
})

test('fingerprints exact interaction conditions independently of model definition and never replays saved output', async () => {
  const definition = readExperimentFile(await readFile(new URL('../examples/activity-ring.experiment.json', import.meta.url), 'utf8'))
  const events = [{ type: 'action', id: 'pulse' },
    ...Array.from({ length: 18 }, () => ({ type: 'set', id: 'mixing', value: 0.25 }))]
  const alternateEvents = events.map((event, index) => index === 9 ? { ...event, value: 0.5 } : event)
  const reordered = Object.fromEntries(Object.entries(definition).reverse())
  const saved = archiveAt(captureExperiment(definition, events), 1)
  const alternate = archiveAt(captureExperiment(reordered, alternateEvents), 2)
  const changed = { ...definition, program: { ...definition.program,
    source: definition.program.source.replace('(- 32 target)) 32) 4)', '(- 32 target)) 32) 5)') } }
  const base = world(experiment('ring', definition))
  const candidate = world(experiment('ring', changed), evidence('alternate', 'ring', alternate))
  const [ring] = compareBranchExperiments(world(experiment('ring', definition), evidence('saved', 'ring', saved)),
    candidate, base).experiments
  const [left] = ring.original.runs
  const [right] = ring.branch.runs

  assert.equal(left.mode, 'interactive')
  assert.equal(left.sourceVersion, 4)
  assert.equal(left.eventCount, events.length)
  assert.equal(left.eventsOmitted, 3)
  assert.equal(left.events[0].index, 1)
  assert.equal(left.events.at(-1).index, events.length)
  assert.deepEqual(left.events, right.events)
  assert.equal(left.seed, 12)
  assert.equal(left.definitionDigest, right.definitionDigest)
  assert.equal(left.logicDigest, right.logicDigest)
  assert.notEqual(left.inputDigest, right.inputDigest)
  assert.equal(ring.original.currentLogicDigest, left.logicDigest)
  assert.notEqual(ring.branch.currentLogicDigest, right.logicDigest)
  assert.notEqual(ring.branch.currentDefinitionDigest, right.definitionDigest)
  assert.deepEqual(left.outputs.map(item => item.value), saved.series.map(item => item.values.at(-1)))
  assert.deepEqual(left.outputs.map(item => item.unit), definition.outputs.map(item => item.unit))
  assert.equal(left.outputs.find(item => item.id === 'units').value.length, 32)
})

test('rejects invalid collection paging and experiment selectors from non-HTTP callers', () => {
  for (const options of [
    { offset: -1 }, { offset: Infinity }, { offset: Number.MAX_SAFE_INTEGER + 1 }, { limit: 1.5 },
    { limit: 25 }, { runOffset: null }, { runLimit: 0 }, { runLimit: 7 }, { experimentId: null },
    { experimentId: '' }, { experimentId: '../file' }, { experimentId: 'x'.repeat(97) },
  ]) {
    assert.throws(() => compareBranchExperiments(world(), world(), world(), options), InputError)
  }
})
