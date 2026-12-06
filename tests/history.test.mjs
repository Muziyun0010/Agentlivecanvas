import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { captureExperiment, defaultExperiment, readExperimentFile } from '../src/experiment.mjs'
import { readExperimentArchive, rerunEvidencePatch, rerunExperiment, saveBranchExperimentComparison } from '../src/experiment-workflow.mjs'
import { compareExperimentTraces, comparisonTraceSample } from '../src/experiment-trace-comparison.mjs'
import { createSession } from '../src/session.mjs'
import { managementAgenda } from '../src/management.mjs'
import { buildResearchContext } from '../src/research-context.mjs'
import { questionAssessment, semanticDue } from '../src/project-semantics.mjs'
import { portEdges, portEditPatch } from '../src/editor-actions.mjs'
import { portsOf } from '../src/editor-model.mjs'
import { linkQuestionEvidence } from '../src/research-actions.mjs'

async function start(database) {
  const server = createWorkbench({ database })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  return {
    request: (path, options) => fetch(base + path, options),
    read: async path => (await fetch(base + path)).json(),
    send: (path, body, method = 'PATCH') => fetch(base + path, {
      method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    }),
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  }
}

test('changed evidence exposes verified objects through the canvas, history, Manager and research context', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const session = createSession(() => null, { request: api.request })
  await session.sync()
  const checkedAt = '2026-12-06T10:00:00.000Z'
  const revisedAt = '2026-12-06T12:00:00.000Z'
  const initial = await session.mutateCanvas(() => ({
    nodes: [
      { id: 'basis-source', kind: 'evidence', text: '仪器校准有效' },
      { id: 'basis-conclusion', kind: 'fact', text: '实测结论', semantic: { status: 'verified', checkedAt } },
      { id: 'basis-implementation', kind: 'fact', text: '后续实现', stable: true },
    ],
    relations: [
      { id: 'basis-supports', from: 'basis-source', to: 'basis-conclusion', meaning: 'supports' },
      { id: 'basis-depends', from: 'basis-implementation', to: 'basis-conclusion', meaning: 'dependsOn' },
    ],
  }))
  assert.equal(initial.verificationReviews, undefined)
  const updated = await session.mutateCanvas(() => ({ nodes: [{ id: 'basis-source', text: '仪器校准失败' }] }))
  const expected = ['basis-conclusion', 'basis-implementation']
  assert.deepEqual(updated.verificationReviews, expected.map(id => ({
    id, revision: updated.revision, causes: [{ id: 'basis-source', change: 'updated' }],
  })))
  assert.equal(updated.nodes.find(node => node.id === 'basis-conclusion').semantic.status, 'verified')
  assert.deepEqual(semanticDue(updated).filter(row => row.freshness === 'basis-changed').map(row => row.id), expected)
  const packet = buildResearchContext(updated, { selectionIds: ['basis-conclusion'] })
  assert.equal(packet.local.artifacts[0].freshness, 'basis-changed')
  assert.deepEqual(packet.local.artifacts[0].verificationReview.causes, [{ id: 'basis-source', change: 'updated' }])
  assert.equal(packet.project.state.findings.items[0].freshness, 'basis-changed')
  assert.match(managementAgenda(updated).decision.proposal.title, /按当前依据复验/)
  const bundle = await api.read('/api/projects/' + updated.id + '/export')
  const imported = await api.send('/api/projects', { id: 'basis-export-copy', title: '复验归档', document: bundle }, 'POST')
  assert.equal(imported.status, 201)
  assert.deepEqual((await imported.json()).verificationReviews, updated.verificationReviews.map(row => ({ ...row, revision: 0 })))

  await session.read().applyCanvasHistory('undo')
  assert.equal((await api.read('/api/project')).verificationReviews, undefined)
  await session.read().applyCanvasHistory('redo')
  assert.deepEqual((await api.read('/api/project')).verificationReviews, updated.verificationReviews)
  const verified = await session.mutateCanvas(() => ({
    nodes: [{ id: 'basis-conclusion', semantic: { status: 'verified', checkedAt: revisedAt } }],
    positions: [{ id: 'basis-implementation', x: 250 }],
  }))
  assert.deepEqual(verified.verificationReviews, [updated.verificationReviews[1]])
  await session.read().applyCanvasHistory('undo')
  assert.deepEqual(new Set((await api.read('/api/project')).verificationReviews.map(row => row.id)), new Set(expected))
  const removed = await session.mutateCanvas(() => ({ removeRelations: ['basis-supports'] }))
  assert.deepEqual(removed.verificationReviews.find(row => row.id === 'basis-conclusion').causes[0],
    { id: 'basis-conclusion', change: 'link' })
})

test('canvas history survives reopening and refuses to undo a node used by others', async t => {
  const path = await mkdtemp(join(tmpdir(), 'workbench-canvas-history-'))
  const database = join(path, 'project.sqlite')
  let api = await start(database)
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(path)
  })
  const values = new Map()
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
  const startSession = async storage => {
    const session = createSession(() => null, { request: api.request, storage })
    await session.sync()
    return session
  }
  const session = await startSession(storage)
  const id = 'research-question', original = session.read().store.getNode(id).x
  session.read().store.updateNode(id, { x: original + 40 })
  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.revision, 2)
  await api.close()
  api = await start(database)

  const resumed = await startSession(storage)
  const anotherClient = await startSession(undefined)
  assert.equal(anotherClient.read().canvasHistory.canRedo, false)
  assert.equal(resumed.read().canvasHistory.canRedo, true)
  await resumed.read().applyCanvasHistory('redo')
  assert.equal(resumed.read().store.getNode(id).x, original + 40)
  assert.equal(resumed.read().canvasHistory.canUndo, true)

  const added = await resumed.mutateCanvas(() => ({nodes:[{id:'local-draft',text:'局部想法'}]}))
  const withLink = await api.send('/api/project', { revision: added.revision,
    relations: [{ id: 'later-link', from: id, to: 'local-draft' }] })
  assert.equal(withLink.status, 200)
  await resumed.sync()
  await assert.rejects(resumed.read().applyCanvasHistory('undo'), { status: 409 })
  const current = await api.read('/api/project')
  assert.equal(current.revision, added.revision + 1)
  assert.ok(current.nodes.some(node => node.id === 'local-draft'))
  assert.ok(current.relations.some(relation => relation.id === 'later-link'))
  const listing = await api.read('/api/project/history')
  assert.deepEqual(listing.entries.map(row => row.actor), ['user', 'canvas', 'canvas-redo', 'canvas-undo', 'canvas', 'baseline'])
})

test('persistent canvas undo restores shared ports and their connections from other spaces', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const session = createSession(() => null, { request: api.request })
  await session.sync()
  await session.mutateCanvas(() => ({ nodes: [
    { id: 'port-owner', text: '实验定义' }, { id: 'port-target', text: '全局结果' }, { id: 'port-space', text: '局部画布' },
    { id: 'port-copy', sourceId: 'port-owner', parentId: 'port-space' }, { id: 'port-local', parentId: 'port-space', text: '局部结果' },
  ] }))
  await session.open('port-space', 'port-copy')
  const edit = action => session.mutateCanvas(world => portEditPatch(world, 'port-copy', action))
  const travel = direction => session.read().applyCanvasHistory(direction)
  const owner = world => world.nodes.find(node => node.id === 'port-owner')
  const addedWorld = await edit({ type: 'add', direction: 'out' })
  const extra = owner(addedWorld).ports.find(port => port.id !== 'out' && port.direction === 'out')
  assert.ok(extra)
  assert.deepEqual(portsOf(session.read().store.getNode('port-copy')), owner(addedWorld).ports)
  await travel('undo')
  assert.equal(owner(session.read().world).ports, undefined)
  await travel('redo')
  assert.deepEqual(owner(session.read().world).ports, owner(addedWorld).ports)

  const connected = [
    { id: 'port-original-edge', from: 'port-owner', fromPort: extra.id, to: 'port-target', meaning: 'dependsOn' },
    { id: 'port-cross-edge', from: 'port-copy', fromPort: extra.id, to: 'port-target', crossSpace: true, label: '复验' },
    { id: 'port-local-edge', from: 'port-copy', fromPort: extra.id, to: 'port-local' },
  ]
  await session.mutateCanvas(() => ({ relations: [...connected,
    { id: 'port-unrelated', from: 'port-owner', to: 'port-target' }] }))
  const before = session.read().world
  const ids = portEdges(before, 'port-copy', extra.id).map(relation => relation.id)
  assert.deepEqual(ids, connected.map(relation => relation.id))
  await assert.rejects(edit({ type: 'remove', portId: extra.id, connectedIds: ids.slice(0, 2) }), /连线已变化/)
  assert.equal(session.read().world.revision, before.revision)
  const after = await edit({ type: 'remove', portId: extra.id, connectedIds: ids })
  assert.equal(portsOf(owner(after)).find(port => port.id === 'out').offset, .5)
  assert.equal(portEdges(after, 'port-owner', extra.id).length, 0)
  assert.ok(after.relations.some(relation => relation.id === 'port-unrelated'))
  await travel('undo')
  const restored = session.read().world
  assert.deepEqual(owner(restored).ports, owner(before).ports)
  assert.deepEqual(portEdges(restored, 'port-owner', extra.id).sort((a, b) => a.id.localeCompare(b.id)),
    portEdges(before, 'port-owner', extra.id).sort((a, b) => a.id.localeCompare(b.id)))
  await travel('redo')
  assert.deepEqual(owner(session.read().world).ports, owner(after).ports)
  assert.deepEqual(portEdges(session.read().world, 'port-copy', extra.id), [])
})

test('history restores only selected fields and rejects a preview after intervening revisions', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const id = 'history-evidence'
  const project = '/api/project'
  const initial = await api.read(project)
  const baseline = await api.send(project, {
    revision: initial.revision, nodes: [{ id, kind: 'evidence', text: '原摘录' }], positions: [{ id, x: 10, y: 20 }],
  })
  assert.equal(baseline.status, 200)
  const basis = await baseline.json()
  const updated = await api.send(project, {
    revision: basis.revision,
    nodes: [{ id, text: '已核对的摘录', format: 'markdown', sources: [{ id: 'record', label: '试验记录', excerpt: '原始数值' }] }],
    positions: [{ id, x: 110, y: 220 }],
  })
  assert.equal(updated.status, 200)
  const current = await updated.json()
  const route = `${project}/history/${basis.revision}`
  const diff = await api.read(`${route}/diff`)
  assert.equal(diff.toRevision, current.revision)
  assert.deepEqual(diff.changes.map(({ collection, fields }) => [collection, fields]), [
    ['nodes', ['text', 'format', 'sources']], ['positions', ['x', 'y']],
  ])
  assert.equal(diff.changes.find(change => change.collection === 'positions').title, '已核对的摘录')
  const selectedChanges = [{ collection: 'positions', id, fields: ['x'] }]
  const repair = { revision: diff.toRevision, selectedChanges }
  const preview = await api.send(`${route}/restore`, { ...repair, preview: true }, 'POST')
  assert.equal(preview.status, 200)
  assert.deepEqual((await preview.json()).changes.map(row => [row.collection, row.fields]), [['positions', ['x']]])
  assert.equal((await api.read(project)).revision, current.revision)
  const invalid = await api.send(`${route}/restore`, {
    revision: current.revision, selectedChanges: [{ collection: 'positions', id, fields: ['w'] }],
  }, 'POST')
  assert.equal(invalid.status, 400)
  for (const [index, y] of [300, 220].entries()) {
    const response = await api.send(project, { revision: current.revision + index, positions: [{ id, y }] })
    assert.equal(response.status, 200)
  }
  assert.equal((await api.send(`${route}/restore`, repair, 'POST')).status, 409)
  const comparedAgain = await api.read(`${route}/diff`)
  const restored = await api.send(`${route}/restore`, { ...repair, revision: comparedAgain.toRevision }, 'POST')
  assert.equal(restored.status, 200)
  const placement = await restored.json()
  assert.deepEqual(placement.nodes.find(row => row.id === id), current.nodes.find(row => row.id === id))
  const position = placement.positions.find(row => row.id === id)
  assert.deepEqual([position.x, position.y], [10, 220])
  const restoredText = await api.send(`${route}/restore`, {
    revision: placement.revision, selectedChanges: [{ collection: 'nodes', id, fields: ['text', 'format'] }],
  }, 'POST')
  assert.equal(restoredText.status, 200)
  const combined = await restoredText.json()
  const node = combined.nodes.find(row => row.id === id)
  assert.equal(node.text, '原摘录')
  assert.equal(Object.hasOwn(node, 'format'), false)
  assert.deepEqual(node.sources, current.nodes.find(row => row.id === id).sources)
  assert.deepEqual(combined.positions.find(row => row.id === id), position)
})

test('historical project purpose can be read in full and restored by field through normal project revision', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const project = '/api/project'
  const id = 'outline-note'
  const originalText = `# 研究条件\n\n${'按记录核对每一个可观察条件。\n\n'.repeat(180)}末尾的完整依据。`
  let world = await api.read(project)
  async function change(patch) {
    const response = await api.send(project, { revision: world.revision, ...patch })
    assert.equal(response.status, 200)
    world = await response.json()
    return world
  }
  const absent = world
  const original = await change({
    outline: { title: '早期主旨', text: originalText },
    nodes: [{ id, text: '画布正文' }], positions: [{ id, x: 60 }],
  })
  const live = await change({
    outline: { title: '当前主旨', text: '后来调整的研究条件。' },
    positions: [{ id, x: 160 }],
  })
  await change({ management: { type: 'worker', id: 'reader', name: '研究', model: 'manual', environment: 'local',
    capabilities: ['research'] } })
  await change({ management: { type: 'enqueue', id: 'outline-task', title: '核对方向', capability: 'research' } })
  const running = await change({ management: { type: 'start', id: 'outline-task', workerId: 'reader' } })
  assert.equal(running.management.tasks.find(task => task.id === 'outline-task').stalePurpose, undefined)

  const source = `${project}/history/${original.revision}`
  assert.deepEqual(await api.read(`${project}/history/${absent.revision}?view=outline`), {
    revision: absent.revision, outline: absent.outline ?? null,
  })
  assert.deepEqual(await api.read(`${source}?view=outline`), { revision: original.revision, outline: original.outline })
  assert.deepEqual(await api.read(`${project}/history/${live.revision}?view=outline`), {
    revision: live.revision, outline: live.outline,
  })
  const compared = await api.read(`${source}/diff`)
  const outline = compared.changes.find(row => row.collection === 'outline')
  assert.deepEqual(outline.fields, ['title', 'text'])
  assert.equal(outline.diff.find(row => row.field === 'text').before.truncated, true)

  const request = { revision: compared.toRevision, selectedChanges: [{ collection: 'outline', id: world.id, fields: ['text'] }] }
  const preview = await api.send(`${source}/restore`, { ...request, preview: true }, 'POST')
  assert.equal(preview.status, 200)
  const previewChanges = (await preview.json()).changes.find(row => row.collection === 'outline')
  assert.deepEqual(previewChanges.fields, ['text'])
  assert.equal((await api.read(project)).revision, running.revision)
  const invalid = await api.send(`${source}/restore`, {
    revision: compared.toRevision, selectedChanges: [{ collection: 'project', id: world.id, fields: ['title'] }],
  }, 'POST')
  assert.equal(invalid.status, 400)
  const restored = await api.send(`${source}/restore`, request, 'POST')
  assert.equal(restored.status, 200)
  const result = await restored.json()
  assert.deepEqual(result.outline, { title: live.outline.title, text: originalText })
  assert.deepEqual(result.positions, live.positions)
  const task = result.management.tasks.find(row => row.id === 'outline-task')
  assert.equal(task.stalePurpose, true)
  assert.equal(task.staleRevision, result.revision)
  assert.equal((await api.send(`${source}/restore`, request, 'POST')).status, 409)

  const mixed = await api.send(`${source}/restore`, {
    revision: result.revision, selectedChanges: [
      { collection: 'outline', id: world.id, fields: ['title'] }, { collection: 'positions', id, fields: ['x'] },
    ],
  }, 'POST')
  assert.equal(mixed.status, 200)
  const combined = await mixed.json()
  assert.equal(combined.revision, result.revision + 1)
  assert.deepEqual(combined.outline, original.outline)
  assert.deepEqual(combined.positions, original.positions)
  assert.equal(combined.management.tasks.find(row => row.id === 'outline-task').staleRevision, combined.revision)
})

test('field recovery validates historical attachments and restores an object and its placement together', async t => {
  const path = await mkdtemp(join(tmpdir(), 'workbench-field-history-'))
  const database = join(path, 'project.sqlite')
  const api = await start(database)
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(path)
  })
  const id = 'history-file'
  const project = '/api/project'
  const initial = await api.read(project)
  const uploaded = await api.request('/api/assets', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '原始数据',
  })
  assert.equal(uploaded.status, 201)
  const { url } = await uploaded.json()
  const withMedia = await api.send(project, {
    revision: initial.revision, nodes: [{ id, text: '本机记录', media: [{ type: 'file', url, name: 'notes.txt' }] }],
    positions: [{ id, x: 130 }],
  })
  assert.equal(withMedia.status, 200)
  const baseline = await withMedia.json()
  const updated = await api.send(project, { revision: baseline.revision, nodes: [{ id, media: [] }] })
  assert.equal(updated.status, 200)
  const current = await updated.json()
  const restore = `${project}/history/${baseline.revision}/restore`
  const mediaSelection = [{ collection: 'nodes', id, fields: ['media'] }]
  const preview = await api.send(restore, { revision: current.revision, selectedChanges: mediaSelection, preview: true }, 'POST')
  assert.equal(preview.status, 200)
  const removed = await api.send(project, { revision: current.revision, removeNodes: [id] })
  assert.equal(removed.status, 200)
  const absent = await removed.json()
  const restoreObject = { revision: absent.revision, selectedChanges: [{ collection: 'positions', id }] }
  const restored = await api.send(restore, restoreObject, 'POST')
  assert.equal(restored.status, 200)
  const present = await restored.json()
  assert.deepEqual(present.nodes.find(node => node.id === id), baseline.nodes.find(node => node.id === id))
  assert.deepEqual(present.positions.find(row => row.id === id), baseline.positions.find(row => row.id === id))
  const detach = await api.send(project, { revision: present.revision, nodes: [{ id, media: [] }] })
  assert.equal(detach.status, 200)
  const detached = await detach.json()
  const storage = new DatabaseSync(database)
  try { storage.prepare('DELETE FROM asset WHERE id = ?').run(url.split('/').at(-1)) }
  finally { storage.close() }
  for (const preview of [true, false]) {
    const failed = await api.send(restore, { revision: detached.revision, selectedChanges: mediaSelection, preview }, 'POST')
    assert.equal(failed.status, 400)
    assert.match((await failed.json()).error, /找不到引用的本机附件/)
  }
  assert.deepEqual(await api.read(project), detached)
})

test('history and partial restore use the same durable revision sequence as direct writes', async t => {
  const path = await mkdtemp(join(tmpdir(), 'workbench-history-'))
  const database = join(path, 'project.sqlite')
  let api = await start(database)
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(path)
  })
  const world = await api.read('/api/project')
  const saved = await api.send('/api/project', {
    revision: world.revision,
    nodes: [{ id: 'research-question', text: 'updated', format: 'markdown' }, { id: 'local-note', text: 'local draft' }],
    positions: [{ id: 'research-question', x: 350 }],
    relations: [{ id: 'local-link', from: 'research-question', to: 'local-note' }],
    message: { id: 'continue-discussion', text: 'preserve discussion', contextIds: ['research-question'] },
  })
  assert.equal(saved.status, 200)
  await api.close()
  api = await start(database)
  const listing = await api.read('/api/project/history')
  assert.deepEqual(listing.entries.map(row => [row.revision, row.actor]), [[1, 'user'], [0, 'baseline']])
  assert.equal((await api.read('/api/project/history/0')).nodes[0].format, undefined)
  const diff = await api.read('/api/project/history/0/diff?to=1')
  assert.ok(diff.changes.some(change => change.id === 'research-question' && change.fields.includes('format')))

  const request = { revision: 1, objectIds: ['research-question'] }
  const route = '/api/project/history/0/restore'
  const preview = await api.send(route, { ...request, preview: true }, 'POST')
  assert.equal(preview.status, 200)
  assert.equal((await preview.json()).changes.find(change => change.collection === 'nodes').diff
    .find(field => field.field === 'format').after.present, false)
  assert.equal((await api.read('/api/project')).revision, 1)

  const restored = await api.send(route, request, 'POST')
  assert.equal(restored.status, 200)
  const next = await restored.json()
  assert.deepEqual(next.nodes.find(node => node.id === 'research-question'), world.nodes[0])
  assert.deepEqual(next.positions.find(position => position.id === 'research-question'), world.positions[0])
  assert.equal(next.nodes.find(node => node.id === 'local-note').text, 'local draft')
  assert.equal(next.messages.at(-1).id, 'continue-discussion')
  assert.equal(next.revision, 2)
  assert.equal((await api.send(route, request, 'POST')).status, 409)

  const removed = await api.send(route, { revision: 2, objectIds: ['local-note'] }, 'POST')
  assert.equal(removed.status, 200)
  const latest = await removed.json()
  assert.equal(latest.nodes.some(node => node.id === 'local-note'), false)
  assert.equal(latest.relations.some(relation => relation.id === 'local-link'), false)
  assert.equal((await api.read('/api/project/history/3')).messages.at(-1).id, 'continue-discussion')
  assert.equal((await api.read('/api/project/history')).entries[0].actor, 'restore')
})

test('legacy database migrates without changing its contents and a portable project imports its own attachments', async t => {
  const path = await mkdtemp(join(tmpdir(), 'workbench-projects-'))
  const database = join(path, 'project.sqlite')
  const original = { schemaVersion: 1, id: 'original', title: '已有项目',
    nodes: [], positions: [], relations: [], messages: [] }
  const legacy = new DatabaseSync(database)
  legacy.exec('CREATE TABLE project (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL, document TEXT NOT NULL)')
  legacy.prepare('INSERT INTO project VALUES (1, 7, ?)').run(JSON.stringify(original))
  legacy.exec(`CREATE TABLE project_revision (project_id TEXT NOT NULL, revision INTEGER NOT NULL,
    created_at TEXT NOT NULL, actor TEXT NOT NULL, document TEXT NOT NULL, canvas TEXT, PRIMARY KEY (project_id, revision))`)
  legacy.prepare('INSERT INTO project_revision VALUES (?, 7, ?, ?, ?, NULL)')
    .run(original.id, '2026-12-06T10:00:00.000Z', 'user', JSON.stringify(original))
  legacy.close()

  let api = await start(database)
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(path)
  })
  assert.deepEqual(await api.read('/api/project'), { ...original, revision: 7 })
  assert.equal((await api.read('/api/project/history')).entries[0].actor, 'user')
  assert.equal((await api.read('/api/projects')).primaryId, 'original')
  const created = await api.send('/api/projects', { id: 'study', title: '新研究' }, 'POST')
  assert.equal(created.status, 201)
  const blob = await api.request('/api/assets', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '原始数据' })
  const { url } = await blob.json()
  const saved = await api.send('/api/project?projectId=study', { revision: 0, outline: { title: '研究主旨', text: '**可核验**' },
    nodes: [{ id: 'media', text: '实验数据', media: [{ type: 'file', name: '数据.txt', url }] }],
  })
  assert.equal(saved.status, 200)
  const copy = await api.read('/api/projects/study/export')
  const imported = await api.send('/api/projects', { id: 'replica', title: '异地留存', document: copy }, 'POST')
  assert.equal(imported.status, 201)
  const replica = await imported.json()
  assert.equal(replica.outline.text, '**可核验**')
  assert.notEqual(replica.nodes[0].media[0].url, url)
  assert.equal(await (await api.request(replica.nodes[0].media[0].url)).text(), '原始数据')
  assert.deepEqual(await api.read('/api/project'), { ...original, revision: 7 })
  assert.equal((await api.read('/api/project/history?projectId=replica')).entries.length, 1)

  await api.close()
  api = await start(database)
  const listing = await api.read('/api/projects')
  assert.deepEqual(new Set(listing.projects.map(project => project.id)), new Set(['original', 'study', 'replica']))
  const tool = await api.send('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'workbench_read', arguments: { projectId: 'replica', mode: 'outline' } },
  }, 'POST')
  assert.deepEqual((await tool.json()).result.structuredContent.outline, replica.outline)
})

test('partial research branches compare independently and merge selected additions and deletions with an overlap check', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const original = await api.read('/api/project')
  const route = '/api/projects/' + original.id + '/branches'
  const opened = await api.send(route, {
    revision: original.revision, id: 'scenario-a', title: '方案 A', objectIds: ['observation-space', 'constraints'],
  }, 'POST')
  assert.equal(opened.status, 201)
  const branch = await opened.json()
  assert.equal(branch.revision, 0)
  assert.deepEqual(new Set(branch.nodes.map(node => node.id)),
    new Set(['observation-space', 'constraints', 'observation-template', 'observation-source']))
  const branches = await api.read(route)
  assert.equal(branches.branches[0].baseRevision, original.revision)
  const updated = await api.send('/api/project?projectId=scenario-a', {
    revision: 0, nodes: [
      { id: 'observation-template', text: '备选观察方案' },
      { id: 'branch-added', text: '新的案例', parentId: 'observation-space' },
    ], removeNodes: ['constraints'],
  })
  assert.equal(updated.status, 200)
  const independent = await api.send('/api/project', { revision: 0, nodes: [{ id: 'prototype-ir', text: '原项目同时更新' }] })
  assert.equal(independent.status, 200)
  const differences = await api.read('/api/project/history/0/diff?projectId=scenario-a')
  assert.ok(differences.changes.some(change => change.id === 'branch-added' && change.operation === 'add'))
  assert.ok(differences.changes.some(change => change.id === 'constraints' && change.operation === 'remove'))
  const merge = '/api/projects/scenario-a/merge'
  const request = { revision: 1, branchRevision: 1, objectIds: ['observation-template', 'branch-added', 'constraints'] }
  const preview = await api.send(merge, { ...request, preview: true }, 'POST')
  assert.equal(preview.status, 200)
  assert.ok((await preview.json()).changes.some(change => change.id === 'constraints-to-prototype' && change.operation === 'remove'))
  assert.equal((await api.read('/api/project')).revision, 1)
  const applied = await api.send(merge, request, 'POST')
  assert.equal(applied.status, 200)
  const after = await applied.json()
  assert.equal(after.nodes.find(node => node.id === 'prototype-ir').text, '原项目同时更新')
  assert.equal(after.nodes.find(node => node.id === 'observation-template').text, '备选观察方案')
  assert.equal(after.nodes.find(node => node.id === 'branch-added').text, '新的案例')
  assert.equal(after.nodes.some(node => node.id === 'constraints'), false)
  assert.equal(after.revision, 2)
  assert.equal((await api.read('/api/project/history')).entries[0].actor, 'merge')
  assert.deepEqual((await (await api.send(merge, { ...request, revision: 2, preview: true }, 'POST')).json()).changes, [])

  assert.equal((await api.send(route, {
    revision: 2, id: 'scenario-b', title: '方案 B', objectIds: ['observation-template'],
  }, 'POST')).status, 201)
  assert.equal((await api.send('/api/project?projectId=scenario-b', {
    revision: 0, nodes: [{ id: 'observation-template', text: '方案 B 改写' }],
  })).status, 200)
  assert.equal((await api.send('/api/project', {
    revision: 2, nodes: [{ id: 'observation-template', text: '原方案近期变化' }],
  })).status, 200)
  const conflict = await api.send('/api/projects/scenario-b/merge', {
    revision: 3, branchRevision: 1, objectIds: ['observation-template'], preview: true,
  }, 'POST')
  assert.equal(conflict.status, 409)
  assert.deepEqual((await conflict.json()).conflicts, [{ collection: 'nodes', id: 'observation-template' }])
  assert.equal((await api.read('/api/project')).revision, 3)
})

test('branch removal reports newly dependent original nodes and distinguishes an incomplete selection', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const projectPath = '/api/project'
  const branchId = 'remove-node-structure'
  const mergePath = `/api/projects/${branchId}/merge`
  const initial = await api.read(projectPath)
  const seeded = await api.send(projectPath, { revision: initial.revision, nodes: [
    { id: 'remove-space', text: '待删除空间' }, { id: 'known-child', text: '已有子节点', parentId: 'remove-space' },
    { id: 'reparented-child', text: '原在根空间的节点' }, { id: 'remove-canonical', text: '待删除原对象' },
  ] })
  const basis = await seeded.json()
  assert.equal(seeded.status, 200, basis.error)
  const created = await api.send(`/api/projects/${basis.id}/branches`, {
    revision: basis.revision, id: branchId, title: '去除结构候选', objectIds: ['remove-space', 'remove-canonical'],
  }, 'POST')
  assert.equal(created.status, 201, await created.text())
  const objectIds = ['remove-space', 'known-child', 'remove-canonical']
  const removed = await api.send(`${projectPath}?projectId=${branchId}`, { revision: 0, removeNodes: objectIds })
  const branch = await removed.json()
  assert.equal(removed.status, 200, branch.error)

  const incomplete = await api.send(mergePath, {
    revision: basis.revision, branchRevision: branch.revision, objectIds: ['remove-space'], preview: true,
  }, 'POST')
  assert.equal(incomplete.status, 400)
  assert.match((await incomplete.json()).error, /上级 remove-space 缺失/)

  const newDependencies = await api.send(projectPath, { revision: basis.revision, nodes: [
    { id: 'reparented-child', parentId: 'remove-space' },
    { id: 'new-child', text: '分叉后添加的子节点', parentId: 'remove-space' },
    { id: 'new-reference', sourceId: 'remove-canonical' },
  ] })
  const withDependencies = await newDependencies.json()
  assert.equal(newDependencies.status, 200, withDependencies.error)
  const request = { revision: withDependencies.revision, branchRevision: branch.revision, objectIds }
  for (const options of [{ preview: true }, {}]) {
    const response = await api.send(mergePath, { ...request, ...options }, 'POST')
    assert.equal(response.status, 409)
    const conflict = await response.json()
    assert.deepEqual(conflict.conflicts, ['reparented-child', 'new-child', 'new-reference'].map(id => ({ collection: 'nodes', id })))
    assert.equal(conflict.revision, withDependencies.revision)
    assert.deepEqual(await api.read(projectPath), withDependencies)
  }

  const detached = await api.send(projectPath, { revision: withDependencies.revision,
    nodes: [{ id: 'new-child', parentId: null }, { id: 'reparented-child', parentId: null }], removeNodes: ['new-reference'] })
  const resolved = await detached.json()
  assert.equal(detached.status, 200, resolved.error)
  const applied = await api.send(mergePath, { ...request, revision: resolved.revision }, 'POST')
  const result = await applied.json()
  assert.equal(applied.status, 200, result.error)
  assert.ok(result.nodes.every(node => !objectIds.includes(node.id)))
  assert.equal(result.nodes.find(node => node.id === 'new-child').parentId, null)
  assert.equal(result.nodes.find(node => node.id === 'reparented-child').parentId, null)
})

test('selective branch merge preserves independent layout, content and relation edits', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const projectPath = '/api/project'
  const branchId = 'independent-edits'
  const branchPath = `${projectPath}?projectId=${branchId}`
  const mergePath = `/api/projects/${branchId}/merge`
  const candidateDefinition = { ...defaultExperiment, steps: 12 }
  const recorded = captureExperiment(defaultExperiment, { stimulus: 0.5 })

  async function patch(path, fields) {
    const { revision } = await api.read(path)
    const response = await api.send(path, { revision, ...fields })
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result
  }

  const base = await patch(projectPath, {
    nodes: [
      { id: 'study-model', kind: 'experiment', text: '研究模型', experiment: defaultExperiment },
      { id: 'study-summary', text: '研究记录' },
      { id: 'study-record', kind: 'evidence', text: '研究记录证据', experimentRun: recorded,
        sources: [{ id: 'experiment', label: '研究模型', objectId: 'study-model' }] },
    ],
    positions: [{ id: 'study-model', x: 50, y: 100 }, { id: 'study-summary', x: 120, y: 320 }],
    relations: [{ id: 'study-connection', from: 'study-model', to: 'study-summary', label: '研究记录' }],
  })
  const forked = await api.send(`/api/projects/${base.id}/branches`, {
    revision: base.revision, id: branchId, title: '并行修改方案', objectIds: ['study-model', 'study-summary'],
  }, 'POST')
  assert.equal(forked.status, 201, await forked.text())
  const branch = await patch(branchPath, {
    nodes: [{ id: 'study-model', experiment: candidateDefinition }],
    positions: [{ id: 'study-summary', x: 440 }],
    relations: [{ id: 'study-connection', label: '结果依据', direction: 'both' }],
  })
  const original = await patch(projectPath, {
    nodes: [{ id: 'study-model', text: '原项目补充模型说明' }, { id: 'study-summary', text: '原项目补充记录' }],
    positions: [{ id: 'study-model', x: 180 }, { id: 'study-summary', y: 420 }],
    relations: [{ id: 'study-connection', line: 'dash', direction: 'both' }],
  })
  const comparison = await api.read(`/api/projects/${branchId}/comparison`)
  const changes = rows => Object.fromEntries(rows.map(({ collection, id, fields }) => [`${collection}:${id}`, fields]))
  assert.deepEqual(changes(comparison.changes), {
    'nodes:study-model': ['experiment'], 'positions:study-summary': ['x'], 'relations:study-connection': ['label'],
  })
  const selection = { revision: comparison.original.revision, branchRevision: comparison.branchRevision,
    objectIds: ['study-model', 'study-summary'], relationIds: ['study-connection'] }
  const preview = await api.send(mergePath, { ...selection, preview: true }, 'POST')
  const plan = await preview.json()
  assert.equal(preview.status, 200, plan.error)
  assert.deepEqual(changes(plan.changes), {
    'nodes:study-model': ['experiment'], 'positions:study-summary': ['x'], 'relations:study-connection': ['label'],
  })
  assert.deepEqual(await api.read(projectPath), original)

  const response = await api.send(mergePath, selection, 'POST')
  const merged = await response.json()
  assert.equal(response.status, 200, merged.error)
  const node = id => merged.nodes.find(node => node.id === id)
  const position = id => merged.positions.find(position => position.id === id)
  assert.equal(merged.revision, original.revision + 1)
  assert.equal(node('study-model').text, '原项目补充模型说明')
  assert.deepEqual(node('study-model').experiment, candidateDefinition)
  assert.equal(node('study-summary').text, '原项目补充记录')
  assert.deepEqual(node('study-record').experimentRun, recorded)
  assert.equal(position('study-model').x, 180)
  assert.deepEqual([position('study-summary').x, position('study-summary').y], [440, 420])
  assert.deepEqual(merged.relations.find(row => row.id === 'study-connection'), {
    id: 'study-connection', from: 'study-model', to: 'study-summary', label: '结果依据', direction: 'both', line: 'dash',
  })
  assert.deepEqual(await api.read(branchPath), branch)

  const repeated = await api.send(mergePath, { ...selection, revision: merged.revision, preview: true }, 'POST')
  assert.equal(repeated.status, 200)
  assert.deepEqual((await repeated.json()).changes, [])

  const branchDirection = await patch(branchPath, { relations: [{ id: 'study-connection', direction: 'none' }] })
  const directionResponse = await api.send(mergePath, {
    revision: merged.revision, branchRevision: branchDirection.revision, relationIds: ['study-connection'],
  }, 'POST')
  const directionMerged = await directionResponse.json()
  assert.equal(directionResponse.status, 200, directionMerged.error)
  assert.deepEqual(directionMerged.relations.find(row => row.id === 'study-connection'), {
    id: 'study-connection', from: 'study-model', to: 'study-summary', label: '结果依据', direction: 'none', line: 'dash',
  })

  const removalId = 'summary-removal'
  const removal = await api.send(`/api/projects/${directionMerged.id}/branches`, {
    revision: directionMerged.revision, id: removalId, title: '删除记录方案', objectIds: ['study-summary'],
  }, 'POST')
  assert.equal(removal.status, 201, await removal.text())
  const withoutSummary = await patch(`${projectPath}?projectId=${removalId}`, { removeNodes: ['study-summary'] })
  const withRevisedConnection = await patch(projectPath, { relations: [{ id: 'study-connection', label: '新近核对的关系' }] })
  const conflict = await api.send(`/api/projects/${removalId}/merge`, {
    revision: withRevisedConnection.revision, branchRevision: withoutSummary.revision,
    objectIds: ['study-summary'], preview: true,
  }, 'POST')
  assert.equal(conflict.status, 409)
  assert.deepEqual((await conflict.json()).conflicts, [{ collection: 'relations', id: 'study-connection' }])
  assert.deepEqual(await api.read(projectPath), withRevisedConnection)
})

test('a branch can merge its next accepted fields after restart while other evidence remains pending', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-branch-iterations-'))
  const database = join(directory, 'project.sqlite')
  let api = await start(database)
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(directory)
  })
  const branchId = 'iterated-study'
  const projectPath = '/api/project'
  const branchPath = `${projectPath}?projectId=${branchId}`
  const comparisonPath = `/api/projects/${branchId}/comparison`
  const mergePath = `/api/projects/${branchId}/merge`
  const modelId = 'study-model'
  const evidenceId = 'first-run-evidence'
  const noteId = 'iteration-note'
  const groupId = 'iteration-group'
  const relationId = 'iteration-relation'
  const modelAt = steps => ({ ...defaultExperiment, steps })
  const run = captureExperiment(modelAt(12), { stimulus: 0.5 })

  async function patch(path, fields) {
    const { revision } = await api.read(path)
    const response = await api.send(path, { revision, ...fields })
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result
  }
  async function selection(chosen) {
    const comparison = await api.read(comparisonPath)
    return { revision: comparison.original.revision, branchRevision: comparison.branchRevision, ...chosen }
  }

  const baseline = await patch(projectPath, { nodes: [{ id: modelId, text: '比较模型', kind: 'experiment', experiment: defaultExperiment }] })
  const fork = await api.send(`/api/projects/${baseline.id}/branches`, {
    revision: baseline.revision, id: branchId, title: '可继续比较的方案', objectIds: [modelId],
  }, 'POST')
  assert.equal(fork.status, 201, await fork.text())
  await patch(branchPath, {
    nodes: [{ id: modelId, experiment: modelAt(12) }, { id: noteId, text: '第一轮注释' },
      { id: evidenceId, text: '第一轮原始记录', kind: 'evidence', experimentRun: run,
        sources: [{ id: 'experiment', objectId: modelId, label: '比较模型' }] }],
    groups: [{ id: groupId, name: '第一轮编组' }],
    positions: [{ id: noteId, groups: [groupId], x: 150 }],
    relations: [{ id: relationId, from: modelId, to: noteId, label: '第一轮验证' }],
  })
  const chosen = { objectIds: [modelId, noteId], groupIds: [groupId], relationIds: [relationId] }
  const firstSelection = await selection(chosen)
  const first = await api.send(mergePath, firstSelection, 'POST')
  const adopted = await first.json()
  assert.equal(first.status, 200, adopted.error)
  assert.equal(adopted.nodes.find(node => node.id === modelId).experiment.steps, 12)
  const left = await api.read(comparisonPath)
  assert.ok(left.changes.some(row => row.id === evidenceId && row.operation === 'add'))
  assert.ok(left.changes.every(row => row.id === evidenceId))

  await api.close()
  api = await start(database)
  const originalEdit = await patch(projectPath, {
    nodes: [{ id: modelId, text: '原项目补充过程' }],
    positions: [{ id: noteId, y: 300 }],
    groups: [{ id: groupId, collapsed: true }],
    relations: [{ id: relationId, line: 'dash' }],
  })
  const candidate = await patch(branchPath, {
    nodes: [{ id: modelId, experiment: modelAt(18) }, { id: noteId, text: '第二轮注释' }],
    positions: [{ id: noteId, x: 200 }],
    groups: [{ id: groupId, name: '第二轮编组' }],
    relations: [{ id: relationId, label: '第二轮验证' }],
  })
  const comparison = await api.read(comparisonPath)
  const pendingModel = comparison.changes.find(row => row.id === modelId)
  assert.deepEqual(pendingModel.fields, ['experiment'])
  assert.equal(JSON.parse(pendingModel.diff[0].before.value).steps, 12)
  assert.equal(JSON.parse(pendingModel.diff[0].after.value).steps, 18)
  assert.equal(comparison.changes.find(row => row.id === noteId).operation, 'update')
  const secondSelection = { revision: comparison.original.revision, branchRevision: comparison.branchRevision, ...chosen }
  assert.equal((await api.send(mergePath, { ...secondSelection, branchRevision: firstSelection.branchRevision }, 'POST')).status, 409)
  const preview = await api.send(mergePath, { ...secondSelection, preview: true }, 'POST')
  const plan = await preview.json()
  assert.equal(preview.status, 200, plan.error)
  assert.deepEqual(new Set(plan.changes.map(row => row.id)), new Set([modelId, noteId, groupId, relationId]))
  assert.deepEqual(await api.read(projectPath), originalEdit)

  const response = await api.send(mergePath, secondSelection, 'POST')
  const second = await response.json()
  assert.equal(response.status, 200, second.error)
  assert.equal(second.nodes.find(node => node.id === modelId).experiment.steps, 18)
  assert.equal(second.nodes.find(node => node.id === modelId).text, '原项目补充过程')
  assert.equal(second.nodes.find(node => node.id === noteId).text, '第二轮注释')
  const placement = second.positions.find(row => row.id === noteId)
  assert.deepEqual([placement.x, placement.y, placement.groups], [200, 300, [groupId]])
  assert.deepEqual(second.groups.find(row => row.id === groupId), { id: groupId, scope: null, name: '第二轮编组', collapsed: true })
  assert.deepEqual(second.relations.find(row => row.id === relationId), {
    id: relationId, from: modelId, to: noteId, label: '第二轮验证', line: 'dash',
  })
  assert.ok(!second.nodes.some(node => node.id === evidenceId))
  assert.deepEqual(await api.read(branchPath), candidate)

  await patch(projectPath, { nodes: [{ id: modelId, experiment: modelAt(20) }] })
  await patch(branchPath, { nodes: [{ id: modelId, experiment: modelAt(22) }], removeNodes: [noteId] })
  const divergent = await api.read(comparisonPath)
  const proposed = divergent.changes.find(row => row.id === modelId)
  assert.equal(JSON.parse(proposed.diff[0].before.value).steps, 18)
  assert.equal(JSON.parse(proposed.diff[0].after.value).steps, 22)
  const conflict = await api.send(mergePath, { ...await selection({ objectIds: [modelId, noteId] }), preview: true }, 'POST')
  assert.equal(conflict.status, 409)
  assert.deepEqual((await conflict.json()).conflicts, [{ collection: 'nodes', id: modelId }, { collection: 'positions', id: noteId }])

  const evidenceMerge = await api.send(mergePath, await selection({ objectIds: [evidenceId] }), 'POST')
  const withEvidence = await evidenceMerge.json()
  assert.equal(evidenceMerge.status, 200, withEvidence.error)
  assert.deepEqual(withEvidence.nodes.find(node => node.id === evidenceId).experimentRun, run)
  assert.equal(withEvidence.nodes.find(node => node.id === modelId).experiment.steps, 20)
  assert.ok((await api.read(comparisonPath)).changes.every(row => row.id !== evidenceId))
})

test('branch merge can adopt an experiment definition without its text, placement or evidence', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const originalPath = '/api/project'
  const branchId = 'reviewed-experiment-plan'
  const branchPath = `${originalPath}?projectId=${branchId}`
  const mergePath = `/api/projects/${branchId}/merge`
  const comparisonPath = `/api/projects/${branchId}/comparison`
  const id = 'study:inhibition'
  const evidenceId = 'controlled-run'
  const experiment = { ...defaultExperiment, steps: 18 }
  const run = captureExperiment(experiment, { stimulus: 0.5 })

  async function patch(path, delta) {
    const { revision } = await api.read(path)
    const response = await api.send(path, { revision, ...delta })
    const project = await response.json()
    assert.equal(response.status, 200, project.error)
    return project
  }

  const baseline = await patch(originalPath, {
    nodes: [{ id, kind: 'experiment', text: '基准模型', experiment: defaultExperiment }],
    positions: [{ id, x: 100, y: 100 }],
  })
  const fork = await api.send(`/api/projects/${baseline.id}/branches`, {
    revision: baseline.revision, id: branchId, title: '受控对照', objectIds: [id],
  }, 'POST')
  assert.equal(fork.status, 201, await fork.text())
  const candidate = await patch(branchPath, {
    nodes: [{ id, text: '分支草稿', experiment },
      { id: evidenceId, kind: 'evidence', text: '受控实验记录', experimentRun: run,
        sources: [{ id: 'experiment', objectId: id, label: '基准模型' }] }],
    positions: [{ id, x: 240, y: 180 }],
  })
  const original = await patch(originalPath, {
    nodes: [{ id, text: '原项目已核对的正文' }], positions: [{ id, x: 120 }],
  })
  const exact = (...selectedChanges) => ({ revision: original.revision, branchRevision: candidate.revision, selectedChanges })
  const post = input => api.send(mergePath, input, 'POST')
  const nodeSelection = { collection: 'nodes', id, fields: ['experiment'] }
  const coordinates = { collection: 'positions', id, fields: ['y'] }
  const legacy = await post({ revision: original.revision, branchRevision: candidate.revision, objectIds: [id], preview: true })
  assert.equal(legacy.status, 409)
  assert.deepEqual((await legacy.json()).conflicts, [{ collection: 'nodes', id }, { collection: 'positions', id }])

  for (const selectedChanges of [
    [{ ...nodeSelection, fields: ['__proto__'] }],
    [{ ...nodeSelection, fields: ['kind'] }],
    [nodeSelection, nodeSelection],
    [{ collection: 'nodes', id: evidenceId, fields: ['experimentRun'] }],
  ]) {
    const invalid = await post(exact(...selectedChanges))
    assert.equal(invalid.status, 400, await invalid.text())
  }

  const selected = exact(nodeSelection, coordinates)
  const preview = await post({ ...selected, preview: true })
  const plan = await preview.json()
  assert.equal(preview.status, 200, plan.error)
  assert.deepEqual(plan.changes.map(({ collection, fields }) => [collection, fields]), [
    ['nodes', ['experiment']], ['positions', ['y']],
  ])
  assert.deepEqual(await api.read(originalPath), original)
  const response = await post(selected)
  const merged = await response.json()
  assert.equal(response.status, 200, merged.error)
  assert.deepEqual(merged.nodes.find(row => row.id === id).experiment, experiment)
  assert.equal(merged.nodes.find(row => row.id === id).text, '原项目已核对的正文')
  assert.deepEqual(merged.positions.filter(row => row.id === id).map(row => [row.x, row.y]), [[120, 180]])
  assert.equal(merged.nodes.some(row => row.id === evidenceId), false)
  assert.deepEqual(await api.read(branchPath), candidate)
  assert.equal((await post(selected)).status, 409)

  const remaining = await api.read(comparisonPath)
  assert.deepEqual(remaining.changes.filter(row => row.id === id).map(({ collection, fields }) => [collection, fields]), [
    ['nodes', ['text']], ['positions', ['x']],
  ])
  const includeEvidence = await post({ revision: merged.revision, branchRevision: candidate.revision,
    selectedChanges: [{ collection: 'positions', id: evidenceId }] })
  const recorded = await includeEvidence.json()
  assert.equal(includeEvidence.status, 200, recorded.error)
  assert.deepEqual(recorded.nodes.find(row => row.id === evidenceId).experimentRun, run)
  assert.ok(recorded.positions.some(row => row.id === evidenceId))
  assert.ok((await api.read(comparisonPath)).changes.every(row => row.id === id))
})

test('branch comparison reads current linked runs and supports a versioned evidence-only merge', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const originalPath = '/api/project'
  const branchId = 'shorter-experiment'
  const branchPath = '/api/project?projectId=' + branchId
  const comparisonPath = '/api/projects/' + branchId + '/comparison'
  const mergePath = '/api/projects/' + branchId + '/merge'
  const experimentId = 'shared-experiment'
  const title = '刺激响应方案'
  const candidateDefinition = { ...defaultExperiment, steps: 12 }

  async function patch(path, fields) {
    const { revision } = await api.read(path)
    const response = await api.send(path, { revision, ...fields })
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result
  }
  function evidence(id, experiment, run) {
    return { id, text: id, kind: 'evidence', experimentRun: run,
      sources: [{ id: 'experiment', label: title, objectId: experiment }] }
  }

  const beforeFork = await patch(originalPath, { nodes: [
    { id: experimentId, text: title, kind: 'experiment', experiment: defaultExperiment },
    { id: 'unrelated-experiment', text: '另一项采用相同定义的实验', kind: 'experiment', experiment: defaultExperiment },
  ] })
  const fork = await api.send('/api/projects/' + beforeFork.id + '/branches', {
    revision: beforeFork.revision, id: branchId, title: '缩短运行步数', objectIds: [experimentId],
  }, 'POST')
  assert.equal(fork.status, 201, await fork.text())

  const originalRun = captureExperiment(defaultExperiment, { stimulus: 0.5 })
  const candidateRun = captureExperiment(candidateDefinition, { stimulus: 1.5 })
  const otherCandidateRun = captureExperiment(candidateDefinition, { stimulus: 2 })
  const original = await patch(originalPath, { nodes: [evidence('original-run', experimentId, originalRun),
    evidence('unrelated-run', 'unrelated-experiment', originalRun)] })
  const branch = await patch(branchPath, {
    nodes: [{ id: experimentId, experiment: candidateDefinition }, evidence('candidate-run', experimentId, candidateRun),
      evidence('unselected-run', experimentId, otherCandidateRun)],
  })

  const response = await api.request(comparisonPath)
  const comparison = await response.json()
  assert.equal(response.status, 200, comparison.error)
  assert.equal(comparison.baseRevision, beforeFork.revision)
  assert.equal(comparison.branchRevision, branch.revision)
  assert.deepEqual(comparison.original, { id: original.id, title: original.title, revision: original.revision })
  assert.deepEqual(comparison.branch, { id: branch.id, title: branch.title, revision: branch.revision })
  assert.ok(comparison.changes.some(change => change.id === experimentId && change.fields.includes('experiment')))
  assert.ok(comparison.changes.some(change => change.id === 'candidate-run' && change.operation === 'add'))
  const [experiment] = comparison.experiments
  assert.equal(comparison.experiments.length, 1)
  assert.equal(experiment.id, experimentId)
  assert.equal(experiment.title, title)
  assert.equal(experiment.shared, true)
  assert.deepEqual(experiment.original.runs.map(run => run.id), ['original-run'])
  assert.deepEqual(new Set(experiment.branch.runs.map(run => run.id)), new Set(['candidate-run', 'unselected-run']))
  const [reference] = experiment.original.runs
  const alternative = experiment.branch.runs.find(run => run.id === 'candidate-run')
  assert.notEqual(reference.definitionDigest, alternative.definitionDigest)
  assert.notEqual(reference.inputDigest, alternative.inputDigest)
  for (const [summary, run] of [[reference, originalRun], [alternative, candidateRun]]) {
    assert.equal(summary.steps, run.definition.steps)
    assert.equal(summary.parameters.find(parameter => parameter.id === 'stimulus').value, run.inputs.stimulus)
    assert.equal(summary.outputs.find(output => output.id === 'activation').value, run.series[0].values.at(-1))
  }
  const tools = await api.send('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'workbench_read', arguments: { mode: 'comparison', projectId: branchId } },
  }, 'POST')
  const { result } = await tools.json()
  assert.equal(tools.status, 200)
  assert.equal(result.isError, false, result.structuredContent.error)
  const mcp = result.structuredContent
  assert.deepEqual(mcp.original, comparison.original)
  assert.equal(mcp.branchRevision, comparison.branchRevision)
  assert.equal(mcp.baseRevision, comparison.baseRevision)
  assert.equal(mcp.experiments[0].id, experimentId)
  assert.deepEqual(mcp.experiments[0].branch.runs.find(run => run.id === 'candidate-run').outputs, alternative.outputs)

  const wrongMethod = await api.send(comparisonPath, {}, 'POST')
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('Allow'), 'GET')
  assert.equal((await api.request(comparisonPath + '?runOffset=-1')).status, 400)
  const page = await api.read(comparisonPath + `?experimentId=${experimentId}&runOffset=1`)
  assert.deepEqual(page.experiments[0].original.runs, [])
  assert.deepEqual(page.experiments[0].branch.runs, experiment.branch.runs.slice(1))
  assert.deepEqual(await api.read(originalPath), original)
  assert.deepEqual(await api.read(branchPath), branch)

  await patch(originalPath, { nodes: [{ id: 'unrelated-run', text: '原项目继续整理另一项实验' }] })
  const selected = { revision: comparison.original.revision, branchRevision: comparison.branchRevision,
    objectIds: ['candidate-run'] }
  assert.equal((await api.send(mergePath, selected, 'POST')).status, 409)
  const latest = await api.read(comparisonPath)
  assert.equal(latest.original.revision, comparison.original.revision + 1)
  const request = { ...selected, revision: latest.original.revision, branchRevision: latest.branchRevision }
  assert.equal((await api.send(mergePath, { ...request, branchRevision: 0 }, 'POST')).status, 409)
  const preview = await api.send(mergePath, { ...request, preview: true }, 'POST')
  assert.equal(preview.status, 200)
  assert.deepEqual((await preview.json()).changes.filter(change => change.collection === 'nodes').map(change => change.id), ['candidate-run'])
  const merged = await api.send(mergePath, request, 'POST')
  const mergedWorld = await merged.json()
  assert.equal(merged.status, 200, mergedWorld.error)
  const node = id => mergedWorld.nodes.find(node => node.id === id)
  assert.equal(mergedWorld.revision, latest.original.revision + 1)
  assert.deepEqual(node(experimentId).experiment, defaultExperiment)
  assert.deepEqual(node('original-run').experimentRun, originalRun)
  assert.deepEqual(node('candidate-run').experimentRun, candidateRun)
  assert.equal(node('unrelated-run').text, '原项目继续整理另一项实验')
  assert.equal(node('unselected-run'), undefined)
  assert.deepEqual(await api.read(branchPath), branch)
})

test('an experiment created in a branch becomes a shared comparison and rerun after adoption', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-adopted-experiment-'))
  const database = join(directory, 'project.sqlite')
  let api = await start(database)
  t.after(async () => {
    await api.close()
    await unlink(database)
    await rmdir(directory)
  })
  const originalPath = '/api/project'
  const branchId = 'branch-created-experiment'
  const branchPath = `${originalPath}?projectId=${branchId}`
  const comparisonPath = `/api/projects/${branchId}/comparison`
  const mergePath = `/api/projects/${branchId}/merge`
  const model = 'new-model'
  const collision = 'independently-created-model'
  const currentDefinition = { ...defaultExperiment, states: defaultExperiment.states.map(state => ({ ...state, initial: 2 })) }
  const evidence = (id, modelId, run) => ({ id, kind: 'evidence', text: id, experimentRun: run,
    sources: [{ id: 'experiment', label: '模型', objectId: modelId }] })
  const modelNode = (id, definition = defaultExperiment) => ({ id, text: id, kind: 'experiment', experiment: definition })
  async function patch(path, delta) {
    const { revision } = await api.read(path)
    const response = await api.send(path, { revision, ...delta })
    const data = await response.json()
    assert.equal(response.status, 200, data.error)
    return data
  }
  async function merge(ids) {
    const { original, branchRevision } = await api.read(comparisonPath)
    const response = await api.send(mergePath, { revision: original.revision, branchRevision,
      selectedChanges: ids.map(id => ({ collection: 'nodes', id })) }, 'POST')
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result
  }
  const initial = await patch(originalPath, { nodes: [{ id: 'study-question', text: '研究区的已有问题', kind: 'question' }] })
  const response = await api.send(`/api/projects/${initial.id}/branches`, {
    revision: initial.revision, id: branchId, title: '分支实验', objectIds: ['study-question'],
  }, 'POST')
  assert.equal(response.status, 201, await response.text())
  const initialRun = captureExperiment(defaultExperiment, { stimulus: 0.5 })
  await patch(branchPath, { nodes: [modelNode(model), modelNode(collision, currentDefinition), evidence('branch-run', model, initialRun)] })
  await patch(originalPath, { nodes: [modelNode(collision), evidence('unrelated-run', collision, initialRun)] })
  const branchOnly = await api.read(comparisonPath)
  assert.equal(branchOnly.experiments.find(row => row.id === model).shared, false)
  assert.equal(branchOnly.experiments.find(row => row.id === collision).original.runCount, 0)
  const adopted = await merge([model, 'branch-run'])
  assert.deepEqual(adopted.nodes.find(row => row.id === model).experiment, defaultExperiment)
  assert.deepEqual(adopted.nodes.find(row => row.id === 'branch-run').experimentRun, initialRun)

  await api.close()
  api = await start(database)
  const referenceRun = captureExperiment(defaultExperiment, { stimulus: 1.5 })
  const original = await patch(originalPath, { nodes: [evidence('original-follow-up', model, referenceRun)] })
  const branch = await patch(branchPath, { nodes: [modelNode(model, currentDefinition)] })
  const afterAdoption = await api.read(comparisonPath)
  const shared = afterAdoption.experiments.find(row => row.id === model)
  assert.equal(shared.shared, true)
  assert.equal(shared.original.exists, true)
  assert.deepEqual(new Set(shared.original.runs.map(record => record.id)), new Set(['branch-run', 'original-follow-up']))
  assert.equal(afterAdoption.experiments.find(row => row.id === collision).original.runCount, 0)
  const nextPage = await api.read(`${comparisonPath}?experimentId=${model}`)
  assert.deepEqual(nextPage.experiments, [shared])
  assert.deepEqual(nextPage.changes, [])
  const mcpResponse = await api.send('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'workbench_read', arguments: { mode: 'comparison', projectId: branchId, experimentId: model } },
  }, 'POST')
  const { result: mcp } = await mcpResponse.json()
  assert.equal(mcpResponse.status, 200)
  assert.equal(mcp.isError, false, mcp.structuredContent.error)
  assert.deepEqual(mcp.structuredContent.experiments[0].original.runs.map(record => record.id),
    shared.original.runs.map(record => record.id))

  const result = rerunExperiment(referenceRun, currentDefinition)
  const run = captureExperiment(currentDefinition, result.input)
  assert.deepEqual(run.inputs, referenceRun.inputs)
  assert.notDeepEqual(run.series, referenceRun.series)
  const draft = rerunEvidencePatch(branch, afterAdoption.branch, model, run, { projectId: original.id,
    projectTitle: original.title, revision: original.revision, evidenceId: 'original-follow-up', recordedAt: referenceRun.recordedAt })
  await patch(branchPath, draft)
  const saved = await merge([draft.nodes[0].id])
  assert.deepEqual(saved.nodes.find(row => row.id === model).experiment, defaultExperiment)
  assert.deepEqual(saved.nodes.find(row => row.id === draft.nodes[0].id).experimentRun, run)

  await patch(originalPath, { removeNodes: [model] })
  const archived = (await api.read(`${comparisonPath}?experimentId=${model}`)).experiments[0]
  assert.equal(archived.original.exists, false)
  assert.deepEqual(new Set(archived.original.runs.map(record => record.id)), new Set(['branch-run', 'original-follow-up', draft.nodes[0].id]))
})

test('the selected delayed-credit branch records expose earlier differences hidden by equal final outputs', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const definition = readExperimentFile(await readFile(new URL('../examples/delayed-credit.experiment.json', import.meta.url), 'utf8'))
  const model = 'delayed-credit-study'
  const branchId = 'delayed-credit-matched'
  const prefix = ['advance', 'advance', 'advance', 'distractor', 'advance', 'advance']
  const actions = ids => ids.map(id => ({ type: 'action', id }))
  const timing = captureExperiment(definition, actions([...prefix, 'timing', 'missing']))
  const matched = captureExperiment(definition, actions([...prefix, 'matched', 'missing']))
  const evidence = (id, run) => ({ id, kind: 'evidence', text: id, experimentRun: run,
    sources: [{ id: 'experiment', objectId: model, label: '延迟反馈归因' }] })

  const originalPath = '/api/project'
  const branchPath = `${originalPath}?projectId=${branchId}`
  async function patch(path, fields) {
    const { revision } = await api.read(path)
    const response = await api.send(path, { revision, ...fields })
    const result = await response.json()
    assert.equal(response.status, 200, result.error)
    return result
  }
  const original = await patch(originalPath, { nodes: [
    { id: model, kind: 'experiment', text: '延迟反馈归因', experiment: definition },
    evidence('timing-run', timing),
    evidence('unselected-control', captureExperiment(definition, actions(['advance']))),
  ] })
  const fork = await api.send(`/api/projects/${original.id}/branches`, { revision: original.revision,
    id: branchId, title: '匹配来源', objectIds: [model] }, 'POST')
  assert.equal(fork.status, 201, await fork.text())
  const branch = await patch(branchPath, { nodes: [evidence('matched-run', matched)] })
  const projection = await api.read(`/api/projects/${branchId}/comparison?experimentId=${model}`)
  const [group] = projection.experiments
  const left = group.original.runs.find(run => run.id === 'timing-run')
  const right = group.branch.runs.find(run => run.id === 'matched-run')
  assert.deepEqual(left.outputs, right.outputs)
  const load = (projectId, revision, record) => readExperimentArchive({ projectId, revision,
    evidenceId: record.id, recordedAt: record.recordedAt }, { request: api.request })

  await patch(branchPath, { nodes: [evidence('matched-run', captureExperiment(definition, actions(['mismatched'])))] })
  const [leftArchive, rightArchive] = await Promise.all([
    load(projection.original.id, projection.original.revision, left),
    load(projection.branch.id, projection.branchRevision, right),
  ])
  assert.deepEqual(leftArchive, timing)
  assert.deepEqual(rightArchive, matched)
  assert.equal(projection.branchRevision, branch.revision)
  const comparison = compareExperimentTraces(leftArchive, rightArchive)
  assert.equal(comparison.sameConditions, false)
  assert.equal(comparison.firstDifferentEvent, 7)
  assert.deepEqual(comparison.firstDifference, { index: 7, ids: ['credit'] })
  const frame = comparisonTraceSample(comparison, 7)
  const readCredit = items => items.find(output => output.id === 'credit').value
  assert.ok(readCredit(frame.left)[0] < readCredit(frame.left)[1])
  assert.equal(readCredit(frame.right)[1], 0)
  assert.deepEqual([...frame.changed], ['credit'])
  assert.equal(comparisonTraceSample(comparison, 8).changed.size, 0)

  const short = captureExperiment(definition, actions([...prefix, 'matched']))
  const shorter = compareExperimentTraces(leftArchive, short)
  assert.equal(shorter.samples, 9)
  assert.equal(shorter.sharedSamples, 8)
  assert.deepEqual(comparisonTraceSample(shorter, 8).right, [])
  assert.equal(compareExperimentTraces(leftArchive, captureExperiment(defaultExperiment)), null)
})

test('a selected experimental pair becomes undoable branch evidence and merges with its question relation', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const definition = readExperimentFile(await readFile(new URL('../examples/delayed-credit.experiment.json', import.meta.url), 'utf8'))
  const model = 'credit-model', question = 'credit-question', branchId = 'credit-counterfactual'
  const original = createSession(() => null, { request: api.request })
  const candidate = createSession(() => null, { request: api.request })
  await original.sync()
  await candidate.sync()
  const setup = await original.mutateCanvas(() => ({ nodes: [
    { id: model, kind: 'experiment', text: '延迟反馈归因', experiment: definition },
    { id: question, kind: 'question', text: '无身份标记的回报能否准确归因？' },
    { id: 'unrelated-model', kind: 'experiment', text: '另一项实验', experiment: definition },
  ] }))
  const evidence = (id, run, experiment = model) => ({ id, kind: 'evidence', text: id, experimentRun: run,
    sources: [{ id: 'experiment', objectId: experiment, label: experiment }] })
  const sequence = actions => captureExperiment(definition, actions.map(id => ({ type: 'action', id })))
  const prefix = ['advance', 'advance', 'advance', 'distractor', 'advance', 'advance']
  const left = sequence([...prefix, 'timing', 'missing'])
  const right = sequence([...prefix, 'matched', 'missing'])
  const initial = await original.mutateCanvas(() => ({ nodes: [evidence('timing-run', left),
    evidence('unrelated-run', left, 'unrelated-model')] }))
  const fork = await api.send(`/api/projects/${setup.id}/branches`, { revision: initial.revision,
    id: branchId, title: '匹配来源', objectIds: [model, question] }, 'POST')
  assert.equal(fork.status, 201, await fork.text())
  await candidate.switchProject(branchId)
  await candidate.mutateCanvas(() => ({ nodes: [evidence('matched-run', right), evidence('unselected-alternative', sequence(['missing']))] }))
  const comparisonPath = `/api/projects/${branchId}/comparison?experimentId=${model}`
  const stale = await api.read(comparisonPath)
  await original.mutateCanvas(() => ({ nodes: [{ id: 'unrelated-model', text: '原项目更新别处' }] }))
  const selection = { experimentId: model, originalEvidenceId: 'timing-run', branchEvidenceId: 'matched-run' }
  await assert.rejects(saveBranchExperimentComparison(candidate, stale, selection), error => error.status === 409)
  const comparison = await api.read(comparisonPath)
  await assert.rejects(saveBranchExperimentComparison(candidate, comparison, { ...selection, originalEvidenceId: 'unrelated-run' }),
    /找不到属于同一研究实验/)
  assert.equal((await api.send(`/api/project/history/canvas?projectId=${branchId}`, {
    clientId: crypto.randomUUID(), scope: null, patch: { revision: comparison.branchRevision, nodes: [{ id: 'forged', text: 'forged' }],
      branchExperimentComparison: { id: 'forged', originalRevision: comparison.original.revision, ...selection } },
  })).status, 400)
  assert.equal(candidate.read().world.revision, comparison.branchRevision)

  const id = await saveBranchExperimentComparison(candidate, comparison, selection)
  const stored = candidate.read().world.nodes.find(node => node.id === id)
  const references = stored.sources.map(source => source.experimentReference)
  assert.equal(stored.kind, 'evidence')
  assert.equal(stored.experimentRun, undefined)
  assert.deepEqual(references, [
    { projectId: setup.id, revision: comparison.original.revision, evidenceId: 'timing-run', recordedAt: left.recordedAt },
    { projectId: branchId, revision: comparison.branchRevision, evidenceId: 'matched-run', recordedAt: right.recordedAt },
  ])
  assert.match(stored.text, /模型实现相同。运行条件不同/)
  assert.match(stored.text, /首个可比输出差异出现在交互序号 7/)
  assert.match(stored.text, /最后一个共有样本的可比输出相同/)
  assert.match(stored.text, /[@]comparison-original-run/)
  assert.match(stored.text, /[@]comparison-branch-run/)
  assert.equal(questionAssessment(candidate.read().world, question).counterevidence.length, 0)
  await candidate.read().applyCanvasHistory('undo')
  assert.equal(candidate.read().world.nodes.some(node => node.id === id), false)
  await candidate.read().applyCanvasHistory('redo')
  assert.deepEqual(candidate.read().world.nodes.find(node => node.id === id), stored)

  const linked = await candidate.mutateCanvas(world => linkQuestionEvidence(world, id, question, 'contradicts'))
  const relationId = linked.relations.find(relation => relation.from === id && relation.to === question).id
  const mergeSelection = { revision: comparison.original.revision, branchRevision: linked.revision,
    objectIds: [id], relationIds: [relationId] }
  const mergePath = `/api/projects/${branchId}/merge`
  const preview = await api.send(mergePath, { ...mergeSelection, preview: true }, 'POST')
  assert.equal(preview.status, 200)
  assert.deepEqual((await preview.json()).changes.filter(change => change.collection === 'nodes').map(change => change.id), [id])
  const merge = await api.send(mergePath, mergeSelection, 'POST')
  const merged = await merge.json()
  assert.equal(merge.status, 200, merged.error)
  assert.deepEqual(merged.nodes.find(node => node.id === id), stored)
  assert.ok(merged.relations.some(relation => relation.id === relationId && relation.meaning === 'contradicts'))
  assert.equal(merged.nodes.some(node => ['matched-run', 'unselected-alternative'].includes(node.id)), false)
  assert.ok(questionAssessment(merged, question).counterevidence.some(link => link.sourceId === id))

  await original.sync()
  await original.mutateCanvas(() => ({ removeNodes: ['timing-run'] }))
  await candidate.mutateCanvas(() => ({ removeNodes: ['matched-run'] }))
  const archives = await Promise.all(references.map(reference => readExperimentArchive(reference, { request: api.request })))
  assert.deepEqual(archives, [left, right])
})
