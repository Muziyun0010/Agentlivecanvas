import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { hasCodexOnPath, hasWindowsManagedHooks, inspectLocalWorkerRuntime } from '../server-worker-diagnostics.mjs'

test('the local check finds an eligible PATH file without launching it and distinguishes managed hooks', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-worker-check-'))
  const executable = join(directory, process.platform === 'win32' ? 'codex.exe' : 'codex')
  const policy = join(directory, 'requirements.toml')
  await writeFile(policy, '[features]\nhooks = false\n')
  t.after(async () => { await unlink(policy); await rmdir(directory) })
  const inspectHooks = () => hasWindowsManagedHooks([policy])
  const inspectCodex = () => hasCodexOnPath(`.${delimiter}${directory}`)
  assert.deepEqual(await inspectLocalWorkerRuntime({ inspectHooks, inspectCodex }), {
    managedHooks: 'not-detected', cli: 'not-found',
  })
  await mkdir(executable)
  assert.equal(await inspectCodex(), false)
  await rmdir(executable)
  await writeFile(executable, 'metadata-only fixture', { mode: 0o700 })
  try {
    await writeFile(policy, '[hooks.Stop]\nmarker = "policy details are private"\n')
    assert.deepEqual(await inspectLocalWorkerRuntime({ inspectHooks, inspectCodex }), {
      managedHooks: 'required', cli: 'found',
    })
  } finally { await unlink(executable) }
})

test('only same-origin local GET can inspect the runtime and the result leaves execution state intact', async t => {
  let policyReadable = true
  let inspected = 0
  const workerRuntimeDiagnostic = () => inspectLocalWorkerRuntime({
    async inspectHooks() {
      inspected++
      if (policyReadable) return true
      throw new Error('Private policy file pathname')
    },
    async inspectCodex() {
      if (policyReadable) return false
      throw new Error('Private executable pathname')
    },
  })
  const server = createWorkbench({ database: ':memory:', hostRuntime: createDesktopRuntime, workerRuntimeDiagnostic })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const route = origin + '/api/management/local-worker-check'
  const before = await (await fetch(origin + '/api/project')).json()
  const listeners = async () => (await (await fetch(origin + '/api/collaboration')).json()).workerListeners
  const beforeListeners = await listeners()
  for (const method of ['POST', 'HEAD']) {
    const refused = await fetch(route, { method, body: method === 'POST' ? '{}' : undefined })
    assert.equal(refused.status, 405)
    assert.equal(refused.headers.get('Allow'), 'GET')
  }
  assert.equal((await fetch(route, { headers: { Origin: 'https://unrelated.example' } })).status, 403)
  assert.equal((await fetch(route, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
  assert.equal((await fetch(route + '?workspace=user-input')).status, 400)
  assert.equal(inspected, 0)

  const accepted = await fetch(route, { headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await accepted.json(), { managedHooks: 'required', cli: 'not-found' })
  policyReadable = false
  assert.deepEqual(await (await fetch(route)).json(), { managedHooks: 'unreadable', cli: 'unreadable' })
  assert.equal(inspected, 2)
  assert.deepEqual(await listeners(), beforeListeners)
  assert.deepEqual(await (await fetch(origin + '/api/project')).json(), before)
})
