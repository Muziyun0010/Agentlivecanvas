import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
const { outputFiles: [source] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/Conversation.jsx', import.meta.url))],
  bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' }, logOverride: { 'empty-import-meta': 'silent' },
})
const module = { exports: {} }
new Function('require', 'module', 'exports', source.text)(require, module, module.exports)
const { Conversation } = module.exports

const request = { id: 'question', sender: 'user', text: '请复核这项记录。', contextIds: [],
  ts: '2026-12-06T10:35:00Z', contextRevision: 1 }
const failed = { id: 'failed-first', title: '复核记录', status: 'failed', capability: 'research',
  scopeId: null, contextIds: [], estimatedTokens: 8000,
  createdAt: request.ts, createdRevision: request.contextRevision - 1,
  discussion: { requestId: request.id, threadId: null, text: request.text }, result: { text: '本机 Codex 执行未完成。' } }
const store = { subscribe() { return () => {} }, getSelection() { return [] } }
function render(tasks, messages = [request]) {
  const nodes = new Map()
  const world = { id: 'workbench-test', messages, management: {
    tasks, workers: [], resources: { concurrency: 1, tokenBudget: null },
  } }
  return renderToStaticMarkup(createElement(Conversation, { view: { world, scope: null, store }, nodes, active: true,
    contextIds: [], onOpenWorker() {} }))
}

test('the originating discussion shows a failed task and an explicit retry, then links the earlier attempt', () => {
  const failedMarkup = render([failed])
  assert.match(failedMarkup, /Codex 已失败/)
  assert.match(failedMarkup, /重试 Codex/)
  assert.match(failedMarkup, /本机 Codex 执行未完成/)

  const retry = { ...failed, id: 'queued-retry', status: 'queued', result: undefined,
    discussion: { ...failed.discussion, retryOf: failed.id } }
  const queuedMarkup = render([failed, retry])
  assert.match(queuedMarkup, /等待登记适用的只读 Worker/)
  assert.match(queuedMarkup, /查看上次尝试/)
  assert.doesNotMatch(queuedMarkup, /重试 Codex|本机 Codex 执行未完成/)

  const missingMarkup = render([{ ...failed, contextIds: ['deleted-input'] }])
  assert.match(missingMarkup, /disabled="">重试 Codex/)
  assert.match(missingMarkup, /任务依据或目标空间已移除/)
})

test('Codex replies show their execution basis and link back to the original request when available', () => {
  const completed = { ...failed, id: 'reply', status: 'completed', basisRevision: 4, staleRevision: 8,
    staleContextIds: ['research-question'], result: { text: '已复核。', basisRevision: 4,
      basisChange: { revision: 5, contextIds: ['research-question'] } } }
  const reply = { ...request, id: completed.id, text: completed.result.text, sender: 'codex', contextRevision: 6 }
  const markup = render([completed], [request, reply])
  assert.match(markup, /执行依据 r4/)
  assert.match(markup, /记录时的项目版本">r6/)
  assert.match(markup, /回写时依据已变化/)
  assert.match(markup, /依据在 r8 发生变化/)
  assert.match(markup, /查看原请求/)

  const archived = render([completed], [reply])
  assert.match(archived, /执行依据 r4/)
  assert.match(archived, /原请求已不可定位/)
  assert.doesNotMatch(archived, /查看原请求/)
})
