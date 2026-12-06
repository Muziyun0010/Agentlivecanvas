import { isAbsolute } from 'node:path'
import { CollaborationError, isId } from './server-collaboration.mjs'
import { resolveRepositoryDirectory } from './server-repository-sources.mjs'
import { findCodexExecutable, hasWindowsManagedHooks } from './server-worker-diagnostics.mjs'
import { executeCodex, listenForAssignedTasks, listenForDiscussions } from './scripts/workbench-worker.mjs'
import { codexReadTransport, codexWriteTransport, nativeCodexWorker } from './src/management.mjs'
import { InputError } from './src/project.mjs'

const modes = new Map([['assigned', listenForAssignedTasks], ['discussion', listenForDiscussions]])
const workerKey = (projectId, workerId, mode) => `${projectId}\0${workerId}\0${mode}`
const failureMessages = {
  'worker-managed-hooks': '本机托管策略要求钩子执行。工作台未启动 Codex 监听。',
  'worker-policy-unavailable': '无法确认本机 Codex 托管策略。',
  'worker-repository-unavailable': '登记的仓库已解绑、不可用或重定向。',
  'worker-codex-unavailable': '找不到可用的本机 Codex CLI。',
  'worker-listener-failed': '本机 Codex 监听意外停止。请核对 Worker 登记和本机运行环境后重试。',
}

class ListenerFailure extends Error {
  constructor(code) { super(failureMessages[code]); this.code = code }
}

function validIdentity(projectId, workerId, mode) {
  if (!isId(projectId) || !isId(workerId) || !modes.has(mode)) throw new InputError('请指定项目、Worker 和有效监听模式。')
}

export function createLocalWorkerSupervisor({
  trackChild, inspectHooks = hasWindowsManagedHooks, findCodex = findCodexExecutable,
  executor = executeCodex, listenerOptions = {}, isRepositoryCurrent,
} = {}) {
  const entries = new Map()
  let closed = false, closing

  async function checkRepository(entry, repository) {
    try {
      if (await resolveRepositoryDirectory(repository.directory) !== repository.directory ||
          (isRepositoryCurrent && !await isRepositoryCurrent(entry.row.projectId, repository))) throw new Error()
    } catch { throw new ListenerFailure('worker-repository-unavailable') }
    entry.abort.signal.throwIfAborted()
  }

  async function checkPolicy() {
    let hooks
    try { hooks = await inspectHooks() }
    catch { throw new ListenerFailure('worker-policy-unavailable') }
    if (hooks === true) throw new ListenerFailure('worker-managed-hooks')
    if (hooks !== false) throw new ListenerFailure('worker-policy-unavailable')
    return false
  }

  async function supervise(entry, worker, repository, client, allowWorkspaceWrite) {
    const { projectId, workerId, mode } = entry.row
    const signal = entry.abort.signal
    const beforePoll = () => checkRepository(entry, repository)
    try {
      await beforePoll()
      await checkPolicy()
      let executable
      try { executable = await findCodex() }
      catch { throw new ListenerFailure('worker-codex-unavailable') }
      if (typeof executable !== 'string' || !isAbsolute(executable)) throw new ListenerFailure('worker-codex-unavailable')
      signal.throwIfAborted()
      const { interval, heartbeatInterval } = listenerOptions
      await modes.get(mode)(client, { workerId, executable, workspace: repository.directory, signal,
        allowWorkspaceWrite, allowModel: true, ...(worker.model !== 'default' && { model: worker.model }),
        ...(allowWorkspaceWrite && { assignedRepository: repository }),
      }, {
        interval, heartbeatInterval, beforePoll, requirePresence: true,
        inspectHooks: async () => { await beforePoll(); return checkPolicy() },
        onReady: () => { if (!signal.aborted) entry.row.state = 'listening' },
        onUnavailable: () => { if (!signal.aborted) entry.row.state = 'starting' },
        executor: options => executor({ ...options, onChild: child => trackChild?.('codex-worker', child, { projectId, workerId, mode }) }),
      })
      if (!signal.aborted) throw new ListenerFailure('worker-listener-failed')
    } catch (issue) {
      if (!signal.aborted) {
        const code = issue instanceof ListenerFailure ? issue.code : 'worker-listener-failed'
        Object.assign(entry.row, { state: 'failed', error: failureMessages[code], code })
      }
    } finally {
      if (signal.aborted && entries.get(entry.key) === entry) entries.delete(entry.key)
    }
  }

  function start({ projectId, worker, mode, repository, client, allowWorkspaceWrite = false }) {
    validIdentity(projectId, worker?.id, mode)
    if (closed) throw new CollaborationError(503, '工作台正在退出。')
    if (!isId(repository?.id) || typeof repository.directory !== 'string') throw new InputError('请选择当前项目登记的仓库。')
    if (!nativeCodexWorker(worker) || typeof allowWorkspaceWrite !== 'boolean' ||
        allowWorkspaceWrite !== (worker.environment === codexWriteTransport) ||
        (mode === 'discussion' && (worker.environment !== codexReadTransport || !worker.capabilities.includes('research')))) {
      throw new CollaborationError(409, 'Worker 登记与本次监听模式或写入授权不符。', { code: 'worker-local-registration' })
    }
    const key = workerKey(projectId, worker.id, mode)
    const current = entries.get(key)
    if (current && current.row.state !== 'failed') {
      throw new CollaborationError(409, '这个 Worker 的监听已经启动或正在停止。', { code: 'worker-local-active' })
    }
    const row = { projectId, workerId: worker.id, mode, repositoryId: repository.id,
      state: 'starting', startedAt: new Date().toISOString() }
    const entry = { key, row, abort: new AbortController() }
    entries.delete(key)
    entries.set(key, entry)
    const { id, directory, bindingId } = repository
    entry.job = supervise(entry, worker, { id, directory, bindingId }, client, allowWorkspaceWrite)
    return { ...row }
  }

  async function finish(entry) {
    entry.row.state = 'stopping'
    entry.abort.abort()
    await entry.job
    if (entries.get(entry.key) === entry) entries.delete(entry.key)
  }

  async function stop({ projectId, workerId, mode }) {
    validIdentity(projectId, workerId, mode)
    const entry = entries.get(workerKey(projectId, workerId, mode))
    if (!entry) return { stopped: false }
    await finish(entry)
    return { stopped: true }
  }

  async function stopRepository(projectId, repositoryId) {
    await Promise.all([...entries.values()].filter(({ row }) => row.projectId === projectId &&
      row.repositoryId === repositoryId).map(finish))
  }

  function snapshot(projectId) {
    return [...entries.values()].map(({ row }) => row).filter(row => projectId === undefined || row.projectId === projectId)
      .map(row => ({ ...row }))
  }

  function close() {
    closed = true
    closing ??= Promise.all([...entries.values()].map(finish)).then(() => undefined)
    return closing
  }

  return { start, stop, stopRepository, snapshot, close }
}
