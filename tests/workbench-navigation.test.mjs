import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createSession, projectUrl, workbenchNavigation } from '../src/session.mjs'
import { localMcpConnection } from '../src/local-mcp.mjs'

async function start(t) {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await server.shutdown()
  })
  const origin = `http://127.0.0.1:${server.address().port}`
  const request = (path, options) => fetch(origin + path, options)
  const post = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { origin, request, post }
}

test('a copied native connection submits a proposal for its project and the review path loads that exact project', async t => {
  const { origin, request, post } = await start(t)
  const projectId = 'study:branch'
  const proposalId = 'model:notes'
  const response = await request('/api/projects', post({ id: projectId, title: '研究分支' }))
  assert.equal(response.status, 201)
  const world = await response.json()
  const connection = localMcpConnection(origin, projectId)
  assert.equal(connection.url, `${origin}/mcp?projectId=study%3Abranch`)
  assert.equal(connection.config, `[mcp_servers.research_workbench]\nurl = "${connection.url}"\n`)
  const proposed = await (await fetch(connection.url, post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'workbench_propose', arguments: { id: proposalId, actor: 'codex', patch: { revision: world.revision,
      nodes: [{ id: 'model-notes', kind: 'note', text: '候选模型' }],
    } },
  } }))).json()
  assert.equal(proposed.result?.isError, false)
  const reviewUrl = new URL(proposed.result.structuredContent.reviewPath, origin)
  const navigation = workbenchNavigation(reviewUrl.search)
  assert.equal(navigation.projectId, projectId)
  assert.equal(navigation.proposalId, proposalId)
  assert.equal(navigation.reviewId, reviewUrl.searchParams.get('reviewId') ?? undefined)

  const storage = new Map([['workbench:project', 'previous-project']])
  const session = createSession(() => null, { initialProjectId: navigation.projectId, request, storage: {
    getItem: id => storage.get(id), setItem: (id, value) => storage.set(id, value), removeItem: id => storage.delete(id),
  } })
  await session.sync()
  assert.equal(session.read().world.id, projectId)
  assert.equal(storage.get('workbench:project'), 'previous-project')
  const detail = await (await request(projectUrl(`/api/collaboration/proposals/${encodeURIComponent(navigation.proposalId)}`,
    session.read().world.id))).json()
  assert.equal(detail.id, proposalId)
  assert.equal(detail.changes[0].id, 'model-notes')
})

test('a native MCP project address pins schema, discovery, reads, mutations and presence to the chosen project', async t => {
  const { origin, request, post } = await start(t)
  const projectId = 'study:chosen'
  const unscoped = '/mcp'
  const scoped = new URL(localMcpConnection(origin, projectId).url).search
  const pinned = `${unscoped}${scoped}`
  const primary = await (await request('/api/project')).json()
  const created = await request('/api/projects', post({ id: projectId, title: '选定研究板' }))
  assert.equal(created.status, 201)
  const world = await created.json()
  assert.notEqual(world.id, primary.id)

  const legacyVersion = '2025-11-25'
  const modernVersion = '2026-07-28'
  const versionKey = 'io.modelcontextprotocol/protocolVersion'
  async function rpc(path, method, params = {}, version = legacyVersion) {
    const headers = { 'MCP-Protocol-Version': version }
    if (version === modernVersion) {
      headers['Mcp-Method'] = method
      if (method === 'tools/call') headers['Mcp-Name'] = params.name
      params = { ...params, _meta: { [versionKey]: version } }
    }
    const response = await request(path, post({ jsonrpc: '2.0', id: 'project-address', method, params }, headers))
    const body = await response.json()
    assert.equal(body.jsonrpc, '2.0')
    assert.equal(body.id, 'project-address')
    if (body.result) {
      assert.equal(response.status, 200)
      assert.equal(body.result.resultType, version === modernVersion ? 'complete' : undefined)
      if (version === modernVersion) assert.equal(body.result._meta[versionKey], modernVersion)
    }
    return { status: response.status, ...body }
  }
  async function call(path, name, args = {}, version) {
    const { result } = await rpc(path, 'tools/call', { name, arguments: args }, version)
    assert.ok(result)
    return result
  }

  assert.equal((await rpc(pinned, 'initialize', { protocolVersion: legacyVersion })).result.protocolVersion, legacyVersion)
  assert.deepEqual((await rpc(pinned, 'server/discover', {}, modernVersion)).result.supportedVersions, [modernVersion])
  const unscopedTools = (await rpc(unscoped, 'tools/list')).result.tools
  const scopedTools = (await rpc(pinned, 'tools/list', {}, modernVersion)).result.tools
  assert.deepEqual(scopedTools.map(tool => tool.name), unscopedTools.map(tool => tool.name))
  for (const tool of scopedTools) {
    const properties = tool.inputSchema.properties
    if (tool.name === 'workbench_projects') assert.equal(properties.projectId, undefined)
    else assert.deepEqual(properties.projectId.enum, [world.id])
  }
  assert.equal(unscopedTools.find(tool => tool.name === 'workbench_read').inputSchema.properties.projectId.enum, undefined)

  const discovered = (await call(unscoped, 'workbench_projects')).structuredContent
  assert.equal(discovered.primaryId, primary.id)
  assert.deepEqual(discovered.projects.map(project => project.id), [primary.id, world.id])
  const listed = (await call(pinned, 'workbench_projects')).structuredContent
  assert.equal(listed.primaryId, world.id)
  assert.deepEqual(listed.projects.map(project => project.id), [world.id])
  assert.equal((await call(unscoped, 'workbench_read')).structuredContent.project.id, primary.id)
  assert.equal((await call(unscoped, 'workbench_read', { projectId })).structuredContent.project.id, world.id)
  assert.equal((await call(pinned, 'workbench_read')).structuredContent.project.id, world.id)
  assert.equal((await call(pinned, 'workbench_read', { projectId })).structuredContent.project.id, world.id)

  async function assertConflict(name, args = {}) {
    const denied = await call(pinned, name, { ...args, projectId: primary.id }, modernVersion)
    assert.equal(denied.isError, true)
    assert.equal(denied.structuredContent.code, 'project-scope-conflict')
  }
  await assertConflict('workbench_read')
  await assertConflict('workbench_read', { mode: 'comparison' })
  await assertConflict('workbench_projects')
  const reply = { revision: primary.revision, actor: 'codex', message: { id: 'reply', text: '项目讨论', contextIds: [] } }
  await assertConflict('workbench_reply', reply)
  const proposal = { id: 'change', actor: 'codex', patch: { revision: primary.revision,
    nodes: [{ id: 'model-notes', kind: 'note', text: '候选内容' }],
  } }
  await assertConflict('workbench_propose', proposal)
  const participant = { id: 'local-view', actor: 'codex', scope: null, selection: [], camera: { x: 0, y: 0, z: 1 } }
  await assertConflict('workbench_presence', participant)
  assert.equal((await call(pinned, 'workbench_presence', participant)).isError, false)
  const primaryState = await (await request('/api/collaboration')).json()
  assert.equal(primaryState.participants.length, 0)
  assert.equal(primaryState.proposals.length, 0)
  const primaryAfter = await (await request('/api/project')).json()
  assert.equal(primaryAfter.revision, primary.revision)
  const foreign = await call(unscoped, 'workbench_read', { mode: 'context', participantId: participant.id })
  assert.equal(foreign.isError, true)
  const local = await call(pinned, 'workbench_read', { mode: 'context', participantId: participant.id })
  assert.equal(local.structuredContent.participant.id, participant.id)

  for (const [query, status, code] of [
    ['?projectId=missing', 404, 'project-scope-missing'],
    ['?projectId=', 400, 'invalid-project-scope'],
    [`${scoped}&projectId=${encodeURIComponent(primary.id)}`, 400, 'invalid-project-scope'],
  ]) {
    const invalid = `${unscoped}${query}`
    const listing = await rpc(invalid, 'tools/list', {}, modernVersion)
    assert.equal(listing.status, status)
    assert.equal(listing.error.code, -32602)
    assert.equal(listing.error.data.code, code)
    const read = await call(invalid, 'workbench_read', { projectId: primary.id }, modernVersion)
    assert.equal(read.isError, true)
    assert.equal(read.structuredContent.code, code)
  }
})

test('an unknown project in a review link never falls back to the default project', async () => {
  const paths = []
  const session = createSession(() => null, { initialProjectId: 'unknown', request: async path => {
    paths.push(path)
    return new Response(JSON.stringify({ error: '找不到项目。' }), { status: 404 })
  } })
  await session.sync()
  assert.deepEqual(paths, ['/api/project?projectId=unknown'])
  assert.equal(session.read().world, null)
  assert.equal(session.read().error, '找不到项目。')
})

test('stopping cross-space follow during a canvas save preserves the user’s next navigation', { timeout: 5000 }, async t => {
  const { request } = await start(t)
  const saveStarted = Promise.withResolvers()
  const resumeSave = Promise.withResolvers()
  const session = createSession(() => null, { request: async (path, options) => {
    if (path.startsWith('/api/project/history/canvas?') && options?.method === 'PATCH') {
      saveStarted.resolve()
      await resumeSave.promise
    }
    return request(path, options)
  } })
  await session.sync()
  await session.mutate(() => ({ nodes: [{ id: 'ai-space', text: 'AI 的研究空间' }, { id: 'manual-space', text: '我正在看的空间' }] }))
  const visited = [session.read().scope]
  const unsubscribe = session.subscribe(() => {
    if (visited.at(-1) !== session.read().scope) visited.push(session.read().scope)
  })
  t.after(unsubscribe)

  const { store } = session.read()
  const x = store.getNode('manual-space').x + 40
  store.updateNode('manual-space', { x })
  let following = true
  const pendingFollow = session.open('ai-space', undefined, { shouldOpen: () => following && session.read().store === store })
  await saveStarted.promise
  following = false
  const manualNavigation = session.open('manual-space')
  resumeSave.resolve()
  await Promise.all([pendingFollow, manualNavigation])

  assert.deepEqual(visited, [null, 'manual-space'])
  assert.equal(session.read().world.positions.find(row => row.id === 'manual-space').x, x)
  await session.open('ai-space', undefined, { shouldOpen: () => true })
  assert.equal(session.read().scope, 'ai-space')
})

test('connection setup accepts local origins and review links require valid scoped IDs', () => {
  assert.equal(localMcpConnection('http://localhost:5336', 'main').url, 'http://localhost:5336/mcp?projectId=main')
  assert.equal(localMcpConnection('https://gateway.example', 'main'), null)
  assert.equal(localMcpConnection('http://localhost:5336.example', 'main'), null)
  assert.equal(localMcpConnection('http://localhost:5336', ''), null)
  assert.deepEqual(workbenchNavigation('?proposal=unscoped'), {})
  assert.deepEqual(workbenchNavigation('?projectId=invalid%2Fid&proposal=sample'), {})
  assert.deepEqual(workbenchNavigation('?projectId=valid&proposal=invalid%2Fid'), { projectId:'valid', proposalId:undefined })
  assert.deepEqual(workbenchNavigation('?projectId=valid&proposal=a%3Ab&reviewId=exact-review'),
    { projectId:'valid', proposalId:'a:b', reviewId:'exact-review' })
  assert.deepEqual(workbenchNavigation('?projectId=valid&proposal=sample&reviewId=invalid%2Fid'),
    { projectId:'valid', proposalId:'sample' })
})
