import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, realpath, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { normalizeRepositoryFiles, observeRepository, publishRepository, repositoryClient,
  registerRepositorySource, watchRepository } from '../scripts/observe-repository.mjs'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { repositoryTag, validateRepositorySourceFile } from '../src/repository-observation.mjs'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../scripts/observe-repository.mjs', import.meta.url))
const projectId = 'reading-lab'
const id = 'observed-local-repository'
const entry = 'src/main.ts'
const source = 'export const name = "first draft"\n'
const revision = 'a'.repeat(40)

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workbench-observation-')))
  const directories = new Set()
  const files = new Set()
  t.after(async () => {
    for (const path of files) await unlink(path)
    for (const path of [...directories].reverse()) await rmdir(path)
    await rmdir(root)
  })
  async function ensureDirectory(folder) {
    if (folder === root || directories.has(folder)) return
    await ensureDirectory(dirname(folder))
    await mkdir(folder)
    directories.add(folder)
  }
  async function write(path, content) {
    const absolute = join(root, path)
    await ensureDirectory(dirname(absolute))
    await writeFile(absolute, content, 'utf8')
    files.add(absolute)
  }
  await write('package.json', JSON.stringify({ name: 'local-fixture', version: '0.1.0', main: entry,
    engines: { node: '>=24' }, dependencies: { library: '^1.3.0' }, devDependencies: { checker: '~4.1.0' },
    scripts: { 'verify:types': 'tsc', test: 'node --test', build: 'echo private-workflow-body', invalid: 42 } }))
  await write('secrets.json', '{}')
  await write('global.json', JSON.stringify({ sdk: { version: '10.0.100' } }))
  await write('.node-version', '24.14.1\n')
  await write('.git/HEAD', revision + '\n')
  await write(entry, source)
  await write('src/private.ts', 'export const marker = "unselected fixture content"\n')
  return { root, write }
}

async function service(t) {
  const server = createWorkbench({ database: ':memory:', hostRuntime: createDesktopRuntime })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  return { origin, request: repositoryClient(origin, projectId) }
}

test('repository CLI publishes structured evidence and refresh preserves the same edited object', async t => {
  const [{ root, write }, { origin, request }] = await Promise.all([fixture(t), service(t)])
  const invoke = async (...args) => JSON.parse((await run(process.execPath, [cli, root, ...args], { timeout: 5000 })).stdout)

  const preview = await invoke()
  assert.deepEqual(preview.source, [])
  assert.ok(preview.files.some(file => file.path === 'src/private.ts' && file.bytes > 0))
  assert.doesNotMatch(JSON.stringify(preview), /unselected fixture content/)
  assert.doesNotMatch(JSON.stringify(preview), /private-workflow-body|secrets\.json/)
  const args = ['--url', origin, '--project', projectId, '--observation', id, '--scope', 'observation-space', '--file', entry]
  assert.deepEqual(await invoke(...args), { project: projectId, revision: 1, observation: id })
  const initial = await request()
  const node = initial.nodes.find(node => node.id === id)
  assert.equal(node.kind, 'evidence')
  assert.equal(node.parentId, 'observation-space')
  assert.deepEqual(node.tags, [repositoryTag])
  assert.deepEqual(node.semantic.repository.manifests, ['global.json', 'package.json'])
  assert.deepEqual(node.semantic.repository.entrypoints, [entry])
  assert.deepEqual(node.semantic.repository.layout.entries, [
    { name: 'global.json', type: 'file' }, { name: 'package.json', type: 'file' }, { name: 'src', type: 'directory' },
  ])
  assert.deepEqual(node.semantic.repository.npmScripts, ['build', 'test', 'verify:types'])
  assert.equal(node.semantic.repository.revision, revision)
  assert.equal(node.semantic.repository.environment.dotnetSdk, '10.0.100')
  assert.deepEqual(node.semantic.repository.environment.runtimePins, [{ name: '.node-version', value: '24.14.1' }])
  assert.deepEqual(node.semantic.repository.dependencies, [
    { name: 'library', version: '^1.3.0', development: false, ecosystem: 'npm', declaredAt: 'package.json' },
    { name: 'checker', version: '~4.1.0', development: true, ecosystem: 'npm', declaredAt: 'package.json' },
  ])
  assert.deepEqual(node.sources.map(({label, excerpt}) => ({label, excerpt})), [{ label: entry, excerpt: source }])
  assert.deepEqual(node.sources[0].repositoryFile, { path: entry, truncated: false })

  const annotation = { id: 'manual-citation', label: '备注', excerpt: '保留人工证据' }
  const edited = await request({ revision: initial.revision,
    nodes: [{ id, text: '人工改写的研究证据', tags: [...node.tags, '人工标记'],
      semantic: { ...node.semantic, revalidateWhen: '测试发布时重新核验' }, sources: [...node.sources, annotation] },
      { id: 'research-question', text: '另一个独立的对象改动' }],
    positions: [{ id, x: 450 }],
  })
  const changed = 'export const name = "revised source for next observation"\n'
  await write(entry, changed)
  assert.deepEqual(await invoke(...args), { project: projectId, revision: edited.revision + 1, observation: id })
  const updated = await request()
  const matching = updated.nodes.filter(node => node.id === id)
  assert.equal(matching.length, 1)
  assert.equal(matching[0].text, '人工改写的研究证据')
  assert.deepEqual(matching[0].tags, [repositoryTag, '人工标记'])
  assert.equal(matching[0].semantic.revalidateWhen, '测试发布时重新核验')
  assert.deepEqual(matching[0].sources.find(source => source.id === annotation.id), annotation)
  assert.equal(matching[0].sources.find(source => source.label === entry).excerpt, changed)
  assert.equal(updated.positions.find(position => position.id === id).x, 450)
  assert.equal(updated.nodes.find(node => node.id === 'research-question').text, '另一个独立的对象改动')
})

test('onboarding reads declared CLI and conditional package entries without displacing README or following unsafe targets', async t => {
  const { root, write } = await fixture(t)
  const launcher = 'tools/launch.cjs'
  const module = 'lib/runtime.mjs'
  await write('package.json', JSON.stringify({ name: 'observed-package', bin: { launch: `./${launcher}` }, exports: {
    './utility': './lib/utility.mjs',
    '.': { types: './lib/runtime.d.ts', node: { import: `./${module}`, default: './lib/runtime.cjs' } },
    './private': './passwords.mjs', './extras/*': './lib/*.mjs',
  } }))
  await write('README.md', '# Package\n[接口](docs/interface.md)\n')
  await write('docs/interface.md', '# 接口说明\n')
  await write(launcher, 'throw new Error("This fixture must be read without running it")\n')
  await write(module, 'export function start() { return 42 }\n')
  await write('lib/runtime.cjs', 'exports.start = () => 42\n')
  await write('lib/runtime.d.ts', 'export declare function start(): number\n')
  await write('lib/utility.mjs', 'export const utility = 1\n')
  await write('passwords.mjs', 'export const sensitiveText = "private-sample"\n')
  const scan = await observeRepository(root, { onboard: true })
  assert.deepEqual(scan.entrypoints.slice(0, 4), [launcher, module, 'lib/runtime.cjs', 'lib/utility.mjs'])
  assert.ok(!scan.entrypoints.includes('lib/runtime.d.ts'))
  assert.deepEqual(scan.source.map(({ path }) => path), ['README.md', 'docs/interface.md', launcher, module])
  assert.match(scan.source[2].excerpt, /fixture must be read without running it/)
  assert.doesNotMatch(JSON.stringify(scan.source), /private-sample|unselected fixture content/)
  assert.equal(scan.documentation.links[0].state, 'captured')

  const pinned = Array.from({ length: 8 }, (_, index) => `manual/${index}.ts`)
  for (const path of pinned) await write(path, 'export const build = 1\n')
  const full = await observeRepository(root, { onboard: true, files: pinned })
  assert.deepEqual(full.source.filter(row => !row.automatic).map(row => row.path), pinned)
  assert.equal(full.documentation.index, 'README.md')
  assert.equal(full.documentation.links[0].state, 'indexed')
})

test('onboarding captures a bounded README reading sequence in one shared project observation', async t => {
  const [{ root, write }, { origin, request }] = await Promise.all([fixture(t), service(t)])
  const review = 'docs/02-research-status.md'
  const readme = [
    '# 人工个体示例', '', '## 阅读顺序',
    '- [初始构想和约束](./docs/01-concept.md)',
    '- **[当前研究状态](docs/02-research-status.md#当前阶段)**',
    '- [实验路线](<docs/03 experiment.md>)',
    '- [研究档案索引](docs/research/README.md)',
    '- [重复引用](docs/01-concept.md)',
    '- [尚未提交的实验设计](docs/missing.md)',
    '- [重定向的文档](alias/01-concept.md)',
    '- [外站](https://example.net/extra.md)',
    '- [向上越界](%2e%2e/outside.md)',
    '- [凭据文件](docs/secrets.md)',
    '- [程序](src/main.ts)',
    '`[行内示例](docs/in-code.md)`',
    '<!-- [隐藏说明](docs/in-comment.md) -->',
    '```md', '[语法示例](docs/example.md)', '```',
    ...Array.from({ length: 5 }, (_, i) => `- [补充阅读 ${i}](docs/addendum-${i}.md)`),
  ].join('\r\n') + '\r\n'
  await write('README.md', readme)
  await write('docs/01-concept.md', '# 构想\n区分长期状态和临时工具。\n')
  await write(review, '# 当前阶段\n竞争机制仍是候选，尚未验证。\n')
  await write('docs/03 experiment.md', '# 实验路线\n先定义同一观测条件。\n')
  await write('docs/research/README.md', ['# 研究档案', '[过往研究](prior.md)', '[对照条件](../conditions.md)',
    '[测量](measurements.md)', '[评审](review.md)', '[另存资料](archive.md)',
    '[重复链接](../01-concept.md)', '[回到根目录](../../README.md)', '[越界](../../../outside.md)',
    '[私密材料](../secrets.md)', '[其他站点](https://example.net/other.md)', ''].join('\n'))
  await write('docs/research/prior.md', '# 过往研究\n二级资料正文。\n[三跳文件](further.md)\n')
  await write('docs/conditions.md', '# 对照条件\n附上真实来源。\n')
  for (const file of ['measurements', 'review', 'archive']) await write(`docs/research/${file}.md`, `# ${file}\n正文\n`)
  await write('docs/research/further.md', '不递归到第三跳正文。\n')
  await write('docs/secrets.md', 'fixture-secret-content\n')
  for (let i = 0; i < 5; i++) await write(`docs/addendum-${i}.md`, `附录 ${i}\n`)
  const alias = join(root, 'alias')
  await symlink(join(root, 'docs'), alias, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    const invoke = async (...args) => JSON.parse((await run(process.execPath, [cli, root, ...args], { timeout: 5000 })).stdout)
    const preview = await invoke('--file', 'README.md')
    assert.deepEqual(preview.source.map(source => source.path), ['README.md'])
    assert.deepEqual(preview.documentation.links.slice(0, 6).map(({ path, line, state }) => ({ path, line, state })), [
      { path: 'docs/01-concept.md', line: 4, state: 'indexed' },
      { path: review, line: 5, state: 'indexed' },
      { path: 'docs/03 experiment.md', line: 6, state: 'indexed' },
      { path: 'docs/research/README.md', line: 7, state: 'indexed' },
      { path: 'docs/missing.md', line: 9, state: 'unavailable' },
      { path: 'alias/01-concept.md', line: 10, state: 'unavailable' },
    ])
    assert.equal(preview.documentation.links.length, 11)
    const { source: binding } = await invoke('--onboard', '--bind', '--url', origin, '--project', projectId, '--observation', id)
    assert.deepEqual(binding.files, ['README.md', 'docs/01-concept.md', review, 'docs/03 experiment.md',
      'docs/research/README.md', 'docs/addendum-0.md', 'docs/addendum-1.md', 'docs/addendum-2.md',
      'docs/research/prior.md', 'docs/conditions.md', 'docs/research/measurements.md', 'docs/research/review.md', entry])
    const initial = await request()
    const observation = initial.nodes.find(node => node.id === id)
    const reviewSource = observation.sources.find(source => source.repositoryFile.path === review)
    assert.deepEqual(observation.semantic.repository.documentation.links.find(link => link.path === review),
      { path: review, label: '当前研究状态', line: 5, state: 'captured' })
    assert.equal(observation.semantic.repository.documentation.links.find(link => link.path === 'docs/addendum-4.md').state, 'indexed')
    assert.deepEqual(observation.semantic.repository.documentation.links.filter(link => link.from), [
      { path: 'docs/research/prior.md', label: '过往研究', line: 2, state: 'captured', from: 'docs/research/README.md' },
      { path: 'docs/conditions.md', label: '对照条件', line: 3, state: 'captured', from: 'docs/research/README.md' },
      { path: 'docs/research/measurements.md', label: '测量', line: 4, state: 'captured', from: 'docs/research/README.md' },
      { path: 'docs/research/review.md', label: '评审', line: 5, state: 'captured', from: 'docs/research/README.md' },
      { path: 'docs/research/archive.md', label: '另存资料', line: 6, state: 'indexed', from: 'docs/research/README.md' },
    ])
    assert.doesNotMatch(JSON.stringify(observation.sources), /fixture-secret-content|不递归到第三跳正文/)

    const submit = async (path, body) => {
      const response = await fetch(origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      assert.equal(response.status, 200)
      return response.json()
    }
    const mcp = async parameters => {
      const { result } = await submit('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'workbench_read', arguments: { projectId, ...parameters } } })
      assert.equal(result.isError, false, result.structuredContent?.error)
      return result.structuredContent
    }
    const { documentation } = await mcp({ mode: 'repository', nodeId: id })
    assert.equal(documentation.index, 'README.md')
    assert.equal(documentation.indexSourceId, observation.sources[0].id)
    assert.equal(documentation.links.find(link => link.path === review).sourceId, reviewSource.id)
    const { file } = await mcp({ mode: 'repository', nodeId: id, repositoryPath: review })
    assert.equal(file.location.observed.sourceId, reviewSource.id)
    assert.match(file.excerpt, /候选，尚未验证/)
    const { file: observedEntry } = await mcp({ mode: 'repository', nodeId: id, repositoryPath: entry })
    assert.equal(observedEntry.excerpt, source)
    assert.equal(observedEntry.location.path, entry)
    const nested = documentation.links.find(link => link.path === 'docs/research/prior.md')
    const { file: cited } = await mcp({ mode: 'repository', nodeId: id, repositoryPath: nested.path })
    const { file: parent } = await mcp({ mode: 'repository', nodeId: id, repositoryPath: nested.from })
    assert.equal(nested.sourceId, cited.location.observed.sourceId)
    assert.equal(nested.fromSourceId, parent.location.observed.sourceId)
    assert.match(cited.excerpt, /二级资料正文/)
    assert.equal(parent.excerpt.split('\n')[nested.line - 1], '[过往研究](prior.md)')
    const context = await mcp({ mode: 'manager' })
    const summary = context.context.project.repositories[0].documentation
    assert.equal(summary.links.find(link => link.path === review).sourceId, reviewSource.id)
    assert.match(summary.links.find(link => link.path === review).excerpt, /候选，尚未验证/)
    assert.equal(summary.linkedDocumentCount, 5)
    assert.equal((await request()).revision, initial.revision)

    await write(review, '# 当前阶段\n新增验证条件，结论仍待确认。\n')
    await write('README.md', readme + '- [后来加入的链接](docs/research/prior.md)\r\n')
    await submit('/api/repository-sources?projectId=' + projectId, { action: 'refresh', id })
    const updated = await request()
    assert.ok(updated.revision > initial.revision)
    assert.equal(updated.nodes.filter(node => node.id === id).length, 1)
    const after = await mcp({ mode: 'repository', nodeId: id })
    assert.equal(after.documentation.links.find(link => link.path === review).sourceId, reviewSource.id)
    assert.equal(after.documentation.links.find(link => link.path === 'docs/research/prior.md').state, 'indexed')
  } finally { await unlink(alias) }
})

test('repository watcher publishes on real tracked edits and skips identical observations', async t => {
  const [{ root, write }, { request }] = await Promise.all([fixture(t), service(t)])
  const signals = new EventEmitter()
  const stop = new AbortController()
  const nextScan = () => once(signals, 'scan', { signal: AbortSignal.timeout(4000) })
  const firstScan = nextScan()
  const running = watchRepository(root, async () => {
    const scan = await observeRepository(root, { files: [entry] })
    signals.emit('scan', await publishRepository(request, scan, { id }))
  }, { signal: stop.signal, delay: 25, onError: error => signals.emit('error', Error(error)) })
  try {
    assert.deepEqual((await firstScan)[0], { project: projectId, revision: 1, observation: id })
    const changed = 'export const name = "a new value from a real file event"\n'
    const nextWrite = nextScan()
    await write(entry, changed)
    assert.deepEqual((await nextWrite)[0], { project: projectId, revision: 2, observation: id })
    const saved = await request()
    const evidence = saved.nodes.find(node => node.id === id)
    assert.equal(evidence.sources[0].excerpt, changed)
    assert.equal(evidence.semantic.repository.files.find(file => file.path === entry).bytes, Buffer.byteLength(changed))

    const unchanged = nextScan()
    await write('src/runtime.log', 'The scan ignores this file type.\n')
    assert.equal((await unchanged)[0], null)
    assert.equal((await request()).revision, saved.revision)
  } finally {
    stop.abort()
    await running
  }
})

test('observes direct npm dependencies without emitting URLs or reading redirected or mismatched installed metadata', async t => {
  const { root, write } = await fixture(t)
  const json = (path, value) => write(path, JSON.stringify(value))
  const hiddenUrl = 'https://user:observation-sentinel@packages.invalid/private'
  await json('package.json', { dependencies: {
    library: '^1.3.0-beta.1', '@scope/engine': '>=2.0.0 <3.0.0',
    remote: hiddenUrl, alias: 'npm:other@1.0.0', redirected: '^5.0.0',
    '../outside': '1.0.0', '@../file': '1.0.0', secrets: '6.0.0',
  }, devDependencies: { checker: '~4.1.0' } })
  await json('package-lock.json', { lockfileVersion: 3, packages: {
    'node_modules/library': { version: '1.4.2', resolved: hiddenUrl, integrity: 'observation-sentinel' },
    'node_modules/@scope/engine': { version: '2.2.0' },
    'node_modules/remote': { version: hiddenUrl },
    'node_modules/alias': { name: 'other', version: '1.0.0' },
    'node_modules/redirected': { version: '5.0.1', link: true },
    'node_modules/another': { version: '1.0.0' },
    'node_modules/checker': { version: '4.1.2' },
  } })
  await json('node_modules/library/package.json', { name: 'library', version: '1.4.3', description: 'observation-sentinel' })
  await json('node_modules/@scope/engine/package.json', { name: '@scope/engine', version: '2.2.0' })
  await json('node_modules/alias/package.json', { name: 'other', version: '1.0.0' })
  await json('node_modules/secrets/package.json', { name: 'secrets', version: '6.0.0' })
  await json('local-store/package.json', { name: 'redirected', version: '5.1.0' })
  const redirected = join(root, 'node_modules', 'redirected')
  await symlink(join(root, 'local-store'), redirected, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    const scan = await observeRepository(root, { requireCanonical: true })
    const dependency = name => scan.dependencies.find(row => row.name === name)
    assert.equal(scan.dependencies.length, 7)
    assert.deepEqual(dependency('library'), { name: 'library', version: '^1.3.0-beta.1', development: false,
      ecosystem: 'npm', declaredAt: 'package.json',
      locked: { version: '1.4.2', path: 'package-lock.json' },
      installed: { version: '1.4.3', path: 'node_modules/library/package.json' } })
    assert.deepEqual(dependency('@scope/engine').installed, { version: '2.2.0', path: 'node_modules/@scope/engine/package.json' })
    assert.equal(dependency('checker').development, true)
    assert.equal(dependency('remote').version, null)
    assert.equal(dependency('remote').locked, undefined)
    assert.equal(dependency('alias').locked, undefined)
    assert.equal(dependency('alias').installed, undefined)
    assert.equal(dependency('redirected').installed, undefined)
    assert.equal(dependency('secrets').installed, undefined)
    assert.equal(dependency('another'), undefined)
    assert.equal(scan.package.dependencies.library, dependency('library').version)
    assert.doesNotMatch(JSON.stringify(scan), /observation-sentinel/)

    await json('npm-shrinkwrap.json', { lockfileVersion: 1, dependencies: { library: { version: '1.3.9' } } })
    const precedence = await observeRepository(root)
    assert.deepEqual(precedence.dependencies.find(row => row.name === 'library').locked,
      { version: '1.3.9', path: 'npm-shrinkwrap.json' })
  } finally { await unlink(redirected) }
})

test('reads root NuGet declarations with a single agreeing direct lock result across targets', async t => {
  const { root, write } = await fixture(t)
  await write('Lab.csproj', [
    '<?xml version="1.0"?>',
    '<Project Sdk="Microsoft.NET.Sdk">',
    '  <ItemGroup>',
    '    <!-- <PackageReference Include="Commented" Version="1.0.0" /> -->',
    '    <PackageReference Include="System.Sample" Version="[1.0.0, 2.0.0)" />',
    '    <PackageReference Include="TargetSensitive"><Version>3.0.0-beta</Version></PackageReference>',
    '    <PackageReference Include="Centralized" Version="$(UnresolvedProperty)" />',
    '    <PackageReference Include="DirectConditional" Condition="\'$(UseThis)\' == \'true\'" Version="4.0.0" />',
    '  </ItemGroup>',
    '  <ItemGroup Condition="\'$(TargetFramework)\' == \'net9.0\'">',
    '    <PackageReference Include="GroupConditional" Version="3.0.0" />',
    '  </ItemGroup>',
    '</Project>',
  ].join('\n'))
  await write('packages.lock.json', JSON.stringify({ version: 1, dependencies: {
    'net9.0': { 'system.sample': { type: 'Direct', resolved: '1.5.0' }, TargetSensitive: { type: 'Direct', resolved: '3.0.1' } },
    'net10.0': { 'System.Sample': { type: 'Direct', resolved: '1.5.0' }, TargetSensitive: { type: 'Direct', resolved: '3.0.2' } },
  } }))
  const scan = await observeRepository(root)
  assert.deepEqual(scan.dependencies.filter(row => row.ecosystem === 'nuget'), [
    { name: 'System.Sample', version: '[1.0.0, 2.0.0)', development: false, ecosystem: 'nuget', declaredAt: 'Lab.csproj',
      locked: { version: '1.5.0', path: 'packages.lock.json' } },
    { name: 'TargetSensitive', version: '3.0.0-beta', development: false, ecosystem: 'nuget', declaredAt: 'Lab.csproj' },
    { name: 'Centralized', version: null, development: false, ecosystem: 'nuget', declaredAt: 'Lab.csproj' },
  ])
})

test('watch refresh checks direct locally installed metadata under the otherwise ignored dependency tree', async t => {
  const { root, write } = await fixture(t)
  const installed = 'node_modules/library/package.json'
  const save = version => write(installed, JSON.stringify({ name: 'library', version }))
  await save('1.3.0')
  const events = new EventEmitter()
  const stop = new AbortController()
  const next = () => once(events, 'observed', { signal: AbortSignal.timeout(4000) })
  const initial = next()
  const running = watchRepository(root, async () => {
    const scan = await observeRepository(root, { requireCanonical: true })
    events.emit('observed', scan.dependencies.find(row => row.name === 'library').installed.version)
  }, { signal: stop.signal, delay: 25, onError: error => events.emit('error', Error(error)) })
  try {
    assert.deepEqual(await initial, ['1.3.0'])
    const changed = next()
    await save('1.3.1')
    assert.deepEqual(await changed, ['1.3.1'])
  } finally {
    stop.abort()
    await running
  }
})

test('repository excerpts preserve exact long paths and only complete lines at both capture limits', async t => {
  const [{ root, write }, { request }] = await Promise.all([fixture(t), service(t)])
  const path = 'topic-'.repeat(27) + 'README.md'
  const complete = '# Recorded heading\r\nAn entire line.\r\n'
  const document = complete + 'x'.repeat(4200)
  const observe = () => observeRepository(root, { files: [path], requireCanonical: true })
  await write(path, document)
  const fromShorterFile = await observe()
  assert.deepEqual(fromShorterFile.source[0], { path, excerpt: document, truncated: false })
  assert.ok(fromShorterFile.files.some(file => file.path === path))
  await publishRepository(request, fromShorterFile, { id })
  const [captured] = (await request()).nodes.find(node => node.id === id).sources
  assert.equal(captured.label, path.slice(0, 160))
  assert.deepEqual(captured.repositoryFile, { path, truncated: true })
  assert.equal(captured.excerpt, complete)

  await write(path, complete + 'y'.repeat(20_000))
  const fromLongerFile = await observe()
  assert.deepEqual(fromLongerFile.source[0], { path, excerpt: complete, truncated: true })
  await write(path, 'z'.repeat(20_000))
  const noCompleteLine = await observe()
  assert.deepEqual(noCompleteLine.source[0], { path, excerpt: '', truncated: true })
  await publishRepository(request, noCompleteLine, { id })
  const [empty] = (await request()).nodes.find(node => node.id === id).sources
  assert.equal(empty.excerpt, '')
  assert.deepEqual(empty.repositoryFile, { path, truncated: true })

  for (const invalid of ['../outside.md', 'src\\path.md', '/absolute.md', 'branch:file.md', 'src/./file.md']) {
    assert.throws(() => validateRepositorySourceFile({ path: invalid, truncated: true }), /仓库相对路径/)
  }
})

test('the bind CLI sends one loopback registration with a canonical path and exits', async t => {
  const { root } = await fixture(t)
  const aliasDir = await mkdtemp(join(tmpdir(), 'workbench-bound-root-'))
  const alias = join(aliasDir, 'checkout')
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  t.after(async () => { await unlink(alias); await rmdir(aliasDir) })
  const requests = []
  const source = { id, directory:root, files:[entry], scope:'observation-space', enabled:true,
    lastCheckedAt:null, lastChangedAt:null, error:null }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ method:req.method, url:req.url, contentType:req.headers['content-type'], fetchMode:req.headers['sec-fetch-mode'],
      body:JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(201, { 'Content-Type':'application/json' })
    res.end(JSON.stringify({ source }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const args = [cli, alias, '--bind', '--url', origin, '--project', projectId, '--observation', id,
    '--scope', 'observation-space', '--file', 'src\\main.ts', '--file', entry]
  const result = JSON.parse((await run(process.execPath, args, { timeout:5000 })).stdout)
  assert.deepEqual(result, { source })
  assert.deepEqual(requests, [{ method:'POST', url:`/api/repository-sources?projectId=${projectId}`,
    contentType:'application/json', fetchMode:undefined,
    body:{ action:'register', id, directory:root, files:[entry], scope:'observation-space' } }])
  await assert.rejects(run(process.execPath, [...args, '--watch']), error => /选择一种/.test(error.stderr))
  assert.equal(requests.length, 1)
  await assert.rejects(registerRepositorySource(origin, projectId, { id, directory:root, files:['.env'] }), /非凭据文件/)
  await assert.rejects(registerRepositorySource('http://localhost:4317', projectId, { id, directory:root }), /本机 HTTP/)
  assert.equal(requests.length, 1)
})

test('persistent scans fence redirected roots, linked excerpts and credential paths', async t => {
  const { root, write } = await fixture(t)
  const aliasDir = await mkdtemp(join(tmpdir(), 'workbench-redirected-root-'))
  const alias = join(aliasDir, 'checkout')
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  t.after(async () => { await unlink(alias); await rmdir(aliasDir) })
  const linkedSource = join(root, 'linked-source')
  await symlink(join(root, 'src'), linkedSource, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    assert.equal((await observeRepository(root, { files:[entry], requireCanonical:true })).source[0].path, entry)
    assert.equal((await observeRepository(alias)).repository.path, root)
    await assert.rejects(observeRepository(alias, { requireCanonical:true }), /目录已改变/)
    await assert.rejects(watchRepository(alias, () => assert.fail('redirected watcher collected'), { requireCanonical:true }), /目录已改变/)
    await assert.rejects(observeRepository(root, { files:['linked-source/main.ts'], requireCanonical:true }), /无法读取/)
    for (const file of ['../private.mjs', 'src/.env.local', 'src/private.pem', 'src/main.ts:hidden', 'C:/private.mjs']) {
      assert.throws(() => normalizeRepositoryFiles(root, [file]), /非凭据文件/)
    }
    await write('.env', 'LOCAL_SENTINEL=fixture\n')
    await write('package.json', JSON.stringify({ main:'.env', module:'src/main.ts' }))
    const scan = await observeRepository(root, { requireCanonical:true })
    assert.deepEqual(scan.entrypoints, [entry])
    assert.doesNotMatch(JSON.stringify(scan), /LOCAL_SENTINEL/)
  } finally { await unlink(linkedSource) }
})

test('a bound refresh cannot recreate evidence removed during an optimistic revision retry', async t => {
  const { root, write } = await fixture(t)
  const { request } = await service(t)
  await publishRepository(request, await observeRepository(root, { files:[entry] }), { id })
  await write(entry, 'export const changed = 3\n')
  const nextScan = await observeRepository(root, { files:[entry] })
  let attempts = 0
  const concurrentRemoval = async body => {
    if (body) {
      attempts += 1
      await request({ revision:body.revision, removeNodes:[id] })
    }
    return request(body)
  }
  await assert.rejects(publishRepository(concurrentRemoval, nextScan, { id, scope:null, requireExisting:true }), /对象已不存在/)
  assert.equal(attempts, 1)
  assert.equal((await request()).nodes.some(node => node.id === id), false)
})
