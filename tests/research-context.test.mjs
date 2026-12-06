import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { runWorker, registerWorker, workerClient } from '../scripts/workbench-worker.mjs'
import { defaultPlacement } from '../src/project.mjs'
import { buildResearchContext, researchContextLimit } from '../src/research-context.mjs'
import { repositoryDraft } from '../src/repository-observation.mjs'
import { reviewProject } from '../src/management.mjs'

const ts = '2024-06-01T12:00:00.000Z'
const code = { repository: 'local-fixture', revision: '675ae04', path: 'src/observation.mjs', symbol: 'analyse', startLine: 10 }

function seed() {
  const nodes = [
    { id: 'space', text: '研究空间' },
    { id: 'question', kind: 'question', text: '研究题目', sources: [
      { id: 'bound-source', label: '原文', objectId: 'bound-view', messageId: 'cited-note', excerpt: '原始资料' },
    ] },
    { id: 'question-view', sourceId: 'question' },
    { id: 'bound', kind: 'reference', text: '资料节点' },
    { id: 'bound-view', sourceId: 'bound' },
    { id: 'evidence', kind: 'evidence', text: '测量结果', semantic: { status: 'verified', checkedAt: ts,
      expiresAt: '2024-12-01T12:00:00.000Z' } },
    { id: 'constraint', kind: 'constraint', text: '同一环境采样' },
    { id: 'design', kind: 'ir', text: '分析接口', semantic: { ir: { version: '0.1', invariants: ['保持原观察顺序'], code: [code] } } },
    { id: 'indirect', kind: 'evidence', text: '二阶邻居' },
    { id: 'observation-template', text: '无关的观察模板' },
  ].map(node => node.sourceId ? { parentId: 'space', ...node } : { parentId: node.id === 'space' ? null : 'space',
    kind: 'note', stable: false, ...node })
  const relations = [
    { id: 'depends', from: 'question', to: 'design', meaning: 'dependsOn' },
    { id: 'requires', from: 'constraint', to: 'question', meaning: 'constrains' },
    { id: 'supports', from: 'evidence', to: 'question-view', meaning: 'supports' },
    { id: 'indirect-support', from: 'indirect', to: 'evidence', meaning: 'supports' },
    { id: 'visual', from: 'observation-template', to: 'question' },
  ].map(relation => ({ label: '', ...relation }))
  const threads = [{ id: 'bound-thread', contextIds: ['question-view'], title: '局部研究', createdAt: ts },
    { id: 'other-thread', contextIds: ['observation-template'], title: '无关讨论', createdAt: ts }]
  const messages = [
    { id: 'general', text: '对话泄漏标记', contextIds: [] },
    { id: 'cited-note', text: '显式引用的原始讨论', contextIds: [] },
    { id: 'specific-note', text: '节点的讨论', contextIds: ['question-view', 'observation-template'], threadId: 'bound-thread',
      citations: [{ messageId: 'cited-note', sender: 'user', excerpt: '显式引用的原始讨论', sourceRevision: 0, sourceTime: ts }] },
    { id: 'thread-note', text: '局部主题内的备注', contextIds: [], threadId: 'bound-thread' },
    { id: 'private-in-thread', text: '其他节点讨论', contextIds: ['observation-template'], threadId: 'bound-thread' },
    { id: 'other-note', text: '其他主题内的备注', contextIds: [], threadId: 'other-thread' },
  ].map(message => ({ sender: 'user', ts, contextRevision: 0, ...message }))
  return { id: 'context-fixture', title: '人工个体实验', schemaVersion: 1, revision: 0,
    outline: { title: '研究主旨', text: '# 研究主旨\n\n比较有无反馈的稳定性。' },
    nodes, positions: nodes.map(node => ({ ...defaultPlacement, id: node.id })), relations, threads, messages }
}

async function start(t, initial) {
  const server = createWorkbench({ database: ':memory:', seed: initial })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const url = 'http://127.0.0.1:' + server.address().port
  async function post(path, body) {
    const response = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) })
    assert.equal(response.status, 200)
    return response.json()
  }
  return { url, post, async context(args = {}) {
    const { result } = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'workbench_read', arguments: { mode: 'context', ...args } } })
    assert.equal(result.isError, false)
    return result.structuredContent
  } }
}

test('project context prioritizes canonical references, semantic neighbors and relevant discussion', () => {
  const world = seed()
  const { project, local } = buildResearchContext(world, { scopeId: 'space', selectionIds: ['question-view', 'question'] })
  assert.equal(project.purpose.excerpt, '比较有无反馈的稳定性。')
  assert.equal(project.revision, 0)
  assert.deepEqual(local.selectionIds, ['question'])
  assert.deepEqual(local.artifacts.map(row => [row.id, row.role]), [
    ['question', 'selection'], ['bound', 'related'], ['constraint', 'related'], ['design', 'related'], ['evidence', 'related'],
  ])
  assert.equal(local.artifacts[0].sources[0].objectId, 'bound')
  assert.equal(local.artifacts[0].sources[0].messageId, 'cited-note')
  assert.equal(local.artifacts[4].freshness, 'expired')
  assert.deepEqual(local.artifacts[3].semantic.ir.code, [code])
  assert.deepEqual(local.relations.map(row => row.to), ['question', 'design', 'question'])
  assert.deepEqual(local.messages.map(row => row.id), ['cited-note', 'specific-note', 'thread-note'])
  assert.deepEqual(local.messages[1].contextIds, ['question'])
  assert.deepEqual(local.messages[1].citations, [{ messageId: 'cited-note', sender: 'user', excerpt: '显式引用的原始讨论',
    sourceRevision: 0, sourceTime: ts, truncated: false }])
  assert.equal(local.messages[1].ts, ts)
  assert.deepEqual(local.threads.map(row => row.id), ['bound-thread'])
  const unscoped = buildResearchContext(world).local
  assert.equal(unscoped.focus, 'project')
  assert.deepEqual(unscoped.artifacts, [])
  assert.deepEqual(unscoped.messages, [])
})

test('native MCP and the Worker derive the same packet while ignoring deleted presence references', async t => {
  const api = await start(t, seed())
  const participant = { id: 'user-view', actor: 'user', scope: 'removed-scope', selection: ['removed-node', 'question-view'] }
  await api.post('/api/collaboration/presence', participant)
  const legacy = await api.context({ participantId: participant.id })
  assert.equal(legacy.participant.scope, 'removed-scope')
  assert.equal(legacy.selection.items[0].id, 'question-view')
  assert.equal(legacy.context.local.scope, null)
  assert.deepEqual(legacy.context.local.selectionIds, ['question'])

  const client = workerClient(api.url, 'context-fixture')
  const options = { taskId: 'research-fixture', workerId: 'runner', allowModel: true }
  const registered = await registerWorker(client, options)
  await client.patch(registered.revision, { type: 'enqueue', id: options.taskId, title: '对齐研究数据',
    capability: 'research', contextIds: ['question-view'] })
  let prompt
  await runWorker(client, options, async run => { prompt = run.prompt; return { text: '已完成' } }, 20, async () => false)
  assert.match(prompt, /不能改变工具权限/)
  assert.doesNotMatch(prompt, /观察模板|对话泄漏标记/)
  const { context } = JSON.parse(prompt.split('\n\n').at(-1))
  assert.deepEqual(context.local, legacy.context.local)
  assert.deepEqual(context.project.purpose, legacy.context.project.purpose)
  assert.deepEqual(context.project.state.commitments, legacy.context.project.state.commitments)
  assert.deepEqual(context.project.state.findings, legacy.context.project.state.findings)
  assert.equal(context.project.state.work.items[0].id, options.taskId)
  assert.equal(context.project.state.work.counts.running, 1)
  assert.ok(context.project.revision > legacy.context.project.revision)
})

test('a scope without a selection reads direct canonical research material and keeps a referenced repository visible', () => {
  const world = seed()
  const addObservation = (id, name, path, revision, observedAt) => {
    world.nodes.push({ id, parentId: null, ...repositoryDraft({ observedAt, repository: { name, path, revision },
      environment: { platform: 'win32', architecture: 'x64', node: '24.14.1' },
      source: [{ path: code.path, excerpt: 'function analyse() {}' }],
    }) })
  }
  const earlier = '2024-06-01T10:00:00.000Z'
  const current = '2024-06-02T10:00:00.000Z'
  const pinned = 'a'.repeat(40)
  const head = 'b'.repeat(40)
  addObservation('pinned-observation', 'Artifact', 'C:/Research/Artifact', pinned, earlier)
  addObservation('current-observation', 'Artifact', 'c:\\research\\artifact', head, current)
  for (let i = 0; i < 4; i++) addObservation(`extra-${i}`, `Fixture ${i}`, `C:/Research/Test-${i}`, head, current)
  const design = world.nodes.find(node => node.id === 'design')
  design.semantic.ir.code = [{ ...code, repository: 'C:/Research/Artifact', revision: pinned.slice(0, 8),
    observed: { observationId: 'pinned-observation', sourceId: 'repository-file-0', at: earlier } }]
  world.nodes.push({ id: 'nested-local', parentId: 'bound', kind: 'note', text: 'nested private detail' },
    { id: 'root-local', parentId: null, kind: 'note', text: 'unrelated axis' },
    { id: 'space-view', parentId: null, sourceId: 'space' })
  const result = buildResearchContext(world, { scopeId: 'space-view' })
  assert.equal(result.local.scope.objectId, 'space')
  assert.equal(result.local.scope.memberCount, 7)
  assert.deepEqual(result.local.artifacts.filter(row => row.role === 'scope').slice(0, 3).map(row => row.id),
    ['space', 'constraint', 'design'])
  assert.equal(result.local.artifacts.filter(row => row.id === 'question').length, 1)
  assert.ok(result.local.relations.some(row => row.id === 'depends'))
  const observed = result.local.artifacts.find(row => row.id === 'pinned-observation')
  assert.equal(observed.semantic.repository.revision, pinned)
  assert.equal(result.project.repositories[0].observationId, 'current-observation')
  assert.equal(result.project.repositories[0].revision, head)
  assert.ok(!result.project.repositories.some(row => row.observationId === 'pinned-observation'))
  assert.ok(!result.local.artifacts.some(row => ['nested-local', 'root-local'].includes(row.id)))
  const selection = buildResearchContext(world, { scopeId: 'space', selectionIds: ['observation-template'] })
  assert.deepEqual(selection.local.artifacts.map(row => row.id), ['observation-template'])
})

test('MCP, Manager and local Worker receive the same bounded mapped implementation evidence', async t => {
  const world = seed()
  const earlier = '2024-06-01T10:00:00.000Z'
  const later = '2024-06-02T10:00:00.000Z'
  const pinned = 'a'.repeat(40)
  const head = 'b'.repeat(40)
  const addObservation = (id, path, revision, observedAt, value) => {
    world.nodes.push({ id, parentId: null, ...repositoryDraft({ observedAt, repository: { name: 'Fixture', path, revision },
      environment: { platform: 'win32', architecture: 'x64', node: '24.14.1' },
      source: [{ path: 'README.md', excerpt: 'unrelated-readme' },
        { path: code.path, excerpt: `// outside the mapped span\nexport function analyse() {\n  return ${value}\n}\n`, truncated: true }],
      files: [{ path: code.path, bytes: 65, modifiedAt: observedAt }],
      mappedFiles: [{ path: code.path, status: 'present' }],
    }) })
  }
  addObservation('implementation-review', 'D:/Research/Fixture', pinned, earlier, 1)
  addObservation('implementation-current', 'd:\\research\\fixture', head, later, 2)
  world.positions = world.nodes.map(node => ({ ...defaultPlacement, id: node.id }))
  const design = world.nodes.find(node => node.id === 'design')
  const mapping = { ...code, repository: 'D:/Research/Fixture', revision: pinned.slice(0, 8), startLine: 2, endLine: 3 }
  design.semantic.checkedAt = earlier
  design.semantic.ir.code = [
    { ...mapping, observed: { observationId: 'implementation-review', sourceId: 'repository-file-1', at: earlier } },
    { ...mapping, startLine: 5, endLine: 8 },
    { ...mapping, startLine: undefined, endLine: undefined },
  ]
  const rows = packet => packet.local.artifacts.find(row => row.id === design.id).semantic.ir.implementation
  const projected = buildResearchContext(world, { selectionIds: [design.id] })
  const [original, unrecorded, bySymbol] = rows(projected)
  assert.deepEqual(original.observation, { id: 'implementation-current', at: later, head,
    checkout: 'different', mappedStatus: 'present', modifiedAfterCheck: true })
  assert.equal(original.originalCapture, 'available')
  assert.deepEqual(original.evidence, { basis: 'mapped-observation', status: 'captured', observationId: 'implementation-review',
    sourceId: 'repository-file-1', at: earlier, revision: 'working-tree', path: code.path, startLine: 2, endLine: 3,
    text: 'export function analyse() {\n  return 1',
  })
  assert.equal(unrecorded.evidence.status, 'outside-capture')
  assert.equal(unrecorded.evidence.text, undefined)
  assert.equal(bySymbol.evidence.startLine, 2)
  assert.equal(bySymbol.evidence.basis, 'current-observation')

  const refreshed = structuredClone(world)
  refreshed.nodes.find(node => node.id === 'implementation-review').semantic.observedAt = '2024-06-01T11:00:00.000Z'
  const [replacement] = rows(buildResearchContext(refreshed, { selectionIds: [design.id] }))
  assert.equal(replacement.originalCapture, 'unavailable')
  assert.equal(replacement.evidence.basis, 'current-observation')
  assert.equal(replacement.evidence.observationId, 'implementation-current')
  assert.match(replacement.evidence.text, /return 2/)
  assert.doesNotMatch(replacement.evidence.text, /unrelated-readme|outside the mapped span/)
  const refreshedDesign = refreshed.nodes.find(node => node.id === design.id)
  refreshedDesign.semantic.ir.code[0].endLine = 20
  const [partial] = rows(buildResearchContext(refreshed, { selectionIds: [design.id] }))
  assert.equal(partial.evidence.endLine, 4)
  assert.equal(partial.evidence.truncated, true)
  refreshed.nodes.find(node => node.id === 'implementation-current').semantic.repository.mappedFiles[0].status = 'missing'
  const [missing] = rows(buildResearchContext(refreshed, { selectionIds: [design.id] }))
  assert.equal(missing.observation.mappedStatus, 'missing')
  assert.deepEqual(missing.evidence, { status: 'not-captured' })

  const api = await start(t, world)
  const { context } = await api.context({ nodeId: design.id })
  const expected = JSON.parse(JSON.stringify(rows(projected)))
  assert.deepEqual(rows(context), expected)
  assert.ok(JSON.stringify(context).length <= researchContextLimit)
  await api.post('/api/collaboration/presence', { id: 'implementation-view', actor: 'user', scope: 'space', selection: [design.id] })
  const { result: manager } = await api.post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'workbench_read', arguments: { mode: 'manager' } } })
  assert.equal(manager.isError, false, manager.structuredContent.error)
  assert.deepEqual(rows(manager.structuredContent.context), expected)

  const client = workerClient(api.url, world.id)
  const options = { taskId: 'review-implementation', workerId: 'code-reader', allowModel: true }
  const registered = await registerWorker(client, options)
  await client.patch(registered.revision, { type: 'enqueue', id: options.taskId, title: '核对实现依据',
    capability: 'research', contextIds: [design.id] })
  let prompt
  const outcome = await runWorker(client, options, async run => { prompt = run.prompt; return { text: '已核对。' } }, 20, async () => false)
  assert.equal(outcome.state, 'completed')
  assert.deepEqual(rows(JSON.parse(prompt.split('\n\n').at(-1)).context), expected)
})

test('a scoped Worker receives the same direct basis as MCP and a membership change is booked for review', async t => {
  const api = await start(t, seed())
  const { context } = await api.context({ scopeId: 'space' })
  const client = workerClient(api.url, 'context-fixture')
  const options = { taskId: 'scoped-job', workerId: 'scope-reader', allowModel: true }
  const registered = await registerWorker(client, options)
  await client.patch(registered.revision, { type: 'enqueue', id: options.taskId, title: '读取空间的 IR',
    capability: 'research', scopeId: 'space' })
  async function execute(run) {
    const { context: workerContext, writebackScope } = JSON.parse(run.prompt.split('\n\n').at(-1))
    assert.deepEqual(workerContext.local, context.local)
    assert.ok(workerContext.local.artifacts.some(row => row.id === 'design' && row.semantic.ir.version === '0.1'))
    assert.deepEqual(writebackScope.contextIds, ['space'])
    assert.deepEqual(writebackScope.irObjectIds, [])
    const basis = await client.read()
    async function commit(change, prior) {
      const response = await fetch(api.url + '/api/project?projectId=context-fixture', { method: 'PATCH',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: prior.revision, ...change }) })
      const next = await response.json()
      assert.equal(response.status, 200, next.error)
      return next
    }
    const quiet = await commit({ positions: [{ id: 'design', x: 123 }] }, basis)
    assert.equal(quiet.management.tasks[0].staleContextIds, undefined)
    const moved = await commit({ nodes: [{ id: 'design', parentId: null }],
      relations: [{ id: 'depends', crossSpace: true }] }, quiet)
    const task = moved.management.tasks[0]
    assert.equal(task.status, 'running')
    assert.equal(task.basisRevision, basis.management.tasks[0].basisRevision)
    assert.deepEqual(task.staleContextIds, ['design'])
    assert.equal(reviewProject(moved).proposal.taskId, task.id)
    return { text: '保留原依据的观察。' }
  }
  let failure
  const outcome = await runWorker(client, options, run => execute(run).catch(error => {
    failure = error
    throw error
  }), 20, async () => false)
  if (failure) throw failure
  assert.equal(outcome.state, 'completed')
  const [task] = (await client.read()).management.tasks
  assert.deepEqual(task.result.basisChange.contextIds, ['design'])
})

test('unfocused project context separates accepted knowledge and active constraints from withdrawn conclusions', async t => {
  const world = seed()
  const records = [
    { id: 'decision', kind: 'decision', text: '以同条件实验作比较', semantic: { lifecycle: 'accepted' } },
    { id: 'superseded', kind: 'decision', text: '旧采样方案', semantic: { status: 'verified', lifecycle: 'superseded' } },
    { id: 'refuted', kind: 'hypothesis', text: '基线已经足够', stable: true, semantic: { status: 'rejected' } },
    { id: 'tentative', kind: 'hypothesis', text: '待验证解释', stable: true, semantic: { status: 'proposed' } },
    { id: 'later', kind: 'decision', text: '稍后决定', semantic: { status: 'deferred' } },
    { id: 'decision-appearance', sourceId: 'decision', parentId: 'space' },
  ].map(row => ({ parentId: null, stable: false, ...row }))
  world.nodes.push(...records)
  world.positions.push(...records.map(({ id }) => ({ ...defaultPlacement, id })))
  const api = await start(t, world)
  const { context } = await api.context()
  const { commitments, findings, withdrawn, questions } = context.project.state
  assert.deepEqual(commitments.items.map(row => row.id), ['decision', 'constraint'])
  assert.equal(commitments.items[0].lifecycle, 'accepted')
  assert.deepEqual(findings.items.map(row => [row.id, row.freshness]), [['evidence', 'expired']])
  assert.deepEqual(withdrawn.items.map(row => row.id), ['refuted', 'superseded'])
  assert.equal(withdrawn.items[0].status, 'rejected')
  assert.equal(withdrawn.items[1].lifecycle, 'superseded')
  assert.deepEqual(questions.items.map(row => row.id), ['question'])
  assert.deepEqual(context.local.artifacts, [])
})

test('large legacy previews still fit the MCP contract with a separately bounded research packet', async t => {
  const world = seed()
  for (let n = 1; n <= 14; n += 1) {
    const id = `large-${n}`
    world.nodes.push({ id, kind: 'note', stable: false, parentId: null, text: '\u0001'.repeat(16_000),
      ...(n === 1 && { drawing: { type:'text' } }) })
    world.positions.push({ ...defaultPlacement, id })
  }
  const api = await start(t, world)
  const result = await api.context({ nodeId: 'large-1', limit: 30 })
  assert.equal(result.previewsTruncated, true)
  assert.equal(result.space.total, 15)
  assert.equal(result.space.nextOffset, 6)
  assert.ok(JSON.stringify(result).length <= 80_000)
  assert.ok(JSON.stringify(result.context).length <= researchContextLimit)
  assert.equal(result.context.local.artifacts[0].id, 'large-1')
  assert.equal(result.context.local.artifacts[0].textTruncated, true)
  assert.equal(result.selection.items[0].drawingType, 'text')
  assert.deepEqual(result.selection.items[0].drawingSummary, { type:'text' })
})
