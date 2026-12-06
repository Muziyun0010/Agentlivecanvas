import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { captureExperiment, defaultExperiment, readExperimentFile } from '../src/experiment.mjs'
import { createSession } from '../src/session.mjs'

async function start(t) {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch('http://127.0.0.1:' + server.address().port + path, options)
  const send = (path, method, body) => request(path, { method, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' } })
  const api = async (path, method, body) => {
    const response = method ? await send(path, method, body) : await request(path)
    const result = await response.json()
    assert.ok(response.ok, result.error)
    return result
  }
  const propose = async (id, patch) => (await api('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'workbench_propose', arguments: { id, actor: 'codex', patch } } })).result
  return { request, send, api, propose }
}

const modelSource = objectId => ({ id: 'experiment', label: '实验', objectId })
const referenceSource = objectId => ({ id: 'reference-run', label: '原记录', objectId })
const resultEvidence = (id, experimentRun, sources) => ({ id, kind: 'evidence', text: '复验记录', experimentRun, sources })
const modifiedExperiment = { ...defaultExperiment, states: defaultExperiment.states.map(state => ({ ...state, initial: 2 })) }

async function seed(api, originalDefinition = defaultExperiment, definition = modifiedExperiment, input = { stimulus: .2 }) {
  const { revision } = await api('/api/project')
  const original = captureExperiment(originalDefinition, input)
  return api('/api/project', 'PATCH', { revision, nodes: [
    { id: 'lineage-model', kind: 'experiment', experiment: definition },
    { id: 'lineage-view', sourceId: 'lineage-model' },
    { id: 'other-model', kind: 'experiment', experiment: definition },
    resultEvidence('lineage-original', original, [modelSource('lineage-view')]),
    { id: 'original-view', sourceId: 'lineage-original' },
  ] })
}

test('REST and native MCP enforce the cited experiment, saved basis and actual rerun conditions', async t => {
  const { api, send, propose } = await start(t)
  const { revision } = await seed(api)
  const proposalPath = '/api/collaboration/proposals/lineage-proposal'
  const sources = [modelSource('lineage-view'), referenceSource('original-view')]
  const patch = (experimentRun, citations = sources) => ({ revision,
    nodes: [resultEvidence('lineage-repeat', experimentRun, citations)] })
  const mismatched = patch(captureExperiment(modifiedExperiment, { stimulus: 1.7 }))
  const direct = await send('/api/project', 'PATCH', mismatched)
  assert.equal(direct.status, 400)
  assert.match((await direct.json()).error, /完整运行条件/)
  const native = await propose('lineage-proposal', mismatched)
  assert.equal(native.isError, true)
  assert.match(native.structuredContent.error, /完整运行条件/)
  assert.equal((await send(proposalPath, 'POST', { action: 'apply' })).status, 404)
  assert.equal((await api('/api/project')).revision, revision)

  const run = captureExperiment(modifiedExperiment, { stimulus: .2 })
  const other = patch(run, [modelSource('other-model'), referenceSource('lineage-original')])
  assert.match((await propose('other-lineage', other)).structuredContent.error, /同一实验/)
  const oldDefinition = patch(captureExperiment(defaultExperiment, { stimulus: .2 }))
  assert.match((await propose('old-definition', oldDefinition)).structuredContent.error, /当前实验定义/)
  const unsaved = patch(run, [modelSource('lineage-model'), referenceSource('unsaved-basis')])
  unsaved.nodes.push(resultEvidence('unsaved-basis', run, [modelSource('lineage-model')]))
  assert.match((await propose('unsaved-lineage', unsaved)).structuredContent.error, /已保存记录/)
  const replaced = patch(run)
  replaced.nodes.push({ id: 'lineage-original', experimentRun: captureExperiment(defaultExperiment, { stimulus: .6 }) })
  assert.match((await propose('replaced-basis', replaced)).structuredContent.error, /已保存记录/)

  const proposal = await propose('lineage-proposal', patch(run))
  assert.equal(proposal.isError, false, proposal.structuredContent.error)
  assert.equal((await api('/api/project')).revision, revision)
  await api(proposalPath, 'POST', { action: 'apply' })
  const saved = await api('/api/project')
  assert.deepEqual(saved.nodes.find(node => node.id === 'lineage-repeat').experimentRun, run)
  assert.deepEqual(saved.nodes.find(node => node.id === 'lineage-repeat').sources, sources)
  const cycle = await send('/api/project', 'PATCH', { revision: saved.revision,
    nodes: [{ id: 'lineage-original', sources: [modelSource('lineage-model'), referenceSource('lineage-repeat')] }] })
  assert.equal(cycle.status, 400)
  assert.match((await cycle.json()).error, /形成循环/)
})

test('interactive rerun provenance checks the complete archived event sequence', async t => {
  const { api, propose } = await start(t)
  const fixture = await readFile(new URL('../examples/activity-ring.experiment.json', import.meta.url), 'utf8')
  const original = readExperimentFile(fixture)
  const current = { ...original, program: { ...original.program,
    source: original.program.source.replace('(random seed i)', '(* 0.5 (random seed i))') } }
  const events = [{ type: 'set', id: 'seed', value: 17 }, { type: 'action', id: 'advance' }]
  const { revision } = await seed(api, original, current, events)
  const proposeRun = (id, input) => propose(id, { revision, nodes: [resultEvidence(id, captureExperiment(current, input),
    [modelSource('lineage-model'), referenceSource('lineage-original')])] })
  const changed = await proposeRun('changed-events', [...events, { type: 'action', id: 'advance' }])
  assert.equal(changed.isError, true)
  assert.match(changed.structuredContent.error, /完整运行条件/)
  const valid = await proposeRun('same-events', events)
  assert.equal(valid.isError, false, valid.structuredContent.error)
})

test('previously recorded claims survive historical restore, canvas redo, branch merge and portable import', async t => {
  const { api, request } = await start(t)
  const original = await seed(api)
  const session = createSession(() => null, { request })
  await session.sync()
  const sources = [modelSource('lineage-model'), referenceSource('lineage-original')]
  const run = captureExperiment(modifiedExperiment, { stimulus: .2 })
  const first = await session.mutateCanvas(() => ({ nodes: [resultEvidence('portable-repeat', run, sources)] }))
  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.nodes.some(node => node.id === 'portable-repeat'), false)
  await session.read().applyCanvasHistory('redo')
  assert.deepEqual(session.read().world.nodes.find(node => node.id === 'portable-repeat').experimentRun, run)

  const changed = await session.mutate(() => ({ nodes: [{ id: 'lineage-model', experiment: defaultExperiment }],
    removeNodes: ['lineage-original', 'original-view'] }))
  const reworded = [{ ...sources[0], label: '原模型' }, sources[1]]
  const revised = await session.mutate(() => ({ nodes: [{ id: 'portable-repeat', text: '原复验记录', sources: reworded }] }))
  assert.equal(revised.revision, changed.revision + 1)

  const beforeRemoval = await session.mutate(() => ({ removeNodes: ['portable-repeat'] }))
  const restored = await api(`/api/project/history/${first.revision}/restore`, 'POST',
    { revision: beforeRemoval.revision, objectIds: ['portable-repeat'] })
  const archivedNode = restored.nodes.find(node => node.id === 'portable-repeat')
  assert.deepEqual(archivedNode.sources, sources)
  assert.deepEqual(archivedNode.experimentRun, run)
  assert.equal(restored.nodes.some(node => node.id === 'lineage-original'), false)

  const branch = await api(`/api/projects/${original.id}/branches`, 'POST', { revision: restored.revision,
    id: 'portable-lineage-branch', title: '归档分支', objectIds: ['portable-repeat'] })
  assert.deepEqual(branch.nodes.find(node => node.id === 'portable-repeat'), archivedNode)
  const branchEdited = await api('/api/project?projectId=portable-lineage-branch', 'PATCH',
    { revision: branch.revision, nodes: [{ id: 'portable-repeat', text: '已复核记录' }] })
  const merged = await api('/api/projects/portable-lineage-branch/merge', 'POST',
    { revision: restored.revision, branchRevision: branchEdited.revision, objectIds: ['portable-repeat'] })
  const mergedNode = merged.nodes.find(node => node.id === 'portable-repeat')
  assert.deepEqual(mergedNode, { ...archivedNode, text: '已复核记录' })

  const document = await api(`/api/projects/${original.id}/export`)
  const portable = await api('/api/projects', 'POST', { id: 'portable-lineage-copy', title: '导入归档', document })
  assert.deepEqual(portable.nodes.find(node => node.id === 'portable-repeat'), mergedNode)
})
