import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { captureExperiment, defaultExperiment } from '../src/experiment.mjs'
import { compareExperimentTraces } from '../src/experiment-trace-comparison.mjs'
import { canvasActivity, presenceInteractionKey } from '../src/collaboration-activity.mjs'
import { proposalsForSelection } from '../src/proposal-targets.mjs'
import { createPdfAttachmentReader } from '../server-local-pdf.mjs'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7xkAAAAASUVORK5CYII='
const camera = { x: -3, y: 7, z: 2 }

test('runtime identifies one owner and shutdown drains open collaboration streams', { timeout: 4000 }, async t => {
  const server = createWorkbench({ database: ':memory:', hostRuntime: createDesktopRuntime })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return server.shutdown() })
  const port = server.address().port
  const host = `http://127.0.0.1:${port}`
  const stream = await fetch(host + '/api/collaboration/events')
  const reader = stream.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: project/)
  const runtime = await (await fetch(host + '/api/runtime')).json()
  assert.equal(runtime.application, 'Agentlivecanvas')
  assert.equal(runtime.pid, process.pid)
  assert.equal(runtime.port, port)
  assert.equal(runtime.collaborationStreams, 1)
  assert.deepEqual(runtime.repository, { watchers: 0, scans: 0 })
  assert.deepEqual(runtime.helpers, [])
  assert.deepEqual(runtime.executionProjects, [])
  const foreign = await fetch(host + '/api/runtime', { headers: { 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(foreign.status, 403)
  await foreign.json()

  const closing = server.shutdown()
  assert.equal(server.shutdown(), closing)
  assert.equal((await reader.read()).done, true)
  await closing
  assert.equal(server.listening, false)
})

test('shutdown cancels an active PDF helper and waits for the child to close', async () => {
  const controller = new AbortController()
  let closed = false
  const read = createPdfAttachmentReader({ python: process.execPath, signal: controller.signal, trackChild(role, child) {
    assert.equal(role, 'pdf-reader')
    assert.ok(child.pid)
    child.once('close', () => { closed = true })
    controller.abort()
  } })
  const asset = { bytes: Buffer.from('%PDF-1.4\n%%EOF') }
  await assert.rejects(read(asset, 1), { status: 503 })
  assert.equal(closed, true)
  await assert.rejects(read(asset, 1), { status: 503 })
})

async function start(t) {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const request = (path, init) => fetch('http://127.0.0.1:' + server.address().port + path, init)
  const submit = (route, body, method = 'POST', headers = {}) => request(route, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const world = async () => (await request('/api/project')).json()
  const message = async (method, params = {}, headers) => {
    const result = await submit('/mcp', { jsonrpc: '2.0', id: 42, method, params }, 'POST', headers)
    const payload = await result.json()
    assert.equal(payload.id, 42)
    return payload.result ?? payload.error
  }
  const tool = (name, args) => message('tools/call', { name, arguments: args })
  return { request, submit, world, message, tool }
}

test('canvas targets resolve the proposal subject from native changes, including unapplied edges and aliases', async t => {
  const { request, submit, world, tool } = await start(t)
  const initial = await world()
  const saved = await submit('/api/project', { revision: initial.revision, nodes: [
    { id: 'source-item', text: '正在研究的对象' }, { id: 'other-item', text: '候选关联' },
    { id: 'shared-view', sourceId: 'source-item', parentId: 'observation-space' },
  ] }, 'PATCH')
  assert.equal(saved.status, 200)
  const base = await saved.json()
  const propose = (id, patch) => tool('workbench_propose', { id, actor: 'codex', patch: { revision: base.revision, ...patch } })
  assert.equal((await propose('edge-proposal', { relations: [{ id: 'new-link', from: 'source-item', to: 'other-item' }] })).isError, false)
  assert.equal((await propose('shared-proposal', { nodes: [{ id: 'source-item', text: '更新的研究对象' }] })).isError, false)
  assert.equal((await propose('other-proposal', { nodes: [{ id: 'observation-space', text: '更新其他位置' }] })).isError, false)
  const { proposals } = await request('/api/collaboration').then(response => response.json())
  const edge = proposals.find(row => row.id === 'edge-proposal')
  assert.deepEqual(edge.relationEndpoints['new-link'], ['source-item', 'other-item'])
  assert.equal((await world()).relations.some(row => row.id === 'new-link'), false)
  const matched = (id, state) => proposalsForSelection(proposals, { nodes: [id], relations: [] }, state)
    .map(({ proposal, subject }) => [proposal.id, subject]).sort()
  assert.deepEqual(matched('source-item', base), [['edge-proposal', 'relations:new-link'], ['shared-proposal', 'nodes:source-item']])
  assert.deepEqual(matched('shared-view', base), [['shared-proposal', 'nodes:shared-view']])
  assert.deepEqual(matched('other-item', { ...base, revision: base.revision + 1 }), [['edge-proposal', 'relations:new-link']])
  const collisions = proposalsForSelection(proposals, { nodes: ['new-link'], relations: [] }, base)
  assert.deepEqual(collisions, [])

  const comparison = await request('/api/collaboration/proposals/edge-proposal/structure?collection=relations&subjectId=new-link')
    .then(response => response.json())
  assert.equal(comparison.status, 'ready')
  assert.equal(comparison.subject.id, 'new-link')
  assert.equal(comparison.before.focus, undefined)
  assert.deepEqual(comparison.after.focus.endpoints.map(row => row.id), ['source-item', 'other-item'])
  assert.equal((await world()).revision, base.revision)
})

test('MCP sweeps the archived activity model and queues one review for all evidence and the question link', async t => {
  const { request, submit, world, tool, message } = await start(t)
  const definition = JSON.parse(await readFile(new URL('../examples/activity-ring.experiment.json', import.meta.url)))
  const events = [{ type: 'action', id: 'pulse' }, { type: 'set', id: 'mixing', value: .25 }, { type: 'action', id: 'advance' }]
  const baseline = captureExperiment(definition, events)
  const revised = { ...definition, parameters: definition.parameters.map(row => row.id === 'ticks' ? { ...row, default: 16 } : row) }
  const setup = await submit('/api/project', { revision: (await world()).revision, nodes: [
    { id: 'activity', text: '活动传播', kind: 'experiment', experiment: revised },
    { id: 'activity-baseline', text: '四步推进的基线', kind: 'evidence', experimentRun: baseline,
      sources: [{ id: 'experiment', label: '活动传播', objectId: 'activity' }] },
    { id: 'activity-baseline-view', parentId: 'observation-space', sourceId: 'activity-baseline' },
    { id: 'activity-question', text: '传播比例如何影响总活动？', kind: 'question' },
    { id: 'activity-explanation', text: '传播改变总量', kind: 'hypothesis' },
    { id: 'separate-model', text: '另一个实验', kind: 'experiment', experiment: revised },
  ], relations: [{ id: 'activity-candidate', from: 'activity-explanation', to: 'activity-question', meaning: 'candidate' }] }, 'PATCH')
  assert.equal(setup.status, 200)
  const before = await setup.json()
  const values = [.15, .85]
  const sweep = { parameterId: 'mixing', outputId: 'total', values }
  const args = { revision: before.revision, nodeId: 'activity', referenceEvidenceId: 'activity-baseline-view', sweep }
  const tools = (await message('tools/list')).tools
  assert.equal(tools.find(row => row.name === 'workbench_run_experiment').inputSchema.properties.sweep.properties.values.maxItems, 6)
  for (const invalid of [{ referenceEvidenceId: undefined }, { nodeId: 'separate-model' }, { offset: 1 }, { events: [] },
    { sweep: { ...sweep, values: [0, 0] } }, { sweep: { ...sweep, values: [0, 1.25] } }, { sweep: { ...sweep, outputId: 'units' } }]) {
    assert.equal((await tool('workbench_run_experiment', { ...args, ...invalid })).isError, true, JSON.stringify(invalid))
  }
  const compared = await tool('workbench_run_experiment', args)
  assert.equal(compared.isError, false, JSON.stringify(compared.structuredContent))
  const { trials } = compared.structuredContent.sweep
  const expected = values.map(value => captureExperiment({ ...definition, parameters: definition.parameters.map(row =>
    row.id === 'mixing' ? { ...row, default: value } : row) }, events.map(event => event.type === 'set' ? { ...event, value } : event)))
  assert.deepEqual(trials, expected.map((run, index) => ({ value: values[index], sampleCount: events.length + 1,
    final: run.series.find(row => row.id === 'total').values.at(-1) })))
  assert.equal(compared.structuredContent.referenceEvidenceId, 'activity-baseline')

  const proposal = { id: 'activity-sensitivity', actor: 'gpt', experimentRun: {
    ...args, question: { id: 'activity-question', meaning: 'contradicts', targetId: 'activity-explanation' },
  } }
  const proposed = await tool('workbench_propose', proposal)
  assert.equal(proposed.isError, false, JSON.stringify(proposed.structuredContent))
  assert.deepEqual(await world(), before)
  const route = '/api/collaboration/proposals/activity-sensitivity'
  const review = await request(route).then(response => response.json())
  assert.equal(review.experimentChanges.length, values.length)
  const accepted = await submit(route, { action: 'apply' })
  assert.equal(accepted.status, 200)
  const after = await accepted.json()
  const summary = after.nodes.find(node => node.sources?.some(source => source.experimentSweep))
  assert.equal(summary.parentId, 'observation-space')
  assert.deepEqual(summary.sources[0].experimentSweep, { parameterId: 'mixing', outputId: 'total' })
  assert.ok(after.relations.some(edge => edge.from === summary.id && edge.to === 'activity-explanation' && edge.meaning === 'contradicts'))
  for (const [index, source] of summary.sources.slice(1).entries()) {
    assert.equal(source.experimentReference.revision, after.revision)
    const archive = after.nodes.find(node => node.id === source.objectId).experimentRun
    assert.deepEqual(archive.events, expected[index].events)
    assert.deepEqual(archive.inputs, expected[index].inputs)
    assert.deepEqual(archive.series, expected[index].series)
  }
  assert.equal((await tool('workbench_run_experiment', args)).structuredContent.revision, after.revision)
})

test('an AI can try a standalone experiment, propose its definition and record the same run after adoption', async t => {
  const { request, submit, world, tool, message } = await start(t)
  const definition = JSON.parse(await readFile(new URL('../examples/delayed-credit.experiment.json', import.meta.url)))
  const first = await world()
  const definitionRoute = '/api/collaboration/proposals/delay-definition'
  const events = ['advance', 'advance', 'advance', 'distractor', 'advance', 'advance', 'timing', 'matched', 'missing', 'mismatched']
    .map(id => ({ type: 'action', id }))
  const draftArgs = { revision: first.revision, definition, events, offset: 7, limit: 2 }
  const listed = (await message('tools/list')).tools.find(row => row.name === 'workbench_run_experiment')
  assert.equal(listed.annotations.readOnlyHint, true)
  assert.deepEqual(listed.inputSchema.required, ['revision'])
  assert.equal(listed.inputSchema.properties.definition.type, 'object')

  const draftTrial = await tool('workbench_run_experiment', draftArgs)
  assert.equal(draftTrial.isError, false)
  const draftResult = draftTrial.structuredContent
  assert.equal(draftResult.draft, true)
  assert.equal(draftResult.revision, first.revision)
  assert.equal(draftResult.nodeId, undefined)
  assert.equal(draftResult.definition, undefined)
  assert.equal(draftResult.samples.items[0].event.id, 'timing')
  for (const patch of [{ definition: null }, { nodeId: 'delay-experiment' }, { referenceEvidenceId: 'old-record' }, { inputs: {} }]) {
    assert.equal((await tool('workbench_run_experiment', { ...draftArgs, ...patch })).isError, true)
  }
  const oversized = await tool('workbench_run_experiment', {
    ...draftArgs, definition: { ...definition, program: { ...definition.program, source: '研'.repeat(45_000) } },
  })
  assert.match(oversized.structuredContent.error, /128 KiB/)
  const badField = 'x'.repeat(1_000)
  const malformed = await tool('workbench_run_experiment', { ...draftArgs, definition: { ...definition, [badField]: 1 } })
  assert.equal(malformed.isError, true)
  assert.ok(malformed.structuredContent.error.length <= 320)
  const draftEvidence = await tool('workbench_propose', { id: 'unaccepted-run', actor: 'gpt',
    experimentRun: { revision: first.revision, definition, events } })
  assert.equal(draftEvidence.isError, true)
  assert.equal((await request('/api/collaboration/proposals/unaccepted-run')).status, 404)
  assert.equal((await request(definitionRoute)).status, 404)
  assert.deepEqual(await world(), first)

  const planned = await tool('workbench_propose', { id: 'delay-definition', actor: 'codex', patch: {
    revision: first.revision,
    nodes: [
      { id: 'delay-experiment', kind: 'experiment', text: '延迟反馈归因', experiment: definition },
      { id: 'delay-reuse', sourceId: 'delay-experiment', parentId: 'observation-space' },
      { id: 'delay-question', kind: 'question', text: '原结论需要复验吗？', semantic: { status: 'resolved' },
        ports: [{ id: 'review-in', direction: 'in', name: '', side: 'left', offset: .4 }] },
      { id: 'delay-question-view', sourceId: 'delay-question', parentId: 'observation-space' },
    ],
    positions: [{ id: 'delay-experiment', x: 400, y: 500 }, { id: 'delay-reuse', x: 20, y: 30 }],
  } })
  assert.equal(planned.isError, false)
  assert.equal(planned.structuredContent.reviewPath, '/?projectId=' + first.id + '&proposal=delay-definition&reviewId=' +
    planned.structuredContent.reviewId)
  assert.equal(planned.structuredContent.experimentChanges, undefined)
  assert.equal(planned.structuredContent.experimentChangeCount, 1)
  const detail = await (await request(definitionRoute)).json()
  assert.deepEqual(detail.experimentChanges[0].after.definition, definition)
  assert.equal((await world()).revision, first.revision)
  const saved = await (await submit(definitionRoute, { action: 'apply' })).json()

  const staleDraft = await tool('workbench_run_experiment', draftArgs)
  assert.equal(staleDraft.isError, true)
  assert.equal(staleDraft.structuredContent.revision, saved.revision)
  const scenario = { revision: saved.revision, nodeId: 'delay-reuse', events }
  const trial = await tool('workbench_run_experiment', { ...scenario, offset: 7, limit: 2 })
  assert.equal(trial.isError, false)
  const result = trial.structuredContent
  assert.equal(result.scopeId, 'observation-space')
  assert.equal(result.experimentId, 'delay-experiment')
  assert.deepEqual(result.samples, draftResult.samples)
  assert.deepEqual(result.outputs, draftResult.outputs)
  assert.equal(result.samples.nextOffset, 9)
  assert.equal(result.samples.items[0].event.id, 'timing')
  assert.equal(result.samples.items[1].values.credit[1], 0)
  assert.ok(result.samples.items[0].values.credit[0] < result.samples.items[0].values.credit[1])
  assert.equal((await tool('workbench_run_experiment', { ...scenario, inputs: {} })).isError, true)
  assert.equal((await world()).revision, saved.revision)

  const proposedRun = { id: 'delayed-run', actor: 'gpt', experimentRun: {
    ...scenario, question: { id: 'delay-question-view', meaning: 'supports' },
  } }
  const proposed = await tool('workbench_propose', proposedRun)
  assert.equal(proposed.isError, false)
  assert.deepEqual((await tool('workbench_propose', proposedRun)).structuredContent, proposed.structuredContent)
  assert.equal((await tool('workbench_propose', { ...proposedRun, experimentRun: { ...scenario, events: [] } })).isError, true)
  assert.equal((await world()).revision, saved.revision)
  const evidenceRoute = '/api/collaboration/proposals/delayed-run'
  const review = await (await request(evidenceRoute)).json()
  assert.equal(review.experimentRun, undefined)
  const reviewed = review.experimentChanges[0]
  assert.equal(reviewed.scopeId, 'observation-space')
  assert.equal(reviewed.sourceId, 'delay-experiment')
  assert.deepEqual(reviewed.run.events, events)
  assert.deepEqual(reviewed.run.series.find(row => row.id === 'credit').values.slice(7, 9),
    result.samples.items.map(sample => sample.values.credit))

  const final = await (await submit(evidenceRoute, { action: 'apply' })).json()
  const evidence = final.nodes.find(row => row.id === reviewed.id)
  assert.deepEqual(evidence.experimentRun, reviewed.run)
  assert.ok(final.relations.some(row => row.from === 'delay-reuse' && row.to === evidence.id))
  assert.ok(final.relations.some(row => row.from === evidence.id && row.to === 'delay-question' &&
    row.toPort === 'review-in' && row.meaning === 'supports' && row.crossSpace))
  assert.deepEqual(final.questionReviews, [{ id: 'delay-question', revision: final.revision, evidenceIds: [evidence.id] }])
  const archived = (await tool('workbench_read', { mode: 'experiment_run', nodeId: evidence.id, offset: 7, limit: 2 }))
    .structuredContent.experimentRun
  assert.deepEqual(archived.samples, result.samples)
  assert.equal(archived.experimentId, 'delay-experiment')

  const stale = await tool('workbench_run_experiment', scenario)
  assert.equal(stale.isError, true)
  assert.equal(stale.structuredContent.revision, final.revision)

  const updatedModel = { ...definition, program: { ...definition.program,
    source: definition.program.source.replace('0.8187307530779818', '0.7') } }
  const update = await submit('/api/project', { revision: final.revision, nodes: [
    { id: 'delay-experiment', experiment: updatedModel },
    { id: 'unrelated-model', kind: 'experiment', text: '其他模型', experiment: definition },
    { id: 'delay-archive-view', sourceId: evidence.id },
  ] }, 'PATCH')
  assert.equal(update.status, 200)
  const updated = await update.json()
  const revalidation = { revision: updated.revision, nodeId: 'delay-reuse', referenceEvidenceId: 'delay-archive-view' }
  const rerun = await tool('workbench_run_experiment', { ...revalidation, offset: 7, limit: 2 })
  assert.equal(rerun.isError, false)
  assert.equal(rerun.structuredContent.referenceEvidenceId, evidence.id)
  assert.equal(rerun.structuredContent.samples.items[0].event.id, 'timing')
  assert.notDeepEqual(rerun.structuredContent.samples.items[0].values, result.samples.items[0].values)
  assert.equal((await tool('workbench_run_experiment', { ...revalidation, events: [] })).isError, true)
  assert.equal((await tool('workbench_run_experiment', { ...revalidation, nodeId: 'unrelated-model' })).isError, true)

  const rerunProposal = await tool('workbench_propose', { id: 'delayed-rerun', actor: 'codex', experimentRun: {
    ...revalidation, question: { id: 'delay-question', meaning: 'contradicts' },
  } })
  assert.equal(rerunProposal.isError, false)
  const rerunRoute = '/api/collaboration/proposals/delayed-rerun'
  const pending = await (await request(rerunRoute)).json()
  assert.deepEqual(pending.experimentChanges[0].run.events, events)
  assert.equal((await world()).revision, updated.revision)
  const accepted = await (await submit(rerunRoute, { action: 'apply' })).json()
  const rerunId = pending.experimentChanges[0].id
  assert.equal(accepted.nodes.find(row => row.id === rerunId).parentId, null)
  assert.equal(accepted.nodes.find(row => row.id === rerunId).sources.find(row => row.id === 'reference-run').objectId, evidence.id)
  assert.ok(accepted.relations.some(row => row.from === rerunId && row.to === 'delay-question' && row.meaning === 'contradicts'))
  const replayed = await tool('workbench_read', { mode: 'experiment_run', nodeId: rerunId, offset: 7, limit: 2 })
  assert.equal(replayed.structuredContent.experimentRun.referenceEvidenceId, evidence.id)
  assert.deepEqual(replayed.structuredContent.experimentRun.samples, rerun.structuredContent.samples)
})

test('MCP proposes a same-condition result for the original question candidate without applying it', async t => {
  const { request, submit, world, tool, message } = await start(t)
  const initial = await world()
  const definition = structuredClone(defaultExperiment)
  definition.states[0].initial = 3
  const recorded = captureExperiment(defaultExperiment, { stimulus: 1.625 })
  const response = await submit('/api/project', { revision: initial.revision, nodes: [
    { id: 'candidate-space', text: '候选解释所在空间' },
    { id: 'model', kind: 'experiment', text: '模型', experiment: definition },
    { id: 'original-run', kind: 'evidence', text: '早期运行记录', experimentRun: recorded,
      sources: [{ id: 'experiment', label: '原模型', objectId: 'model' }] },
    { id: 'candidate', parentId: 'candidate-space', kind: 'hypothesis', text: '待复验的解释' },
    { id: 'candidate-view', sourceId: 'candidate' },
    { id: 'other', kind: 'hypothesis', text: '另一解释' },
    { id: 'question', kind: 'question', text: '这个解释是否成立？', semantic: { status: 'open' } },
  ], relations: [
    { id: 'basis', from: 'original-run', to: 'candidate-view', meaning: 'supports' },
    { id: 'explains', from: 'candidate-view', to: 'question', meaning: 'candidate' },
    { id: 'other-explains', from: 'other', to: 'question', meaning: 'candidate' },
  ] }, 'PATCH')
  assert.equal(response.status, 200)
  const saved = await response.json()
  const catalog = await message('tools/list')
  assert.equal(catalog.tools.find(row => row.name === 'workbench_propose').inputSchema
    .properties.experimentRun.properties.question.properties.targetId.type, 'string')
  const experimentRun = { revision: saved.revision, nodeId: 'model', referenceEvidenceId: 'original-run',
    question: { id: 'question', meaning: 'supports', targetId: 'candidate-view' } }
  const proposal = { id: 'candidate-rerun', actor: 'codex', experimentRun }
  assert.equal((await tool('workbench_propose', { ...proposal, experimentRun: {
    ...experimentRun, question: { ...experimentRun.question, targetId: 'other' },
  } })).isError, true)
  assert.equal((await tool('workbench_propose', { ...proposal, experimentRun: {
    ...experimentRun, referenceEvidenceId: undefined,
  } })).isError, true)

  assert.equal((await tool('workbench_propose', proposal)).isError, false)
  const route = '/api/collaboration/proposals/candidate-rerun'
  const detail = await (await request(route)).json()
  const evidence = detail.experimentChanges[0]
  assert.deepEqual(evidence.run.inputs, recorded.inputs)
  assert.equal((await world()).revision, saved.revision)
  const accepted = await (await submit(route, { action: 'apply' })).json()
  assert.ok(accepted.relations.some(edge => edge.from === evidence.id && edge.to === 'candidate' &&
    edge.meaning === 'supports' && edge.crossSpace))
  assert.equal(accepted.nodes.find(row => row.id === evidence.id).sources.find(row => row.id === 'reference-run').objectId, 'original-run')
})

test('MCP runs, archives and compares an atomic coordinate event as one sample', async t => {
  const { request, submit, world, tool, message } = await start(t)
  const definition = JSON.parse(await readFile(new URL('../examples/spatial-activation.experiment.json', import.meta.url)))
  const nodeId = 'spatial-activation'
  const initial = await world()
  const created = await submit('/api/project', { revision: initial.revision,
    nodes: [{ id: nodeId, kind: 'experiment', text: '空间活动扩散', experiment: definition }],
  }, 'PATCH')
  assert.equal(created.status, 200)
  const { revision } = await created.json()
  const { tools } = await message('tools/list')
  const experimentSchema = tools.find(item => item.name === 'workbench_run_experiment').inputSchema.properties
  const proposalSchema = tools.find(item => item.name === 'workbench_propose').inputSchema.properties
  assert.deepEqual(experimentSchema.events, proposalSchema.experimentRun.properties.events)
  assert.deepEqual(experimentSchema.events.items.oneOf.map(schema => schema.properties.type.const), ['action', 'set', 'set-many'])
  const valuesSchema = experimentSchema.events.items.oneOf[2].properties.values
  assert.equal(valuesSchema.minProperties, 2)
  assert.equal(valuesSchema.maxProperties, 12)
  assert.deepEqual(valuesSchema.additionalProperties, { type: 'number' })

  const batch = { type: 'set-many', values: { x: 5, y: 2 } }
  const stimulate = { type: 'action', id: 'stimulate' }
  const scenario = { revision, nodeId, events: [batch, stimulate] }
  const trial = await tool('workbench_run_experiment', { ...scenario, offset: 1, limit: 1 })
  assert.equal(trial.isError, false, trial.structuredContent.error)
  assert.deepEqual(trial.structuredContent.samples, { offset: 1, limit: 1, total: 3, nextOffset: 2,
    items: [{ index: 1, event: batch, values: { field: Array(64).fill(0), total: 0, selected: 0 } }],
  })
  for (const invalid of [
    { x: 5 }, [5, 2], { x: 5, missing: 2 }, { x: 8, y: 2 }, { x: 5, y: 2.5 }, { x: '5', y: 2 },
  ]) {
    const rejected = await tool('workbench_run_experiment', { ...scenario, events: [{ type: 'set-many', values: invalid }] })
    assert.equal(rejected.isError, true)
  }
  const invalid = await tool('workbench_propose', { id: 'invalid-spatial-capture', actor: 'codex',
    experimentRun: { ...scenario, events: [{ ...batch, id: 'x' }] },
  })
  assert.equal(invalid.isError, true)
  assert.equal((await request('/api/collaboration/proposals/invalid-spatial-capture')).status, 404)
  assert.equal((await world()).revision, revision)

  async function capture(projectId, id, experimentRun) {
    const result = await tool('workbench_propose', { id, projectId, actor: 'codex', experimentRun })
    assert.equal(result.isError, false, result.structuredContent.error)
    const { reviewId, experimentEvidence } = result.structuredContent
    const approval = await submit(`/api/collaboration/proposals/${id}?projectId=${projectId}`,
      { action: 'apply', reviewId, basisRevision: experimentRun.revision })
    const accepted = await approval.json()
    assert.equal(approval.status, 200, accepted.error)
    return { accepted, evidenceId: experimentEvidence.id }
  }
  const { accepted, evidenceId } = await capture(initial.id, 'spatial-capture', scenario)
  const archived = async offset => (await tool('workbench_read', { mode: 'experiment_run', nodeId: evidenceId,
    revision: accepted.revision, offset, limit: 1 })).structuredContent.experimentRun.samples
  assert.deepEqual(await archived(1), trial.structuredContent.samples)
  const tail = await archived(2)
  assert.equal(tail.nextOffset, null)
  assert.deepEqual(tail.items[0].event, stimulate)
  const index = 2 * 8 + 5
  const field = tail.items[0].values.field
  assert.equal(field[index], .8)
  assert.equal(field.filter(value => value > 0).length, 1)

  const branchId = 'spatial-candidate'
  const fork = await submit(`/api/projects/${initial.id}/branches`, { revision: accepted.revision,
    id: branchId, title: '不同刺激坐标', objectIds: [nodeId],
  })
  assert.equal(fork.status, 201)
  const branch = await fork.json()
  const otherBatch = { type: 'set-many', values: { x: 6, y: 2 } }
  const candidate = await capture(branchId, 'spatial-branch-capture', { ...scenario,
    revision: branch.revision, events: [otherBatch, stimulate],
  })
  const compared = await tool('workbench_read', { mode: 'comparison', projectId: branchId, experimentId: nodeId })
  assert.equal(compared.isError, false, compared.structuredContent.error)
  const [comparison] = compared.structuredContent.experiments
  assert.deepEqual(comparison.original.runs[0].events, [{ index: 1, ...batch }, { index: 2, ...stimulate }])
  assert.deepEqual(comparison.branch.runs[0].events, [{ index: 1, ...otherBatch }, { index: 2, ...stimulate }])
  const left = accepted.nodes.find(row => row.id === evidenceId).experimentRun
  const right = candidate.accepted.nodes.find(row => row.id === candidate.evidenceId).experimentRun
  const pair = compareExperimentTraces(left, right)
  assert.equal(pair.firstDifferentEvent, 1)
  assert.deepEqual(pair.firstDifference, { index: 2, ids: ['field'] })
})

test('experiment evidence larger than an MCP response stays readable in consecutive pages', async t => {
  const { request, submit, world, tool } = await start(t)
  const definition = {
    version: 4, parameters: [], actions: [{ id: 'advance', label: '推进' }],
    outputs: [{ id: 'width', label: '各单元读数' }],
    ui: { layout: 'stack', items: [{ type: 'action', id: 'advance' }, { type: 'vector', id: 'width' }] },
    program: { language: 'workbench/1', source: '(state tick 0) (action advance (tick (+ tick 1))) ' +
      '(output width 128 (generate 128 i (+ i (* tick 0.1067553863885932))))' },
  }
  const first = await world()
  const response = await submit('/api/project', { revision: first.revision,
    nodes: [{ id: 'wide-run', kind: 'experiment', text: '多维轨迹', experiment: definition }] }, 'PATCH')
  const saved = await response.json()
  assert.equal(response.status, 200)
  const events = Array.from({ length: 240 }, () => ({ type: 'action', id: 'advance' }))
  const preview = await tool('workbench_propose', { id: 'wide-track', actor: 'agent',
    experimentRun: { revision: saved.revision, nodeId: 'wide-run', events } })
  assert.equal(preview.isError, false, preview.structuredContent.error)
  const route = '/api/collaboration/proposals/wide-track'
  const review = (await (await request(route)).json()).experimentChanges[0]
  assert.ok(JSON.stringify(review.run).length > 80_000)
  assert.equal((await submit(route, { action: 'apply' })).status, 200)
  const node = (await tool('workbench_read', { mode: 'node', nodeId: review.id })).structuredContent.node
  assert.deepEqual(node.experimentRun.next, { mode: 'experiment_run', projectId: saved.id, nodeId: review.id })
  assert.equal(node.experimentRun.sampleCount, 241)
  const last = []
  let offset = 0
  while (offset !== null) {
    const chunk = await tool('workbench_read', { mode: 'experiment_run', nodeId: review.id, offset, limit: 30 })
    assert.equal(chunk.isError, false)
    const { items, nextOffset } = chunk.structuredContent.experimentRun.samples
    assert.ok(items.length > 0 && (nextOffset === null || nextOffset > offset))
    last.push(...items)
    offset = nextOffset
  }
  assert.deepEqual(last.map(item => item.values.width), review.run.series[0].values)
  assert.equal(last[240].event.id, 'advance')
})

test('native MCP includes final result markers for modern requests and preserves legacy responses', async t => {
  const { message, world } = await start(t)
  for (const legacyVersion of ['2025-11-25', '2025-06-18', '2025-03-26']) {
    const initialized = await message('initialize', { protocolVersion: legacyVersion })
    assert.equal(initialized.protocolVersion, legacyVersion)
    assert.equal(initialized.resultType, undefined)
    const legacyTools = await message('tools/list', {}, { 'MCP-Protocol-Version': legacyVersion })
    assert.ok(legacyTools.tools.some(tool => tool.name === 'workbench_propose'))
    assert.equal(legacyTools.resultType, undefined)
  }

  const version = '2026-07-28'
  const versionKey = 'io.modelcontextprotocol/protocolVersion'
  const params = { _meta: { [versionKey]: version } }
  const headers = { 'MCP-Protocol-Version': version }
  const modern = async (method, args = {}) => {
    const response = await message(method, { ...params, ...args }, {
      ...headers, 'Mcp-Method': method, ...(args.name ? { 'Mcp-Name': args.name } : {}),
    })
    assert.equal(response.resultType, 'complete')
    assert.equal(response._meta[versionKey], version)
    return response
  }
  assert.deepEqual((await modern('server/discover')).supportedVersions, [version])
  await modern('ping')
  assert.ok((await modern('tools/list')).tools.some(tool => tool.name === 'workbench_read'))
  const read = await modern('tools/call', { name: 'workbench_read', arguments: { mode: 'overview' } })
  assert.equal(read.structuredContent.project.revision, (await world()).revision)
  const toolError = await modern('tools/call', { name: 'workbench_read',
    arguments: { mode: 'node', nodeId: 'missing-node' } })
  assert.equal(toolError.isError, true)
  const error = await message('server/discover', params, { ...headers, 'Mcp-Method': 'ping' })
  assert.equal(error.code, -32020)
  assert.equal(error.resultType, undefined)
})

test('native MCP reads the live project and only applies valid proposals at their reviewed revision', async t => {
  const { request, submit, tool, world } = await start(t)
  const current = await world()
  const seeded = await submit('/api/project', { revision: current.revision,
    nodes: [{ id: 'shared-view', sourceId: 'research-question', parentId: 'observation-space' }],
    thread: { id: 'research-thread', title: '研究讨论', contextIds: ['research-question'] },
  }, 'PATCH')
  assert.equal(seeded.status, 200)
  const basis = (await seeded.json()).revision
  const proposal = { id: 'change-title', actor: 'codex', patch: {
    revision: basis, nodes: [{ id: 'research-question', text: '**研究问题**' }],
  } }
  const prepared = (await tool('workbench_propose', proposal)).structuredContent
  assert.equal(prepared.changes[0].operation, 'update')
  assert.deepEqual(prepared.affectedViews, [{ id: 'shared-view', sourceId: 'research-question', space: 'observation-space' }])
  const changeUrl = '/api/collaboration/proposals/change-title'
  const detail = await (await request(changeUrl)).json()
  assert.equal(detail.changes[0].diff[0].after.value, '**研究问题**')
  assert.equal((await world()).revision, basis)

  const reply = (await tool('workbench_reply', { revision: basis, actor: 'gpt', message: {
    id: 'reply', text: '共享讨论回复', contextIds: ['research-question'], threadId: 'research-thread',
  } })).structuredContent
  assert.equal(reply.message.sender, 'gpt')
  const stale = await submit(changeUrl, { action: 'apply' })
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).revision, reply.revision)
  assert.equal((await submit(changeUrl, { action: 'dismiss' })).status, 200)
  const retry = { ...proposal, patch: { ...proposal.patch, revision: reply.revision } }
  assert.equal((await tool('workbench_propose', retry)).isError, false)
  assert.equal((await submit(changeUrl, { action: 'apply' })).status, 200)
  const resolved = (await tool('workbench_read', { mode: 'node', nodeId: 'shared-view' })).structuredContent
  assert.equal(resolved.node.text, '**研究问题**')
  assert.equal(resolved.discussionIds.items[0], 'reply')
  assert.equal(resolved.threads.items[0].id, 'research-thread')
  assert.equal((await request(changeUrl)).status, 404)
})

test('explicit MCP contexts stay independent of a human viewport and resolve alias selections', async t => {
  const { submit, tool, world } = await start(t)
  const { revision } = await world()
  const fixture = await submit('/api/project', { revision,
    nodes: [{ id: 'analysis-space', text: 'AI 分析' },
      { id: 'selected-appearance', sourceId: 'research-question', parentId: 'analysis-space' }],
  }, 'PATCH')
  assert.equal(fixture.status, 200)
  const basis = (await fixture.json()).revision
  const human = { id: 'human-view', actor: 'user', scope: 'observation-space', selection: ['observation-template'], camera,
    screenshot: { mimeType: 'image/png', data: png, revision: basis } }
  assert.equal((await submit('/api/collaboration/presence', human)).status, 200)
  const ai = { id: 'analysis-view', actor: 'codex', scope: 'analysis-space', selection: ['selected-appearance'],
    camera: { x: 15, y: 25, z: 1 } }
  assert.equal((await tool('workbench_presence', ai)).isError, false)
  const context = async args => (await tool('workbench_read', { mode: 'context', ...args })).structuredContent
  const implicit = await context()
  assert.equal(implicit.participant.id, human.id)
  assert.equal(implicit.participant.screenshot.revision, basis)
  assert.deepEqual(implicit.selection.items.map(node => node.id), human.selection)

  const explicitRoot = await context({ scopeId: null })
  assert.equal(explicitRoot.participant, undefined)
  assert.deepEqual(explicitRoot.selection.items, [])
  assert.ok(explicitRoot.space.items.some(node => node.id === 'analysis-space'))
  const scope = await context({ scopeId: 'analysis-space' })
  assert.equal(scope.participant, undefined)
  assert.deepEqual(scope.selection.items, [])
  assert.equal(scope.context.local.scope.id, 'analysis-space')
  assert.deepEqual(scope.space.items.map(node => node.id), ai.selection)

  const focused = await context({ nodeId: 'selected-appearance' })
  assert.equal(focused.participant, undefined)
  assert.equal(focused.context.local.scope.id, 'analysis-space')
  assert.deepEqual(focused.selection.items.map(node => node.id), ai.selection)
  assert.deepEqual(focused.context.local.selectionIds, ['research-question'])
  const shared = await context({ participantId: ai.id })
  assert.deepEqual(shared.participant.camera, ai.camera)
  assert.deepEqual(shared.selection.items, focused.selection.items)
  const override = await context({ participantId: human.id, scopeId: null, nodeId: 'selected-appearance' })
  assert.deepEqual(override.participant.selection, human.selection)
  assert.equal(override.context.local.scope.id, human.scope)
  assert.deepEqual(override.selection.items, focused.selection.items)
  assert.equal((await tool('workbench_screenshot', { participantId: human.id })).content[0].data, png)
  assert.equal((await world()).revision, basis)
})

test('free drawings share the visible selection, canonical geometry and object discussion through HTTP and MCP', async t => {
  const { request, submit, world, tool } = await start(t)
  const initial = await world()
  const color = '#aaccee'
  const ink = { type:'ink', version:1, size:4, intrinsicWidth:128, intrinsicHeight:45,
    points:Array.from({ length:128 }, (_, index) => [index, index / 3, .5]) }
  const path = { type:'path', closed:false, anchors:Array.from({ length:1000 }, (_, index) => ({
    x:index / 1000, y:(index % 21) / 21, dx:1 / 157, dy:1 / 13, inDx:1 / 103, inDy:1 / 37,
  })) }
  const rings = [
    Array.from({ length:120 }, (_, index) => [index / 120, (index % 3) / 3]),
    [[.2,.2],[.3,.2],[.2,.3]],
  ]
  const created = await submit('/api/project', { revision:initial.revision,
    nodes:[
      { id:'drawing-space', text:'绘图研究' },
      { id:'shared-ink', drawing:ink, color },
      { id:'ink-appearance', sourceId:'shared-ink', parentId:'drawing-space' },
      { id:'long-pen', drawing:path, parentId:'drawing-space' },
      { id:'folded-paint', drawing:{ type:'fill', rings }, parentId:'drawing-space' },
      { id:'outside-ellipse', drawing:{ type:'ellipse' } },
    ], groups:[{ id:'folded-drawings', scope:'drawing-space', collapsed:true }],
    positions:[{ id:'ink-appearance', x:90, y:120, w:128, h:45 },
      { id:'folded-paint', groups:['folded-drawings'] }],
    thread:{ id:'ink-review', title:'笔迹证据', contextIds:['shared-ink'] },
  }, 'PATCH')
  assert.equal(created.status, 200, await created.clone().text())
  const participant = { id:'drawing-peer', actor:'user', scope:'drawing-space',
    selection:['ink-appearance','long-pen','folded-paint','outside-ellipse'], camera }
  const published = await submit('/api/collaboration/presence', participant)
  assert.equal(published.status, 200)
  const visible = ['ink-appearance','long-pen']
  const snapshot = await (await request('/api/collaboration')).json()
  assert.deepEqual(snapshot.participants[0].selection, visible)

  const read = async (args = {}) => {
    const result = await tool('workbench_read', { projectId:initial.id, ...args })
    assert.equal(result.isError,false, JSON.stringify(result.structuredContent))
    return result.structuredContent
  }
  const context = await read({ mode:'context', participantId:participant.id })
  assert.deepEqual(context.space.items.map(row => row.id), visible)
  assert.deepEqual(context.selection.items.map(row => row.id), visible)
  assert.equal(context.selection.items[0].sourceId, 'shared-ink')
  assert.equal(context.selection.items[0].position.x, 90)
  const inkSummary = { type:'ink', color, size:4, pointCount:128 }
  assert.deepEqual(context.selection.items[0].drawingSummary, inkSummary)
  assert.deepEqual(context.context.local.selectionIds, ['shared-ink','long-pen'])
  assert.deepEqual(context.context.local.artifacts.find(row => row.id === 'shared-ink').drawing, inkSummary)
  assert.deepEqual(context.context.local.artifacts.find(row => row.id === 'long-pen').drawing,
    { type:'path', closed:false, anchorCount:1000 })

  const reply = await tool('workbench_reply', { projectId:initial.id, revision:context.project.revision, actor:'gpt',
    message:{ id:'ink-reply', threadId:'ink-review', text:'请按同一笔迹比较', contextIds:['shared-ink'] },
  })
  assert.equal(reply.isError, false)
  const discussion = await read({ mode:'discussion', nodeId:'ink-appearance', threadId:'ink-review' })
  assert.deepEqual(discussion.messages.items[0].contextIds, ['shared-ink'])
  const alias = await read({ mode:'node', nodeId:'ink-appearance', limit:2 })
  assert.equal(alias.node.sourceId, 'shared-ink')
  assert.ok(alias.appearances.items.some(row => row.id === 'shared-ink'))
  assert.deepEqual(alias.discussionIds.items, ['ink-reply'])
  assert.deepEqual(alias.node.drawing.samples.items, ink.points.slice(0,2))
  const exactPath = await read({ mode:'node', nodeId:'long-pen', offset:20, limit:3 })
  assert.deepEqual(exactPath.node.drawing.samples.items, path.anchors.slice(20,23))
  assert.equal(exactPath.node.drawing.samples.nextOffset, 23)
  const exactPaint = await read({ mode:'node', nodeId:'folded-paint', offset:119, limit:2 })
  assert.equal(exactPaint.node.drawing.ringCount, 2)
  assert.deepEqual(exactPaint.node.drawing.samples.items, [
    { ringIndex:0, index:119, point:rings[0][119] }, { ringIndex:1, index:0, point:rings[1][0] },
  ])

  assert.equal((await submit('/api/project', { revision:reply.structuredContent.revision,
    groups:[{ id:'folded-drawings', collapsed:false }] }, 'PATCH')).status, 200)
  const reopened = await read({ mode:'context', participantId:participant.id })
  assert.deepEqual(reopened.selection.items.map(row => row.id), [...visible, 'folded-paint'])
  assert.deepEqual(reopened.context.local.artifacts.find(row => row.id === 'folded-paint').drawing,
    { type:'fill', pointCount:123, ringCount:2 })
})

test('default MCP context follows the engaged human in its project and ignores late presence after leaving', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-01-05T12:00:00Z') })
  const { submit, world, tool } = await start(t)
  const original = await world()
  const { revision } = original
  const first = { id: 'first-client', actor: 'user', scope: 'observation-space', selection: ['observation-template'], foreground: true }
  const second = { id: 'second-client', actor: 'user', scope: null, selection: ['research-question'], foreground: true }
  const post = async (row, projectId = original.id) => {
    const response = await submit(`/api/collaboration/presence?projectId=${projectId}`, row)
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  const context = async (args = {}) => (await tool('workbench_read', { mode: 'context', projectId: original.id, ...args })).structuredContent
  const focus = async id => assert.equal((await context()).participant?.id, id)
  await post({ ...first, sequence: 1, engaged: true })
  await post({ ...second, sequence: 1, engaged: true })
  await focus(second.id)
  await post({ ...first, sequence: 2 })
  await focus(second.id)
  await post({ ...first, sequence: 3, engaged: true, camera,
    screenshot: { mimeType: 'image/png', data: png, revision } })
  await focus(first.id)

  await post({ ...first, sequence: 4, foreground: false })
  await focus(second.id)
  await post({ ...second, sequence: 2, foreground: false })
  await focus(first.id)
  await post({ id: 'background-client', actor: 'user', scope: null, selection: [], foreground: false, sequence: 1 })
  await focus(first.id)
  await post({ id: 'background-client', actor: 'user', action: 'leave', sequence: 2 })
  const explicit = await context({ participantId: second.id })
  assert.equal(explicit.participant.id, second.id)
  assert.deepEqual(explicit.selection.items.map(node => node.id), second.selection)
  assert.equal((await context({ scopeId: null })).participant, undefined)

  const otherId = 'second-project'
  assert.equal((await submit('/api/projects', { id: otherId, title: '第二项目' })).status, 201)
  const leave = { id: first.id, actor: first.actor, action: 'leave', sequence: 5 }
  await post(leave)
  await post({ ...first, sequence: 3, engaged: true })
  await focus(second.id)
  assert.equal((await tool('workbench_screenshot', { participantId: first.id })).isError, true)
  assert.ok(!(await context()).participants.some(row => row.id === first.id))
  await post({ ...first, scope: null, selection: [], sequence: 6, engaged: true }, otherId)
  assert.equal((await context({ projectId: otherId })).participant.id, first.id)
  await focus(second.id)
  await post({ ...leave, id: second.id, sequence: 3 })
  await focus(undefined)
  assert.equal((await world()).revision, revision)
})

test('the AI camera outlasts activity and can be renewed, expired or withdrawn in its project', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-01-05T12:00:00Z') })
  const { request, submit, world, message, tool } = await start(t)
  const { id: projectId, revision } = await world()
  const selected = ['research-question']
  const actor = { id:'shared-view-qa', actor:'gpt', projectId }
  const viewport = { scope:null, selection:selected, camera }
  const presence = async (view = {}, identity = actor) => tool('workbench_presence', { ...identity, ...view })
  const context = async (id = actor.id, project = projectId) => tool('workbench_read',
    { projectId:project, mode:'context', participantId:id })

  const catalog = (await message('tools/list')).tools
  const schema = catalog.find(row => row.name === 'workbench_presence').inputSchema
  assert.deepEqual(schema.properties.action.enum, ['leave'])
  assert.deepEqual(schema.oneOf.map(row => row.required), [['scope', 'selection'], ['action']])

  assert.equal((await submit('/api/collaboration/presence', {
    id:'human-no-extension', actor:'user', scope:null, selection:[], camera,
  })).status, 200)
  const activity = { kind:'editing', ids:selected }
  const first = (await presence({ ...viewport, status:'正在核对', activity })).structuredContent.participant
  assert.equal(first.online, true)
  assert.deepEqual(first.activity, activity)
  assert.equal(first.cameraExpiresAt, new Date(Date.now() + 300_000).toISOString())

  t.mock.timers.tick(30_000)
  const snapshot = await (await request('/api/collaboration')).json()
  assert.deepEqual(snapshot.participants.map(row => row.id), [actor.id])
  const paused = (await context()).structuredContent.participant
  assert.equal(paused.online, false)
  assert.deepEqual(paused.camera, camera)
  assert.deepEqual(paused.selection, selected)
  assert.equal(paused.activity, undefined)
  assert.equal(paused.status, undefined)

  t.mock.timers.tick(269_000)
  const resumed = (await presence({ scope:null, selection:selected, status:'再次核对' })).structuredContent.participant
  assert.equal(resumed.online, true)
  assert.equal(resumed.cameraExpiresAt, first.cameraExpiresAt)
  t.mock.timers.tick(1000)
  const expired = (await context()).structuredContent.participant
  assert.equal(expired.online, true)
  assert.equal(expired.camera, undefined)

  const movedCamera = { ...camera, x:200 }
  await presence(viewport)
  t.mock.timers.tick(240_000)
  const renewed = (await presence({ ...viewport, camera:movedCamera })).structuredContent.participant
  assert.equal(renewed.cameraExpiresAt, new Date(Date.now() + 300_000).toISOString())
  t.mock.timers.tick(61_000)
  assert.deepEqual((await context()).structuredContent.participant.camera, movedCamera)

  const otherId = 'independent-shared-camera'
  assert.equal((await submit('/api/projects', { id:otherId, title:'对照画板' })).status, 201)
  const elsewhere = { ...actor, projectId:otherId }
  await presence({ scope:null, selection:[], camera }, elsewhere)
  assert.equal((await presence({ action:'leave' }, { ...actor, actor:'codex' })).isError, true)
  assert.equal((await presence({ action:'leave', camera })).isError, true)
  assert.equal((await presence({ action:'leave' }, { ...actor, actor:'user' })).isError, true)
  assert.equal((await submit('/api/collaboration/presence', { id:actor.id, actor:actor.actor, action:'leave' })).status, 400)
  assert.deepEqual((await presence({ action:'leave' })).structuredContent, { id:actor.id, left:true })
  assert.equal((await context()).isError, true)
  assert.equal((await presence({ action:'leave' })).isError, false)
  assert.deepEqual((await context(actor.id, otherId)).structuredContent.participant.camera, camera)

  await presence(viewport)
  await presence({ scope:'observation-space', selection:['observation-template'] })
  assert.equal((await context()).structuredContent.participant.camera, undefined)
  t.mock.timers.tick(300_000)
  assert.equal((await context(actor.id, otherId)).isError, true)
  assert.equal((await world()).revision, revision)
})

test('presence and explicit screenshots stay outside the project revision and REST changes emit SSE', async t => {
  const { request, submit, tool, world } = await start(t)
  const { revision } = await world()
  const stream = await request('/api/collaboration/events', { signal: AbortSignal.timeout(5000) })
  const reader = stream.body.getReader()
  try {
    const initial = await reader.read()
    assert.match(new TextDecoder().decode(initial.value), /event: project/)
    const human = await submit('/api/collaboration/presence', {
      id: 'person', actor: 'user', scope: null, selection: ['research-question'], camera,
      screenshot: { mimeType: 'image/png', data: png, revision },
    })
    assert.equal(human.status, 200)
    assert.equal((await human.json()).participants[0].screenshot.data, undefined)
    const frame = await reader.read()
    assert.match(new TextDecoder().decode(frame.value), /event: collaboration/)
    const context = (await tool('workbench_read', { mode: 'context', participantId: 'person' })).structuredContent
    assert.deepEqual(context.participant.camera, camera)
    assert.equal(context.selection.items[0].id, 'research-question')
    assert.equal((await tool('workbench_screenshot', { participantId: 'person' })).content[0].data, png)
    assert.equal((await tool('workbench_presence', { id: 'person', actor: 'user', scope: null, selection: [] })).isError, true)
    const agent = (await tool('workbench_presence', { id: 'model', actor: 'codex', scope: null, selection: [], camera: { ...camera, z: 1 } })).structuredContent
    assert.equal(agent.participant.camera.z, 1)
    const revoke = await submit('/api/collaboration/presence', { id: 'person', actor: 'user', scope: null, selection: [], camera, screenshot: null })
    assert.equal(revoke.status, 200)
    assert.equal((await tool('workbench_screenshot', { participantId: 'person' })).isError, true)
    assert.equal((await world()).revision, revision)
    assert.equal((await submit('/api/project', { revision, nodes: [{ id: 'new-note', text: '共享写入' }] }, 'PATCH')).status, 200)
    let events = ''
    while (!events.includes('event: project')) {
      const next = await reader.read()
      assert.equal(next.done, false)
      events += new TextDecoder().decode(next.value)
    }
    assert.match(events, new RegExp(`"revision":${revision + 1}`))
  } finally {
    await reader.cancel()
  }
})

test('a gesture publishes changes of phase or target and ignores per-frame geometry', () => {
  const edit = { mode: 'editing', editingTarget: { id: 'research-question' } }
  assert.deepEqual(canvasActivity(edit), { kind: 'editing', ids: ['research-question'] })
  const resize = { mode: 'resizing', draggedIds: ['research-question', 'observation-space'] }
  const keys = Array.from({ length: 30 }, (_, w) => presenceInteractionKey({ ...resize, resizeDraft: { w, h: 80 } }))
  assert.equal(new Set(keys).size, 1)
  assert.notEqual(keys[0], presenceInteractionKey({ mode: 'idle' }))
  assert.notEqual(keys[0], presenceInteractionKey({ ...resize, draggedIds: ['observation-space'] }))
  const edge = { mode: 'creating-edge', draftEdge: { source: { nodeId: 'observation-space' } } }
  assert.equal(presenceInteractionKey(edge), presenceInteractionKey({ ...edge, draftEdge: {
    ...edge.draftEdge, snapTargetNodeId: 'research-question',
  } }))
})

test('scoped activity reaches the same collaboration and MCP views without project edits or repeat events', async t => {
  const { request, submit, tool, world } = await start(t)
  const { revision } = await world()
  const stream = await request('/api/collaboration/events', { signal: AbortSignal.timeout(5000) })
  const reader = stream.body.getReader()
  try {
    await reader.read()
    const participant = { id: 'edit-peer', actor: 'user', scope: null, selection: [], camera, foreground: true }
    const moving = { kind: 'moving', ids: ['research-question', 'observation-template', 'research-question'] }
    const update = async (activity, sequence) => submit('/api/collaboration/presence', { ...participant, sequence, activity })
    const result = await update(moving, 1)
    assert.equal(result.status, 200)
    assert.deepEqual((await result.json()).participants[0].activity, { kind: 'moving', ids: ['research-question'] })
    const context = async () => (await tool('workbench_read', { mode: 'context', participantId: participant.id })).structuredContent
    assert.deepEqual((await context()).participant.activity, { kind: 'moving', ids: ['research-question'] })
    assert.equal((await update({ kind: 'moving', ids: ['observation-template', 'research-question'] }, 2)).status, 200)
    assert.equal((await update({ kind: 'editing', ids: ['research-question'], text: 'private draft' }, 3)).status, 400)
    assert.equal((await world()).revision, revision)
    assert.equal((await update(null, 4)).status, 200)
    assert.equal((await update(moving, 3)).status, 200)
    assert.equal((await context()).participant.activity, undefined)
    assert.equal((await submit('/api/project', { revision, nodes: [{ id: 'event-marker', text: '确认结束' }] }, 'PATCH')).status, 200)
    let frames = ''
    while (!frames.includes('event: project')) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      frames += new TextDecoder().decode(chunk.value)
    }
    assert.equal((frames.match(/event: collaboration/g) ?? []).length, 2)
  } finally {
    await reader.cancel()
  }
})

test('a screenshot keeps the captured camera and selection while MCP follows the live view', async t => {
  const { submit, tool, world } = await start(t)
  const { id, revision } = await world()
  const shared = { mimeType: 'image/png', data: png, projectId: id, revision,
    view: { scope: null, camera, viewport: { width: 800, height: 600 }, selection: ['research-question'] } }
  const liveCamera = { x: 120, y: -90, z: 1 }
  const live = { id: 'person', actor: 'user', scope: null, selection: ['observation-space'],
    camera: liveCamera, viewport: { width: 1500, height: 850 } }
  const presence = (screenshot) => submit('/api/collaboration/presence', { ...live, screenshot })
  const screenshot = async () => (await tool('workbench_screenshot', { participantId: 'person' })).structuredContent
  assert.equal((await presence(shared)).status, 200)
  const context = (await tool('workbench_read', { mode: 'context', participantId: 'person' })).structuredContent
  assert.deepEqual(context.participant.camera, liveCamera)
  assert.deepEqual(context.viewport.size, live.viewport)
  assert.equal(context.selection.items[0].id, 'observation-space')
  assert.deepEqual((await screenshot()).camera, camera)
  assert.deepEqual((await screenshot()).viewport, shared.view.viewport)
  assert.deepEqual((await screenshot()).selection, ['research-question'])
  assert.equal((await presence({ ...shared, projectId: 'another-project' })).status, 400)
  assert.equal((await presence({ ...shared, view: { ...shared.view, scope: 'observation-space' } })).status, 400)

  assert.equal((await submit('/api/project', { revision, nodes: [{ id: 'new-info', text: '新事实' }] }, 'PATCH')).status, 200)
  const old = { ...shared, view: { ...shared.view, camera: liveCamera } }
  assert.equal((await presence(old)).status, 409)
  assert.equal((await screenshot()).revision, revision)
  assert.deepEqual((await screenshot()).camera, camera)
  assert.equal((await presence({ ...old, revision: revision + 1 })).status, 200)
  assert.deepEqual((await screenshot()).camera, liveCamera)
})

test('MCP viewport context prioritizes visible geometry and preserves separately selected connections', async t => {
  const { submit, tool, world } = await start(t)
  const { revision } = await world()
  const response = await submit('/api/project', { revision,
    nodes: [
      { id: 'view-source', text: '原始研究对象' }, { id: 'view-repeat', sourceId: 'view-source' },
      { id: 'view-turned', text: '在视口边缘旋转的对象' }, { id: 'view-hidden', text: '编组折叠后不显示' },
    ],
    groups: [{ id: 'view-fold', name: '折叠', scope: null, collapsed: true }],
    positions: [
      { id: 'view-source', x: 10340, y: 10, w: 50, h: 60 },
      { id: 'view-repeat', x: 10070, y: 50, w: 50, h: 50 },
      { id: 'view-turned', x: 10220, y: 40, w: 40, h: 110, angle: Math.PI / 2 },
      { id: 'view-hidden', x: 10085, y: 65, groups: ['view-fold'] },
    ],
    relations: [{ id: 'view-edge', from: 'view-repeat', to: 'view-turned', label: '观察路径' }],
  }, 'PATCH')
  assert.equal(response.status, 200, await response.text())
  const view = { id: 'reader', actor: 'user', scope: null, selection: [], camera: { x: 10000, y: 0, z: 2 },
    viewport: { width: 400, height: 320 } }
  const publish = data => submit('/api/collaboration/presence', data)
  const context = async args => {
    const result = await tool('workbench_read', { mode: 'context', ...args })
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent))
    return result.structuredContent
  }
  assert.equal((await publish(view)).status, 200)
  const first = await context()
  assert.deepEqual(first.viewport.bounds, { x: 10000, y: 0, w: 200, h: 160 })
  assert.deepEqual(first.viewport.objects.items.map(row => row.id), ['view-repeat', 'view-turned'])
  assert.deepEqual(first.context.local.selectionIds, [])
  assert.equal(first.context.local.focus, 'viewport')
  assert.deepEqual(first.context.local.artifacts.slice(0, 2).map(row => row.id), ['view-source', 'view-turned'])
  assert.deepEqual((await context({ limit: 1, offset: 1 })).viewport.objects.items.map(row => row.id), ['view-turned'])
  assert.equal((await context({ scopeId: null })).viewport, undefined)

  assert.equal((await publish({ ...view, selection: ['view-edge'], camera: { ...view.camera, x: 10300 } })).status, 200)
  const changed = await context()
  assert.deepEqual(changed.viewport.objects.items.map(row => row.id), ['view-source'])
  assert.deepEqual(changed.selectedRelations.items.map(row => row.id), ['view-edge'])
  assert.equal(changed.selection.total, 0)

  assert.equal((await publish({ ...view, selection: ['view-turned'] })).status, 200)
  const selected = await context()
  assert.equal(selected.context.local.focus, 'selection')
  assert.deepEqual(selected.context.local.selectionIds, ['view-turned'])
  assert.equal((await publish({ ...view, viewport: { width: -1, height: 320 } })).status, 400)
  assert.deepEqual((await context()).viewport.bounds, first.viewport.bounds)
})

test('a live manager agenda grounds an AI wait or selected opportunity in the reviewed project revision', async t => {
  const { submit, tool, world } = await start(t)
  const patch = async (body) => {
    const response = await submit('/api/project', { revision: (await world()).revision, ...body }, 'PATCH')
    assert.equal(response.status, 200)
    return response.json()
  }
  await patch({
    outline: { title: '比较人工个体的研究条件', text: '先核对现有依据，再决定是否继续实验。' },
    nodes: [{ id: 'validity-constraint', kind: 'constraint', text: '比较时保持初始条件一致' },
      { id: 'second-question', kind: 'question', text: '是否覆盖更长时间的观察？' },
      { id: 'short-window', kind: 'evidence', text: '短窗口结果波动' },
      { id: 'long-window', kind: 'evidence', text: '长窗口结果不一致' }],
    relations: [{ id: 'early-conflict', from: 'short-window', to: 'second-question', meaning: 'contradicts' },
      { id: 'late-conflict', from: 'long-window', to: 'second-question', meaning: 'contradicts' }],
  })
  await patch({ management: { type: 'worker', id: 'reviewer', name: '研究员', model: 'manual', environment: 'local',
    capabilities: ['review'] } })
  const basis = await patch({ management: { type: 'enqueue', id: 'followup', title: '检查观察窗口',
    capability: 'review', contextIds: ['second-question'] } })
  await submit('/api/collaboration/presence', { id: 'researcher', actor: 'user', selection: ['validity-constraint'], scope: null })
  const read = async () => (await tool('workbench_read', { mode: 'manager' })).structuredContent
  const review = (id, judgment, revision = basis.revision) => ({
    id: id + '-proposal', actor: 'codex', patch: { revision, management: { type: 'review', id, judgment } },
  })
  const accept = async id => submit('/api/collaboration/proposals/' + id + '-proposal', { action: 'apply' })
  const agenda = await read()
  assert.equal(agenda.project.revision, basis.revision)
  assert.equal(agenda.context.project.purpose.title, basis.outline.title)
  assert.deepEqual(agenda.attention[0].selection, ['validity-constraint'])
  assert.ok(agenda.principles.items.some(node => node.id === 'validity-constraint'))
  assert.deepEqual(agenda.recommended.proposal.contextIds, ['second-question', 'short-window', 'long-window'])
  assert.ok(agenda.context.local.artifacts.some(node => node.id === 'validity-constraint'))
  assert.equal(agenda.recommended.execution.ready, 1)
  assert.equal(agenda.tasks.items[0].id, 'followup')
  assert.equal(agenda.workers.items[0].id, 'reviewer')
  assert.equal(agenda.workers.items[0].running, 0)
  assert.equal(agenda.tasks.items[0].leaseId, undefined)

  const judgment = { action: 'wait', reason: '先保持初始条件，等待完整的一轮观察。', contextIds: ['validity-constraint'] }
  const proposal = review('deliberate-wait', judgment)
  assert.equal((await submit('/api/project', proposal.patch, 'PATCH')).status, 400)
  assert.equal((await tool('workbench_propose', review('unsupported', { action: 'start', reason: '开始' }))).isError, true)
  assert.equal((await tool('workbench_propose', { ...proposal, patch: { ...proposal.patch, nodes: [
    { id: 'unrelated', text: '不属于这次判断' },
  ] } })).isError, true)
  const preview = await tool('workbench_propose', proposal)
  assert.deepEqual(preview.structuredContent.managementReview, judgment)
  assert.equal((await world()).revision, basis.revision)
  assert.equal((await accept('deliberate-wait')).status, 200)
  const waiting = await world()
  assert.equal(waiting.management.decisions.at(-1).reason, judgment.reason)
  assert.equal(waiting.management.decisions.at(-1).author, 'codex')
  assert.equal(waiting.management.decisions.at(-1).basisRevision, basis.revision)
  assert.equal(waiting.management.tasks[0].status, 'queued')

  const selected = (await read()).agenda.items.find(candidate => candidate.key === 'question:second-question')
  assert.ok(selected)
  const stale = review('stale-judgment', { action: 'suggest', reason: '扩展观察窗口。', candidateKey: selected.key }, waiting.revision)
  assert.equal((await tool('workbench_propose', stale)).structuredContent.managementReview.title, selected.title)
  const afterEdit = await patch({ positions: [{ id: 'second-question', x: 125 }] })
  assert.equal((await accept('stale-judgment')).status, 409)
  assert.equal((await world()).revision, afterEdit.revision)

  const candidate = review('selected-judgment', { action: 'suggest', reason: '优先扩展观察窗口。', candidateKey: selected.key }, afterEdit.revision)
  assert.equal((await tool('workbench_propose', candidate)).isError, false)
  assert.equal((await accept('selected-judgment')).status, 200)
  const withCandidate = await patch({ management: { type: 'feedback', id: 'selected-judgment',
    value: 4, direction: 5, timing: 'later', note: '等基准完成' } })
  assert.equal((await read()).feedback[0].feedback.timing, 'later')

  const opportunity = { id: 'holdout', title: '增加独立对照', capability: 'architecture' }
  const unsupported = { action: 'suggest', reason: '独立核对可减少归因歧义。', opportunity }
  assert.equal((await tool('workbench_propose', review('missing-basis', unsupported, withCandidate.revision))).isError, true)
  const novel = { ...unsupported, contextIds: ['validity-constraint'] }
  assert.equal((await tool('workbench_propose', review('new-opportunity', novel, withCandidate.revision))).isError, false)
  assert.equal((await accept('new-opportunity')).status, 200)
  const result = await world()
  assert.equal(result.management.decisions.at(-1).proposal.key, 'opportunity:holdout')
  assert.equal(result.management.tasks.length, 1)
})

test('management history reopens the immutable decision and its exact local project basis', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-01-05T12:00:00Z') })
  const { request, submit, tool, world } = await start(t)
  const patch = async (body, projectId) => {
    const path = projectId ? '/api/project?projectId=' + projectId : '/api/project'
    const current = await (await request(path)).json()
    const response = await submit(path, { revision: current.revision, ...body }, 'PATCH')
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  const outline = { title: '最初的研究主旨', text: '保留和复核原始依据。' }
  const basis = await patch({ outline,
    nodes: [{ id: 'basis-question', kind: 'question', text: '旧版本研究对象', semantic: {
      observedAt: '2025-01-01T00:00:00.000Z', expiresAt: '2025-01-06T00:00:00.000Z',
    } }, { id: 'basis-view', sourceId: 'basis-question' }],
    positions: [{ id: 'basis-view', x: 311 }],
    message: { id: 'basis-message', text: '判断前的讨论依据', contextIds: ['basis-view'] },
  })
  const judgment = { action: 'suggest', reason: '用原始证据重新核对。', candidateKey: 'question:basis-question',
    contextIds: ['basis-view'] }
  const staged = await tool('workbench_propose', { id: 'history-proposal', actor: 'codex',
    patch: { revision: basis.revision, management: { type: 'review', id: 'original-judgment', judgment } } })
  assert.equal(staged.isError, false, staged.structuredContent.error)
  const suggestionId = staged.structuredContent.managementReview.suggestionId
  assert.ok(suggestionId)
  assert.equal(staged.structuredContent.changes.find(row => row.collection === 'nodes' && row.id === suggestionId).operation, 'add')
  assert.equal((await world()).nodes.some(node => node.id === suggestionId), false)
  const committed = await submit('/api/collaboration/proposals/history-proposal', { action: 'apply' })
  assert.equal(committed.status, 200)
  const recorded = await committed.json()
  const provenance = { projectId: recorded.id, decisionId: 'original-judgment' }
  const suggestion = recorded.nodes.find(node => node.id === suggestionId)
  assert.equal(suggestion.kind, 'suggestion')
  assert.deepEqual(suggestion.suggestion, provenance)
  assert.equal(recorded.management.decisions[0].proposal.boardNodeId, suggestionId)
  const forged = await tool('workbench_propose', { id: 'forged-suggestion', actor: 'codex', patch: { revision: recorded.revision,
    nodes: [{ id: 'forged', kind: 'suggestion', text: '任意便签', suggestion: provenance }] } })
  assert.equal(forged.isError, true)
  const repeated = await tool('workbench_propose', { id: 'repeated-history-proposal', actor: 'codex',
    patch: { revision: recorded.revision, management: { type: 'review', id: 'later-judgment', judgment } } })
  assert.equal(repeated.isError, false, repeated.structuredContent.error)
  assert.equal(repeated.structuredContent.managementReview.suggestionId, undefined)
  assert.equal((await submit('/api/collaboration/proposals/repeated-history-proposal', { action: 'apply' })).status, 200)
  assert.deepEqual((await world()).nodes.filter(node => node.kind === 'suggestion').map(node => node.id), [suggestionId])

  t.mock.timers.setTime(Date.parse('2025-01-07T12:00:00Z'))
  await patch({ outline: { title: '新的研究主旨', text: '替代旧主旨。' },
    nodes: [{ id: 'basis-question', text: '改写后的对象' }, { id: 'suggestion-appearance', sourceId: suggestionId }],
    removeNodes: ['basis-view'], removeMessages: ['basis-message'],
    message: { id: 'later-message', text: '判断之后的讨论', contextIds: ['basis-question'] },
  })
  await patch({ management: { type: 'feedback', id: 'later-judgment', value: 3, direction: 3, timing: 'now' } })
  const updated = await patch({ management: { type: 'feedback', id: 'original-judgment',
    value: 4, direction: 5, timing: 'later', note: '之后的用户评价' } })
  const manager = (await tool('workbench_read', { mode: 'manager' })).structuredContent
  assert.deepEqual(manager.feedback.map(row => row.id), ['original-judgment'])
  const read = async args => (await tool('workbench_read', { mode: 'management_history', ...args })).structuredContent

  const list = await read({ limit: 1 })
  assert.deepEqual(list.decisions.items.map(row => row.id), ['later-judgment'])
  const [original] = (await read({ offset: list.decisions.nextOffset })).decisions.items
  assert.equal(original.id, 'original-judgment')
  assert.equal(original.proposal.boardNodeId, suggestionId)
  const appearance = (await tool('workbench_read', { mode: 'node', nodeId: 'suggestion-appearance' })).structuredContent.node
  assert.deepEqual(appearance.suggestion, provenance)
  assert.deepEqual(appearance.suggestionDecision, { id: 'original-judgment', basisRevision: basis.revision })
  const detail = await read({ decisionId: 'original-judgment' })
  assert.equal(detail.project.revision, updated.revision)
  assert.equal(detail.recordedRevision, recorded.revision)
  assert.equal(detail.basis.revision, basis.revision)
  assert.deepEqual(detail.decision, recorded.management.decisions[0])
  assert.equal(detail.feedback.note, '之后的用户评价')
  assert.deepEqual(detail.basis.outline, outline)
  const historical = detail.basis.context.local
  assert.equal(historical.artifacts[0].text, '旧版本研究对象')
  assert.equal(historical.artifacts[0].freshness, 'current')
  assert.deepEqual(historical.messages.map(row => row.id), ['basis-message'])

  const lookup = { decisionId: 'original-judgment', nodeId: 'basis-view' }
  const first = (await read({ ...lookup, textLength: 3 })).basis.node
  assert.equal(first.position.x, 311)
  assert.equal(first.objectId, 'basis-question')
  const tail = (await read({ ...lookup, textOffset: first.textPage.nextTextOffset })).basis.node
  assert.equal(first.text + tail.text, '旧版本研究对象')
  assert.equal((await tool('workbench_read', { mode: 'management_history', decisionId: 'original-judgment', nodeId: suggestionId })).isError, true)
  assert.equal((await tool('workbench_read', { mode: 'management_history', decisionId: 'unknown' })).isError, true)
  assert.equal((await world()).revision, updated.revision)

  const bundle = await (await request('/api/projects/' + updated.id + '/export')).json()
  const copy = await submit('/api/projects', { id: 'imported-history', title: '导入副本', document: bundle })
  assert.equal(copy.status, 201)
  await patch({ outline: { text: '导入后的第一版。' } }, 'imported-history')
  await patch({ outline: { text: '导入后的第二版。' } }, 'imported-history')
  const imported = await read({ projectId: 'imported-history', decisionId: 'original-judgment' })
  assert.equal(imported.decision.id, 'original-judgment')
  assert.deepEqual(imported.basis, { revision: basis.revision, available: false, reason: 'missing-local-history' })
  const archived = (await tool('workbench_read', { projectId: 'imported-history', mode: 'node', nodeId: suggestionId })).structuredContent.node
  assert.equal(archived.text, suggestion.text)
  assert.deepEqual(archived.suggestion, provenance)
  assert.equal(archived.suggestionDecision, undefined)
})

test('assets use immutable local URLs and reject cross-origin access', async t => {
  const { request, submit, world } = await start(t)
  const { revision } = await world()
  const bytes = Buffer.from(png, 'base64')
  const uploaded = await request('/api/assets', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: bytes })
  assert.equal(uploaded.status, 201)
  const { url } = await uploaded.json()
  const image = await request(url)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.ok(bytes.equals(Buffer.from(await image.arrayBuffer())))
  assert.equal((await request(url, { headers: { Origin: 'https://example.com' } })).status, 403)
  const invalid = await submit('/api/project', { revision, nodes: [{ id: 'media', media: [
    { type: 'image', url: '/api/assets/00000000-0000-0000-0000-000000000000', name: 'missing.png' },
  ] }] }, 'PATCH')
  assert.equal(invalid.status, 400)
  const valid = await submit('/api/project', { revision, nodes: [{ id: 'media', media: [
    { type: 'image', url, name: 'image.png' },
  ] }] }, 'PATCH')
  assert.equal(valid.status, 200)

  const html = await request('/api/assets', { method: 'POST',
    headers: { 'Content-Type': 'text/html', 'X-Workbench-Filename': encodeURIComponent('附件.html') },
    body: '<h1>附件</h1>',
  })
  const download = await request((await html.json()).url)
  assert.equal(download.headers.get('content-type'), 'application/octet-stream')
  assert.equal(download.headers.get('content-disposition'), "attachment; filename*=UTF-8''%E9%99%84%E4%BB%B6.html")
  assert.equal(await download.text(), '<h1>附件</h1>')
})

test('proposals integrate with native canvas undo and redo for both dismiss and apply', async t => {
  const { request, submit, world, tool } = await start(t)
  const initial = await world()
  const basePatch = await submit('/api/project', { revision: initial.revision, nodes: [
    { id: 'undo-target', text: '初始内容' },
  ] }, 'PATCH')
  assert.equal(basePatch.status, 200)
  const base = await basePatch.json()
  const clientId = '11111111-1111-4111-8111-111111111111'
  const historyUrl = `/api/project/history/canvas?clientId=${clientId}`

  const proposed = await tool('workbench_propose', {
    id: 'undo-demo-proposal',
    actor: 'codex',
    patch: { revision: base.revision, nodes: [{ id: 'undo-target', text: '提案修改后' }] },
  })
  assert.equal(proposed.isError, false)
  const reviewId = proposed.structuredContent.reviewId

  const dismissed = await submit('/api/collaboration/proposals/undo-demo-proposal', {
    action: 'dismiss', basisRevision: base.revision, reviewId, clientId, scope: null,
  })
  assert.equal(dismissed.status, 200)
  assert.equal((await request('/api/collaboration').then(r => r.json())).proposals.length, 0)
  const afterDismissHist = await request(historyUrl).then(r => r.json())
  assert.equal(afterDismissHist.canUndo, true)
  assert.equal(afterDismissHist.canRedo, false)

  const undoDismiss = await submit('/api/project/history/canvas', {
    clientId, scope: null, revision: afterDismissHist.revision, direction: 'undo',
  })
  assert.equal(undoDismiss.status, 200)
  const afterUndoDismiss = await undoDismiss.json()
  assert.equal(afterUndoDismiss.history.canUndo, false)
  assert.equal(afterUndoDismiss.history.canRedo, true)
  assert.equal((await request('/api/collaboration').then(r => r.json())).proposals.length, 1)

  const redoDismiss = await submit('/api/project/history/canvas', {
    clientId, scope: null, revision: afterUndoDismiss.world.revision, direction: 'redo',
  })
  assert.equal(redoDismiss.status, 200)
  assert.equal((await request('/api/collaboration').then(r => r.json())).proposals.length, 0)

  const undoDismissAgain = await submit('/api/project/history/canvas', {
    clientId, scope: null, revision: base.revision, direction: 'undo',
  })
  assert.equal(undoDismissAgain.status, 200)
  assert.equal((await request('/api/collaboration').then(r => r.json())).proposals.length, 1)

  const applied = await submit('/api/collaboration/proposals/undo-demo-proposal', {
    action: 'apply', basisRevision: base.revision, reviewId, clientId, scope: null,
  })
  assert.equal(applied.status, 200)
  const appliedWorld = await world()
  assert.equal(appliedWorld.nodes.find(n => n.id === 'undo-target').text, '提案修改后')
  assert.equal((await request('/api/collaboration').then(r => r.json())).proposals.length, 0)
  const afterApplyHist = await request(historyUrl).then(r => r.json())
  assert.equal(afterApplyHist.canUndo, true)

  const undoApply = await submit('/api/project/history/canvas', {
    clientId, scope: null, revision: appliedWorld.revision, direction: 'undo',
  })
  assert.equal(undoApply.status, 200)
  const afterUndoApply = await undoApply.json()
  assert.equal(afterUndoApply.world.nodes.find(n => n.id === 'undo-target').text, '初始内容')
  assert.equal(afterUndoApply.history.canRedo, true)
  const restoredCollab = await request('/api/collaboration').then(r => r.json())
  assert.equal(restoredCollab.proposals.length, 1)
  assert.equal(restoredCollab.proposals[0].stale, false)

  const redoApply = await submit('/api/project/history/canvas', {
    clientId, scope: null, revision: afterUndoApply.world.revision, direction: 'redo',
  })
  assert.equal(redoApply.status, 200)
  const afterRedoApply = await redoApply.json()
  assert.equal(afterRedoApply.world.nodes.find(n => n.id === 'undo-target').text, '提案修改后')
  assert.equal((await request('/api/collaboration').then(r => r.json())).proposals.length, 0)
})
