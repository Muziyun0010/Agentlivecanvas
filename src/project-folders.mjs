import { useCallback, useEffect, useRef, useState } from 'react'
import { projectUrl } from './session.mjs'

export async function repositorySourceRequest(projectId, signal, command, send = fetch) {
  const response = await send(projectUrl('/api/repository-sources', projectId), {
    signal,
    ...(command && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) }),
  })
  const result = await response.json().catch(() => null)
  const action = command?.action
  const confirmed = action === 'pick' ? result?.directory === null || Boolean(result?.directory && typeof result.directory === 'string')
    : action === 'bind' ? Boolean(result?.source?.id && result?.source?.directory)
    : action === 'detach' ? result?.removed === command.id
    : command ? result?.source?.id === command.id : Array.isArray(result?.sources)
  if (!response.ok || !confirmed) throw Error(result?.error ?? (command ? '文件夹操作未确认。' : '无法读取项目文件夹。'))
  return action === 'bind' ? { ...result, existing: response.status === 200 } : result
}

export async function chooseProjectFolder(projectId, scope, signal, beforeBind, request = repositorySourceRequest) {
  const { directory } = await request(projectId, signal, { action: 'pick' })
  if (directory === null) return
  signal.throwIfAborted()
  await beforeBind?.()
  signal.throwIfAborted()
  return request(projectId, signal, { action: 'bind', directory, scope })
}

export function useProjectFolders(projectId, revision, visible) {
  const [state, setState] = useState({})
  const active = useRef(null)
  const currentProject = useRef(projectId)
  currentProject.current = projectId
  const current = state.projectId === projectId ? state : {}

  const update = useCallback(change => {
    if (currentProject.current !== projectId) return
    setState(previous => {
      const base = previous.projectId === projectId ? previous : { projectId }
      return { ...base, ...(typeof change === 'function' ? change(base) : change) }
    })
  }, [projectId])

  const load = useCallback(async () => {
    if (!projectId || active.current) return
    const request = { projectId, controller: new AbortController() }
    active.current = request
    try {
      const { sources } = await repositorySourceRequest(projectId, request.controller.signal)
      if (active.current === request) update({ sources, readError: '' })
    } catch (error) {
      if (active.current === request) update({ readError: error.message })
    } finally {
      if (active.current === request) active.current = null
    }
  }, [projectId, update])

  useEffect(() => () => {
    const request = active.current
    if (!request || request.projectId !== projectId) return
    active.current = null
    request.controller.abort()
  }, [projectId])

  useEffect(() => {
    if (!visible || !projectId) return
    const checkWhenVisible = () => { if (!document.hidden) void load() }
    const timer = setInterval(checkWhenVisible, 15000)
    document.addEventListener('visibilitychange', checkWhenVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', checkWhenVisible)
    }
  }, [load, projectId, visible])
  useEffect(() => { if (visible && !document.hidden) void load() }, [load, revision, visible])

  async function run(command, beforeBind) {
    if (!projectId || active.current?.command) return
    const refresh = !current.sources || active.current !== null
    active.current?.controller.abort()
    const request = { projectId, controller: new AbortController(), command }
    const { signal } = request.controller
    active.current = request
    update({ pending: command, commandError: null })
    try {
      let result
      if (command.action === 'choose') {
        result = await chooseProjectFolder(projectId, command.scope, signal, beforeBind)
      } else {
        if (command.action === 'bind') await beforeBind?.()
        signal.throwIfAborted()
        result = await repositorySourceRequest(projectId, signal, command)
      }
      if (active.current !== request || !result) return
      if (command.action === 'detach') {
        update(({ sources }) => ({ sources: (sources ?? []).filter(row => row.id !== command.id) }))
      } else if (result.source) {
        const source = result.source
        update(({ sources = [] }) => ({ sources: sources.some(row => row.id === source.id)
          ? sources.map(row => row.id === source.id ? source : row) : [...sources, source] }))
      }
      return result
    } catch (error) {
      if (active.current === request) update({ commandError: { command, message: error.message } })
    } finally {
      if (active.current === request) {
        active.current = null
        update({ pending: null })
        if (refresh) void load()
      }
    }
  }

  return { ...current, load, run }
}
