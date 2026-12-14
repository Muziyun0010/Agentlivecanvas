import { boardPatch, makeBoard, reconcileBoard } from './board-store.mjs'

export function projectUrl(path, projectId) {
  if (!projectId) return path
  return `${path}${path.includes('?') ? '&' : '?'}projectId=${encodeURIComponent(projectId)}`
}

const routeId = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/

export function workbenchNavigation(search) {
  const query = new URLSearchParams(search)
  const projectId = query.get('projectId')
  const proposalId = query.get('proposal')
  const reviewId = query.get('reviewId')
  if (!projectId || !routeId.test(projectId)) return {}
  const proposal = proposalId && routeId.test(proposalId) ? proposalId : undefined
  const messageId = query.get('message')
  const rawRevision = query.get('messageRevision')
  const messageRevision = rawRevision === null ? undefined : Number(rawRevision)
  const messageTime = query.get('messageTime')
  if (!proposal && messageId && routeId.test(messageId) &&
      (rawRevision === null || /^(?:0|[1-9]\d*)$/.test(rawRevision) && Number.isSafeInteger(messageRevision)) &&
      (messageTime === null || messageTime.length <= 64 && Number.isFinite(Date.parse(messageTime)))) {
    return { projectId, messageId, ...(messageRevision !== undefined && { messageRevision }), ...(messageTime && { messageTime }) }
  }
  return { projectId, proposalId: proposal, ...(proposal && reviewId && routeId.test(reviewId) && { reviewId }) }
}

export function workbenchDiscussionMessage(world, address) {
  if (!world || world.id !== address.projectId || !address.messageId) return
  return world.messages.find(message => message.id === address.messageId &&
    (address.messageRevision === undefined || address.messageRevision === message.contextRevision) &&
    (address.messageTime === undefined || address.messageTime === message.ts))
}

const canvasRoute = '/api/project/history/canvas'
const emptyHistory = { canUndo: false, canRedo: false }
const canvasClientKey = 'workbench:canvas-client'
const allowNavigation = () => true

function snapshot(store) {
  // Harness replaces committed records instead of mutating them in place.
  const nodes = store.getAllNodes(), edges = store.getAllEdges(), groups = store.getAllGroups()
  return { getAllNodes: () => nodes, getAllEdges: () => edges, getAllGroups: () => groups }
}

export function createSession(noteView, { initialProjectId, request = globalThis.fetch, storage = globalThis.localStorage } = {}) {
  let projectId = initialProjectId ?? storage?.getItem('workbench:project') ?? null
  const clientId = storage?.getItem(canvasClientKey) ?? crypto.randomUUID()
  storage?.setItem(canvasClientKey, clientId)
  let view = { projectId, world: null, store: null, scope: null, needsFit: false, status: 'loading', error: '',
    canvasHistory: emptyHistory, canvasPending: false, historyBusy: false, applyCanvasHistory }
  const listeners = new Set()
  const spaces = new Map()
  const pending = []
  let unsubscribe
  let writing
  let timer
  let reading = false
  let viewId = 0
  let focusVersion = 0

  function set(patch) {
    view = { ...view, ...patch }
    for (const listener of listeners) listener()
  }

  async function send(path, id, patch, method = 'PATCH') {
    const res = await request(projectUrl(path, id), patch && {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    })
    const result = await res.json()
    if (!res.ok) throw Object.assign(new Error(result.error), { status: res.status })
    return result
  }

  async function readCanvasHistory(world, scope, store) {
    const query = new URLSearchParams({ clientId })
    if (scope !== null) query.set('scope', scope)
    try {
      const history = await send(canvasRoute + '?' + query, world.id)
      if (view.store === store && view.world.id === world.id && view.world.revision === history.revision) {
        set({ canvasHistory: history })
      }
    } catch { /* Project synchronization will retry on the next revision. */ }
  }

  function refresh(store, world, scope) {
    reconcileBoard(store, world, scope)
    store.clearHistory()
  }

  function scheduleSave() {
    if (!pending.length || writing || view.status === 'conflict') return
    clearTimeout(timer)
    timer = setTimeout(save, 120)
  }

  function settle(current, needsRefresh) {
    if (writing !== current) return
    writing = undefined
    if (pending.length) scheduleSave()
    else if (needsRefresh) void sync()
  }

  function show(world, scope, focusId) {
    unsubscribe?.()
    const cached = spaces.get(scope)
    const store = cached ?? makeBoard(world, scope, null, noteView)
    spaces.set(scope, store)
    if (cached) refresh(store, world, scope)
    if (focusId && store.getNode(focusId)) store.setSelection([focusId])
    unsubscribe = store.subscribe('change', batch => {
      if (batch.origin === 'remote') return
      pending.push(snapshot(store))
      if (view.status === 'conflict') {
        set({ canvasPending: true })
        return
      }
      set({ canvasPending: true, status: 'pending', error: '' })
      scheduleSave()
    })
    set({ projectId, world, scope, store, viewId: ++viewId, needsFit: !cached || Boolean(focusId), focusId,
      focusVersion: ++focusVersion, canvasHistory: emptyHistory, canvasPending: false, status: 'saved', error: '' })
    return readCanvasHistory(world, scope, store)
  }

  async function flush(message, thread) {
    const { scope, store } = view
    while (pending.length || message || thread) {
      const action = pending[0]
      const patch = action && boardPatch(view.world, scope, action)
      const base = { ...patch, revision: view.world.revision }
      const writeDiscussion = pending.length <= 1
      if (writeDiscussion && message) base.message = message
      if (writeDiscussion && thread) base.thread = thread
      if (!patch && !base.message && !base.thread) {
        pending.shift()
        continue
      }
      set({ status: 'saving', error: '' })
      try {
        const { world, history } = await send(canvasRoute, view.world.id, { clientId, scope, patch: base })
        if (action) pending.shift()
        if (writeDiscussion) { message = undefined; thread = undefined }
        set({ world, canvasHistory: history, canvasPending: Boolean(pending.length),
          status: pending.length ? 'pending' : 'saved', error: '' })
      } catch (error) {
        set({ status: error.status === 409 ? 'conflict' : 'error', error: error.message })
        return false
      }
    }
    store?.clearHistory()
    if (view.status !== 'offline') set({ status: 'saved', error: '', canvasPending: false })
    return true
  }

  async function save(message, thread) {
    while (writing) await writing
    clearTimeout(timer)
    if (!view.world || view.status === 'conflict') return false
    const current = flush(message, thread)
    writing = current
    try { return await current }
    finally { if (writing === current) writing = undefined }
  }

  async function mutate(prepare, canvas = false) {
    if (!await save()) throw new Error('请先保存画布中的本地改动。')
    while (writing) await writing
    if (pending.length || view.status === 'conflict') throw new Error('请先保存画布中的本地改动。')
    const { world: base, scope, store } = view
    const patch = prepare(base)
    if (!patch) return base
    const body = { ...patch, revision: base.revision }
    const request = canvas
      ? send(canvasRoute, base.id, { clientId, scope, patch: body })
      : send('/api/project', base.id, body)
    const current = request.catch(() => false)
    writing = current
    let needsRefresh = false
    try {
      const result = await request
      const world = canvas ? result.world : result
      if (pending.length) {
        set({ status: 'conflict', error: '提交期间画布发生改动。请先查看本地改动。' })
        return world
      }
      if (scope !== null && !world.nodes.some(node => node.id === scope)) await show(world, null)
      else {
        refresh(store, world, scope)
        set({ world, ...(canvas && { canvasHistory: result.history }), status: 'saved', error: '' })
      }
      return world
    } catch (error) {
      needsRefresh = error.status === 409
      throw error
    } finally {
      settle(current, needsRefresh)
    }
  }

  async function applyCanvasHistory(direction) {
    if (view.historyBusy || !view.store || view.store.getInteractionState().mode !== 'idle') return
    const { scope, store } = view
    set({ historyBusy: true })
    try {
      if (!await save()) throw new Error('请先保存画布中的本地改动。')
      while (writing) await writing
      if (pending.length || view.status === 'conflict') throw new Error('请先保存画布中的本地改动。')
      if (view.store !== store) return
      const { id, revision } = view.world
      const request = send(canvasRoute, id, { clientId, scope, revision, direction }, 'POST')
      const current = request.catch(() => false)
      writing = current
      let needsRefresh = false
      try {
        const { world, history } = await request
        if (pending.length) {
          set({ status: 'conflict', error: '撤销或重做期间画布发生改动。请先查看本地改动。' })
          return
        }
        refresh(store, world, scope)
        set({ world, canvasHistory: history, status: 'saved', error: '' })
      } catch (error) {
        needsRefresh = error.status === 409
        throw error
      } finally {
        settle(current, needsRefresh)
      }
    } finally {
      set({ historyBusy: false })
    }
  }

  async function sync(discard = false) {
    if (reading || writing || (pending.length && !discard) || (view.status === 'conflict' && !discard)) return
    reading = true
    const { world: base, store } = view
    try {
      let world
      try { world = await send('/api/project', projectId) }
      catch (error) {
        if (error.status !== 404 || base || !projectId || projectId === initialProjectId) throw error
        projectId = null
        storage?.removeItem('workbench:project')
        world = await send('/api/project', null)
      }
      if (writing || base !== view.world || store !== view.store ||
          (!discard && (pending.length || (store && store.getInteractionState().mode !== 'idle')))) return
      if (discard || !base) {
        clearTimeout(timer)
        pending.length = 0
        const scope = world.nodes.some(node => node.id === view.scope) ? view.scope : null
        if (store && scope === view.scope) {
          refresh(store, world, scope)
          set({ world, status: 'saved', error: '', canvasPending: false })
          await readCanvasHistory(world, scope, store)
        } else await show(world, scope)
      } else if (world.revision !== base.revision) {
        const ids = new Set(world.nodes.map(n => n.id))
        const scope = ids.has(view.scope) ? view.scope : null
        if (scope !== view.scope) await show(world, scope)
        else {
          refresh(store, world, scope)
          set({ world, status: 'saved', error: '' })
          await readCanvasHistory(world, scope, store)
        }
        for (const id of spaces.keys()) if (id !== null && !ids.has(id)) spaces.delete(id)
      } else if (view.status === 'offline') {
        set({ status: 'saved', error: '' })
      }
      if (view.world === base && view.canvasHistory.revision !== world.revision) await readCanvasHistory(world, view.scope, store)
    } catch (error) {
      if (base === view.world && !pending.length && !writing && view.status !== 'conflict') {
        set({ status: 'offline', error: error.message })
      }
    } finally {
      reading = false
    }
  }

  function hasUnsaved() {
    return Boolean(pending.length || writing || view.store?.getInteractionState().mode === 'editing')
  }

  return {
    read: () => view,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    sync,
    mutate: prepare => mutate(prepare),
    mutateCanvas: prepare => mutate(prepare, true),
    async switchProject(id) {
      if (!await save() || hasUnsaved()) throw Error('请先保存当前项目。')
      const world = await send('/api/project', id)
      if (hasUnsaved()) throw Error('切换期间发生改动，请先保存当前项目。')
      clearTimeout(timer)
      spaces.clear()
      projectId = id
      if (id) storage?.setItem('workbench:project', id)
      else storage?.removeItem('workbench:project')
      await show(world, null)
      return world
    },
    async open(scope, focusId, { shouldOpen = allowNavigation } = {}) {
      const project = view.world?.id
      if (!project || !shouldOpen()) return
      if (scope === view.scope) {
        if (focusId && view.store.getNode(focusId)) {
          view.store.setSelection([focusId])
          set({ focusId, needsFit: true, focusVersion: ++focusVersion })
        }
        return
      }
      if (!await save() || pending.length || view.world?.id !== project || !shouldOpen()) return
      if (scope === null || view.world.nodes.some(node => node.id === scope)) await show(view.world, scope, focusId)
    },
    save,
    clientId,
    refreshHistory: () => view.world && view.store && readCanvasHistory(view.world, view.scope, view.store),
    pendingPatch() { return boardPatch(view.world, view.scope, view.store) },
    hasUnsaved,
  }
}
