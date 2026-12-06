import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { resolveObject, schemaVersion } from '../src/project.mjs'

const reviewDelay = 90
const projectPath = '/api/project'
const modelPath = '/api/management/model-review'
const proposalPath = id => `/api/collaboration/proposals/${encodeURIComponent(id)}`
const cards = world => world.nodes.filter(node => node.kind === 'suggestion' && !node.sourceId)
const position = (world, id) => world.positions.find(row => row.id === id)

async function start(t) {
  const seed = { id: 'suggestion-project', schemaVersion, title: '研究建议',
    nodes: [], positions: [], relations: [], messages: [] }
  const server = createWorkbench({ database: ':memory:', seed, reviewDelay })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const origin = `http://127.0.0.1:${server.address().port}`

  async function request(path, body, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(origin + path, { method, signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }

  async function ok(path, body, method) {
    const response = await request(path, body, method)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    return response.body
  }

  const world = () => ok(projectPath)
  return { request, ok, world, async patch(fields) {
    return ok(projectPath, { revision: (await world()).revision, ...fields }, 'PATCH')
  } }
}

async function waitUntil(read, condition, failure) {
  const deadline = Date.now() + 6000
  let snapshot
  do {
    snapshot = await read()
    if (condition(snapshot)) return snapshot
    await delay(15)
  } while (Date.now() < deadline)
  assert.fail(`${failure}: ${JSON.stringify(snapshot)}`)
}

function checkCard(world, decision, basisId) {
  assert.equal(decision.action, 'suggest')
  assert.deepEqual(decision.proposal.contextIds, [basisId])
  assert.ok(decision.proposal.boardNodeId)
  const card = world.nodes.find(node => node.id === decision.proposal.boardNodeId)
  assert.equal(card?.kind, 'suggestion')
  assert.deepEqual(card.suggestion, { projectId: world.id, decisionId: decision.id })
  assert.equal(card.text, `${decision.proposal.title}\n\n${decision.reason}`)
  assert.equal(card.parentId, world.nodes.find(node => node.id === basisId).parentId)
  const basisPosition = position(world, basisId), cardPosition = position(world, card.id)
  assert.ok(cardPosition)
  assert.notDeepEqual([cardPosition.x, cardPosition.y], [basisPosition.x, basisPosition.y])
  assert.ok(Math.hypot(cardPosition.x - basisPosition.x, cardPosition.y - basisPosition.y) <=
    3 * Math.max(basisPosition.w, basisPosition.h))
  return card
}

async function seedScope(api, kind = 'question', observe = false) {
  return api.patch({
    nodes: [{ id: 'analysis-space', text: '分析空间' },
      { id: 'basis', parentId: 'analysis-space', kind, text: '基线覆盖几个观察周期？' }],
    positions: [{ id: 'basis', x: 3400, y: -2100 }],
    ...(observe && { management: { type: 'observe', enabled: true } }),
  })
}

test('automatic observations place one canonical suggestion without observing its own placement', async t => {
  const api = await start(t)
  const seeded = await seedScope(api, 'question', true)
  const first = await waitUntil(api.world, world => world.management.decisions.length > 0, 'No automatic decision')
  const [decision] = first.management.decisions
  assert.equal(first.revision, seeded.revision + 1)
  assert.equal(decision.automated, true)
  assert.equal(decision.basisRevision, seeded.revision)
  assert.equal(decision.proposal.key, 'question:basis')
  const card = checkCard(first, decision, 'basis')
  assert.deepEqual(cards(first), [card])
  assert.deepEqual(first.management.tasks, [])
  assert.equal(first.management.observation, undefined)
  assert.deepEqual(cards(await api.ok(`${projectPath}/history/${first.revision}`)), [card])

  await delay(reviewDelay * 3)
  assert.equal((await api.world()).revision, first.revision)

  const moved = await api.patch({ positions: [{ id: card.id, x: 500, y: -500 }] })
  const edited = await api.patch({ nodes: [{ id: 'basis', text: '需要核对更多观测周期吗？' }] })
  const repeated = await waitUntil(api.world, world => world.management.decisions.length > 1, 'No subsequent decision')
  assert.equal(repeated.revision, edited.revision + 1)
  assert.equal(repeated.management.decisions.length, 2)
  const second = repeated.management.decisions.at(-1)
  assert.equal(second.proposal.key, decision.proposal.key)
  assert.equal(second.proposal.boardNodeId, undefined)
  assert.deepEqual(second.observation.objectIds, ['basis'])
  assert.deepEqual(cards(repeated), [card])
  assert.deepEqual(position(repeated, card.id), position(moved, card.id))
  assert.equal(repeated.management.observation, undefined)
})

test('the first suggestion retains discussion and effective feedback and can be restored from ordinary history', async t => {
  const api = await start(t)
  await seedScope(api)
  const first = await api.patch({ management: { type: 'review', id: 'first-decision' } })
  const decision = first.management.decisions[0]
  const card = checkCard(first, decision, 'basis')
  assert.equal(decision.automated, undefined)
  const repeated = await api.patch({ management: { type: 'review', id: 'repeated-decision' } })
  assert.equal(repeated.management.decisions.at(-1).proposal.key, decision.proposal.key)
  assert.deepEqual(cards(repeated), [card])

  const discussed = await api.patch({
    nodes: [{ id: 'feedback-space', text: '复核空间' }, { id: 'reused-suggestion', parentId: 'feedback-space', sourceId: card.id }],
    thread: { id: 'review-thread', title: '核对建议', contextIds: [card.id] },
    message: { id: 'review-note', threadId: 'review-thread', text: '先保留现有基线。', contextIds: [card.id] },
  })
  const index = new Map(discussed.nodes.map(node => [node.id, node]))
  const appearance = resolveObject(index.get('reused-suggestion'), index)
  assert.equal(appearance.parentId, 'feedback-space')
  assert.equal(appearance.text, card.text)
  assert.deepEqual(appearance.suggestion, card.suggestion)
  assert.deepEqual(discussed.threads[0].contextIds, [card.id])
  assert.deepEqual(discussed.messages[0].contextIds, [card.id])

  const feedback = { value: 4, direction: 2, timing: 'later', note: '等待完整基线' }
  await api.patch({ management: { type: 'feedback', id: appearance.suggestion.decisionId, ...feedback } })
  const held = await api.patch({ management: { type: 'review', id: 'held-decision' } })
  assert.equal(held.management.decisions.at(-1).action, 'wait')
  const rated = held.management.decisions.find(row => row.id === decision.id)
  for (const [axis, value] of Object.entries(feedback)) assert.equal(rated.feedback[axis], value)
  assert.equal(held.management.decisions.find(row => row.id === 'repeated-decision').feedback, undefined)
  assert.deepEqual(cards(held), [card])
  assert.deepEqual(held.management.tasks, [])

  const removed = await api.patch({ removeNodes: ['reused-suggestion', card.id],
    management: { type: 'feedback', id: decision.id, ...feedback, timing: 'now' } })
  assert.deepEqual(cards(removed), [])
  const archived = await api.patch({ management: { type: 'review', id: 'after-deletion' } })
  assert.equal(archived.management.decisions.at(-1).proposal.key, decision.proposal.key)
  assert.equal(archived.management.decisions[0].proposal.boardNodeId, card.id)
  assert.deepEqual(cards(archived), [])
  const recovered = await api.ok(`${projectPath}/history/${first.revision}/restore`,
    { revision: archived.revision, objectIds: [card.id] })
  assert.deepEqual(cards(recovered), [card])
  assert.deepEqual(position(recovered, card.id), position(first, card.id))
  assert.deepEqual(recovered.management.decisions, archived.management.decisions)
  assert.deepEqual(recovered.messages[0].contextIds, [card.id])
})

test('a timing-deferred conflict returns for new evidence without rewriting earlier appraisals', async t => {
  const api = await start(t)
  const target = { id: 'baseline', kind: 'fact', text: '模型在给定条件下收敛。' }
  const firstEvidence = { id: 'run-a', kind: 'evidence', text: '第一次测量存在未收敛的样本。' }
  await api.patch({ nodes: [target, firstEvidence], relations: [
    { id: 'contradicts-a', from: firstEvidence.id, to: target.id, meaning: 'contradicts' },
  ] })
  const review = id => api.patch({ management: { type: 'review', id } })
  const feedback = (id, direction = 4) => api.patch({ management: { type: 'feedback', id, value: 5, direction, timing: 'later' } })
  async function agenda() {
    const { revision } = await api.world()
    return (await api.ok(`/api/management/agenda?revision=${revision}`)).decision
  }

  const original = await review('initial-conflict')
  assert.equal(original.management.decisions.at(-1).proposal.key, 'contradiction:baseline')
  const rated = await feedback('initial-conflict')
  const firstFeedback = rated.management.decisions.at(-1).feedback
  await api.patch({ nodes: [{ id: 'run-a-alias', sourceId: firstEvidence.id }], positions: [{ id: firstEvidence.id, x: 140 }], relations: [
    { id: 'duplicate-appearance', from: 'run-a-alias', to: target.id, meaning: 'contradicts' },
  ] })
  assert.equal((await agenda()).action, 'wait')

  await api.patch({ nodes: [{ id: firstEvidence.id, text: '确认 6 组参数在复测中均未收敛。' }] })
  const revised = await agenda()
  assert.equal(revised.proposal.reopensDecisionId, 'initial-conflict')
  assert.deepEqual(revised.proposal.contextIds, ['baseline', 'run-a'])
  const reopened = await review('confirmed-conflict')
  assert.equal(reopened.management.decisions.at(-1).proposal.reopensDecisionId, 'initial-conflict')
  assert.deepEqual(reopened.management.decisions[0].feedback, firstFeedback)
  assert.deepEqual(cards(reopened), cards(original))
  await feedback('confirmed-conflict')
  assert.equal((await agenda()).action, 'wait')

  await api.patch({ nodes: [{ id: 'run-b', kind: 'evidence', text: '独立实验也没有收敛。' }], relations: [
    { id: 'contradicts-b', from: 'run-b', to: target.id, meaning: 'contradicts' },
  ] })
  const independent = await agenda()
  assert.equal(independent.proposal.reopensDecisionId, 'confirmed-conflict')
  assert.deepEqual(independent.proposal.contextIds, ['baseline', 'run-b', 'run-a'])
  await review('independent-conflict')
  await feedback('independent-conflict', 1)
  await api.patch({ nodes: [{ id: 'run-b', text: '独立实验以重复运行验证了这个结果。' }] })
  assert.equal((await agenda()).action, 'wait')
})

test('a model opportunity stages the exact board appearance and writes it only upon acceptance', async t => {
  const api = await start(t)
  await seedScope(api, 'note', true)
  await waitUntil(() => api.ok(modelPath), status => status.state === 'ready', 'No claimable model review')
  const { claim } = await api.ok(modelPath, { action: 'claim' })
  const baseline = await api.world()
  assert.equal(claim.basisRevision, baseline.revision)
  assert.deepEqual(cards(baseline), [])

  const choice = { action: 'suggest', reason: '建立统一基线后比较不同观察窗口。', contextIds: ['basis'],
    opportunity: { id: 'compare-windows', title: '比较观察窗口', capability: 'research' } }
  const finished = await api.ok(modelPath, { action: 'complete', id: claim.id, leaseId: claim.leaseId, choice })
  assert.equal(finished.state, 'proposed')
  const detail = await api.ok(proposalPath(finished.proposalId))
  const previewId = detail.managementReview.suggestionId
  assert.ok(previewId)
  assert.ok(detail.changes.some(change => change.collection === 'nodes' && change.id === previewId && change.operation === 'add'))
  assert.deepEqual(await api.world(), baseline)

  const applied = await api.ok(proposalPath(finished.proposalId), { action: 'apply' })
  assert.equal(applied.revision, baseline.revision + 1)
  const decision = applied.management.decisions.at(-1)
  assert.equal(decision.author, 'codex')
  assert.equal(decision.basisRevision, baseline.revision)
  assert.equal(decision.proposal.key, 'opportunity:compare-windows')
  const card = checkCard(applied, decision, 'basis')
  assert.equal(card.id, previewId)
  assert.deepEqual(cards(applied), [card])
  assert.deepEqual(applied.management.tasks, [])
  assert.equal(applied.management.observation, undefined)
  assert.equal((await api.request(proposalPath(finished.proposalId), { action: 'apply' })).status, 404)
  await delay(reviewDelay * 3)
  assert.deepEqual(await api.world(), applied)

  const queued = await api.patch({ management: { type: 'enqueue', id: 'explicit-followup', decisionId: decision.id } })
  assert.equal(queued.management.tasks.length, 1)
  assert.equal(queued.management.tasks[0].decisionId, decision.id)
  assert.equal(queued.management.tasks[0].status, 'queued')
})
