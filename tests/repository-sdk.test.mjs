import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { registerWorker, workerClient } from '../scripts/workbench-worker.mjs'
import { sdkBindingStatuses, sdkVersionMatches } from '../src/repository-sdk.mjs'
import { buildResearchContext } from '../src/research-context.mjs'

test('SDK versions distinguish exact pins, prereleases, compatible ranges and unsupported syntax', () => {
  assert.equal(sdkVersionMatches('^0.2.1', '0.2.4', 'npm'), true)
  assert.equal(sdkVersionMatches('^0.2.1', '0.3.1', 'npm'), false)
  assert.equal(sdkVersionMatches('^0.0.1', '0.0.2', 'npm'), false)
  assert.equal(sdkVersionMatches('>=1.2.3-beta.2 <2.0.0', '1.2.3-beta.10', 'npm'), true)
  assert.equal(sdkVersionMatches('>=1.2.3-beta.2 <2.0.0', '1.2.4-beta.1', 'npm'), false)
  assert.equal(sdkVersionMatches('1.2.3 || ~2.1.0', '2.1.7', 'npm'), true)
  assert.equal(sdkVersionMatches('latest', '2.1.7', 'npm'), undefined)
  assert.equal(sdkVersionMatches('[13.0.3,14.0)', '13.0.3', 'nuget'), true)
  assert.equal(sdkVersionMatches('[13.0.3,14.0)', '14.0.0', 'nuget'), false)
  assert.equal(sdkVersionMatches('[13.0]', '13.0.0', 'nuget'), true)
  assert.equal(sdkVersionMatches('(,14.0]', '14.0.0.1', 'nuget'), false)
})

test('a watched installed SDK change reaches its IR, an active Worker basis, the Manager and the shared context', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-sdk-'))
  const packages = join(directory, 'node_modules'), dependency = join(packages, 'sample-sdk')
  const packageJson = join(directory, 'package.json'), installed = join(dependency, 'package.json')
  const lock = join(directory, 'package-lock.json')
  await mkdir(packages)
  await mkdir(dependency)
  const persist = (file, value) => writeFile(file, JSON.stringify(value))
  await persist(packageJson, { dependencies: { 'sample-sdk': '^1.0.0', 'other-sdk': '3.0.0' } })
  await persist(lock, { lockfileVersion: 3, packages: { 'node_modules/sample-sdk': { version: '1.2.0' },
    'node_modules/other-sdk': { version: '3.0.0' } } })
  await persist(installed, { name: 'sample-sdk', version: '1.2.0' })
  const server = createWorkbench({ database: ':memory:', hostRuntime: createDesktopRuntime })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    for (const file of [installed, lock, packageJson]) await unlink(file)
    for (const path of [dependency, packages, directory]) await rmdir(path)
  })
  const url = `http://127.0.0.1:${server.address().port}`
  const request = async (path, method, data) => {
    const response = await new Promise((resolve, reject) => {
      const outgoing = httpRequest(url + path, { method, headers: { 'Content-Type': 'application/json' } }, resolve)
      outgoing.on('error', reject)
      outgoing.end(data === undefined ? undefined : JSON.stringify(data))
    })
    const body = []
    for await (const chunk of response) body.push(chunk)
    const result = JSON.parse(Buffer.concat(body).toString('utf8'))
    assert.ok(response.statusCode < 400, JSON.stringify(result))
    return result
  }
  const read = () => request('/api/project', 'GET')
  const patch = async update => request('/api/project', 'PATCH', { revision: (await read()).revision, ...update })
  const bind = await request('/api/repository-sources', 'POST', { action: 'register', id: 'local-repo', directory })
  const binding = { ecosystem: 'npm', package: 'sample-sdk', repository: bind.source.directory, version: '^1.0.0',
    symbol: 'createResearch', signature: '(seed: number) => Research', import: 'import { createResearch } from "sample-sdk"',
    verification: 'verified', provenance: 'Local SDK sample was compiled against 1.2.0', evidence: { objectId: 'api-proof', sourceId: 'signature' } }
  const otherBinding = { ...binding, package: 'other-sdk', version: '3.0.0', symbol: 'other' }
  await patch({ nodes: [
    { id: 'api-proof', kind: 'evidence', text: 'API declaration', sources: [{ id: 'signature', label: 'Declaration', excerpt: 'createResearch(seed)' }] },
    { id: 'design-sdk', kind: 'ir', text: 'Design backed by SDK', semantic: { ir: { version: '1', bindings: [binding] } } },
    { id: 'other-design', kind: 'ir', text: 'Unrelated SDK', semantic: { ir: { version: '1', bindings: [otherBinding] } } },
  ] })
  const getBinding = world => buildResearchContext(world, { selectionIds: ['design-sdk'] }).local.artifacts[0].semantic.ir.bindings[0]
  assert.equal(getBinding(await read()).status.state, 'current')
  const client = workerClient(url, (await read()).id)
  const worker = { workerId: 'runner' }
  await registerWorker(client, worker)
  await patch({ management: { type: 'enqueue', id: 'sdk-job', title: 'Use SDK', capability: 'research', contextIds: ['design-sdk'] } })
  await patch({ management: { type: 'start', id: 'sdk-job', workerId: 'runner', leaseId: 'sdk-lease' } })
  await persist(installed, { name: 'sample-sdk', version: '2.0.0' })
  let world
  for (let attempt = 0; attempt < 120; attempt++) {
    world = await read()
    if (world.management.tasks[0].staleContextIds?.includes('design-sdk')) break
    await sleep(25)
  }
  assert.deepEqual(world.management.tasks[0].staleContextIds, ['design-sdk'])
  assert.equal(world.management.tasks[0].status, 'running')
  const changed = getBinding(world)
  assert.equal(changed.signature, binding.signature)
  assert.deepEqual(changed.status, { state: 'changed', reason: 'version-mismatch', basis: 'installed',
    observedVersion: '2.0.0', lockedVersion: '1.2.0', observationId: 'local-repo' })
  assert.equal(sdkBindingStatuses(world.nodes, [otherBinding])[0].state, 'current')
  const taskReview = await patch({ management: { type: 'review', id: 'assess-sdk-job' } })
  assert.equal(taskReview.management.decisions.at(-1).proposal.taskId, 'sdk-job')
  await patch({ management: { type: 'taskReview', id: 'sdk-job', decisionId: 'retain-basis',
    observedRevision: world.management.tasks[0].staleRevision, disposition: 'continue' } })
  const nextReview = await patch({ management: { type: 'review', id: 'assess-sdk-change' } })
  assert.match(nextReview.management.decisions.at(-1).proposal.title, /sample-sdk/)
  assert.match(nextReview.management.decisions.at(-1).reason, /2\.0\.0/)
})
