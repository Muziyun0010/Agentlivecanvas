import assert from 'node:assert/strict'
import test from 'node:test'
import { observeManagementChanges } from '../src/management.mjs'
import { semanticRevisionChanges, validateSemantic } from '../src/project-semantics.mjs'
import { changedRepositoryIR, repositoryIRFiles, repositoryIRIndex, retainMappedFileProof } from '../src/repository-ir.mjs'

const firstDate = '2026-12-06T08:00:00.000Z'
const laterDate = '2026-12-06T08:30:00.000Z'
const revision = 'a'.repeat(40)
const otherRevision = 'b'.repeat(40)
const path = 'src/engine.mjs'

function observation(id, directory, excerpt) {
  return { id, kind: 'evidence', text: '仓库观察',
    semantic: { observedAt: firstDate, repository: { name: 'Project', path: directory, revision,
      files: [{ path, bytes: 48, modifiedAt: firstDate }] } },
    sources: excerpt ? [{ id: 'repository-file-0', label: path, excerpt }] : [] }
}

function ir(id, repository, location = path, mapped = revision) {
  return { id, kind: 'ir', text: id, semantic: { checkedAt: firstDate, ir: { version: '1',
    code: [{ repository, path: location, revision: mapped }] } } }
}

function fixture() {
  return {
    revision: 4,
    nodes: [observation('repo-a', 'C:\\Research\\Project', 'status = 1'),
      observation('repo-b', 'D:\\Prototype\\Project'),
      ir('mapped-a', 'c:/research/Project/', 'src/ENGINE.mjs', revision.slice(0, 8)),
      ir('mapped-b', 'D:\\Prototype\\Project', path, otherRevision),
      ir('ambiguous', 'Project'), ir('outside-sample', 'C:\\Research\\Project', 'src/other.mjs'),
      { id: 'alias-a', sourceId: 'mapped-a' }, { id: 'delivery', kind: 'question', semantic: { status: 'deferred' } }],
    relations: [{ id: 'needs-engine', meaning: 'dependsOn', from: 'delivery', to: 'alias-a' }],
    management: { reviewEnabled: false, workers: [], tasks: [
      { id: 'mapped-worker', status: 'running', contextIds: ['mapped-a'] },
      { id: 'delivery-worker', status: 'running', contextIds: ['delivery'] },
      { id: 'unrelated-worker', status: 'running', contextIds: ['mapped-b'] },
    ] },
  }
}

test('the repository file index uses repository identity and path, with honest revision and sample statuses', () => {
  const world = fixture()
  const a = world.nodes[0]
  a.semantic.repository.files[0].modifiedAt = laterDate
  const index = repositoryIRIndex(world.nodes)
  const aFiles = repositoryIRFiles(index.get(a.id))
  assert.deepEqual(aFiles.map(file => [file.path, Boolean(file.file), file.mappings.map(link => link.node.id)]), [
    ['src/engine.mjs', true, ['mapped-a']], ['src/other.mjs', false, ['outside-sample']],
  ])
  assert.equal(aFiles[0].mappings[0].revision, 'match')
  assert.equal(aFiles[0].mappings[0].modifiedAfterCheck, true)
  const [b] = repositoryIRFiles(index.get('repo-b'))
  assert.deepEqual(b.mappings.map(({ node, revision }) => [node.id, revision]), [['mapped-b', 'different']])

  const alone = repositoryIRIndex(world.nodes.filter(node => node.id !== 'repo-b'))
  assert.deepEqual(repositoryIRFiles(alone.get(a.id))[0].mappings.map(mapping => mapping.node.id), ['mapped-a', 'ambiguous'])
  const posix = repositoryIRIndex([observation('posix', '/work/project'), ir('wrong-case', '/work/project', 'src/Engine.mjs')])
  assert.equal(repositoryIRFiles(posix.get('posix')).find(file => file.path === path).mappings.length, 0)
})

test('metadata refresh, timestamp-only changes and scan coverage do not invalidate any IR or Worker', () => {
  const prior = fixture()
  const refreshed = structuredClone(prior)
  const [a] = refreshed.nodes
  a.semantic.observedAt = laterDate
  a.semantic.repository.files[0].modifiedAt = laterDate
  assert.deepEqual(semanticRevisionChanges(prior, refreshed), { changed: [], affected: [], reactivatable: [] })
  a.semantic.repository.files = []
  a.sources = []
  assert.deepEqual(semanticRevisionChanges(prior, refreshed), { changed: [], affected: [], reactivatable: [] })
  assert.deepEqual(observeManagementChanges(prior, refreshed), refreshed.management)

  a.sources.push({ id: 'manual-note', label: '研究备注', excerpt: '人工记录' })
  assert.deepEqual(semanticRevisionChanges(prior, refreshed).changed, [{ id: 'repo-a', change: 'updated' }])
})

test('mapped removal requires positive prior evidence and a direct missing check', () => {
  const prior = fixture()
  const tracked = prior.nodes[0].semantic.repository
  const checked = structuredClone(prior)
  const repository = checked.nodes[0].semantic.repository
  repository.mappedFiles = [{ path, status: 'present', digest: '3'.repeat(64) }]
  assert.deepEqual(changedRepositoryIR(prior.nodes, checked.nodes), [])

  repository.files = []
  checked.nodes[0].sources = []
  repository.mappedFiles = [{ path, status: 'unavailable' }]
  assert.deepEqual(changedRepositoryIR(prior.nodes, checked.nodes), [])
  repository.mappedFiles = [{ path, status: 'missing' }]
  assert.deepEqual(changedRepositoryIR(prior.nodes, checked.nodes), [
    { observationId: 'repo-a', path, mappedIds: ['mapped-a'] },
  ])

  tracked.mappedFiles = [{ path, status: 'present', digest: '3'.repeat(64) }]
  repository.mappedFiles = []
  assert.deepEqual(changedRepositoryIR(prior.nodes, checked.nodes), [])
  repository.mappedFiles = [{ path: 'src/other.mjs', status: 'missing' }]
  assert.deepEqual(changedRepositoryIR(prior.nodes, checked.nodes), [])
})

test('temporary mapped file outages retain only proven receipts for the same repository and path', () => {
  const present = { path, status: 'present', digest: '1'.repeat(64) }
  const missing = { path, status: 'missing' }
  const unavailable = { path, status: 'unavailable' }
  const initial = fixture()
  initial.nodes[0].semantic.repository.mappedFiles = [present]
  const before = initial.nodes[0].semantic.repository
  const outage = structuredClone(initial)
  const node = outage.nodes[0]
  node.sources = []
  const reading = { ...before, files: [], mappedFiles: [unavailable, { ...unavailable, path: 'src/elsewhere.mjs' }] }
  node.semantic.repository = retainMappedFileProof(before, reading)
  assert.deepEqual(node.semantic.repository.mappedFiles, [
    { ...unavailable, lastKnown: { status: 'present', digest: present.digest } }, reading.mappedFiles[1],
  ])
  assert.deepEqual(retainMappedFileProof(node.semantic.repository, reading), node.semantic.repository)
  assert.deepEqual(retainMappedFileProof({ ...before, path: 'D:\\Other' }, reading), reading)
  assert.deepEqual(changedRepositoryIR(initial.nodes, outage.nodes), [])

  const recover = receipt => {
    const later = structuredClone(outage)
    later.nodes[0].semantic.repository = retainMappedFileProof(node.semantic.repository, { ...reading, mappedFiles: [receipt] })
    assert.deepEqual(later.nodes[0].semantic.repository.mappedFiles, [receipt])
    return changedRepositoryIR(outage.nodes, later.nodes)
  }
  assert.deepEqual(recover(present), [])
  const impact = [{ observationId: 'repo-a', path, mappedIds: ['mapped-a'] }]
  assert.deepEqual(recover({ ...present, digest: '2'.repeat(64) }), impact)
  assert.deepEqual(recover(missing), impact)

  const fromMissing = { ...reading, mappedFiles: [missing] }
  node.semantic.repository = retainMappedFileProof(fromMissing, reading)
  assert.deepEqual(node.semantic.repository.mappedFiles[0], { ...unavailable, lastKnown: { status: 'missing' } })
  assert.deepEqual(recover(missing), [])
  assert.deepEqual(recover(present), impact)
})

test('an observed checkout move invalidates matching Git pins even without sampled file differences', () => {
  const prior = fixture()
  prior.nodes.push(ir('working-tree', 'C:\\Research\\Project', path, 'working-tree'),
    ir('already-different', 'C:\\Research\\Project', path, 'c'.repeat(40)))
  const updated = structuredClone(prior)
  updated.revision++
  updated.nodes[0].semantic.repository.revision = otherRevision
  assert.deepEqual(changedRepositoryIR(prior.nodes, updated.nodes), [
    { observationId: 'repo-a', path, mappedIds: ['mapped-a'] },
    { observationId: 'repo-a', path: 'src/other.mjs', mappedIds: ['outside-sample'] },
  ])
  const changes = semanticRevisionChanges(prior, updated)
  assert.deepEqual(changes.changed, [{ id: 'repo-a', change: 'updated' },
    { id: 'mapped-a', change: 'repository' }, { id: 'outside-sample', change: 'repository' }])
  assert.deepEqual(changes.reactivatable, ['delivery'])
  assert.deepEqual(observeManagementChanges(prior, updated).tasks.map(task => task.staleContextIds),
    [['mapped-a'], ['mapped-a'], undefined])

  // Unknown or representational observations cannot disprove a confirmed pin.
  for (const observed of [null, 'refs/heads/main', revision.toUpperCase()]) {
    updated.nodes[0].semantic.repository.revision = observed
    assert.deepEqual(changedRepositoryIR(prior.nodes, updated.nodes), [])
  }
})

test('corroborated file changes propagate to mapped IR, downstream questions and only affected Workers', () => {
  const prior = fixture()
  const updated = structuredClone(prior)
  updated.nodes[0].sources[0].excerpt = 'status = 2'
  assert.deepEqual(changedRepositoryIR(prior.nodes, updated.nodes), [{ observationId: 'repo-a', path, mappedIds: ['mapped-a'] }])
  const changes = semanticRevisionChanges(prior, updated)
  assert.deepEqual(changes.changed, [{ id: 'repo-a', change: 'updated' }, { id: 'mapped-a', change: 'repository' }])
  assert.deepEqual(changes.affected.map(({ id, sourceId }) => [id, sourceId]), [['delivery', 'mapped-a']])
  assert.deepEqual(changes.reactivatable, ['delivery'])
  assert.deepEqual(observeManagementChanges(prior, updated).tasks.map(task => task.staleContextIds),
    [['mapped-a'], ['mapped-a'], undefined])

  const larger = structuredClone(prior)
  larger.nodes[1].semantic.repository.files[0].bytes += 1
  assert.deepEqual(changedRepositoryIR(prior.nodes, larger.nodes), [{ observationId: 'repo-b', path, mappedIds: ['mapped-b'] }])
  assert.deepEqual(observeManagementChanges(prior, larger).tasks.map(task => task.staleContextIds),
    [undefined, undefined, ['mapped-b']])
})

test('indexes an exact selected excerpt beyond sampled files and records worktree provenance for each anchor', () => {
  const directory = 'C:\\Research\\Project'
  const observationId = 'research-repo'
  const longFile = 'docs/' + 'study/'.repeat(27) + 'method.md'
  const observed = observation(observationId, directory)
  observed.semantic.repository.files = []
  observed.sources = [
    { id: 'repository-file-0', label: 'A short display label', excerpt: '# 方法\r\n\n## 测量\r\n',
      repositoryFile: { path: longFile, truncated: true } },
    { id: 'repository-file-1', label: 'x'.repeat(160), excerpt: '# 路径不明确' },
    { id: 'repository-file-2', label: 'archive/old.md', excerpt: '# 早期方法\n# 不完整',
      reasoning: '记录了文件开头。' },
    { id: 'repository-file-3', label: 'docs/empty.txt', excerpt: '',
      repositoryFile: { path: 'docs/empty.txt', truncated: true } },
    { id: 'repository-file-4', label: 'docs/manual.md', excerpt: '# 手动引用', repositoryFile: null },
  ]
  const mapped = ir('mapped', 'c:/research/project/', longFile)
  const indexed = repositoryIRFiles(repositoryIRIndex([observed, mapped]).get(observationId))
  assert.equal(indexed.length, 3)
  const [archive, empty, selected] = indexed
  assert.equal(archive.path, 'archive/old.md')
  assert.deepEqual(archive.anchors.map(item => item.location.symbol), ['早期方法'])
  assert.equal(empty.path, 'docs/empty.txt')
  assert.equal(empty.excerpt, '')
  assert.equal(empty.location.kind, 'document')
  assert.deepEqual(empty.anchors, [])
  assert.equal(selected.path, longFile)
  assert.equal(selected.file, undefined)
  assert.deepEqual(selected.mappings.map(item => item.node.id), ['mapped'])
  assert.equal(selected.excerpt, observed.sources[0].excerpt)
  assert.equal(selected.excerptTruncated, true)
  const location = {
    repository: directory, path: longFile, revision: 'working-tree', kind: 'document',
    observed: { observationId, sourceId: 'repository-file-0', at: firstDate },
  }
  assert.deepEqual(selected.location, location)
  assert.deepEqual(selected.anchors, [
    { type: 'heading', location: { ...location, symbol: '方法', startLine: 1 } },
    { type: 'heading', location: { ...location, symbol: '测量', startLine: 3 } },
  ])
  assert.doesNotThrow(() => validateSemantic({ ir: { version: '1', code: [selected.anchors[0].location] } }))

  const refreshed = structuredClone(observed)
  refreshed.sources[0].excerpt = '# 状态\r\n\n## 测量\r\n'
  assert.deepEqual(changedRepositoryIR([observed, mapped], [refreshed, mapped]),
    [{ observationId, path: longFile, mappedIds: ['mapped'] }])
})
