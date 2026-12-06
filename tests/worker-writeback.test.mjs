import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { captureExperiment, defaultExperiment, runExperiment } from '../src/experiment.mjs'
import { taskBasisChange } from '../src/management.mjs'
import { schemaVersion } from '../src/project.mjs'

const projectPath = '/api/project'
const reviewPath = '/api/management/worker-writeback'
const leasePath = '/api/management/worker-lease'
const proposalPath = id => `/api/collaboration/proposals/${encodeURIComponent(id)}`
const reviewStatusPath = (id, reviewId) => proposalPath(id) + '/status?' + new URLSearchParams({ reviewId })
const id = 'writeback-project'
const irId = 'observation-interface'
const upstreamId = 'sampling-interval'
const scopeId = 'analysis-space'
const node = (world, identifier) => world.nodes.find(row => row.id === identifier)
const task = (world, identifier) => world.management.tasks.find(row => row.id === identifier)
const evidence = world => world.nodes.filter(node => node.kind === 'evidence' && !node.sourceId)

const existingBinding = { ecosystem: 'npm', package: '@lab/observer', repository: 'fixture-repo',
  version: '1.0.0', symbol: 'observe', signature: 'observe(window)' }
const otherBinding = { ...existingBinding, symbol: 'reset', signature: 'reset()' }
const existingLocation = { repository: 'fixture-repo', revision: 'working-tree', path: 'src/observe.mjs',
  symbol: 'observe', kind: 'code', startLine: 7 }
const otherLocation = { ...existingLocation, path: 'src/reset.mjs', symbol: 'reset' }
const observedLocation = { ...existingLocation, startLine: 15, endLine: 18 }
const bindingDraft = { ...existingBinding, signature: 'observe(window, count)', evidenceKey: 'observation' }
const observation = { key: 'observation', title: '核对观测接口', text: '两个参数均为必填参数。',
  contextIds: [irId], url: 'https://example.com/observation' }
const writeback = { evidence: [observation], ir: [{ objectId: irId, bindings: [bindingDraft], code: [observedLocation] }] }

async function start(options = {}) {
  const seed = { id, schemaVersion, title: '研究回写', nodes: [], positions: [], relations: [], messages: [] }
  const server = createWorkbench({ database: ':memory:', seed, ...options })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`

  async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }

  async function ok(path, body, method) {
    const response = await request(path, body, method)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    return response.body
  }

  const world = () => ok(projectPath)
  const send = async fields => request(projectPath, { revision: (await world()).revision, ...fields }, 'PATCH')
  async function patch(fields) {
    const response = await send(fields)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    return response.body
  }
  return { request, ok, world, send, patch,
    command: management => patch({ management }),
    write: management => send({ management }),
    stage: taskId => request(reviewPath, { taskId }),
    close: () => server.listening ? new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve(),
  }
}

async function seedResearch(api) {
  await api.patch({
    nodes: [{ id: scopeId, text: '分析空间' }, { id: upstreamId, parentId: scopeId, text: '每十秒取样。' },
      { id: 'occupied-slot', parentId: scopeId, text: '接口旁的已有笔记' },
      { id: irId, parentId: scopeId, kind: 'ir', text: '观测接口', semantic: { status: 'proposed',
        ir: { version: '1', boundary: '仅用于基线', invariants: ['保持时间顺序'],
          code: [existingLocation, otherLocation], bindings: [existingBinding, otherBinding] } } }],
    relations: [{ id: 'observation-dependency', from: irId, to: upstreamId, meaning: 'dependsOn' }],
    positions: [{ id: irId, x: 515, y: 280 }, { id: 'occupied-slot', x: 819, y: 280 }],
  })
  await api.command({ type: 'worker', id: 'runner', name: '测试 Worker', model: 'fixture', environment: 'loopback',
    capabilities: ['research'], dispatch: 'external' })
}

async function run(api, taskId, leaseId = `${taskId}-lease`) {
  await api.command({ type: 'enqueue', id: taskId, title: '准备接口观察记录', capability: 'research',
    contextIds: [irId], scopeId })
  return api.command({ type: 'start', id: taskId, workerId: 'runner', leaseId })
}

function complete(taskId, draft = writeback, leaseId = `${taskId}-lease`) {
  return { type: 'complete', id: taskId, leaseId, result: '已核对接口并记录观察条件。', usedTokens: 12, writeback: draft }
}

test('a leased Worker archives a draft that only an accepted preview can publish to evidence and IR', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-writeback-'))
  const database = join(directory, 'isolated.sqlite')
  let api = await start({ database })
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(directory)
  })

  await seedResearch(api)
  const running = await run(api, 'reviewed')
  const recorded = await api.command(complete('reviewed'))
  const result = task(recorded, 'reviewed').result
  assert.equal(recorded.revision, running.revision + 1)
  assert.equal(result.basisRevision, task(running, 'reviewed').basisRevision)
  assert.equal(task(recorded, 'reviewed').status, 'completed')
  assert.equal(task(recorded, 'reviewed').usedTokens, 12)
  assert.deepEqual(result.evidenceIds, [])
  assert.equal(result.writeback.recordedRevision, recorded.revision)
  assert.equal(result.writeback.evidence[0].key, observation.key)
  assert.equal(result.writeback.ir[0].objectId, irId)
  assert.equal(result.writeback.appliedRevision, undefined)
  assert.deepEqual(recorded.nodes, running.nodes)
  assert.deepEqual(recorded.positions, running.positions)
  assert.deepEqual(recorded.relations, running.relations)

  await api.close()
  api = await start({ database })
  assert.deepEqual(await api.world(), recorded)
  const direct = await api.write({ type: 'publishWriteback', id: 'reviewed', recordedRevision: result.writeback.recordedRevision,
    evidenceIds: [], irIds: [irId] })
  assert.ok([400, 403].includes(direct.status), JSON.stringify(direct))
  assert.deepEqual(await api.world(), recorded)
  const first = await api.ok(reviewPath, { taskId: 'reviewed' })
  assert.ok(first.proposalId)
  const preview = await api.ok(proposalPath(first.proposalId))
  assert.equal(preview.stale, false)
  const addition = preview.changes.find(change => change.collection === 'nodes' && change.operation === 'add')
  assert.ok(addition)
  assert.equal(preview.workerResult.taskId, 'reviewed')
  assert.equal(preview.workerResult.basisRevision, result.basisRevision)
  assert.deepEqual(preview.workerResult.evidence.map(row => row.id), [addition.id])
  assert.deepEqual(preview.workerResult.ir.map(row => row.objectId), [irId])
  assert.deepEqual(preview.workerResult.ir[0].after.code, [observedLocation])
  assert.ok(preview.changes.some(change => change.collection === 'nodes' && change.id === irId && change.fields.includes('semantic')))
  assert.deepEqual(await api.ok(reviewPath, { taskId: 'reviewed' }), first)
  assert.deepEqual(await api.world(), recorded)

  await api.close()
  api = await start({ database })
  assert.deepEqual(await api.ok(proposalPath(first.proposalId)), preview)
  await api.ok(proposalPath(first.proposalId), { action: 'dismiss' })
  assert.deepEqual(await api.world(), recorded)
  assert.deepEqual((await api.ok('/api/collaboration')).proposals, [])
  const dismissed = await api.ok(reviewStatusPath(first.proposalId, preview.reviewId))
  assert.equal(dismissed.status, 'dismissed')
  assert.equal(dismissed.resolvedRevision, recorded.revision)
  assert.equal(dismissed.subject, preview.workerResult.taskTitle)
  assert.doesNotMatch(JSON.stringify(dismissed), /两个参数均为必填参数|observe\(window, count\)|reviewed-lease/)
  assert.equal(dismissed.workerResult, undefined)
  assert.equal(dismissed.patch, undefined)
  const reopened = await api.ok(reviewPath, { taskId: 'reviewed' })
  assert.equal(reopened.proposalId, first.proposalId)
  const second = await api.ok(proposalPath(reopened.proposalId))
  assert.notEqual(second.reviewId, preview.reviewId)
  const applied = await api.ok(proposalPath(reopened.proposalId), { action: 'apply' })
  assert.equal(applied.revision, recorded.revision + 1)
  const accepted = await api.ok(reviewStatusPath(reopened.proposalId, second.reviewId))
  assert.equal(accepted.status, 'applied')
  assert.equal(accepted.resolvedRevision, applied.revision)
  assert.equal(accepted.subject, dismissed.subject)
  assert.deepEqual(await api.ok(reviewStatusPath(first.proposalId, preview.reviewId)), dismissed)
  const final = task(applied, 'reviewed').result
  assert.equal(taskBasisChange(task(applied, 'reviewed')), undefined)
  assert.equal(final.writeback.recordedRevision, recorded.revision)
  assert.equal(final.writeback.appliedRevision, applied.revision)
  assert.deepEqual(final.writeback.irIds, [irId])
  assert.deepEqual(final.evidenceIds, [addition.id])
  assert.deepEqual(evidence(applied).map(entry => entry.id), [addition.id])
  const actualEvidence = node(applied, addition.id)
  assert.equal(actualEvidence.parentId, scopeId)
  assert.equal(actualEvidence.semantic.status, 'proposed')
  assert.ok(actualEvidence.text.includes(observation.title) && actualEvidence.text.includes(observation.text))
  assert.ok(actualEvidence.sources.some(source => source.url === observation.url))
  assert.ok(actualEvidence.sources.some(source => source.objectId === irId))
  const addedPosition = applied.positions.find(position => position.id === addition.id)
  const occupiedSlot = applied.positions.find(position => position.id === 'occupied-slot')
  assert.ok(addedPosition.y >= occupiedSlot.y + occupiedSlot.h)
  assert.ok(!applied.relations.some(relation => relation.from === addition.id && ['supports', 'contradicts'].includes(relation.meaning)))

  const { status, ir } = node(applied, irId).semantic
  assert.equal(status, 'proposed')
  assert.equal(ir.version, '1')
  assert.equal(ir.boundary, '仅用于基线')
  assert.deepEqual(ir.invariants, ['保持时间顺序'])
  assert.equal(ir.code.length, 2)
  assert.deepEqual(ir.code.find(entry => entry.symbol === 'observe'), observedLocation)
  assert.deepEqual(ir.code.find(entry => entry.symbol === 'reset'), otherLocation)
  assert.equal(ir.bindings.length, 2)
  const binding = ir.bindings.find(entry => entry.symbol === 'observe')
  assert.equal(binding.signature, bindingDraft.signature)
  assert.equal(binding.evidence.objectId, addition.id)
  assert.deepEqual(ir.bindings.find(entry => entry.symbol === 'reset'), otherBinding)
  assert.equal((await api.request(proposalPath(reopened.proposalId), { action: 'apply' })).status, 404)
  assert.ok([400, 403, 409].includes((await api.stage('reviewed')).status))
  assert.deepEqual(await api.world(), applied)
})

test('a dependency change before or after completion leaves saved drafts unpublishable', async t => {
  const api = await start()
  t.after(api.close)
  await seedResearch(api)
  await run(api, 'changed-during-run')
  const revised = await api.patch({ nodes: [{ id: upstreamId, text: '每十五秒取样。' }] })
  const stale = await api.command(complete('changed-during-run'))
  const staleResult = task(stale, 'changed-during-run').result
  assert.equal(staleResult.basisChange.revision, revised.revision)
  assert.deepEqual(staleResult.basisChange.contextIds, [upstreamId])
  assert.ok(staleResult.writeback)
  const blockedDuring = await api.stage('changed-during-run')
  assert.equal(blockedDuring.status, 409)
  assert.equal(blockedDuring.body.code, 'worker-writeback-stale')
  assert.deepEqual(await api.world(), stale)

  await run(api, 'changed-after-run')
  const archived = await api.command(complete('changed-after-run'))
  const staged = await api.ok(reviewPath, { taskId: 'changed-after-run' })
  const changedAgain = await api.patch({ nodes: [{ id: upstreamId, text: '每二十秒取样。' }] })
  assert.deepEqual(task(changedAgain, 'changed-after-run').result, task(archived, 'changed-after-run').result)
  assert.deepEqual(taskBasisChange(task(changedAgain, 'changed-after-run')),
    { revision: changedAgain.revision, contextIds: [upstreamId], purposeChanged: false })
  assert.equal((await api.ok(proposalPath(staged.proposalId))).stale, true)
  assert.equal((await api.request(proposalPath(staged.proposalId), { action: 'apply' })).status, 409)
  const blockedAfter = await api.stage('changed-after-run')
  assert.equal(blockedAfter.status, 409)
  assert.equal(blockedAfter.body.code, 'worker-writeback-stale')
  await api.ok(proposalPath(staged.proposalId), { action: 'dismiss' })
  assert.deepEqual(await api.stage('changed-after-run'), blockedAfter)
  assert.deepEqual(await api.world(), changedAgain)
  assert.deepEqual(evidence(changedAgain), [])
})

test('a Worker safely proposes creation and canonical revision of experiments in its task scope', async t => {
  const api = await start()
  t.after(api.close)
  await seedResearch(api)
  const baseline = 'original-experiment'
  const unrelated = 'unrelated-experiment'
  const archive = captureExperiment(defaultExperiment, { stimulus: .5 })
  const version4 = { version: 4, parameters: [], actions: [{ id: 'tick', label: '推进' }],
    outputs: [{ id: 'count', label: '活动量' }], ui: { layout: 'stack', items: [{ type: 'action', id: 'tick' }, { type: 'trace', id: 'count' }] },
    program: { language: 'workbench/1', source: '(state activity 0)\n(action tick (activity (+ activity 1)))\n(output count activity)' } }
  const previous = await api.patch({ nodes: [
    { id: baseline, parentId: scopeId, kind: 'experiment', text: '保留的原实验标题', experiment: defaultExperiment, tags: ['基线'] },
    { id: unrelated, kind: 'experiment', text: '无关实验', experiment: defaultExperiment },
    { id: 'experiment-view', sourceId: baseline },
    { id: 'prior-run', kind: 'evidence', text: '旧实验归档', experimentRun: archive,
      sources: [{ id: 'experiment', label: '原实验', objectId: baseline }] },
  ], positions: [{ id: baseline, x: 530, y: 550, w: 400, h: 480 }] })
  await api.command({ type: 'enqueue', id: 'experiment-author', title: '构建机制试验', capability: 'research',
    contextIds: [irId, 'experiment-view'], scopeId })
  const running = await api.command({ type: 'start', id: 'experiment-author', workerId: 'runner', leaseId: 'experiment-author-lease' })
  const created = { key: 'state-counter', title: '可运行的计数对照', definition: version4, contextIds: [baseline, irId] }
  const revised = { key: 'fixed-steps', objectId: baseline, definition: { ...defaultExperiment, steps: 24 } }
  const badDrafts = [
    { ...created, contextIds: [unrelated] },
    { ...revised, objectId: unrelated },
    { ...revised, objectId: 'experiment-view' },
    { ...revised, title: '偷偷改名' },
    { ...created, definition: { ...version4, program: { ...version4.program, source: '(output count missing)' } } },
    { ...revised, definition: { ...defaultExperiment, states: [{ ...defaultExperiment.states[0], update: ['/', 1, 0] }] } },
  ]
  for (const invalid of badDrafts) {
    const rejected = await api.write(complete('experiment-author', { experiments: [invalid] }))
    assert.equal(rejected.status, 400, JSON.stringify(rejected.body))
    assert.equal(rejected.body.code, 'worker-writeback-invalid')
  }
  assert.equal((await api.world()).revision, running.revision)
  const saved = await api.command(complete('experiment-author', { ...writeback, experiments: [created, revised] }))
  assert.deepEqual(saved.nodes, running.nodes)
  assert.deepEqual(task(saved, 'experiment-author').result.writeback.experiments, [created, revised])

  const { proposalId } = await api.ok(reviewPath, { taskId: 'experiment-author' })
  const preview = await api.ok(proposalPath(proposalId))
  const [{ id: newId }] = preview.workerResult.experiments
  assert.deepEqual(preview.workerResult.experiments, [
    { id: newId, title: created.title, mode: 'create', contextIds: [baseline, irId] },
    { id: baseline, title: '保留的原实验标题', mode: 'revise' },
  ])
  assert.ok(preview.changes.some(change => change.id === newId && change.collection === 'nodes' && change.operation === 'add'))
  assert.ok(preview.changes.some(change => change.id === baseline && change.collection === 'nodes' && change.fields.includes('experiment')))
  assert.deepEqual(await api.world(), saved)

  const applied = await api.ok(proposalPath(proposalId), { action: 'apply' })
  const result = task(applied, 'experiment-author').result
  assert.deepEqual(result.writeback.experimentIds, [newId, baseline])
  assert.deepEqual(result.writeback.irIds, [irId])
  assert.equal(result.evidenceIds.length, 1)
  assert.equal(node(applied, newId).parentId, scopeId)
  assert.deepEqual(node(applied, newId).sources.slice(1).map(source => source.objectId), [baseline, irId])
  assert.deepEqual(runExperiment(node(applied, newId).experiment, [{ type: 'action', id: 'tick' }]).series,
    [{ id: 'count', values: [0, 1] }])
  assert.deepEqual(node(applied, baseline), { ...node(previous, baseline), experiment: revised.definition })
  assert.deepEqual(applied.positions.find(position => position.id === baseline), previous.positions.find(position => position.id === baseline))
  assert.deepEqual(node(applied, 'prior-run').experimentRun, archive)
  assert.deepEqual(node(applied, unrelated), node(previous, unrelated))
})

test('invalid drafts, wrong leases and lost or paused executions do not write a candidate', async t => {
  let time = 10000
  const api = await start({ workerLeaseClock: () => time })
  t.after(api.close)
  await seedResearch(api)
  const running = await run(api, 'invalid')
  const bad = { ...writeback, ir: [{ objectId: irId, bindings: [{ ...bindingDraft, evidenceKey: 'missing' }] }] }
  const response = await api.write(complete('invalid', bad))
  assert.equal(response.status, 400)
  assert.equal(response.body.code, 'worker-writeback-invalid')
  const mixed = await api.send({ management: complete('invalid'), nodes: [{ id: 'unreviewed-node', kind: 'evidence', text: '未审阅' }] })
  assert.equal(mixed.status, 400)
  assert.equal(mixed.body.code, 'worker-writeback-invalid')
  assert.ok([400, 409].includes((await api.write(complete('invalid', writeback, 'wrong-lease'))).status))
  assert.deepEqual(await api.world(), running)
  assert.ok((await api.ok(leasePath, { taskId: 'invalid', leaseId: 'invalid-lease' })).expiresAt > time)

  const paused = await api.command({ type: 'pause', id: 'invalid', leaseId: 'invalid-lease' })
  assert.ok([400, 409].includes((await api.write(complete('invalid'))).status))
  assert.equal(task(await api.world(), 'invalid').result, undefined)
  assert.equal((await api.world()).revision, paused.revision)
  const resumed = await api.command({ type: 'resume', id: 'invalid', leaseId: 'new-lease', executor: true })
  assert.ok([400, 409].includes((await api.write(complete('invalid'))).status))
  time += 60_000
  assert.equal((await api.write(complete('invalid', writeback, 'new-lease'))).status, 409)
  assert.deepEqual(await api.world(), resumed)
  assert.deepEqual(evidence(resumed), [])
})

test('imported results cannot start a review without the local completion history', async t => {
  const api = await start()
  t.after(api.close)
  await seedResearch(api)
  await run(api, 'archived')
  const archived = await api.command(complete('archived'))
  const bundle = await api.ok(`/api/projects/${id}/export`)
  const imported = await api.request('/api/projects', { id: 'imported-project', title: '异地留存', document: bundle })
  assert.equal(imported.status, 201, JSON.stringify(imported.body))
  assert.deepEqual(evidence(imported.body), [])
  const forbidden = await api.request(`${reviewPath}?projectId=imported-project`, { taskId: 'archived' })
  assert.equal(forbidden.status, 409, JSON.stringify(forbidden))
  assert.equal(forbidden.body.code, 'worker-writeback-history')
  assert.deepEqual((await api.ok('/api/collaboration?projectId=imported-project')).proposals, [])
  assert.deepEqual(await api.ok(`${projectPath}?projectId=imported-project`), imported.body)
  assert.deepEqual(await api.world(), archived)
})
