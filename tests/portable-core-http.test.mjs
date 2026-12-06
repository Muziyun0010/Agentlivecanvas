import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import test from 'node:test'
import { createWorkbench, projectDocument } from '../server.mjs'

test('hosted HTTP authorizes MCP before mutation and serves the Project World without host authority', async t => {
  const canvasOrigin = 'https://workbench.example'
  const projectId = 'hosted-research'
  const seed = projectDocument({ id: projectId, title: '独立研究空间' })
  const server = createWorkbench({
    database: ':memory:', seed, canvasOrigin,
    selectDirectory: () => assert.fail('portable core must not start a directory picker'),
    workerRuntimeDiagnostic: () => assert.fail('portable core must not inspect the host'),
    requestAccess: req => req.headers.host === 'workbench.example' ? canvasOrigin : null,
    mcpAccess: { scope: 'workbench', async authorize(req, res, message) {
      if (message.method !== 'tools/call' || req.headers.authorization === 'Bearer fixture') return true
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="fixture"' }).end()
      return false
    } },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const local = `http://127.0.0.1:${server.address().port}`
  const request = (path, { host = 'workbench.example', body, authorized = false, headers = {} } = {}) => new Promise((resolve, reject) => {
    const options = { method: body ? 'POST' : 'GET', headers: { ...headers, Host: host,
      ...(body && { 'Content-Type': 'application/json' }), ...(authorized && { Authorization: 'Bearer fixture' }) } }
    const outgoing = httpRequest(local + path, options, incoming => {
      const chunks = []
      incoming.on('data', chunk => chunks.push(chunk))
      incoming.on('error', reject)
      incoming.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, {
        status: incoming.statusCode, headers: incoming.headers,
      })))
    })
    outgoing.on('error', reject)
    outgoing.end(body && JSON.stringify(body))
  })
  const capabilities = await request('/api/capabilities').then(response => response.json())
  assert.deepEqual(capabilities, { host: { folders: false, localWorker: false, codexSetup: false, runtime: false, pdfReader: false } })
  assert.equal((await request('/api/project', { host: 'other.example' })).status, 403)
  for (const route of ['/api/runtime', '/api/management/local-worker-check', '/api/collaboration/codex-setup']) {
    const response = await request(route)
    assert.equal(response.status, 404)
    assert.equal((await response.json()).code, 'host-capability-unavailable')
  }
  assert.deepEqual(await request('/api/repository-sources').then(response => response.json()), { sources: [] })
  assert.equal((await request('/api/repository-sources', { body: { action: 'pick' } })).status, 404)
  const webRead = { objectId: 'missing', url: 'https://example.com/page' }
  const proxied = headers => request('/api/attachments/read-link', { body: webRead, headers: { 'X-Forwarded-Proto': 'https', ...headers } })
  assert.equal((await proxied({ Origin: 'https://other.example' })).status, 403)
  assert.equal((await proxied({ Origin: canvasOrigin })).status, 404)

  const address = '/mcp?projectId=' + projectId
  const rpc = (method, params, authorized) => request(address, { body: { jsonrpc: '2.0', id: 1, method, params }, authorized })
  const catalog = await rpc('tools/list').then(response => response.json())
  assert.ok(catalog.result.tools.some(tool => tool.name === 'workbench_run_experiment'))
  const before = await request('/api/project').then(response => response.json())
  const reply = { name: 'workbench_reply', arguments: { actor: 'gpt', revision: before.revision,
    message: { id: 'reply', text: '独立工作台回帖', contextIds: [] } } }
  const denied = await rpc('tools/call', reply)
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get('www-authenticate'), 'Bearer realm="fixture"')
  assert.equal((await request('/api/project').then(response => response.json())).revision, before.revision)
  const saved = await rpc('tools/call', reply, true).then(response => response.json())
  assert.equal(saved.result.isError, false, JSON.stringify(saved))
  const after = await request('/api/project').then(response => response.json())
  assert.equal(after.revision, before.revision + 1)
  assert.deepEqual(after.messages.at(-1), saved.result.structuredContent.message)
  for (const route of ['/api/management/model-review', '/api/management/execution-pool']) {
    assert.equal((await request(route)).status, 200)
  }
})
