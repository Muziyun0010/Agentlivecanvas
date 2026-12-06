import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { addBoardObject } from '../src/board-store.mjs'
import { canonicalExperimentJson, captureExperiment, defaultExperiment, readExperimentFile } from '../src/experiment.mjs'
import { experimentDefinitionPatch, experimentEvidenceDraft, experimentFromArchivePatch, experimentNodeDraft, experimentRerunBasis,
  experimentRerunInput, isExperimentFileName, readExperimentArchive, revalidatedExperimentEvidencePatch,
  newExperimentPatch, questionExperimentRerunBasis, questionExperimentRuns, rerunEvidencePatch, rerunExperiment,
  sameExperimentRerunBasis } from '../src/experiment-workflow.mjs'
import { experimentRevalidation } from '../src/experiment-revalidation.mjs'
import { managementAgenda } from '../src/management.mjs'
import { createSession, projectUrl } from '../src/session.mjs'

const widget = readExperimentFile(await readFile(new URL('../examples/activity-ring.experiment.json', import.meta.url), 'utf8'))
const events = [{ type: 'set', id: 'seed', value: 17 }, { type: 'set', id: 'ticks', value: 1 },
  { type: 'action', id: 'pulse' }, ...Array.from({ length: 16 }, () => ({ type: 'action', id: 'advance' }))]

test('portable experiment files become runnable objects in the current space and use canvas undo', async t => {
  assert.equal(isExperimentFileName('Activity.EXPERIMENT.JSON'), true)
  assert.equal(isExperimentFileName('notes.json'), false)
  assert.equal(isExperimentFileName('notes.experiment.json.pdf'), false)
  const { size, data, text } = experimentNodeDraft(widget, 'renamed.experiment.json')
  assert.equal(text, widget.presentation.name)
  assert.equal(experimentNodeDraft(defaultExperiment, '参数扫描.experiment.json').text, '参数扫描')
  assert.equal(experimentNodeDraft(defaultExperiment).text, '新建实验')

  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = createSession(() => null, { request })
  await session.sync()
  await session.mutate(() => ({ nodes: [{ id: 'import-space', text: '便携实验' }] }))
  await session.open('import-space')
  const { store } = session.read()
  const id = addBoardObject(store, { x: 120, y: 40, ...size }, data, text)
  assert.equal(await session.save(), true)
  const { world } = session.read()
  const imported = world.nodes.find(node => node.id === id)
  assert.equal(imported.kind, 'experiment')
  assert.equal(imported.parentId, 'import-space')
  assert.equal(imported.media, undefined)
  assert.deepEqual(imported.experiment, widget)
  assert.equal(world.positions.find(position => position.id === id).x, 120)
  assert.deepEqual(captureExperiment(imported.experiment, events).series, captureExperiment(widget, events).series)
  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.nodes.some(node => node.id === id), false)
  await session.read().applyCanvasHistory('redo')
  assert.deepEqual(session.read().world.nodes.find(node => node.id === id).experiment, widget)
})

test('adding a validated experiment draft pins its project, space and chosen canvas point', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = createSession(() => null, { request })
  await session.sync()
  await session.mutate(() => ({ nodes: [{ id: 'draft-space', text: '实验空间' }] }))
  await session.open('draft-space')
  const { world, scope } = session.read()
  const target = { id: 'prepared-experiment', projectId: world.id, scope, point: { x: 300, y: 255 } }
  const candidate = readExperimentFile(JSON.stringify(widget))
  assert.deepEqual(captureExperiment(candidate, events).series, captureExperiment(widget, events).series)
  assert.equal(session.read().world.revision, world.revision)
  assert.throws(() => newExperimentPatch(world, { ...target, projectId: 'other' }, candidate), /画布已切换/)
  assert.throws(() => newExperimentPatch(world, { ...target, scope: 'gone' }, candidate), /画布已切换或删除/)

  const saved = await session.mutateCanvas(base => newExperimentPatch(base, target, candidate))
  assert.equal(saved.revision, world.revision + 1)
  const { text, experiment, parentId } = saved.nodes.find(node => node.id === target.id)
  assert.deepEqual({ text, experiment, parentId }, { text: candidate.presentation.name, experiment: candidate, parentId: scope })
  const { x, y, w, h } = saved.positions.find(position => position.id === target.id)
  assert.deepEqual({ x: x + w / 2, y: y + h / 2 }, target.point)
  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.nodes.some(node => node.id === target.id), false)
})

test('same-condition reruns preserve timed inputs and reject incompatible definitions', () => {
  const original = captureExperiment(defaultExperiment, { stimulus: 1.5 })
  const change = structuredClone(defaultExperiment)
  change.parameters.find(item => item.id === 'stimulus').default = 0.5
  change.states[0].initial = 2
  const preview = rerunExperiment(original, change)
  assert.deepEqual(preview.input, original.inputs)
  assert.equal(preview.series[0].values[0], 2)
  assert.throws(() => rerunExperiment(original, { ...change, steps: 49 }), /运行步数/)
  assert.throws(() => rerunExperiment(original, { ...change, parameters: change.parameters.slice(1) }), /参数 ID/)
  assert.throws(() => rerunExperiment(original, widget), /运行方式/)
  change.parameters.find(item => item.id === 'stimulus').max = 1
  assert.throws(() => rerunExperiment(original, change), /参数 stimulus 超出范围/)
  const archive = captureExperiment(widget, events)
  const changedWidget = structuredClone(widget)
  changedWidget.parameters.find(item => item.id === 'seed').default = 20
  assert.throws(() => rerunExperiment(archive, changedWidget), /seed 的初始值/)
  changedWidget.parameters.find(item => item.id === 'seed').default = 12
  changedWidget.actions = changedWidget.actions.filter(action => action.id !== 'advance')
  assert.throws(() => rerunExperiment(archive, changedWidget), /缺少原记录使用的动作 advance/)
  changedWidget.actions = widget.actions
  changedWidget.parameters.find(item => item.id === 'seed').max = 16
  assert.throws(() => rerunExperiment(archive, changedWidget), /第 1 次交互：参数 seed 超出范围/)
})

test('an interactive definition draft stays detached until explicitly saved through its reused view', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const request = (path, options) => fetch(origin + path, options)
  const session = createSession(() => null, { request })
  await session.sync()
  await session.mutate(() => ({ nodes: [
    { id: 'draft-space', text: '草稿试运行' },
    { id: 'draft-model', kind: 'experiment', parentId: 'draft-space', text: '保留原正文', experiment: widget },
    { id: 'draft-view', sourceId: 'draft-model' },
  ] }))
  const before = session.read().world
  const base = canonicalExperimentJson(widget)
  const candidate = { ...widget, program: { ...widget.program,
    source: widget.program.source.replace('(random seed i)', '(* 0.5 (random seed i))') } }
  const preview = captureExperiment(readExperimentFile(JSON.stringify(candidate)), events)
  assert.notDeepEqual(preview.series, captureExperiment(widget, events).series)
  assert.equal(session.read().world.revision, before.revision)
  assert.deepEqual(session.read().store.getNode('draft-view').data.experiment, widget)

  await session.mutate(() => ({ nodes: [{ id: 'draft-model', text: '同时更新的正文' }] }))
  await session.mutateCanvas(world => experimentDefinitionPatch(world, 'draft-view', 'draft-model', base, candidate))
  const saved = session.read().world
  const experiment = saved.nodes.find(node => node.id === 'draft-model')
  assert.deepEqual(experiment.experiment, candidate)
  assert.equal(experiment.text, '同时更新的正文')
  assert.equal(experiment.parentId, 'draft-space')
  assert.deepEqual(session.read().store.getNode('draft-view').data.experiment, candidate)
  assert.equal(saved.nodes.some(node => node.experimentRun), false)
  await assert.rejects(session.mutateCanvas(world => experimentDefinitionPatch(world, 'draft-view', 'draft-model', base, widget)), /实验定义已更新/)
  assert.throws(() => experimentDefinitionPatch(saved, 'removed-view', 'draft-model', base, widget), /找不到原实验/)
  await session.read().applyCanvasHistory('undo')
  assert.deepEqual(session.read().store.getNode('draft-view').data.experiment, widget)
  assert.equal(session.read().world.nodes.find(node => node.id === 'draft-model').text, '同时更新的正文')
})

test('an archived delayed-credit run opens an independent experiment without its original model', async t => {
  const definition = readExperimentFile(await readFile(new URL('../examples/delayed-credit.experiment.json', import.meta.url), 'utf8'))
  const archivedInput = ['advance', 'advance', 'advance', 'distractor', 'advance', 'advance', 'timing', 'matched']
    .map(id => ({ type: 'action', id }))
  const archive = captureExperiment(definition, archivedInput)
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = createSession(() => null, { request })
  await session.sync()
  await session.mutate(() => ({ nodes: [
    { id: 'credit-lab', text: '延迟归因实验室' },
    { id: 'credit-model', kind: 'experiment', text: '历史模型', experiment: definition },
    { id: 'credit-result', kind: 'evidence', text: '时间归因和来源匹配对照', experimentRun: archive,
      sources: [{ id: 'experiment', objectId: 'credit-model', label: '历史模型' }] },
    { id: 'credit-result-view', parentId: 'credit-lab', sourceId: 'credit-result' },
  ], positions: [{ id: 'credit-result-view', x: 400, y: 200, w: 250 }] }))
  await session.mutate(() => ({ removeNodes: ['credit-model'] }))
  await session.open('credit-lab')
  const before = session.read().world
  const candidate = { ...definition, program: { ...definition.program,
    source: definition.program.source.replace('(* 0.8187307530779818 trace)', '(* 0.75 trace)') } }
  const input = experimentRerunInput(archive, candidate)
  assert.deepEqual(input, archivedInput)
  assert.notDeepEqual(captureExperiment(candidate, input).series, archive.series)
  assert.deepEqual(session.read().world, before)
  const options = { appearanceId: 'credit-result-view', evidenceId: 'credit-result', scope: 'credit-lab', archive, definition: candidate }
  await assert.rejects(session.mutateCanvas(world => experimentFromArchivePatch(world, { ...options, scope: null })), /所在空间已变化/)
  await assert.rejects(session.mutateCanvas(world => experimentFromArchivePatch(world, { ...options, evidenceId: 'other-run' })), /原运行记录/)
  const wrongArchive = { ...archive, recordedAt: '2000-01-01T00:00:00.000Z' }
  await assert.rejects(session.mutateCanvas(world => experimentFromArchivePatch(world, { ...options, archive: wrongArchive })), /记录或所在空间已变化/)
  let newId
  const saved = await session.mutateCanvas(world => {
    const patch = experimentFromArchivePatch(world, options)
    newId = patch.nodes[0].id
    return patch
  })
  const copied = saved.nodes.find(node => node.id === newId)
  assert.equal(copied.parentId, 'credit-lab')
  assert.equal(copied.kind, 'experiment')
  assert.equal(copied.sourceId, undefined)
  assert.equal(copied.experimentRun, undefined)
  assert.deepEqual(copied.experiment, candidate)
  assert.equal(copied.sources[0].objectId, 'credit-result')
  assert.match(copied.text, /\[@archived-run\]/)
  assert.equal(saved.positions.find(row => row.id === newId).x, 714)
  assert.deepEqual(saved.nodes.find(node => node.id === 'credit-result').experimentRun, archive)
  assert.equal(saved.nodes.some(node => node.id === 'credit-model'), false)
  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.nodes.some(node => node.id === newId), false)
  await session.read().applyCanvasHistory('redo')
  assert.deepEqual(session.read().world.nodes.find(node => node.id === newId), copied)
})

test('branch preview replays the complete original archive and records only on explicit save', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  async function api(path, method, body) {
    const response = await request(path, body && { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
    const result = await response.json()
    assert.ok(response.ok, result.error)
    return result
  }

  const original = await api('/api/project')
  const experimentId = 'ring-experiment'
  const archiveId = 'ring-original-run'
  const branchId = 'ring-alternative'
  const spaceId = 'ring-scope'
  const archive = captureExperiment(widget, events)
  const originalWithEvidence = await api('/api/project', 'PATCH', { revision: original.revision, nodes: [
    { id: spaceId, text: '传播模型' },
    { id: experimentId, parentId: spaceId, kind: 'experiment', text: '各单元活动', experiment: widget },
    { id: archiveId, parentId: spaceId, kind: 'evidence', text: '参考运行', experimentRun: archive,
      sources: [{ id: 'experiment', label: '各单元活动', objectId: experimentId }] },
  ] })
  await api(`/api/projects/${original.id}/branches`, 'POST', {
    revision: originalWithEvidence.revision, id: branchId, title: '更弱的初始刺激', objectIds: [experimentId],
  })

  const candidate = { ...widget, program: { ...widget.program,
    source: widget.program.source.replace('(random seed i)', '(* 0.5 (random seed i))') } }
  const branchPath = projectUrl('/api/project', branchId)
  const branch = await api(branchPath)
  await api(branchPath, 'PATCH', { revision: branch.revision, nodes: [{ id: experimentId, experiment: candidate }],
    positions: [{ id: experimentId, x: 45, y: 60, w: 320 }] })
  const comparisonPath = `/api/projects/${branchId}/comparison`
  const comparison = await api(comparisonPath)
  const originalRun = comparison.experiments[0].original.runs[0]
  assert.equal(originalRun.eventsOmitted, events.length - 16)
  const { id: projectId, title: projectTitle, revision } = comparison.original
  const snapshot = await api(projectUrl(`/api/project/history/${revision}`, projectId))
  const fullArchive = snapshot.nodes.find(node => node.id === originalRun.id).experimentRun
  const preview = rerunExperiment(fullArchive, candidate)
  assert.deepEqual(preview.input, events)
  assert.notDeepEqual(preview.series, archive.series)
  assert.equal((await api(branchPath)).revision, comparison.branchRevision)

  const reference = { projectId, projectTitle, revision, evidenceId: originalRun.id, recordedAt: fullArchive.recordedAt }
  const replayed = captureExperiment(candidate, preview.input)
  const session = createSession(() => null, { request })
  await session.sync()
  const currentBranch = await session.switchProject(branchId)
  assert.throws(() => rerunEvidencePatch(currentBranch, original, experimentId, replayed, reference), /版本已变化/)
  const saved = await session.mutate(base => rerunEvidencePatch(base, comparison.branch, experimentId, replayed, reference))
  const evidence = saved.nodes.find(node => node.experimentRun)
  assert.equal(evidence.parentId, spaceId)
  assert.equal(evidence.sources[0].objectId, experimentId)
  const historicalReference = evidence.sources[1].experimentReference
  assert.deepEqual(historicalReference, { projectId, revision, evidenceId: archiveId, recordedAt: archive.recordedAt })
  assert.match(evidence.sources[1].excerpt, /ring-original-run/)
  assert.deepEqual(evidence.experimentRun.events, events)
  assert.equal(saved.positions.find(position => position.id === evidence.id).x, 435)
  assert.ok(saved.relations.some(relation => relation.from === experimentId && relation.to === evidence.id))
  const updated = await api(comparisonPath)
  const candidateRun = updated.experiments[0].branch.runs[0]
  assert.equal(candidateRun.inputDigest, originalRun.inputDigest)
  assert.notEqual(candidateRun.logicDigest, originalRun.logicDigest)
  assert.equal((await api('/api/project')).revision, originalWithEvidence.revision)

  const invalid = await request(branchPath, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: saved.revision, nodes: [{ id: evidence.id,
      sources: [evidence.sources[0], { ...evidence.sources[1], experimentReference: { ...historicalReference, revision: -1 } }],
    }] }),
  })
  assert.equal(invalid.status, 400)
  assert.equal((await api(branchPath)).revision, saved.revision)

  await api('/api/project', 'PATCH', { revision: originalWithEvidence.revision, removeNodes: [archiveId] })
  assert.equal((await api('/api/project')).nodes.some(node => node.id === archiveId), false)
  assert.deepEqual(await readExperimentArchive(historicalReference, { request }), archive)
  await assert.rejects(readExperimentArchive({ ...historicalReference, recordedAt: '2000-01-01T00:00:00Z' }, { request }), /找不到/)
  await assert.rejects(readExperimentArchive({ ...historicalReference, revision: 9999 }, { request }), /无法读取/)
})

test('canvas evidence uses the original experiment identity and honors custom ports', () => {
  const run = captureExperiment(defaultExperiment)
  const placement = { x: 1, y: 5, w: 250 }
  const view = { id: 'alias', sourceId: 'canonical', text: '研究对象', ports: [{ id: 'result', direction: 'out' }] }
  const draft = experimentEvidenceDraft(view, placement, run)
  assert.equal(draft.data.sources.length, 1)
  assert.equal(draft.data.sources[0].objectId, 'canonical')
  assert.equal(draft.relation.fromPort, 'result')
  assert.equal(experimentEvidenceDraft({ ...view, ports: [] }, placement, run).relation, null)
})

test('local revalidation resolves saved aliases and persists only explicitly approved evidence', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = createSession(() => null, { request })
  await session.sync()

  const original = captureExperiment(widget, events)
  const changed = { ...widget, program: { ...widget.program,
    source: widget.program.source.replace('(random seed i)', '(* 0.5 (random seed i))') } }
  const world = await session.mutate(() => ({ nodes: [
    { id: 'study-space', text: '实验空间' },
    { id: 'current-model', kind: 'experiment', parentId: 'study-space', text: '传播模型', experiment: changed },
    { id: 'model-view', sourceId: 'current-model' },
    { id: 'old-result', kind: 'evidence', text: '旧实验', experimentRun: original,
      sources: [{ id: 'experiment', label: '传播模型', objectId: 'model-view' }] },
    { id: 'result-view', sourceId: 'old-result', parentId: 'study-space' },
    { id: 'active-question', kind: 'question', text: '活动怎样传播？' },
  ], positions: [{ id: 'current-model', x: 10, y: 20, w: 350 }],
  relations: [{ id: 'old-support', from: 'old-result', to: 'active-question', meaning: 'supports' }] }))
  const basis = experimentRerunBasis(world.id, new Map(world.nodes.map(node => [node.id, node])), 'result-view')
  assert.equal(basis.evidenceId, 'old-result')
  assert.equal(basis.experimentId, 'current-model')
  const preview = rerunExperiment(basis.archive, basis.definition)
  assert.deepEqual(preview.input, events)
  assert.notDeepEqual(preview.series, original.series)
  assert.equal((await (await request('/api/project')).json()).revision, world.revision)

  await session.mutate(() => ({ nodes: [{ id: 'other-note', text: '其他研究工作' }] }))
  const run = captureExperiment(basis.definition, preview.input)
  let id
  const saved = await session.mutate(base => {
    const patch = revalidatedExperimentEvidencePatch(base, basis, run)
    id = patch.nodes[0].id
    return patch
  })
  const result = saved.nodes.find(node => node.id === id)
  assert.equal(result.parentId, 'study-space')
  assert.deepEqual(result.experimentRun.events, original.events)
  assert.deepEqual(result.experimentRun.series, preview.series)
  assert.equal(result.sources.find(source => source.id === 'experiment').objectId, 'current-model')
  assert.equal(result.sources.find(source => source.id === 'reference-run').objectId, 'old-result')
  assert.deepEqual(saved.nodes.find(node => node.id === 'old-result').experimentRun, original)
  assert.equal(saved.positions.find(position => position.id === id).x, 430)
  assert.equal(saved.relations.find(relation => relation.to === id).meaning, undefined)
  assert.deepEqual(experimentRevalidation(saved).find(row => row.questionId === 'active-question').evidenceIds, ['old-result'])

  await session.mutate(() => ({ relations: [{ id: 'new-reviewed-support', from: id, to: 'active-question', meaning: 'supports', crossSpace: true }] }))
  assert.equal(experimentRevalidation(session.read().world).some(row => row.questionId === 'active-question'), false)

  const beforeRemoteEdit = session.read().world
  const remoteEdit = await request('/api/project', { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: beforeRemoteEdit.revision, nodes: [{ id: 'old-result', experimentRun: captureExperiment(widget, events.slice(0, 5)) }] }) })
  assert.equal(remoteEdit.status, 200)
  const remote = await remoteEdit.json()
  await assert.rejects(session.mutate(base => revalidatedExperimentEvidencePatch(base, basis, run)), { status: 409 })
  const latest = await (await request('/api/project')).json()
  assert.equal(latest.revision, remote.revision)
  assert.equal(latest.nodes.length, beforeRemoteEdit.nodes.length)
})

test('local revalidation rejects stale archive, source deletion, changed definition or mismatched conditions', () => {
  const run = captureExperiment(defaultExperiment, { stimulus: .6 })
  const model = { id: 'model', parentId: null, experiment: defaultExperiment }
  const evidence = { id: 'old', experimentRun: run, sources: [{ id: 'experiment', objectId: model.id }] }
  const world = { id: 'project', revision: 10, nodes: [model, evidence], positions: [] }
  const basis = experimentRerunBasis(world.id, new Map(world.nodes.map(node => [node.id, node])), evidence.id)
  const changedRun = captureExperiment(defaultExperiment, { stimulus: 1.2 })
  assert.throws(() => revalidatedExperimentEvidencePatch(world, basis, changedRun), /运行条件与这次复验不一致/)
  assert.throws(() => revalidatedExperimentEvidencePatch({ ...world, id: 'other-project' }, basis, run), /原记录或实验定义已变化/)
  assert.throws(() => revalidatedExperimentEvidencePatch({ ...world, nodes: [evidence] }, basis, run), /原记录或实验定义已变化/)
  const changedArchive = { ...evidence, experimentRun: changedRun }
  assert.throws(() => revalidatedExperimentEvidencePatch({ ...world, nodes: [model, changedArchive] }, basis, run), /原记录或实验定义已变化/)
  const changedModel = { ...model, experiment: { ...defaultExperiment, steps: 4 } }
  assert.throws(() => revalidatedExperimentEvidencePatch({ ...world, nodes: [changedModel, evidence] }, basis, run), /原记录或实验定义已变化/)
  assert.equal(experimentRerunBasis(world.id, new Map([[evidence.id, evidence]]), evidence.id).definition, undefined)
})

test('a question rerun follows canonical evidence links and saves an explicitly chosen meaning in one canvas change', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = createSession(() => null, { request })
  await session.sync()
  const archive = captureExperiment(defaultExperiment, { stimulus: 1.25 })
  const model = structuredClone(defaultExperiment)
  model.states[0].initial = 2
  const world = await session.mutate(() => ({ nodes: [
    { id: 'lab', text: '动力模型' },
    { id: 'model', parentId: 'lab', kind: 'experiment', text: '新版模型', experiment: model },
    { id: 'original', kind: 'evidence', text: '原始记录', experimentRun: archive,
      sources: [{ id: 'experiment', label: '动力模型', objectId: 'model' }] },
    { id: 'archive-view', sourceId: 'original', parentId: 'lab' },
    { id: 'candidate', kind: 'hypothesis', text: '阈值解释' },
    { id: 'question', kind: 'question', text: '响应是否越过阈值？',
      semantic: { status: 'deferred', verification: '从相同初始刺激重算。' },
      ports: [{ id: 'findings', name: '', direction: 'in', side: 'left', offset: .5 }] },
    { id: 'question-view', sourceId: 'question', parentId: 'lab' },
    { id: 'unrelated', kind: 'evidence', text: '未归类的另一份记录', experimentRun: archive,
      sources: [{ id: 'experiment', label: '动力模型', objectId: 'model' }] },
  ], relations: [
    { id: 'candidate-question', from: 'candidate', to: 'question', toPort: 'findings', meaning: 'candidate' },
    { id: 'old-candidate', from: 'original', to: 'candidate', meaning: 'supports' },
    { id: 'same-link-in-lab', from: 'archive-view', to: 'candidate', meaning: 'supports', crossSpace: true },
  ] }))
  const bases = questionExperimentRuns(world, 'question-view')
  assert.deepEqual(bases.map(row => row.evidenceId), ['original'])
  const [basis] = bases
  assert.equal(basis.questionId, 'question')
  assert.deepEqual(basis.questionLinks, [{ targetId: 'candidate', meaning: 'supports', title: '阈值解释' }])
  assert.equal(sameExperimentRerunBasis(basis, questionExperimentRerunBasis(world, 'question', 'archive-view')), true)
  assert.equal(questionExperimentRuns({ ...world, nodes: world.nodes.filter(node => node.id !== 'model') }, 'question')[0].definition, undefined)
  const preview = rerunExperiment(basis.archive, basis.definition)
  const run = captureExperiment(basis.definition, preview.input)
  assert.deepEqual(preview.input, archive.inputs)
  assert.notDeepEqual(preview.series, archive.series)
  assert.equal((await (await request('/api/project')).json()).revision, world.revision)
  assert.throws(() => revalidatedExperimentEvidencePatch(world, basis, run), /请选择如何保存/)
  assert.throws(() => revalidatedExperimentEvidencePatch({ ...world, relations: world.relations.filter(edge => edge.meaning !== 'candidate') },
    basis, run, 'record'), /研究问题的依据已变化/)
  const reframed = { ...world, nodes: world.nodes.map(node => node.id === 'question'
    ? { ...node, semantic: { ...node.semantic, verification: '改用新的判定条件。' } } : node) }
  assert.throws(() => revalidatedExperimentEvidencePatch(reframed, basis, run, 'supports'), /研究问题的依据已变化/)

  let recordId
  const recorded = await session.mutateCanvas(current => {
    const patch = revalidatedExperimentEvidencePatch(current, basis, run, 'record')
    recordId = patch.nodes[0].id
    return patch
  })
  assert.equal(recorded.questionReviews, undefined)
  assert.ok(recorded.nodes.some(node => node.id === recordId && node.parentId === 'lab'))
  assert.equal(recorded.relations.some(edge => edge.from === recordId), false)
  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.nodes.some(node => node.id === recordId), false)

  let evidenceId
  const linked = await session.mutateCanvas(current => {
    const patch = revalidatedExperimentEvidencePatch(current, basis, run, 'contradicts')
    evidenceId = patch.nodes[0].id
    return patch
  })
  assert.equal(linked.nodes.find(node => node.id === evidenceId).sources.find(source => source.id === 'reference-run').objectId, 'original')
  const related = linked.relations.find(edge => edge.from === evidenceId)
  assert.equal(related.to, 'question')
  assert.equal(related.toPort, 'findings')
  assert.equal(related.crossSpace, true)
  assert.equal(related.meaning, 'contradicts')
  assert.deepEqual(linked.questionReviews.find(row => row.id === 'question').evidenceIds, [evidenceId])
  await session.read().applyCanvasHistory('undo')
  const undone = session.read().world
  assert.equal(undone.nodes.some(node => node.id === evidenceId), false)
  assert.equal(undone.relations.some(edge => edge.id === related.id), false)
  assert.equal(undone.questionReviews, undefined)
  await session.read().applyCanvasHistory('redo')
  assert.equal(session.read().world.relations.find(edge => edge.id === related.id).meaning, 'contradicts')
})

test('revalidation clears the Manager opportunity only when saved for the original candidate and evidence role', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = createSession(() => null, { request })
  await session.sync()
  const model = structuredClone(defaultExperiment)
  model.states[0].initial = 3
  const original = captureExperiment(defaultExperiment, { stimulus: 1.75 })
  const world = await session.mutate(() => ({ nodes: [
    { id: 'lab', text: '实验空间' },
    { id: 'model', parentId: 'lab', kind: 'experiment', text: '实验模型', experiment: model },
    { id: 'archive', kind: 'evidence', text: '原记录', experimentRun: original,
      sources: [{ id: 'experiment', label: '实验模型', objectId: 'model' }] },
    { id: 'candidate', kind: 'hypothesis', text: '阈值解释\n初始刺激超过阈值。',
      ports: [{ id: 'candidate-in', name: '验证', direction: 'in', side: 'left', offset: .5 },
        { id: 'candidate-out', name: '解释', direction: 'out', side: 'right', offset: .5 }] },
    { id: 'candidate-view', parentId: 'lab', sourceId: 'candidate' },
    { id: 'other', kind: 'hypothesis', text: '另一候选' },
    { id: 'question', kind: 'question', text: '响应机制是什么？', semantic: { status: 'open' } },
  ], relations: [
    { id: 'candidate-of-question', from: 'candidate', fromPort: 'candidate-out', to: 'question', meaning: 'candidate' },
    { id: 'other-candidate-of-question', from: 'other', to: 'question', meaning: 'candidate' },
    { id: 'original-use', from: 'archive', to: 'candidate-view', toPort: 'candidate-in', meaning: 'supports', crossSpace: true },
  ] }))
  const basis = questionExperimentRerunBasis(world, 'question', 'archive')
  assert.deepEqual(basis.questionTargets.map(({ id, title }) => ({ id, title })), [{ id: 'candidate', title: '阈值解释' }])
  const run = captureExperiment(basis.definition, rerunExperiment(basis.archive, basis.definition).input)
  const revalidationPending = value => managementAgenda(value).candidates.some(row => row.key.startsWith('experiment-revalidation:'))
  assert.equal(revalidationPending(world), true)
  assert.throws(() => revalidatedExperimentEvidencePatch(world, basis, run, 'supports', 'other'), /原记录关联的候选解释/)
  assert.throws(() => revalidatedExperimentEvidencePatch(world, basis, run, 'record', 'candidate'), /原记录关联的候选解释/)
  const changedCandidate = { ...world, nodes: world.nodes.map(node => node.id === 'candidate'
    ? { ...node, text: '阈值解释\n新的条件与原定义不相同。' } : node) }
  assert.throws(() => revalidatedExperimentEvidencePatch(changedCandidate, basis, run, 'supports', 'candidate'), /研究问题的依据已变化/)

  let evidenceId
  const save = (meaning, targetId) => session.mutateCanvas(current => {
    const patch = revalidatedExperimentEvidencePatch(current, basis, run, meaning, targetId)
    evidenceId = patch.nodes[0].id
    return patch
  })
  assert.equal(revalidationPending(await save('supports', 'question')), true)
  assert.equal(revalidationPending(await save('contradicts', 'candidate')), true)
  const linked = await save('supports', 'candidate')
  assert.equal(revalidationPending(linked), false)
  const saved = linked.nodes.find(node => node.id === evidenceId)
  assert.equal(saved.sources.find(source => source.id === 'reference-run').objectId, 'archive')
  const relation = linked.relations.find(edge => edge.from === saved.id)
  assert.equal(relation.to, 'candidate')
  assert.equal(relation.toPort, 'candidate-in')
  assert.equal(relation.crossSpace, true)
  assert.equal(relation.meaning, 'supports')
  assert.ok(linked.nodes.some(node => node.id === 'archive'))
  await session.read().applyCanvasHistory('undo')
  assert.equal(revalidationPending(session.read().world), true)
  await session.read().applyCanvasHistory('redo')
  assert.equal(revalidationPending(await (await request('/api/project')).json()), false)
})
