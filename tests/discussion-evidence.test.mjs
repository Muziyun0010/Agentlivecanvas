import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { codexReadTransport } from '../src/management.mjs'
import { discussionEvidenceDraft } from '../src/project.mjs'
import { createSession } from '../src/session.mjs'

test('discussion evidence stores stable source IDs and excerpts across project writes and undo', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const session = createSession(() => null, { request: (path, options) => fetch(base + path, options) })
  await session.sync()

  const title = '观察讨论', threadId = 'evidence-thread', first = 'first-message', second = 'second-message'
  const text = '这里保存原话。\n包含 **Markdown** 和多个结论。'
  const longText = 'a'.repeat(3999) + '🐉' + '未截入的尾部'
  assert.equal(await session.save({ id: first, text, contextIds: [], threadId }, { id: threadId, title, contextIds: [] }), true)
  assert.equal(await session.save({ id: second, text: longText, contextIds: [], threadId }), true)
  const id = 'discussion-evidence'
  const saved = await session.mutateCanvas(world => ({ nodes: [{ id, ...discussionEvidenceDraft(world, [first, first, second]) }] }))
  const evidence = saved.nodes.find(node => node.id === id)
  assert.equal(evidence.kind, 'evidence')
  assert.equal(evidence.format, 'markdown')
  assert.match(evidence.text, /\[@discussion-1\][\s\S]+\[@discussion-2\]/)
  assert.deepEqual(evidence.sources.map(source => source.messageId), [first, second])
  assert.equal(evidence.sources[0].excerpt, text)
  assert.equal(evidence.sources[0].label, title + ' · 笔记 1')
  assert.equal(evidence.sources[1].excerpt, 'a'.repeat(3999))
  assert.equal(evidence.sources[1].excerpt.isWellFormed(), true)
  assert.ok(evidence.sources[1].reasoning)

  const later = await session.mutate(() => ({ removeMessages: [first] }))
  assert.throws(() => discussionEvidenceDraft(later, [first]), /已删除/)
  assert.deepEqual(later.nodes.find(node => node.id === id), evidence)
  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.nodes.some(node => node.id === id), false)
  assert.deepEqual(session.read().world.messages.map(message => message.id), later.messages.map(message => message.id))
  await session.read().applyCanvasHistory('redo')
  assert.deepEqual(session.read().world.nodes.find(node => node.id === id), evidence)
})

test('MCP locates durable discussion execution and a captured reply keeps its basis after deletion', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const base = `http://127.0.0.1:${server.address().port}`
  const session = createSession(() => null, { request: (path, options) => fetch(base + path, options) })
  await session.sync()
  const projectId = session.read().world.id
  const threadId = 'codex-topic', requestId = 'request', taskId = 'task-with-basis', scopeId = 'observation-space'
  const send = management => session.mutate(() => ({ management }))
  async function report(leaseId, phase) {
    const response = await fetch(base + '/api/management/worker-lease?projectId=' + projectId, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'progress', taskId, leaseId,
        participantId: 'worker:discussion-test', progress: { sequence: 1, phase, commands: 0, failedCommands: 0, tools: 1, files: [] } }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { recorded: true })
  }
  const phase = async messageId => {
    const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbench_read',
        arguments: { projectId, mode: 'discussion', threadId, messageId } } }) })
    const { result } = await response.json()
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent))
    return messageId ? result.structuredContent.message : result.structuredContent.messages.items
  }
  await send({ type: 'worker', id: 'demo-worker', name: 'Isolated worker', model: 'fixture',
    environment: codexReadTransport, capabilities: ['research'], dispatch: 'external' })
  await session.mutate(() => ({ thread: { id: threadId, title: '复核讨论', contextIds: [] },
    message: { id: requestId, text: '请复核当前依据。', contextIds: ['research-question'], threadId },
    management: { type: 'enqueue', id: taskId, requestMessageId: requestId, capability: 'research', scopeId } }))
  let run = (await phase())[0].codexRun
  assert.equal(run.status, 'queued')
  assert.equal(run.basisRevision, undefined)
  assert.equal(run.role, 'request')
  assert.equal(run.scopeId, scopeId)
  assert.equal(run.replyMessageId, undefined)
  assert.equal(run.lastTransition.action, 'enqueue')

  const leaseId = 'first-lease'
  await send({ type: 'start', id: taskId, workerId: 'demo-worker', leaseId })
  run = (await phase())[0].codexRun
  assert.equal(run.status, 'running')
  assert.equal(run.lastTransition.action, 'start')
  await report(leaseId, 'tool')
  assert.equal((await phase())[0].codexRun.lastPhase, undefined)
  await send({ type: 'pause', id: taskId, leaseId })
  run = (await phase())[0].codexRun
  assert.equal(run.status, 'paused')
  assert.equal(run.lastTransition.action, 'pause')
  assert.equal(run.lastPhase, 'tool')

  const nextLease = 'second-lease'
  const resumed = await send({ type: 'resume', id: taskId, executor: true, leaseId: nextLease })
  const basis = resumed.management.tasks[0].basisRevision
  await session.mutate(() => ({ nodes: [{ id: 'research-question', text: '复核期间修订了问题。' }] }))
  await report(nextLease, 'reply')
  const saved = await send({ type: 'complete', id: taskId, result: '这项结果已复核。', leaseId: nextLease })
  const [reply, original] = await phase()
  assert.equal(reply.codexRun.role, 'reply')
  assert.equal(reply.codexRun.requestMessageId, requestId)
  assert.equal(reply.codexRun.requestAvailable, true)
  assert.equal(original.codexRun.replyMessageId, taskId)
  assert.equal(reply.codexRun.lastTransition.action, 'complete')
  assert.equal(reply.codexRun.lastPhase, 'reply')
  assert.equal(reply.codexRun.basisRevision, basis)
  assert.equal(reply.contextRevision, saved.revision)
  assert.ok(reply.contextRevision > basis)
  assert.ok(reply.codexRun.basisChangedAtResult.revision > basis)
  assert.deepEqual(await phase(taskId), reply)

  const evidence = await session.mutateCanvas(world => ({ nodes: [{ id: 'run-evidence', ...discussionEvidenceDraft(world, [taskId]) }] }))
  const [source] = evidence.nodes.find(node => node.id === 'run-evidence').sources
  assert.equal(source.messageId, taskId)
  assert.match(source.label, /Codex 回帖/)
  assert.match(source.excerpt, /这项结果已复核/)
  assert.match(source.reasoning, new RegExp(`回帖记录于 r${saved.revision}.*执行依据 r${basis}.*${scopeId}.*${requestId}`))
  assert.match(source.reasoning, /回写时已记录依据/)

  await session.mutate(() => ({ removeMessages: [requestId] }))
  assert.equal((await phase())[0].codexRun.requestAvailable, false)
  const retained = await session.mutate(() => ({ removeMessages: [taskId],
    message: { id: 'ordinary-ai-note', sender: 'codex', threadId, text: '普通讨论笔记。', contextIds: [] } }))
  assert.deepEqual(retained.nodes.find(node => node.id === 'run-evidence').sources, [source])
  assert.equal((await phase())[0].codexRun, undefined)
})
