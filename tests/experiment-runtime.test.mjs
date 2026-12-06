import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { archiveExperimentResult, captureExperiment, defaultExperiment, experimentFileLimit, runExperiment, validateExperimentRun } from '../src/experiment.mjs'
import { appendWidgetInteraction, createExperimentRuntime, loadExperimentDefinition } from '../src/experiment-runtime.mjs'
import { experimentSweepPatch, legacySweepTrials, pinLegacySweepPatch, planExperimentSweep, runExperimentSweep, sweepEvidenceSources,
  runSweepTreatments, sweepResults, sweepValues } from '../src/experiment-sweep.mjs'
import { planQuestionSweepRerun, questionExperimentRuns, readExperimentArchive, readQuestionSweepArchives,
  revalidatedExperimentSweepPatch } from '../src/experiment-workflow.mjs'
import { questionAssessment } from '../src/project-semantics.mjs'
import { linkQuestionEvidence } from '../src/research-actions.mjs'
import { createSession } from '../src/session.mjs'
import { createWorkbench } from '../server.mjs'

async function bundledRuntime(t, onStart) {
  const bundle = await build({ bundle: true, write: false, format: 'esm', target: 'es2022',
    entryPoints: [fileURLToPath(new URL('../src/experiment-worker.mjs', import.meta.url))] })
  const entry = `import { parentPort } from 'node:worker_threads';
    globalThis.addEventListener = (type, callback) => parentPort.on(type, data => callback({ data }));
    globalThis.postMessage = data => parentPort.postMessage(data);
    ${bundle.outputFiles[0].text}`
  const runtime = createExperimentRuntime(() => {
    onStart?.()
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(entry)}`))
    return {
      addEventListener(type, callback) { worker.on(type, data => callback({ data })) },
      postMessage(message) { worker.postMessage(message) },
      terminate() { void worker.terminate() },
    }
  })
  t.after(runtime.close)
  return runtime
}

test('the bundled worker executes the same engine and archives its exact displayed receipt', async t => {
  let workers = 0
  const runtime = await bundledRuntime(t, () => { workers++ })

  const inputs = { stimulus: 0.4 }
  const first = await runtime.request('run', [defaultExperiment, inputs])
  assert.deepEqual(first, runExperiment(defaultExperiment, inputs))
  const source = await readFile(new URL('../examples/activity-ring.experiment.json', import.meta.url), 'utf8')
  const file = new File([source], 'activity-ring.experiment.json', { type: 'application/json' })
  const definition = await loadExperimentDefinition(file, undefined, runtime)
  await assert.rejects(loadExperimentDefinition(new File(['not JSON'], 'broken.experiment.json'), undefined, runtime), /有效的 JSON/)
  const oversized = { size: experimentFileLimit + 1, text: () => { throw Error('file body was read') } }
  await assert.rejects(loadExperimentDefinition(oversized, undefined, runtime), /128 KiB/)
  const events = [{ type: 'set', id: 'target', value: 31 }, { type: 'set', id: 'seed', value: 7 },
    { type: 'action', id: 'pulse' }, { type: 'action', id: 'advance' }]
  const recorded = captureExperiment(definition, events)
  const receipt = await runtime.request('rerun', [recorded, definition])
  assert.deepEqual(receipt.series, recorded.series)
  assert.deepEqual(receipt.input, recorded.events)
  assert.equal(receipt.inputs.target, 31)
  const saved = archiveExperimentResult(definition, receipt.input, receipt)
  assert.equal(validateExperimentRun(saved), saved)
  assert.equal(saved.series, receipt.series)
  assert.deepEqual(await runtime.request('validate', [definition]), definition)
  assert.deepEqual(JSON.parse(await runtime.request('export', [definition])), definition)
  await assert.rejects(runtime.request('run', [definition, [{ type: 'action', id: 'missing' }]]), /已定义的动作/)
  await assert.rejects(runtime.request('run', [defaultExperiment, { stimulus: 10 }]), /参数 stimulus 超出范围/)
  assert.deepEqual(await runtime.request('run', [definition, events.slice(0, 1)]), runExperiment(definition, events.slice(0, 1)))
  assert.equal(workers, 1)
})

test('an activity-ring seed sweep persists exact independent receipts and the archived baseline in one canvas change', async t => {
  const runtime = await bundledRuntime(t)
  const source = await readFile(new URL('../examples/activity-ring.experiment.json', import.meta.url), 'utf8')
  const definition = await runtime.request('import', [source])
  const events = [{ type: 'action', id: 'pulse' }, { type: 'set-many', values: { seed: 7, target: 31 } },
    { type: 'action', id: 'pulse' }, { type: 'action', id: 'advance' },
    { type: 'set', id: 'seed', value: 17 }, { type: 'action', id: 'advance' }]
  const baseline = captureExperiment(definition, events)
  const settings = { parameterId: 'seed', values: sweepValues('2，7 17'), outputId: 'total', sampleIndex: 1 }
  const progress = []
  const runs = await runExperimentSweep(baseline, settings, { runtime, onAdvance: (...state) => progress.push(state) })
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]])
  const samples = sweepResults('total', runs, settings.sampleIndex)
  assert.equal(new Set(samples).size, 3)
  for (const [index, run] of runs.entries()) {
    const seed = settings.values[index]
    assert.equal(run.definition.parameters.find(item => item.id === 'seed').default, seed)
    assert.deepEqual(run.events.map(event => event.type), events.map(event => event.type))
    assert.deepEqual(run.events[1], { type: 'set-many', values: { seed, target: 31 } })
    assert.deepEqual(run.events[4], { type: 'set', id: 'seed', value: seed })
    assert.deepEqual(run.inputs, { ...baseline.inputs, seed })
    assert.notDeepEqual(run.series[0].values[1], baseline.series[0].values[1])
    assert.equal(validateExperimentRun(run), run)
  }
  assert.deepEqual((await runExperimentSweep(baseline, settings, { runtime })).map(run => run.series), runs.map(run => run.series))
  const controller = new AbortController()
  const completed = []
  await assert.rejects(runExperimentSweep(baseline, settings, { runtime, signal: controller.signal,
    onAdvance: count => { completed.push(count); controller.abort() } }), { name: 'AbortError' })
  assert.deepEqual(completed, [1])

  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = createSession(() => null, { request })
  await session.sync()
  const base = await session.mutate(() => ({ nodes: [
    { id: 'lab', text: '随机种子' }, { id: 'ring', kind: 'experiment', text: '环形传播', experiment: definition },
    { id: 'baseline', kind: 'evidence', text: '活动环的运行记录', experimentRun: baseline,
      sources: [{ id: 'experiment', label: '环形传播', objectId: 'ring' }] },
    { id: 'baseline-view', parentId: 'lab', sourceId: 'baseline' },
    { id: 'question', kind: 'question', text: '活动末值是否与种子无关？', semantic: { status: 'deferred' } },
    { id: 'explanation', kind: 'hypothesis', text: '不同种子的总量始终一致。' },
  ], relations: [{ id: 'proposal', from: 'explanation', to: 'question', meaning: 'candidate' }] }))
  await session.open('lab')
  const options = { appearanceId: 'baseline-view', evidenceId: 'baseline', scope: 'lab', archive: baseline, settings, runs }
  await assert.rejects(session.mutateCanvas(world => experimentSweepPatch(world, { ...options, archive: runs[0] })), /基线运行记录或所在空间已变化/)
  await assert.rejects(session.mutateCanvas(world => experimentSweepPatch(world, { ...options, runs: runs.toReversed() })), /扫描结果和所选运行条件不一致/)
  await assert.rejects(session.mutateCanvas(world => {
    const patch = experimentSweepPatch(world, options)
    patch.nodes[0].sources[1].experimentReference.recordedAt = new Date(0).toISOString()
    return patch
  }), /扫描运行引用与保存的证据不一致/)
  await assert.rejects(session.mutateCanvas(world => {
    const patch = experimentSweepPatch(world, options)
    patch.nodes[0].sources[0].experimentSweep.outputId = 'units'
    return patch
  }), /扫描参数或指标与各轮存档不一致/)
  await assert.rejects(session.mutateCanvas(world => {
    const patch = experimentSweepPatch(world, options)
    patch.nodes[0].sources[0].experimentSweep.sampleIndex = events.length + 1
    return patch
  }), /扫描参数或指标与各轮存档不一致/)
  assert.equal(session.read().world.revision, base.revision)
  let savedIds
  const saved = await session.mutateCanvas(world => {
    const patch = experimentSweepPatch(world, options)
    savedIds = patch.nodes.map(node => node.id)
    return patch
  })
  assert.equal(saved.revision, base.revision + 1)
  const [summary, ...trials] = savedIds.map(id => saved.nodes.find(node => node.id === id))
  assert.equal(summary.parentId, 'lab')
  assert.equal(summary.kind, 'evidence')
  assert.deepEqual(summary.sources[0].experimentSweep, { parameterId: 'seed', outputId: 'total', sampleIndex: 1 })
  assert.equal(summary.text.includes('第 1 次交互后'), true)
  for (const value of samples) assert.equal(summary.text.includes(`测量值 ${value} [`), true)
  assert.equal(saved.questionReviews, undefined)
  assert.deepEqual(questionAssessment(saved, 'question').counterevidence, [])
  assert.deepEqual(summary.sources.map(item => item.objectId), ['baseline', ...savedIds.slice(1)])
  const trialSources = sweepEvidenceSources(summary).slice(1)
  assert.ok(trialSources.every(source => source.experimentReference.revision === saved.revision))
  assert.deepEqual(trials.map(node => node.experimentRun), runs)
  assert.ok(trials.every(node => node.parentId === summary.id &&
    node.sources.find(source => source.id === 'experiment').objectId === 'ring'))
  await session.read().applyCanvasHistory('undo')
  assert.ok(session.read().world.nodes.every(node => !savedIds.includes(node.id)))
  await session.read().applyCanvasHistory('redo')
  assert.ok(savedIds.every(id => session.read().world.nodes.some(node => node.id === id)))

  const linked = await session.mutateCanvas(world => linkQuestionEvidence(world, summary.id, 'question', 'contradicts', 'explanation'))
  assert.deepEqual(linked.questionReviews, [{ id: 'question', revision: linked.revision, evidenceIds: [summary.id] }])
  assert.deepEqual(questionAssessment(linked, 'question').counterevidence.map(({ sourceId, targetId }) => [sourceId, targetId]),
    [[summary.id, 'explanation']])
  assert.equal(linked.relations.some(link => trials.some(node => node.id === link.from)), false)
  const reviewed = await session.mutate(() => ({ questionReview: { id: 'question', revision: linked.revision, action: 'keep' } }))
  assert.equal(reviewed.questionReviews, undefined)

  await session.mutate(() => ({ removeNodes: ['baseline-view', 'baseline'] }))
  const freshSession = createSession(() => null, { request })
  await freshSession.sync()
  const trial = freshSession.read().world.nodes.find(node => node.id === trials[0].id)
  assert.deepEqual(trial.experimentRun, runs[0])
  const reference = trial.sources.find(source => source.id === 'reference-run').experimentReference
  assert.equal(reference.revision, base.revision)
  assert.deepEqual(await readExperimentArchive(reference, { request }), baseline)
  const first = trials[0], second = trials[1]
  const changed = await session.mutate(() => ({
    nodes: [{ id: first.id, experimentRun: runs[1] }], removeNodes: [second.id],
  }))
  assert.equal(changed.questionReviews, undefined)
  assert.deepEqual(changed.nodes.find(node => node.id === first.id).experimentRun, runs[1])
  assert.deepEqual(await readExperimentArchive(trialSources[0].experimentReference, { request }), runs[0])
  assert.deepEqual(await readExperimentArchive(trialSources[1].experimentReference, { request }), runs[1])
  assert.deepEqual(sweepEvidenceSources(changed.nodes.find(node => node.id === summary.id)), summary.sources)

  const currentModel = structuredClone(definition)
  currentModel.program.source = currentModel.program.source.replace('(random seed i)', '(* 2 (random seed i))')
  const current = await session.mutate(() => ({ nodes: [{ id: 'ring', experiment: currentModel }] }))
  assert.deepEqual(questionExperimentRuns(current, 'question'), [])
  const [basis] = questionExperimentRuns(current, 'question', { includeSweeps: true })
  assert.equal(basis.evidenceId, summary.id)
  assert.deepEqual(basis.questionTargets.map(target => target.id), ['explanation'])
  let reads = 0
  const sourceData = await readQuestionSweepArchives(basis, { request: (...args) => { reads++; return request(...args) } })
  assert.equal(reads, 1)
  assert.equal(sourceData.experimentId, 'ring')
  assert.deepEqual(sourceData.archives, runs)
  const plan = planQuestionSweepRerun(basis, { ...sourceData, definition: currentModel })
  assert.deepEqual(plan.treatments.map(({ value, input }) => [value, input]), runs.map(run => [run.inputs.seed, run.events]))
  assert.deepEqual(plan.metrics.map(metric => metric.id), ['total'])
  const replicated = await runSweepTreatments(plan.treatments, { runtime })
  assert.deepEqual(sweepResults('total', replicated, plan.sampleIndex), samples.map(value => value * 2))
  const receipt = { ...sourceData, definition: currentModel, outputId: 'total', runs: replicated }
  assert.equal(session.read().world.revision, current.revision)
  await assert.rejects(session.mutateCanvas(world => revalidatedExperimentSweepPatch(world, basis, receipt)), /请选择如何保存/)
  await assert.rejects(session.mutateCanvas(world => revalidatedExperimentSweepPatch(world, basis,
    { ...receipt, outputId: 'units' }, 'record')), /指标或完整条件不一致/)
  await assert.rejects(session.mutateCanvas(world => revalidatedExperimentSweepPatch(world, basis,
    { ...receipt, runs: replicated.toReversed() }, 'record')), /指标或完整条件不一致/)
  await assert.rejects(session.mutateCanvas(world => revalidatedExperimentSweepPatch(world, basis, receipt, 'supports', 'ring')), /原记录关联的候选解释/)
  const recordOnly = revalidatedExperimentSweepPatch(current, basis, receipt, 'record')
  assert.equal(recordOnly.relations, undefined)
  assert.throws(() => revalidatedExperimentSweepPatch({ ...current, nodes: current.nodes.map(node =>
    node.id === 'ring' ? { ...node, experiment: definition } : node) }, basis, receipt, 'record'), /依据已变化/)
  assert.throws(() => revalidatedExperimentSweepPatch({ ...current, relations: current.relations.filter(link => link.from !== summary.id) },
    basis, receipt, 'record'), /依据已变化/)
  let rerunIds
  const rerun = await session.mutateCanvas(world => {
    const patch = revalidatedExperimentSweepPatch(world, basis, receipt, 'contradicts', 'explanation')
    rerunIds = patch.nodes.map(node => node.id)
    return patch
  })
  assert.equal(rerun.revision, current.revision + 1)
  assert.deepEqual(rerun.questionReviews[0].evidenceIds, [rerunIds[0]])
  assert.ok(questionAssessment(rerun, 'question').counterevidence.some(link => link.sourceId === rerunIds[0] && link.targetId === 'explanation'))
  const rerunTrials = rerunIds.slice(1).map(id => rerun.nodes.find(node => node.id === id))
  assert.deepEqual(rerunTrials.map(node => node.sources.find(source => source.id === 'reference-run').experimentReference),
    trialSources.map(source => source.experimentReference))
  assert.deepEqual(rerunTrials.map(node => node.experimentRun), replicated)
  const [savedBasis] = questionExperimentRuns(rerun, 'question', { includeSweeps: true }).filter(row => row.evidenceId === rerunIds[0])
  assert.equal(savedBasis.sweep.settings.sampleIndex, settings.sampleIndex)
  assert.deepEqual((await readQuestionSweepArchives(savedBasis, { request })).archives, replicated)
  await session.read().applyCanvasHistory('undo')
  assert.ok(session.read().world.nodes.every(node => !rerunIds.includes(node.id)))
  await session.read().applyCanvasHistory('redo')
  assert.ok(rerunIds.every(id => session.read().world.nodes.some(node => node.id === id)))
})

test('previous parameter scans require actual matching trials and can be pinned in their existing canvas', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const session = createSession(() => null, { request })
  await session.sync()
  const archive = captureExperiment(defaultExperiment, { stimulus: 1.5 })
  await session.mutate(() => ({ nodes: [
    { id: 'original-model', kind: 'experiment', experiment: defaultExperiment },
    { id: 'original-run', kind: 'evidence', experimentRun: archive,
      sources: [{ id: 'experiment', label: '原实验', objectId: 'original-model' }] },
    { id: 'question', kind: 'question', semantic: { status: 'deferred' } },
  ] }))
  const settings = { parameterId: 'stimulus', outputId: 'activation', values: [.5, 1.5] }
  const runs = planExperimentSweep(archive, settings).treatments.map(({ definition, input }) => captureExperiment(definition, input))
  let batchId
  const legacy = await session.mutateCanvas(world => {
    const patch = experimentSweepPatch(world, { appearanceId: 'original-run', evidenceId: 'original-run', scope: null, archive, settings, runs })
    const batch = patch.nodes[0]
    batchId = batch.id
    batch.kind = 'research'
    batch.sources = batch.sources.map(({ experimentReference, experimentSweep, ...source }) => source)
    return patch
  })
  const nodes = new Map(legacy.nodes.map(node => [node.id, node]))
  const summary = nodes.get(batchId)
  const trials = legacySweepTrials(nodes, summary)
  assert.deepEqual(trials.map(node => node.experimentRun), runs)
  assert.equal(legacySweepTrials(nodes, { id: 'impostor', kind: 'research', text: summary.text }), null)
  assert.equal(legacySweepTrials(new Map(nodes).set(trials[0].id, { ...trials[0], experimentRun: runs[1] }), summary), null)
  assert.equal(sweepEvidenceSources(summary), null)
  await assert.rejects(session.mutateCanvas(world => pinLegacySweepPatch(world, batchId, batchId, summary, trials.slice(0, 1))), /记录已变化/)
  const pinned = await session.mutateCanvas(world => pinLegacySweepPatch(world, batchId, batchId, summary, trials))
  const batch = pinned.nodes.find(node => node.id === batchId)
  assert.equal(batch.kind, 'evidence')
  assert.equal(batch.text, summary.text)
  assert.ok(sweepEvidenceSources(batch).slice(1).every(source => source.experimentReference.revision === legacy.revision))
  assert.deepEqual(await readExperimentArchive(batch.sources[1].experimentReference, { request }), runs[0])
  const linked = await session.mutateCanvas(world => linkQuestionEvidence(world, batchId, 'question', 'supports'))
  assert.deepEqual(linked.questionReviews[0].evidenceIds, [batchId])
  assert.deepEqual(questionAssessment(linked, 'question').support.map(link => link.sourceId), [batchId])
  const [basis] = questionExperimentRuns(linked, 'question', { includeSweeps: true })
  assert.equal(basis.sweep.settings, undefined)
  const proof = await readQuestionSweepArchives(basis, { request })
  assert.deepEqual(proof.archives, runs)
  assert.deepEqual(planQuestionSweepRerun(basis, { ...proof, definition: defaultExperiment }).metrics.map(metric => metric.id),
    defaultExperiment.outputs.map(metric => metric.id))
  const changedUnits = { ...defaultExperiment, outputs: defaultExperiment.outputs.map(metric => ({ ...metric, unit: 'mV' })) }
  assert.throws(() => planQuestionSweepRerun(basis, { ...proof, definition: changedUnits }), /相同单位/)
})

test('timed sweeps reuse complete input and reject invalid or ambiguous treatment values', () => {
  const archive = captureExperiment(defaultExperiment, { retention: .43, stimulus: 1.8 })
  const settings = { parameterId: 'stimulus', outputId: 'activation', values: [.5, 1.5] }
  const { treatments } = planExperimentSweep(archive, settings)
  assert.deepEqual(treatments.map(item => item.input), [{ retention: .43, stimulus: .5 }, { retention: .43, stimulus: 1.5 }])
  assert.ok(treatments.every(item => item.definition === archive.definition))
  for (const values of [[], [1], [0, -0], [0, 1, 2, 3, 4, 5, 6]]) {
    assert.throws(() => planExperimentSweep(archive, { ...settings, values }), /不同的取值/)
  }
  assert.throws(() => planExperimentSweep(archive, { ...settings, values: [1, Infinity] }), /超出范围/)
  assert.throws(() => planExperimentSweep(archive, { ...settings, outputId: 'missing' }), /数值指标/)
  assert.throws(() => sweepValues('0x20, 3'), /用空格或逗号分隔/)
  const integerArchive = structuredClone(archive)
  integerArchive.definition.parameters.find(item => item.id === 'stimulus').integer = true
  assert.throws(() => planExperimentSweep(integerArchive, settings), /须为整数/)
})

function controlledWorker() {
  const handlers = new Map()
  return {
    messages: [], closed: false,
    addEventListener(type, callback) { handlers.set(type, callback) },
    postMessage(message) { this.messages.push(message) },
    reply(data) { handlers.get('message')({ data }) },
    terminate() { this.closed = true },
  }
}

test('cancels stale and unsent requests without letting skipped results settle a newer receipt', async t => {
  const worker = controlledWorker()
  const runtime = createExperimentRuntime(() => worker, { queueLimit: 2 })
  t.after(runtime.close)
  const running = new AbortController()
  const queued = new AbortController()
  const obsolete = runtime.request('run', ['first'], running.signal)
  const skipped = runtime.request('run', ['old'], queued.signal)
  const latest = runtime.request('run', ['latest'])
  const [firstMessage] = worker.messages
  assert.equal(worker.messages.length, 1)
  await assert.rejects(runtime.request('run', ['over capacity']), /队列已满/)
  queued.abort()
  running.abort()
  await assert.rejects(skipped, { name: 'AbortError' })
  await assert.rejects(obsolete, { name: 'AbortError' })
  worker.reply({ id: firstMessage.id, value: 'stale' })
  assert.equal(worker.messages.length, 2)
  const newest = worker.messages.at(-1)
  assert.deepEqual(newest.args, ['latest'])
  worker.reply({ id: firstMessage.id, value: 'stale duplicate' })
  worker.reply({ id: newest.id, value: 'correct receipt' })
  assert.equal(await latest, 'correct receipt')
})

test('a hung computation terminates its worker and a new request can reconnect', async t => {
  const workers = []
  const runtime = createExperimentRuntime(() => {
    const worker = controlledWorker()
    workers.push(worker)
    return worker
  }, { timeoutMs: 30 })
  t.after(runtime.close)
  const stalled = runtime.request('run', ['stall'])
  const blocked = runtime.request('run', ['block'])
  await Promise.all([assert.rejects(stalled, /超时/), assert.rejects(blocked, /超时/)])
  assert.equal(workers[0].closed, true)
  const recovered = runtime.request('run', ['recover'])
  const worker = workers[1]
  worker.reply({ id: worker.messages[0].id, value: 42 })
  assert.equal(await recovered, 42)
})

test('coalesces consecutive parameter edits while preserving queued action order', () => {
  const early = { type: 'set', id: 'seed', value: 1 }
  const later = { ...early, value: 2 }
  const pulse = { type: 'action', id: 'pulse' }
  const advance = { type: 'action', id: 'advance' }
  const last = { ...early, value: 3 }
  assert.deepEqual([early, later, pulse, last, advance, advance].reduce(appendWidgetInteraction, []),
    [later, pulse, last, advance, advance])
})
