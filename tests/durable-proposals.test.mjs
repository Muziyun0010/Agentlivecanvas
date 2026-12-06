import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { defaultExperiment } from '../src/experiment.mjs'

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7xkAAAAASUVORK5CYII='
const proposalPath = '/api/collaboration/proposals/pending-edit'
const receiptsPath = '/api/collaboration/proposal-receipts'
const statusPath = (reviewId, projectId) => proposalPath + '/status?' + new URLSearchParams({
  ...(reviewId && { reviewId }), ...(projectId && { projectId }),
})

async function start(database) {
  const server = createWorkbench({ database })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  async function request(path, method = 'GET', body) {
    const response = await fetch(origin + path, { method,
      ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  return {
    request,
    close: () => server.shutdown(),
    async project() { return (await request('/api/project')).body },
    async tool(name, args) {
      const response = await request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: args } })
      assert.equal(response.status, 200)
      assert.equal(response.body.id, 1)
      return response.body.result
    },
  }
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'research-workbench-proposals-'))
  const database = join(directory, 'workbench.sqlite')
  let api
  t.after(async () => {
    await api?.close()
    await unlink(database)
    await rmdir(directory)
  })
  return {
    database,
    async restart() {
      await api?.close()
      api = await start(database)
      return api
    },
  }
}

function proposalAt(revision) {
  return { id: 'pending-edit', actor: 'codex', patch: { revision,
    nodes: [{ id: 'research-question', text: '更新后的研究问题' }] } }
}

function assertReceipt(receipt, proposal, status, resolvedRevision) {
  const { id, actor, reviewId, basedOnRevision, createdAt } = proposal
  assert.equal(receipt.id, id)
  assert.equal(receipt.actor, actor)
  assert.equal(receipt.reviewId, reviewId)
  assert.equal(receipt.basedOnRevision, basedOnRevision)
  assert.equal(receipt.createdAt, createdAt)
  assert.equal(receipt.status, status)
  assert.equal(receipt.resolvedRevision, resolvedRevision)
  if (status === 'pending') assert.equal(receipt.resolvedAt, undefined)
  else assert.ok(Date.parse(receipt.resolvedAt) >= Date.parse(createdAt))
  assert.equal(receipt.patch, undefined)
  assert.equal(receipt.submittedPatch, undefined)
  assert.equal(receipt.changes, undefined)
}

test('an applied experiment receipt leads a new MCP client to its exact archived result', async t => {
  const workbench = await fixture(t)
  let api = await workbench.restart()
  const initial = await api.project()
  const experimentId = 'run-receipt-experiment'
  const saved = await api.request('/api/project', 'PATCH', { revision: initial.revision,
    nodes: [{ id: experimentId, kind: 'experiment', text: '收据实验', experiment: defaultExperiment }] })
  assert.equal(saved.status, 200)
  const projectId = initial.id
  const criteria = { nodeId: experimentId, revision: saved.body.revision }
  const trial = await api.tool('workbench_run_experiment', { ...criteria, projectId })
  assert.equal(trial.isError, false)
  const request = { id: 'pending-edit', actor: 'gpt', projectId, experimentRun: criteria }
  const planned = await api.tool('workbench_propose', request)
  assert.equal(planned.isError, false)
  const submitted = planned.structuredContent
  const reviewId = submitted.reviewId
  const reviewLink = new URL(submitted.reviewPath, 'http://localhost')
  assert.equal(reviewLink.searchParams.get('projectId'), projectId)
  assert.equal(reviewLink.searchParams.get('proposal'), request.id)
  assert.equal(reviewLink.searchParams.get('reviewId'), reviewId)
  const statusArgs = { mode: 'proposal', projectId, proposalId: request.id, reviewId }
  const pending = (await api.tool('workbench_read', statusArgs)).structuredContent.proposal
  assertReceipt(pending, submitted, 'pending')
  assert.equal(pending.experimentEvidence.experimentId, experimentId)
  assert.deepEqual(pending.experimentEvidence, submitted.experimentEvidence)
  assert.equal((await api.tool('workbench_read', { mode: 'experiment_run', projectId,
    nodeId: pending.experimentEvidence.id })).isError, true)

  const applied = await api.request(proposalPath, 'POST', { action: 'apply', reviewId, basisRevision: criteria.revision })
  assert.equal(applied.status, 200)
  const archivedNode = applied.body.nodes.find(node => node.id === pending.experimentEvidence.id)
  assert.ok(archivedNode?.experimentRun)
  api = await workbench.restart()
  const reused = await api.tool('workbench_propose', { ...request,
    experimentRun: { ...criteria, revision: applied.body.revision } })
  assert.equal(reused.isError, false)
  const later = reused.structuredContent
  assert.notEqual(later.reviewId, reviewId)
  assert.notEqual(later.experimentEvidence.id, archivedNode.id)
  const dismissed = await api.request(proposalPath, 'POST', { action: 'dismiss', reviewId: later.reviewId,
    basisRevision: applied.body.revision })
  assert.equal(dismissed.status, 200)
  const latest = (await api.tool('workbench_read', { ...statusArgs, reviewId: later.reviewId })).structuredContent.proposal
  assertReceipt(latest, later, 'dismissed', applied.body.revision)
  assert.equal(latest.experimentEvidence, undefined)
  const receipt = (await api.tool('workbench_read', statusArgs)).structuredContent.proposal
  assertReceipt(receipt, submitted, 'applied', applied.body.revision)
  assert.equal(receipt.reviewPath, submitted.reviewPath)
  assert.deepEqual(receipt.experimentEvidence, { id: archivedNode.id, scopeId: archivedNode.parentId,
    recordedAt: archivedNode.experimentRun.recordedAt, experimentId })
  const page = await api.tool('workbench_read', { mode: 'experiment_run', projectId, nodeId: receipt.experimentEvidence.id, limit: 1 })
  assert.equal(page.isError, false)
  assert.deepEqual(page.structuredContent.experimentRun.outputs, trial.structuredContent.outputs)
  assert.equal(page.structuredContent.experimentRun.recordedAt, receipt.experimentEvidence.recordedAt)
  assert.equal((await api.project()).revision, applied.body.revision)

  const removed = await api.request('/api/project', 'PATCH', { revision: applied.body.revision,
    removeNodes: [receipt.experimentEvidence.id] })
  assert.equal(removed.status, 200)
  const archiveArgs = { mode: 'experiment_run', projectId, nodeId: receipt.experimentEvidence.id, limit: 1 }
  assert.equal((await api.tool('workbench_read', archiveArgs)).isError, true)
  const historical = await api.tool('workbench_read', { ...archiveArgs, revision: receipt.resolvedRevision })
  assert.equal(historical.isError, false)
  assert.deepEqual(historical.structuredContent, page.structuredContent)
  assert.equal((await api.tool('workbench_read', { ...archiveArgs, revision: removed.body.revision + 1 })).isError, true)
  assert.equal((await api.tool('workbench_read', { mode: 'outline', projectId, revision: receipt.resolvedRevision })).isError, true)
  assert.equal((await api.project()).revision, removed.body.revision)
})

test('a sweep receipt preserves the summary, the baseline and every archived trial in order', async t => {
  const workbench = await fixture(t)
  let api = await workbench.restart()
  const initial = await api.project()
  const experimentId = 'sweep-receipt-experiment'
  const projectId = initial.id
  const saved = await api.request('/api/project', 'PATCH', { revision: initial.revision,
    nodes: [{ id: experimentId, kind: 'experiment', text: '扫描回执实验', experiment: defaultExperiment }] })
  assert.equal(saved.status, 200)
  const criteria = { nodeId: experimentId, revision: saved.body.revision }
  const baseline = await api.tool('workbench_propose', { id: 'receipt-baseline', actor: 'codex', projectId, experimentRun: criteria })
  assert.equal(baseline.isError, false)
  const base = await api.request('/api/collaboration/proposals/receipt-baseline', 'POST', { action: 'apply',
    reviewId: baseline.structuredContent.reviewId, basisRevision: criteria.revision })
  assert.equal(base.status, 200)
  const baselineId = baseline.structuredContent.experimentEvidence.id
  const sweep = { parameterId: 'stimulus', outputId: 'activation', values: [1, .2, 2] }
  const proposed = await api.tool('workbench_propose', { id: 'pending-edit', actor: 'gpt', projectId,
    experimentRun: { nodeId: experimentId, revision: base.body.revision, referenceEvidenceId: baselineId, sweep } })
  assert.equal(proposed.isError, false, JSON.stringify(proposed.structuredContent))
  const proposal = proposed.structuredContent
  const { reviewId } = proposal
  const receiptArgs = { mode: 'proposal', projectId, proposalId: proposal.id, reviewId }
  const staged = (await api.tool('workbench_read', receiptArgs)).structuredContent.proposal
  assert.equal(staged.status, 'pending')
  const savedSweep = await api.request(proposalPath, 'POST', { action: 'apply', reviewId, basisRevision: base.body.revision })
  assert.equal(savedSweep.status, 200, JSON.stringify(savedSweep.body.error))
  const summary = savedSweep.body.nodes.find(node => node.id === staged.experimentEvidence.id)
  assert.ok(summary)
  const expected = { id: summary.id, scopeId: summary.parentId, experimentId, referenceEvidenceId: baselineId,
    trials: summary.sources.filter(source => source.id.startsWith('sweep-run-')).map(source => ({
      id: source.objectId, recordedAt: source.experimentReference.recordedAt,
    })) }
  assert.deepEqual(staged.experimentEvidence, expected)
  assert.equal(expected.trials.length, sweep.values.length)
  const removed = await api.request('/api/project', 'PATCH', { revision: savedSweep.body.revision,
    removeNodes: [summary.id, ...expected.trials.map(({ id }) => id)] })
  assert.equal(removed.status, 200, removed.body.error)
  api = await workbench.restart()
  const receipt = (await api.tool('workbench_read', receiptArgs)).structuredContent.proposal
  assertReceipt(receipt, proposal, 'applied', savedSweep.body.revision)
  assert.deepEqual(receipt.experimentEvidence, expected)
  const reads = await Promise.all(receipt.experimentEvidence.trials.map(({ id }) => api.tool('workbench_read', {
    mode: 'experiment_run', projectId, revision: receipt.resolvedRevision, nodeId: id, offset: 1, limit: 1,
  })))
  assert.ok(reads.every(result => !result.isError))
  assert.deepEqual(reads.map(({ structuredContent }) => structuredContent.experimentRun.inputs.stimulus), sweep.values)
  assert.deepEqual(reads.map(({ structuredContent }) => structuredContent.experimentRun.recordedAt),
    expected.trials.map(trial => trial.recordedAt))
  assert.equal((await api.project()).revision, removed.body.revision)
})

test('pending proposals retain their reviewed diff through restart and stale apply', async t => {
  const workbench = await fixture(t)
  let api = await workbench.restart()
  const initial = await api.project()
  const proposal = proposalAt(initial.revision)
  const prepared = await api.tool('workbench_propose', proposal)
  assert.equal(prepared.isError, false)
  assert.equal(prepared.structuredContent.stale, false)
  assert.equal(prepared.structuredContent.changes[0].diff, undefined)
  const detail = (await api.request(proposalPath)).body
  assert.equal(detail.changes[0].diff[0].after.value, '更新后的研究问题')
  assert.equal(detail.patch, undefined)
  assertReceipt((await api.request(statusPath(detail.reviewId))).body, detail, 'pending')
  assert.equal((await api.request(receiptsPath)).body.total, 0)
  assert.equal((await api.request('/api/collaboration/presence', 'POST', {
    id: 'onlooker', actor: 'user', scope: null, selection: [],
    screenshot: { mimeType: 'image/png', data: image, revision: initial.revision },
  })).status, 200)
  assert.equal((await api.project()).revision, initial.revision)

  api = await workbench.restart()
  assert.deepEqual((await api.request(proposalPath)).body, detail)
  const snapshot = (await api.request('/api/collaboration')).body
  assert.deepEqual(snapshot.participants, [])
  assert.equal(snapshot.proposals.length, 1)
  assert.equal(snapshot.proposals[0].id, proposal.id)
  assert.equal((await api.tool('workbench_screenshot', { participantId: 'onlooker' })).isError, true)

  const edited = await api.request('/api/project', 'PATCH', { revision: initial.revision,
    nodes: [{ id: 'unrelated', text: '其他人的修改' }] })
  assert.equal(edited.status, 200)
  const stale = await api.request(proposalPath, 'POST', { action: 'apply' })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.revision, edited.body.revision)
  assertReceipt((await api.request(statusPath(detail.reviewId))).body, detail, 'pending')
  assert.equal((await api.request(receiptsPath)).body.total, 0)
  assert.equal((await api.tool('workbench_propose', proposalAt(edited.body.revision))).isError, true)
  const repeated = await api.tool('workbench_propose', proposal)
  assert.equal(repeated.isError, false)
  assert.equal(repeated.structuredContent.stale, true)
  assert.equal(repeated.structuredContent.createdAt, detail.createdAt)
  api = await workbench.restart()
  assert.deepEqual((await api.request(proposalPath)).body, { ...detail, stale: true })
  assert.equal((await api.request(proposalPath, 'POST', { action: 'dismiss' })).status, 200)
  assert.equal((await api.project()).revision, edited.body.revision)
  const { body: dismissed } = await api.request(statusPath(detail.reviewId))
  assertReceipt(dismissed, detail, 'dismissed', edited.body.revision)

  api = await workbench.restart()
  assert.equal((await api.request(proposalPath)).status, 404)
  assert.deepEqual(await api.request(statusPath(detail.reviewId)), { status: 200, body: dismissed })
  const replacement = await api.tool('workbench_propose', proposalAt(edited.body.revision))
  assert.equal(replacement.isError, false)
  assert.notEqual(replacement.structuredContent.reviewId, detail.reviewId)
  assertReceipt((await api.request(statusPath())).body, replacement.structuredContent, 'pending')
  assert.deepEqual(await api.request(statusPath(detail.reviewId)), { status: 200, body: dismissed })
  assert.equal((await api.request(proposalPath, 'POST', { action: 'apply', reviewId: detail.reviewId })).status, 409)
  const applied = await api.request(proposalPath, 'POST', { action: 'apply' })
  assert.equal(applied.status, 200)
  assert.equal(applied.body.revision, edited.body.revision + 1)
  assert.equal(applied.body.nodes.find(node => node.id === 'research-question').text, '更新后的研究问题')
  api = await workbench.restart()
  assert.equal((await api.request(proposalPath, 'POST', { action: 'apply' })).status, 404)
  assert.equal((await api.project()).revision, applied.body.revision)
  const accepted = (await api.request(statusPath())).body
  assertReceipt(accepted, replacement.structuredContent, 'applied', applied.body.revision)
  assert.deepEqual((await api.request(statusPath(accepted.reviewId))).body, accepted)
  assert.deepEqual((await api.request(receiptsPath + '?limit=1')).body,
    { items: [accepted], offset: 0, limit: 1, total: 2, nextOffset: 1 })
  assert.deepEqual((await api.request(receiptsPath + '?limit=1&offset=1')).body,
    { items: [dismissed], offset: 1, limit: 1, total: 2, nextOffset: null })
  assert.equal((await api.request(receiptsPath + '?offset=-1')).status, 400)
  assert.equal((await api.request(statusPath('unknown-review'))).status, 404)
  assert.equal((await api.request(statusPath(dismissed.reviewId), 'POST', { action: 'dismiss' })).status, 405)
  const reading = await api.tool('workbench_read', { mode: 'proposal', proposalId: detail.id, reviewId: dismissed.reviewId })
  assert.equal(reading.isError, false)
  assert.equal(reading.structuredContent.project.id, initial.id)
  const { reviewPath, ...record } = reading.structuredContent.proposal
  assert.deepEqual(record, dismissed)
  assert.ok(reviewPath.startsWith('/?'))
  const link = new URL(reviewPath, 'http://127.0.0.1')
  assert.deepEqual(Object.fromEntries(link.searchParams), { projectId: initial.id, proposal: detail.id, reviewId: dismissed.reviewId })
  const page = await api.tool('workbench_read', { mode: 'proposal', offset: 1, limit: 1 })
  assert.equal(page.isError, false)
  assert.deepEqual(page.structuredContent.receipts, (await api.request(receiptsPath + '?limit=1&offset=1')).body)
  assert.equal((await api.tool('workbench_read', { mode: 'proposal', reviewId: dismissed.reviewId })).isError, true)
})

test('handled receipts stay in their project and do not consume the pending queue', async t => {
  const workbench = await fixture(t)
  const api = await workbench.restart()
  const { id, revision } = await api.project()
  const initial = await api.tool('workbench_propose', proposalAt(revision))
  assert.equal(initial.isError, false)
  assert.equal((await api.request(proposalPath, 'POST', { action: 'dismiss' })).status, 200)
  const reviewId = initial.structuredContent.reviewId

  const other = await api.request('/api/projects', 'POST', { id: 'other-review-project', title: 'Other project' })
  assert.equal(other.status, 201, JSON.stringify(other.body))
  assert.equal((await api.request(statusPath(reviewId, other.body.id))).status, 404)
  assert.equal((await api.request(receiptsPath + '?projectId=' + other.body.id)).body.total, 0)
  const betweenProjects = await api.tool('workbench_read', { mode: 'proposal', projectId: other.body.id,
    proposalId: initial.structuredContent.id, reviewId })
  assert.equal(betweenProjects.isError, true)

  for (let index = 0; index < 32; index++) {
    const queued = await api.tool('workbench_propose', { ...proposalAt(revision), id: `pending-${index}` })
    assert.equal(queued.isError, false, JSON.stringify(queued.structuredContent))
  }
  assert.equal((await api.tool('workbench_propose', { ...proposalAt(revision), id: 'overflow' })).isError, true)
  assert.equal((await api.request('/api/collaboration')).body.proposals.length, 32)
  assert.equal((await api.request(receiptsPath + '?projectId=' + id)).body.total, 1)
  assert.equal((await api.project()).revision, revision)
})

test('migrating a legacy pending review keeps its proposal and records its first handled status', async t => {
  const workbench = await fixture(t)
  let api = await workbench.restart()
  const initial = await api.project()
  const staged = await api.tool('workbench_propose', proposalAt(initial.revision))
  assert.equal(staged.isError, false)
  await api.close()

  const sql = new DatabaseSync(workbench.database)
  try {
    const row = sql.prepare('SELECT body FROM collaboration_proposal WHERE project_id = ? AND id = ?').get(initial.id, 'pending-edit')
    const legacyReview = JSON.parse(row.body)
    delete legacyReview.reviewId
    sql.exec(`DROP TABLE collaboration_proposal;
      CREATE TABLE collaboration_proposal (
        project_id TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (project_id, id)
      )`)
    sql.prepare('INSERT INTO collaboration_proposal (project_id, id, body) VALUES (?, ?, ?)')
      .run(initial.id, legacyReview.id, JSON.stringify(legacyReview))
  } finally { sql.close() }

  api = await workbench.restart()
  const detail = await api.request(proposalPath)
  assert.equal(detail.status, 200, JSON.stringify(detail.body))
  assert.equal(detail.body.basedOnRevision, initial.revision)
  assert.equal(detail.body.changes[0].diff[0].after.value, '更新后的研究问题')
  assertReceipt((await api.request(statusPath())).body, detail.body, 'pending')
  const applied = await api.request(proposalPath, 'POST', { action: 'apply' })
  assert.equal(applied.status, 200, JSON.stringify(applied.body))
  assert.equal(applied.body.revision, initial.revision + 1)
  api = await workbench.restart()
  assertReceipt((await api.request(statusPath())).body, detail.body, 'applied', applied.body.revision)
  assert.equal((await api.request(receiptsPath)).body.total, 1)
})

test('a proposal that cannot be consumed leaves both project and review record unchanged', async t => {
  const workbench = await fixture(t)
  const api = await workbench.restart()
  const initial = await api.project()
  assert.equal((await api.tool('workbench_propose', proposalAt(initial.revision))).isError, false)
  const detail = await api.request(proposalPath)
  const history = await api.request('/api/project/history')
  const sql = new DatabaseSync(workbench.database)
  try {
    sql.exec(`CREATE TRIGGER block_proposal_resolution BEFORE UPDATE OF status ON collaboration_proposal
      WHEN NEW.status = 'applied'
      BEGIN SELECT RAISE(IGNORE); END`)
    assert.equal((await api.request(proposalPath, 'POST', { action: 'apply' })).status, 409)
    assert.deepEqual(await api.project(), initial)
    assert.deepEqual(await api.request('/api/project/history'), history)
    assert.deepEqual(await api.request(proposalPath), detail)
    assertReceipt((await api.request(statusPath(detail.body.reviewId))).body, detail.body, 'pending')
    assert.equal((await api.request(receiptsPath)).body.total, 0)
    sql.exec('DROP TRIGGER block_proposal_resolution')
    assert.equal((await api.request(proposalPath, 'POST', { action: 'apply' })).status, 200)
    assert.equal((await api.request(proposalPath)).status, 404)
    assertReceipt((await api.request(statusPath(detail.body.reviewId))).body, detail.body, 'applied', initial.revision + 1)
  } finally { sql.close() }
})

test('concurrent apply and dismiss requests settle one review exactly once', async t => {
  const workbench = await fixture(t)
  const api = await workbench.restart()
  const basis = await api.project()
  const staged = await api.tool('workbench_propose', proposalAt(basis.revision))
  assert.equal(staged.isError, false)
  const { reviewId } = staged.structuredContent
  const other = await start(workbench.database)
  let results
  try {
    const review = { reviewId, basisRevision: basis.revision }
    results = await Promise.all([api.request(proposalPath, 'POST', { ...review, action: 'apply' }),
      other.request(proposalPath, 'POST', { ...review, action: 'dismiss' })])
  } finally { await other.close() }
  assert.equal(results.filter(result => result.status === 200).length, 1)
  assert.ok(results.some(result => [404, 409].includes(result.status)))
  const applied = results[0].status === 200
  const revision = basis.revision + Number(applied)
  const { body: receipt } = await api.request(statusPath(reviewId))
  assertReceipt(receipt, staged.structuredContent, applied ? 'applied' : 'dismissed', revision)
  assert.deepEqual((await api.request(receiptsPath)).body.items, [receipt])
  assert.equal((await api.project()).revision, revision)
})

test('a safe canvas renewal replaces only the review and requires approval at the new basis', async t => {
  const workbench = await fixture(t)
  let api = await workbench.restart()
  const initial = await api.project()
  const original = proposalAt(initial.revision)
  assert.equal((await api.tool('workbench_propose', original)).isError, false)
  const { body: previous } = await api.request(proposalPath)
  assert.equal(previous.renewable, true)
  const renewal = proposalPath + '/renewal'
  assert.equal((await api.request(renewal)).body.status, 'current')
  const alreadyCurrent = await api.request(renewal, 'POST', { revision: initial.revision,
    basisRevision: initial.revision, reviewId: previous.reviewId })
  assert.equal(alreadyCurrent.status, 409)
  assert.equal(alreadyCurrent.body.status, 'current')
  assert.deepEqual((await api.request(proposalPath)).body, previous)
  const { body: changed } = await api.request('/api/project', 'PATCH', { revision: initial.revision,
    nodes: [{ id: 'research-question', color: '#26364d' }, { id: 'unrelated', text: '新的仓库记录' }] })
  const pending = await api.request(renewal)
  assert.equal(pending.status, 200)
  assert.equal(pending.body.status, 'ready')
  assert.equal(pending.body.basisRevision, initial.revision)
  assert.equal(pending.body.currentRevision, changed.revision)
  assert.equal(pending.body.patch, undefined)
  assert.equal((await api.request(proposalPath)).body.stale, true)

  const input = { revision: changed.revision, basisRevision: initial.revision, reviewId: previous.reviewId }
  assert.equal((await api.request(renewal, 'POST', { ...input, revision: initial.revision })).status, 409)
  assert.equal((await api.request(renewal, 'POST', { ...input, reviewId: 'some-other-proposal' })).status, 409)
  const sql = new DatabaseSync(workbench.database)
  try {
    sql.exec(`CREATE TRIGGER block_renewal BEFORE UPDATE ON collaboration_proposal
      BEGIN SELECT RAISE(IGNORE); END`)
    assert.equal((await api.request(renewal, 'POST', input)).status, 409)
    assert.deepEqual((await api.request(proposalPath)).body, { ...previous, stale: true })
    assert.deepEqual(await api.project(), changed)
    sql.exec('DROP TRIGGER block_renewal')
  } finally { sql.close() }

  const other = await start(workbench.database)
  let responses
  try { responses = await Promise.all([api.request(renewal, 'POST', input), other.request(renewal, 'POST', input)]) }
  finally { await other.close() }
  const [first, second] = responses
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.deepEqual(first, second)
  const renewed = first.body
  assert.equal(renewed.id, previous.id)
  assert.equal(renewed.actor, previous.actor)
  assert.equal(renewed.createdAt, previous.createdAt)
  assert.notEqual(renewed.reviewId, previous.reviewId)
  assert.equal(renewed.basedOnRevision, changed.revision)
  assert.equal(renewed.renewedFromRevision, initial.revision)
  assert.equal(renewed.stale, false)
  assert.equal(renewed.submittedPatch, undefined)
  assert.deepEqual(await api.project(), changed)
  api = await workbench.restart()
  assert.deepEqual((await api.request(proposalPath)).body, renewed)
  assert.equal((await api.request(proposalPath + '/structure?collection=nodes&subjectId=research-question')).body.status, 'ready')
  assert.equal((await api.request(statusPath(previous.reviewId))).status, 404)
  assertReceipt((await api.request(statusPath(renewed.reviewId))).body, renewed, 'pending')
  assert.equal((await api.tool('workbench_propose', original)).structuredContent.basedOnRevision, changed.revision)
  assert.equal((await api.tool('workbench_propose', proposalAt(changed.revision))).isError, true)

  for (const action of ['apply', 'dismiss']) {
    assert.equal((await api.request(proposalPath, 'POST', { action })).status, 409)
    assert.equal((await api.request(proposalPath, 'POST', { action, basisRevision: initial.revision })).status, 409)
    assert.equal((await api.request(proposalPath, 'POST', { action, basisRevision: changed.revision, reviewId: previous.reviewId })).status, 409)
  }
  assert.deepEqual(await api.project(), changed)
  const applied = await api.request(proposalPath, 'POST', { action: 'apply', basisRevision: changed.revision, reviewId: renewed.reviewId })
  assert.equal(applied.status, 200)
  const question = applied.body.nodes.find(row => row.id === 'research-question')
  assert.equal(question.text, original.patch.nodes[0].text)
  assert.equal(question.color, '#26364d')
  assert.equal((await api.request(proposalPath)).status, 404)
})

test('overlapping and already converged changes preserve the original proposal and its reviewed fields', async t => {
  const workbench = await fixture(t)
  const api = await workbench.restart()
  const initial = await api.project()
  const original = proposalAt(initial.revision)
  assert.equal((await api.tool('workbench_propose', original)).isError, false)
  const renewal = proposalPath + '/renewal'
  const { body: changed } = await api.request('/api/project', 'PATCH', { revision: initial.revision,
    nodes: [{ id: 'research-question', text: '人工编辑的另一个研究问题' }] })
  const conflict = (await api.request(renewal)).body
  assert.equal(conflict.status, 'conflict')
  assert.ok(conflict.conflicts.some(({ collection, id, fields }) => collection === 'nodes' && id === 'research-question' && fields.includes('text')))
  const request = { revision: changed.revision, basisRevision: initial.revision, reviewId: conflict.reviewId }
  assert.equal((await api.request(renewal, 'POST', request)).body.status, 'conflict')
  const { body: converged } = await api.request('/api/project', 'PATCH', { revision: changed.revision, nodes: original.patch.nodes })
  assert.equal((await api.request(renewal)).body.status, 'redundant')
  assert.equal((await api.request(renewal, 'POST', { ...request, revision: converged.revision })).body.status, 'redundant')
  assert.equal((await api.request(proposalPath)).body.basedOnRevision, initial.revision)
  assert.deepEqual(await api.project(), converged)
})

test('proposal structure replays the exact reviewed canvas across a move, a collapse, removal and later edits', async t => {
  const workbench = await fixture(t)
  let api = await workbench.restart()
  const start = await api.project()
  const setup = await api.request('/api/project', 'PATCH', { revision: start.revision, nodes: [
    { id: 'structure-a', text: '空间 A' }, { id: 'structure-b', text: '空间 B' },
    { id: 'structure-original', parentId: 'structure-a', text: '原始共享对象' },
    { id: 'structure-alias', sourceId: 'structure-original', parentId: 'structure-b' },
    { id: 'structure-local', parentId: 'structure-a', text: '编组成员' },
    { id: 'structure-removed', parentId: 'structure-a', text: '稍后删除' },
    ...Array.from({ length: 16 }, (_, n) => ({ id: `structure-neighbor-${n}`, parentId: 'structure-a', text: '邻近对象' })),
  ], groups: [{ id: 'structure-group', scope: 'structure-a', name: '局部编组' }], positions: [
    { id: 'structure-original', x: 13, y: 25, w: 160, h: 90, angle: 0.5, z: 5 },
    { id: 'structure-local', x: 212, angle: Math.PI / 2, groups: ['structure-group'] },
    { id: 'structure-removed', x: 424 },
  ], relations: [{ id: 'structure-link', from: 'structure-original', to: 'structure-local', direction: 'forward' }] })
  assert.equal(setup.status, 200)
  const basis = await api.project()
  const proposal = await api.tool('workbench_propose', { id: 'structure-review', patch: { revision: basis.revision,
    nodes: [{ id: 'structure-original', text: '更新共享对象', parentId: 'structure-b' }],
    positions: [{ id: 'structure-original', x: 880, y: 600 }],
    groups: [{ id: 'structure-group', collapsed: true }],
    relations: [{ id: 'structure-link', direction: 'both', crossSpace: true, path: 'polyline', control: [{ x: 65, y: 30 }] }],
    removeNodes: ['structure-removed'],
  } })
  assert.equal(proposal.isError, false, JSON.stringify(proposal.structuredContent))
  const path = '/api/collaboration/proposals/structure-review/structure'
  const structure = async (collection, id) => {
    const response = await api.request(`${path}?collection=${collection}&subjectId=${id}`)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.status, 'ready', JSON.stringify(response.body))
    return response.body
  }

  const moved = await structure('nodes', 'structure-original')
  assert.equal(moved.stale, false)
  assert.equal(moved.basisRevision, basis.revision)
  assert.deepEqual(moved.before.focus.position, { x: 13, y: 25, w: 160, h: 90, angle: 0.5, z: 5 })
  assert.equal(moved.before.focus.parentId, 'structure-a')
  assert.deepEqual(moved.after.focus.position, { x: 880, y: 600, w: 160, h: 90, angle: 0.5, z: 5 })
  assert.equal(moved.after.focus.parentId, 'structure-b')
  assert.deepEqual(moved.before.regions.map(row => row.scope), ['structure-a', 'structure-b'])
  assert.deepEqual(moved.after.regions.map(row => row.scope), ['structure-b', 'structure-a'])
  const originalSpace = moved.before.regions[0]
  assert.equal(originalSpace.nodes.length, 14)
  assert.ok(originalSpace.omitted.nodes > 0)
  assert.ok(originalSpace.nodes.slice(0, 2).some(node => node.id === 'structure-local'))
  assert.equal(originalSpace.relations[0].direction, 'forward')

  const alias = await structure('nodes', 'structure-alias')
  assert.equal(alias.before.focus.title, '原始共享对象')
  assert.equal(alias.after.focus.title, '更新共享对象')
  assert.equal(alias.after.focus.sourceId, 'structure-original')
  assert.equal(alias.after.focus.operation, 'update')
  const group = await structure('groups', 'structure-group')
  assert.deepEqual(group.after.focus.memberIds, ['structure-local'])
  assert.equal(group.before.focus.collapsed, false)
  assert.equal(group.after.focus.collapsed, true)
  assert.deepEqual(group.before.focus.bounds, { left: 249, top: -73, right: 439, bottom: 227 })
  assert.deepEqual(group.after.focus.bounds, { left: 249, top: -73, right: 439, bottom: -35 })
  assert.equal(group.after.regions[0].nodes.some(node => node.id === 'structure-local'), false)
  const relationship = await structure('relations', 'structure-link')
  assert.equal(relationship.before.focus.crossSpace, undefined)
  assert.equal(relationship.after.focus.direction, 'both')
  assert.equal(relationship.after.focus.endpoints[1].hidden, true)
  assert.deepEqual(relationship.after.focus.control, [{ x: 65, y: 30 }])
  assert.equal(relationship.after.regions.some(region => region.relations.length), false)
  const removed = await structure('nodes', 'structure-removed')
  assert.equal(removed.before.focus.operation, 'remove')
  assert.equal(removed.after.focus, undefined)
  assert.equal(removed.after.regions[0].scope, 'structure-a')
  assert.equal((await api.request(`${path}?collection=positions&subjectId=structure-original`)).status, 400)
  assert.equal((await api.request(`${path}?collection=nodes&subjectId=structure-local`)).status, 404)
  assert.equal((await api.request(path, 'POST', {})).status, 405)
  assert.deepEqual(await api.project(), basis)
  const snapshot = (await api.request('/api/collaboration')).body
  assert.equal(snapshot.proposals[0].structure, undefined)

  const live = await api.request('/api/project', 'PATCH', { revision: basis.revision,
    nodes: [{ id: 'structure-original', text: '之后其他人的修改' }], positions: [{ id: 'structure-original', x: 1500 }] })
  assert.equal(live.status, 200)
  api = await workbench.restart()
  const stale = await structure('nodes', 'structure-original')
  assert.deepEqual(stale, { ...moved, currentRevision: live.body.revision, stale: true })
  const sql = new DatabaseSync(workbench.database)
  try { sql.prepare('DELETE FROM project_revision WHERE project_id = ? AND revision = ?').run(basis.id, basis.revision) }
  finally { sql.close() }
  const unavailable = await api.request(path)
  assert.equal(unavailable.status, 200)
  assert.equal(unavailable.body.reason, 'missing-basis')
  assert.equal(unavailable.body.status, 'unavailable')
  assert.equal(unavailable.body.before, undefined)
  assert.deepEqual(await api.project(), live.body)
})
