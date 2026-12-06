import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rename, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { request as localRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { editIrPatch } from '../src/project-semantics.mjs'
import { chooseProjectFolder, repositorySourceRequest } from '../src/project-folders.mjs'
import { repositoryDraft } from '../src/repository-observation.mjs'
import { createSession } from '../src/session.mjs'

const sourcePath = '/api/repository-sources?projectId=reading-lab'
const observationId = 'observed-repository'
const excerpt = world => world.nodes.find(node => node.id === observationId)?.sources?.find(source => source.label === 'README.md')?.excerpt

async function start(database, options = {}) {
  const server = createWorkbench({ database, hostRuntime: createDesktopRuntime, ...options })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  async function request(path, method = 'GET', body, headers = {}, signal = AbortSignal.timeout(4000)) {
    const response = await new Promise((resolve, reject) => {
      const outgoing = localRequest(origin + path, { method, headers: { 'Content-Type': 'application/json', ...headers },
        signal }, resolve)
      outgoing.on('error', reject)
      outgoing.end(body === undefined ? undefined : JSON.stringify(body))
    })
    const chunks = []
    for await (const chunk of response) chunks.push(chunk)
    return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  }
  const read = async () => (await request('/api/project')).body
  return { request, read, origin, shutdown: () => server.shutdown(),
    async patch(fields) {
      const response = await request('/api/project', 'PATCH', { revision: (await read()).revision, ...fields })
      assert.equal(response.status, 200, JSON.stringify(response.body))
      return response.body
    },
    close: () => server.listening ? new Promise(resolve => { server.close(resolve); server.closeAllConnections() }) : Promise.resolve(),
  }
}

test('a bound folder samples an observed file for IR and preserves pinned intent across loss and detach', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'workbench-sample-file-')))
  const paths = ['README.md', 'solver.mjs', 'calibration.mjs', 'binary.mjs', '.env']
  const code = 'export function solve(input) { return input + 1 }\n'
  const changed = 'export function solve(input) { return input + 2 }\n'
  const write = (path, content) => writeFile(join(directory, path), content)
  await Promise.all(paths.map((path, index) => write(path, [
    '# Model\n', code, 'export const calibration = 2\n', Buffer.from([0, 1, 2]), 'private=example\n',
  ][index])))
  const api = await start(':memory:')
  t.after(async () => {
    await api.close()
    for (const path of paths) await unlink(join(directory, path)).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rmdir(directory)
  })
  const headers = { Origin: api.origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  const action = (command, extra = {}) => api.request(sourcePath, 'POST', command, { ...headers, ...extra })
  const bound = await action({ action: 'bind', directory, scope: 'observation-space' })
  assert.equal(bound.status, 201, JSON.stringify(bound.body))
  const { id, bindingId } = bound.body.source
  const report = world => world.nodes.find(node => node.id === id)
  const findSource = (world, path) => report(world).sources.find(source => source.repositoryFile?.path === path)
  const sample = (path, verb = 'sample') => ({ action: verb, id, bindingId, path })
  const initial = await api.read()
  assert.ok(report(initial).semantic.repository.files.some(row => row.path === 'solver.mjs'))
  assert.equal(findSource(initial, 'solver.mjs'), undefined)
  assert.equal((await api.request(sourcePath, 'POST', sample('solver.mjs'))).status, 403)
  assert.equal((await action(sample('solver.mjs'), { 'X-Forwarded-Host': 'external.example' })).status, 403)
  for (const path of ['../outside.mjs', 'src/../solver.mjs', '.env', 'unobserved.mjs', 'binary.mjs']) {
    assert.equal((await action(sample(path))).status, 400, path)
  }
  assert.deepEqual((await api.request(sourcePath)).body.sources[0].explicitFiles, [])

  const pinned = await action(sample('solver.mjs'))
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body))
  assert.deepEqual(pinned.body.source.explicitFiles, ['solver.mjs'])
  assert.equal(pinned.body.source.bindingId, bindingId)
  const sampled = await api.read()
  const source = findSource(sampled, 'solver.mjs')
  assert.equal(source.excerpt, code)
  assert.equal(report(sampled).parentId, 'observation-space')
  const result = await api.request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'workbench_read', arguments: { mode: 'repository', nodeId: id, repositoryPath: 'solver.mjs' },
  } })
  const { file } = result.body.result.structuredContent
  assert.equal(file.excerpt, code)
  assert.equal(file.location.revision, 'working-tree')
  assert.equal(file.location.observed.sourceId, source.id)
  const { location } = file.anchors.items.find(anchor => anchor.location.symbol === 'solve')
  await api.patch({ nodes: [{ id: 'solver-ir', kind: 'ir', text: 'Solver IR', semantic: { ir: { version: '1', code: [location] } } }] })

  await write('solver.mjs', changed)
  assert.equal((await action({ id, action: 'refresh' })).status, 200)
  assert.equal(findSource(await api.read(), 'solver.mjs').excerpt, changed)
  assert.equal(findSource(await api.read(), 'solver.mjs').id, source.id)
  await unlink(join(directory, 'solver.mjs'))
  assert.equal((await action({ id, action: 'refresh' })).status, 200)
  const missing = await api.read()
  assert.equal(findSource(missing, 'solver.mjs'), undefined)
  assert.ok(report(missing).semantic.repository.mappedFiles.some(row => row.path === 'solver.mjs' && row.status === 'missing'))
  assert.deepEqual((await api.request(sourcePath)).body.sources[0].explicitFiles, ['solver.mjs'])

  await action({ id, action: 'pause' })
  const next = await action(sample('calibration.mjs'))
  assert.equal(next.status, 200, JSON.stringify(next.body))
  assert.equal(next.body.source.enabled, false)
  const unpinned = await action(sample('solver.mjs', 'unpin'))
  assert.deepEqual(unpinned.body.source.explicitFiles, ['calibration.mjs'])
  const past = await api.request(`/api/project/history/${sampled.revision}`)
  assert.equal(findSource(past.body, 'solver.mjs').excerpt, code)

  await action({ id, action: 'detach' })
  const rebound = await action({ action: 'bind', directory })
  assert.equal(rebound.status, 201, JSON.stringify(rebound.body))
  assert.equal(rebound.body.source.id, id)
  assert.notEqual(rebound.body.source.bindingId, bindingId)
  assert.equal((await action(sample('calibration.mjs', 'unpin'))).status, 409)
  assert.deepEqual((await api.request(sourcePath)).body.sources[0].explicitFiles, ['calibration.mjs'])
})

test('same-origin folder selection and binding use the current project and automatically reuse the same directory', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'workbench-ui-binding-')))
  const readme = join(directory, 'README.md')
  await writeFile(readme, '# Research entry\n')
  let selections = 0
  const api = await start(':memory:', { selectDirectory: async () => ++selections === 1 ? null : directory })
  t.after(async () => { await api.close(); await unlink(readme); await rmdir(directory) })
  const headers = { Origin: api.origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  const action = (payload, extra = {}) => api.request(sourcePath, 'POST', payload, { ...headers, ...extra })
  const root = await api.read()
  for (const extra of [{ Origin: 'https://elsewhere.example' }, { 'Sec-Fetch-Site': 'same-site' }, { Forwarded: 'for=127.0.0.1' },
    { 'X-Forwarded-For': '127.0.0.1' }, { 'Sec-Fetch-Dest': 'document' }]) {
    assert.equal((await action({ action: 'pick' }, extra)).status, 403)
    assert.equal((await action({ action: 'bind', directory }, extra)).status, 403)
  }
  assert.equal((await api.request(sourcePath, 'POST', { action: 'pick' })).status, 403)
  assert.equal(selections, 0)
  assert.deepEqual((await action({ action: 'pick' })).body, { directory: null })
  assert.deepEqual((await action({ action: 'pick' })).body, { directory })
  assert.equal((await api.read()).revision, root.revision)
  assert.equal((await action({ action: 'bind', directory: readme })).status, 400)
  assert.equal((await action({ action: 'bind', directory: 'relative' })).status, 400)
  assert.equal((await action({ action: 'bind', directory, id: 'provided' })).status, 400)

  const bound = { action: 'bind', directory, scope: 'observation-space' }
  const replies = await Promise.all([action(bound), action(bound)])
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 201])
  const [{ body: { source } }] = replies
  assert.match(source.id, /^repository-[\da-f-]{36}$/)
  assert.equal(replies[1].body.source.id, source.id)
  assert.equal(source.onboard, true)
  assert.equal(source.scope, 'observation-space')
  assert.deepEqual(source.files, ['README.md'])
  const current = await api.read()
  assert.equal(current.nodes.find(node => node.id === source.id).semantic.repository.path, directory)
  assert.deepEqual((await api.request(sourcePath)).body.sources.map(row => row.id), [source.id])
  assert.equal((await action({ action:'pause', id:source.id })).body.source.enabled, false)
  const resumed = await action({ ...bound, scope:null })
  assert.equal(resumed.status, 200)
  assert.equal(resumed.body.source.enabled, true)
  assert.equal(resumed.body.source.scope, 'observation-space')
  assert.equal((await api.read()).revision, current.revision)
  assert.deepEqual((await action({ action: 'detach', id: source.id })).body, { removed: source.id })
  const rebound = await action({ action: 'bind', directory })
  assert.equal(rebound.status, 201)
  assert.equal(rebound.body.source.id, source.id)
  assert.equal((await api.read()).revision, current.revision)
})

test('selecting two folders from the project entry adds both without configuring a client', async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'workbench-project-folders-')))
  const directories = [join(scratch, 'reference'), join(scratch, 'prototype')]
  await Promise.all(directories.map(directory => mkdir(directory)))
  const choices = [...directories, directories[0], null]
  const api = await start(':memory:', { selectDirectory: async () => choices.shift() })
  t.after(async () => {
    await api.close()
    await Promise.all(directories.map(directory => rmdir(directory)))
    await rmdir(scratch)
  })
  const headers = { Origin: api.origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  const command = (projectId, signal, body) => repositorySourceRequest(projectId, signal, body, async (path, init) => {
    const result = await api.request(path, init.method, init.body && JSON.parse(init.body), headers, signal)
    return Response.json(result.body, { status: result.status })
  })
  const add = () => chooseProjectFolder('reading-lab', null, AbortSignal.timeout(4000), undefined, command)
  const first = await add()
  const second = await add()
  assert.notEqual(first.source.id, second.source.id)
  assert.deepEqual([first.source.directory, second.source.directory], directories)
  const repeated = await add()
  assert.equal(repeated.existing, true)
  assert.equal(repeated.source.id, first.source.id)
  assert.equal(await add(), undefined)
  const project = await api.read()
  const [firstPosition, secondPosition] = [first.source.id, second.source.id].map(id => project.positions.find(row => row.id === id))
  assert.ok(secondPosition.x >= firstPosition.x + firstPosition.w)
  const { sources } = (await api.request(sourcePath)).body
  assert.deepEqual(new Set(sources.map(row => row.id)), new Set([first.source.id, second.source.id]))
  for (const directory of directories) await assert.rejects(stat(join(directory, '.codex')), { code: 'ENOENT' })
})

test('a writable lease is tied to the approved folder binding through pause, detach, and reattach', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'workbench-worker-folder-')))
  const api = await start(':memory:')
  t.after(async () => { await api.close(); await rmdir(directory) })
  const headers = { Origin: api.origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  const folder = action => api.request(sourcePath, 'POST', action, headers)
  const command = async management => api.request('/api/project?projectId=reading-lab', 'PATCH',
    { revision: (await api.read()).revision, management })
  const lease = leaseId => api.request('/api/management/worker-lease?projectId=reading-lab', 'POST', { taskId: 'scoped-write', leaseId })
  const original = (await folder({ action: 'bind', directory })).body.source
  assert.equal((await command({ type: 'worker', id: 'writer', name: 'Writer', model: 'test', dispatch: 'external',
    environment: 'codex-cli/workspace-write', capabilities: ['coding'] })).status, 200)
  assert.equal((await command({ type: 'enqueue', id: 'scoped-write', title: 'Edit approved folder', capability: 'coding' })).status, 200)
  const assignment = { type: 'assign', id: 'scoped-write', workerId: 'writer', decisionId: 'approve-directory',
    reason: 'This folder contains the implementation.' }
  assert.equal((await command(assignment)).status, 400)
  assert.equal((await command({ ...assignment, repositoryId: original.id, repositoryBindingId: 'stale' })).status, 400)
  const mcp = async (name, args) => {
    const response = await api.request('/mcp?projectId=reading-lab', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } })
    assert.equal(response.status, 200)
    assert.equal(response.body.result.isError, false, JSON.stringify(response.body))
    return response.body.result.structuredContent
  }
  const manager = await mcp('workbench_read', { mode: 'manager' })
  const [target] = manager.executionRepositories.items
  assert.equal(target.id, original.id)
  assert.equal(target.bindingId, original.bindingId)
  assert.equal(target.directory, undefined)
  const proposed = await mcp('workbench_propose', { id: 'scoped-proposal', actor: 'codex', patch: {
    revision: (await api.read()).revision,
    management: { ...assignment, repositoryId: target.id, repositoryBindingId: target.bindingId },
  } })
  assert.deepEqual(proposed.managementReview.taskAssignment.repository, { id: original.id })
  assert.equal((await api.read()).management.tasks[0].assignment, undefined)
  const proposal = '/api/collaboration/proposals/scoped-proposal?projectId=reading-lab'
  const preview = await api.request(proposal)
  assert.equal(preview.body.managementReview.taskAssignment.repository.directory, directory)
  const approved = await api.request(proposal, 'POST', { action: 'apply' })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.deepEqual(approved.body.management.tasks[0].assignment.repository,
    { id: original.id, directory, bindingId: original.bindingId })
  const claim = { type: 'start', id: 'scoped-write', workerId: 'writer', assignmentId: 'approve-directory', leaseId: 'first-attempt' }
  assert.equal((await command(claim)).status, 400)
  assert.equal((await command({ ...claim, workspace: join(directory, 'other') })).status, 400)
  assert.equal((await command({ ...claim, workspace: directory })).status, 200)
  const pausedWatch = await folder({ action: 'pause', id: original.id })
  assert.equal(pausedWatch.body.source.bindingId, original.bindingId)
  assert.equal((await lease('first-attempt')).status, 200)
  assert.equal((await folder({ action: 'detach', id: original.id })).status, 200)
  assert.equal((await lease('first-attempt')).body.code, 'worker-repository-unavailable')
  const result = await command({ type: 'complete', id: 'scoped-write', leaseId: 'first-attempt', result: 'Wrongly completed' })
  assert.equal(result.body.code, 'worker-repository-unavailable')
  assert.equal((await command({ type: 'pause', id: 'scoped-write', leaseId: 'first-attempt' })).status, 200)
  const rebound = (await folder({ action: 'bind', directory })).body.source
  assert.equal(rebound.id, original.id)
  assert.notEqual(rebound.bindingId, original.bindingId)
  const resume = await command({ type: 'resume', id: 'scoped-write', executor: true, workspace: directory, leaseId: 'second-attempt' })
  assert.equal(resume.status, 409)
  assert.equal(resume.body.code, 'worker-repository-unavailable')
  assert.equal((await api.read()).management.tasks[0].status, 'paused')
})

test('folder picker is single-use and cancels on disconnect and on server shutdown', async t => {
  const events = []
  const api = await start(':memory:', { selectDirectory: signal => new Promise((resolve, reject) => {
    const row = { signal }
    events.push(row)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }) })
  t.after(() => api.close())
  const headers = { Origin: api.origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  const controller = new AbortController()
  const post = signal => api.request(sourcePath, 'POST', { action: 'pick' }, headers, signal)
  const first = post(controller.signal)
  const rejected = assert.rejects(first, { name: 'AbortError' })
  await until(() => events.length === 1)
  assert.equal((await post()).status, 409)
  controller.abort()
  await rejected
  await until(() => events[0].signal.aborted)
  const pending = post()
  await until(() => events.length === 2)
  await api.shutdown()
  assert.equal((await pending).status, 503)
  assert.equal(events[1].signal.aborted, true)
})

async function until(check) {
  const limit = Date.now() + 4000
  while (Date.now() < limit) {
    const result = await check()
    if (result) return result
    await sleep(25)
  }
  assert.fail('等待实际仓库观察事件超时。')
}

test('repository anchors save through an IR alias, preserve concurrent metadata and survive undo after restart', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'workbench-ir-edit-'))
  const database = join(scratch, 'workbench.sqlite')
  let api = await start(database)
  t.after(async () => { await api.close(); await unlink(database); await rmdir(scratch) })

  const observation = 'fixture-observation'
  const canonical = 'fixture-ir'
  const appearance = 'fixture-ir-alias'
  const scope = 'observation-space'
  const repository = join(scratch, 'fixture-checkout')
  const repositoryPath = 'docs/' + 'research-'.repeat(18) + 'README.md'
  const recordedAt = '2026-12-05T08:00:00.000Z'
  const gitHead = 'a'.repeat(40)
  const markdown = '# Reading notes\n\n## Resume context\n\nReconstruct the last active question.\n'
  const raw = { repository: { name: 'fixture-checkout', path: repository, revision: gitHead }, observedAt: recordedAt,
    environment: { platform: process.platform, architecture: process.arch, node: process.version },
    files: [{ path: repositoryPath, bytes: Buffer.byteLength(markdown), modifiedAt: recordedAt }],
    source: [{ path: repositoryPath, excerpt: markdown, truncated: false }],
  }
  const expectedIr = { version: '1', boundary: '研究长文恢复时的阅读行为' }
  const initial = await api.patch({ nodes: [
    { ...repositoryDraft(raw), id: observation },
    { id: canonical, kind: 'ir', text: '阅读恢复 IR', semantic: { status: 'proposed', ir: expectedIr } },
    { id: appearance, sourceId: canonical, parentId: scope },
  ] })
  assert.equal(initial.nodes.find(node => node.id === observation).sources[0].label.length, 160)

  async function mcp(args) {
    const result = await api.request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'workbench_read', arguments: args },
    })
    assert.equal(result.status, 200)
    const tool = result.body.result
    assert.equal(tool.isError, false, tool.structuredContent.error)
    return tool.structuredContent
  }
  const readFile = () => mcp({ mode: 'repository', nodeId: observation, repositoryPath })
  const listed = await mcp({ mode: 'repository' })
  assert.ok(listed.observations.items.some(row => row.id === observation && row.gitHead === gitHead))
  const files = await mcp({ mode: 'repository', nodeId: observation })
  assert.deepEqual(files.files.items.map(({ path, hasExcerpt }) => ({ path, hasExcerpt })), [{ path: repositoryPath, hasExcerpt: true }])
  const { file } = await readFile()
  assert.equal(file.excerpt, markdown)
  assert.deepEqual(file.mappings.items, [])
  const anchor = file.anchors.items.find(row => row.location.symbol === 'Resume context')
  assert.deepEqual(anchor, { type: 'heading', location: { repository, path: repositoryPath, revision: 'working-tree',
    kind: 'document', symbol: 'Resume context', startLine: 3, observed: {
      observationId: observation, sourceId: 'repository-file-0', at: recordedAt,
    },
  } })
  assert.equal((await api.read()).revision, initial.revision)

  const memory = new Map()
  const storage = { getItem: key => memory.get(key), setItem: (key, value) => memory.set(key, value) }
  async function openAlias() {
    const session = createSession(() => null, { request: (path, options) => fetch(api.origin + path, options), storage })
    await session.sync()
    await session.open(scope, appearance)
    assert.equal(session.read().store.getNode(appearance).data.sourceId, canonical)
    return session
  }
  const session = await openAlias()
  const concurrent = await api.patch({ nodes: [{ id: canonical, semantic: {
    status: 'proposed', ir: expectedIr, confidence: 0.83, verification: '同伴补充的独立验证条件',
  } }] })
  await session.sync()
  const nextIr = { ...expectedIr, code: [anchor.location] }
  const object = world => world.nodes.find(node => node.id === canonical)
  const saved = await session.mutateCanvas(base => editIrPatch(base, appearance, canonical, expectedIr, nextIr))
  assert.equal(saved.revision, concurrent.revision + 1)
  assert.deepEqual(object(saved).semantic, { ...object(concurrent).semantic, ir: nextIr })
  assert.equal(saved.nodes.find(node => node.id === appearance).semantic, undefined)
  await assert.rejects(session.mutateCanvas(base => editIrPatch(base, appearance, canonical, expectedIr,
    { ...expectedIr, boundary: '另一个持有相同 IR 版本号的旧草稿' })), /IR 已有更新/)
  assert.equal((await api.read()).revision, saved.revision)
  const mapped = await readFile()
  assert.deepEqual(mapped.file.mappings.items.map(({ nodeId, location, revision }) => ({ nodeId, location, revision })),
    [{ nodeId: canonical, location: anchor.location, revision: 'unknown' }])

  await api.close()
  api = await start(database)
  const reopened = await openAlias()
  assert.equal(reopened.read().canvasHistory.canUndo, true)
  await reopened.read().applyCanvasHistory('undo')
  assert.deepEqual(object(await api.read()).semantic, object(concurrent).semantic)
  assert.deepEqual((await readFile()).file.mappings.items, [])
})

test('native MCP pages repository dependency facts and reports canonical SDK binding status', async t => {
  const api = await start(':memory:')
  t.after(api.close)
  const repository = '/fixture/sdk-observation'
  const observation = 'fixture-sdk-observation'
  const canonical = 'fixture-sdk-ir'
  const alias = 'fixture-sdk-alias'
  const observedAt = '2026-12-05T08:00:00.000Z'
  const npm = { ecosystem: 'npm', name: '@fixture/observable', version: '^2.0.0', development: false,
    declaredAt: 'package.json', locked: { version: '2.1.0', path: 'package-lock.json' },
    installed: { version: '2.2.0', path: 'node_modules/@fixture/observable/package.json' } }
  const nuget = { ecosystem: 'nuget', name: 'Newtonsoft.Json', version: '[13.0.3,14.0)', development: false,
    declaredAt: 'Fixture.csproj', locked: { version: '13.0.3', path: 'packages.lock.json' } }
  const legacy = { name: 'legacy-package', version: '^1.0.0', development: true }
  const baseBinding = { ecosystem: npm.ecosystem, package: npm.name, version: '^2.0.0', repository,
    verification: 'verified', provenance: 'Fixture API reference.', evidence: { url: 'https://example.com/sdk-reference' } }
  const bindings = [
    { ...baseBinding, symbol: 'loadValue', signature: 'loadValue(key: string): Promise<number>',
      import: "import { loadValue } from '@fixture/observable'", conditions: 'The key exists.',
      configuration: 'Register a value source.', caveats: 'A missing key rejects.' },
    { ...baseBinding, symbol: 'readVersion', version: '2.2.0' },
    { ...baseBinding, symbol: 'readLegacy', package: legacy.name, version: legacy.version },
    { ...baseBinding, symbol: 'tryValue', verification: 'unverified' },
    { ...baseBinding, ecosystem: nuget.ecosystem, package: nuget.name, version: nuget.version, symbol: 'SerializeObject' },
  ]
  const saved = await api.patch({ nodes: [
    { ...repositoryDraft({ repository: { name: 'fixture-sdk', path: repository }, observedAt,
      environment: { platform: process.platform, architecture: process.arch, node: process.version },
      manifests: ['package.json'], npmScripts: ['build', 'test'],
      topLevel: [{ name: 'package.json', type: 'file' }, { name: 'src', type: 'directory' }],
      files: ['README.md', 'src/main.mjs'].map(path => ({ path, bytes: 0, modifiedAt: observedAt })),
      dependencies: [legacy, npm, nuget],
    }), id: observation },
    { id: canonical, kind: 'ir', text: 'SDK call contract', semantic: { ir: { version: '1', bindings } } },
    { id: alias, sourceId: canonical, parentId: 'observation-space' },
  ] })
  async function mcp(args, isError = false) {
    const response = await api.request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'workbench_read', arguments: args },
    })
    assert.equal(response.status, 200)
    const tool = response.body.result
    assert.equal(tool.isError, isError, tool.structuredContent.error)
    return tool.structuredContent
  }

  const readRepository = { mode: 'repository', nodeId: observation }
  const first = await mcp({ ...readRepository, limit: 1, offset: 1, dependencyOffset: 1, dependencyLimit: 1 })
  assert.deepEqual(first.files.items.map(file => file.path), ['src/main.mjs'])
  assert.deepEqual(first.layout.items, [{ name: 'src', type: 'directory' }])
  assert.deepEqual(first.npmScripts, ['build', 'test'])
  const context = await mcp({ mode: 'context' })
  assert.deepEqual(context.context.project.repositories[0].rootDirectories, ['src'])
  assert.deepEqual(context.context.project.repositories[0].npmScripts, ['build', 'test'])
  assert.deepEqual(first.dependencies, { items: [npm], total: 3, offset: 1, limit: 1, nextOffset: 2 })
  const second = await mcp({ ...readRepository, dependencyOffset: first.dependencies.nextOffset, dependencyLimit: 1 })
  assert.deepEqual(second.dependencies.items, [nuget])
  assert.equal(second.dependencies.nextOffset, null)
  const all = await mcp(readRepository)
  assert.deepEqual(all.dependencies.items[0], { ...legacy, ecosystem: 'npm' })
  assert.equal((await mcp({ ...readRepository, repositoryPath: 'README.md' })).file.path, 'README.md')
  await mcp({ ...readRepository, dependencyLimit: 13 }, true)

  const readSdk = { mode: 'sdk', nodeId: alias }
  const read = await mcp(readSdk)
  assert.equal(read.nodeId, alias)
  assert.equal(read.objectId, canonical)
  assert.deepEqual(read.sdkBindings.items.map(row => row.binding), bindings.slice(0, 4))
  const currentNpm = { state: 'current', observedVersion: '2.2.0', lockedVersion: '2.1.0', basis: 'installed', observationId: observation }
  const statuses = [currentNpm, { ...currentNpm, state: 'changed', reason: 'version-mismatch' },
    { state: 'unknown', reason: 'missing-version', observationId: observation }, { state: 'unverified' }]
  assert.deepEqual(read.sdkBindings.items.map(row => row.status), statuses)
  assert.equal(read.sdkBindings.total, bindings.length)
  const last = await mcp({ ...readSdk, offset: read.sdkBindings.nextOffset })
  assert.deepEqual(last.sdkBindings.items, [{ binding: bindings[4], status: { state: 'current', basis: 'locked',
    observedVersion: '13.0.3', observationId: observation } }])
  assert.equal(last.sdkBindings.nextOffset, null)
  const node = await mcp({ mode: 'node', nodeId: alias })
  assert.equal(node.sdkBindingTotal, bindings.length)
  assert.deepEqual(node.sdkBindingStatuses, statuses)
  assert.deepEqual(node.node.semantic.ir.bindings, bindings.slice(0, 4))
  assert.deepEqual(await api.read(), saved)

  const sources = Array.from({ length: 19 }, (_, index) => ({ id: `fixture-source-${index}`,
    label: `Research sample ${index}`, excerpt: 'Research notes. '.repeat(250) }))
  const detailedBindings = bindings.map(binding => ({ ...binding, conditions: 'Execution condition. '.repeat(76),
    caveats: 'Binding caveat. '.repeat(95) }))
  const extensive = await api.patch({ nodes: [{ id: canonical, sources, semantic: { ir: { version: '1', bindings: detailedBindings } } }] })
  const crowded = await mcp({ mode: 'node', nodeId: alias })
  assert.equal(crowded.node.sources.length, sources.length)
  assert.equal(crowded.sdkBindingTotal, bindings.length)
  assert.ok(crowded.sdkBindingStatuses.length < 4)
  assert.deepEqual((await mcp(readSdk)).sdkBindings.items.map(row => row.binding), detailedBindings.slice(0, 4))
  assert.deepEqual(await api.read(), extensive)
})

test('local binding watches one canonical repository record across restart and propagates a mapped file change', { timeout: 12_000 }, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'workbench-repository-sources-')))
  const directory = join(scratch, 'repository')
  const file = join(directory, 'README.md')
  const database = join(scratch, 'workbench.sqlite')
  await mkdir(directory)
  await writeFile(file, 'First registered sample\n')
  let api = await start(database)
  t.after(async () => {
    await api.close()
    await unlink(file)
    await unlink(database)
    await rmdir(directory)
    await rmdir(scratch)
  })

  const bind = { action: 'register', id: observationId, directory, files: ['README.md'], scope: 'observation-space' }
  const operation = action => api.request(sourcePath, 'POST', { id: observationId, action },
    { Origin: api.origin, 'Sec-Fetch-Mode': 'cors' })
  const sources = async () => (await api.request(sourcePath)).body.sources
  assert.equal((await api.request(sourcePath, 'POST', bind, { Origin: api.origin })).status, 403)
  assert.equal((await api.request(sourcePath, 'POST', bind, { 'Sec-Fetch-Mode': 'cors' })).status, 403)
  assert.equal((await api.request(sourcePath, 'POST', { ...bind, files: ['../outside.md'] })).status, 400)
  assert.deepEqual(await sources(), [])
  assert.equal((await api.read()).revision, 0)

  const bound = await api.request(sourcePath, 'POST', bind)
  assert.equal(bound.status, 201, JSON.stringify(bound.body))
  assert.equal(bound.body.source.enabled, true)
  assert.equal(bound.body.source.directory, directory)
  const first = await api.read()
  assert.equal(excerpt(first), 'First registered sample\n')
  assert.equal(first.nodes.find(node => node.id === observationId).parentId, 'observation-space')
  const { body: native } = await api.request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'workbench_read', arguments: { mode: 'context', nodeId: 'research-question' } } })
  const repository = native.result.structuredContent.context.project.repositories[0]
  assert.equal(repository.observationId, observationId)
  assert.equal(repository.environment.node, process.version)
  assert.doesNotMatch(JSON.stringify(repository), /First registered sample/)
  assert.equal(repository.path, undefined)
  assert.equal((await operation('refresh')).status, 200)
  assert.equal((await api.read()).revision, first.revision)
  const { body: trail } = await api.request('/api/project/history')
  assert.equal(trail.entries.find(row => row.revision === first.revision).actor, 'repository')

  const archived = await api.request('/api/projects/reading-lab/export')
  const imported = await api.request('/api/projects', 'POST', { id: 'copied-project', title: 'Copied', document: archived.body })
  assert.equal(imported.status, 201)
  assert.equal(excerpt(imported.body), 'First registered sample\n')
  assert.deepEqual((await api.request('/api/repository-sources?projectId=copied-project')).body.sources, [])

  await api.patch({ nodes: [{ id: observationId, parentId: null, text: '保留用户的观察标题' },
    { id: 'prototype-ir', semantic: { ir: { version: '1', code: [{ repository: directory, path: 'README.md', revision: 'uncommitted' }] } } }] })
  for (const management of [
    { type: 'worker', id: 'reader', name: 'Reader', model: 'test', environment: 'local', capabilities: ['research'] },
    { type: 'enqueue', id: 'work', title: 'Compare basis', capability: 'research', contextIds: ['prototype-ir'] },
    { type: 'start', id: 'work' },
  ]) await api.patch({ management })

  await writeFile(file, 'Watched revision with more detail\n')
  const watched = await until(async () => {
    const world = await api.read()
    return excerpt(world) === 'Watched revision with more detail\n' && world
  })
  assert.deepEqual(watched.management.tasks[0].staleContextIds, ['prototype-ir'])
  assert.equal(watched.nodes.find(node => node.id === observationId).text, '保留用户的观察标题')
  assert.equal(watched.nodes.find(node => node.id === observationId).parentId, null)

  assert.equal((await operation('pause')).body.source.enabled, false)
  await api.close()
  const legacy = new DatabaseSync(database)
  try {
    legacy.exec('ALTER TABLE repository_source DROP COLUMN onboard')
    legacy.exec('ALTER TABLE repository_source DROP COLUMN binding_id')
  }
  finally { legacy.close() }
  await writeFile(file, 'Repository change made while paused\n')
  api = await start(database)
  const [migrated] = await sources()
  assert.equal(migrated.enabled, false)
  assert.equal(migrated.onboard, undefined)
  assert.match(migrated.bindingId, /^[\da-f-]{36}$/)
  assert.equal(excerpt(await api.read()), 'Watched revision with more detail\n')
  assert.equal((await operation('enable')).status, 200)
  assert.equal((await sources())[0].bindingId, migrated.bindingId)
  const resumed = await until(async () => {
    const world = await api.read()
    return excerpt(world) === 'Repository change made while paused\n' && world
  })
  assert.deepEqual((await operation('detach')).body, { removed: observationId })
  assert.deepEqual(await sources(), [])
  assert.equal(excerpt(await api.read()), excerpt(resumed))
  assert.equal((await api.read()).revision, resumed.revision)
  assert.equal((await api.request(sourcePath, 'POST', bind)).status, 201)
  assert.equal((await api.read()).revision, resumed.revision)

  const deleted = await api.patch({ removeNodes: [observationId] })
  await writeFile(file, 'The deleted observation must stay deleted\n')
  await until(async () => (await sources())[0]?.enabled === false)
  assert.equal((await api.read()).revision, deleted.revision)
  assert.equal(excerpt(await api.read()), undefined)
  assert.ok((await sources())[0].error)
  assert.deepEqual((await operation('detach')).body, { removed: observationId })
  assert.deepEqual(await sources(), [])
})

test('binding checks canonical mapped files even when absent from excerpts or edited after the excerpt boundary', async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'workbench-mapped-files-')))
  const directory = join(scratch, 'repository'), linked = join(directory, 'redirect')
  const file = 'logic.mjs', large = 'large.txt', unrelated = 'unmapped.mjs'
  const mappedPath = join(directory, file), backup = join(scratch, 'held-source.mjs')
  const longSource = '// Example implementation\n'.repeat(750)
  await mkdir(directory)
  await mkdir(join(scratch, 'other'))
  await symlink(join(scratch, 'other'), linked, process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(join(directory, file), longSource + 'export const result = 1\n')
  await writeFile(join(directory, large), Buffer.alloc(1024 * 1024 + 1, 120))
  await writeFile(join(directory, unrelated), 'export const unrelated = true\n')
  const api = await start(':memory:')
  t.after(async () => {
    await api.close()
    for (const path of [large, unrelated, 'redirect']) await unlink(join(directory, path))
    try {
      if ((await stat(mappedPath)).isDirectory()) await rmdir(mappedPath)
      else await unlink(mappedPath)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    try { await unlink(backup) } catch (error) { if (error.code !== 'ENOENT') throw error }
    await rmdir(directory)
    await rmdir(join(scratch, 'other'))
    await rmdir(scratch)
  })
  const mappedId = 'tracked-code'
  const questionId = 'tracking-question'
  const mapping = path => ({ repository: directory, path, revision: 'working-tree' })
  await api.patch({ nodes: [
    { id: mappedId, text: 'Tracked code', kind: 'ir', semantic: { status: 'verified', ir: { version: '1', code: [mapping(file)] } } },
    { id: questionId, text: 'Check affected research conclusion', kind: 'question', semantic: { status: 'resolved' } },
    { id: 'other-code', text: 'Other paths', kind: 'ir', semantic: { ir: { version: '1', code: [mapping(large), mapping('redirect/absent.mjs')] } } },
  ], relations: [{ id: 'question-code-basis', from: questionId, to: mappedId, meaning: 'dependsOn' }] })
  const mcp = async args => {
    const { body } = await api.request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'workbench_read', arguments: args } })
    assert.equal(body.result.isError, false, JSON.stringify(body))
    return body.result.structuredContent
  }
  const readFile = repositoryPath => mcp({ mode: 'repository', nodeId: observationId, repositoryPath }).then(body => body.file)
  const refresh = () => api.request(sourcePath, 'POST', { action: 'refresh', id: observationId })
  const report = world => world.nodes.find(node => node.id === observationId)
  const receipt = (world, path) => report(world).semantic.repository.mappedFiles.find(row => row.path === path)
  const registered = await api.request(sourcePath, 'POST', { action: 'register', id: observationId, directory, files: [file] })
  assert.equal(registered.status, 201, JSON.stringify(registered.body))
  const first = await api.read()
  const original = await readFile(file)
  assert.equal(original.mappedStatus, 'present')
  assert.equal(original.contentChecked, true)
  assert.equal((await readFile(large)).contentChecked, false)
  assert.equal((await readFile('redirect/absent.mjs')).mappedStatus, 'unavailable')
  assert.equal((await readFile(unrelated)).mappedStatus, undefined)
  assert.equal((await refresh()).status, 200)
  assert.equal((await api.read()).revision, first.revision)

  for (const management of [
    { type: 'worker', id: 'code-reader', name: 'Code reader', model: 'test', environment: 'local', capabilities: ['research'] },
    { type: 'enqueue', id: 'work', title: 'Check mapped implementation', capability: 'research', contextIds: [mappedId] },
    { type: 'start', id: 'work' },
  ]) await api.patch({ management })

  async function unavailable() {
    await rename(mappedPath, backup)
    await mkdir(mappedPath)
    assert.equal((await refresh()).status, 200)
    return until(async () => {
      const world = await api.read()
      return receipt(world, file)?.status === 'unavailable' && world
    })
  }
  async function restore() {
    await rmdir(mappedPath)
    await rename(backup, mappedPath)
    assert.equal((await refresh()).status, 200)
    return until(async () => {
      const world = await api.read()
      return receipt(world, file)?.status === 'present' && world
    })
  }
  const firstDigest = receipt(first, file).digest
  const outage = await unavailable()
  assert.deepEqual(receipt(outage, file), { path: file, status: 'unavailable', lastKnown: { status: 'present', digest: firstDigest } })
  assert.equal(outage.management.tasks[0].staleContextIds, undefined)
  assert.equal((await readFile(file)).contentChecked, false)
  assert.equal((await refresh()).status, 200)
  assert.equal((await api.read()).revision, outage.revision)
  const unchanged = await restore()
  assert.deepEqual(receipt(unchanged, file), { path: file, status: 'present', digest: firstDigest })
  assert.equal(unchanged.management.tasks[0].staleContextIds, undefined)
  assert.equal(unchanged.questionReviews, undefined)

  await unavailable()
  await writeFile(backup, longSource + 'export const result = 2\n')
  const changed = await restore()
  assert.notEqual(receipt(changed, file).digest, firstDigest)
  assert.deepEqual(changed.verificationReviews.find(review => review.id === mappedId).causes, [{ id: mappedId, change: 'repository' }])
  assert.deepEqual(changed.questionReviews.find(review => review.id === questionId).causes, [{ id: mappedId, change: 'repository' }])
  assert.deepEqual(changed.management.tasks[0].staleContextIds, [mappedId])
  const changedFile = await readFile(file)
  assert.equal(changedFile.size, original.size)
  assert.equal(changedFile.excerpt, original.excerpt)
  const manager = await mcp({ mode: 'manager' })
  assert.deepEqual(manager.tasks.items.find(task => task.id === 'work').basisChange.contextIds, [mappedId])

  const secondOutage = await unavailable()
  assert.equal(receipt(secondOutage, file).lastKnown.digest, receipt(changed, file).digest)
  await rmdir(mappedPath)
  const removed = await refresh()
  assert.equal(removed.status, 200)
  assert.equal(removed.body.source.error, null)
  const missing = await readFile(file)
  assert.equal(missing.mappedStatus, 'missing')
  assert.equal(missing.hasExcerpt, false)
  const missingWorld = await api.read()
  assert.deepEqual(receipt(missingWorld, file), { path: file, status: 'missing' })
  assert.equal(missingWorld.questionReviews.find(review => review.id === questionId).revision, missingWorld.revision)
})

test('opted-in local onboarding follows README links across restart without reassigning file provenance', { timeout: 12_000 }, async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'workbench-repository-onboarding-')))
  const directory = join(scratch, 'repository'), database = join(scratch, 'workbench.sqlite')
  const readme = 'README.md', first = 'first.md', current = 'status.md', next = 'next.md', later = 'later.md', explicit = 'manual.md'
  const files = [readme, first, current, next, later, explicit]
  const readmeWith = (...paths) => '# Reading order\n\n' + paths.map(path => `- [${path}](${path})\n`).join('')
  const write = (file, text) => writeFile(join(directory, file), text)
  await mkdir(directory)
  await write(readme, readmeWith(first, current))
  await Promise.all(files.slice(1).map(file => write(file, `# ${file}\n\nRecorded reading material.\n`)))
  let api = await start(database)
  t.after(async () => {
    await api.close()
    for (const file of files) {
      try { await unlink(join(directory, file)) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    await unlink(database)
    await rmdir(directory)
    await rmdir(scratch)
  })
  const report = world => world.nodes.find(node => node.id === observationId)
  const source = (node, path) => node?.sources?.find(row => row.repositoryFile?.path === path)
  const links = node => node?.semantic?.repository?.documentation?.links ?? []
  const status = async () => (await api.request(sourcePath)).body.sources
  const register = { action: 'register', id: observationId, directory, files: [explicit], scope: 'observation-space', onboard: true }
  const registered = await api.request(sourcePath, 'POST', register)
  assert.equal(registered.status, 201, JSON.stringify(registered.body))
  assert.deepEqual(registered.body.source.explicitFiles, [explicit])
  assert.deepEqual(registered.body.source.files, [explicit, readme, first, current])
  assert.equal(registered.body.source.onboard, true)
  const fixed = await api.request(sourcePath, 'POST', { action: 'register', id: 'manual-binding', directory, files: [readme] })
  assert.equal(fixed.status, 201)
  assert.equal(fixed.body.source.onboard, undefined)
  const initialWorld = await api.read(), initial = report(initialWorld)
  const firstId = source(initial, first).id, currentId = source(initial, current).id, manualId = source(initial, explicit).id

  await write(readme, readmeWith(next, current, first))
  await unlink(join(directory, first))
  const revised = await until(async () => {
    const node = report(await api.read())
    return source(node, next) && links(node).find(link => link.path === first)?.state === 'unavailable' && node
  })
  assert.equal(source(revised, current).id, currentId)
  assert.equal(source(revised, explicit).id, manualId)
  assert.equal(source(revised, first), undefined)
  const nextId = source(revised, next).id
  assert.notEqual(nextId, firstId)
  assert.match(nextId, /^repository-file-[\da-f-]{36}$/)
  const earlier = (await api.request('/api/project/history/' + initialWorld.revision)).body
  assert.equal(source(report(earlier), first).id, firstId)
  await until(async () => {
    const node = (await api.read()).nodes.find(row => row.id === 'manual-binding')
    return links(node).some(link => link.path === next && link.state === 'indexed') && !source(node, next)
  })

  await api.close()
  await write(readme, readmeWith(later, next, current))
  api = await start(database)
  const recovered = await until(async () => {
    const node = report(await api.read())
    return source(node, later) && !links(node).some(link => link.path === first) && node
  })
  assert.equal(recovered.parentId, 'observation-space')
  assert.equal(source(recovered, current).id, currentId)
  assert.equal(source(recovered, next).id, nextId)
  const [bound, manual] = await status()
  assert.deepEqual(bound.explicitFiles, [explicit])
  assert.deepEqual(bound.files, [explicit, readme, later, next, current])
  assert.equal(bound.error, null)
  assert.equal(manual.onboard, undefined)
  assert.deepEqual(manual.files, [readme])

  const { body: response } = await api.request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'workbench_read', arguments: { mode: 'repository', nodeId: observationId, repositoryPath: next },
  } })
  assert.equal(response.result.isError, false)
  assert.equal(response.result.structuredContent.file.location.observed.sourceId, nextId)

  const manualReferences = Array.from({ length: 19 }, (_, n) => ({ id: `manual-${n}`, label: `人工引用 ${n}` }))
  await api.patch({ nodes: [{ id: observationId, sources: [...recovered.sources, ...manualReferences] }] })
  await write(first, '# Restored file\n\nCan be indexed when there is no room for another excerpt.\n')
  await write(readme, readmeWith(later, next, current, first))
  const limited = await until(async () => {
    const node = report(await api.read())
    return links(node).some(link => link.path === first && link.state === 'indexed') && node
  })
  assert.deepEqual(limited.sources.filter(row => row.id.startsWith('manual-')), manualReferences)
  assert.equal(source(limited, explicit).id, manualId)
  assert.equal(source(limited, next).id, nextId)
  assert.equal(source(limited, first), undefined)
  assert.equal((await status())[0].error, null)
})
