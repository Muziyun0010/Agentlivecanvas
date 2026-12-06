import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
const { outputFiles: [source] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/Collaboration.jsx', import.meta.url))],
  bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' },
})
const module = { exports: {} }
new Function('require', 'module', 'exports', source.text)(require, module, module.exports)
const { CollaborationPanel, ProposalReceipt, readProposalReview } = module.exports

const world = { id: 'test', revision: 1, nodes: [], relations: [] }
const peers = Array.from({ length: 24 }, (_, index) => ({ id: `peer-${String(index + 1).padStart(2, '0')}`,
  actor: 'user', name: `研究者-${String(index + 1).padStart(2, '0')}`, scope: null, selection: [],
  camera: { x: 0, y: 0, z: 1 }, status: 'idle' }))
const proposals = Array.from({ length: 32 }, (_, index) => ({ id: `proposal-${index+1}`, actor: 'codex',
  basedOnRevision: index + 1, changes: [] }))
const render = (participants, follow) => renderToStaticMarkup(createElement(CollaborationPanel, {
  view: { world, projectId: world.id }, follow, collaboration: { participants, proposals, connected: true },
}))

test('collaboration shows a bounded proposal queue and a closed, stably ordered live participant list', () => {
  const markup = render(peers)
  assert.ok(markup.indexOf('修改提案') < markup.indexOf('实时参与者'))
  assert.match(markup, /32 项待审/)
  assert.match(markup, /再显示 5 项提案/)
  assert.equal((markup.match(/class="inspect-item collaboration-proposal"/g) ?? []).length, 5)
  assert.match(markup, /<details class="pane-fold collaboration-fold"><summary>实时参与者 <small>24<\/small>/)
  assert.match(markup, /再显示 5 位参与者/)
  assert.equal((markup.match(/aria-pressed="false"/g) ?? []).length, 5)
  const reversed = [...peers].reverse().map(peer => peer.id === 'peer-24' ? { ...peer, status: '更新视角' } : peer)
  assert.equal(render(reversed), markup)
  const following = render(reversed, 'peer-24')
  assert.match(following, /跟随 研究者-24/)
  assert.match(following, /aria-pressed="true">停止跟随/)
  assert.ok(following.indexOf('研究者-24') < following.indexOf('研究者-01'))
})

test('a last shared AI view remains followable without counting as an active participant', () => {
  const peer = { ...peers[0], name:'跨回合研究', actor:'gpt', online:false,
    status:'此活动已结束', activity:{ kind:'editing', ids:[] } }
  const markup = render([peer])
  assert.match(markup, /实时参与者 <small>0 · 1 个已分享视角<\/small>/)
  assert.match(markup, /暂时不在线 · 上次分享的视角/)
  assert.doesNotMatch(markup, /此活动已结束|正在编辑/)
  assert.match(markup, /aria-pressed="false">跟随视角/)
  assert.match(render([peer], peer.id), /aria-pressed="true">停止跟随/)
  assert.doesNotMatch(render([{ ...peer, scope:'deleted' }]), />跟随视角</)
})

test('MCP settings stay collapsed and expose only the current project address', () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'http://127.0.0.1:4317' } } })
  try {
    const projectId = 'study:project'
    const markup = renderToStaticMarkup(createElement(CollaborationPanel, {
      view: { world: { ...world, id: projectId }, projectId }, codexSetupTarget: 'repository-example',
      collaboration: { participants: [], proposals: [], connected: true },
    }))
    assert.match(markup, /<details class="pane-fold collaboration-fold ai-connection"><summary>MCP 连接/)
    assert.match(markup, /http:\/\/127\.0\.0\.1:4317\/mcp\?projectId=study%3Aproject/)
    assert.match(markup, /复制地址/)
    assert.doesNotMatch(markup, /codex:\/\/|添加仓库文件夹|手动配置 Codex|接入 Codex|打开执行资源/)
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else delete globalThis.window
  }
})

const receipt = { id: 'proposal:historical', actor: 'codex', reviewId: 'prior-review', basedOnRevision: 1,
  resolvedRevision: 4, createdAt: '2026-12-06T10:00:00.000Z', resolvedAt: '2026-12-06T10:05:00.000Z',
  status: 'applied', subject: '实验复核', taskId: 'task-1' }

test('processed proposal receipts remain accessible alongside the existing pending queue', () => {
  const markup = renderToStaticMarkup(createElement(CollaborationPanel, {
    view: { world, projectId: world.id }, collaboration: {
      participants: [], proposals, connected: true, proposalReceipts: [
        receipt, { ...receipt, reviewId: 'later-review', status: 'dismissed' },
      ], proposalReceiptCount: 18,
    },
  }))
  assert.match(markup, /32 项待审/)
  assert.match(markup, /<details class="pane-fold collaboration-fold proposal-receipts"><summary>已处理提案 <small>18/)
  assert.match(markup, /已采纳 · 实验复核/)
  assert.match(markup, /已关闭 · 实验复核/)
  assert.match(markup, /Codex · 依据 r1 · 处理于 r4/)
  assert.match(markup, /proposal=proposal%3Ahistorical&amp;reviewId=prior-review/)
  assert.match(markup, /proposal=proposal%3Ahistorical&amp;reviewId=later-review/)
  assert.match(markup, /查看更早提案/)
})

test('an open terminal receipt is read-only and preserves the exact review and task links', () => {
  const experimentEvidence = { id: 'saved-run', recordedAt: '2026-12-07T00:00:00.000Z' }
  const markup = renderToStaticMarkup(createElement(ProposalReceipt, {
    projectId: world.id, row: { ...receipt, experimentEvidence }, onOpenWorker() {}, onLocateEvidence() {},
  }))
  assert.match(markup, /已采纳 · 实验复核/)
  assert.match(markup, /提案 ID <code>proposal:historical<\/code>/)
  assert.match(markup, /查看任务/)
  assert.match(markup, /定位实验证据/)
  assert.match(markup, /proposal=proposal%3Ahistorical&amp;reviewId=prior-review/)
  assert.doesNotMatch(markup, /应用修改|采纳写回|采纳判断|关闭提案/)
  const sweep = { ...experimentEvidence, trials: [{ id: 'trial-1' }, { id: 'trial-2' }] }
  assert.match(renderToStaticMarkup(createElement(ProposalReceipt, {
    projectId: world.id, row: { ...receipt, experimentEvidence: sweep }, onLocateEvidence() {},
  })), /定位扫描汇总/)
  assert.doesNotMatch(renderToStaticMarkup(createElement(ProposalReceipt, {
    projectId: world.id, row: { ...receipt, status: 'dismissed', experimentEvidence }, onLocateEvidence() {},
  })), /定位实验证据/)
})

test('an exact review link opens its terminal receipt when the proposal is consumed or the ID is reused', async t => {
  const requests = []
  let reused = false
  t.mock.method(globalThis, 'fetch', async path => {
    const url = new URL(path, 'http://127.0.0.1')
    requests.push(url)
    if (url.pathname.endsWith('/status')) return Response.json(receipt)
    return reused ? Response.json({ id: receipt.id, reviewId: 'new-review', basedOnRevision: 5 }) :
      Response.json({ error: '提案不存在或已处理。' }, { status: 404 })
  })
  assert.deepEqual(await readProposalReview(world.id, receipt.id, receipt.reviewId), receipt)
  assert.equal(requests.at(-1).pathname, '/api/collaboration/proposals/proposal%3Ahistorical/status')
  assert.equal(requests.at(-1).searchParams.get('reviewId'), receipt.reviewId)
  assert.equal(requests.at(-1).searchParams.get('projectId'), world.id)
  reused = true
  assert.deepEqual(await readProposalReview(world.id, receipt.id, receipt.reviewId), receipt)
  const pending = await readProposalReview(world.id, receipt.id, 'new-review')
  assert.equal(pending.reviewId, 'new-review')
  assert.equal(requests.at(-1).pathname, '/api/collaboration/proposals/proposal%3Ahistorical')
})
