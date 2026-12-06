import { availableWorkers, matchingWorkers, taskBasisChange, taskInputsAvailable } from './management.mjs'

export const listenerStateLabels = { idle: '空闲', busy: '忙碌', offline: '未连接', unknown: '状态暂不可读' }

export function workerListenerState(listeners, workerId, mode) {
  if (!Array.isArray(listeners)) return 'unknown'
  const listener = listeners.find(row => row.workerId === workerId)
  return listener?.modes.includes(mode) ? listener.state : 'offline'
}

export function workerListenerReadiness(listeners, workers, mode) {
  const states = workers.map(worker => workerListenerState(listeners, worker.id, mode))
  if (states.includes('idle')) return 'idle'
  if (states.includes('busy')) return 'busy'
  return states.includes('unknown') ? 'unknown' : 'offline'
}

export function discussionWorkerWait(management, task, nodes, listeners) {
  if (!taskInputsAvailable(task, nodes)) return '缺少任务依据'
  if (taskBasisChange(task)) return '等待复核任务依据'
  if (!matchingWorkers(management, task).length) return '等待登记适用的只读 Worker'
  const available = availableWorkers(management, task)
  if (!available.length) return '等待项目执行资源'
  const state = workerListenerReadiness(listeners, available, 'discussion')
  if (state === 'idle') return '讨论监听空闲，等待领取'
  if (state === 'busy') return '适用的讨论监听忙碌'
  if (state === 'unknown') return '暂未读到讨论监听状态'
  return '等待适用的讨论监听接入'
}
