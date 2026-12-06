import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { codexReadTransport, codexWriteTransport } from '../src/management.mjs'

const { outputFiles: [source] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/ManagementPanel.jsx', import.meta.url))],
  bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' }, logOverride: { 'empty-import-meta': 'silent' },
})
const module = { exports: {} }
const require = createRequire(import.meta.url)
const react = require('react')
let formHooks
const reactForAssignmentForm = {
  ...react,
  useState(initial) {
    if (!formHooks) return react.useState(initial)
    const { slots } = formHooks
    const index = formHooks.index++
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
    return [slots[index], value => { slots[index] = value }]
  },
}
new Function('require', 'module', 'exports', source.text)(
  name => name === 'react' ? reactForAssignmentForm : require(name), module, module.exports,
)
const { localWorkerStartAction, ManagedWorkerControls, ManagementPanel, TaskAssignmentForm } = module.exports

const repository = { id: 'repo', directory: 'D:/Research/Local', bindingId: 'binding', scope: null }
const availability = { cli: 'found', managedHooks: 'not-detected' }
const reader = { id: 'reader', name: '资料复核', dispatch: 'external', environment: codexReadTransport, capabilities: ['research'] }
const writer = { ...reader, id: 'writer', name: '代码实现', environment: codexWriteTransport }
const snapshot = { availability, repositories: [repository], sessions: [] }
const activeDiscussion = { workerId: reader.id, mode: 'discussion', repositoryId: repository.id, state: 'listening' }
const alternate = { id: 'other-repo', directory: 'D:/Research/Other', bindingId: 'other-binding', scope: null }
const job = { id: 'task', title: '实现验证', status: 'queued', capability: 'research', scopeId: null, contextIds: [], estimatedTokens: 100 }

test('launch actions require a bound repository and explicit write authorization and keep separate modes', () => {
  assert.equal(localWorkerStartAction(snapshot, writer, 'assigned', repository.id, false), null)
  assert.deepEqual(localWorkerStartAction(snapshot, writer, 'assigned', repository.id, true), {
    action: 'start', workerId: writer.id, mode: 'assigned', repositoryId: repository.id, allowWorkspaceWrite: true,
  })
  assert.equal(localWorkerStartAction(snapshot, writer, 'discussion', repository.id, true), null)
  assert.equal(localWorkerStartAction(snapshot, reader, 'discussion', 'other-projects-repository', true), null)
  assert.equal(localWorkerStartAction({
    ...snapshot, availability: { ...availability, managedHooks: 'required' },
  }, reader, 'assigned', repository.id, false), null)
  const live = { ...snapshot, sessions: [activeDiscussion] }
  assert.equal(localWorkerStartAction(live, reader, 'discussion', repository.id, false), null)
  assert.deepEqual(localWorkerStartAction(live, reader, 'assigned', repository.id, true), {
    action: 'start', workerId: reader.id, mode: 'assigned', repositoryId: repository.id,
  })
})

test('the resource controls expose each managed listener state and leave stop available when launch is blocked', () => {
  const render = (data, props) => renderToStaticMarkup(createElement(ManagedWorkerControls, {
    snapshot: data, workers: [reader, writer], onSubmit() {}, ...props,
  }))
  const live = { ...snapshot, sessions: [activeDiscussion, { ...activeDiscussion, mode: 'assigned', state: 'starting' }] }
  const html = render(live)
  assert.match(html, /讨论监听<\/span><small>监听已连接/)
  assert.match(html, /派工监听<\/span><small>启动中/)
  assert.match(html, /aria-label="停止 资料复核 · 讨论监听"/)
  assert.match(html, /aria-label="停止 资料复核 · 派工监听"/)
  assert.match(html, /D:\/Research\/Local/)
  assert.match(html, /启动 Codex 监听/)

  const blocked = render({ ...live, availability: { ...availability, managedHooks: 'required' } })
  assert.match(blocked, /本机托管策略配置了钩子/)
  assert.match(blocked, /aria-label="停止 资料复核 · 派工监听"/)
  assert.doesNotMatch(blocked, /启动 Codex 监听/)

  const failed = render({ ...snapshot, sessions: [{ ...activeDiscussion, state: 'failed', error: '本机 CLI 未启动' }] })
  assert.match(failed, /清除失败记录/)
  assert.match(failed, /本机 CLI 未启动/)
  assert.match(failed, /启动 Codex 监听/)
  assert.match(render(null, { readError: '当前工作台服务未提供本机 Codex 监听管理。' }), /当前工作台服务未提供/)
})

function findElement(tree, predicate) {
  if (Array.isArray(tree)) return tree.map(child => findElement(child, predicate)).find(Boolean)
  return tree?.props && (predicate(tree) ? tree : findElement(tree.props.children, predicate))
}

function assignmentWorkflow(options) {
  const slots = [], sent = []
  const props = { job, candidates: [reader, writer], run: async command => { sent.push(command); return true }, ...options }
  function render() {
    formHooks = { slots, index: 0 }
    try { return TaskAssignmentForm(props) }
    finally { formHooks = undefined }
  }
  const field = label => findElement(render(), element => element.props['aria-label'] === label)
  return {
    props, sent, field, markup: () => renderToStaticMarkup(render()),
    submit: () => findElement(render(), element => element.type === 'form').props.onSubmit({
      preventDefault() {},
      currentTarget: { elements: { reason: { value: '核对实现' } }, reset() {} },
    }),
  }
}

test('a writable task with multiple folders must select one exact binding before confirming', async () => {
  const assignment = assignmentWorkflow({ repositories: [repository, alternate] })
  assignment.field('执行资源').props.onValueChange(writer.id)
  assert.equal(assignment.field('工作目录').props.value, '')
  assert.match(assignment.markup(), /D:\/Research\/Local.*D:\/Research\/Other/)
  await assignment.submit()
  assert.equal(assignment.sent.length, 0)
  assignment.field('工作目录').props.onValueChange(alternate.id)
  await assignment.submit()
  assert.equal(assignment.sent.length, 1)
  const { decisionId, ...sent } = assignment.sent[0]
  assert.ok(decisionId)
  assert.deepEqual(sent, {
    type: 'assign', id: job.id, workerId: writer.id, reason: '核对实现',
    repositoryId: alternate.id, repositoryBindingId: alternate.bindingId,
  })
  assert.equal(assignment.field('执行资源').props.value, '')
})

test('a preselected folder cannot silently switch binding or authorize the unscoped fallback', async () => {
  const assignment = assignmentWorkflow({ repositories: [repository] })
  assignment.field('执行资源').props.onValueChange(writer.id)
  assert.equal(assignment.field('工作目录').props.value, repository.id)
  assignment.props.repositories = [{ ...repository, bindingId: 'new-binding' }]
  assert.equal(assignment.field('工作目录').props.value, '')
  assert.match(assignment.markup(), /原选目录已变更/)
  await assignment.submit()
  assignment.props.repositories = []
  assert.match(assignment.markup(), /改用执行端指定目录/)
  await assignment.submit()
  assert.equal(assignment.sent.length, 0)
  assignment.field('执行资源').props.onValueChange(reader.id)
  assert.equal(assignment.field('工作目录'), undefined)
  await assignment.submit()
  assert.equal(assignment.sent[0].workerId, reader.id)
  assert.equal(Object.hasOwn(assignment.sent[0], 'repositoryId'), false)

  const legacy = assignmentWorkflow({ repositories: [] })
  legacy.field('执行资源').props.onValueChange(writer.id)
  assert.match(legacy.markup(), /将使用执行端指定的目录/)
  await legacy.submit()
  assert.equal(legacy.sent[0].workerId, writer.id)
  assert.equal(Object.hasOwn(legacy.sent[0], 'repositoryId'), false)
})

test('task and decision history show the approved directory and waiting status matches its listener', () => {
  const worker = { ...writer, model: 'codex', scopeIds: [], concurrency: 1 }
  const assignment = { workerId: worker.id, model: worker.model, environment: worker.environment,
    basisRevision: 2, decisionId: 'decision', repository }
  const decision = { id: 'decision', basisRevision: 2, at: '2026-01-01T00:00:00Z', action: 'assign',
    taskAssignment: { ...assignment, taskId: job.id, title: job.title, workerName: worker.name } }
  const world = { id: 'project', revision: 3, nodes: [], messages: [], relations: [], groups: [],
    management: { workers: [worker], tasks: [{ ...job, assignment }], decisions: [decision], resources: { concurrency: 2, tokenBudget: null } } }
  const render = (repositories, repositoryIds, mode = 'workers') => renderToStaticMarkup(createElement(ManagementPanel, {
    world, mode, repositories, onCommand() {},
    workerListeners: [{ workerId: worker.id, state: 'idle', modes: ['assigned'], assignedRepositoryIds: repositoryIds }],
  }))
  assert.match(render([repository, alternate], [alternate.id]), /已连接的派工监听使用其他工作目录/)
  assert.match(render([repository], undefined), /派工监听的工作目录尚未核实/)
  assert.match(render([repository], [repository.id]), /派工监听空闲，等待领取/)
  assert.match(render([alternate], [repository.id]), /原工作目录已解除绑定，请重新分配/)
  assert.match(render([alternate, { ...repository, scope: undefined }], [repository.id]), /原工作目录已解除绑定，请重新分配/)
  assert.match(render([repository], [repository.id], 'manager'), /工作目录 <code>D:\/Research\/Local<\/code>/)
})
