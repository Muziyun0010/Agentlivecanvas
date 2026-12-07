import { uiText, uiLocale } from './i18n.mjs'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import { discussionCitation, discussionMessagePath, isDiscussionCitationSource, maxMessageQuotes } from './discussion-citations.mjs'
import { discussionHandoff } from './discussion-handoff.mjs'
import { discussionRunIndex, discussionRunSummary } from './discussion-runs.mjs'
import { matchingWorkers, retryableDiscussionTask, taskInputsAvailable } from './management.mjs'
import { workerListenerReadiness } from './worker-listener-status.mjs'
import { executionPhases, liveExecutionForTask } from './Collaboration.jsx'
import { Glyph, SymbolAction } from './Glyph.jsx'
import { ResearchContent } from './ResearchContent.jsx'
import { attachComposerFluid, attachThreadField } from './silverwolf/chat-effects.js'
import { attachComposerInput } from './silverwolf/composer-input.js'
import { attachBubbleFoilInspect, messageToolsGeometry, placeMessageMenu } from './silverwolf/message-interaction.js'
import { attachSmoothWheelScroll, capturePrependAnchor, historyPageSize } from './silverwolf/history-scroll.js'
import { useTransientDismiss } from './transient-ui.mjs'
import './discussion.css'
import { titleOf, taskStates, discussionWorkerWait } from './ui-labels.mjs'

const dateFormat = new Intl.DateTimeFormat(uiLocale, { month: 'numeric', day: 'numeric' })
const timeFormat = new Intl.DateTimeFormat(uiLocale, { hour: '2-digit', minute: '2-digit' })
const authors = { user: uiText('我'), agent: 'AI', gpt: 'GPT', codex: 'Codex' }
const emptyDraft = { text: '', refs: [], quotes: [], error: '' }
const limit = 10000
const codexAccepted = (world, { message, management }) => world.messages.some(item => item.id === message.id) &&
  world.management?.tasks.some(task => task.id === management.id && task.discussion?.requestId === message.id)
const retryAction = task => 'retry-codex:' + task.id

function References({ ids, objects, onLocate, onRemove, label, disabled }) {
  if (!ids.length) return null
  return <div className="context-chips discussion-refs" aria-label={label}>
    {ids.map(id => {
      const object = objects(id)
      const name = object ? titleOf(object) : uiText('已删除对象')
      return onRemove || object ? <button type="button" key={id} className="discussion-ref" disabled={disabled}
        title={onRemove ? uiText('移除引用') : uiText('定位对象')} aria-label={(onRemove ? uiText('移除引用 ') : uiText('定位对象 ')) + name}
        onClick={() => onRemove ? onRemove(id) : onLocate(id)}>
        <Glyph name={onRemove ? 'close' : 'locate'} size={13}/><span>{name}</span>
      </button> : <span className="discussion-ref" key={id}>{name}</span>
    })}
  </div>
}

function MessageQuotes({ citations = [], replyTo, messages, onLocate, onRemove, disabled }) {
  const sources = replyTo ? [replyTo, ...citations.filter(quote => quote.messageId !== replyTo.messageId ||
    quote.sourceRevision !== replyTo.sourceRevision || quote.sourceTime !== replyTo.sourceTime)] : citations
  if (!sources.length) return null
  return <ul className="discussion-quotes" aria-label={onRemove ? uiText('待保存的笔记引用') : replyTo ? uiText('回复与引用') : uiText('引用的笔记')}>
    {sources.map(citation => {
      const { messageId, sender, excerpt, truncated } = citation
      const exists = isDiscussionCitationSource(citation, messages.get(messageId))
      const name = authors[sender] ?? 'AI'
      const replies = citation === replyTo
      return <li key={`${messageId}:${citation.sourceRevision}:${citation.sourceTime}`}>
        <details>
          <summary><span>{replies ? uiText`回复 ${name}` : name}</span><span className="discussion-quote-snippet">{excerpt}{truncated ? '…' : ''}</span>
            {!exists && <span className="discussion-quote-missing">{uiText("已删除")}</span>}
          </summary>
          <blockquote>{excerpt}{truncated ? '…' : ''}</blockquote>
          {exists && <button type="button" className="quiet" onClick={() => onLocate(messageId, citation)}>
            {replies ? uiText('查看被回复的笔记') : uiText('查看原笔记')}</button>}
        </details>
        {onRemove && <SymbolAction name="close" size={13} label={uiText('移除笔记引用 ') + [...excerpt].slice(0, 24).join('')}
          disabled={disabled} onClick={() => onRemove(messageId)}/>}
      </li>
    })}
  </ul>
}

function TopicIndex({ topics, activeId, objects, selection, onChoose, filter, setFilter, inputRef, panelRef }) {
  const query = filter.trim().toLocaleLowerCase()
  const sections = [
    [uiText('选区相关'), topics.filter(topic => topic.contextIds.some(id => selection.has(id)))],
    [uiText('对象主题'), topics.filter(topic => topic.contextIds.length && !topic.contextIds.some(id => selection.has(id)))],
    [uiText('项目主题'), topics.filter(topic => !topic.contextIds.length)],
  ].map(([heading, items]) => [heading, items.filter(topic => !query || [topic.title, ...topic.contextIds.map(id => titleOf(objects(id)))]
    .some(value => value.toLocaleLowerCase().includes(query)))])
  return <nav className="discussion-topics" id="discussion-topics" aria-label={uiText("讨论主题")} ref={panelRef}>
    <label className="discussion-topic-search"><Glyph name="search" size={14}/>
      <input ref={inputRef} value={filter} onChange={event => setFilter(event.target.value)} placeholder={uiText("搜索主题或对象")} aria-label={uiText("搜索主题或对象")}/>
    </label>
    <div className="discussion-topic-list">
      {sections.every(([, items]) => !items.length) && <p>{uiText("未找到主题")}</p>}
      {sections.map(([heading, items]) => items.length > 0 && <section key={heading} aria-label={heading}>
        <h3>{heading}</h3>
        {items.map(topic => <button type="button" key={topic.id ?? 'project'} className="discussion-topic-item"
          aria-current={topic.id === activeId ? 'true' : undefined} onClick={() => onChoose(topic.id)}>
          <span>{topic.title}</span>
          <span aria-label={topic.count + uiText(' 条笔记')}>{topic.count}</span>
        </button>)}
      </section>)}
    </div>
  </nav>
}

function MessageArcLighting() {
  return <svg className="discussion-arc-defs" width="0" height="0" aria-hidden="true">
    <defs>
      <radialGradient id="tools-glow-1" cx="73.5%" cy="7%" r="44%">
        <stop offset="0%" stopColor="#eef0f5" stopOpacity=".86"/>
        <stop offset="28%" stopColor="#c6d4e8" stopOpacity=".62"/>
        <stop offset="62%" stopColor="#d3cce5" stopOpacity=".22"/>
        <stop offset="100%" stopColor="#d3cce5" stopOpacity="0"/>
      </radialGradient>
      <radialGradient id="tools-glow-2" href="#tools-glow-1" cx="100%" cy="50%" r="40%"/>
      <radialGradient id="tools-glow-3" href="#tools-glow-1" cx="73.5%" cy="93%" r="44%"/>
    </defs>
  </svg>
}

const pixel = value => Math.round(value * 100) / 100 + 'px'
const ringActionStyle = ({ x, y, followX, followY }) => ({
  '--tool-x': pixel(x), '--tool-y': pixel(y),
  '--tool-follow-x': pixel(followX), '--tool-follow-y': pixel(followY),
})

function MessageRing({ bubble, selecting, menuOpen, onOpen, onQuote, onCopy }) {
  const [bubbleHeight, setBubbleHeight] = useState(0)
  useLayoutEffect(() => {
    const element = bubble.current
    const measure = () => setBubbleHeight(element.offsetHeight)
    const resize = new ResizeObserver(measure)
    resize.observe(element)
    measure()
    return () => resize.disconnect()
  }, [bubble])
  const { width, height, hitWidth, hitHeight, rest, actions } = useMemo(() => messageToolsGeometry(bubbleHeight), [bubbleHeight])
  const ringStyle = {
    '--ring-width': pixel(width), '--ring-height': pixel(height),
    '--tool-hit-width': pixel(hitWidth), '--tool-hit-height': pixel(hitHeight),
    '--arc-rest': rest, '--arc-start': actions[0].outline,
    '--arc-middle': actions[1].outline, '--arc-end': actions[2].outline,
  }
  return <div className="message-tools" role="group" aria-label={uiText("笔记快捷操作")} style={ringStyle}
    inert={selecting && !menuOpen ? true : undefined}>
    <SymbolAction className="glass-icon" name="more" label={uiText("笔记操作")} size={14} style={ringActionStyle(actions[0])}
      aria-haspopup="menu" expanded={menuOpen} aria-controls={menuOpen ? 'discussion-message-menu' : undefined} onClick={onOpen}/>
    <SymbolAction className="glass-icon" name="quote" label={uiText("引用这条笔记")} size={14} style={ringActionStyle(actions[1])} onClick={onQuote}/>
    <SymbolAction className="glass-icon" name="copy" label={uiText("复制这条笔记")} size={14} style={ringActionStyle(actions[2])} onClick={onCopy}/>
    <svg className="tools-arc" viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
      <path className="tools-arc-fill"/>
      <path className="tools-arc-rim"/>
      <path className="tools-arc-glow is-1"/>
      <path className="tools-arc-glow is-2"/>
      <path className="tools-arc-glow is-3"/>
    </svg>
  </div>
}

const codexDraftHints = { offline: uiText('可先入队，等待讨论监听接入'), busy: uiText('可先入队，讨论监听忙碌'), unknown: uiText('可先入队，监听状态暂不可读') }

function WorkerState({ run, wait, progress, onOpen, onOpenWorkerResources, onRetry, retrying, retryDisabled, missingInputs, onLocateMessage }) {
  const { task, request } = run
  const { role, basisRevision, lastTransition, basisChangedAtResult, currentBasisChange } = discussionRunSummary(run)
  const reply = role === 'reply'
  const status = wait ?? `Codex ${taskStates[task.status]}`
  const changedSinceResult = currentBasisChange && currentBasisChange.revision !== basisChangedAtResult?.revision
  const latest = progress ?? (task.status !== 'running' && task.status !== 'queued'
    ? task.activity?.findLast(entry => entry.execution)?.execution : null)
  const phase = executionPhases[latest?.phase]
  const error = task.status === 'failed' && task.result?.text
  return <div className="discussion-worker-state" data-status={task.status}>
    <span role={reply ? undefined : 'status'}>
      {status}
      {phase && <span className="discussion-worker-phase"> · {progress ? '' : uiText('末阶段 ')}{phase}
        {latest.files?.length > 0 && uiText` · ${latest.files.length} 个文件`}</span>}
      {reply && basisRevision !== undefined && <span className="discussion-worker-phase">{uiText(" · 执行依据 r")}{basisRevision}</span>}
      {task.status === 'paused' && lastTransition?.action === 'interrupt' && <span className="discussion-worker-basis">{uiText(" · 执行端失联")}</span>}
      {basisChangedAtResult && <span className="discussion-worker-basis">{uiText(" · 回写时依据已变化")}</span>}
      {changedSinceResult && <span className="discussion-worker-basis">{uiText(" · 依据在 r")}{currentBasisChange.revision}{uiText(" 发生变化")}</span>}
    </span>
    {reply && (request ? <button type="button" className="quiet" onClick={() => onLocateMessage(request.id)}>{uiText("查看原请求")}</button>
      : <span className="discussion-worker-phase">{uiText("原请求已不可定位")}</span>)}
    {onOpen && <button type="button" className="quiet" aria-label={uiText('查看 Codex 任务 ') + task.title}
      onClick={() => onOpen(task.id)}>{uiText("查看任务")}</button>}
    {!reply && onOpen && task.discussion.retryOf && <button type="button" className="quiet"
      onClick={() => onOpen(task.discussion.retryOf)}>{uiText("查看上次尝试")}</button>}
    {onRetry && <button type="button" className="quiet" disabled={retryDisabled || missingInputs} onClick={event => {
      event.currentTarget.closest('article')?.focus({ preventScroll: true })
      onRetry(task)
    }}>{retrying ? uiText('正在重试…') : uiText('重试 Codex')}</button>}
    {onOpenWorkerResources && <button type="button" className="quiet" onClick={onOpenWorkerResources}>{uiText("打开执行资源")}</button>}
    {missingInputs && <span className="discussion-worker-basis">{uiText("任务依据或目标空间已移除")}</span>}
    {error && <small className="discussion-worker-error">{error.slice(0, 240).toWellFormed()}{error.length > 240 && '…'}</small>}
  </div>
}

function Message({ message, date, selected, selecting, arcMenuOpen, objects, onLocate, onMenu, onSelect, onQuote, onCopy,
  run, wait, progress, onOpenWorker, onOpenWorkerResources, messageIndex, onLocateMessage, onRetryWorker, retrying, retryDisabled, missingInputs }) {
  const bubble = useRef(null)
  const sender = message.sender ?? 'user'
  const quotations = <MessageQuotes citations={message.citations} replyTo={message.replyTo} messages={messageIndex} onLocate={onLocateMessage}/>
  return <article className={'message ' + (sender === 'user' ? 'user' : 'silverwolf')} tabIndex={0}
    data-sender={sender === 'user' ? 'user' : 'silverwolf'} data-selected={selected ? 'true' : undefined} data-message-id={message.id}
    aria-label={(authors[sender] ?? 'AI') + uiText('的笔记') + (selected ? uiText('，已选中') : '')} aria-keyshortcuts="Space Shift+Space Shift+F10"
    onKeyDown={event => {
      if (event.target !== event.currentTarget) return
      if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
        event.preventDefault()
        onMenu(message.id, event.currentTarget, null)
      }
      if (event.key === ' ') {
        event.preventDefault()
        onSelect(message.id, event.shiftKey)
      }
    }}>
    {date && <div className="discussion-date" aria-hidden="true">{dateFormat.format(date)}</div>}
    <header className="message-header">
      <div className="discussion-message-meta">
        <span className="message-author">
          {selected && <span className="message-selection-mark" aria-hidden="true"><Glyph name="check" size={12}/></span>}
          {authors[sender] ?? 'AI'}
        </span>
        <time dateTime={message.ts} title={new Date(message.ts).toLocaleString()}>{timeFormat.format(new Date(message.ts))}</time>
        <span className="revision" title={uiText("记录时的项目版本")}>r{message.contextRevision}</span>
      </div>
    </header>
    {message.text && quotations}
    <div className="row-body discussion-message-frame">
      <div className="bubble" ref={bubble}>
        {message.text ? <ResearchContent className="discussion-message-body" text={message.text} onLocate={onLocate}/>
          : <div className="discussion-message-body">{quotations}</div>}
      </div>
      <MessageRing {...{bubble, selecting}} menuOpen={arcMenuOpen}
        onOpen={event => onMenu(message.id, event.currentTarget, null, true)}
        onQuote={() => onQuote([message])} onCopy={() => onCopy([message])}/>
    </div>
    <References ids={message.contextIds} objects={objects} onLocate={onLocate} label={uiText("引用对象")}/>
    {run && <WorkerState {...{ run, wait, progress, onOpenWorkerResources, retrying, retryDisabled, missingInputs, onLocateMessage }}
      onOpen={onOpenWorker} onRetry={onRetryWorker}/>}
  </article>
}

function MessageMenu({ menu, menuRef, count, selected, onClose, onSelect, onCopy, onCopyLink, onCopyHandoff, onQuote, onCaptureEvidence, onDelete }) {
  return <div className="discussion-menu" id="discussion-message-menu" role="menu" aria-label={uiText("笔记操作")} ref={menuRef}
    onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== menu.trigger) onClose()
    }}
    onKeyDown={event => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const actions = [...event.currentTarget.querySelectorAll('button')]
      const index = actions.indexOf(document.activeElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? actions.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length
      actions[next]?.focus()
    }}>
    <button type="button" role="menuitem" tabIndex={-1} onClick={onSelect}><Glyph name="select" size={15}/>{selected ? uiText('取消选中此条') : uiText('选择笔记')}</button>
    <button type="button" role="menuitem" tabIndex={-1} onClick={onQuote}><Glyph name="quote" size={15}/>{count > 1 ? uiText('引用已选') : uiText('引用')}</button>
    <button type="button" role="menuitem" tabIndex={-1} onClick={onCopy}><Glyph name="copy" size={15}/>{count > 1 ? uiText('复制已选') : uiText('复制正文')}</button>
    <button type="button" role="menuitem" tabIndex={-1} onClick={onCopyLink}><Glyph name="locate" size={15}/>{uiText("复制此笔记链接")}</button>
    <button type="button" role="menuitem" tabIndex={-1} onClick={onCopyHandoff}><Glyph name="relation" size={15}/>{uiText("复制定位给 ChatGPT")}</button>
    {onCaptureEvidence && <button type="button" role="menuitem" tabIndex={-1} onClick={onCaptureEvidence}><Glyph name="note" size={15}/>{uiText("保存为画布证据")}</button>}
    <button type="button" role="menuitem" tabIndex={-1} className="discussion-danger" onClick={onDelete}><Glyph name="trash" size={15}/>{count > 1 ? uiText('删除已选') : uiText('删除')}</button>
  </div>
}

export function Conversation({ view, session, nodes, contextIds, setContextIds, openNote, active, onNotice, threadId, setThreadId,
  onClose, onCaptureEvidence, messageFocus, setMessageFocus, onOpenWorker, onOpenWorkerResources, executions, workerListeners, localWorker = true }) {
  const { world, store } = view
  const thread = world.threads?.find(item => item.id === threadId)
  const id = thread?.id ?? null
  const title = thread?.title ?? uiText('项目讨论')
  const subscribeSelection = useCallback(listener => store.subscribe('selection', listener), [store])
  const readSelection = useCallback(() => store.getSelection(), [store])
  const selectedObjects = useSyncExternalStore(subscribeSelection, readSelection, readSelection)
  const [drafts, setDrafts] = useState(() => new Map())
  const [topicPanel, setTopicPanel] = useState(null)
  const [filter, setFilter] = useState('')
  const [newTopic, setNewTopic] = useState(null)
  const [activeAction, setActiveAction] = useState(null)
  const [page, setPage] = useState(null)
  const [selected, setSelected] = useState(() => new Set())
  const [menu, setMenu] = useState(null)
  const [deletion, setDeletion] = useState(null)
  const [selectionError, setSelectionError] = useState('')
  const host = useRef(null), log = useRef(null), list = useRef(null), form = useRef(null), input = useRef(null)
  const noteSubmit = useRef(null)
  const topicInput = useRef(null), indexButton = useRef(null), menuRef = useRef(null), cancelDelete = useRef(null)
  const topicForm = useRef(null), topicCreateButton = useRef(null), topicIndexPanel = useRef(null)
  const wheel = useRef(null), restore = useRef(null), reading = useRef({ bottom: true, top: 0 })
  const busy = useRef(null), anchor = useRef(null), current = useRef(null), selectionSession = useRef(null)

  const draft = drafts.get(id) ?? emptyDraft
  const conflict = view.status === 'conflict'
  const sendingDraft = activeAction === 'post' || activeAction === 'codex'
  const hasText = Boolean(draft.text.trim())
  const discussionWorkers = matchingWorkers(world.management, { capability: 'research', scopeId: view.scope, discussion: true })
  const listenerState = workerListenerReadiness(workerListeners, discussionWorkers, 'discussion')
  const canRequestCodex = localWorker || ['idle', 'busy'].includes(listenerState)
  const codexHint = canRequestCodex && hasText && (discussionWorkers.length
    ? codexDraftHints[listenerState]
    : uiText('可先入队，等待登记适用的只读 Worker'))
  const { messages, topics, messageIndex } = useMemo(() => {
    const histories = new Map()
    const messageIndex = new Map()
    for (const message of world.messages) {
      messageIndex.set(message.id, message)
      const key = message.threadId ?? null
      if (!histories.has(key)) histories.set(key, [])
      histories.get(key).push(message)
    }
    const topics = [{ id: null, title: uiText('项目讨论'), contextIds: [] }, ...(world.threads ?? [])].map(topic => ({
      ...topic, count: histories.get(topic.id)?.length ?? 0,
      latest: histories.get(topic.id)?.at(-1)?.ts ?? topic.createdAt ?? '',
    })).sort((a, b) => b.latest.localeCompare(a.latest))
    return { messages: histories.get(id) ?? [], topics, messageIndex }
  }, [world.messages, world.threads, id])
  const missingQuote = draft.quotes.some(quote => !isDiscussionCitationSource(quote, messageIndex.get(quote.messageId)))
  const canSubmit = !activeAction && !conflict && !missingQuote && (hasText || draft.quotes.length > 0)
  const runs = useMemo(() => discussionRunIndex(world, messageIndex), [messageIndex, world.management?.tasks])
  const first = page?.id === id ? Math.min(page.first, Math.max(0, messages.length - 1)) : Math.max(0, messages.length - 32)
  const selectedMessages = messages.filter(message => selected.has(message.id))
  const menuMessages = !menu ? [] : selected.has(menu.id) ? selectedMessages : messages.filter(message => message.id === menu.id)

  const objects = useCallback(key => {
    const item = nodes.get(key)
    if (item) return nodes.get(item.sourceId) ?? item
    const live = store.getNode(key)
    if (!live) return null
    return nodes.get(live.data?.sourceId) ?? { id: key, parentId: view.scope, text: live.content }
  }, [nodes, store, view.scope])
  const canonicalRefs = useCallback(ids => [...new Set(ids.map(key => objects(key)?.id).filter(Boolean))], [objects])
  const canvasSelection = new Set(canonicalRefs(selectedObjects))
  function locateObject(key) {
    const object = objects(key)
    if (object) openNote(object)
    else onNotice(uiText('引用的对象已不在项目中。'))
  }
  function locateMessage(key, citation) {
    const current = session.read().world
    const message = current?.id === world.id && current.messages.find(item => item.id === key)
    if (!message || (citation && !isDiscussionCitationSource(citation, message))) return
    const topic = message.threadId ?? null
    chooseTopic(topic)
    setMessageFocus({ id: key, threadId: topic, revision: message.contextRevision, time: message.ts })
  }

  const updateDraft = useCallback((threadKey, update) => {
    setDrafts(previous => {
      const next = new Map(previous)
      const before = previous.get(threadKey) ?? emptyDraft
      const value = update(before)
      if (value) {
        const requestChanged = value.codex && value.codex === before.codex && (value.text !== before.text || value.quotes !== before.quotes ||
          value.refs.length !== before.refs.length || value.refs.some((key, index) => key !== before.refs[index]))
        next.set(threadKey, requestChanged ? { ...value, codex: undefined } : value)
      } else {
        next.delete(threadKey)
      }
      return next
    })
  }, [])
  useLayoutEffect(() => {
    if (!active || !contextIds.length) return
    const refs = canonicalRefs(contextIds)
    updateDraft(id, value => ({ ...value, refs: [...new Set([...value.refs, ...refs])] }))
    setContextIds(previous => previous.filter(key => !contextIds.includes(key)))
  }, [active, id, contextIds, canonicalRefs, setContextIds, updateDraft])

  function chooseTopic(key) {
    setTopicPanel(null)
    setFilter('')
    indexButton.current?.focus({ preventScroll: true })
    if (key !== id) setThreadId(key)
  }
  function selectMessage(key, range = false) {
    const from = messages.findIndex(message => message.id === anchor.current)
    const to = messages.findIndex(message => message.id === key)
    if (to < 0) return
    setSelected(previous => {
      const next = new Set(previous)
      if (range && from >= 0) {
        for (const message of messages.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(message.id)
      } else if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
    if (!range || from < 0) anchor.current = key
    setSelectionError('')
  }
  const clearSelection = useCallback(() => {
    setSelected(previous => previous.size ? new Set() : previous)
    anchor.current = null
    setSelectionError('')
  }, [])
  function closeMenu(restoreFocus = false) {
    const trigger = restoreFocus === 'message' ? menu?.trigger.closest('.message') : menu?.trigger
    if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true })
    setMenu(null)
  }
  function openMenu(key, trigger, point, fromArc = false) {
    if (!messages.some(message => message.id === key)) return
    if (fromArc && menu?.trigger === trigger) {
      closeMenu(true)
      return
    }
    setMenu({ id: key, trigger, fromArc, point })
  }
  current.current = { id, first, selectMessage, openMenu, closeMenu }

  const earlier = useCallback(() => {
    const { id: threadKey, first: firstVisible } = current.current
    if (!log.current || firstVisible <= 0 || restore.current) return
    restore.current = capturePrependAnchor(log.current, list.current, list.current.firstElementChild, wheel.current)
    reading.current.bottom = false
    setPage({ id: threadKey, first: Math.max(0, firstVisible - historyPageSize(log.current)) })
  }, [])
  useLayoutEffect(() => {
    if (!active) return
    const port = log.current, rows = list.current, card = form.current
    const shell = port.parentElement
    const depth = shell.querySelector('.thread-depth')
    const life = new AbortController()
    const effects = { signal: life.signal, motionPreference: matchMedia('(prefers-reduced-motion: reduce)'),
      panelCovered: () => !port.isConnected || document.hidden,
      onPanelReveal: (fn, options) => window.addEventListener('pageshow', fn, options) }
    const pulse = attachComposerFluid(card, effects)
    attachComposerInput(card, input.current, pulse, life.signal)
    const field = attachThreadField(shell, depth, depth.querySelector('canvas'), port, effects)
    attachBubbleFoilInspect(rows, null, field, (row, event) => current.current.selectMessage(row.dataset.messageId, event?.shiftKey),
      () => current.current.closeMenu(), {
        ...effects, touchPreference: matchMedia('(hover: none)'), surfaceSelector: '.discussion-message-body',
        controlSelector: '.message-tools, .context-chips, .discussion-quotes blockquote, a, button, summary',
        openContextMenu: (row, event) => {
          const point = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null
          current.current.openMenu(row.dataset.messageId, row, point)
        },
      })
    wheel.current = attachSmoothWheelScroll(port, [rows], field.poke, () => current.current.first > 0, earlier, effects)
    port.scrollTop = reading.current.bottom ? port.scrollHeight : reading.current.top
    const resize = new ResizeObserver(() => { if (reading.current.bottom) port.scrollTop = port.scrollHeight })
    resize.observe(port)
    return () => {
      life.abort()
      field.disconnect()
      pulse?.disconnect()
      resize.disconnect()
      wheel.current = null
      restore.current = null
    }
  }, [active, earlier])
  useLayoutEffect(() => {
    restore.current = null
    reading.current.bottom = true
    setPage(null)
  }, [id])
  useLayoutEffect(() => {
    if (!active) setTopicPanel(null)
    setMenu(null)
    setDeletion(null)
    clearSelection()
    selectionSession.current = active ? {} : null
    return () => { selectionSession.current = null }
  }, [active, id, clearSelection])
  useLayoutEffect(() => {
    const existing = new Set(messages.map(message => message.id))
    if (!existing.has(anchor.current)) anchor.current = null
    setSelected(previous => {
      const remaining = [...previous].filter(key => existing.has(key))
      return remaining.length === previous.size ? previous : new Set(remaining)
    })
    setMenu(previous => previous && !existing.has(previous.id) ? null : previous)
  }, [messages])
  useLayoutEffect(() => {
    if (restore.current) { restore.current(); restore.current = null }
    else if (log.current && reading.current.bottom) log.current.scrollTop = log.current.scrollHeight
  }, [first, messages.at(-1)?.id, active, id])
  useLayoutEffect(() => {
    if (!active || !messageFocus || messageFocus.threadId !== id) return
    const index = messages.findIndex(message => message.id === messageFocus.id &&
      (messageFocus.revision === undefined || messageFocus.revision === message.contextRevision) &&
      (messageFocus.time === undefined || messageFocus.time === message.ts))
    if (index < 0) {
      setMessageFocus(null)
      onNotice(uiText('链接指向的讨论笔记已不存在。'))
      return
    }
    const port = log.current
    if (index < first) {
      reading.current.bottom = false
      setPage({ id, first: Math.max(0, index - Math.floor(historyPageSize(port) / 2)) })
      return
    }
    const row = list.current?.querySelector(`[data-message-id="${CSS.escape(messageFocus.id)}"]`)
    if (!row) return
    wheel.current?.cancel()
    const bounds = row.getBoundingClientRect()
    port.scrollTop += bounds.top - port.getBoundingClientRect().top - (port.clientHeight - bounds.height) / 2
    row.focus({ preventScroll: true })
    reading.current = { top: port.scrollTop, bottom: port.scrollHeight - port.clientHeight - port.scrollTop <= 3 }
    setMessageFocus(null)
  }, [active, first, id, messages, messageFocus, onNotice, setMessageFocus])
  useLayoutEffect(() => {
    const area = input.current
    if (!area || CSS.supports('field-sizing', 'content')) return
    area.style.height = '0px'
    area.style.height = area.scrollHeight + 'px'
  }, [draft.text, active])
  useLayoutEffect(() => {
    if (topicPanel) topicInput.current?.focus({ preventScroll: true })
  }, [topicPanel])
  useTransientDismiss(active && Boolean(topicPanel), target => topicPanel === 'create'
    ? topicForm.current?.contains(target) || topicCreateButton.current?.contains(target)
    : topicIndexPanel.current?.contains(target) || indexButton.current?.contains(target),
    () => topicPanel === 'create' ? dismissTopicForm() : setTopicPanel(null), { escapeFrom: () => false })
  useLayoutEffect(() => {
    cancelDelete.current?.focus({ preventScroll: true })
  }, [deletion?.ids])
  useLayoutEffect(() => {
    if (!menu || !menuRef.current || !log.current) return
    const element = menuRef.current, region = host.current, port = log.current
    const visualViewport = window.visualViewport
    const place = () => {
      const box = region.getBoundingClientRect(), thread = port.getBoundingClientRect()
      const left = thread.left + port.clientLeft, top = thread.top + port.clientTop
      const viewport = visualViewport ? {
        left: Math.max(left, visualViewport.offsetLeft), right: Math.min(left + port.clientWidth, visualViewport.offsetLeft + visualViewport.width),
        top: Math.max(top, visualViewport.offsetTop), bottom: Math.min(top + port.clientHeight, visualViewport.offsetTop + visualViewport.height),
      } : { left, right: left + port.clientWidth, top, bottom: top + port.clientHeight }
      const height = element.scrollHeight + element.offsetHeight - element.clientHeight
      const position = placeMessageMenu({ viewport, height, width: element.offsetWidth,
        anchor: menu.trigger.getBoundingClientRect(), point: menu.point })
      element.style.left = `${position.left - box.left - region.clientLeft}px`
      element.style.top = `${position.top - box.top - region.clientTop}px`
      element.style.setProperty('--discussion-menu-height', `${position.maxHeight}px`)
      element.style.setProperty('--discussion-menu-origin', `${position.originX}px ${position.side === 'above' ? 'bottom' : 'top'}`)
      element.dataset.side = position.side
    }
    place()
    element.querySelector('button')?.focus({ preventScroll: true })
    const life = new AbortController()
    document.addEventListener('pointerdown', event => {
      if (!element.contains(event.target) && !(menu.fromArc && menu.trigger.contains(event.target))) setMenu(null)
    }, { capture: true, signal: life.signal })
    visualViewport?.addEventListener('resize', place, { signal: life.signal })
    visualViewport?.addEventListener('scroll', place, { signal: life.signal })
    const resize = new ResizeObserver(place)
    resize.observe(port)
    resize.observe(element)
    return () => { life.abort(); resize.disconnect() }
  }, [menu])

  async function runAction(kind, action) {
    if (busy.current) return
    busy.current = kind
    setActiveAction(kind)
    try { await action() }
    finally {
      busy.current = null
      setActiveAction(null)
    }
  }
  async function submit(event) {
    event.preventDefault()
    const requestCodex = event.nativeEvent.submitter?.value === 'codex'
    if (!canSubmit || draft.text.length > limit || (requestCodex && (!hasText || !canRequestCodex))) return
    await runAction(requestCodex ? 'codex' : 'post', async () => {
      const refs = canonicalRefs([...(thread?.contextIds ?? []), ...draft.refs, ...draft.quotes.flatMap(quote => quote.contextIds)])
      const quoteMessageIds = draft.quotes.map(quote => quote.messageId)
      const clear = () => updateDraft(id, value => {
        const refs = value.refs.filter(key => !draft.refs.includes(key))
        const quotes = value.quotes.filter(quote => !quoteMessageIds.includes(quote.messageId))
        return refs.length || quotes.length ? { ...emptyDraft, refs, quotes } : null
      })
      let dispatch = draft.codex
      try {
        const newMessage = () => ({ id: crypto.randomUUID(), text: draft.text, contextIds: refs, ...(id ? { threadId: id } : {}),
          ...(quoteMessageIds.length && { quoteMessageIds }) })
        const requireQuoteSources = base => {
          if (base.id !== world.id) throw new Error(uiText('当前项目已切换。'))
          if (!draft.quotes.every(quote => isDiscussionCitationSource(quote, base.messages.find(row => row.id === quote.messageId)))) {
            throw new Error(uiText('引用的原笔记已删除，请移除这条引用后再保存。'))
          }
        }
        if (requestCodex) {
          if (!dispatch) {
            const message = newMessage()
            dispatch = { message, management: { type: 'enqueue', id: crypto.randomUUID(), capability: 'research',
              scopeId: view.scope, requestMessageId: message.id } }
            updateDraft(id, value => ({ ...value, codex: dispatch, error: '' }))
          }
          await session.mutate(base => {
            if (base.id === world.id && codexAccepted(base, dispatch)) return null
            requireQuoteSources(base)
            return dispatch
          })
        } else if (quoteMessageIds.length) {
          await session.mutate(base => { requireQuoteSources(base); return { message: newMessage() } })
        } else if (!await session.save(newMessage())) {
          throw new Error(session.read().error || uiText('笔记未保存，请重试。'))
        }
        clear()
      } catch (error) {
        if (requestCodex && dispatch) {
          await session.sync()
          const latest = session.read().world
          if (latest?.id === world.id && codexAccepted(latest, dispatch)) { clear(); return }
        }
        const fallback = requestCodex ? uiText('未确认 Codex 请求是否入队，草稿已保留。') : uiText('笔记未保存，请重试。')
        updateDraft(id, value => ({ ...value, error: error.message || fallback }))
      }
    })
  }
  async function retryWorker(task) {
    await runAction(retryAction(task), async () => {
      const nextId = crypto.randomUUID()
      const retryExists = base => base?.id === world.id && base.management?.tasks.some(row => row.discussion?.retryOf === task.id)
      try {
        await session.mutate(base => {
          if (base.id !== world.id) throw new Error(uiText('当前项目已切换。'))
          return retryExists(base) ? null : { management: { type: 'retryDiscussion', id: task.id, nextId } }
        })
        if (session.read().world?.id === world.id) onNotice(uiText('已将重试交给 Codex。'))
      } catch (error) {
        await session.sync()
        if (session.read().world?.id !== world.id) return
        onNotice(retryExists(session.read().world) ? uiText('这条讨论已有一次新的尝试。') : error.message || uiText('未能确认 Codex 重试。'))
      }
    })
  }
  function openTopicForm() {
    setNewTopic(previous => previous ?? { title: '', refs: canonicalRefs([...selectedObjects, ...draft.refs]), error: '' })
    setTopicPanel('create')
    closeMenu()
  }
  function dismissTopicForm(restoreFocus = false) {
    if (busy.current === 'create') return
    setTopicPanel(null)
    if (restoreFocus) topicCreateButton.current?.focus({ preventScroll: true })
  }
  async function createTopic(event) {
    event.preventDefault()
    if (!newTopic?.title.trim() || conflict) return
    await runAction('create', async () => {
      const key = crypto.randomUUID()
      try {
        if (!await session.save(undefined, { id: key, title: newTopic.title, contextIds: canonicalRefs(newTopic.refs) })) {
          throw new Error(session.read().error || uiText('主题未保存，请重试。'))
        }
        setNewTopic(null)
        chooseTopic(key)
      } catch (error) {
        setNewTopic(value => ({ ...value, error: error.message || uiText('主题未保存，请重试。') }))
      }
    })
  }
  function quote(messagesToQuote) {
    if (!messagesToQuote.length || busy.current === 'post' || busy.current === 'codex') return
    updateDraft(id, value => {
      const existing = new Set(value.quotes.map(quote => quote.messageId))
      const added = messagesToQuote.filter(message => !existing.has(message.id))
      if (!added.length) return value
      if (value.quotes.length + added.length > maxMessageQuotes) {
        return { ...value, error: uiText`一条笔记最多引用 ${maxMessageQuotes} 条笔记。` }
      }
      const quotes = [...value.quotes, ...added.map(message => ({ ...discussionCitation(message), contextIds: message.contextIds }))]
      return { ...value, quotes, error: '' }
    })
    closeMenu()
    input.current?.focus({ preventScroll: true })
  }
  async function copy(rows) {
    if (!rows.length) return
    const selection = selectionSession.current
    closeMenu(true)
    const text = rows.map(row => [...(row.citations ?? []).map(quote => quote.excerpt.split('\n')
      .map(line => '> ' + line).join('\n') + (quote.truncated ? '…' : '')), row.text].filter(Boolean).join('\n\n')).join('\n\n')
    try { await navigator.clipboard.writeText(text); onNotice(uiText('已复制笔记。')) }
    catch { if (selectionSession.current === selection) setSelectionError(uiText('剪贴板不可用，可选择正文进行复制。')) }
  }
  async function copyMessageLink(message) {
    closeMenu(true)
    const current = session.read().world
    const identity = message && { messageId: message.id, sourceRevision: message.contextRevision, sourceTime: message.ts }
    const live = identity && current?.id === world.id && current.messages.find(row => isDiscussionCitationSource(identity, row))
    const path = live && discussionMessagePath(world.id, live)
    if (!path) { onNotice(uiText('这条笔记当前无法定位。')); return }
    try {
      await navigator.clipboard.writeText(new URL(path, window.location.origin).href)
      onNotice(uiText('已复制此笔记的工作台链接。'))
    } catch { onNotice(uiText('无法访问剪贴板，请允许工作台复制后重试。')) }
  }
  async function copyHandoff({ messageIds, citations, restoreFocus = false }) {
    closeMenu(restoreFocus)
    const current = session.read()
    if (current.world?.id !== world.id || current.store !== store) {
      onNotice(uiText('当前项目或画布已切换，请重新复制讨论定位。'))
      return
    }
    let text
    try {
      text = discussionHandoff(current.world, { threadId: id, scopeId: current.scope,
        selection: store.getSelection(), messageIds, citations })
    } catch (error) { onNotice(error.message); return }
    try {
      await navigator.clipboard.writeText(text)
      onNotice(uiText('已复制讨论定位，可粘贴到已连接工作台的 ChatGPT。'))
    } catch { onNotice(uiText('无法访问剪贴板，请允许工作台复制后重试。')) }
  }
  async function captureEvidence(rows) {
    if (!rows.length || !onCaptureEvidence || busy.current) return
    const selection = selectionSession.current
    closeMenu(true)
    setSelectionError('')
    await runAction('capture-evidence', async () => {
      try { await onCaptureEvidence(rows.map(row => row.id)) }
      catch (error) {
        if (selectionSession.current === selection) setSelectionError(error.message || uiText('保存证据失败。'))
      }
    })
  }
  function askDelete(rows, trigger = menu?.trigger) {
    if (!rows.length || busy.current === 'delete') return
    closeMenu()
    setSelectionError('')
    setDeletion({ ids: rows.map(row => row.id), trigger, error: '' })
  }
  function dismissDelete() {
    deletion?.trigger?.focus({ preventScroll: true })
    setDeletion(null)
  }
  async function removeMessages() {
    if (!deletion) return
    const { ids } = deletion
    const selection = selectionSession.current
    await runAction('delete', async () => {
      try {
        await session.mutate(base => {
          if (base.id !== world.id) throw new Error(uiText('当前项目已切换。'))
          const present = new Set(base.messages.filter(message => (message.threadId ?? null) === id).map(message => message.id))
          const removeMessages = ids.filter(key => present.has(key))
          return removeMessages.length ? { removeMessages } : null
        })
        if (selectionSession.current === selection) {
          setSelected(previous => new Set([...previous].filter(key => !ids.includes(key))))
          if (ids.includes(anchor.current)) anchor.current = null
          setDeletion(null)
          log.current?.focus({ preventScroll: true })
        }
        onNotice(ids.length === 1 ? uiText('已删除笔记。') : uiText('已删除 ') + ids.length + uiText(' 条笔记。'))
      } catch (error) {
        if (selectionSession.current === selection) {
          setDeletion(previous => previous ? { ...previous, error: error.message || uiText('删除失败，请重试。') } : previous)
        }
      }
    })
  }
  function onEscape(event) {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    if (menu) closeMenu(true)
    else if (deletion && activeAction !== 'delete') dismissDelete()
    else if (topicPanel === 'create') dismissTopicForm(true)
    else if (topicPanel) { setTopicPanel(null); indexButton.current?.focus({ preventScroll: true }) }
    else if (selected.size) clearSelection()
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  if (!active) return null
  return <section className="conversation" aria-label={uiText("研究讨论")} ref={host} onKeyDown={onEscape}>
    <MessageArcLighting/>
    <div className="discussion-heading-region">
    <header className="discussion-heading">
      <div className="discussion-title">
        <h2>{title}</h2>
        <span>{thread?.contextIds.length ? uiText('对象主题') : uiText('项目主题')}</span>
      </div>
      <div className="discussion-toolbar">
        <SymbolAction name="nav" label={uiText("主题索引")} ref={indexButton} expanded={topicPanel === 'index'} aria-controls="discussion-topics"
          disabled={activeAction === 'create'}
          onClick={() => { closeMenu(); setTopicPanel(value => value === 'index' ? null : 'index') }}/>
        <SymbolAction name="plus" label={uiText("新建主题")} ref={topicCreateButton} expanded={topicPanel === 'create'} disabled={Boolean(activeAction)}
          aria-controls={topicPanel === 'create' ? 'discussion-new-topic' : undefined}
          onClick={() => topicPanel === 'create' ? dismissTopicForm() : openTopicForm()}/>
        <SymbolAction name="relation" label={uiText("复制讨论定位给 ChatGPT")}
          onClick={() => copyHandoff({ messageIds: selectedMessages.map(message => message.id), citations: draft.quotes })}/>
        {onClose && <SymbolAction name="close" label={uiText("关闭讨论")} onClick={onClose}/>}
      </div>
      {thread?.contextIds.length > 0 && <References ids={thread.contextIds} objects={objects} onLocate={locateObject} label={uiText("主题关联对象")}/>}
    </header>
    {topicPanel === 'index' && <TopicIndex {...{ topics, objects, filter, setFilter }} activeId={id} selection={canvasSelection}
      onChoose={chooseTopic} inputRef={topicInput} panelRef={topicIndexPanel}/>}
    {topicPanel === 'create' && <form id="discussion-new-topic" className="discussion-new-topic" aria-label={uiText("新建主题")}
      ref={topicForm} onSubmit={createTopic}>
      <div className="discussion-topic-entry">
        <input ref={topicInput} aria-label={uiText("主题名称")} placeholder={uiText("主题名称")} value={newTopic.title} maxLength={160} readOnly={activeAction === 'create'}
          onChange={event => setNewTopic(value => ({ ...value, title: event.target.value, error: '' }))}/>
        <SymbolAction type="submit" name="check" size={16} label={activeAction === 'create' ? uiText('正在创建主题') : uiText('创建主题')}
          disabled={Boolean(activeAction) || conflict || !newTopic.title.trim()}/>
        <SymbolAction name="close" size={15} label={uiText("关闭新建主题")} onClick={() => dismissTopicForm(true)}
          disabled={activeAction === 'create'}/>
      </div>
      <References ids={newTopic.refs} objects={objects} label={uiText("主题关联对象")}
        onRemove={key => setNewTopic(value => ({ ...value, refs: value.refs.filter(ref => ref !== key) }))} disabled={activeAction === 'create'}/>
      {newTopic.error && <p className="discussion-error" role="alert">{newTopic.error}</p>}
    </form>}
    </div>
    <div className="thread-shell">
      <div className="thread-depth" aria-hidden="true"><canvas className="thread-field"/></div>
      <div ref={log} className="thread-viewport" role="log" aria-label={title + uiText('笔记')} tabIndex={0} onScroll={event => {
        const port = event.currentTarget
        reading.current = { top: port.scrollTop, bottom: port.scrollHeight - port.clientHeight - port.scrollTop <= 3 }
        if (menu) {
          if (menuRef.current?.contains(document.activeElement)) port.focus({ preventScroll: true })
          closeMenu()
        }
        if (port.scrollTop < 32) earlier()
      }}>
        {!messages.length && <p className="chat-empty">{uiText("还没有笔记。")}</p>}
        {first > 0 && <button className="plain earlier" type="button" onClick={earlier}>{uiText("更早的笔记 ↑")}</button>}
        <div id="messages" ref={list} data-selecting={selectedMessages.length ? 'true' : undefined} data-context-menu={menu ? 'true' : undefined}>
          {messages.slice(first).map((message, index) => {
            const date = new Date(message.ts)
            const dayStart = !index || new Date(messages[first + index - 1].ts).toDateString() !== date.toDateString()
            const run = runs.get(message.id)
            const task = run?.task
            const progress = liveExecutionForTask(task, executions?.get(task?.id))
            const wait = task?.status === 'queued' ? discussionWorkerWait(world.management, task, nodes, workerListeners) : undefined
            const missingWorker = localWorker && task?.status === 'queued' && !matchingWorkers(world.management, task).length
            const retryable = message.sender === 'user' && retryableDiscussionTask(task) && (localWorker ||
              ['idle', 'busy'].includes(workerListenerReadiness(workerListeners, matchingWorkers(world.management, task), 'discussion')))
            return <Message key={message.id} message={message} date={dayStart ? date : null} selected={selected.has(message.id)}
              selecting={selectedMessages.length > 0}
              arcMenuOpen={Boolean(menu?.fromArc && menu.id === message.id)} objects={objects}
              run={run} wait={wait} progress={progress} messageIndex={messageIndex} onLocateMessage={locateMessage}
              onOpenWorker={onOpenWorker} onOpenWorkerResources={missingWorker ? onOpenWorkerResources : undefined}
              onRetryWorker={retryable ? retryWorker : undefined} retrying={retryable && activeAction === retryAction(task)}
              retryDisabled={Boolean(activeAction) || conflict} missingInputs={retryable && !taskInputsAvailable(task, nodes)}
              onLocate={locateObject} onMenu={openMenu} onSelect={selectMessage} onQuote={quote} onCopy={copy}/>
          })}
        </div>
      </div>
    </div>
    {selectedMessages.length > 0 && <div className="discussion-selection" role="group" aria-label={uiText("已选笔记操作")}>
      <span>{uiText("已选 ")}{selectedMessages.length}{uiText(" 条")}</span>
      <SymbolAction name="quote" label={uiText("引用已选")} size={16} onClick={() => quote(selectedMessages)}/>
      <SymbolAction name="copy" label={uiText("复制已选")} size={16} onClick={() => copy(selectedMessages)}/>
      {onCaptureEvidence && <SymbolAction name="note" label={uiText("保存已选为画布证据")} size={16}
        disabled={Boolean(activeAction)} onClick={() => captureEvidence(selectedMessages)}/>}
      <SymbolAction name="trash" label={uiText("删除已选")} size={16} onClick={event => askDelete(selectedMessages, event.currentTarget)}/>
      <SymbolAction name="close" label={uiText("取消选择")} size={16} onClick={() => { clearSelection(); log.current?.focus({ preventScroll: true }) }}/>
    </div>}
    {selectionError && <p className="discussion-error" role="alert">{selectionError}</p>}
    {deletion && <div className="discussion-confirm" role="group" aria-label={uiText("确认删除笔记")}>
      <span>{deletion.ids.length === 1 ? uiText('删除这条笔记？') : uiText('删除 ') + deletion.ids.length + uiText(' 条笔记？')}</span>
      <button type="button" className="quiet" ref={cancelDelete} disabled={activeAction === 'delete'} onClick={dismissDelete}>{uiText("取消")}</button>
      <button type="button" className="discussion-danger" disabled={Boolean(activeAction)} onClick={removeMessages}
        aria-label={uiText("确认删除笔记")}>{activeAction === 'delete' ? uiText('删除中') : uiText('删除')}</button>
      {deletion.error && <p className="discussion-error" role="alert">{deletion.error}</p>}
    </div>}
    <footer className="chat-footer">
      <form ref={form} className="composer-card" onSubmit={submit}>
        <canvas className="composer-fluid" hidden aria-hidden="true"/>
        <References ids={draft.refs} objects={objects} label={uiText("待保存引用")} disabled={sendingDraft}
          onRemove={key => updateDraft(id, value => ({ ...value, refs: value.refs.filter(ref => ref !== key) }))}/>
        <MessageQuotes citations={draft.quotes} messages={messageIndex} onLocate={locateMessage} disabled={sendingDraft}
          onRemove={key => updateDraft(id, value => ({ ...value, quotes: value.quotes.filter(quote => quote.messageId !== key), error: '' }))}/>
        <textarea id="input" ref={input} aria-label={uiText("讨论笔记")} placeholder={uiText("写一条笔记…")} rows={1} maxLength={limit}
          value={draft.text} readOnly={sendingDraft} onChange={event => updateDraft(id, value => ({ ...value, text: event.target.value, error: '' }))}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            if (canSubmit) event.currentTarget.form.requestSubmit(noteSubmit.current)
          }}/>
        {(draft.error || conflict || missingQuote) && <p className="discussion-error" role="alert">
          {draft.error || (conflict ? uiText('项目版本存在冲突，处理后可继续保存。') : uiText('请移除已删除的笔记引用后再保存。'))}
        </p>}
        <div className="composer-bar">
          {activeAction === 'post' && <small role="status">{uiText("正在保存…")}</small>}
          {codexHint && <div className="discussion-codex-hint">
            <small id="discussion-codex-readiness">{codexHint}</small>
            {!discussionWorkers.length && onOpenWorkerResources &&
              <button type="button" className="quiet" onClick={onOpenWorkerResources}>{uiText("打开执行资源")}</button>}
          </div>}
          <div className="discussion-submit-actions">
            {canRequestCodex && <button type="submit" value="codex" className="discussion-codex-submit" disabled={!canSubmit || !hasText}
              aria-label={activeAction === 'codex' ? uiText('正在提交给 Codex') : uiText('让 Codex 执行这条笔记')}
              title={uiText("让 Codex 执行这条笔记")}
              aria-describedby={codexHint ? 'discussion-codex-readiness' : undefined}>
              {activeAction === 'codex' ? uiText('提交中…') : 'Codex'}
            </button>}
            <button ref={noteSubmit} type="submit" className="discussion-note-submit"
              aria-label={uiText("保存讨论笔记")} title={uiText("保存讨论笔记（Enter）")} aria-keyshortcuts="Enter" disabled={!canSubmit}>
              <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7"
                strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 19V5.5M6 11.5l6-6 6 6"/>
              </svg>
            </button>
          </div>
        </div>
      </form>
    </footer>
    {menuMessages.length > 0 && <MessageMenu menu={menu} menuRef={menuRef} count={menuMessages.length} selected={selected.has(menu.id)}
      onClose={() => closeMenu()} onSelect={() => { selectMessage(menu.id); closeMenu('message') }} onCopy={() => copy(menuMessages)}
      onCopyLink={() => copyMessageLink(messageIndex.get(menu.id))}
      onCopyHandoff={() => copyHandoff({ messageIds: menuMessages.map(message => message.id), restoreFocus: true })}
      onQuote={() => quote(menuMessages)} onCaptureEvidence={onCaptureEvidence && (() => captureEvidence(menuMessages))}
      onDelete={() => askDelete(menuMessages)}/>}
  </section>
}
