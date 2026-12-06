import { taskBasisChange, taskStates } from './management.mjs'
import { workerProgressPhases } from './worker-progress.mjs'

const transitionActions = new Set(['enqueue', 'start', 'pause', 'interrupt', 'resume', 'acknowledge', 'complete', 'fail', 'cancel'])
const objectId = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/

export function discussionRunIndex(world, messages = new Map(world.messages.map(message => [message.id, message]))) {
  const origins = new Map()
  const byMessage = new Map()
  for (const task of world.management?.tasks ?? []) {
    if (!task.discussion || !Object.hasOwn(taskStates, task.status)) continue
    const { requestId, threadId, text } = task.discussion
    if (!origins.has(requestId)) origins.set(requestId, task)
    const origin = origins.get(requestId)
    const hasThread = message => (message?.threadId ?? null) === threadId
    const requestMessage = messages.get(requestId)
    const replyMessage = messages.get(task.id)
    const request = requestMessage?.sender === 'user' && hasThread(requestMessage) && requestMessage.text === text &&
      requestMessage.contextRevision === origin.createdRevision + 1 && Date.parse(requestMessage.ts) <= Date.parse(origin.createdAt)
      ? requestMessage : undefined
    const reply = replyMessage?.sender === 'codex' && hasThread(replyMessage) && task.status === 'completed' ? replyMessage : undefined
    if (request) byMessage.set(request.id, { task, request, reply, role: 'request' })
    if (reply) byMessage.set(reply.id, { task, request, reply, role: 'reply' })
  }
  return byMessage
}

function basisChangeSummary(change) {
  if (change && Number.isSafeInteger(change.revision)) return { revision: change.revision, purposeChanged: Boolean(change.purposeChanged) }
}

export function discussionRunSummary({ task, request, reply, role }) {
  const activity = Array.isArray(task.activity) ? task.activity : []
  const transition = activity.findLast(entry => transitionActions.has(entry?.action) && typeof entry.at === 'string' &&
    entry.at.length <= 64 && Number.isFinite(Date.parse(entry.at)))
  const lastPhase = activity.findLast(entry => workerProgressPhases.includes(entry?.execution?.phase))?.execution.phase
  const basisRevision = task.result?.basisRevision ?? task.basisRevision
  const recordedChange = basisChangeSummary(task.result?.basisChange)
  const currentChange = basisChangeSummary(taskBasisChange(task))
  return { role, taskId: task.id, requestMessageId: task.discussion.requestId, requestAvailable: Boolean(request),
    status: task.status, ...(task.scopeId === null || typeof task.scopeId === 'string' && objectId.test(task.scopeId)
      ? { scopeId: task.scopeId } : {}),
    ...(reply && { replyMessageId: reply.id }),
    ...(task.discussion.retryOf && { retryOf: task.discussion.retryOf }),
    ...(Number.isSafeInteger(basisRevision) && { basisRevision }),
    ...(transition && { lastTransition: { action: transition.action, at: transition.at } }),
    ...(lastPhase && { lastPhase }),
    ...(recordedChange && { basisChangedAtResult: recordedChange }),
    ...(currentChange && { currentBasisChange: currentChange }) }
}
