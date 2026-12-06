import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { managementQuestionReview, reviewProject } from '../src/management.mjs'
import { questionAssessment } from '../src/project-semantics.mjs'
import { repositoryDraft } from '../src/repository-observation.mjs'
import { changeRelationMeaning, connectAcrossSpaces, linkQuestionEvidence, removeCrossSpaceRelation } from '../src/research-actions.mjs'
import { createSession } from '../src/session.mjs'

async function start(database) {
  const server = createWorkbench({ database })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  return {
    request: (path, options) => fetch(base + path, options),
    async read(path = '/api/project') { return (await fetch(base + path)).json() },
    send: (path, body, method = 'PATCH') => fetch(base + path, {
      method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    }),
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

async function patch(api, world, change) {
  const response = await api.send('/api/project', { revision: world.revision, ...change })
  const next = await response.json()
  assert.equal(response.status, 200, next.error)
  return next
}

const assessment = (world, id) => world.nodes.find(node => node.id === id).semantic

test('linking a reused piece of evidence records a durable review against the original question', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const session = createSession(() => null, { request: api.request })
  await session.sync()
  await session.mutate(() => ({ nodes: [
    { id: 'analysis', text: '分析空间' }, { id: 'inputs', text: '实验空间' },
    { id: 'measurement', kind: 'fact', parentId: 'inputs', text: '重复测量显示相反的结果。',
      ports: [{ id: 'reading', direction: 'out', side: 'right', offset: .25, name: '' }] },
    { id: 'visible-measurement', sourceId: 'measurement', parentId: 'analysis' },
    { id: 'claim', kind: 'question', parentId: 'analysis', text: '此前判断还能成立吗？',
      semantic: { status: 'deferred', verification: '比较不同运行条件。' },
      ports: [{ id: 'assess', direction: 'in', side: 'left', offset: .45, name: '' }] },
    { id: 'visible-claim', sourceId: 'claim', parentId: 'inputs' },
    { id: 'no-input', kind: 'question', ports: [] },
  ] }))
  await session.open('analysis', 'visible-measurement')
  const linked = await session.mutateCanvas(world => linkQuestionEvidence(world, 'visible-measurement', 'visible-claim', 'contradicts'))
  const edge = linked.relations.find(row => row.from === 'measurement')
  assert.deepEqual(edge, { id: edge.id, from: 'measurement', to: 'claim', label: '', fromPort: 'reading', toPort: 'assess',
    meaning: 'contradicts', crossSpace: true })
  assert.deepEqual(linked.questionReviews, [{ id: 'claim', revision: linked.revision, evidenceIds: ['measurement'] }])
  assert.equal(assessment(linked, 'claim').status, 'deferred')
  assert.equal((await session.mutateCanvas(world => linkQuestionEvidence(world, 'measurement', 'claim', 'contradicts'))).revision,
    linked.revision)
  await assert.rejects(session.mutateCanvas(world => linkQuestionEvidence(world, 'measurement', 'no-input', 'supports')), /入口或出口/)

  await session.read().applyCanvasHistory('undo')
  assert.equal((await api.read()).questionReviews, undefined)
  await session.read().applyCanvasHistory('redo')
  const kept = await session.mutateCanvas(() => ({ removeNodes: ['visible-measurement', 'visible-claim'] }))
  assert.ok(kept.relations.some(row => row.id === edge.id))
  const review = kept.questionReviews[0]
  const reopened = await session.mutate(() => ({ questionReview: { id: review.id, revision: review.revision, action: 'reopen' } }))
  assert.equal(assessment(reopened, 'claim').status, 'open')
  assert.equal(assessment(reopened, 'claim').verification, '比较不同运行条件。')
})

test('typed cross-space connections enter the question assessment and can be edited and undone from a canvas session', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const session = createSession(() => null, { request: api.request })
  await session.sync()
  await session.mutate(() => ({ nodes: [
    { id: 'review-space', text: '解释空间' }, { id: 'run-space', text: '实验空间' },
    { id: 'remote-question', parentId: 'review-space', kind: 'question', text: '原结论仍成立吗？',
      semantic: { status: 'resolved' }, ports: [{ id: 'assessment-in', name: '', direction: 'in', side: 'left', offset: .5 }] },
    { id: 'recorded-evidence', kind: 'evidence', text: '更新的测量',
      ports: [{ id: 'result-out', name: '', direction: 'out', side: 'right', offset: .5 }] },
    { id: 'recorded-view', parentId: 'run-space', sourceId: 'recorded-evidence' },
  ] }))
  await session.open('review-space')
  const linked = await session.mutateCanvas(base => connectAcrossSpaces(base, 'recorded-view', 'remote-question', 'supports'))
  const edge = linked.relations.find(row => row.from === 'recorded-view' && row.to === 'remote-question')
  assert.ok(edge.crossSpace)
  assert.deepEqual([edge.fromPort, edge.toPort], ['result-out', 'assessment-in'])
  assert.equal(session.read().store.getEdge(edge.id), undefined)
  assert.deepEqual(questionAssessment(linked, 'remote-question').support.map(row => row.sourceId), ['recorded-evidence'])
  assert.deepEqual(linked.questionReviews, [{ id: 'remote-question', revision: linked.revision, evidenceIds: ['recorded-evidence'] }])

  const edited = await session.mutateCanvas(base => changeRelationMeaning(base, edge, 'contradicts'))
  assert.deepEqual(edited.relations.find(row => row.id === edge.id), { ...edge, meaning: 'contradicts' })
  assert.deepEqual(questionAssessment(edited, 'remote-question').support, [])
  assert.deepEqual(questionAssessment(edited, 'remote-question').counterevidence.map(row => row.sourceId), ['recorded-evidence'])
  assert.equal(edited.questionReviews[0].revision, edited.revision)
  assert.equal(assessment(edited, 'remote-question').status, 'resolved')
  const contextResponse = await api.send('/mcp', {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workbench_read', arguments: { mode: 'context' } },
  }, 'POST')
  const { result } = await contextResponse.json()
  assert.equal(result.isError, false)
  const priority = result.structuredContent.context.project.state.questions.items[0]
  assert.equal(priority.id, 'remote-question')
  assert.equal(priority.status, 'resolved')
  assert.equal(priority.needsReview, true)
  await assert.rejects(session.mutateCanvas(base => changeRelationMeaning(base, edge, null)), /连接已变化/)
  assert.equal((await api.read()).revision, edited.revision)

  await session.read().applyCanvasHistory('undo')
  const restored = await api.read()
  assert.deepEqual(restored.relations.find(row => row.id === edge.id), edge)
  assert.deepEqual(questionAssessment(restored, 'remote-question').support.map(row => row.sourceId), ['recorded-evidence'])
  const plain = connectAcrossSpaces(restored, 'recorded-view', 'remote-question', null).relations[0]
  assert.equal(Object.hasOwn(plain, 'meaning'), false)
  const removed = await session.mutateCanvas(base => removeCrossSpaceRelation(base, edge))
  assert.equal(removed.relations.some(row => row.id === edge.id), false)
  await session.read().applyCanvasHistory('undo')
  assert.deepEqual((await api.read()).relations.find(row => row.id === edge.id), edge)
})

test('material evidence through a canonical view prompts a durable review and preserves the human assessment', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-question-review-'))
  const database = join(dir, 'project.sqlite')
  let api = await start(database)
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(dir)
  })
  const dormant = { status: 'deferred', verification: '用户选择保留这一轮的验证方案。' }
  const resolved = { status: 'resolved', confidence: 0.87 }
  const setup = await patch(api, await api.read(), {
    nodes: [
      { id: 'dormant', kind: 'question', stable: true, semantic: dormant },
      { id: 'concluded', kind: 'question', semantic: resolved },
      { id: 'candidate', kind: 'hypothesis' },
      { id: 'candidate-view', sourceId: 'candidate', parentId: 'observation-space' },
      { id: 'recorded', kind: 'evidence', text: '首次测量', sources: [{ id: 'paper', label: '记录', excerpt: 'x = 1' }] },
    ],
    relations: [
      { id: 'candidate-link', from: 'candidate', to: 'dormant', meaning: 'candidate' },
      { id: 'support', from: 'recorded', to: 'candidate-view', meaning: 'supports', crossSpace: true },
    ],
  })
  assert.equal(setup.questionReviews, undefined)
  const cosmetic = await patch(api, setup, {
    nodes: [{ id: 'recorded', color: '#ffffff', semantic: { checkedAt: '2026-12-06T10:00:00.000Z' },
      sources: [{ id: 'paper', label: '记录换名', excerpt: 'x = 1' }] }],
    relations: [
      { id: 'support', label: '阅读时改了连线名称' },
      { id: 'same-context', from: 'recorded', to: 'candidate', meaning: 'supports' },
      { id: 'only-dependency', from: 'concluded', to: 'recorded', meaning: 'dependsOn' },
    ],
  })
  assert.equal(cosmetic.questionReviews, undefined)
  const material = await patch(api, cosmetic, {
    nodes: [{ id: 'recorded', sources: [{ id: 'paper', label: '记录换名', excerpt: 'x = 5' }] },
      { id: 'new-result', kind: 'fact', text: '重复实验发现相反结果。' }],
    relations: [{ id: 'against', from: 'new-result', to: 'concluded', meaning: 'contradicts' }],
  })
  const firstBasis = material.revision
  assert.deepEqual(material.questionReviews, [
    { id: 'dormant', revision: firstBasis, evidenceIds: ['recorded'] },
    { id: 'concluded', revision: firstBasis, evidenceIds: ['new-result'], causes: [{ id: 'recorded', change: 'updated' }] },
  ])
  assert.deepEqual(assessment(material, 'dormant'), dormant)
  assert.deepEqual(assessment(material, 'concluded'), resolved)
  assert.equal(reviewProject(material).proposal.key, `question-review:concluded:${firstBasis}`)
  await api.close()
  api = await start(database)
  assert.deepEqual((await api.read()).questionReviews, material.questionReviews)
  assert.deepEqual((await api.read('/api/project/history/' + firstBasis)).questionReviews, material.questionReviews)

  const revised = await patch(api, material, { nodes: [{ id: 'new-result', text: '原始数据解释已复验。' }] })
  const questionReview = { id: 'concluded', revision: firstBasis, action: 'keep' }
  assert.equal((await api.send('/api/project', { revision: firstBasis, questionReview })).status, 409)
  const staleReview = await api.send('/api/project', { revision: revised.revision, questionReview })
  assert.equal(staleReview.status, 400)
  assert.match((await staleReview.json()).error, /证据已变化/)
  assert.deepEqual((await api.read()).questionReviews, revised.questionReviews)

  const kept = await patch(api, revised, { questionReview: { ...questionReview, revision: revised.revision } })
  assert.deepEqual(assessment(kept, 'concluded'), resolved)
  assert.deepEqual(kept.questionReviews.map(item => item.id), ['dormant'])
  const opened = await patch(api, kept, { questionReview: { id: 'dormant', revision: firstBasis, action: 'reopen' } })
  assert.deepEqual(assessment(opened, 'dormant'), { ...dormant, status: 'open' })
  assert.equal(opened.questionReviews, undefined)
  assert.deepEqual(assessment(await api.read('/api/project/history/' + firstBasis), 'dormant'), dormant)
})

test('a sampled repository change reaches the agenda through an IR dependency and preserves human control', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-question-basis-'))
  const database = join(directory, 'project.sqlite')
  let api = await start(database)
  t.after(async () => { await api.close(); await unlink(database); await rmdir(directory) })
  const questionId = 'threshold-question'
  const status = { status: 'deferred', verification: '比较两种取样条件。' }
  const repositoryPath = 'C:/Research/Method'
  const file = { path: 'src/measurement.mjs', bytes: 50, modifiedAt: '2026-12-06T08:00:00.000Z' }
  const observed = (bytes, at) => repositoryDraft({ observedAt: at, repository: { path: repositoryPath, name: 'Method',
    revision: 'a'.repeat(40) }, environment: { platform: 'win32', architecture: 'x64', node: '24.14.1' },
    files: [{ ...file, bytes, modifiedAt: at }] }).semantic
  const initial = await patch(api, await api.read(), {
    nodes: [
      { id: questionId, kind: 'question', text: '取样误差是否在阈值之内？', semantic: status },
      { id: 'sampling-candidate', kind: 'hypothesis', text: '同批重复取样。' },
      { id: 'threshold-constraint', kind: 'constraint', text: '同批有效样本至少三次。' },
      { id: 'sampling-ir', kind: 'ir', semantic: { ir: { version: '1', code: [{ repository: repositoryPath, path: file.path,
        revision: 'working-tree' }] } } },
      { id: 'methods', kind: 'note' },
      { id: 'local-ir-view', sourceId: 'sampling-ir', parentId: 'methods' },
      { id: 'repository-sample', kind: 'evidence', semantic: observed(file.bytes, file.modifiedAt) },
    ], relations: [
      { id: 'hypothesis-answers', from: 'sampling-candidate', to: questionId, meaning: 'candidate' },
      { id: 'hypothesis-uses', from: 'sampling-candidate', to: 'local-ir-view', meaning: 'dependsOn', crossSpace: true },
      { id: 'threshold-bounds', from: 'threshold-constraint', to: questionId, meaning: 'constrains' },
    ],
  })
  const observedAt = '2026-12-06T09:00:00.000Z'
  const quieter = await patch(api, initial, { nodes: [
    { id: 'repository-sample', semantic: observed(file.bytes, observedAt) },
    { id: 'sampling-ir', color: '#ffffff' },
  ], relations: [{ id: 'hypothesis-uses', label: '运行入口' }] })
  assert.equal(quieter.questionReviews, undefined)
  const changed = await patch(api, quieter, { nodes: [{ id: 'repository-sample', semantic: observed(file.bytes + 4, observedAt) }] })
  const expected = { id: questionId, revision: changed.revision, evidenceIds: [], causes: [{ id: 'sampling-ir', change: 'repository' }] }
  assert.deepEqual(changed.questionReviews, [expected])
  assert.deepEqual(assessment(changed, questionId), status)
  const agenda = reviewProject(changed).proposal
  assert.match(agenda.reason, /上游依据发生变化/)
  assert.deepEqual(agenda.contextIds, [questionId, 'sampling-ir'])
  assert.deepEqual(managementQuestionReview(changed, agenda), expected)
  await api.close()
  api = await start(database)
  assert.deepEqual((await api.read()).questionReviews, [expected])
  assert.deepEqual((await api.read('/api/project/history/' + expected.revision)).questionReviews, [expected])

  const editConstraint = { nodes: [{ id: 'threshold-constraint', text: '同批有效样本至少七次。' }] }
  const mixed = await api.send('/api/project', { revision: changed.revision, ...editConstraint,
    questionReview: { id: questionId, revision: changed.revision + 1, action: 'keep' } })
  assert.equal(mixed.status, 400)
  const revised = await patch(api, changed, editConstraint)
  assert.deepEqual(revised.questionReviews, [{ ...expected, revision: revised.revision,
    causes: [{ id: 'threshold-constraint', change: 'updated' }, ...expected.causes] }])
  assert.equal(managementQuestionReview(revised, agenda), undefined)
  const stale = await api.send('/api/project', { revision: revised.revision,
    questionReview: { id: questionId, revision: changed.revision, action: 'keep' } })
  assert.equal(stale.status, 400)
  const kept = await patch(api, revised, { questionReview: { id: questionId, revision: revised.revision, action: 'keep' } })
  assert.equal(kept.questionReviews, undefined)
  assert.deepEqual(assessment(kept, questionId), status)
  const cosmetic = await patch(api, kept, { nodes: [{ id: 'sampling-candidate', color: '#777777' }] })
  assert.equal(cosmetic.questionReviews, undefined)
  const removed = await patch(api, cosmetic, { removeNodes: ['threshold-constraint'] })
  assert.deepEqual(removed.questionReviews, [{ id: questionId, revision: removed.revision, evidenceIds: [],
    causes: [{ id: 'threshold-constraint', change: 'removed' }] }])
  const opened = await patch(api, removed, { questionReview: { id: questionId, revision: removed.revision, action: 'reopen' } })
  assert.equal(opened.questionReviews, undefined)
  assert.deepEqual(assessment(opened, questionId), { ...status, status: 'open' })
})

test('a fixed Git mapping sends verified design, dependent questions, and active Workers to review', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const checkedAt = '2026-12-06T08:00:00.000Z'
  const observedAt = '2026-12-06T08:15:00.000Z'
  const commit = 'a'.repeat(40)
  const repositoryPath = 'C:/Research/Repository'
  const path = 'src/measurement.mjs'
  const observed = (revision, at) => repositoryDraft({
    observedAt: at, repository: { path: repositoryPath, name: 'Repository', revision },
    environment: { platform: 'win32', architecture: 'x64', node: '24.14.1' },
    files: [{ path, bytes: 50, modifiedAt: checkedAt }],
  }).semantic
  const assessmentBefore = { status: 'verified', checkedAt, ir: { version: '1', code: [{
    repository: repositoryPath, path, revision: commit.slice(0, 8),
  }] } }
  const initial = await patch(api, await api.read(), {
    nodes: [{ id: 'repo', kind: 'evidence', semantic: observed(commit, checkedAt) },
      { id: 'design', kind: 'ir', text: '取样接口', semantic: assessmentBefore },
      { id: 'question', kind: 'question', text: '采样条件是否充分？', semantic: { status: 'deferred' } }],
    relations: [{ id: 'relies-on-contract', meaning: 'dependsOn', from: 'question', to: 'design' }],
  })
  const worker = await patch(api, initial, { management: { type: 'worker', id: 'worker',
    name: '测量', model: 'manual', environment: 'local', capabilities: ['architecture'] } })
  const queued = await patch(api, worker, { management: { type: 'enqueue', id: 'job',
    title: '核对测量接口', capability: 'architecture', contextIds: ['design'] } })
  const running = await patch(api, queued, { management: { type: 'start', id: 'job' } })
  const changed = await patch(api, running, {
    nodes: [{ id: 'repo', semantic: observed('b'.repeat(40), observedAt) }],
  })

  const cause = { id: 'design', change: 'repository' }
  assert.deepEqual(changed.verificationReviews, [{ id: 'design', revision: changed.revision, causes: [cause] }])
  assert.deepEqual(changed.questionReviews, [{ id: 'question', revision: changed.revision, evidenceIds: [], causes: [cause] }])
  assert.deepEqual(assessment(changed, 'design'), assessmentBefore)
  assert.deepEqual(assessment(changed, 'question'), { status: 'deferred' })
  const [task] = changed.management.tasks
  assert.equal(task.status, 'running')
  assert.equal(task.basisRevision, running.management.tasks[0].basisRevision)
  assert.deepEqual(task.staleContextIds, ['design'])
  assert.equal(reviewProject(changed).proposal.taskId, 'job')
  const archived = await api.read('/api/project/history/' + changed.revision)
  assert.deepEqual(archived.verificationReviews, changed.verificationReviews)
  assert.deepEqual(archived.questionReviews, changed.questionReviews)
})

test('undo and redo reconcile evidence without copying or accepting generated review metadata', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const session = createSession(() => null, { request: api.request })
  await session.sync()
  const root = 'research-question'
  const dormant = await session.mutate(() => ({ nodes: [{ id: root, semantic: { status: 'deferred' } }] }))
  const evidence = await session.mutateCanvas(() => ({
    nodes: [{ id: 'study-evidence', text: '复查了第二条线索', kind: 'evidence' }],
    relations: [{ id: 'study-link', from: 'study-evidence', to: root, meaning: 'supports' }],
  }))
  assert.deepEqual(evidence.questionReviews, [{ id: root, revision: evidence.revision, evidenceIds: ['study-evidence'] }])
  for (const payload of [
    { questionReviews: [] },
    { nodes: [{ id: root, questionReview: { revision: evidence.revision } }] },
    { nodes: [{ id: root, semantic: { status: 'deferred', questionReviews: [] } }] },
  ]) {
    assert.equal((await api.send('/api/project', { revision: evidence.revision, ...payload })).status, 400)
  }
  const injected = await api.send('/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbench_propose', arguments: {
      id: 'agent-tries-to-confirm', actor: 'codex',
      patch: { revision: evidence.revision, questionReview: { id: root, revision: evidence.revision, action: 'keep' } },
    } },
  }, 'POST')
  assert.equal((await injected.json()).result.isError, true)

  const exported = await api.read('/api/projects/' + evidence.id + '/export')
  const imported = await api.send('/api/projects', { id: 'imported-review', title: '已有证据的副本', document: exported }, 'POST')
  assert.equal(imported.status, 201)
  const copy = await imported.json()
  assert.equal(copy.questionReviews, undefined)
  assert.deepEqual(assessment(copy, root), assessment(dormant, root))
  assert.ok(copy.relations.some(row => row.id === 'study-link'))

  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.questionReviews, undefined)
  assert.deepEqual(assessment(session.read().world, root), assessment(dormant, root))
  await session.read().applyCanvasHistory('redo')
  const redone = session.read().world
  assert.deepEqual(redone.questionReviews, [{ id: root, revision: redone.revision, evidenceIds: ['study-evidence'] }])
  const removed = await patch(api, redone, { removeRelations: ['study-link'] })
  assert.equal(removed.questionReviews, undefined)
  assert.deepEqual(assessment(removed, root), assessment(dormant, root))
})

test('a branch records and merges evidence against its own and the original review bases', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const question = 'research-question'
  const evidence = 'branch-evidence'
  const original = await patch(api, await api.read(), {
    nodes: [{ id: question, semantic: { status: 'resolved' } }, { id: evidence, kind: 'evidence', text: '初次测量' }],
    relations: [{ id: 'branch-support', from: evidence, to: question, meaning: 'supports' }],
  })
  const rechecked = await patch(api, original, { nodes: [{ id: evidence, text: '再次测量' }] })
  assert.equal(rechecked.questionReviews[0].revision, rechecked.revision)
  const response = await api.send('/api/projects/' + rechecked.id + '/branches', {
    id: 'evidence-branch', title: '比较另一种测量', objectIds: [question, evidence], revision: rechecked.revision,
  }, 'POST')
  assert.equal(response.status, 201)
  const branch = await response.json()
  assert.equal(branch.questionReviews, undefined)
  const updated = await api.send('/api/project?projectId=' + branch.id, {
    revision: branch.revision, nodes: [{ id: evidence, text: '候选方案新结果' }],
  })
  assert.equal(updated.status, 200)
  const candidate = await updated.json()
  assert.deepEqual(candidate.questionReviews, [{ id: question, revision: candidate.revision, evidenceIds: [evidence] }])
  const merged = await api.send('/api/projects/' + branch.id + '/merge', {
    revision: rechecked.revision, branchRevision: candidate.revision, objectIds: [evidence],
  }, 'POST')
  assert.equal(merged.status, 200)
  const current = await merged.json()
  assert.deepEqual(current.questionReviews, [{ id: question, revision: current.revision, evidenceIds: [evidence] }])
  assert.equal(assessment(current, question).status, 'resolved')
})
