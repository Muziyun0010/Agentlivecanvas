import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { captureExperiment, defaultExperiment, readExperimentFile } from '../src/experiment.mjs'
import { experimentRevalidation } from '../src/experiment-revalidation.mjs'
import { experimentSweepPatch, planExperimentSweep } from '../src/experiment-sweep.mjs'
import { linkQuestionEvidence } from '../src/research-actions.mjs'
import { createWorkbench } from '../server.mjs'

const model = { id: 'experiment', kind: 'experiment', experiment: defaultExperiment }
const question = { id: 'question', kind: 'question' }
const alternative = { id: 'hypothesis', kind: 'hypothesis' }
const changed = { ...defaultExperiment, states: [{ ...defaultExperiment.states[0], initial: 2 }] }

function record(id, definition, { source = model.id, input = { stimulus: .7 }, day = 1 } = {}) {
  const experimentRun = captureExperiment(definition, input)
  experimentRun.recordedAt = new Date(Date.UTC(2026, 0, day)).toISOString()
  return { id, kind: 'evidence', experimentRun, sources: [{ id: 'experiment', label: '试验结果', objectId: source }] }
}

test('identifies archived computation on exact aliased experiment, question and candidate links', () => {
  const archived = record('archive', defaultExperiment, { source: 'alias-experiment' })
  const world = { nodes: [{ ...model, experiment: changed }, question, alternative, archived,
    { id: 'alias-experiment', sourceId: model.id }, { id: 'alias-evidence', sourceId: archived.id },
    { id: 'alias-hypothesis', sourceId: alternative.id }, { id: 'alias-question', sourceId: question.id }],
  relations: [{ from: 'alias-evidence', to: 'alias-hypothesis', meaning: 'contradicts' },
    { from: 'alias-hypothesis', to: 'alias-question', meaning: 'candidate' },
    { from: archived.id, to: question.id, meaning: 'supports' }] }
  assert.deepEqual(experimentRevalidation(world), [{ questionId: question.id, experimentId: model.id,
    evidenceIds: [archived.id], evidenceCount: 1 }])
  assert.deepEqual(experimentRevalidation({ ...world, nodes: [model, ...world.nodes.slice(1)] }), [])
  assert.deepEqual(experimentRevalidation({ ...world, nodes: world.nodes.map(node => node.id === question.id
    ? { ...node, semantic: { status: 'deferred' } } : node) }), [])
  assert.deepEqual(experimentRevalidation({ ...world, nodes: world.nodes.map(node => node.id === archived.id
    ? { ...node, semantic: { status: 'rejected' } } : node) }), [])
})

test('a replacement must cover the same experimental condition and evidence role', () => {
  const archived = record('historical', defaultExperiment)
  const replacement = record('current', changed)
  const otherConditions = record('different-input', changed, { input: { stimulus: 1.1 } })
  const world = { nodes: [{ ...model, experiment: changed }, question, alternative, archived, replacement, otherConditions],
    relations: [{ from: alternative.id, to: question.id, meaning: 'candidate' },
      { from: archived.id, to: alternative.id, meaning: 'supports' },
      { from: replacement.id, to: alternative.id, meaning: 'contradicts' },
      { from: replacement.id, to: question.id, meaning: 'supports' },
      { from: otherConditions.id, to: alternative.id, meaning: 'supports' }] }
  assert.deepEqual(experimentRevalidation(world)[0].evidenceIds, [archived.id])
  const sameRole = { from: replacement.id, to: alternative.id, meaning: 'supports' }
  assert.deepEqual(experimentRevalidation({ ...world, relations: [...world.relations, sameRole] }), [])
  assert.deepEqual(experimentRevalidation({ ...world, relations: [...world.relations, sameRole], nodes: world.nodes.map(node =>
    node.id === replacement.id ? { ...node, semantic: { status: 'deferred' } } : node) })[0].evidenceIds, [archived.id])
})

test('normalizes source comments and display changes while detecting changed output schema', async () => {
  const path = new URL('../examples/activity-ring.experiment.json', import.meta.url)
  const definition = readExperimentFile(await readFile(path, 'utf8'))
  const archive = record('ring-evidence', definition, { input: [{ type: 'action', id: 'pulse' }] })
  const world = { nodes: [{ ...model, experiment: definition }, question, archive],
    relations: [{ from: archive.id, to: question.id, meaning: 'supports' }] }
  const cosmetic = structuredClone(definition)
  cosmetic.program.source = '\n ; 忽略注释和空白\n' + cosmetic.program.source.replace('(state', '( state')
  cosmetic.outputs[0].label = '阵列活动'
  cosmetic.ui.items.reverse()
  const withDefinition = experiment => ({ ...world, nodes: [{ ...model, experiment }, question, archive] })
  assert.deepEqual(experimentRevalidation(withDefinition(cosmetic)), [])
  const units = structuredClone(cosmetic)
  units.outputs[1].unit = 'A'
  assert.deepEqual(experimentRevalidation(withDefinition(units))[0].evidenceIds, [archive.id])
  cosmetic.program.source = cosmetic.program.source.replace('(generate 32 i 0)', '(generate 32 i 1)')
  assert.deepEqual(experimentRevalidation(withDefinition(cosmetic))[0].evidenceIds, [archive.id])
})

test('interactive coverage compares the complete ordered event history even when final inputs match', async () => {
  const definition = readExperimentFile(await readFile(new URL('../examples/activity-ring.experiment.json', import.meta.url), 'utf8'))
  const changed = { ...definition, program: { ...definition.program,
    source: definition.program.source.replace('(generate 32 i 0)', '(generate 32 i 1)') } }
  const seed = { type: 'set', id: 'seed', value: 30 }
  const pulse = { type: 'action', id: 'pulse' }
  const reset = { type: 'set', id: 'seed', value: 12 }
  const archived = record('ring-old', definition, { input: [seed, pulse, reset] })
  const reordered = record('ring-reordered', changed, { input: [pulse, seed, reset] })
  assert.deepEqual(archived.experimentRun.inputs, reordered.experimentRun.inputs)
  const exact = record('ring-exact', changed, { input: [seed, pulse, reset] })
  const support = node => ({ from: node.id, to: question.id, meaning: 'supports' })
  const world = { nodes: [question, { ...model, experiment: changed }, archived, reordered],
    relations: [support(archived), support(reordered)] }
  assert.deepEqual(experimentRevalidation(world)[0].evidenceIds, [archived.id])
  assert.deepEqual(experimentRevalidation({ nodes: [...world.nodes, exact], relations: [...world.relations, support(exact)] }), [])
})

test('bounds candidate and evidence contexts with stable question and run ordering', () => {
  const questions = Array.from({ length: 29 }, (_, index) => ({ id: `question-${String(index).padStart(2, '0')}`, kind: 'question' }))
  const archives = Array.from({ length: 9 }, (_, index) => record(`archive-${index}`, defaultExperiment, { day: 1 + Math.floor(index / 2) }))
  const world = { nodes: [{ ...model, experiment: changed }, alternative, ...questions, ...archives], relations: [
    ...questions.map(node => ({ from: alternative.id, to: node.id, meaning: 'candidate' })),
    ...archives.map(node => ({ from: node.id, to: alternative.id, meaning: 'supports' })),
  ] }
  const rows = experimentRevalidation(world)
  assert.equal(rows.length, 24)
  assert.equal(rows[23].questionId, 'question-23')
  assert.deepEqual(rows[0].evidenceIds, ['archive-8', 'archive-6', 'archive-7', 'archive-4', 'archive-5', 'archive-2'])
  assert.equal(rows[0].evidenceCount, 9)
  assert.deepEqual(experimentRevalidation({ nodes: [...world.nodes].reverse(), relations: [...world.relations].reverse() }), rows)
})

test('Manager navigation and suppression use immutable sweeps across the REST, MCP and recorded review paths', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const origin = `http://127.0.0.1:${server.address().port}`
  async function request(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(origin + path, { method, ...(body && {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }) })
    return { status: response.status, body: await response.json() }
  }
  const ok = async (...args) => {
    const result = await request(...args)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  let world = await ok('/api/project')
  async function update(patch) {
    world = await ok('/api/project', { revision: world.revision, ...patch }, 'PATCH')
  }
  const signature = 'experiment-sweep-revalidation:' + JSON.stringify([question.id, model.id])
  async function nativeSuggestion() {
    const reply = await ok('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'workbench_read', arguments: { mode: 'manager', projectId: world.id },
    } })
    return reply.result.structuredContent.agenda.items.find(candidate => candidate.key === signature)
  }
  const outputs = [...defaultExperiment.outputs, { id: 'inverse', label: '相反数', value: ['-', 0, 'activity'] }]
  const original = { ...defaultExperiment, outputs }
  const current = { ...changed, outputs }
  const first = record('baseline-before', original), latest = record('baseline-after', current)
  const support = 'supports'
  await update({ nodes: [{ ...model, experiment: original }, question, alternative, first],
    relations: [{ id: 'candidate-link', from: alternative.id, to: question.id, meaning: 'candidate' }] })
  async function batch(base, values, outputId, { legacy = false, sampleIndex } = {}) {
    const settings = { parameterId: 'stimulus', outputId, values, ...(sampleIndex !== undefined && { sampleIndex }) }
    const archive = base.experimentRun
    const runs = planExperimentSweep(archive, settings).treatments.map(({ definition, input }) => captureExperiment(definition, input))
    const patch = experimentSweepPatch(world, { appearanceId: base.id, evidenceId: base.id, scope: null, archive, settings, runs })
    if (legacy) delete patch.nodes[0].sources[0].experimentSweep
    await update(patch)
    return patch.nodes
  }
  const [old, trial] = await batch(first, [.5, 1.5], 'activation')
  const [ambiguous] = await batch(first, [.5, 1.5], 'activation', { legacy: true })
  await update(linkQuestionEvidence(world, old.id, question.id, support, alternative.id))
  await update(linkQuestionEvidence(world, ambiguous.id, question.id, support, alternative.id))
  assert.equal(await nativeSuggestion(), undefined)
  await update({ nodes: [{ id: model.id, experiment: current }, latest], removeNodes: [trial.id] })
  const route = `/api/management/agenda?projectId=${world.id}&revision=${world.revision}`
  const atRevision = await ok(route)
  const next = atRevision.decision.proposal
  assert.equal(next.key, signature)
  assert.deepEqual(next.sweepReview, { questionId: question.id, evidenceId: old.id, experimentId: model.id })
  assert.deepEqual(next.contextIds, [question.id, model.id, old.id])
  assert.deepEqual((await nativeSuggestion()).sweepReview, next.sweepReview)
  await update({ management: { type: 'review', id: 'scan-review' } })
  const saved = world.management.decisions.find(decision => decision.id === 'scan-review')
  assert.deepEqual(saved.proposal.sweepReview, next.sweepReview)
  assert.equal((await request(route)).status, 409)

  const [otherMetric] = await batch(latest, [1.5, .5], 'inverse')
  const [otherConditions] = await batch(latest, [1, .5], 'activation')
  const [otherSample] = await batch(latest, [1.5, .5], 'activation', { sampleIndex: 1 })
  const [replacement] = await batch(latest, [1.5, .5], 'activation')
  await update(linkQuestionEvidence(world, otherMetric.id, question.id, support, alternative.id))
  await update(linkQuestionEvidence(world, otherConditions.id, question.id, support, alternative.id))
  await update(linkQuestionEvidence(world, otherSample.id, question.id, support, alternative.id))
  await update(linkQuestionEvidence(world, replacement.id, question.id, support))
  await update(linkQuestionEvidence(world, replacement.id, question.id, 'contradicts', alternative.id))
  assert.equal((await nativeSuggestion()).sweepReview.evidenceId, old.id)
  const correspondingRole = linkQuestionEvidence(world, replacement.id, question.id, support, alternative.id)
  await update(correspondingRole)
  assert.equal(await nativeSuggestion(), undefined)
  await update({ removeRelations: [correspondingRole.relations[0].id] })
  assert.equal((await nativeSuggestion()).sweepReview.evidenceId, old.id)
})
