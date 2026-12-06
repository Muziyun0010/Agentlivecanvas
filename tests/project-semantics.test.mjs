import assert from 'node:assert/strict'
import test from 'node:test'
import { questionAssessment, semanticDue, semanticFreshness, semanticImpact, semanticRevisionChanges,
  validateSemantic } from '../src/project-semantics.mjs'

const observed = '2026-12-06T10:00:00.000Z'
const expires = '2026-12-06T11:00:00.000Z'

test('freshness separates a time-limited observation from temporary or unchecked information', () => {
  const verified = { id: 'live', semantic: { observedAt: observed, expiresAt: expires, temporalClass: 'dynamic' } }
  const conditionsOnly = { id: 'conditions', semantic: { revalidateWhen: '接口清单变动后' } }
  assert.equal(semanticFreshness(verified, Date.parse(observed)), 'current')
  assert.equal(semanticFreshness(verified, Date.parse(expires)), 'expired')
  assert.equal(semanticFreshness({ semantic: { observedAt: observed, temporalClass: 'ephemeral' } }, Date.parse(expires)), 'unchecked')
  assert.deepEqual(semanticDue({ nodes: [verified, conditionsOnly, { ...verified, id: 'reuse', sourceId: 'live' }] },
    Date.parse(expires)), [{ id: 'live', freshness: 'expired' }, { id: 'conditions', freshness: 'unchecked' }])
  assert.throws(() => validateSemantic({ checkedAt: expires, expiresAt: observed }), /有效期早于上次验证/)
  assert.throws(() => validateSemantic({ confidence: 1.1 }), /置信度/)
})

test('IR checks local endpoint and exact code mapping metadata', () => {
  const ir = {
    version: '12', boundary: '仅处理本机研究对象',
    interfaces: [{ id: 'intake', direction: 'input', type: 'ProjectEvent' }],
    behaviors: [{ id: 'review', when: '检测到新版本', effect: '记录受影响对象' }],
    dataFlows: [{ from: 'intake', to: 'review', data: '项目版本事件' }],
    invariants: ['同一修订只应用一次'], acceptance: ['检测到版本过时事件'],
    code: [{ repository: 'workbench', path: 'src/project.mjs', revision: 'main@abc', symbol: 'applyProjectPatch',
      startLine: 3, endLine: 70 }],
  }
  assert.deepEqual(validateSemantic({ lifecycle: 'implemented', ir }), { lifecycle: 'implemented', ir })
  assert.throws(() => validateSemantic({ ir: { ...ir, dataFlows: [{ from: 'intake', to: 'missing', data: '数据' }] } }), /已声明/)
  assert.throws(() => validateSemantic({ ir: { ...ir, code: [{ ...ir.code[0], path: '../private' }] } }), /相对路径/)
})

function makeWorld() {
  return {
    nodes: [{ id: 'observation', kind: 'evidence', text: '测量' },
      { id: 'candidate', kind: 'hypothesis' }, { id: 'reused', sourceId: 'candidate' },
      { id: 'question', kind: 'question', semantic: { status: 'deferred' } },
      { id: 'plan', kind: 'ir', semantic: { ir: { version: '12' } } }, { id: 'implementation', kind: 'code' }],
    relations: [{ id: 'supports', from: 'observation', to: 'reused', meaning: 'supports' },
      { id: 'candidate-for', from: 'candidate', to: 'question', meaning: 'candidate' },
      { id: 'plan-needs-question', from: 'plan', to: 'question', meaning: 'dependsOn' },
      { id: 'code-needs-plan', from: 'implementation', to: 'plan', meaning: 'dependsOn' },
      { id: 'loop', from: 'question', to: 'plan', meaning: 'dependsOn' }],
  }
}

test('impact traverses typed cross-view links, with stable identities and no duplicate cycles', () => {
  const world = makeWorld()
  const affected = semanticImpact(world, ['observation'])
  assert.deepEqual(affected.map(({ id, distance }) => [id, distance]), [
    ['candidate', 1], ['question', 2], ['plan', 3], ['implementation', 4],
  ])
  assert.deepEqual(semanticImpact(world, ['reused']), semanticImpact(world, ['candidate']))
  const assessment = questionAssessment(world, 'question')
  assert.deepEqual(assessment.candidates.map(link => link.sourceId), ['candidate'])
  assert.deepEqual(assessment.support.map(link => [link.sourceId, link.targetId]), [['observation', 'candidate']])
})

test('new, edited or deleted research evidence can put a deferred question back in view', () => {
  const former = makeWorld()
  const revised = structuredClone(former)
  revised.nodes[0].text = '重复测量揭示差异'
  assert.deepEqual(semanticRevisionChanges(former, { ...former, positions: [{ id: 'plan', x: 40 }] }).changed, [])
  const change = semanticRevisionChanges(former, revised)
  assert.deepEqual(change.changed, [{ id: 'observation', change: 'updated' }])
  assert.deepEqual(change.reactivatable, ['question'])
  assert.ok(change.affected.some(item => item.id === 'implementation'))

  const without = { nodes: revised.nodes.filter(node => node.id !== 'observation'), relations: revised.relations.slice(1) }
  const removed = semanticRevisionChanges(revised, without)
  assert.deepEqual(removed.changed, [{ id: 'observation', change: 'removed' }, { id: 'candidate', change: 'link' }])
  assert.deepEqual(removed.reactivatable, ['question'])
  assert.ok(removed.affected.some(item => item.id === 'implementation'))
})
