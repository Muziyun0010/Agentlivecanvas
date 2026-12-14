import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { CanvasProvider } from '@canvas-harness/react'
import { Board, NoteCard } from './Board.jsx'
import { Conversation } from './Conversation.jsx'
import { WorkspaceInspector } from './WorkspaceInspector.jsx'
import { defaultPlacement, discussionEvidenceDraft, resolveObject } from './project.mjs'
import { createSession, projectUrl, workbenchDiscussionMessage, workbenchNavigation } from './session.mjs'
import { attachCanvasHistoryShortcuts, canvasHistoryControls, spaceDirection } from './workspace-view.mjs'
import { portEditPatch } from './editor-actions.mjs'
import { applyAppearance, readAppearance, writeAppearance } from './theme.mjs'
import { SpaceNavigator } from './SpaceNavigator.jsx'
import { EdgePanel, SceneGlass } from './EdgePanel.jsx'
import { usePanelPresence, useTransientDismiss } from './transient-ui.mjs'
import { Glyph, SymbolAction } from './Glyph.jsx'
import { Choice } from './Choice.jsx'
import { CollaborationPanel, useCollaboration, workspaceRequest } from './Collaboration.jsx'
import { ManagementPanel } from './ManagementPanel.jsx'
import { WorldPanel } from './WorldPanel.jsx'
import { ProjectOutline, ProjectOutlineSummary } from './ProjectOutline.jsx'
import { ProjectFiles, ProjectHistory } from './ProjectFiles.jsx'
import { LocalRuntime } from './LocalRuntime.jsx'
import { ExperimentDefinition } from './Experiment.jsx'
import { defaultExperiment } from './experiment.mjs'
import { newExperimentPatch } from './experiment-workflow.mjs'
import { objectDragType, readObjectDrag, transferObjects } from './research-actions.mjs'
import { WorkspacePane } from './WorkspacePane.jsx'
import { useProjectFolders } from './project-folders.mjs'
import { uiText, uiLocale, readLanguagePreference, resolveLanguage, writeLanguagePreference } from './i18n.mjs'
import { warpSpaceField } from './node-fluid.mjs'
import { playSpacePortal } from './space-portal.mjs'
import './style.css'
import './editor-refinement.css'
import './prism.css'
import './panels.css'
import './workspace-hud.css'
import { titleOf } from './ui-labels.mjs'

const launch = workbenchNavigation(window.location.search)
const session = createSession(NoteCard, { initialProjectId: launch.projectId })
const statuses = {
  loading: uiText('正在读取'), saved: uiText('已保存到本机'), pending: uiText('有本地改动'), saving: uiText('正在保存'),
  conflict: uiText('版本冲突'), offline: uiText('服务连接中断'), error: uiText('保存失败'),
}

function ErrorBar({ view }) {
  const [exportText, setExportText] = useState('')
  const { status, error } = view
  if (!['conflict', 'error', 'offline'].includes(status)) return null
  return <div className="error-bar" role="alert">
    <span>{error || statuses[status]}</span>
    {status === 'conflict' ? <>
      <button type="button" className="quiet" onClick={() => setExportText(JSON.stringify(session.pendingPatch() ?? {}, null, 2))}>{uiText("查看本地改动")}</button>
      <button type="button" className="quiet" onClick={() => {
        if (window.confirm(uiText('载入已保存的版本，并清除本画布未保存的改动？'))) {
          setExportText('')
          session.sync(true)
        }
      }}>{uiText("载入已保存版本")}</button>
    </> : <button type="button" className="quiet" onClick={() => status === 'error' ? session.save() : session.sync()}>{uiText("重试")}</button>}
    {status === 'conflict' && exportText && <textarea readOnly aria-label={uiText("未保存的本地改动")}
      value={exportText} onFocus={event => event.target.select()} />}
  </div>
}

const panelTitles = { context: uiText('检查'), discussion: uiText('研究讨论'), collaboration: uiText('协作'),
  world: uiText('项目世界'), manager: 'Manager', workers: 'Worker', outline: uiText('项目主旨'), history: uiText('版本与分支'), projects: uiText('项目'), runtime: uiText('本机运行'), appearance: uiText('使用偏好'), experiment: uiText('新建实验') }
const compactWorkspace = '(max-width:900px)'

function WorkspaceHeader({ world, trail, status, openSpace, navToggle, navOpen, panelOpen, mode,
  toggleNavigator, choosePanel, projectCount, pendingCount = 0, onTransfer, runtimeAvailable }) {
  const header = useRef(null), menu = useRef(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuPresent = usePanelPresence(menuOpen, 180)
  const insideMenu = target => menu.current?.contains(target)
  useTransientDismiss(menuOpen, insideMenu, () => setMenuOpen(false), { escapeFrom: target => !insideMenu(target) })

  useLayoutEffect(() => {
    const element = header.current, workspace = element.closest('.workspace')
    const update = () => {
      const end = element.getBoundingClientRect().bottom - workspace.getBoundingClientRect().top
      workspace.style.setProperty('--hud-bottom', Math.round(end) + 'px')
      workspace.style.setProperty('--panel-top', Math.round(Math.min(end + 9, workspace.clientHeight * .44)) + 'px')
    }
    const resize = new ResizeObserver(update)
    resize.observe(element)
    resize.observe(workspace)
    update()
    return () => resize.disconnect()
  }, [])

  function menuKeys(event) {
    if (event.nativeEvent.isComposing || !menuOpen) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setMenuOpen(false)
      menu.current.querySelector('#workspace-menu-toggle')?.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [...menu.current.querySelectorAll('#workspace-menu button')].filter(item => item.getClientRects().length)
    if (!items.length) return
    event.preventDefault()
    const index = items.indexOf(event.target)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (index + 1) % items.length : (index <= 0 ? items.length - 1 : index - 1)
    items[next].focus()
  }

  const current = trail.at(-1)
  const dropSpace = id => ({
    onDragOver: event => { if (event.dataTransfer.types.includes(objectDragType)) event.preventDefault() },
    onDrop: event => {
      if (!event.dataTransfer.types.includes(objectDragType)) return
      event.preventDefault()
      const ids = readObjectDrag(event.dataTransfer, world.id)
      if (ids.length) void onTransfer(ids, id)
    },
  })
  const expanded = key => panelOpen && mode === key
  const menuModes = ['context', 'world', 'outline', 'history', 'manager', 'workers', 'runtime', 'appearance']
  const menuHasActive = panelOpen && menuModes.includes(mode)
  function paneControl(key, fromMenu = false) {
    return { 'data-pane-trigger': key, 'aria-expanded': expanded(key), 'aria-controls': 'workspace-context',
      onClick: () => {
        if (fromMenu) menu.current.querySelector('#workspace-menu-toggle')?.focus()
        setMenuOpen(false)
        choosePanel(key)
      } }
  }
  function menuEntry(key) {
    return <button key={key} type="button" {...paneControl(key, true)}>{panelTitles[key]}</button>
  }
  const collaborationLabel = [
    uiText('协作'),
    pendingCount > 0 && uiText`${pendingCount} 项待审`,
    projectCount > 0 && uiText`${projectCount} 位在线`,
  ].filter(Boolean).join(' · ')
  return <header className="workspace-hud" ref={header} aria-label={uiText("工作空间")}>
    <div className="hud-location">
      <h1><button type="button" className="hud-project" {...paneControl('projects')}
        aria-label={world.title + uiText(' · 项目切换与管理')} title={world.title + uiText(' · 项目切换与管理')}>
        <span>{world.title}</span><Glyph name="chevron-down" size={13}/>
      </button></h1>
      {!current && <ProjectOutlineSummary outline={world.outline} expanded={expanded('outline')} onOpen={() => choosePanel('outline')}/>}
      {current && <nav className="hud-path" aria-label={uiText("画布层级")}>
        <SymbolAction name="back" size={15} label={uiText("返回上一级")} onClick={() => openSpace(current.parentId)} {...dropSpace(current.parentId)}/>
        {trail.length > 1 && <button type="button" className="hud-root" title={uiText("返回根画布")} onClick={() => openSpace(null)} {...dropSpace(null)}>{uiText("根画布")}</button>}
        {trail.slice(0, -1).map(node => <button className="hud-ancestor" key={node.id} type="button" title={titleOf(node)}
          onClick={() => openSpace(node.id)} {...dropSpace(node.id)}>{titleOf(node)}</button>)}
        <span className="hud-current" aria-current="location" title={titleOf(current)}>{titleOf(current)}</span>
      </nav>}
      <span className="save-indicator" role="status" data-status={status} title={`${statuses[status]} · r${world.revision}`}>
        <span className="status-dot" aria-hidden="true"/>
        <span className="hud-save-label">{status === 'saved' ? uiText('已保存') : statuses[status]}</span>
      </span>
    </div>
    <nav className="header-actions" aria-label={uiText("工作区操作")}>
      <SymbolAction name="search" label={uiText("搜索与定位")} title={uiText("搜索与定位 · Ctrl+K")} ref={navToggle}
        expanded={navOpen} aria-haspopup="dialog" aria-controls="space-navigator" onClick={toggleNavigator}/>
      <SymbolAction name="discussion" label={uiText("研究讨论")} {...paneControl('discussion')}/>
      <SymbolAction name="people" label={collaborationLabel} {...paneControl('collaboration')}>
        {pendingCount > 0 ? <span className="hud-pending-badge" aria-hidden="true">{pendingCount}</span>
          : projectCount > 0 && <span className="hud-peer-count" aria-hidden="true">{projectCount}</span>}
      </SymbolAction>
      <div className="workspace-menu-anchor" ref={menu} onKeyDown={menuKeys}>
        <SymbolAction name="more" label={uiText("更多工作区入口")} id="workspace-menu-toggle" expanded={menuOpen}
          data-has-active={menuHasActive || undefined}
          aria-controls={menuOpen ? 'workspace-menu' : undefined} onClick={() => setMenuOpen(!menuOpen)}/>
        {menuPresent && <div className="workspace-menu" id="workspace-menu" data-open={menuOpen} inert={!menuOpen} aria-label={uiText("工作台入口")}>
          {menuEntry('context')}{menuEntry('world')}{menuEntry('outline')}{menuEntry('history')}{menuEntry('manager')}{menuEntry('workers')}{runtimeAvailable && menuEntry('runtime')}{menuEntry('appearance')}
        </div>}
      </div>
    </nav>
  </header>
}

const appearanceOptions = {
  font: [uiText('字体'), {system:uiText('系统无衬线'),serif:uiText('衬线'),mono:uiText('等宽')}],
  template: [uiText('新建对象模板'), {note:uiText('笔记'),question:uiText('问题'),evidence:uiText('证据'),ir:'IR'}],
}
function Appearance({value, onChange}) {
  const [language, setLanguage] = useState(readLanguagePreference)
  const [changing, setChanging] = useState(false)
  const [languageError, setLanguageError] = useState('')
  const changeLanguage = async next => {
    if (changing || next === language) return
    setChanging(true)
    setLanguageError('')
    try {
      if (resolveLanguage(next, navigator.language) !== uiLocale) {
        if (session.read().store?.getInteractionState().mode === 'editing' ||
            (session.hasUnsaved() && (!await session.save() || session.hasUnsaved()))) {
          setLanguageError(uiText('请先保存当前画布上的改动。'))
          return
        }
        // Other panes can hold unsaved form drafts, so make the reload explicit.
        if (!window.confirm(uiText('切换语言会重新加载界面。'))) return
        writeLanguagePreference(next)
        window.location.reload()
      } else {
        writeLanguagePreference(next)
        setLanguage(next)
      }
    } catch { setLanguageError(uiText('保存失败')) }
    finally { setChanging(false) }
  }
  return <div className="appearance-options">
    <label className="inspect-value-line">
      {uiText('界面语言')}<Choice aria-label={uiText('界面语言')} value={language} disabled={changing} onValueChange={changeLanguage}>
        <option value="auto">{uiText('跟随系统')}</option>
        <option value="zh-CN">简体中文</option>
        <option value="en">English</option>
      </Choice>
    </label>
    {languageError && <p role="alert" className="workspace-error">{languageError}</p>}
    {Object.entries(appearanceOptions).map(([key,[label,options]])=><label className="inspect-value-line" key={key}>
      {label}<Choice aria-label={label} value={value[key]} onValueChange={choice=>onChange({...value,[key]:choice})}>
        {Object.entries(options).map(([value,text])=><option key={value} value={value}>{text}</option>)}
      </Choice></label>)}
    <label className="inspect-value-line">{uiText("动效随系统设置")}<input type="checkbox" checked={value.motion} onChange={event=>onChange({...value,motion:event.target.checked})}/></label>
  </div>
}

function App() {
  const view = useSyncExternalStore(session.subscribe, session.read)
  const [host, setHost] = useState(null)
  useEffect(() => {
    const request = new AbortController()
    workspaceRequest('/api/capabilities', undefined, { signal: request.signal }).then(result => {
      if (!request.signal.aborted) setHost(result?.host)
    }).catch(() => {})
    return () => request.abort()
  }, [])
  const canBindFolders = host?.folders === true
  const localWorker = host?.localWorker === true
  const runtimeAvailable = host?.runtime === true
  const [contextIds, setContextIds] = useState([])
  const [threadId, setThreadId] = useState(null)
  const [messageFocus, setMessageFocus] = useState(null)
  const launchDiscussion = useRef(launch.messageId ? launch : null)
  const [followTarget, setFollowTarget] = useState(null)
  const followNavigation = useRef(null)
  const [appearance, setAppearance] = useState(readAppearance)
  const [{ open: panelOpen, mode, targetId, proposalFocus, proposalReviewId }, setPanel] = useState(() => launch.proposalId
    ? { open: true, mode: 'collaboration', targetId: launch.proposalId, proposalReviewId: launch.reviewId }
    : launch.messageId ? { open: true, mode: 'discussion' } : { open: false, mode: 'context' })
  const panelIntent = useRef(0)
  const panelPresent = usePanelPresence(panelOpen)
  const [navOpen, setNavOpen] = useState(false)
  const navPresent = usePanelPresence(navOpen, 200)
  const [objectDrag, setObjectDrag] = useState(null)
  const [notice, setNotice] = useState('')
  const [candidateNavigation,setCandidateNavigation] = useState(null)
  const [portal, setPortal] = useState(null)
  const portalSeq = useRef(0)
  const navToggle = useRef(null)
  useTransientDismiss(navOpen,target=>navToggle.current?.contains(target)||document.getElementById('space-navigator')?.contains(target)||
    target.closest?.('[data-object-drag-source]'),
    ()=>setNavOpen(false))
  useTransientDismiss(panelOpen, target => target.closest?.('[data-pane-trigger], .workspace-menu-anchor, #workspace-context'),
    dismissPanel, {
      when: () => mode === 'experiment' || matchMedia(compactWorkspace).matches,
      windowBlur: mode !== 'experiment',
      escapeFrom: target => !target.closest?.('#workspace-context, .workspace-menu-anchor'),
    })
  const previousTrail = useRef([])
  const { world, store, scope, status } = view
  useLayoutEffect(() => {
    const address = launchDiscussion.current
    if (!address || world?.id !== address.projectId) return
    launchDiscussion.current = null
    const message = workbenchDiscussionMessage(world, address)
    if (message) focusDiscussionMessage(message)
    else setNotice(uiText('链接指向的讨论笔记已不存在。'))
  }, [world])
  const projectId = world?.id
  const follow = followTarget && followTarget.projectId === projectId ? followTarget.id : null
  const setFollow = useCallback(id => {
    if (id && (!projectId || session.read().store?.getInteractionState().mode !== 'idle')) {
      setNotice(uiText('请先结束当前画布操作，再跟随视角。'))
      return
    }
    followNavigation.current = null
    setFollowTarget(id ? { id, projectId } : null)
  }, [projectId])
  const stopFollow = useCallback(() => {
    followNavigation.current = null
    setFollowTarget(null)
  }, [])
  const collaboration = useCollaboration(session, view)
  const folders = useProjectFolders(canBindFolders ? world?.id : null, world?.revision,
    panelOpen && ['world', 'projects', 'manager', 'workers'].includes(mode))
  useEffect(() => {
    const failed = folders.commandError
    if (failed && (!panelOpen || !['world', 'projects'].includes(mode))
      && ['choose', 'bind'].includes(failed.command.action)) setNotice(failed.message)
  }, [folders.commandError, mode, panelOpen])
  useLayoutEffect(()=>{applyAppearance(document.documentElement,appearance);writeAppearance(appearance)},[appearance])
  const nodes = useMemo(() => {
    const index = new Map(world?.nodes.map(node => [node.id, node]))
    return new Map([...index].map(([id,node])=>[id,resolveObject(node,index)]))
  }, [world])
  const reusableCounts = useMemo(() => {
    const counts = new Map()
    for (const node of nodes.values()) if (node.sourceId) counts.set(node.sourceId,(counts.get(node.sourceId)??0)+1)
    return counts
  }, [nodes])
  const byParent = useMemo(() => {
    const index = new Map()
    for (const node of nodes.values()) {
      if (!index.has(node.parentId)) index.set(node.parentId, [])
      index.get(node.parentId).push(node)
    }
    return index
  }, [nodes])
  const childCounts = useMemo(() => new Map([...byParent].map(([id, children]) => [id, children.length])), [byParent])
  const trail = useMemo(() => {
    const path = []
    for (let node = nodes.get(scope); node; node = nodes.get(node.parentId)) path.unshift(node)
    return path
  }, [nodes, scope])
  const path = trail.map(node => node.id)
  const direction = spaceDirection(previousTrail.current, path)
  useLayoutEffect(() => { previousTrail.current = path }, [trail])
  useEffect(() => {
    const sync = () => void session.sync()
    const beforeClose = event => {
      if (session.hasUnsaved()) {
        event.preventDefault()
        event.returnValue = true
      }
    }
    sync()
    const poll = setInterval(sync, 1300)
    window.addEventListener('focus', sync)
    window.addEventListener('beforeunload', beforeClose)
    return () => {
      clearInterval(poll)
      window.removeEventListener('focus', sync)
      window.removeEventListener('beforeunload', beforeClose)
    }
  }, [])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 3600)
    return () => clearTimeout(timer)
  }, [notice])
  const traverseHistory = useCallback(direction => {
    const current = session.read()
    if (!current.store) return
    const { canUndo, canRedo } = canvasHistoryControls(current, current.store.getInteractionState().mode)
    if (direction === 'redo' ? canRedo : canUndo) {
      void current.applyCanvasHistory(direction).catch(error => setNotice(error.message))
    }
  }, [])
  useEffect(() => {
    if (store) return attachCanvasHistoryShortcuts(document, traverseHistory)
  }, [store, traverseHistory])
  useEffect(()=>{
    const key=e=>{
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'&&!e.isComposing){
        e.preventDefault()
        setNavOpen(true)
        document.querySelector('#space-navigator input')?.focus()
        if (matchMedia(compactWorkspace).matches) dismissPanel()
      }
    }
    window.addEventListener('keydown',key)
    return()=>window.removeEventListener('keydown',key)
  },[])

  const peer = collaboration.participants.find(row=>row.id===follow)
  const followedScope = peer?.scope, followedCamera = peer?.camera
  const hasFollowedCamera = Boolean(followedCamera)
  const availableFollowScope = followedScope === null || nodes.has(followedScope)
  const livePeers = collaboration.connected ? collaboration.participants.filter(row => row.online !== false) : []
  useLayoutEffect(() => {
    if (!follow || !store) return
    if (!hasFollowedCamera || !availableFollowScope || store.getInteractionState().mode !== 'idle') {
      stopFollow()
      return
    }
    const unsubscribe = store.subscribe('interaction', state => {
      if (state.mode !== 'idle') stopFollow()
    })
    const navigation = {}
    if (followedScope !== scope) {
      followNavigation.current = navigation
      void session.open(followedScope, undefined, { shouldOpen: () => followNavigation.current === navigation &&
        session.read().store === store && store.getInteractionState().mode === 'idle' }).then(() => {
        if (followNavigation.current === navigation && session.read().scope !== followedScope) stopFollow()
      })
    }
    return () => {
      unsubscribe()
      if (followNavigation.current === navigation) followNavigation.current = null
    }
  }, [followTarget, follow, followedScope, hasFollowedCamera, availableFollowScope, store, scope, stopFollow])
  useLayoutEffect(() => {
    if (follow && followedCamera && followedScope === scope && store?.getInteractionState().mode === 'idle') {
      store.setCamera({ ...followedCamera, z: Math.min(3, Math.max(.18,followedCamera.z)) })
    }
  }, [followTarget, follow, followedScope, followedCamera?.x, followedCamera?.y, followedCamera?.z, store, scope])

  async function openNote(node, enter = false) {
    if (!node) { setNotice(uiText('项目中已没有该对象。')); return }
    stopFollow()
    if (enter) {
      if (matchMedia(compactWorkspace).matches) dismissPanel()
      return session.open(node.sourceId ?? node.id)
    }
    const { world: current } = session.read()
    const position = current.positions.find(row=>row.id===node.id)
    const group = current.groups?.find(row=>row.collapsed&&position?.groups?.includes(row.id))
    if (group) {
      try { await session.mutate(()=>({groups:[{id:group.id,collapsed:false}]})) }
      catch (error) { setNotice(error.message); return }
    }
    if (matchMedia(compactWorkspace).matches) dismissPanel()
    return session.open(node.parentId, node.id)
  }
  const locate = id => openNote(nodes.get(id))
  async function inspectSemantic(id, evidenceId) {
    await locate(id)
    const current = session.read()
    if (current.world?.id === world.id && current.store?.getSelection().includes(id)) {
      showPanel('context', evidenceId ? { questionId: id, evidenceId } : undefined)
    }
  }
  const openSpace = async (id, focusId) => {
    stopFollow()
    if (id === scope) return session.open(id, focusId)
    if (session.hasUnsaved()) {
      if (!await session.save() || session.hasUnsaved()) return
    }
    let originX = 0.5, originY = 0.5, rect = null
    const viewportEl = document.querySelector('.viewport')
    const workspaceEl = viewportEl?.closest('.workspace') ?? viewportEl
    const vw = Math.max(1, viewportEl?.clientWidth || 1)
    const vh = Math.max(1, viewportEl?.clientHeight || 1)
    if (id && store) {
      const node = store.getNode(id)
      if (node && viewportEl) {
        const cam = store.getCamera()
        const sw = node.w * cam.z, sh = node.h * cam.z
        const cx = (node.x - cam.x) * cam.z + sw / 2
        const cy = (node.y - cam.y) * cam.z + sh / 2
        originX = Math.min(0.94, Math.max(0.06, cx / vw))
        originY = Math.min(0.94, Math.max(0.06, cy / vh))
        const halfW = Math.max(24, sw / 2), halfH = Math.max(18, sh / 2)
        const radius = Math.min(halfW, halfH, Math.max(4, 11 * cam.z))
        rect = { cx, cy, halfW, halfH, radius }
      }
    }
    const seq = ++portalSeq.current
    const departDir = id && store?.getNode(id) ? 'enter'
      : (scope !== null && (id === null || trail.some(n => n.id === id)) ? 'exit' : null)
    const boardEl = viewportEl?.closest('.board')
    const motionOk = departDir && boardEl && store &&
      document.documentElement.dataset.motion !== 'reduced' &&
      !matchMedia('(prefers-reduced-motion: reduce)').matches
    let portalHandled = false
    if (motionOk) {
      viewportEl.style.setProperty('--portal-x', (originX * 100).toFixed(2) + '%')
      viewportEl.style.setProperty('--portal-y', (originY * 100).toFixed(2) + '%')
      boardEl.dataset.spaceDepart = departDir
      warpSpaceField(store, {
        cx: rect?.cx ?? vw * originX,
        cy: rect?.cy ?? vh * originY,
        direction: 'depart-' + departDir,
        duration: departDir === 'enter' ? 145 : 135,
      })
      if (departDir === 'enter' && rect && workspaceEl) {
        playSpacePortal(workspaceEl, { direction: 'enter', originX, originY, rect, duration: 460 })
        portalHandled = true
      }
      await new Promise(resolve => setTimeout(resolve, departDir === 'enter' ? 130 : 120))
      if (portalSeq.current !== seq) {
        delete boardEl.dataset.spaceDepart
        return
      }
    }
    setPortal({ seq, targetScope: id, fromScope: scope, originX, originY, rect, portalHandled })
    const res = await session.open(id, focusId)
    if (boardEl?.isConnected) delete boardEl.dataset.spaceDepart
    return res
  }
  async function navigateCandidate(id,targetScope) {
    const projectId=world.id
    await openSpace(targetScope)
    const current=session.read()
    if(current.world?.id===projectId&&current.scope===targetScope) {
      dismissPanel()
      setCandidateNavigation({id,scope:targetScope,projectId})
    }
  }
  function dismissPanel() {
    panelIntent.current += 1
    setPanel(current => current.open ? { ...current, open: false } : current)
  }
  function showPanel(next, targetId, proposalFocus, proposalReviewId) {
    panelIntent.current += 1
    setPanel({ mode: next, open: true, targetId, proposalFocus, proposalReviewId })
    if (matchMedia(compactWorkspace).matches) setNavOpen(false)
  }
  function choosePanel(next) {
    if (panelOpen && mode === next) dismissPanel()
    else showPanel(next)
  }
  function openWorkerTask(id) {
    showPanel('workers', id)
  }
  function openWorkerResources() {
    showPanel('workers', null)
  }
  async function reviewWorkerWriteback(taskId) {
    const intent = ++panelIntent.current
    const projectId = world.id
    try {
      if (!await session.save() || session.hasUnsaved()) throw new Error(uiText('请先保存当前画布。'))
      if (session.read().world?.id !== projectId) return
      const { proposalId } = await workspaceRequest(projectUrl('/api/management/worker-writeback', projectId), { taskId })
      if (session.read().world?.id !== projectId) return
      if (panelIntent.current === intent) showPanel('collaboration', proposalId)
      else setNotice(uiText('写回提案已放入待审列表。'))
    } catch (error) {
      if (session.read().world?.id === projectId) setNotice(error.message)
    }
  }
  function openManagementDecision(id) {
    showPanel('manager', id)
  }
  function closePanel() {
    dismissPanel()
    const direct = [...document.querySelectorAll(`[data-pane-trigger="${mode}"]`)].find(element => element.getClientRects().length)
    const target = direct ?? document.getElementById('workspace-menu-toggle')
    target?.focus()
  }
  function closeNavigator() {
    setNavOpen(false)
    navToggle.current?.focus()
  }
  function attach(ids) {
    setContextIds(previous => [...new Set([...previous, ...ids])])
    showPanel('discussion')
  }
  async function openDiscussion(id, existing) {
    const target = nodes.get(id), canonical = target?.sourceId ?? id
    const thread = existing ?? world.threads?.find(item=>item.contextIds.length===1&&item.contextIds[0]===canonical)?.id
    if (thread) setThreadId(thread)
    else {
      const threadId = crypto.randomUUID()
      if (!await session.save(undefined, {id:threadId,title:titleOf(target??{text:store.getNode(id)?.content}),contextIds:[canonical]})) return
      setThreadId(threadId)
    }
    setContextIds([])
    showPanel('discussion')
  }
  function focusDiscussionMessage(message) {
    const threadId = message.threadId ?? null
    setThreadId(threadId)
    setMessageFocus({ id: message.id, threadId, revision: message.contextRevision, time: message.ts })
  }
  function locateMessage(id) {
    const message = session.read().world.messages.find(row => row.id === id)
    if (!message) { setNotice(uiText('原讨论笔记已删除，证据中保留了摘录。')); return }
    focusDiscussionMessage(message)
    showPanel('discussion')
  }
  async function toggleGroup(group) {
    try { await session.mutateCanvas(()=>({groups:[group]})) }
    catch (error) { setNotice(error.message) }
  }
  async function moveObjects(ids, destination) {
    setObjectDrag(null)
    function atOrigin() {
      const current = session.read()
      return current.world?.id === world.id && current.scope === scope && current.store === store
    }
    try {
      if (ids.includes(destination) || destination === scope) return
      await session.mutateCanvas(base=>{
        if (!atOrigin()) throw Error(uiText('画布已切换，请从对象当前所在的空间重新拖动。'))
        const present = new Set(base.nodes.filter(node=>node.parentId===scope).map(node=>node.id))
        if (ids.some(id=>!present.has(id))) throw Error(uiText('部分对象已移动或删除，请重新选择。'))
        return transferObjects(base,ids,destination,false)
      })
      if (!atOrigin()) return
      setNotice(uiText('已移动到目标空间。'))
      await openSpace(destination,ids[0])
    } catch(error) { if(session.read().world?.id===world.id)setNotice(error.message) }
  }
  async function recordObservation(draft) {
    const id = crypto.randomUUID(), camera = store.getCamera()
    await session.mutate(()=>({nodes:[{id,parentId:scope,...draft}],positions:[{id,x:camera.x+150,y:camera.y+160,w:330,h:200,angle:defaultPlacement.angle}]}))
    await openSpace(scope,id)
  }
  async function captureEvidence(messageIds) {
    const id = crypto.randomUUID(), camera = store.getCamera()
    const origin = store.getNode(store.getSelection()[0])
    const position = { id, x: origin ? origin.x + origin.w + 70 : camera.x + 150,
      y: origin?.y ?? camera.y + 160, w: 330, h: 180 }
    await session.mutateCanvas(base => {
      if (base.id !== world.id || session.read().scope !== scope) throw Error(uiText('画布已切换，请在目标空间重新保存证据。'))
      return { nodes: [{ id, parentId: scope, ...discussionEvidenceDraft(base, messageIds) }], positions: [position] }
    })
    if (session.read().world.id === world.id && session.read().scope === scope) await openSpace(scope, id)
    setNotice(uiText('已保存为画布证据。'))
  }
  async function changeOutline(outline, expected) {
    return session.mutate(base=>{
      if ((base.outline?.title??'')!==expected.title || (base.outline?.text??'')!==expected.text) {
        throw Error(uiText('项目主旨已有更新，请先核对最新版本。'))
      }
      return {outline}
    })
  }
  async function switchProject(id) {
    stopFollow()
    const next = await session.switchProject(id)
    setContextIds([])
    setThreadId(null)
    setMessageFocus(null)
    showPanel('outline')
    return next
  }
  async function locateOriginal(projectId, evidenceId) {
    const next = await switchProject(projectId)
    const evidence = next.nodes.find(node => node.id === evidenceId)
    await openNote(evidence)
    if (session.read().store.getSelection().includes(evidenceId)) showPanel('context')
  }
  async function editNodePort(id, action) {
    try {
      await session.mutateCanvas(base => {
        if (base.id !== world.id || session.read().store !== store) throw Error(uiText('画布已切换，请在原画布编辑端口。'))
        return portEditPatch(base, id, action)
      })
      return true
    } catch (error) {
      setNotice(error.message)
      return false
    }
  }
  function inspect(id, target) {
    if(!store)return
    store.setSelection([id])
    showPanel('context', target?.section==='ports' ? {id,portId:target.portId} : undefined)
  }
  function clearPortFocus(target) {
    setPanel(current => current.mode==='context' && current.targetId===target ? {...current,targetId:undefined} : current)
  }
  async function addProjectFolder(folderScope, directory) {
    const projectId = world.id
    const command = directory === undefined ? { action: 'choose', scope: folderScope } : { action: 'bind', scope: folderScope, directory }
    const result = await folders.run(command, async () => {
      if (session.read().world?.id !== projectId) throw Error(uiText('当前项目已切换，请重新选择文件夹。'))
      if (!await session.save() || session.hasUnsaved()) throw Error(uiText('请先保存当前画布上的改动。'))
      if (session.read().world?.id !== projectId) throw Error(uiText('当前项目已切换，请重新选择文件夹。'))
    })
    if (result?.source && session.read().world?.id === projectId) {
      setNotice(result.existing ? uiText('这个文件夹已在当前项目中。') : uiText('已将文件夹添加到当前项目。'))
      await session.sync()
    }
    return result
  }
  function startExperiment(point) {
    if (panelOpen && mode === 'experiment' && targetId.store === store) return
    showPanel('experiment', { id: crypto.randomUUID(), point, projectId: world.id, scope, store })
  }
  async function saveNewExperiment(target, definition) {
    const intent = panelIntent.current
    const stillHere = () => session.read().store === target.store
    await session.mutateCanvas(base => {
      if (!stillHere()) throw Error(uiText('画布已切换，请在原画布中保存实验。'))
      return newExperimentPatch(base, target, definition)
    })
    if (panelIntent.current !== intent || !stillHere()) return
    target.store.setSelection([target.id])
    dismissPanel()
    setNotice(uiText('已添加实验。'))
  }
  function edit(id) {
    if (matchMedia(compactWorkspace).matches) {
      dismissPanel()
      requestAnimationFrame(() => { if (session.read().store === store) store.beginEdit(id) })
    } else store.beginEdit(id)
  }
  return <div className="app">
    <ErrorBar view={view} />
    {world && store ? <div className="workspace" data-pane-mode={mode}
      onDragStart={event=>{
        if(!event.target.closest?.('[data-object-drag-source]'))return
        const ids=readObjectDrag(event.dataTransfer,world.id)
        if(ids.length)setObjectDrag({projectId:world.id,scope,ids})
      }}
      onDragEnd={()=>setObjectDrag(null)}
      onClick={event=>{if(event.target.closest?.('[data-object-drag-source]'))setNavOpen(false)}}>
      <CanvasProvider store={store}>
        <Board key={view.viewId} {...{ view, childCounts, reusableCounts, attach, direction, portal, openSpace, appearance, editNodePort, traverseHistory }} onNotice={setNotice} onInspect={inspect}
          onGroupToggle={toggleGroup} onInterrupt={follow ? stopFollow : undefined} onTransfer={moveObjects} onNewExperiment={startExperiment}
          participants={livePeers} {...{collaboration,session}}
          candidateNavigation={candidateNavigation} onNavigateCandidate={navigateCandidate}
          onNavigationHandled={request=>setCandidateNavigation(current=>current===request?null:current)}
          onOpenProposal={(id, reviewId) => showPanel('collaboration', id, undefined, reviewId)}/>
        <SceneGlass inspection={panelOpen}/>
        <WorkspaceHeader {...{world,trail,status,openSpace,navToggle,
          navOpen,panelOpen,mode,choosePanel}} projectCount={livePeers.length} pendingCount={collaboration.proposals.length} onTransfer={moveObjects}
          runtimeAvailable={runtimeAvailable} toggleNavigator={()=>{
            setNavOpen(!navOpen)
            if (matchMedia(compactWorkspace).matches) dismissPanel()
          }}/>
        <SpaceNavigator {...{ world, scope, byParent, trail }} visible={navPresent} open={navOpen} close={closeNavigator}
          draggedIds={objectDrag?.projectId===world.id&&objectDrag.scope===scope?objectDrag.ids:undefined}
          onTransfer={moveObjects}
          openSpace={id => { closeNavigator(); openSpace(id) }}
          openNote={(node, enter) => { closeNavigator(); openNote(node, enter) }} />
        <EdgePanel id="workspace-context" side="right" className="context-panel" data-mode={mode}
          open={panelOpen}
          aria-label={panelTitles[mode]}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) closePanel()
          }}>
          {panelPresent && mode === 'experiment' && <WorkspacePane title={panelTitles.experiment} onClose={closePanel}>
            <ExperimentDefinition key={targetId.id} definition={defaultExperiment} onCancel={closePanel} world={world} requestProject={workspaceRequest}
              onCreate={definition => saveNewExperiment(targetId, definition)}/>
          </WorkspacePane>}
          {panelPresent && mode === 'context' && <WorkspaceInspector key={`inspector:${view.viewId}`}
            {...{ view, childCounts, reusableCounts, openSpace, session, attach, edit, locate, openDiscussion, locateMessage, editNodePort }}
            pdfReaderAvailable={host?.pdfReader === true}
            portFocus={targetId} onPortFocus={clearPortFocus} experimentFocus={targetId?.questionId ? targetId : undefined}
            proposals={collaboration.proposals} onReviewProposals={(selection, id) => showPanel('collaboration', id, { selection, scope })}
            close={closePanel} onNotice={setNotice} onOpenDecision={openManagementDecision} onInspectQuestion={inspectSemantic} />}
          <div className="pane-slot" hidden={!panelPresent || mode !== 'outline'}>
            <ProjectOutline key={world.id} world={world} onChange={changeOutline} onClose={closePanel} onLocate={locate}/>
          </div>
          {panelPresent&&mode==='world'&&<WorldPanel key={world.id} {...{world,scope}} focusRepository={targetId === 'bind-repository'}
            monitoring={folders} onAddFolder={canBindFolders ? addProjectFolder : undefined}
            onClose={closePanel} onLocate={locate}
            onInspectSemantic={inspectSemantic} onRecordObservation={recordObservation}/>}
          {panelPresent&&mode==='collaboration'&&<CollaborationPanel key={`collaboration:${world.id}`}
            {...{collaboration,view,session,follow,setFollow,locate}} proposalId={typeof targetId === 'string' ? targetId : undefined}
            proposalReviewId={proposalReviewId}
            proposalFocus={proposalFocus} onShowAllProposals={() => showPanel('collaboration')}
            onNotice={setNotice} onClose={closePanel} onOpenWorker={openWorkerTask}/>}
          {panelPresent&&(mode==='manager'||mode==='workers')&&<ManagementPanel {...{world,scope,mode}} onLocate={locate} onClose={closePanel}
            focusTaskId={mode==='workers' ? targetId : undefined} focusDecisionId={mode==='manager' ? targetId : undefined}
            focusResources={mode==='workers' && targetId===null}
            executions={collaboration.executions} workerListeners={collaboration.workerListeners}
            executionPool={collaboration.executionPool} localWorker={localWorker}
            repositories={folders.sources} repositoriesError={folders.readError}
            onLocateMessage={locateMessage} onOpenWorker={openWorkerTask} onOpenDecision={openManagementDecision} onInspectQuestion={inspectSemantic}
            onOpenModelProposal={id=>showPanel('collaboration',id)} onReviewWriteback={reviewWorkerWriteback}
            onCommand={management=>session.mutate(()=>({management}))}/>}
          {panelPresent&&mode==='projects'&&<ProjectFiles key={world.id} view={view} session={session} folders={folders}
            onAddFolder={canBindFolders ? addProjectFolder : undefined} onLocate={locate} onSwitch={switchProject} onClose={closePanel}/>}
          {panelPresent&&mode==='runtime'&&runtimeAvailable&&<LocalRuntime onClose={closePanel} onOpenWorkerResources={openWorkerResources}/>}
          {panelPresent&&mode==='history'&&<ProjectHistory key={`history:${world.id}`} view={view} session={session} onSwitch={switchProject} onNotice={setNotice} onLocate={locate} onLocateOriginal={locateOriginal} onClose={closePanel}/>}
          {panelPresent&&mode==='appearance'&&<WorkspacePane title={panelTitles.appearance} onClose={closePanel}><Appearance value={appearance} onChange={setAppearance}/></WorkspacePane>}
          <Conversation key={`discussion:${world.id}`} {...{ view, session, nodes, contextIds, setContextIds, openNote, threadId, setThreadId, messageFocus, setMessageFocus }}
            onNotice={setNotice} onClose={closePanel} onCaptureEvidence={captureEvidence} onOpenWorker={openWorkerTask}
            onOpenWorkerResources={openWorkerResources} localWorker={localWorker}
            executions={collaboration.executions} workerListeners={collaboration.workerListeners}
            active={panelPresent && mode === 'discussion'} />
        </EdgePanel>
      </CanvasProvider>
    </div> : <main className="loading-state">{statuses[status]}</main>}
    {notice && <div className="toast" role="status">{notice}</div>}
  </div>
}

applyAppearance(document.documentElement)
document.documentElement.lang = uiLocale
createRoot(document.getElementById('app')).render(<App />)
