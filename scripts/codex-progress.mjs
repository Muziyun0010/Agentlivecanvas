import { isAbsolute, relative, sep } from 'node:path'
import { isWorkerProgressPath } from '../src/worker-progress.mjs'

const maximumCount = 1_000_000
const maximumFiles = 24
const recentItems = 2048
const toolTypes = new Set(['mcp_tool_call', 'web_search', 'image_view'])
const changeKinds = new Map([
  ['add', 'added'], ['added', 'added'], ['delete', 'deleted'], ['deleted', 'deleted'],
  ['update', 'modified'], ['modify', 'modified'], ['modified', 'modified'],
])

function safePath(value, workspace) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) return
  let path = value.replaceAll('\\', '/')
  if (path.startsWith('//') || path.split('/').some(part => part === '.' || part === '..')) return
  if (isAbsolute(value)) path = relative(workspace, value).replaceAll('\\', '/')
  if (isWorkerProgressPath(path)) return path
}

function firstSeen(items, id) {
  if (typeof id !== 'string' || !id.length || id.length > 96 || items.has(id)) return false
  if (items.size === recentItems) items.delete(items.values().next().value)
  items.add(id)
  return true
}

function combineKind(previous, next) {
  if (previous === 'added') return next === 'deleted' ? undefined : 'added'
  if (previous === 'deleted' && next === 'added') return 'modified'
  return next
}

export function startingProgress() {
  return { phase: 'starting', commands: 0, failedCommands: 0, tools: 0, files: [] }
}

export function codexProgress(workspace, onProgress) {
  const commandsSeen = new Set()
  const failedSeen = new Set()
  const toolsSeen = new Set()
  const fileItemsSeen = new Set()
  const files = new Map()
  let phase = 'starting'
  let commands = 0
  let failedCommands = 0
  let tools = 0

  return event => {
    let nextPhase
    let changed = false
    const { type, item } = event ?? {}
    if (type === 'turn.started') nextPhase = 'working'
    if (['item.started', 'item.updated', 'item.completed'].includes(type)) {
      const completed = type === 'item.completed'
      if (item?.type === 'command_execution') {
        nextPhase = 'command'
        if (commands < maximumCount && firstSeen(commandsSeen, item.id)) {
          commands++
          changed = true
        }
        const failed = item.status === 'failed' || (Number.isSafeInteger(item.exit_code) && item.exit_code !== 0)
        if (completed && failed && failedCommands < commands && firstSeen(failedSeen, item.id)) {
          failedCommands++
          changed = true
        }
      } else if (toolTypes.has(item?.type)) {
        nextPhase = 'tool'
        if (tools < maximumCount && firstSeen(toolsSeen, item.id)) {
          tools++
          changed = true
        }
      } else if (item?.type === 'file_change') {
        nextPhase = 'files'
        if (completed && (item.status === undefined || item.status === 'completed')
            && Array.isArray(item.changes) && firstSeen(fileItemsSeen, item.id)) {
          for (const change of item.changes.slice(0, 256)) {
            const path = safePath(change?.path, workspace)
            const kind = changeKinds.get(change?.kind)
            if (!path || !kind) continue
            const key = sep === '\\' ? path.toLowerCase() : path
            const before = files.get(key)
            const after = combineKind(before?.kind, kind)
            if (before?.kind === after || (!before && files.size >= maximumFiles)) continue
            if (after) files.set(key, { path, kind: after })
            else files.delete(key)
            changed = true
          }
        }
      } else if (item?.type === 'agent_message' && completed) nextPhase = 'reply'
    }
    if (!nextPhase || (!changed && nextPhase === phase)) return
    phase = nextPhase
    onProgress({ phase, commands, failedCommands, tools, files: [...files.values()] })
  }
}
