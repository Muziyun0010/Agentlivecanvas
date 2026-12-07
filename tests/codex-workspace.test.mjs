import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { codexWorkspaceLink, localMcpConnection } from '../src/local-mcp.mjs'

async function isolate(t) {
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(join(temp, 'workbench-codex-'))
  const server = createWorkbench({ database: ':memory:', hostRuntime: createDesktopRuntime })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    const final = await realpath(root)
    assert.equal(dirname(final), temp)
    assert.ok(basename(final).startsWith('workbench-codex-'))
    await rm(final, { recursive: true })
  })
  const origin = `http://127.0.0.1:${server.address().port}`
  const sameOrigin = { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  async function send(path, method = 'GET', data, headers = {}) {
    const response = await new Promise((resolve, reject) => {
      const outgoing = request(origin + path, { method, signal: AbortSignal.timeout(4000),
        headers: { 'Content-Type': 'application/json', ...headers } }, resolve)
      outgoing.on('error', reject)
      outgoing.end(data === undefined ? undefined : JSON.stringify(data))
    })
    const chunks = []
    for await (const chunk of response) chunks.push(chunk)
    return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf-8')) }
  }
  async function register(projectId, repositoryId, directory) {
    const result = await send(`/api/repository-sources?projectId=${projectId}`, 'POST',
      { action: 'register', id: repositoryId, directory, files: ['README.md'], onboard: true })
    assert.equal(result.status, 201, result.body.error)
    return result.body.source
  }
  async function repository(name) {
    const directory = join(root, name)
    await mkdir(directory)
    await writeFile(join(directory, 'README.md'), '# Isolated MCP workspace\n')
    return await realpath(directory)
  }
  return { origin, send, sameOrigin, register, repository }
}

const setup = projectId => `/api/collaboration/codex-setup?projectId=${projectId}`

test('a registered directory connects through the existing Workbench MCP with no extra process', async t => {
  const { origin, send, sameOrigin, repository } = await isolate(t)
  const directory = await repository('Study space')
  const { body: world } = await send('/api/project')
  const route = setup(world.id)
  assert.deepEqual((await send(route)).body, { workspaces: [] })
  assert.equal((await send(route, 'POST', { repositoryId: 'source' }, sameOrigin)).status, 404)
  const bound = await send(`/api/repository-sources?projectId=${world.id}`, 'POST', { action: 'bind', directory }, sameOrigin)
  assert.equal(bound.status, 201, bound.body.error)
  const repositoryId = bound.body.source.id
  assert.deepEqual((await send(route)).body, { workspaces: [{ id: repositoryId, directory, state: 'available' }] })
  assert.equal((await send(route, 'POST', { repositoryId })).status, 403)
  assert.equal((await send(route, 'POST', { repositoryId }, { ...sameOrigin, Forwarded: 'for=127.0.0.1' })).status, 403)
  assert.equal((await send(route, 'POST', { repositoryId }, { Origin: origin })).status, 403)
  assert.equal((await send(route, 'POST', { repositoryId, directory }, sameOrigin)).status, 400)
  const path = join(directory, '.codex', 'config.toml')
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  const expected = localMcpConnection(origin, world.id)
  const connected = await send(route, 'POST', { repositoryId }, sameOrigin)
  assert.deepEqual(connected, { status: 200, body: { workspace: { id: repositoryId, directory, state: 'ready' } } })
  assert.equal(await readFile(path, 'utf-8'), expected.config)
  assert.deepEqual((await send(route)).body.workspaces, [connected.body.workspace])
  assert.equal((await send(route, 'POST', { repositoryId }, sameOrigin)).status, 200)
  assert.equal(await readFile(path, 'utf-8'), expected.config)

  const url = new URL(codexWorkspaceLink(directory))
  assert.equal(url.protocol, 'codex:')
  assert.equal(url.host + url.pathname, 'threads/new')
  assert.equal(url.searchParams.get('path'), directory)
  assert.equal(url.searchParams.has('prompt'), false)
  const mcp = await send(new URL(expected.url).pathname + new URL(expected.url).search, 'POST',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbench_read', arguments: { mode: 'overview' } } })
  assert.equal(mcp.status, 200)
  assert.equal(mcp.body.result.isError, false)
  assert.equal(mcp.body.result.structuredContent.project.id, world.id)
})

test('connection appends a new TOML table intact and rejects an existing different same-name configuration', async t => {
  const { origin, send, sameOrigin, register, repository } = await isolate(t)
  const directory = await repository('Existing file')
  await mkdir(join(directory, '.codex'))
  const config = join(directory, '.codex', 'config.toml')
  const initial = Buffer.from("# Personal settings\r\nmodel = 'local-profile'\r\nproject_doc_fallback_filenames = [\r\n  'README.md',\r\n]\r\n\r\n[mcp_servers.other]\r\nurl = 'https://example.test/mcp#fragment'\r\n")
  await writeFile(config, initial)
  const { body: first } = await send('/api/project')
  const other = await send('/api/projects', 'POST', { title: 'Other', id: 'other' })
  assert.equal(other.status, 201, other.body.error)
  await register(first.id, 'first', directory)
  assert.equal((await send(setup(first.id), 'POST', { repositoryId: 'first' }, sameOrigin)).status, 200)
  const next = await readFile(config)
  assert.ok(initial.equals(next.subarray(0, initial.length)))
  const suffix = '\r\n' + localMcpConnection(origin, first.id).config.replaceAll('\n', '\r\n')
  assert.equal(next.subarray(initial.length).toString('utf-8'), suffix)
  await register(other.body.id, 'second', directory)
  assert.equal((await send(setup(other.body.id))).body.workspaces[0].state, 'conflict')
  assert.equal((await send(setup(other.body.id), 'POST', { repositoryId: 'second' }, sameOrigin)).status, 409)
  assert.ok(next.equals(await readFile(config)))

  await writeFile(config, `[ mcp_servers. 'research_workbench' ]\nurl = '${localMcpConnection(origin, first.id).url.replace('127.0.0.1', 'localhost')}' # same endpoint\n`)
  assert.equal((await send(setup(first.id))).body.workspaces[0].state, 'ready')
  const legacy = await readFile(config)
  assert.equal((await send(setup(first.id), 'POST', { repositoryId: 'first' }, sameOrigin)).status, 200)
  assert.ok(legacy.equals(await readFile(config)), 'existing legacy registration must not be duplicated or rewritten')
  assert.equal((await send(setup(other.body.id))).body.workspaces[0].state, 'conflict')
  await writeFile(config, localMcpConnection(origin, first.id).config + '\n' + legacy.toString('utf-8'))
  assert.equal((await send(setup(first.id))).body.workspaces[0].state, 'ready')
  await writeFile(config, localMcpConnection(origin, first.id).config + '\n[mcp_servers.research_workbench]\nurl = "https://example.test/mcp"\n')
  assert.equal((await send(setup(first.id))).body.workspaces[0].state, 'conflict')
  await writeFile(config, `mcp_servers = { research_workbench = { url = 'https://example.test/mcp' } }\n`)
  assert.equal((await send(setup(first.id))).body.workspaces[0].state, 'conflict')
  assert.equal((await send(setup(first.id), 'POST', { repositoryId: 'first' }, sameOrigin)).status, 409)
})

test('an existing redirected configuration directory cannot be read or changed through setup', async t => {
  const { send, sameOrigin, register, repository } = await isolate(t)
  const directory = await repository('Registered'), outside = await repository('Another directory')
  const otherConfig = join(outside, 'config.toml')
  const original = '# Existing config for a different directory\n'
  await writeFile(otherConfig, original)
  await symlink(outside, join(directory, '.codex'), process.platform === 'win32' ? 'junction' : 'dir')
  const { body: world } = await send('/api/project')
  await register(world.id, 'registered', directory)
  assert.equal((await send(setup(world.id))).body.workspaces[0].state, 'unavailable')
  assert.equal((await send(setup(world.id), 'POST', { repositoryId: 'registered' }, sameOrigin)).status, 409)
  assert.equal(await readFile(otherConfig, 'utf-8'), original)
})
