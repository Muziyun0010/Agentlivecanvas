import { uiText, uiLocale } from './i18n.mjs'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { exportViewport } from '@canvas-harness/core'
import { Glyph } from './Glyph.jsx'
import { WorkspaceChanges, WorkspaceImpact, WorkspacePane } from './WorkspacePane.jsx'
import { taskBasisChange } from './management.mjs'
import { resolveObject } from './project.mjs'
import { projectUrl } from './session.mjs'
import { localMcpConnection } from './local-mcp.mjs'
import { ResearchContent } from './ResearchContent.jsx'
import { webUrl } from './research-markdown.mjs'
import { sameIr } from './project-semantics.mjs'
import { bindingKey, codeKey } from './worker-writeback.mjs'
import { Experiment, ExperimentRun } from './Experiment.jsx'
import { formatExperimentValue } from './experiment.mjs'
import { sweepEvidenceSources } from './experiment-sweep-conditions.mjs'
import { ProposalStructure } from './ProposalStructure.jsx'
import { ProposalRenewal } from './ProposalRenewal.jsx'
import { assertViewportSnapshot, captureViewportSnapshot } from './workspace-view.mjs'
import { validViewportSize } from './canvas-projection.mjs'
import { canvasActivity, presenceInteractionKey } from './collaboration-activity.mjs'
import { proposalsForSelection } from './proposal-targets.mjs'
import './collaboration.css'
import { titleOf, activityLabels } from './ui-labels.mjs'

const participantId = crypto.randomUUID()
let presenceSequence = 0
const empty = { participants: [], proposals: [], proposalReceipts: [] }
const actorNames = { user: uiText('研究者'), agent: 'AI', gpt: 'ChatGPT', codex: 'Codex' }
const viewStatuses = { idle: uiText('浏览'), panning: uiText('正在移动视角'), zooming: uiText('正在缩放视角'), marqueeing: uiText('正在框选') }
const canvasHost = () => document.querySelector('.viewport [data-canvas-host]')
export const executionPhases = { starting: uiText('启动执行端'), working: uiText('处理任务'), command: uiText('运行命令'), files: uiText('处理文件'), tool: uiText('调用工具'), reply: uiText('生成回复') }

export function liveExecutionForTask(task, receipt) {
  return task?.status === 'running' && receipt?.taskId === task.id && receipt.basisRevision === task.basisRevision ? receipt : null
}

function activeExecutions(participants) {
  const executions = new Map()
  for (const peer of participants) {
    const receipt = peer.actor === 'codex' && peer.execution
    if (!receipt) continue
    const previous = executions.get(receipt.taskId)
    if (!previous || receipt.basisRevision > previous.basisRevision ||
      receipt.basisRevision === previous.basisRevision && receipt.sequence > previous.sequence) {
      executions.set(receipt.taskId, receipt)
    }
  }
  return executions
}

export async function workspaceRequest(url, data, options) {
  const res = await fetch(url, data === undefined ? options : { ...options, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  let result
  try { result = await res.json() } catch { throw Error(uiText('本机工作台服务尚未提供此接口。')) }
  if (!res.ok) throw Object.assign(Error(result?.error ?? uiText('本机工作台请求失败。')), { status: res.status, details: result })
  return result
}

export function useCollaboration(session, view) {
  const [state, setState] = useState(empty)
  const [connected, setConnected] = useState(false)
  const room = useRef(null)
  const pageAway = useRef(false)
  const { store, projectId } = view
  const refresh = useCallback(() => room.current?.projectId === projectId ? room.current.refresh() : undefined, [projectId])
  const hasStore = Boolean(store)
  useEffect(() => {
    if (!hasStore) return
    setConnected(false)
    setState(empty)
    const events = new EventSource(projectUrl('/api/collaboration/events',projectId))
    let pending, trailing
    let disposed = false
    let left = false

    function readSnapshot() {
      pending = workspaceRequest(projectUrl('/api/collaboration',projectId)).then(snapshot => {
        if (disposed || session.read().projectId !== projectId) return
        setState({ ...snapshot, projectId })
      }).catch(() => { /* The next stream event can refresh the snapshot again. */ })
        .finally(() => { pending = undefined })
      return pending
    }

    function refresh() {
      if (disposed) return
      if (trailing) return trailing
      if (!pending) return readSnapshot()
      trailing = pending.then(() => {
        trailing = undefined
        if (!disposed) return readSnapshot()
      })
      return trailing
    }

    function leave() {
      if (left) return
      left = true
      void workspaceRequest(projectUrl('/api/collaboration/presence', projectId),
        { id: participantId, actor: 'user', action: 'leave', sequence: ++presenceSequence }, { keepalive: true }).catch(() => {})
    }
    function pageHide() {
      pageAway.current = true
      currentRoom.visit += 1
      leave()
    }
    function pageShow() { pageAway.current = false; left = false }

    const currentRoom = { projectId, refresh, visit: 0, presenceTail: Promise.resolve() }
    room.current = currentRoom
    events.onopen = () => { if (!disposed) { setConnected(true); void refresh() } }
    events.onerror = () => { if (!disposed) setConnected(false) }
    events.addEventListener('project', () => { if (!disposed) { void session.sync(); void refresh() } })
    events.addEventListener('collaboration', refresh)
    window.addEventListener('pagehide', pageHide)
    window.addEventListener('pageshow', pageShow)
    return () => {
      disposed = true
      window.removeEventListener('pagehide', pageHide)
      window.removeEventListener('pageshow', pageShow)
      leave()
      room.current = null
      events.close()
    }
  }, [session, projectId, hasStore])

  const publish = useCallback(async (screenshot, engaged = false) => {
    const currentRoom = room.current
    const explicit = screenshot !== undefined
    function unavailable() {
      if (explicit) throw Error(uiText('协作视图已切换，请在当前画布重试。'))
    }
    if (!store || currentRoom?.projectId !== projectId || pageAway.current) return unavailable()
    const visit = currentRoom.visit
    const update = currentRoom.presenceTail.catch(() => {}).then(() => {
      const current = session.read()
      if (room.current !== currentRoom || currentRoom.visit !== visit || current.store !== store) return unavailable()
      if (screenshot) assertViewportSnapshot(session, store, screenshot)
      const foreground = !document.hidden && document.hasFocus()
      const interaction = store.getInteractionState()
      const bounds = canvasHost()?.getBoundingClientRect()
      const viewport = validViewportSize(bounds) ? { width: bounds.width, height: bounds.height } : undefined
      return workspaceRequest(projectUrl('/api/collaboration/presence', projectId), {
        id: participantId, actor: 'user', scope: current.scope, selection: store.getSelection().slice(0, 200),
        camera: store.getCamera(), viewport, status: foreground ? interaction.mode : 'idle', activity: foreground ? canvasActivity(interaction) : null, screenshot,
        foreground, engaged: foreground && engaged, sequence: ++presenceSequence,
      }, { signal: AbortSignal.timeout(5000) })
    })
    currentRoom.presenceTail = update
    await update
    if (explicit) await refresh()
  }, [session, store, projectId, refresh])

  useEffect(() => {
    if (!store || !connected) return
    let timer
    let pending = false
    let again = false
    let engaged = false
    let disposed = false
    async function send() {
      if (disposed || pageAway.current) return
      if (pending) { again = true; return }
      pending = true
      const wasEngaged = engaged
      engaged = false
      try { await publish(undefined, wasEngaged) } catch { /* EventSource reconnects on transport failure. */ }
      finally {
        pending = false
        if (again && !disposed) { again = false; void send() }
      }
    }
    function schedule() {
      if (timer || document.hidden) return
      timer = setTimeout(() => { timer = undefined; void send() }, 180)
    }
    function attentionChanged() {
      if (!document.hidden && document.hasFocus()) engaged = true
      void send()
    }
    function interact(event) {
      if (!event.isTrusted || document.hidden || !document.hasFocus()) return
      engaged = true
      schedule()
    }
    void send()
    const stopCamera = store.subscribe('camera', schedule)
    const stopSelection = store.subscribe('selection', schedule)
    const host = canvasHost()
    const observeSize = host ? new ResizeObserver(schedule) : null
    observeSize?.observe(host)
    let interactionKey = presenceInteractionKey(store.getInteractionState())
    const stopInteraction = store.subscribe('interaction', interaction => {
      const next = presenceInteractionKey(interaction)
      if (next === interactionKey) return
      interactionKey = next
      schedule()
    })
    const heartbeat = setInterval(() => { if (!document.hidden) void send() }, 8500)
    document.addEventListener('visibilitychange', attentionChanged)
    window.addEventListener('focus', attentionChanged)
    window.addEventListener('blur', attentionChanged)
    window.addEventListener('pageshow', attentionChanged)
    window.addEventListener('pointerdown', interact, true)
    window.addEventListener('keydown', interact, true)
    return () => {
      disposed = true
      clearInterval(heartbeat)
      clearTimeout(timer)
      observeSize?.disconnect()
      stopCamera(); stopSelection(); stopInteraction()
      document.removeEventListener('visibilitychange', attentionChanged)
      window.removeEventListener('focus', attentionChanged)
      window.removeEventListener('blur', attentionChanged)
      window.removeEventListener('pageshow', attentionChanged)
      window.removeEventListener('pointerdown', interact, true)
      window.removeEventListener('keydown', interact, true)
    }
  }, [store, publish, connected])

  async function shareViewport() {
    if (!await session.save() || session.hasUnsaved()) throw Error(uiText('请先保存当前画布。'))
    const viewport = document.querySelector('.viewport')
    if (!viewport) throw Error(uiText('画布当前不可见。'))
    const host = canvasHost() ?? viewport
    const backgroundColor = getComputedStyle(viewport).backgroundColor
    const screenshot = await captureViewportSnapshot(session, store, host.getBoundingClientRect(), async (area, scale) => {
      const blob = await exportViewport(store, area, { scale, backgroundColor })
      return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1])
        reader.onerror = () => reject(reader.error ?? Error(uiText('无法读取画布截图。')))
        reader.readAsDataURL(blob)
      })
    })
    await publish(screenshot)
  }

  const snapshot = state.projectId === projectId ? state : empty
  const participants = snapshot.participants.filter(row => row.id !== participantId)
  return { ...snapshot, self: snapshot.participants.find(row => row.id === participantId),
    participants, connected, refresh, executions: activeExecutions(connected ? participants : []),
    workerListeners: connected ? snapshot.workerListeners : undefined,
    executionPool: connected ? snapshot.executionPool : undefined,
    shareViewport, revokeViewport: () => publish(null) }
}

const proposalUrl = (projectId, id, suffix = '') => projectUrl(`/api/collaboration/proposals/${encodeURIComponent(id)}${suffix}`,projectId)

const receiptLabels = { applied: uiText('已采纳'), dismissed: uiText('已关闭') }
const isReceipt = review => Boolean(review && Object.hasOwn(receiptLabels, review.status))
const receiptKey = row => JSON.stringify([row.id, row.reviewId ?? row.createdAt ?? row.basedOnRevision])

function proposalReviewPath(projectId, { id, reviewId }) {
  const query = new URLSearchParams({ projectId, proposal: id })
  if (reviewId) query.set('reviewId', reviewId)
  return '/?' + query
}

async function proposalStatus(projectId, id, reviewId, signal) {
  const suffix = reviewId ? '/status?' + new URLSearchParams({ reviewId }) : '/status'
  const status = await workspaceRequest(proposalUrl(projectId, id, suffix), undefined, { signal })
  if (status.id !== id || (reviewId && status.reviewId !== reviewId)) throw Error(uiText('无法确认此提案的处理记录。'))
  return status
}

export async function readProposalReview(projectId, id, reviewId, signal) {
  try {
    const detail = await workspaceRequest(proposalUrl(projectId, id), undefined, { signal })
    if (!reviewId || detail.reviewId === reviewId) return detail
  } catch (error) {
    if (error.status !== 404) throw error
  }
  const status = await proposalStatus(projectId, id, reviewId, signal)
  if (isReceipt(status)) return status
  throw Error(uiText('此审阅版本已变化，请从待审提案中重新打开。'))
}

function ReceiptBasis({ row }) {
  return <>{actorNames[row.actor] ?? row.actor}{uiText(" · 依据 r")}{row.basedOnRevision}
    {Number.isSafeInteger(row.resolvedRevision) && uiText` · 处理于 r${row.resolvedRevision}`}</>
}

function ReceiptDate({ row }) {
  if (!row.resolvedAt || !Number.isFinite(Date.parse(row.resolvedAt))) return null
  return <time dateTime={row.resolvedAt}>{new Date(row.resolvedAt).toLocaleString(uiLocale)}</time>
}

function receiptEvidenceAvailable(node, evidence) {
  if (!node || !evidence) return false
  if (!evidence.trials) return node.experimentRun?.recordedAt === evidence.recordedAt
  const sources = sweepEvidenceSources(node)?.slice(1)
  return sources?.length === evidence.trials.length && sources.every(({ objectId, experimentReference }, index) =>
    objectId === evidence.trials[index].id && experimentReference.recordedAt === evidence.trials[index].recordedAt)
}

export function ProposalReceipt({ row, projectId, heading, onClose, onOpenWorker, onLocateEvidence }) {
  const evidence = row.status === 'applied' && row.experimentEvidence
  return <section className="proposal-receipt pane-section" aria-label={uiText("提案处理记录")}>
    <h3 ref={heading} tabIndex={-1} data-status={row.status}>{row.resolution==='already-reflected'?uiText('已由现有内容覆盖'):receiptLabels[row.status]}{row.subject && ` · ${row.subject}`}</h3>
    <p><ReceiptBasis row={row}/> <ReceiptDate row={row}/></p>
    <p>{uiText("提案 ID ")}<code>{row.id}</code></p>
    <div className="pane-actions">
      {evidence && onLocateEvidence && <button className="pane-command" type="button"
        onClick={() => onLocateEvidence(evidence.id)}>{evidence.trials ? uiText('定位扫描汇总') : uiText('定位实验证据')}</button>}
      {row.taskId && onOpenWorker && <button className="pane-command" type="button" onClick={() => onOpenWorker(row.taskId)}>{uiText("查看任务")}</button>}
      <a className="pane-command" href={proposalReviewPath(projectId, row)} target="_blank" rel="noopener">{uiText("提案记录链接")}</a>
      <button className="pane-command" type="button" data-tone="muted" onClick={onClose}>{uiText("收起记录")}</button>
    </div>
  </section>
}

function ProposalReceipts({ projectId, recent, total, selected, disabled, summary, onOpen }) {
  const [page, setPage] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef(null)
  useEffect(() => () => request.current?.abort(), [])
  const head = JSON.stringify([total, recent[0] && receiptKey(recent[0])])
  const receipts = [...new Map([...recent, ...(page?.items ?? [])].map(row => [receiptKey(row), row])).values()]
  const count = Math.max(total ?? 0, page?.total ?? 0)
  const offset = page?.head === head ? page.nextOffset : 0

  async function load() {
    if (request.current || offset === null) return
    const job = new AbortController()
    request.current = job
    setBusy(true)
    setError('')
    try {
      const query = new URLSearchParams({ offset, limit: 12 })
      const more = await workspaceRequest(projectUrl('/api/collaboration/proposal-receipts?' + query, projectId),
        undefined, { signal: job.signal })
      if (!job.signal.aborted) setPage(previous => ({
        ...more, head,
        items: [...new Map((previous?.head === head ? [...previous.items, ...more.items] :
          [...more.items, ...(previous?.items ?? [])]).map(row => [receiptKey(row), row])).values()],
      }))
    } catch (failure) {
      if (!job.signal.aborted) setError(failure.message)
    } finally {
      if (!job.signal.aborted) setBusy(false)
      if (request.current === job) request.current = null
    }
  }

  return <details className="pane-fold collaboration-fold proposal-receipts">
    <summary ref={summary}>{uiText("已处理提案 ")}{Number.isSafeInteger(total) && <small>{count}</small>}</summary>
    {!receipts.length && <p className="inspect-hint">{Number.isSafeInteger(total) ? uiText('暂无已处理提案') : uiText('暂未读到提案记录。')}</p>}
    {receipts.length > 0 && <ul className="inspect-list">{receipts.map(row => {
      const key = receiptKey(row)
      return <li key={key}>
        <a className="inspect-item" href={proposalReviewPath(projectId, row)} aria-current={selected === key ? 'true' : undefined}
          aria-disabled={disabled || undefined} onClick={event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            if (!disabled) onOpen(row)
          }}>
          <span className="inspect-item-text">
            <strong data-status={row.status}>{row.resolution==='already-reflected'?uiText('已由现有内容覆盖'):receiptLabels[row.status]} · {row.subject || row.id}</strong>
            <small><ReceiptBasis row={row}/> <ReceiptDate row={row}/>{row.subject && <> · <code>{row.id}</code></>}</small>
          </span>
        </a>
      </li>
    })}</ul>}
    {error && <p role="alert" className="pane-alert">{error}</p>}
    {offset !== null && count > receipts.length &&
      <button className="pane-command" type="button" disabled={disabled || busy} onClick={load}>
        {busy ? uiText('正在读取…') : uiText('查看更早提案')}
      </button>}
  </details>
}

function readProposalStructure(projectId, proposalId, subject, signal) {
  const query = new URLSearchParams({ collection: subject.collection, subjectId: subject.id })
  const route = `/api/collaboration/proposals/${encodeURIComponent(proposalId)}/structure?${query}`
  return workspaceRequest(projectUrl(route, projectId), undefined, { signal })
}

const bindingFields = { ecosystem: uiText('依赖生态'), package: uiText('依赖名称'), repository: uiText('使用仓库'), version: uiText('核验版本'),
  symbol: uiText('API 符号'), signature: uiText('调用签名'), import: uiText('导入方式'), conditions: uiText('使用条件'), configuration: uiText('必要配置'),
  caveats: uiText('兼容性说明'), verification: uiText('核验状态'), provenance: uiText('核验依据'), evidence: uiText('核验证据') }
const mappingFields = { repository: uiText('仓库'), revision: uiText('文件版本'), path: uiText('文件路径'), symbol: uiText('代码符号'), startLine: uiText('起始行'),
  endLine: uiText('结束行'), kind: uiText('文件类型'), observed: uiText('仓库观察依据') }
function writebackRows(before = [], after = [], key) {
  const previous = new Map(before.map(row => [key(row), row]))
  return after.map(row => ({ before: previous.get(key(row)), after: row }))
}

function WritebackSource({ value, nodes, pendingEvidence, locate }) {
  const url = webUrl(value.url)
  const id = value.objectId ?? value.observationId
  const object = id && resolveObject(nodes.get(id), nodes)
  const pending = id && pendingEvidence.get(id)
  return <div className="worker-writeback-source">
    {url && <a className="pane-command" href={url} target="_blank" rel="noopener noreferrer">{url}</a>}
    {object ? <button className="pane-command" type="button" onClick={()=>locate(id)}>{titleOf(object)}</button>
      : id && <span>{pending ? uiText('拟新增证据 · ') + pending.title : id}</span>}
    {value.sourceId && <span>{uiText("引用 ")}{value.sourceId}</span>}
    {value.at && <time dateTime={value.at}>{new Date(value.at).toLocaleString(uiLocale)}</time>}
  </div>
}

function WritebackValue({ field, value, ...context }) {
  if (value === undefined) return '—'
  if (field === 'evidence' || field === 'observed') return <WritebackSource value={value} {...context}/>
  if (field === 'verification') return value === 'verified' ? uiText('已验证') : uiText('未核验')
  if (field === 'kind') return value === 'document' ? uiText('文档') : uiText('代码')
  if (field === 'ecosystem') return value === 'nuget' ? 'NuGet' : 'npm'
  return String(value)
}

function WritebackIrRows({ label, rows, fields, title, context }) {
  if (!rows.length) return null
  return <div className="worker-writeback-rows"><h4>{label}</h4>
    {rows.map(({ before, after }, index) => <details className="pane-fold" key={index}>
      <summary>{title(after ?? before)} <small>{before ? after ? uiText('修改') : uiText('移除') : uiText('新增')}</small></summary>
      <dl>{Object.entries(fields).filter(([field]) => !sameIr(before?.[field], after?.[field]))
        .map(([field, name]) => <div key={field}>
          <dt>{name}</dt>
          {before?.[field] !== undefined && <dd data-side="before"><span>{uiText("原值")}</span><WritebackValue field={field} value={before[field]} {...context}/></dd>}
          {after?.[field] !== undefined && <dd data-side="after"><span>{uiText("拟改为")}</span><WritebackValue field={field} value={after[field]} {...context}/></dd>}
        </div>)}</dl>
    </details>)}
  </div>
}

export function WorkerWritebackPreview({ result, nodes, locate }) {
  const evidence = result.evidence ?? []
  const pendingEvidence = new Map(evidence.map(row => [row.id, row]))
  const context = { nodes, pendingEvidence, locate }
  return <section className="worker-writeback-preview" aria-label={uiText("拟议写回")}>
    <p className="inspect-hint">{uiText("任务依据 r")}{result.basisRevision}</p>
    {evidence.length > 0 && <section aria-label={uiText("拟新增证据")}>
      <h4>{uiText("拟新增证据")}</h4>
      {evidence.map(row => <details className="pane-fold" key={row.id}>
        <summary>{row.title}</summary>
        <ResearchContent text={row.text} format="markdown" preview/>
        {row.url && <WritebackSource value={{ url: row.url }} {...context}/>}
        {row.contextIds?.length > 0 && <div className="pane-actions" aria-label={uiText("证据相关对象")}>
          {row.contextIds.map(id => <WritebackSource key={id} value={{ objectId: id }} {...context}/>)}
        </div>}
      </details>)}
    </section>}
    {result.ir?.length > 0 && <section aria-label={uiText("拟修改的 IR")}>
      <h4>{uiText("拟修改的 IR")}</h4>
      {result.ir.map(row => <div key={row.objectId} className="worker-writeback-ir">
        {nodes.has(row.objectId) ? <button type="button" className="pane-command" onClick={() => locate(row.objectId)}>
          <Glyph name="locate" size={13}/>{row.title}</button> : <strong>{row.title}</strong>}
        <WritebackIrRows label={uiText("SDK 绑定")} rows={writebackRows(row.before?.bindings, row.after?.bindings, bindingKey)} fields={bindingFields}
          title={row=>`${row.package} · ${row.symbol}`} context={context}/>
        <WritebackIrRows label={uiText("文件映射")} rows={writebackRows(row.before?.code, row.after?.code, codeKey)} fields={mappingFields}
          title={row=>row.path + (row.symbol ? ` · ${row.symbol}` : '')} context={context}/>
      </div>)}
    </section>}
  </section>
}

const experimentActions = { added: uiText('新增'), updated: uiText('修改'), removed: uiText('移除') }

function ExperimentProposalFold({ label, children }) {
  const [open, setOpen] = useState(false)
  return <details className="pane-fold proposal-experiment-fold" onToggle={event => {
    if (event.target === event.currentTarget) setOpen(event.currentTarget.open)
  }}>
    <summary>{label}</summary>
    {open && children}
  </details>
}

function ExperimentProposalDefinition({ label, definition, trialLabel }) {
  const parameters = definition.parameters ?? []
  const actions = definition.actions ?? []
  const outputs = definition.outputs ?? []
  return <div className="proposal-experiment-definition">
    <p><strong>{label}</strong><small>{uiText("定义 v")}{definition.version}</small></p>
    {definition.name && <p>{definition.name}</p>}
    {definition.instructions && <p className="proposal-experiment-instructions">{definition.instructions}</p>}
    {(parameters.length > 0 || actions.length > 0 || outputs.length > 0) && <dl>
      {parameters.length > 0 && <div><dt>{uiText("默认参数")}</dt><dd>{parameters.map(item => `${item.label} ${formatExperimentValue(item.default)}`).join(' · ')}</dd></div>}
      {actions.length > 0 && <div><dt>{uiText("动作")}</dt><dd>{actions.map(item => item.label).join(' · ')}</dd></div>}
      {outputs.length > 0 && <div><dt>{uiText("输出")}</dt><dd>{outputs.map(item => item.unit ? `${item.label}（${item.unit}）` : item.label).join(' · ')}</dd></div>}
    </dl>}
    {definition.definition && <ExperimentProposalFold label={trialLabel}>
      <p className="inspect-hint">{uiText("试跑参数只在此处生效。")}</p>
      <Experiment definition={definition.definition}/>
    </ExperimentProposalFold>}
  </div>
}

export function ExperimentProposalPreview({ changes, total = changes?.length ?? 0, nodes, locate }) {
  if (!total) return null
  return <section className="proposal-experiments" aria-label={uiText("实验改动")}>
    <h4>{uiText("实验改动 ")}<small>{total}</small></h4>
    {(changes ?? []).map(change => {
      const scope = change.scopeId && resolveObject(nodes.get(change.scopeId), nodes)
      const source = change.sourceId && resolveObject(nodes.get(change.sourceId), nodes)
      return <ExperimentProposalFold key={change.id} label={<>
        <strong>{change.title}</strong><small>{experimentActions[change.action]}</small>
      </>}>
        <div className="proposal-experiment-place">
          {change.scopeId === null && <small>{uiText("根画布")}</small>}
          {scope && <small>{titleOf(scope)}</small>}
          {nodes.has(change.id) && locate && <button type="button" className="pane-command" onClick={() => locate(change.id)}>
            <Glyph name="locate" size={13}/>{uiText("查看画布对象")}</button>}
        </div>
        {change.before && <ExperimentProposalDefinition label={uiText("原定义")} definition={change.before} trialLabel={uiText("试运行原定义")}/>}
        {change.after && <ExperimentProposalDefinition label={uiText("拟议定义")} definition={change.after} trialLabel={uiText("试运行拟议定义")}/>}
        {change.run && <ExperimentProposalFold label={uiText("查看已记录的实验结果")}>
          {source && locate && <button type="button" className="pane-command" onClick={() => locate(change.sourceId)}>
            <Glyph name="locate" size={13}/>{uiText("定位来源实验 · ")}{titleOf(source)}
          </button>}
          <ExperimentRun run={change.run}/>
        </ExperimentProposalFold>}
      </ExperimentProposalFold>
    })}
    {total > (changes?.length ?? 0) && <p className="inspect-hint">{uiText("此处可查阅 ")}{changes?.length ?? 0}{uiText(" 个实验的定义和运行记录，完整对象变动见下方。")}</p>}
  </section>
}

function AiConnection({ projectId, onNotice }) {
  const connection = localMcpConnection(globalThis.window?.location?.origin, projectId)
  const addressField = useRef(null)

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(connection.url)
      onNotice?.(uiText('已复制当前项目的 MCP 地址。'))
    } catch {
      addressField.current?.focus()
      addressField.current?.select()
      onNotice?.(uiText('已选中文本，可手动复制。'))
    }
  }

  return <details className="pane-fold collaboration-fold ai-connection">
    <summary>{uiText("MCP 连接")}</summary>
    <div className="ai-connection-content">
      {connection ? <>
        <label className="ai-connection-field">{uiText("当前项目的本机 MCP 地址")}<input ref={addressField} className="pane-field" readOnly value={connection.url}
            onFocus={event => event.target.select()}/>
        </label>
        <button className="pane-command" type="button" onClick={() => void copyAddress()}>{uiText("复制地址")}</button>
      </> : <p className="inspect-hint">{uiText("请在本机工作台查看此项目的 MCP 地址。")}</p>}
    </div>
  </details>
}

const groupSize = 5

function LiveParticipants({ participants, connected, tasks, nodes, relations, title, follow, setFollow, locate, onOpenWorker }) {
  const [limit, setLimit] = useState(groupSize)
  const rows = participants.map(peer => {
    const task = tasks.get(peer.execution?.taskId)
    const receipt = connected && peer.actor === 'codex' && liveExecutionForTask(task, peer.execution)
    return { peer, task, receipt }
  }).sort((left, right) => Number(right.peer.id === follow) - Number(left.peer.id === follow) ||
    Number(left.peer.online === false) - Number(right.peer.online === false) || left.peer.id.localeCompare(right.peer.id))
  const running = rows.filter(row => row.receipt).length
  const shared = rows.filter(row => row.peer.online === false).length
  const followed = rows.find(row => row.peer.id === follow)?.peer
  return <details className="pane-fold collaboration-fold">
    <summary>{uiText("实时参与者 ")}<small>{connected ? rows.length - shared : uiText('连接中')}{connected && shared ? uiText` · ${shared} 个已分享视角` : ''}{running ? uiText` · ${running} 项执行` : ''}</small>
      {followed && <small className="collaboration-following" title={followed.name || actorNames[followed.actor]}>{uiText(" · 跟随 ")}{followed.name || actorNames[followed.actor]}</small>}
    </summary>
    {!rows.length && <p className="inspect-hint">{connected ? uiText('暂无其他参与者。') : uiText('正在读取参与者…')}</p>}
    <ul className="inspect-list collaboration-peers">{rows.slice(0, limit).map(({ peer, task, receipt }) => {
      const name = peer.name || actorNames[peer.actor] || peer.actor
      const activity = connected && peer.online !== false && peer.activity
      const label = activity && activityLabels[activity.kind]
      const status = peer.online === false ? uiText('暂时不在线 · 上次分享的视角') : receipt ? executionPhases[receipt.phase] :
        label || (!peer.execution && (viewStatuses[peer.status] || peer.status))
      const scopeAndStatus = `${peer.scope ? title(peer.scope) : uiText('根空间')} · ${status || uiText('在线')}`
      const canFollow = peer.camera && (peer.scope === null || nodes.has(peer.scope))
      const active = activity ? new Set(activity.ids) : new Set()
      const objects = [...new Set([...active, ...peer.selection])].filter(id => nodes.has(id)).slice(0, 4)
      const links = [...active].map(id => relations.get(id)).filter(Boolean).slice(0, 2)
      return <li key={peer.id}>
        <div className="inspect-item">
          <div className="inspect-item-text">
            <strong title={name}>{name}</strong>
            <small title={scopeAndStatus}>{scopeAndStatus}</small>
            {receipt && label && <small>{label}</small>}
            {links.map(link => <small className="collaboration-activity" key={link.id}>
              {link.label || `${title(link.from)} ↔ ${title(link.to)}`}
            </small>)}
            {receipt && <small title={task.title}>{task.title}{taskBasisChange(task) && uiText(' · 依据已变化')}</small>}
          </div>
          {canFollow && <button className="pane-command" type="button" aria-pressed={follow === peer.id}
            onClick={() => setFollow(follow === peer.id ? null : peer.id)}>{follow === peer.id ? uiText('停止跟随') : uiText('跟随视角')}</button>}
        </div>
        {(objects.length > 0 || receipt && onOpenWorker) && <div className="pane-actions">
          {objects.map(id => <button className={active.has(id) ? 'pane-command collaboration-activity' : 'pane-command'}
            type="button" key={id} onClick={() => locate(id)} title={active.has(id) ? `${label} · ${title(id)}` : title(id)}>
            <Glyph name="locate" size={13}/><span>{title(id)}</span>
          </button>)}
          {receipt && onOpenWorker && <button className="pane-command" type="button" onClick={() => onOpenWorker(task.id)}>{uiText("查看任务")}</button>}
        </div>}
      </li>
    })}</ul>
    {rows.length > limit && <button className="pane-command" type="button" onClick={() => setLimit(limit + groupSize)}>{uiText("再显示 ")}{Math.min(groupSize, rows.length - limit)}{uiText(" 位参与者")}</button>}
  </details>
}

export function CollaborationPanel({ collaboration, view, session, follow, setFollow, onNotice, locate, onClose, onOpenWorker,
  proposalId, proposalReviewId, proposalFocus, onShowAllProposals }) {
  const [review, setReview] = useState(null)
  const detail = isReceipt(review) ? null : review
  const receipt = isReceipt(review) ? review : null
  const activeReceiptKey = receipt && receiptKey(receipt)
  const [busy, setBusy] = useState(false)
  const [proposalLimit, setProposalLimit] = useState(groupSize)
  const currentReview = useRef(null)
  const focusedList = useRef(null)
  const renewalReceipt = useRef(null)
  const focusReceipt = useRef(null)
  const receiptHeading = useRef(null)
  const receiptsSummary = useRef(null)
  const reviewIntent = useRef(0)
  const mounted = useRef(false)
  const { projectId } = view
  const nodes = useMemo(() => new Map(view.world.nodes.map(node => [node.id, node])), [view.world.nodes])
  const relations = useMemo(() => new Map(view.world.relations.map(link => [link.id, link])), [view.world.relations])
  const tasks = useMemo(() => new Map((view.world.management?.tasks ?? []).map(task => [task.id, task])), [view.world.management?.tasks])
  const { participants, proposals, connected, self, refresh, proposalReceipts = empty.proposalReceipts, proposalReceiptCount } = collaboration
  const liveDetail = detail && proposals.find(item => item.id === detail.id)
  const completedDetail = detail && proposalReceipts.find(item => receiptKey(item) === receiptKey(detail))
  const activeProposalId = detail?.id
  const focused = useMemo(() => proposalFocus && proposalsForSelection(proposals, proposalFocus.selection, view.world),
    [proposals, proposalFocus, view.world])
  const initialSubject = detail && proposalFocus && proposalsForSelection([detail], proposalFocus.selection, view.world)[0]?.subject
  const proposalList = focused ? focused.map(row => row.proposal) : proposals
  const waiting = proposalList.filter(proposal => proposal.id !== activeProposalId)
  const visibleProposals = [...(detail ? [liveDetail ?? detail] : []), ...waiting.slice(0, proposalLimit)]
  const title = id => titleOf(resolveObject(nodes.get(id), nodes))

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!proposalId) { setBusy(false); return }
    const request = new AbortController()
    const intent = ++reviewIntent.current
    setReview(null)
    setBusy(true)
    void refresh?.()
    const current = () => !request.signal.aborted && reviewIntent.current === intent
    readProposalReview(projectId, proposalId, proposalReviewId, request.signal).then(result => {
      if (current()) setReview(result)
    }).catch(error => {
      if (current()) onNotice(error.message)
    }).finally(() => {
      if (current()) setBusy(false)
    })
    return () => { request.abort() }
  }, [projectId, proposalId, proposalReviewId, refresh, onNotice])

  useEffect(() => {
    if (completedDetail) {
      setReview(current => current === detail ? completedDetail : current)
      return
    }
    if (!detail || liveDetail || !connected || busy) return
    const request = new AbortController()
    proposalStatus(projectId, detail.id, detail.reviewId, request.signal).then(outcome => {
      if (!request.signal.aborted && isReceipt(outcome)) setReview(current => current === detail ? outcome : current)
    }).catch(() => { /* The pending detail stays available to read. */ })
    return () => request.abort()
  }, [projectId, completedDetail, detail, liveDetail, connected, busy])

  useEffect(() => {
    if (!activeReceiptKey) return
    receiptHeading.current?.focus({ preventScroll: true })
    receiptHeading.current?.scrollIntoView({ block: 'nearest' })
  }, [activeReceiptKey])

  useEffect(() => {
    if (!activeProposalId) return
    currentReview.current?.focus({ preventScroll: true })
    currentReview.current?.scrollIntoView({ block: 'nearest' })
  }, [activeProposalId])

  useEffect(() => { if (proposalFocus && !proposalId) focusedList.current?.focus({ preventScroll: true }) }, [proposalFocus, proposalId])

  useEffect(() => {
    if (focusReceipt.current !== detail || !renewalReceipt.current) return
    renewalReceipt.current.focus({ preventScroll: true })
    focusReceipt.current = null
  }, [detail])

  async function run(action) {
    setBusy(true)
    try { await action() }
    catch (error) { onNotice(error.message) }
    finally { setBusy(false) }
  }

  async function resolve(proposal, action) {
    const intent = reviewIntent.current
    const current = () => mounted.current && reviewIntent.current === intent && session.read().world?.id === view.world.id
    if (action === 'apply' && (!await session.save() || session.hasUnsaved())) throw Error(uiText('请先保存当前画布。'))
    await workspaceRequest(proposalUrl(projectId, proposal.id), {
      action, basisRevision: proposal.basedOnRevision, reviewId: proposal.reviewId,
      clientId: session.clientId, scope: view.scope,
    })
    try {
      const processed = await proposalStatus(projectId, proposal.id, proposal.reviewId)
      if (!isReceipt(processed)) throw Error(uiText('暂未读到提案处理记录。'))
      if (current()) setReview(processed)
    } catch {
      if (current()) {
        setReview(previous => previous === proposal ? null : previous)
        onNotice(action === 'apply' ? uiText('提案已采纳，可按 Ctrl+Z 撤销。') : uiText('提案已关闭，可按 Ctrl+Z 撤销。'))
      }
    }
    await Promise.allSettled([session.sync(), session.refreshHistory?.(), collaboration.refresh()])
  }

  async function reloadProposal(id) {
    const next = await readProposalReview(projectId, id)
    if (next.renewedAt) focusReceipt.current = next
    setReview(next)
    await refresh()
  }

  async function renewProposal(id, revisions) {
    setBusy(true)
    try {
      const next = await workspaceRequest(proposalUrl(projectId, id, '/renewal'), revisions)
      if (mounted.current && session.read().world?.id === view.world.id) {
        focusReceipt.current = next
        setReview(next)
      }
      await Promise.allSettled([session.sync(), refresh()])
    } finally { setBusy(false) }
  }

  function locatePreviewObject(id) {
    const current = session.read().world
    const node = current?.id === view.world.id && current.nodes.find(row => row.id === id)
    if (!node) { onNotice(uiText('当前项目中已没有该对象。')); return }
    const position = current.positions.find(row => row.id === id)
    if (current.groups?.some(group => group.collapsed && position?.groups?.includes(group.id))) {
      onNotice(uiText('该对象当前位于折叠编组。'))
      return
    }
    return locate(id)
  }

  return <WorkspacePane title={uiText("协作")} onClose={onClose} className="collaboration-pane">
    <p className="pane-connection" role="status" data-connected={connected}>
      <span className="status-dot" aria-hidden="true"/>{connected ? uiText('本机协作服务已连接') : uiText('正在连接本机协作服务')}
    </p>
    {receipt && <ProposalReceipt row={receipt} projectId={projectId} heading={receiptHeading}
      onClose={() => { setReview(null); receiptsSummary.current?.focus() }} onOpenWorker={onOpenWorker}
      onLocateEvidence={locate && receiptEvidenceAvailable(nodes.get(receipt.experimentEvidence?.id), receipt.experimentEvidence)
        ? locatePreviewObject : undefined}/>}
    <section className="pane-section">
      <h3 ref={focusedList} tabIndex={focused ? -1 : undefined}>{focused ? uiText('选区相关提案') : uiText('修改提案')}
        {' '}<small>{proposalList.length ? uiText`${proposalList.length} 项待审` : ''}</small></h3>
      {focused && <button className="pane-command" type="button" onClick={onShowAllProposals}>{uiText("查看全部提案")}</button>}
      {!visibleProposals.length&&<p className="inspect-hint">{connected ? uiText('暂无待审提案') : uiText('正在读取修改提案…')}</p>}
      {visibleProposals.map(proposal => {
        const expanded = activeProposalId === proposal.id
        const sameBasis = expanded && detail.basedOnRevision === proposal.basedOnRevision
        const reviewingCurrentProposal = Boolean(liveDetail && sameBasis && detail.reviewId === proposal.reviewId)
        const reviewingOldBasis = expanded && liveDetail && (detail.basedOnRevision < proposal.basedOnRevision || (sameBasis && !reviewingCurrentProposal))
        const stale = expanded && (detail.stale || (reviewingCurrentProposal && proposal.stale) || detail.basedOnRevision < view.world.revision)
        return <div key={proposal.id}>
        <button className="inspect-item collaboration-proposal" type="button" aria-expanded={expanded} disabled={busy}
          ref={expanded ? currentReview : null}
          onClick={() => run(async () => {
            const intent = ++reviewIntent.current
            const next = detail?.id === proposal.id ? null : await readProposalReview(projectId, proposal.id, proposal.reviewId)
            if (mounted.current && reviewIntent.current === intent) setReview(next)
          })}>
          <Glyph name={expanded ? 'chevron-down' : 'chevron-right'} size={14}/>
          <span className="inspect-item-text"><strong>{actorNames[proposal.actor] ?? proposal.actor} · {proposal.workerResult?.taskTitle ?? (proposal.managementReview
            ? proposal.managementReview.title ?? uiText('建议等待') : uiText`${proposal.changes.length} 项变动`)}</strong>
            <small>{proposal.workerResult && uiText('拟议写回 · ')}r{proposal.basedOnRevision}{proposal.stale?uiText(' · 版本已更新'):''}</small></span>
        </button>
        {expanded && <Fragment key={detail.reviewId ?? detail.basedOnRevision}>
          {!liveDetail && !busy && connected && <p className="inspect-hint" role="status">{uiText("该提案已不在待审列表中。")}</p>}
          {reviewingOldBasis && <div className="proposal-renewal-body">
            <p className="inspect-hint" role="status">{uiText("待审提案已更新至 r")}{proposal.basedOnRevision}{uiText("，目前显示 r")}{detail.basedOnRevision}{uiText(" 的审阅内容。")}</p>
            <button className="pane-command" type="button" disabled={busy} onClick={() => run(() => reloadProposal(detail.id))}>{uiText("重新读取提案")}</button>
          </div>}
          {Number.isInteger(detail.renewedFromRevision) && <p className="inspect-hint proposal-renewed" role="status" ref={renewalReceipt} tabIndex={-1}>{uiText("提案依据已从 r")}{detail.renewedFromRevision}{uiText(" 更新至 r")}{detail.basedOnRevision}{uiText("，等待您重新审阅。")}</p>}
          {reviewingCurrentProposal && detail.renewable && stale && <ProposalRenewal basisRevision={detail.basedOnRevision} reviewId={detail.reviewId}
            worldRevision={view.world.revision} busy={busy}
            onCheck={signal => workspaceRequest(proposalUrl(projectId, detail.id, '/renewal'), undefined, { signal })}
            onRenew={revisions => renewProposal(detail.id, revisions)} onReload={() => run(() => reloadProposal(detail.id))}/>}
          <ProposalStructure detail={detail} world={view.world} objects={nodes} read={readProposalStructure}
            initialSubject={initialSubject} initialScope={proposalFocus?.scope}
            onLocate={locate && locatePreviewObject}/>
          {detail.workerResult && <WorkerWritebackPreview result={detail.workerResult} {...{ nodes, locate }}/>}
          <ExperimentProposalPreview key={detail.id} changes={detail.experimentChanges} total={detail.experimentChangeCount} {...{ nodes, locate }}/>
          {detail.workerResult && proposal.stale && <p className="inspect-hint">{uiText("可关闭本次审阅，再从任务重新打开。")}</p>}
          {detail.managementReview ? <>
            <p>{detail.managementReview.reason}</p>
            {detail.managementReview.suggestionId && <p className="inspect-hint">{uiText("采纳后会在依据附近添加一条画布建议。")}</p>}
            {detail.managementReview.taskReview && <p className="inspect-hint">{uiText("任务依据 r")}{detail.managementReview.taskReview.taskBasisRevision}{uiText(" · 变更 r")}{detail.managementReview.taskReview.observedRevision}
              {detail.managementReview.taskReview.purposeChanged && uiText(' · 项目主旨有变更')}
            </p>}
            {detail.managementReview.taskPause && <p className="inspect-hint">{uiText("采纳后将暂停 ")}{detail.managementReview.taskPause.workerName}{uiText(" 正在运行的任务 · 任务依据 r")}{detail.managementReview.taskPause.taskBasisRevision}
            </p>}
            {detail.managementReview.taskAssignment && <p className="inspect-hint">
              {detail.managementReview.taskAssignment.workerName} · {detail.managementReview.taskAssignment.model}
              {' · ' + detail.managementReview.taskAssignment.environment}
            </p>}
            {detail.managementReview.taskAssignment?.repository && <p className="inspect-hint">{uiText("工作目录 ")}<code>{detail.managementReview.taskAssignment.repository.directory}</code>
            </p>}
            {detail.managementReview.contextIds.length > 0 && <div className="pane-actions" aria-label={uiText("管理判断依据")}>
              {detail.managementReview.contextIds.map(id => nodes.has(id) && <button key={id} className="pane-command"
                type="button" onClick={() => locate(id)}><Glyph name="locate" size={13}/>{title(id)}</button>)}
            </div>}
          </> : <WorkspaceChanges changes={detail.changes}/>}
          <WorkspaceImpact impact={detail.impact} affectedViews={detail.affectedViews} nodes={nodes} onLocate={locate}/>
          <div className="pane-actions">
            {(detail.workerResult || detail.managementReview?.taskAssignment || detail.managementReview?.taskReview || detail.managementReview?.taskPause) && onOpenWorker &&
              <button className="pane-command" type="button" onClick={()=>onOpenWorker(
                (detail.workerResult ?? detail.managementReview.taskAssignment ?? detail.managementReview.taskReview ?? detail.managementReview.taskPause).taskId)}>{uiText("查看任务")}</button>}
            <button className="pane-command" type="button" disabled={busy || stale || !reviewingCurrentProposal || detail.basedOnRevision !== view.world.revision}
              onClick={()=>run(()=>resolve(detail,'apply'))}>{detail.workerResult ? uiText('采纳写回') : detail.managementReview ? uiText('采纳判断') : uiText('应用修改')}</button>
            <button className="pane-command" data-tone="muted" type="button" disabled={busy || !reviewingCurrentProposal} onClick={()=>run(()=>resolve(detail,'dismiss'))}>
              {detail.workerResult ? uiText('关闭本次审阅') : uiText('关闭提案')}</button>
          </div>
        </Fragment>}
      </div>})}
      {waiting.length > proposalLimit && <button className="pane-command" type="button"
        onClick={() => setProposalLimit(proposalLimit + groupSize)}>{uiText("再显示 ")}{Math.min(groupSize, waiting.length - proposalLimit)}{uiText(" 项提案")}</button>}
    </section>
    <ProposalReceipts projectId={projectId} recent={proposalReceipts} total={proposalReceiptCount}
      selected={activeReceiptKey} disabled={busy} summary={receiptsSummary} onOpen={row => { reviewIntent.current++; setReview(row) }}/>
    <LiveParticipants {...{ participants, connected, tasks, nodes, relations, title, follow, setFollow, locate, onOpenWorker }}/>
    <details className="pane-fold collaboration-fold">
      <summary>{uiText("共享视口 ")}{self?.screenshot && <small>{uiText("· 已共享截图")}</small>}</summary>
      <div className="pane-actions">
        <button className="pane-command" type="button" disabled={!connected || busy}
          onClick={() => run(async () => { await collaboration.shareViewport(); onNotice(uiText('已共享当前画布截图。')) })}>{uiText("共享当前画布截图")}</button>
        {self?.screenshot && <button className="pane-command" type="button" disabled={busy}
          onClick={() => run(collaboration.revokeViewport)}>{uiText("撤回截图")}</button>}
      </div>
      {self?.screenshot && <p className="inspect-hint">
        {self.screenshot.scope ? title(self.screenshot.scope) : uiText('根空间')} · r{self.screenshot.revision}
        {self.screenshot.revision !== view.world.revision && uiText(' · 画布已更新')}
      </p>}
    </details>
    <AiConnection key={projectId} projectId={projectId} onNotice={onNotice}/>
  </WorkspacePane>
}
