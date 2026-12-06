import assert from 'node:assert/strict'
import test from 'node:test'
import { applyProjectPatch } from '../src/project.mjs'
import { describeChanges } from '../server-project-history.mjs'
import { canRenewProposal, planProposalRenewal } from '../server-proposal-renewal.mjs'

const empty = { id: 'study', title: 'Study', revision: 0, nodes: [], positions: [], relations: [], groups: [], messages: [] }
const change = (world, patch) => ({ ...applyProjectPatch(world, { revision: world.revision, ...patch }), revision: world.revision + 1 })
const base = change(empty, { nodes: [{ id: 'room', text: 'Readings' }, { id: 'artifact', text: 'Initial premise', color: '#112233' },
  { id: 'neighbor', text: 'Another study' }, { id: 'reference', kind: 'evidence', text: 'Old passage' }] })

function stage(basis, fields) {
  const patch = { revision: basis.revision, ...fields }
  return JSON.parse(JSON.stringify({ id: 'proposed', actor: 'gpt', basedOnRevision: basis.revision, patch,
    changes: describeChanges(basis, applyProjectPatch(basis, patch)) }))
}

test('renewal carries the exact non-overlapping graph delta and preserves newer reads, movement, and purpose', () => {
  const proposal = stage(base, { nodes: [{ id: 'artifact', text: 'Revised premise', color: '#112233' }],
    positions: [{ id: 'artifact', x: 180 }, { id: 'neighbor', y: 42 }] })
  const latest = change(base, { nodes: [{ id: 'artifact', color: '#334455' }, { id: 'reference', text: 'New evidence' }],
    positions: [{ id: 'artifact', y: 210 }, { id: 'neighbor', y: 42 }], outline: { title: 'Compare mechanisms', text: 'Updated purpose' } })
  const plan = planProposalRenewal(proposal, base, latest)
  assert.equal(plan.status, 'ready')
  assert.deepEqual(plan.patch, { revision: latest.revision,
    nodes: [{ id: 'artifact', text: 'Revised premise' }], positions: [{ id: 'artifact', x: 180 }] })
  const outcome = applyProjectPatch(latest, plan.patch)
  assert.deepEqual(plan.changes, describeChanges(latest, outcome))
  assert.equal(outcome.nodes.find(node => node.id === 'artifact').color, '#334455')
  assert.equal(outcome.nodes.find(node => node.id === 'reference').text, 'New evidence')
  assert.equal(outcome.positions.find(position => position.id === 'artifact').y, 210)
  assert.deepEqual(outcome.outline, latest.outline)
})

test('already realized edits are redundant, while concurrent edits to the same value or delete target conflict', () => {
  const proposal = stage(base, { nodes: [{ id: 'artifact', text: 'Revised premise' }] })
  const applied = change(base, proposal.patch)
  assert.equal(planProposalRenewal(proposal, base, applied).status, 'redundant')
  const overlap = planProposalRenewal(proposal, base, change(base, { nodes: [{ id: 'artifact', text: 'Different premise' }] }))
  assert.deepEqual(overlap.conflicts, [{ collection: 'nodes', id: 'artifact', reason: 'changed-field', fields: ['text'], title: 'Different premise' }])
  const removal = stage(base, { removeNodes: ['artifact'] })
  const revised = change(base, { positions: [{ id: 'artifact', y: 75 }] })
  assert.deepEqual(planProposalRenewal(removal, base, revised).conflicts,
    [{ collection: 'positions', id: 'artifact', reason: 'delete-overlap', fields: ['y'] }])
  const removed = change(base, { removeNodes: ['artifact'] })
  assert.deepEqual(planProposalRenewal(proposal, base, removed).conflicts,
    [{ collection: 'nodes', id: 'artifact', reason: 'row-removed', title: 'Initial premise' }])
})

test('destructive renewal detects new child, reuse, citation, group, or edge collateral', () => {
  const proposal = stage(base, { removeNodes: ['artifact'] })
  const latest = change(base, { nodes: [{ id: 'child', parentId: 'artifact' }, { id: 'reuse', sourceId: 'artifact' },
    { id: 'reference', sources: [{ id: 'cite', label: 'Live reference', objectId: 'artifact' }] }],
    groups: [{ id: 'local-group', scope: 'artifact' }], relations: [{ id: 'later-link', from: 'artifact', to: 'neighbor' }] })
  const plan = planProposalRenewal(proposal, base, latest)
  assert.equal(plan.status, 'conflict')
  assert.deepEqual(plan.conflicts.map(({ id, reason, fields }) => ({ id, reason, fields })), [
    { id: 'reference', reason: 'unreviewed-cascade', fields: ['sources'] },
    { id: 'child', reason: 'dependency-missing', fields: ['parentId'] },
    { id: 'reuse', reason: 'dependency-missing', fields: ['sourceId'] },
    { id: 'local-group', reason: 'unreviewed-cascade', fields: ['scope'] },
    { id: 'later-link', reason: 'unreviewed-cascade', fields: ['from'] },
  ])
  assert.ok(!plan.patch)
})

test('renewal does not retarget related endpoints, ports, ancestor spaces, or new canonical views', () => {
  const nested = change(base, { nodes: [{ id: 'artifact', parentId: 'room' }, { id: 'actor', parentId: 'room', text: 'Previously scoped' }],
    relations: [{ id: 'link', from: 'artifact', to: 'actor', label: 'Original relation' }] })
  const label = stage(nested, { relations: [{ id: 'link', label: 'New relation' }] })
  const retargeted = change(nested, { relations: [{ id: 'link', to: 'neighbor', crossSpace: true }] })
  const retargeting = planProposalRenewal(label, nested, retargeted)
  assert.deepEqual(retargeting.conflicts.map(({ id, fields }) => ({ id, fields })), [{ id: 'link', fields: ['to', 'crossSpace'] }])
  const revisedMeaning = change(nested, { relations: [{ id: 'link', meaning: 'dependsOn' }] })
  assert.deepEqual(planProposalRenewal(label, nested, revisedMeaning).conflicts.map(({ id, fields }) => ({ id, fields })),
    [{ id: 'link', fields: ['meaning'] }])
  const alteredPort = change(nested, { nodes: [{ id: 'artifact', ports: [{ id: 'out', name: '', direction: 'out', side: 'top', offset: 0.3 }] }] })
  assert.deepEqual(planProposalRenewal(label, nested, alteredPort).conflicts.map(({ id, fields }) => ({ id, fields })),
    [{ id: 'link', fields: ['fromPort'] }])
  const movedScope = change(nested, { nodes: [{ id: 'room', parentId: 'neighbor' }] })
  assert.deepEqual(planProposalRenewal(label, nested, movedScope).conflicts.map(({ id, fields }) => ({ id, fields })),
    [{ id: 'room', fields: ['parentId'] }])
  const edit = stage(nested, { nodes: [{ id: 'artifact', text: 'New premise' }] })
  const reused = change(nested, { nodes: [{ id: 'reused-at-root', sourceId: 'artifact' }] })
  assert.deepEqual(planProposalRenewal(edit, nested, reused).conflicts.map(({ id, fields }) => ({ id, fields })),
    [{ id: 'reused-at-root', fields: ['parentId', 'sourceId'] }])
})

test('folding and deletion respect group members while a rename preserves recent unrelated group membership', () => {
  const grouped = change(base, { groups: [{ id: 'study-group', name: 'Study group' }], positions: [{ id: 'artifact', groups: ['study-group'] }] })
  const fold = stage(grouped, { groups: [{ id: 'study-group', collapsed: true }] })
  const removal = stage(grouped, { removeGroups: ['study-group'] })
  const rename = stage(grouped, { groups: [{ id: 'study-group', name: 'Updated group title' }] })
  const latest = change(grouped, { positions: [{ id: 'neighbor', groups: ['study-group'] }] })
  for (const proposal of [fold, removal]) assert.deepEqual(planProposalRenewal(proposal, grouped, latest).conflicts,
    [{ collection: 'positions', id: 'neighbor', reason: 'dependency-changed', fields: ['groups'], title: 'Another study' }])
  const renamed = planProposalRenewal(rename, grouped, latest)
  assert.equal(renamed.status, 'ready')
  assert.deepEqual(renamed.patch.groups, [{ id: 'study-group', name: 'Updated group title' }])
})

test('cited evidence and semantic endpoints retain material contents while cosmetic edits are accepted', () => {
  const proposal = stage(base, { nodes: [{ id: 'claim', text: 'Candidate explanation', kind: 'hypothesis',
    sources: [{ id: 'cite', label: 'Source', objectId: 'reference', excerpt: 'Old passage' }] }],
  relations: [{ id: 'basis-link', from: 'claim', to: 'artifact', meaning: 'dependsOn' }] })
  const cosmetic = change(base, { nodes: [{ id: 'reference', color: '#998877' }, { id: 'artifact', color: '#446655' }],
    positions: [{ id: 'reference', x: 420 }, { id: 'artifact', y: 80 }] })
  assert.equal(planProposalRenewal(proposal, base, cosmetic).status, 'ready')
  const changed = change(cosmetic, { nodes: [{ id: 'reference', text: 'Updated quotation' }, { id: 'artifact', text: 'New premise' }] })
  assert.deepEqual(planProposalRenewal(proposal, base, changed).conflicts.map(({ id, reason, fields }) => ({ id, reason, fields })), [
    { id: 'reference', reason: 'dependency-changed', fields: ['text'] },
    { id: 'artifact', reason: 'dependency-changed', fields: ['text'] },
  ])
})

test('normalization keeps the full latest semantic diff, including a generated verification review', () => {
  const verified = change(base, { nodes: [{ id: 'artifact', stable: true }] })
  const proposal = stage(verified, { nodes: [{ id: 'artifact', text: 'New premise for verification' }] })
  const latest = change(verified, { nodes: [{ id: 'reference', text: 'New evidence' }], outline: { title: 'Research' } })
  const plan = planProposalRenewal(proposal, verified, latest)
  assert.equal(plan.status, 'ready')
  assert.deepEqual(plan.changes, describeChanges(latest, applyProjectPatch(latest, plan.patch)))
  assert.ok(plan.changes.some(change => change.collection === 'verificationReviews'))
  assert.equal(plan.patch.verificationReviews, undefined)
})

test('renewal requires the recorded canvas proposal and its original private historical basis', () => {
  const proposal = stage(base, { positions: [{ id: 'artifact', x: 80 }] })
  const latest = change(base, { positions: [{ id: 'neighbor', x: 90 }] })
  assert.equal(canRenewProposal(proposal), true)
  assert.equal(planProposalRenewal(proposal, base, base).status, 'current')
  assert.equal(planProposalRenewal(proposal, null, latest).reason, 'missing-basis')
  assert.equal(planProposalRenewal(proposal, { ...base, id: 'other' }, latest).reason, 'missing-basis')
  assert.equal(planProposalRenewal({ ...proposal, changes: [] }, base, latest).reason, 'proposal-cannot-be-replayed')
  for (const unsupported of [{ ...proposal, experimentRun: {} }, { ...proposal, workerResult: {} },
    { ...proposal, patch: { ...proposal.patch, management: {} } }, { ...proposal, patch: { ...proposal.patch, message: {} } }]) {
    assert.equal(canRenewProposal(unsupported), false)
    assert.equal(planProposalRenewal(unsupported, base, latest).reason, 'unsupported-proposal')
  }
})
