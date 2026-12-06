import assert from 'node:assert/strict'
import test from 'node:test'
import { applyBoardAttention, boardPatch, makeBoard, noteAttention, noteFrameLayout, noteIsFolded,
  reconcileBoard } from '../src/board-store.mjs'
import { attentionLabels, projectAttention } from '../src/project-attention.mjs'
import { applyProjectPatch } from '../src/project.mjs'

const empty = () => ({ schemaVersion: 1, id: 'review-test', title: '研究', revision: 0,
  nodes: [], positions: [], relations: [], messages: [] })

test('updated evidence raises the stable original and remote reusable card until it is verified again', () => {
  const initial = applyProjectPatch(empty(), {
    nodes: [{ id: 'scope' }, { id: 'sample', kind: 'evidence', text: '校准通过' },
      { id: 'result', kind: 'fact', stable: true, text: '实验结论\n待查看的正文',
        semantic: { status: 'verified', checkedAt: '2026-12-01T05:00:00.000Z' } },
      { id: 'reference', sourceId: 'result', parentId: 'scope' }],
    positions: [{ id: 'result', h: 108 }, { id: 'reference', x: -440, h: 108 }],
    relations: [{ id: 'support', from: 'sample', to: 'result', meaning: 'supports' }],
  })
  const original = makeBoard(initial, null, null)
  const reference = makeBoard(initial, 'scope', null)
  const calmLayout = noteFrameLayout(reference.getNode('reference'))
  assert.ok(noteIsFolded(original.getNode('result')))
  assert.ok(noteIsFolded(reference.getNode('reference')))

  const revised = applyProjectPatch(initial, { nodes: [{ id: 'sample', text: '校准失败' }] })
  assert.equal(projectAttention(revised).records.get('result').reason, 'basis-changed')
  assert.equal(projectAttention(revised).records.has('reference'), false)
  reconcileBoard(original, revised, null)
  reconcileBoard(reference, revised, 'scope')
  for (const [store, id] of [[original, 'result'], [reference, 'reference']]) {
    const note = store.getNode(id)
    assert.equal(noteAttention(note), 'basis-changed')
    assert.equal(noteIsFolded(note), false)
    assert.equal(note.h, 108)
  }
  assert.equal(reference.getNode('reference').x, -440)
  assert.ok(noteFrameLayout(reference.getNode('reference')).gap < calmLayout.gap)
  assert.equal(noteAttention({ ...reference.getNode('reference'), id: 'copy', data: {
    ...reference.getNode('reference').data, sourceId: undefined,
  } }), undefined)
  assert.equal(boardPatch(revised, null, original), null)
  assert.equal(boardPatch(revised, 'scope', reference), null)

  const verified = applyProjectPatch(revised, { nodes: [{ id: 'result', semantic: {
    status: 'verified', checkedAt: '2026-12-06T06:00:00.000Z',
  } }] })
  reconcileBoard(original, verified, null)
  reconcileBoard(reference, verified, 'scope')
  assert.equal(projectAttention(verified).records.get('result').calm, true)
  assert.equal(noteAttention(original.getNode('result')), undefined)
  assert.ok(noteIsFolded(reference.getNode('reference')))
  assert.equal(noteFrameLayout(reference.getNode('reference')), calmLayout)
})

test('acknowledging new evidence restores the deferred question without changing the canvas layout', () => {
  const initial = applyProjectPatch(empty(), {
    nodes: [{ id: 'question', kind: 'question', text: '结论能否推广？', stable: true, semantic: { status: 'deferred' } }],
    positions: [{ id: 'question', h: 108 }],
  })
  const fromEvidence = applyProjectPatch(initial, {
    nodes: [{ id: 'finding', kind: 'evidence', text: '新条件下重复测量' }],
    relations: [{ id: 'counter', from: 'finding', to: 'question', meaning: 'contradicts' }],
  })
  const board = makeBoard(fromEvidence, null, null)
  const review = fromEvidence.questionReviews[0]
  assert.equal(noteAttention(board.getNode('question')), 'question-review')
  assert.equal(board.getNode('question').data.semantic.status, 'deferred')
  const kept = applyProjectPatch(fromEvidence, { questionReview: { id: review.id, revision: review.revision, action: 'keep' } })
  reconcileBoard(board, kept, null)
  assert.equal(noteAttention(board.getNode('question')), undefined)
  assert.ok(noteIsFolded(board.getNode('question')))
  assert.deepEqual(kept.positions, fromEvidence.positions)
})

test('expiry updates the canvas display and paints the structural cue while keeping an in-progress edit', () => {
  const expiresAt = '2099-02-04T08:00:00.000Z'
  const expiry = Date.parse(expiresAt)
  const world = applyProjectPatch(empty(), {
    nodes: [{ id: 'fact', kind: 'fact', text: '今日测量\n两次读数一致', stable: true, semantic: {
      status: 'verified', checkedAt: '2099-02-01T08:00:00.000Z', expiresAt,
    } }],
    positions: [{ id: 'fact', h: 108 }],
  })
  const before = projectAttention(world, expiry - 1)
  assert.equal(before.nextExpiry, expiry)
  assert.equal(before.records.get('fact').calm, true)
  const board = makeBoard(world, null, null)
  board.updateNode('fact', { content: '未保存的正文' })
  const after = projectAttention(world, expiry)
  assert.equal(after.nextExpiry, Infinity)
  applyBoardAttention(board, after.records)
  assert.equal(noteAttention(board.getNode('fact')), 'expired')
  assert.deepEqual(boardPatch(world, null, board).nodes, [{ id: 'fact', text: '未保存的正文' }])
  assert.equal(board.getNode('fact').h, 108)

  const written = []
  const ctx = new Proxy({ measureText: text => ({ width: text.length * 9 }),
    createLinearGradient: () => ({ addColorStop() {} }),
    fillText: text => written.push(text) }, { get: (target, key) => target[key] ?? (() => {}) })
  const node = board.getNode('fact')
  board.getNodeTypeDef(node.type).renderCanvas(ctx, node, { zoom: 0.4, fluidStore: board })
  assert.ok(written.includes(attentionLabels.expired))
  assert.equal(written.some(text => text.includes('已稳定')), false)
  board.undo()
  assert.equal(boardPatch(world, null, board), null)
  assert.equal(noteAttention(board.getNode('fact')), 'expired')
})
