import { experimentFileLimit } from './experiment.mjs'

const abortError = () => new DOMException('实验请求已取消。', 'AbortError')

function sameParameter(previous, next) {
  return previous?.type === 'set' && next.type === 'set' && previous.id === next.id
}

export function appendWidgetInteraction(events, next) {
  return [...(sameParameter(events.at(-1), next) ? events.slice(0, -1) : events), next]
}

// One computation is sent at a time. Unsent requests can be removed, and an
// abandoned running computation still has its original execution deadline.
export function createExperimentRuntime(makeWorker, { timeoutMs = 8_000, idleMs = 30_000, queueLimit = 96 } = {}) {
  const queue = new Set()
  let worker, running, deadline, idle
  let nextId = 0

  function stop() {
    clearTimeout(idle)
    clearTimeout(deadline)
    worker?.terminate()
    worker = undefined
  }

  function fail(error) {
    stop()
    running?.reject(error)
    running = undefined
    for (const request of queue) request.reject(error)
    queue.clear()
  }

  function connect() {
    const instance = makeWorker()
    instance.addEventListener('message', ({ data }) => {
      if (worker !== instance || !running || data?.id !== running.id) return
      clearTimeout(deadline)
      const request = running
      running = undefined
      if (data.error === undefined) request.resolve(data.value)
      else request.reject(Error(data.error))
      pump()
    })
    function disconnected() {
      if (worker === instance) fail(Error('实验运行线程中断。请重试。'))
    }
    instance.addEventListener('error', disconnected)
    instance.addEventListener('messageerror', disconnected)
    return instance
  }

  function pump() {
    if (running) return
    const request = queue.values().next().value
    if (!request) {
      if (worker) idle = setTimeout(stop, idleMs)
      return
    }
    queue.delete(request)
    clearTimeout(idle)
    running = request
    try {
      worker ??= connect()
      deadline = setTimeout(() => fail(Error('本轮实验运行超时。请重试。')), timeoutMs)
      worker.postMessage({ id: request.id, operation: request.operation, args: request.args })
    } catch (error) {
      fail(error)
    }
  }

  function request(operation, args, signal) {
    if (signal?.aborted) return Promise.reject(abortError())
    if (queue.size >= queueLimit) return Promise.reject(Error('实验运行队列已满。请稍后重试。'))
    return new Promise((resolve, reject) => {
      const entry = { id: ++nextId, operation, args,
        resolve(value) { cleanup(); resolve(value) }, reject(error) { cleanup(); reject(error) } }
      const cleanup = () => signal?.removeEventListener('abort', abort)
      function abort() {
        queue.delete(entry)
        entry.reject(abortError())
      }
      signal?.addEventListener('abort', abort, { once: true })
      queue.add(entry)
      pump()
    })
  }

  return { request, close: () => fail(abortError()) }
}

export const experimentRuntime = createExperimentRuntime(() => {
  if (typeof Worker !== 'function') throw Error('当前环境无法启动隔离的实验运行线程。')
  const url = new URL('/experiment-worker.js', globalThis.location.href)
  const version = import.meta.url && new URL(import.meta.url).searchParams.get('v')
  if (/^[a-f\d]{8}$/.test(version ?? '')) url.searchParams.set('v', version)
  return new Worker(url, { type: 'module', name: 'workbench-experiment' })
})

export async function loadExperimentDefinition(file, signal, runtime = experimentRuntime) {
  if (signal?.aborted) throw abortError()
  if (file.size > experimentFileLimit) throw Error('实验定义文件须小于 128 KiB。')
  const source = await file.text()
  if (signal?.aborted) throw abortError()
  return runtime.request('import', [source], signal)
}
