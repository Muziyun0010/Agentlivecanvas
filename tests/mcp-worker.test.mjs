import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createWorkbench, projectDocument } from '../server.mjs'
import { defaultExperiment } from '../src/experiment.mjs'
import { mcpWorkerTransport } from '../src/management.mjs'

test('MCP Worker leases require approval and expose only pinned research context and a pending writeback receipt', async t => {
  const id = 'mcp-worker-project'
  const server = createWorkbench({ database: ':memory:', seed: projectDocument({ id, title: 'MCP 研究' }),
    mcpAccess: { scope: 'canvas:access', authorize: () => true } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())

  async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, body: await response.json() }
  }
  const world = async () => (await request('/api/project')).body
  const patch = async fields => request('/api/project', { revision: (await world()).revision, ...fields }, 'PATCH')
  const update = async fields => {
    const result = await patch(fields)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  const management = command => update({ management: command })
  const mcp = async (method, params) => {
    const result = await request(`/mcp?projectId=${id}`, { jsonrpc: '2.0', id: 1, method, params })
    assert.equal(result.status, 200)
    return result.body.result
  }
  const taskId = 'research-1', workerId = 'shared-worker'
  const tool = async (action, fields = {}) => mcp('tools/call', { name: 'workbench_worker', arguments: { action, taskId, ...fields } })
  const run = async (action, fields) => {
    const result = await tool(action, fields)
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent))
    return result.structuredContent
  }
  const actor = 'codex'

  const { tools } = await mcp('tools/list', {})
  const workerTool = tools.find(tool => tool.name === 'workbench_worker')
  assert.deepEqual(workerTool.securitySchemes, [{ type: 'oauth2', scopes: ['canvas:access'] }])
  assert.deepEqual(workerTool.inputSchema.properties.projectId.enum, [id])
  await update({ nodes: [
    { id: 'included-model', kind: 'experiment', text: '任务中的实验', experiment: defaultExperiment },
    { id: 'outside-model', kind: 'experiment', text: '未授权的模型上下文', experiment: { ...defaultExperiment, steps: 100 } },
  ] })
  await management({ type: 'worker', id: workerId, name: '共享 Worker', model: 'fixture', environment: mcpWorkerTransport,
    capabilities: ['research'], dispatch: 'external' })
  const queued = await management({ type: 'enqueue', id: taskId, title: '核对任务中的实验', capability: 'research',
    contextIds: ['included-model'] })
  assert.equal((await tool('start', { workerId, revision: queued.revision, actor })).isError, true)
  const assignmentId = 'assignment-1'
  const assigned = await management({ type: 'assign', id: taskId, workerId, decisionId: assignmentId, reason: '以保存的实验为依据。' })
  const ordinary = await patch({ management: { type: 'start', id: taskId, workerId, assignmentId, leaseId: 'ordinary-lease' } })
  assert.ok(ordinary.status >= 400, '普通项目补丁不能领取 MCP Worker 执行权')
  const claiming = { workerId, revision: assigned.revision, actor }
  assert.equal((await tool('start', { ...claiming, projectId: 'another-project' })).structuredContent.code, 'project-scope-conflict')
  const contenders = await Promise.all([tool('start', claiming), tool('start', claiming)])
  assert.equal(contenders.filter(result => !result.isError).length, 1)
  const [first] = contenders.filter(result => !result.isError).map(result => result.structuredContent)
  assert.equal(first.status, 'running')

  const edited = await update({ nodes: [{ id: 'later-note', text: '领取后才写下的其他笔记' }] })
  const historical = await run('context', { leaseId: first.leaseId })
  assert.equal(historical.revision, edited.revision)
  assert.equal(historical.context.project.revision, first.basisRevision)
  assert.deepEqual(historical.writebackScope.experimentDefinitions, [{ objectId: 'included-model', definition: defaultExperiment }])
  assert.equal(JSON.stringify(historical).includes('outside-model'), false)
  assert.equal(JSON.stringify(historical).includes('later-note'), false)
  assert.deepEqual(Object.keys(historical).sort(), ['assignmentReason', 'context', 'expiresAt', 'projectId', 'revision', 'task', 'writebackScope'])
  assert.equal((await tool('renew', { leaseId: first.leaseId, actor })).isError, true)
  assert.ok((await run('renew', { leaseId: first.leaseId })).expiresAt >= first.expiresAt)
  const progress = { sequence: 1, phase: 'tool', commands: 0, failedCommands: 0, tools: 1, files: [] }
  assert.equal((await run('progress', { leaseId: first.leaseId, progress })).recorded, true)
  assert.equal((await run('progress', { leaseId: first.leaseId, progress })).recorded, false)
  assert.equal((await world()).revision, edited.revision)

  const pause = { leaseId: first.leaseId, revision: edited.revision, actor }
  assert.equal((await tool('pause', { ...pause, actor: 'gpt' })).isError, true)
  const paused = await run('pause', pause)
  assert.equal(paused.status, 'paused')
  assert.equal((await tool('context', { leaseId: first.leaseId })).isError, true)
  const resumed = await run('resume', { revision: paused.revision, actor })
  assert.notEqual(resumed.leaseId, first.leaseId)
  const completion = { leaseId: resumed.leaseId, revision: resumed.revision, actor, result: '已核对实验条件。' }
  assert.equal((await tool('complete', { ...completion, leaseId: first.leaseId })).isError, true)
  assert.equal((await tool('complete', { ...completion, writeback: { evidence: [{}] } })).structuredContent.code, 'worker-writeback-invalid')
  const draft = { evidence: [{ key: 'checked', title: '待确认的实验依据', text: '此记录基于已分配实验。', contextIds: ['included-model'] }] }
  const completed = await run('complete', { ...completion, writeback: draft })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.writebackPending, true)
  const final = await world()
  assert.deepEqual(final.nodes, edited.nodes)
  assert.deepEqual(final.management.tasks.find(task => task.id === taskId).result.writeback.evidence, draft.evidence)
})
