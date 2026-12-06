import { uiText, uiLocale } from './i18n.mjs'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Choice } from './Choice.jsx'
import { Glyph } from './Glyph.jsx'
import { assignableWorkers, assignmentMatchesWorker, availableWorkers, codexReadTransport, codexWorkerCapabilities, nativeCodexWorker, codexWriteTransport, mcpWorkerTransport, managementQuestionReview, managementResources, matchingWorkers, reviewProject, taskBasisChange, managementNeedsConflictHistory, taskAssignmentCurrent, taskBasisOptions, taskInputsAvailable, taskRepositoryCurrent } from './management.mjs'
import { WorkspacePane } from './WorkspacePane.jsx'
import { executionPhases, liveExecutionForTask, workspaceRequest } from './Collaboration.jsx'
import { resolveObject } from './project.mjs'

import { projectUrl } from './session.mjs'
import { ResearchContent } from './ResearchContent.jsx'
import { managementDecisionContent, managementSuggestionNode } from './management-suggestions.mjs'
import { projectPurposeReferences } from './project-purpose.mjs'
import { workerListenerReadiness, workerListenerState } from './worker-listener-status.mjs'
import { sweepEvidenceSources } from './experiment-sweep-conditions.mjs'
import './management-panel.css'
import { basisDispositions, managementCapabilities, taskStates, kinds, titleOf, semanticRelationLabels, discussionWorkerWait, listenerStateLabels } from './ui-labels.mjs'

const itemIds = value => value.trim().split(/[\s,，]+/).filter(Boolean)
const creationId = () => crypto.randomUUID()
const labels = { early: uiText('为时过早'), now: uiText('正合适'), later: uiText('以后再提'), late: uiText('提出过晚') }
const managementAuthors = { gpt: 'ChatGPT', codex: 'Codex', agent: 'AI' }

function CommandButton({ children, disabled, run, command }) {
  return <button type="button" className="pane-command" disabled={disabled} onClick={() => run(typeof command === 'function' ? command() : command)}>{children}</button>
}

function LocationList({ ids = [], nodes, onLocate }) {
  if (!ids.length) return null
  return <ul className="management-locations">{ids.map(id => {
    const node = nodes.get(id)
    return <li key={id}>{node && onLocate ? <button type="button" className="pane-command" onClick={() => onLocate(id)}>
      <Glyph name="locate" size={13}/>{node.text?.trim().split('\n', 1)[0] || node.id}
    </button> : <span>{node?.text?.trim().split('\n', 1)[0] || id}</span>}</li>
  })}</ul>
}

function capabilityOptions() {
  return Object.entries(managementCapabilities).map(([id, name]) => <option key={id} value={id}>{name}</option>)
}

function Purpose({ purpose }) {
  if (!purpose) return null
  return <div className="management-purpose">
    <strong>{purpose.title}</strong>
    {purpose.excerpt && <p>{purpose.excerpt}</p>}
  </div>
}

function FeedbackForm({ decision, inherited, disabled, run }) {
  const feedback = decision.feedback
  const scale = [1, 2, 3, 4, 5]
  return <form className="pane-form" onSubmit={event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    run({ type: 'feedback', id: decision.id, value: Number(fields.get('value')), direction: Number(fields.get('direction')),
      timing: fields.get('timing'), note: fields.get('note') })
  }}>
    <div className="management-ratings">
      <label>{uiText("价值")}<Choice aria-label={uiText("价值")} name="value" defaultValue={String(feedback?.value ?? inherited?.value ?? 3)}>
        {scale.map(n => <option key={n} value={String(n)}>{n}</option>)}</Choice></label>
      <label>{uiText("方向")}<Choice aria-label={uiText("方向")} name="direction" defaultValue={String(feedback?.direction ?? inherited?.direction ?? 3)}>
        {scale.map(n => <option key={n} value={String(n)}>{n}</option>)}</Choice></label>
      <label>{uiText("时机")}<Choice aria-label={uiText("时机")} name="timing" defaultValue={feedback?.timing ?? 'now'}>{Object.entries(labels).map(([id, text]) =>
        <option value={id} key={id}>{text}</option>)}</Choice></label>
    </div>
    {!feedback && inherited && <p className="inspect-hint">{uiText("价值、方向已预填上次评分，可修改。")}</p>}
    <label>{uiText("反馈备注")}<input name="note" defaultValue={feedback?.note} maxLength={1000}/></label>
    <button className="pane-command" type="submit" disabled={disabled}>{uiText("保存评价")}</button>
  </form>
}

const executionBlockers = {
  basis: uiText('依据需复核'), registration: uiText('缺少可用执行资源'), project: uiText('项目配额不足'),
  workerBudget: uiText('执行资源额度不足'), repository: uiText('待确认工作目录'), shared: uiText('全局席位不足'), listener: uiText('等待 Codex 监听'),
}

function DecisionExecution({ execution, historical = true }) {
  if (!execution) return null
  const { ready, waiting, blocked, next, pool } = execution
  const reasons = Object.entries(executionBlockers).flatMap(([key, label]) => blocked[key] ? [`${label} ${blocked[key]}`] : [])
  return <div className="management-decision-execution">
    <p>{historical ? uiText('记录时就绪') : uiText('就绪')} {ready}{uiText(" · 等待 ")}{waiting}</p>
    {reasons.length > 0 && <p>{reasons.join(' · ')}</p>}
    {next && <p>{uiText("可先安排 ")}<strong>{next.title}</strong></p>}
    <p className="inspect-hint">{uiText("全局执行池")}{historical && uiText('当时')}{uiText("执行中 ")}{pool.active}{uiText(" · 退出中 ")}{pool.draining} · {pool.limit === null ? uiText('未设并发上限') : uiText`空余 ${pool.available}/${pool.limit}`}</p>
  </div>
}

const semanticChanges = { added: uiText('新增对象'), updated: uiText('内容或语义更新'), removed: uiText('删除对象'), link: uiText('研究关系变化'), repository: uiText('仓库依据变化') }
const validRevision = value => Number.isSafeInteger(value) && value >= 0

async function readEpoch(projectId, decision) {
  const revision = decision.basisRevision
  const at = value => workspaceRequest(projectUrl(`/api/project/history/${value}`, projectId))
  let basis, recorded
  try { [basis, recorded] = await Promise.all([at(revision), at(revision + 1)]) }
  catch (error) {
    if (error.status === 404) throw Error(uiText('此判断的原始项目版本不可用。'))
    throw error
  }
  const record = recorded.management?.decisions.find(row => row.id === decision.id)
  if (basis.id !== projectId || recorded.id !== projectId || basis.revision !== revision || recorded.revision !== revision + 1 ||
      basis.management?.decisions.some(row => row.id === decision.id) || record?.basisRevision !== revision || record.at !== decision.at) {
    throw Error(uiText('此判断的原始项目版本不可用。'))
  }
  const original = managementDecisionContent(basis)
  const committed = managementDecisionContent(recorded, { basis, decision: record })
  if (JSON.stringify(original) !== JSON.stringify(committed)) {
    throw Error(uiText('这条历史判断与其他项目变更一起提交，无法核对独立的判断依据。'))
  }

  const observation = decision.observation
  const task = decision.taskReview
  const start = observation ? Math.max(0, observation.firstRevision - 1) : task?.taskBasisRevision
  const end = observation?.lastRevision ?? task?.observed.revision
  if (start === undefined && end === undefined) return { basis }
  if (!validRevision(start) || !validRevision(end) || start > end || end > revision) return { basis, windowError: uiText('原始观察范围不可用。') }
  try {
    const [before, after, diff] = await Promise.all([
      start === revision ? basis : at(start), end === revision ? basis : at(end),
      start === end ? { fromRevision: start, toRevision: end, impact: { changed: [], affected: [] } }
        : workspaceRequest(projectUrl(`/api/project/history/${start}/diff?to=${end}`, projectId)),
    ])
    if (before.id !== projectId || after.id !== projectId || before.revision !== start || after.revision !== end ||
        diff.fromRevision !== start || diff.toRevision !== end) throw Error(uiText('原始观察范围不可用。'))
    return { basis, window: { before, after, impact: diff.impact } }
  } catch (error) {
    return { basis, windowError: error.status === 404 ? uiText('原始观察范围不可用。') : error.message }
  }
}

function epochArtifacts(decision, { basis, window }) {
  const rows = new Map()
  function add(id, description) {
    if (!rows.has(id)) rows.set(id, new Set())
    rows.get(id).add(description)
  }
  for (const id of decision.contextIds ?? decision.proposal?.contextIds ?? []) add(id, uiText('判断引用'))
  for (const id of decision.taskReview?.observed.contextIds ?? []) add(id, uiText('任务依据受影响'))
  for (const id of decision.observation?.objectIds ?? []) add(id, uiText('观察期记录'))
  for (const id of decision.observation?.expiredIds ?? []) add(id, uiText('已到重新验证时间'))
  const archive = [basis, window?.after, window?.before].filter(Boolean)
    .map(world => ({ revision: world.revision, nodes: new Map(world.nodes.map(node => [node.id,node])) }))
  for (const { node, governs } of projectPurposeReferences(basis.outline, id => archive[0].nodes.get(id))) {
    if (governs) add(node.id, uiText('项目主旨引用'))
  }
  function find(id) {
    const record = archive.find(row => row.nodes.has(id))
    return record && { revision: record.revision, node: resolveObject(record.nodes.get(id), record.nodes) }
  }
  for (const { id, change } of window?.impact.changed ?? []) add(id, semanticChanges[change] ?? uiText('语义变化'))
  for (const { id, viaId, meaning } of window?.impact.affected ?? []) {
    const via = find(viaId)?.node
    add(id, uiText`受影响 · ${semanticRelationLabels[meaning] ?? uiText('关联')} · ${via ? titleOf(via) : viaId}`)
  }
  for (const id of window?.impact.reactivatable ?? []) add(id, uiText('关联问题可复核'))
  return [...rows].map(([id, labels]) => ({ id, labels: [...labels], match: find(id) }))
}

function EpochPurpose({ outline, revision, label = uiText('项目主旨') }) {
  return <details className="pane-fold management-epoch-purpose">
    <summary>{label} <small>r{revision}</small></summary>
    {outline?.title ? <><strong>{outline.title}</strong>
      {outline.text && <ResearchContent text={outline.text}/>}</> : <p className="inspect-hint">{uiText("该版本未填写项目主旨。")}</p>}
  </details>
}

function EpochArtifact({ row, nodes, onLocate }) {
  const [open, setOpen] = useState(false)
  const { id, match, labels } = row
  const historical = match?.node
  const title = historical ? titleOf(historical) : id
  const body = historical?.text?.trim().split('\n').slice(1).join('\n')
  return <li><details className="pane-fold" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{title}{historical && <small>{kinds[historical.kind]} · r{match.revision}</small>}</summary>
    <p className="inspect-hint">{labels.join(' · ')}</p>
    {!historical && <p className="inspect-hint">{uiText("该对象在对照版本中已不可见。")}</p>}
    {open && historical && (body || historical.media?.length || historical.sources?.length) &&
      <ResearchContent text={body} format={historical.format ?? 'plain'} media={historical.media} sources={historical.sources}/>}
    {onLocate && nodes.has(id) && <button type="button" className="pane-command" onClick={()=>onLocate(id)}>
      <Glyph name="locate" size={13}/>{uiText("定位当前对象")}</button>}
  </details></li>
}

const epochOperationKinds = { taskIds: uiText('任务'), workerIds: uiText('执行资源'), threadIds: uiText('讨论'), messageIds: uiText('讨论笔记') }

function epochOperations(observation, { basis, window }) {
  const archives = [basis, window?.after, window?.before].filter(Boolean)
  return Object.entries(epochOperationKinds).flatMap(([kind, label]) => {
    const ids = observation?.[kind] ?? []
    if (!ids.length) return []
    const rowsOf = world => (kind === 'taskIds' ? world.management?.tasks : kind === 'workerIds' ? world.management?.workers
      : kind === 'threadIds' ? world.threads : world.messages) ?? []
    const index = new Map()
    for (const world of archives) {
      const threads = kind === 'messageIds' && new Map((world.threads ?? []).map(row=>[row.id,row.title]))
      for (const row of rowsOf(world)) if (!index.has(row.id)) index.set(row.id, { row, threads, revision: world.revision })
    }
    const first = window && new Set(rowsOf(window.before).map(row=>row.id))
    const last = window && new Set(rowsOf(window.after).map(row=>row.id))
    return ids.map(id=>{
      const { row, threads, revision } = index.get(id) ?? {}
      const excerpt = row?.text?.trim().split('\n',1)[0].slice(0,125).toWellFormed()
      const detail = kind === 'taskIds' ? taskStates[row?.status] : kind === 'messageIds' && row
        ? threads.get(row.threadId) ?? (row.threadId ? undefined : uiText('项目讨论')) : undefined
      const presence = last && !last.has(id) ? first.has(id) ? uiText('观察期内已移除') : uiText('观察期端点均无记录') : undefined
      return { id, kind, label, title: row?.title || row?.name || excerpt || id, detail, revision, presence }
    })
  })
}

function EpochOperations({ rows, observation, window, messages, onLocateMessage }) {
  const [limit,setLimit] = useState(12)
  if (!rows.length && !observation?.resourcesChanged) return null
  const quota = world => {
    const resource = world.management?.resources
    return resource ? uiText`并发 ${resource.concurrency} · 额度 ${resource.tokenBudget ?? uiText('不限')}` : uiText('未记录项目配额')
  }
  return <details className="pane-fold management-epoch-operations">
    <summary>{uiText("协作与执行变化")}{rows.length>0 && <small>{rows.length}{uiText(" 项")}</small>}</summary>
    {observation?.resourcesChanged && <div className="management-epoch-quota">
      <strong>{uiText("项目执行配额有变更")}</strong>
      {window && <small>r{window.before.revision} {quota(window.before)} → r{window.after.revision} {quota(window.after)}</small>}
    </div>}
    {rows.length>0 && <ul className="management-epoch-artifacts">{rows.slice(0,limit).map(row=><li key={`${row.kind}:${row.id}`}>
      <small>{[row.label, row.revision !== undefined && `r${row.revision}`, row.detail, row.presence].filter(Boolean).join(' · ')}</small>
      {row.kind==='messageIds' && messages.has(row.id) && onLocateMessage
        ? <button type="button" className="pane-command" onClick={()=>onLocateMessage(row.id)} aria-label={uiText`查看当前讨论笔记 ${row.title}`}>{row.title}</button>
        : <div>{row.title}</div>}
    </li>)}</ul>}
    {rows.length>limit && <button type="button" className="pane-command" onClick={()=>setLimit(n=>n+12)}>{uiText("更多协作记录")}</button>}
  </details>
}

function EpochReplay({ decision, projectId, nodes, onLocate, messages, onLocateMessage }) {
  const [state, setState] = useState(null), [limit, setLimit] = useState(12)
  const inFlight = useRef(false)
  const result = state?.result
  const artifacts = useMemo(() => result ? epochArtifacts(decision,result) : [], [decision,result])
  const operations = useMemo(() => result ? epochOperations(decision.observation,result) : [], [decision.observation,result])
  if (!validRevision(decision.basisRevision) || !validRevision(decision.basisRevision + 1)) return null
  async function load() {
    if (inFlight.current) return
    inFlight.current = true
    setState({ loading: true })
    try { setState({ result: await readEpoch(projectId,decision) }) }
    catch (error) { setState({ error: error.message }) }
    finally { inFlight.current = false }
  }
  const { window, basis, windowError } = result ?? {}
  return <details className="pane-fold management-epoch" onToggle={event=>{
    if (event.currentTarget.open && !state) void load()
  }}>
    <summary>{uiText("回看判断依据")}</summary>
    {state?.loading && <p className="inspect-hint" role="status">{uiText("正在读取历史版本…")}</p>}
    {state?.error && <p className="pane-alert" role="alert">{state.error}</p>}
    {basis && <>
      <EpochPurpose outline={basis.outline} revision={basis.revision}/>
      {window && <p className="management-epoch-window">{decision.taskReview ? uiText('任务依据对照') : uiText('观察期净变化')} r{window.before.revision} → r{window.after.revision}
        {' · '}{uiText("语义变更 ")}{window.impact.changed.length}{uiText(" · 影响 ")}{window.impact.affected.length}</p>}
      {window && (decision.observation?.outlineChanged || decision.taskReview?.observed.purposeChanged) &&
        <EpochPurpose outline={window.before.outline} revision={window.before.revision} label={uiText("变化前的项目主旨")}/>}
      {artifacts.length > 0 && <>
        <ul className="management-epoch-artifacts" aria-label={uiText("判断涉及的历史对象")}>
          {artifacts.slice(0,limit).map(row=><EpochArtifact key={row.id} {...{row,nodes,onLocate}}/>)}</ul>
        {artifacts.length>limit && <button type="button" className="pane-command" onClick={()=>setLimit(n=>n+12)}>{uiText("更多历史对象")}</button>}
      </>}
      <EpochOperations rows={operations} observation={decision.observation} {...{window,messages,onLocateMessage}}/>
    </>}
    {windowError && <p className="pane-alert" role="alert">{windowError}</p>}
    {(state?.error || windowError) && <button type="button" className="pane-command" onClick={load}>{uiText("重新读取")}</button>}
  </details>
}

function useDisclosureFocus(id) {
  const section = useRef(null), focused = useRef(null)
  useLayoutEffect(() => {
    if (!focused.current) return
    section.current.open = true
    focused.current.open = true
    focused.current.scrollIntoView({ block: 'nearest' })
    focused.current.querySelector('summary')?.focus({ preventScroll: true })
  }, [id])
  return { section, focused }
}

function QuestionReviewLink({ world, proposal, onInspectQuestion }) {
  const sweep = proposal?.sweepReview
  if (sweep && onInspectQuestion && world.nodes.some(node => node.id === sweep.questionId && node.kind === 'question')) {
    return <button className="pane-command" type="button" onClick={() => onInspectQuestion(sweep.questionId, sweep.evidenceId)}>{uiText("查看问题中的扫描复验")}</button>
  }
  const review = managementQuestionReview(world, proposal)
  return review && onInspectQuestion && <button className="pane-command" type="button" onClick={() => onInspectQuestion(review.id)}>{uiText("复核研究问题")}</button>
}

function DecisionHistory({ world, decisions, focusDecisionId, run, disabled, nodes, onLocate, scope, messages, onLocateMessage, onOpenWorker,
  onInspectQuestion }) {
  const [limit, setLimit] = useState(8)
  const visible = decisions.slice(-limit).reverse()
  const focusDecision = focusDecisionId && decisions.find(decision => decision.id === focusDecisionId)
  const { section, focused } = useDisclosureFocus(focusDecision?.id)
  if (focusDecision && !visible.includes(focusDecision)) visible.unshift(focusDecision)

  return <details ref={section} className="pane-fold management-section">
    <summary>{uiText("管理历史 ")}<small>{decisions.length}</small></summary>
    {visible.map(decision => {
      const suggestion = managementSuggestionNode(world, decision)
      return <details className="pane-fold management-entry" key={decision.id} ref={decision.id===focusDecisionId ? focused : null}>
        <summary>{decision.taskReview ? `${basisDispositions[decision.taskReview.disposition]} · ${decision.taskReview.title}`
          : decision.taskAssignment ? `${decision.action === 'assign' ? uiText('分配') : uiText('撤回分配')} · ${decision.taskAssignment.title}`
            : decision.taskPause ? uiText`暂停 · ${decision.taskPause.title}`
              : decision.proposal?.title ?? (decision.action === 'ready' ? uiText('有任务可执行') : uiText('等待'))}
          <small>r{decision.basisRevision}{decision.automated && uiText(' · 持续观察')}
            {managementAuthors[decision.author] && ` · ${managementAuthors[decision.author]}`}</small></summary>
        <p>{decision.reason}</p>
        <time dateTime={decision.at}>{new Date(decision.at).toLocaleString(uiLocale)}</time>
        <Purpose purpose={decision.purpose}/>
        <DecisionExecution execution={decision.execution}/>
        {decision.taskAssignment && <>
          <p>{decision.taskAssignment.workerName} · {decision.taskAssignment.model}
            {onOpenWorker && <button type="button" className="pane-command" onClick={() => onOpenWorker(decision.taskAssignment.taskId)}>{uiText("查看任务")}</button>}
          </p>
          <AssignmentDirectory repository={decision.taskAssignment.repository}/>
        </>}
        {decision.taskPause && <p>{decision.taskPause.workerName}{uiText(" · 任务依据 r")}{decision.taskPause.taskBasisRevision}
          {onOpenWorker && <button type="button" className="pane-command" onClick={() => onOpenWorker(decision.taskPause.taskId)}>{uiText("查看任务")}</button>}
        </p>}
        {decision.taskReview && <>
          <p>{uiText("任务依据 r")}{decision.taskReview.taskBasisRevision}{uiText(" · 变更 r")}{decision.taskReview.observed.revision}
            {decision.taskReview.observed.purposeChanged && uiText(' · 项目主旨有变更')}</p>
          <LocationList ids={decision.taskReview.observed.contextIds} {...{ nodes, onLocate }}/>
        </>}
        {decision.observation && <>
          <p>{uiText("观察范围 r")}{decision.observation.firstRevision}–r{decision.observation.lastRevision}
            {decision.observation.outlineChanged && uiText(' · 项目主旨有变更')}</p>
          <LocationList ids={decision.observation.objectIds} {...{ nodes, onLocate }}/>
          {decision.observation.expiredIds?.length > 0 && <>
            <p>{uiText("已到重新验证时间")}</p>
            <LocationList ids={decision.observation.expiredIds} {...{ nodes, onLocate }}/>
          </>}
        </>}
        <LocationList ids={decision.contextIds ?? decision.proposal?.contextIds} {...{ nodes, onLocate }}/>
        <QuestionReviewLink world={world} proposal={decision.proposal} onInspectQuestion={onInspectQuestion}/>
        {suggestion && onLocate && <button type="button" className="pane-command" onClick={() => onLocate(suggestion.id)}>
          <Glyph name="locate" size={13}/>{uiText("在画布查看建议")}</button>}
        <EpochReplay {...{decision,nodes,onLocate,messages,onLocateMessage}} projectId={world.id}/>
        {decision.proposal && <>
          {!decision.proposal.taskId && <CommandButton {...{ disabled, run }} command={() => ({ type: 'enqueue', id: creationId(), decisionId: decision.id, scopeId: scope })}>{uiText("加入待分配任务")}</CommandButton>}
          <FeedbackForm {...{ decision, disabled, run }} inherited={decisions.find(row => row.id === decision.proposal.reopensDecisionId)?.feedback}/>
        </>}
      </details>
    })}
    {decisions.length > limit && <button type="button" className="pane-command" onClick={() => setLimit(n => n + 8)}>{uiText("更早的判断")}</button>}
  </details>
}

function BasisReviewForm({ task, disabled, run }) {
  const change = taskBasisChange(task)
  const dispositions = taskBasisOptions(task)
  if (!change || !dispositions.length) return null
  return <form key={`${task.status}:${change.revision}`} className="pane-form" onSubmit={event => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    run({ type: 'taskReview', id: task.id, decisionId: creationId(), observedRevision: change.revision,
      disposition: dispositions.length === 1 ? dispositions[0] : data.get('disposition'), reason: data.get('reason') })
  }}>
    <p>{uiText("任务依据 r")}{task.basisRevision}{uiText(" · 变更 r")}{change.revision}</p>
    {dispositions.length > 1 && <label>{uiText("处理方式")}<Choice aria-label={uiText("处理方式")} name="disposition" defaultValue="" required>
      <option value="" disabled>{uiText("选择处理方式")}</option>
      {dispositions.map(id => <option value={id} key={id}>{basisDispositions[id]}</option>)}
    </Choice></label>}
    <label>{uiText("决策理由")}<input name="reason" maxLength={1000}/></label>
    <button className="pane-command" type="submit" disabled={disabled}>
      {dispositions.length === 1 ? basisDispositions[dispositions[0]] : uiText('保存决策')}
    </button>
  </form>
}

function ResourceFields({ resources, disabled, run }) {
  return <form className="pane-form" onSubmit={event => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const budget = data.get('budget')
    run({ type: 'configure', concurrency: Number(data.get('concurrency')), tokenBudget: budget === '' ? null : Number(budget) })
  }}>
    <label>{uiText("项目并发")}<input key={resources.concurrency} name="concurrency" type="number" min={1} max={64} defaultValue={resources.concurrency} required/></label>
    <label>{uiText("项目额度（token）")}<input key={resources.tokenBudget} name="budget" type="number" min={0} max={1_000_000_000} defaultValue={resources.tokenBudget ?? ''} placeholder={uiText("无限额")}/></label>
    <button className="pane-command" type="submit" disabled={disabled}>{uiText("保存额度")}</button>
  </form>
}

const workerModes = {
  manual: uiText('手动回写'),
  [mcpWorkerTransport]: uiText('MCP 会话 · ChatGPT 或 Codex'),
  [codexReadTransport]: uiText('本机 Codex · 只读研究'),
  [codexWriteTransport]: uiText('本机 Codex · 工作区开发'),
  external: uiText('其他外部 Worker'),
}
const workerCapabilities = { ...codexWorkerCapabilities, [mcpWorkerTransport]: Object.keys(managementCapabilities) }
const mcpAssignmentWait = uiText('等待已授权的 ChatGPT 或 Codex 会话领取')

function workerMode(worker) {
  if (worker?.dispatch !== 'external') return 'manual'
  return Object.hasOwn(workerCapabilities, worker.environment) ? worker.environment : 'external'
}

function ListenerStatus({ state, children }) {
  return <small className="management-listener-state" data-state={state}>{children}</small>
}

function WorkerFields({ worker, run, disabled, onDone, localWorker }) {
  const storedMode = workerMode(worker)
  const initialMode = worker || localWorker ? storedMode : mcpWorkerTransport
  const [mode, setMode] = useState(initialMode)
  const [name, setName] = useState(worker?.name ?? (initialMode === mcpWorkerTransport ? uiText('MCP 会话') : ''))
  const [model, setModel] = useState(worker?.model ?? (initialMode === mcpWorkerTransport ? 'default' : ''))
  const allowed = workerCapabilities[mode]
  const defaultCapabilities = mode === storedMode && worker ? worker.capabilities : allowed ?? []

  function chooseMode(next) {
    const preset = Object.hasOwn(workerCapabilities, next)
    if (!name.trim() || name === workerModes[mode] || (mode === mcpWorkerTransport && ['MCP 会话', uiText('MCP 会话')].includes(name))) {
      setName(next === mcpWorkerTransport ? uiText('MCP 会话') : preset ? workerModes[next] : '')
    }
    if (!model.trim() && preset) setModel('default')
    setMode(next)
  }

  return <form className="pane-form management-worker-form" onSubmit={async event => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const budget = data.get('budget')
    if (await run({ type: 'worker', id: worker?.id ?? creationId(), name, model,
      dispatch: mode === 'manual' ? 'manual' : 'external', environment: allowed ? mode : data.get('environment'),
      capabilities: data.getAll('capabilities'),
      scopeIds: itemIds(data.get('scopeIds')), concurrency: Number(data.get('concurrency')),
      tokenBudget: budget === '' ? null : Number(budget) })) onDone()
  }}>
    <label>{uiText("执行方式")}<Choice aria-label={uiText("执行方式")} value={mode} onValueChange={chooseMode}>
      {Object.entries(workerModes).filter(([value]) => localWorker || value === storedMode || !Object.hasOwn(codexWorkerCapabilities, value))
        .map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </Choice></label>
    <label>{uiText("执行资源名称")}<input name="name" maxLength={120} value={name} onChange={event => setName(event.target.value)} required/></label>
    <label>{mode === mcpWorkerTransport ? uiText('模型（调度标记）') : uiText('模型')}<input name="model" maxLength={120} value={model}
      onChange={event => setModel(event.target.value)} required/></label>
    {!allowed && <label>{uiText("执行环境")}<input key={mode} name="environment" maxLength={240}
      defaultValue={mode === storedMode ? worker?.environment : ''} required/></label>}
    <fieldset key={mode}><legend>{uiText("能力")}</legend>{(allowed ?? Object.keys(managementCapabilities)).map(id => <label key={id}>
      <input type="checkbox" name="capabilities" value={id} defaultChecked={defaultCapabilities.includes(id)}/>{managementCapabilities[id]}
    </label>)}</fieldset>
    <label>{uiText("限定空间 ID")}<input name="scopeIds" defaultValue={worker?.scopeIds.join(', ')} placeholder={uiText("留空表示适用全部空间")}/></label>
    <label>{uiText("资源并发")}<input name="concurrency" type="number" min={1} max={16} defaultValue={worker?.concurrency ?? 1} required/></label>
    <label>{uiText("资源额度（token）")}<input name="budget" type="number" min={0} max={1_000_000_000} defaultValue={worker?.tokenBudget ?? ''} placeholder={uiText("无限额")}/></label>
    <div className="pane-actions"><button type="button" className="pane-command" data-tone="muted" onClick={onDone}>{uiText("取消")}</button>
      <button className="pane-command" type="submit" disabled={disabled}>{uiText("保存资源")}</button></div>
  </form>
}

const executionPoolRoute = '/api/management/execution-pool'

function ExecutionPool() {
  const [pool, setPool] = useState(null)
  const [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false)
  const [readError, setReadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const request = useRef(null)

  const load = useCallback(async () => {
    if (request.current) return
    const read = {}
    request.current = read
    try {
      const result = await workspaceRequest(executionPoolRoute)
      if (request.current !== read) return
      setPool(result)
      setReadError('')
    } catch (error) {
      if (request.current === read) setReadError(error.message)
    } finally {
      if (request.current === read) request.current = null
    }
  }, [])

  useEffect(() => {
    const refresh = () => { if (!document.hidden) void load() }
    refresh()
    const timer = setInterval(refresh, 10000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      request.current = null
    }
  }, [load])

  const versionChanged = draft && pool.version !== draft.version
  const outdated = versionChanged || draft?.conflict
  const limit = draft ? draft.text.trim() === '' ? null : Number(draft.text) : null
  const validLimit = limit === null || Number.isInteger(limit) && limit >= 1 && limit <= 64

  async function save(event) {
    event.preventDefault()
    if (!draft || outdated || !validLimit || limit === pool.limit || request.current?.saving) return
    const write = { saving: true }
    request.current = write
    setSaving(true)
    setSaveError('')
    let refresh = false
    try {
      const result = await workspaceRequest(executionPoolRoute, { version: draft.version, limit })
      if (request.current !== write) return
      setPool(result)
      setDraft(null)
      setReadError('')
    } catch (error) {
      if (request.current !== write) return
      if (error.status === 409) {
        setDraft(previous => ({ ...previous, conflict: true }))
        refresh = true
      } else setSaveError(error.message)
    } finally {
      if (request.current === write) {
        request.current = null
        setSaving(false)
        if (refresh) void load()
      }
    }
  }

  function begin() {
    setDraft({ version: pool.version, text: pool.limit === null ? '' : String(pool.limit) })
    setSaveError('')
  }

  return <section className="management-execution-pool" aria-label={uiText("全局执行池")}>
    <h4>{uiText("全局执行池")}</h4>
    {!pool && !readError && <p className="inspect-hint" role="status">{uiText("正在读取外部 Worker 占用情况…")}</p>}
    {readError && <p className="management-warning" role="status">{readError}
      {' '}<button type="button" className="pane-command" disabled={saving} onClick={load}>{uiText("刷新状态")}</button>
    </p>}
    {pool && <>
      <p className="inspect-hint">{uiText("工作台所有项目的外部 Worker · ")}{pool.limit === null ? uiText('未设并发上限') : uiText`并发上限 ${pool.limit}`}</p>
      <dl className="management-pool-counts">
        <div><dt>{uiText("执行中")}</dt><dd>{pool.active}</dd></div>
        <div><dt>{uiText("退出中")}</dt><dd>{pool.draining}</dd></div>
        {pool.available !== null && <div><dt>{uiText("空余席位")}</dt><dd>{pool.available}</dd></div>}
      </dl>
      {pool.draining > 0 && <p className="inspect-hint">{uiText("退出中的进程仍占用席位。")}</p>}
      {pool.available === 0 && <p className="inspect-hint">{uiText("外部 Worker 领取新任务需等待席位。")}</p>}
      {pool.resources.length > 0 && <ul className="management-pool-resources" aria-label={uiText("模型与执行环境占用")}>
        {pool.resources.map(resource => <li key={JSON.stringify([resource.model, resource.environment])}>
          <strong>{[resource.model, resource.environment].filter(Boolean).join(' · ') || uiText('未登记模型与环境')}</strong>
          <small>{uiText("执行中 ")}{resource.active}{uiText(" · 退出中 ")}{resource.draining}</small>
        </li>)}
      </ul>}
      {draft ? <form className="pane-form management-pool-form" onSubmit={save}>
        <label>{uiText("外部 Worker 并发上限")}<input type="number" min={1} max={64} step={1} value={draft.text} disabled={saving}
          onChange={event => { setDraft({ ...draft, text: event.target.value }); setSaveError('') }}/></label>
        <p className="inspect-hint">{uiText("留空表示不限制全局并发。项目配额单独配置。")}</p>
        {outdated && <div className="management-warning" role="status">
          <span>{uiText("全局上限已更新，您的草稿已保留。")}</span>
          <button type="button" className="pane-command" disabled={saving}
            onClick={() => versionChanged ? setDraft({ version: pool.version, text: draft.text }) : load()}>
            {versionChanged ? uiText('以最新版本继续编辑') : uiText('读取最新上限')}
          </button>
        </div>}
        {saveError && <p className="management-warning" role="alert">{saveError}</p>}
        <div className="pane-actions">
          <button type="submit" className="pane-command" disabled={saving || outdated || !validLimit || limit === pool.limit}>
            {saving ? uiText('正在保存…') : uiText('保存全局上限')}
          </button>
          <button type="button" className="pane-command" data-tone="muted" disabled={saving} onClick={() => setDraft(null)}>{uiText("取消")}</button>
        </div>
      </form> : <button type="button" className="pane-command" onClick={begin}>{uiText("设置全局并发")}</button>}
    </>}
  </section>
}

const localWorkerRoute = '/api/management/local-worker'
const hookCheckLabels = {
  required: uiText('本机托管策略配置了钩子，Codex Worker 的默认隔离启动会停止。'),
  unreadable: uiText('无法读取本机托管策略，Codex Worker 的默认启动会停止。'),
}
const cliCheckLabels = {
  'not-found': uiText('工作台进程的 PATH 中未找到 Codex CLI。终端可以指定已安装的 CLI 路径。'),
  unreadable: uiText('工作台进程的 PATH 中有无法检查的目录。'),
}

const managedModeLabels = { assigned: uiText('派工'), discussion: uiText('讨论') }
const managedStateLabels = { starting: uiText('启动中'), listening: uiText('监听已连接'), stopping: uiText('停止中'), failed: uiText('启动或运行失败') }
const managedModes = worker => worker?.environment === codexReadTransport && worker.capabilities.includes('research')
  ? ['assigned', 'discussion'] : ['assigned']
const managedSessionActive = session => session.state !== 'failed'

export function localWorkerStartAction(snapshot, worker, mode, repositoryId, allowWorkspaceWrite) {
  if (snapshot?.availability?.cli !== 'found' || snapshot.availability.managedHooks !== 'not-detected' ||
      !nativeCodexWorker(worker) || !managedModes(worker).includes(mode) ||
      !snapshot.repositories.some(row => row.id === repositoryId) ||
      snapshot.sessions.some(row => row.workerId === worker.id && row.mode === mode && managedSessionActive(row))) return null
  const writable = worker.environment === codexWriteTransport
  if (writable && allowWorkspaceWrite !== true) return null
  return { action: 'start', workerId: worker.id, mode, repositoryId, ...(writable && { allowWorkspaceWrite: true }) }
}

function ManagedWorkerForm({ snapshot, workers, disabled, onSubmit, onCancel }) {
  const [workerId, setWorkerId] = useState(() => workers.length === 1 ? workers[0].id : '')
  const [repositoryId, setRepositoryId] = useState(() => snapshot.repositories.length === 1 ? snapshot.repositories[0].id : '')
  const [selectedMode, setSelectedMode] = useState('')
  const [writeConsent, setWriteConsent] = useState('')
  const worker = workers.find(row => row.id === workerId)
  const modes = worker ? managedModes(worker).filter(mode => !snapshot.sessions.some(row =>
    row.workerId === worker.id && row.mode === mode && managedSessionActive(row))) : []
  const mode = selectedMode || (modes.length === 1 ? modes[0] : '')
  const repository = snapshot.repositories.find(row => row.id === repositoryId)
  const consentKey = JSON.stringify([workerId, mode, repositoryId, repository?.directory])
  const writable = worker?.environment === codexWriteTransport
  const start = localWorkerStartAction(snapshot, worker, mode, repositoryId, writeConsent === consentKey)

  return <form className="pane-form management-local-worker-form" onSubmit={async event => {
    event.preventDefault()
    if (!disabled && start && await onSubmit(start)) onCancel()
  }}>
    <label>{uiText("执行资源")}<Choice aria-label={uiText("选择本机 Codex 执行资源")} value={workerId} disabled={disabled} onValueChange={value => {
      setWorkerId(value)
      setSelectedMode('')
      setWriteConsent('')
    }}>
      <option value="" disabled>{uiText("选择本机 Codex 资源")}</option>
      {workers.map(row => <option key={row.id} value={row.id}>{row.name} · {row.environment === codexWriteTransport ? uiText('可写') : uiText('只读')}</option>)}
    </Choice></label>
    <label>{uiText("监听模式")}<Choice aria-label={uiText("监听模式")} value={mode} disabled={disabled || !modes.length} onValueChange={value => {
      setSelectedMode(value)
      setWriteConsent('')
    }}>
      <option value="" disabled>{uiText("选择监听模式")}</option>
      {modes.map(value => <option key={value} value={value}>{managedModeLabels[value]}</option>)}
    </Choice></label>
    <label>{uiText("已绑定仓库")}<Choice aria-label={uiText("已绑定仓库")} value={repositoryId} disabled={disabled} onValueChange={value => {
      setRepositoryId(value)
      setWriteConsent('')
    }}>
      <option value="" disabled>{uiText("选择工作目录")}</option>
      {snapshot.repositories.map(row => <option key={row.id} value={row.id}>{row.directory}</option>)}
    </Choice></label>
    {writable && <label className="inspect-value-line management-local-worker-consent">
      <input type="checkbox" required checked={writeConsent === consentKey} disabled={disabled || !repository || !mode}
        onChange={event => setWriteConsent(event.target.checked ? consentKey : '')}/>{uiText("允许 Codex Worker 写入所选仓库")}</label>}
    <p className="inspect-hint">{uiText("启动后，Codex 会领取此模式下的合适任务并调用模型。")}</p>
    <div className="pane-actions">
      <button type="button" className="pane-command" data-tone="muted" disabled={disabled} onClick={onCancel}>{uiText("取消")}</button>
      <button type="submit" className="pane-command" disabled={disabled || !start}>{uiText("启动本机 Codex")}</button>
    </div>
  </form>
}

export function ManagedWorkerControls({ snapshot, workers, isSubmitting, readError, actionError, onSubmit }) {
  const [configuring, setConfiguring] = useState(false)
  const error = actionError || readError
  const check = snapshot?.availability
  const sessions = snapshot?.sessions ?? []
  const eligible = workers.filter(worker => nativeCodexWorker(worker) && managedModes(worker).some(mode =>
    !sessions.some(row => row.workerId === worker.id && row.mode === mode && managedSessionActive(row))))
  const ready = check?.cli === 'found' && check.managedHooks === 'not-detected'
  const canConfigure = ready && eligible.length > 0 && snapshot.repositories.length > 0
  return <section className="management-local-worker" aria-label={uiText("本机 Codex")}>
    {!snapshot && !error && <p className="inspect-hint" role="status">{uiText("正在检查本机 Codex…")}</p>}
    {error && <p className="management-warning" role="alert">{error}</p>}
    {check && <div role="status">
      {cliCheckLabels[check.cli] && <p className="management-warning">{cliCheckLabels[check.cli]}</p>}
      {hookCheckLabels[check.managedHooks] && <p className="management-warning">{hookCheckLabels[check.managedHooks]}</p>}
      {ready && !snapshot.repositories.length && <p className="inspect-hint">{uiText("可在「项目世界 → 仓库认知」绑定 Codex 使用的仓库。")}</p>}
      {ready && !workers.some(nativeCodexWorker) && <p className="inspect-hint">{uiText("登记本机 Codex 执行资源后即可启动监听。")}</p>}
    </div>}
    {sessions.length > 0 && <ul className="management-local-worker-sessions" aria-label={uiText("由工作台启动的监听")}>
      {sessions.map(row => {
        const key = `${row.workerId}:${row.mode}`
        const worker = workers.find(worker => worker.id === row.workerId)
        const directory = snapshot.repositories.find(repository => repository.id === row.repositoryId)?.directory
        const label = uiText`${worker?.name ?? row.workerId} · ${managedModeLabels[row.mode]}监听`
        return <li key={key} data-state={row.state}>
          <div className="management-local-worker-line">
            <span>{label}</span>
            <small>{managedStateLabels[row.state] ?? uiText('状态暂不可读')}</small>
            <button type="button" className="pane-command" disabled={isSubmitting || row.state === 'stopping'}
              aria-label={`${row.state === 'failed' ? uiText('清除失败记录') : uiText('停止')} ${label}`}
              onClick={() => onSubmit({ action: 'stop', workerId: row.workerId, mode: row.mode })}>
              {row.state === 'failed' ? uiText('清除失败记录') : uiText('停止')}
            </button>
          </div>
          {directory && <small className="management-local-worker-directory">{directory}</small>}
          {row.startedAt && <time dateTime={row.startedAt}>{new Date(row.startedAt).toLocaleString(uiLocale)}</time>}
          {row.error && <p className="management-warning">{row.error}</p>}
        </li>
      })}
    </ul>}
    {canConfigure && (configuring
      ? <ManagedWorkerForm snapshot={snapshot} workers={eligible} disabled={isSubmitting || Boolean(readError)} onSubmit={onSubmit}
        onCancel={() => setConfiguring(false)}/>
      : <button type="button" className="pane-command" disabled={isSubmitting || Boolean(readError)}
        onClick={() => setConfiguring(true)}>{uiText("启动 Codex 监听")}</button>)}
  </section>
}

function LocalWorkerRuntime({ projectId, workers }) {
  const route = projectUrl(localWorkerRoute, projectId)
  const [snapshot, setSnapshot] = useState(null)
  const [readError, setReadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [isSubmitting, setSubmitting] = useState(false)
  const scope = useRef(null)
  const busy = useRef(false)
  const sequence = useRef(0)

  useEffect(() => {
    const lifetime = new AbortController()
    scope.current = lifetime
    let reading = false
    async function read() {
      if (lifetime.signal.aborted || document.visibilityState === 'hidden' || reading || busy.current) return
      reading = true
      const version = ++sequence.current
      try {
        const reply = await workspaceRequest(route, undefined, { signal: lifetime.signal })
        if (!lifetime.signal.aborted && sequence.current === version) {
          setSnapshot(reply)
          setReadError('')
        }
      } catch (error) {
        if (!lifetime.signal.aborted && sequence.current === version) {
          setReadError(error.status === 404 ? uiText('当前工作台服务未提供本机 Codex 监听管理。')
            : error.message || uiText('暂时无法读取本机 Codex 状态。'))
        }
      } finally { reading = false }
    }
    read()
    const timer = setInterval(read, 4000)
    document.addEventListener('visibilitychange', read)
    return () => {
      lifetime.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', read)
    }
  }, [route])

  async function submit(action) {
    const lifetime = scope.current
    if (!lifetime || lifetime.signal.aborted || busy.current) return false
    busy.current = true
    sequence.current++
    setSubmitting(true)
    setActionError('')
    try {
      const reply = await workspaceRequest(route, action)
      if (lifetime.signal.aborted) return false
      setSnapshot(reply)
      setReadError('')
      return true
    } catch (error) {
      if (!lifetime.signal.aborted) setActionError(error.message || uiText('本机 Codex 操作未完成。'))
      return false
    } finally {
      busy.current = false
      if (!lifetime.signal.aborted) setSubmitting(false)
    }
  }

  return <ManagedWorkerControls {...{ snapshot, workers, isSubmitting, readError, actionError }} onSubmit={submit}/>
}

function Resources({ projectId, management, disabled, run, workerListeners, focusResources, localWorker }) {
  const [editId, setEditId] = useState(null)
  const [open, setOpen] = useState(false)
  const section = useRef(null)
  const resources = managementResources(management)
  const workers = management?.workers ?? []
  const selected = workers.find(worker => worker.id === editId)

  useLayoutEffect(() => {
    if (!focusResources || !section.current) return
    section.current.open = true
    section.current.scrollIntoView({ block: 'nearest' })
    section.current.querySelector('summary')?.focus({ preventScroll: true })
  }, [focusResources])

  return <details ref={section} className="pane-fold management-section" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{uiText("执行资源 ")}<small>{uiText("当前项目 ")}{resources.running.length}/{resources.concurrency}</small></summary>
    {open && localWorker && <LocalWorkerRuntime projectId={projectId} workers={workers}/>}
    {open && <ExecutionPool/>}
    <p>{uiText("已用 ")}{resources.usedTokens}{uiText(" · 预留 ")}{resources.reservedTokens} token</p>
    <ResourceFields {...{ resources, disabled, run }}/>
    {workers.map(worker => {
      const mode = workerMode(worker)
      const listener = workerListeners?.find(row => row.workerId === worker.id)
      const usage = resources.workerUsage.get(worker.id)
      return <div className="management-resource" key={worker.id}>
        <strong>{worker.name}</strong><small>{workerModes[mode]} · {worker.model}
          {!Object.hasOwn(workerCapabilities, mode) && ' · ' + worker.environment}</small>
        <small>{worker.capabilities.map(id => managementCapabilities[id]).join('、')}</small>
        <small>{uiText("已用 ")}{usage?.usedTokens ?? 0}{uiText(" · 预留 ")}{usage?.reservedTokens ?? 0}{uiText(" · 额度 ")}{worker.tokenBudget ?? uiText('不限')} token</small>
        {nativeCodexWorker(worker) && <div className="management-resource-listeners" aria-label={uiText("本机监听与执行")}>
          {[['assigned', uiText('派工')], ...(mode === codexReadTransport && worker.capabilities.includes('research') ? [['discussion', uiText('讨论')]] : [])]
            .map(([listenerMode, label]) => {
              const state = workerListenerState(workerListeners, worker.id, listenerMode)
              return <ListenerStatus key={listenerMode} state={state}>{label}{uiText("监听 ")}{listenerStateLabels[state]}</ListenerStatus>
            })}
          {listener?.running > 0 && <small>{uiText("执行中 ")}{listener.running}{uiText(" 项")}</small>}
        </div>}
        {worker.dispatch === 'external' && <small>Worker ID <code>{worker.id}</code></small>}
        <button className="pane-command" type="button" onClick={() => setEditId(worker.id)}>{uiText("编辑资源")}</button>
      </div>
    })}
    {editId !== null ? <WorkerFields key={editId} worker={selected} {...{ run, disabled, localWorker }} onDone={() => setEditId(null)}/>
      : <button type="button" className="pane-command" onClick={() => setEditId('')}>{uiText("登记执行资源")}</button>}
  </details>
}

function TaskFields({ scope, run, disabled }) {
  return <details className="pane-fold management-entry">
    <summary>{uiText("新建任务")}</summary>
    <form className="pane-form" onSubmit={async event => {
      event.preventDefault()
      const form = event.currentTarget
      const data = new FormData(form)
      if (await run({ type: 'enqueue', id: creationId(), title: data.get('title'), capability: data.get('capability'),
        scopeId: scope, contextIds: itemIds(data.get('contextIds')), estimatedTokens: Number(data.get('estimatedTokens')) })) form.reset()
    }}>
      <label>{uiText("任务名称")}<input name="title" maxLength={160} required/></label>
      <label>{uiText("所需能力")}<Choice aria-label={uiText("所需能力")} name="capability">{capabilityOptions()}</Choice></label>
      <label>{uiText("依据对象 ID")}<input name="contextIds"/></label>
      <label>{uiText("预计用量（token）")}<input name="estimatedTokens" type="number" min={0} max={1_000_000_000} defaultValue={0} required/></label>
      <button className="pane-command" type="submit" disabled={disabled}>{uiText("加入待分配任务")}</button>
    </form>
  </details>
}

function TaskResult({ job, disabled, run }) {
  return <details className="pane-fold management-entry">
    <summary>{uiText("回写结果")}</summary>
    <form className="pane-form" onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      run({ type: data.get('status'), id: job.id, result: data.get('result'),
        evidenceIds: itemIds(data.get('evidenceIds')), usedTokens: Number(data.get('usedTokens')) })
    }}>
      <label>{uiText("结果状态")}<Choice aria-label={uiText("结果状态")} name="status"><option value="complete">{uiText("完成")}</option><option value="fail">{uiText("失败")}</option></Choice></label>
      <label>{uiText("结果说明")}<textarea name="result" maxLength={12000} rows={3} required/></label>
      <label>{uiText("证据对象 ID")}<input name="evidenceIds"/></label>
      <label>{uiText("实际用量（token）")}<input type="number" name="usedTokens" min={0} max={1_000_000_000} defaultValue={0} required/></label>
      <button className="pane-command" type="submit" disabled={disabled}>{uiText("保存结果")}</button>
    </form>
  </details>
}

const executionExitLabels = { complete: uiText('完成'), fail: uiText('失败'), pause: uiText('暂停'), interrupt: uiText('中断'), cancel: uiText('取消') }
const executionFileLabels = { added: uiText('新增'), modified: uiText('修改'), deleted: uiText('删除') }

function ExecutionReceipt({ receipt, archived, usedTokens = receipt?.usedTokens }) {
  const phase = executionPhases[receipt?.phase]
  return <div className="management-execution-receipt">
    {receipt && <p className="management-execution-phase">
      {phase && <strong>{archived ? uiText('末阶段 ') : ''}{phase}</strong>}
      {archived && <span>{uiText("依据 r")}{receipt.basisRevision}</span>}
      {receipt.updatedAt && <time dateTime={receipt.updatedAt}>{uiText("更新于 ")}{new Date(receipt.updatedAt).toLocaleString(uiLocale)}</time>}
    </p>}
    {(receipt?.commands > 0 || receipt?.tools > 0 || usedTokens !== undefined) && <p className="management-execution-counts">
      {receipt?.commands > 0 && <span>{uiText("命令 ")}{receipt.commands}</span>}
      {receipt?.failedCommands > 0 && <span className="management-warning">{uiText("失败 ")}{receipt.failedCommands}</span>}
      {receipt?.tools > 0 && <span>{uiText("工具调用 ")}{receipt.tools}</span>}
      {usedTokens !== undefined && <span>{uiText("已报告 ")}{usedTokens.toLocaleString(uiLocale)} token</span>}
    </p>}
    {receipt?.files?.length > 0 && <ul className="management-execution-files" aria-label={uiText("执行端报告的文件变更")}>
      {receipt.files.map(file => <li key={`${file.kind}:${file.path}`}>
        <span data-change={file.kind}>{executionFileLabels[file.kind]}</span><code>{file.path}</code>
      </li>)}
    </ul>}
  </div>
}

function TaskExecution({ job, progress }) {
  const history = job.activity?.filter(entry => entry.execution || entry.usedTokens !== undefined).reverse() ?? []
  if (!progress && !history.length) return null
  return <div className="management-task-execution">
    {progress && <ExecutionReceipt receipt={progress}/>}
    {history.length > 0 && <details className="pane-fold management-execution-history">
      <summary>{uiText("执行记录 · ")}{history.length}</summary>
      <ol>{history.map((entry, index) => <li key={`${entry.action}:${entry.at}:${index}`}>
        <p className="management-execution-event">
          <strong>{executionExitLabels[entry.action] ?? uiText('执行结束')}</strong>
          <time dateTime={entry.at}>{new Date(entry.at).toLocaleString(uiLocale)}</time>
        </p>
        <ExecutionReceipt receipt={entry.execution} archived usedTokens={entry.usedTokens}/>
      </li>)}</ol>
    </details>}
  </div>
}

function AssignmentDirectory({ repository }) {
  return repository && <p className="management-assignment-directory">{uiText("工作目录 ")}<code>{repository.directory}</code></p>
}

function sameRepository(a, b) {
  return a?.id === b?.id && a?.directory === b?.directory && a?.bindingId === b?.bindingId
}

function assignmentRepositories(job, worker, repositories) {
  const existing = !taskBasisChange(job) && assignmentMatchesWorker(job.assignment, worker) && job.assignment.repository
  return repositories?.filter(row => !existing || !sameRepository(row, existing)) ?? []
}

export function TaskAssignmentForm({ job, candidates, disabled, run, workerListeners, repositories, repositoriesError, localWorker = true }) {
  const [workerId, setWorkerId] = useState('')
  const [pickedRepository, setPickedRepository] = useState(null)
  const worker = candidates.find(row => row.id === workerId)
  const writable = worker?.environment === codexWriteTransport
  const currentRepositories = repositoriesError ? undefined : repositories
  const offered = writable ? assignmentRepositories(job, worker, currentRepositories) : []
  const repository = offered.find(row => sameRepository(row, pickedRepository))
  const lostSelection = writable && currentRepositories && pickedRepository && !repository
  const canAssign = worker && (!writable || currentRepositories && !lostSelection && (!currentRepositories.length || repository?.bindingId))
  const directoryNotice = repositoriesError ? uiText('无法读取项目文件夹，暂不能确认可写分配。')
    : !currentRepositories ? uiText('正在读取项目文件夹…')
      : repository && !repository.bindingId ? uiText('当前服务暂无法核实这个文件夹的绑定。')
      : !currentRepositories.length && !lostSelection ? uiText('此项目未添加文件夹，将使用执行端指定的目录。') : ''

  if (!candidates.length && !job.assignment) return null
  async function assign(event) {
    event.preventDefault()
    if (disabled || !canAssign) return
    const form = event.currentTarget
    if (await run({
      type: 'assign', id: job.id, workerId: worker.id, decisionId: creationId(), reason: form.elements.reason.value,
      ...(repository && { repositoryId: repository.id, repositoryBindingId: repository.bindingId }),
    })) {
      form.reset()
      setWorkerId('')
      setPickedRepository(null)
    }
  }
  return <>
    {candidates.length > 0 && <details className="pane-fold">
      <summary>{job.assignment ? uiText('按当前状态重新分配') : uiText('分配给 Worker')}</summary>
      <form className="pane-form" onSubmit={assign}>
        <label>{uiText("执行资源")}<Choice aria-label={uiText("执行资源")} required value={worker?.id ?? ''} disabled={disabled} onValueChange={value => {
          const selected = candidates.find(row => row.id === value)
          const folders = selected?.environment === codexWriteTransport && currentRepositories?.length === 1
            ? assignmentRepositories(job, selected, currentRepositories) : []
          setWorkerId(selected?.id ?? '')
          setPickedRepository(folders[0] ?? null)
        }}>
          <option value="" disabled>{uiText("选择 Worker")}</option>
          {candidates.map(row => {
            const state = row.environment !== codexWriteTransport && nativeCodexWorker(row)
              && workerListenerState(workerListeners, row.id, 'assigned')
            const environment = row.environment === mcpWorkerTransport ? 'ChatGPT / Codex' : row.environment
            return <option key={row.id} value={row.id}>{row.name} · {row.model} · {environment}
              {state && uiText` · 派工监听${listenerStateLabels[state]}`}</option>
          })}
        </Choice></label>
        {writable && currentRepositories?.length > 0 && <>
          <label>{uiText("工作目录")}<Choice aria-label={uiText("工作目录")} required value={repository?.id ?? ''} disabled={disabled} onValueChange={id => {
            setPickedRepository(offered.find(row => row.id === id) ?? null)
          }}>
            <option value="" disabled>{uiText("选择项目文件夹")}</option>
            {offered.map(row => <option key={row.id} value={row.id}>{row.directory}</option>)}
          </Choice></label>
          <p className="inspect-hint">{uiText("本次分配限定在所选目录。")}</p>
        </>}
        {writable && directoryNotice && <p className={repositoriesError ? 'management-warning' : 'inspect-hint'} role="status">
          {directoryNotice}
        </p>}
        {lostSelection && <p className="management-warning" role="status">{uiText("原选目录已变更。")}{currentRepositories.length ? uiText('请选择当前项目文件夹。') : <button type="button" className="pane-command" disabled={disabled}
            onClick={() => setPickedRepository(null)}>{uiText("改用执行端指定目录")}</button>}
        </p>}
        {localWorker && nativeCodexWorker(worker) && !writable && <p className="inspect-hint">{uiText("可先确认分配。派工监听接入后会自动领取，也可在终端单次执行。")}</p>}
        {worker?.environment === mcpWorkerTransport && <p className="inspect-hint">{uiText("确认分配后，由已授权的 ChatGPT 或 Codex 会话领取。")}</p>}
        <label>{uiText("分配理由")}<input name="reason" maxLength={1000} disabled={disabled}/></label>
        <button type="submit" className="pane-command" disabled={disabled || !canAssign}>{uiText("确认分配")}</button>
      </form>
    </details>}
    {job.assignment && <CommandButton {...{ disabled, run }} command={() => ({
      type:'unassign', id:job.id, decisionId:creationId(),
    })}>{uiText("撤回分配")}</CommandButton>}
  </>
}

function TaskWriteback({ job, changedBasis, nodes, onLocate, onReviewWriteback }) {
  const [opening, setOpening] = useState(false)
  const inFlight = useRef(false)
  const draft = job.result?.writeback
  if (!draft) return null
  const applied = draft.appliedRevision !== undefined
  const title = applied ? uiText`写回已采纳 · r${draft.appliedRevision}` : changedBasis ? uiText('写回需要重新验证') : uiText('写回待审阅')
  const counts = [draft.evidence?.length && uiText`${draft.evidence.length} 条证据`, draft.ir?.length && uiText`${draft.ir.length} 个 IR 对象`,
    draft.experiments?.length && uiText`${draft.experiments.length} 个实验`].filter(Boolean).join(' · ')
  async function review() {
    if (inFlight.current) return
    inFlight.current = true
    setOpening(true)
    try { await onReviewWriteback(job.id) }
    finally { inFlight.current = false; setOpening(false) }
  }
  return <section className="management-writeback" aria-label={uiText("任务写回")}>
    <p><strong>{title}</strong>
      {counts && <small>{counts}</small>}</p>
    {applied ? <LocationList ids={[...new Set([...(draft.irIds ?? []), ...(draft.experimentIds ?? [])])]} {...{ nodes, onLocate }}/>
    : !changedBasis && onReviewWriteback && <button type="button" className="pane-command" disabled={opening} onClick={review}>
      {opening ? uiText('正在打开审阅…') : uiText('审阅拟议写回')}</button>}
  </section>
}

function assignedWorkerWait({ job, worker, management, workerListeners, localWorker }) {
  if (job.assignment.environment === mcpWorkerTransport) return mcpAssignmentWait
  if (!nativeCodexWorker(worker)) return uiText('已分配，等待指定 Worker 领取')
  const state = workerListenerState(workerListeners, worker.id, 'assigned')
  if (state === 'offline') return localWorker ? uiText('派工监听未连接，可启动监听或在终端单次执行') : uiText('等待外部 Codex 执行端接入')
  if (state === 'unknown') return uiText('已分配，派工监听状态暂不可读')
  const repository = job.assignment.repository
  if (repository) {
    const targets = workerListeners.find(row => row.workerId === worker.id)?.assignedRepositoryIds
    if (!targets?.includes(repository.id)) return targets?.length ? uiText('已连接的派工监听使用其他工作目录') : uiText('派工监听的工作目录尚未核实')
  }
  if (!availableWorkers(management, job).some(row => row.id === worker.id)) return uiText('监听已连接，等待项目执行资源')
  if (state === 'busy') return uiText('派工监听忙碌，等待领取')
  return uiText('派工监听空闲，等待领取')
}

function Tasks({ management, scope, run, disabled, nodes, onLocate, workers, messages, onLocateMessage,
  focusTaskId, executions, workerListeners, onReviewWriteback, repositories, repositoriesError, localWorker }) {
  const tasks = management?.tasks ?? []
  const decisions = management?.decisions ?? []
  const [limit, setLimit] = useState(12)
  const visible = tasks.slice(-limit).reverse()
  const focusTask = focusTaskId && tasks.find(task => task.id === focusTaskId)
  const { section, focused } = useDisclosureFocus(focusTask?.id)
  if (focusTask && !visible.includes(focusTask)) visible.unshift(focusTask)
  return <details ref={section} className="pane-fold management-section">
    <summary>{uiText("执行任务 ")}<small>{tasks.length}</small></summary>
    <p>{uiText("外部执行端自行执行并回写状态与结果。")}</p>
    <TaskFields {...{ scope, run, disabled }}/>
    {visible.map(job => {
      const leased = job.status === 'running' || job.status === 'paused'
      const owner = workers.get(job.workerId)
      const pendingOwner = job.status === 'queued' && job.assignment && workers.get(job.assignment.workerId)
      const registrationChanged = job.status === 'queued' && job.assignment && !matchingWorkers(management, job)
        .some(worker => assignmentMatchesWorker(job.assignment, worker))
      const badDirectory = job.assignment && !taskRepositoryCurrent(job, repositories)
      const external = owner?.dispatch === 'external'
      const progress = liveExecutionForTask(job, executions?.get(job.id))
      const interrupted = job.status === 'paused' && job.activity?.at(-1)?.action === 'interrupt'
      const change = taskBasisChange(job)
      const review = decisions.findLast(row => row.taskReview?.taskId === job.id && row.taskReview.observed.revision === change?.revision)?.taskReview
      const requestId = job.discussion?.requestId
      const discussionMessage = requestId && (messages.has(requestId) ? requestId : messages.has(job.id) ? job.id : undefined)
      const missingInputs = job.status === 'queued' && !taskInputsAvailable(job, nodes)
      const canAssign = !job.assignment && matchingWorkers(management, job).some(worker => worker.dispatch !== 'external')
      const action = (type, label) => <CommandButton {...{ disabled, run }} command={{ type, id: job.id }}>{label}</CommandButton>
      return <details className="pane-fold management-entry" key={job.id} ref={job.id === focusTaskId ? focused : undefined}>
        <summary>{job.title} <small>{taskStates[job.status]}</small></summary>
        <p>{managementCapabilities[job.capability]} · {owner?.name ?? pendingOwner?.name ?? uiText('待分配')}{job.basisRevision !== undefined && uiText` · 依据 r${job.basisRevision}`}</p>
        <AssignmentDirectory repository={job.assignment?.repository}/>
        {job.status === 'queued' && job.assignment && <p className={registrationChanged || badDirectory ? 'management-warning' : 'inspect-hint'}>
          {registrationChanged ? uiText('Worker 登记已变化，等待重新分配') : change ? uiText('分配依据已变化，等待重新确认')
            : badDirectory ? job.assignment.repository ? uiText('原工作目录已解除绑定，请重新分配') : uiText('原分配未指定项目文件夹，请重新分配')
              : job.assignment.environment === codexWriteTransport && (repositoriesError || repositories === undefined)
                ? repositoriesError ? uiText('暂无法核实项目工作目录') : uiText('正在确认项目工作目录')
                : assignedWorkerWait({ job, worker: pendingOwner, management, workerListeners, localWorker })}
          {' · r' + job.assignment.basisRevision}
        </p>}
        <p>{uiText("任务 ID ")}<code>{job.id}</code></p>
        {discussionMessage && onLocateMessage && <button className="pane-command" type="button"
          onClick={() => onLocateMessage(discussionMessage)}>{uiText("查看讨论")}</button>}
        {interrupted && <p className="management-warning">{uiText("执行端失联，任务已暂停。")}</p>}
        <TaskExecution job={job} progress={progress}/>
        <LocationList ids={job.contextIds} {...{ nodes, onLocate }}/>
        {change && <><p className="management-warning">{change.purposeChanged ? uiText('项目主旨发生变化')
          : change.expiredIds?.length ? uiText('任务依据已过期') : uiText('任务依据发生变化')} · r{change.revision}</p>
          <LocationList ids={change.contextIds} {...{ nodes, onLocate }}/></>}
        <div className="pane-actions">
          {job.status === 'queued' && (missingInputs ? <span>{uiText("任务依据或目标空间已移除")}</span>
            : canAssign && !job.discussion ? action('start', uiText('分配并开始'))
              : job.discussion && <span>{discussionWorkerWait(management, job, nodes, workerListeners)}</span>)}
          {job.status === 'running' && action('pause', uiText('登记暂停'))}
          {job.status === 'paused' && !change && (external ? <span>{uiText("由原执行端继续")}</span> : action('resume', uiText('登记继续')))}
          {(job.status === 'queued' || leased) && action('cancel', uiText('取消任务'))}
        </div>
        {job.status === 'paused' && badDirectory && <p className="management-warning">
          {job.assignment.repository ? uiText('原工作目录已解除绑定') : uiText('原分配未指定项目文件夹')}{uiText("，恢复原任务前需确认原执行条件。")}</p>}
        {job.status === 'queued' && !job.discussion && <TaskAssignmentForm {...{ job, disabled, run, workerListeners, repositories, repositoriesError, localWorker }}
          candidates={assignableWorkers(management, job, nodes, repositories)}/>}
        {job.status === 'paused' && change && <BasisReviewForm task={job} {...{ run, disabled }}/>}
        {leased && !external && <TaskResult {...{ job, disabled, run }}/>}
        {job.result && <>
          {change && job.status !== 'cancelled' && <p className="management-warning">
            {['keep-result', 'discard-result'].includes(review?.disposition) ? basisDispositions[review.disposition] : uiText('结果基于旧版本，等待复核')}
          </p>}
          <p className="management-result">{job.result.text}</p>
          {job.result.writeback && <TaskWriteback changedBasis={change ?? job.result.basisChange} {...{ job, nodes, onLocate, onReviewWriteback }}/>}
          <LocationList ids={job.result.evidenceIds} {...{ nodes, onLocate }}/>
          {change && !review && ['completed', 'failed'].includes(job.status) && <BasisReviewForm task={job} {...{ run, disabled }}/>}
        </>}
      </details>
    })}
    {tasks.length > limit && <button type="button" className="pane-command" onClick={() => setLimit(n => n + 12)}>{uiText("更早的任务")}</button>}
  </details>
}

const modelReviewLabels = {
  disabled: uiText('持续观察已关闭'),
  waiting: uiText('等待新的观察记录'),
  ready: uiText('等待本机 Codex 领取'),
  reasoning: uiText('本机 Codex 正在评估'),
  proposed: uiText('补充判断待审阅'),
  failed: uiText('本机评估失败'),
  stale: uiText('评估依据已过期'),
  unavailable: uiText('暂时无法读取状态'),
  loading: uiText('正在读取状态…'),
}

function ModelReviewMonitor({ projectId, onOpenModelProposal }) {
  const [review, setReview] = useState({ state: 'loading' })
  useEffect(() => {
    let timer, inFlight = false, active = true
    const url = projectUrl('/api/management/model-review', projectId)
    async function read() {
      if (!active || inFlight || document.hidden) return
      inFlight = true
      try {
        const result = await workspaceRequest(url)
        if (active && !document.hidden) setReview(Object.hasOwn(modelReviewLabels,result?.state) ? result : { state:'unavailable' })
      } catch {
        if (active && !document.hidden) setReview({ state:'unavailable' })
      } finally {
        inFlight = false
        if (active && !document.hidden) timer = setTimeout(read,5000)
      }
    }
    function refresh() {
      clearTimeout(timer)
      void read()
    }
    refresh()
    document.addEventListener('visibilitychange',refresh)
    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange',refresh)
    }
  }, [projectId])

  const { state, basisRevision, proposalId } = review
  return <div className="management-model-review" data-state={state}>
    <p role="status"><span>{uiText("本机模型评估")}</span><strong>{modelReviewLabels[state]}</strong>
      {validRevision(basisRevision) && <small>{uiText("依据 r")}{basisRevision}</small>}</p>
    {onOpenModelProposal && proposalId && (state === 'proposed' || state === 'stale') &&
      <button className="pane-command" type="button" onClick={()=>onOpenModelProposal(proposalId)}>
        {state==='proposed' ? uiText('查看待审提案') : uiText('查看提案')}</button>}
  </div>
}

export function ManagementPanel({ world, onCommand, onLocate, onClose, onLocateMessage, onOpenModelProposal, onOpenWorker, onReviewWriteback,
  onOpenDecision, onInspectQuestion, focusTaskId, focusDecisionId, focusResources, executions, workerListeners, executionPool,
  repositories: projectSources, repositoriesError, scope = null, mode = 'manager', localWorker = true }) {
  const inFlight = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [checkedAgenda, setCheckedAgenda] = useState(null)
  const management = world.management
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const messages = new Set(world.messages.map(message => message.id))
  const workers = new Map((management?.workers ?? []).map(worker => [worker.id, worker]))
  const repositories = repositoriesError ? undefined : projectSources?.filter(row => row.scope !== undefined)
  const needsHistoricalAgenda = useMemo(() => mode === 'manager' && (managementNeedsConflictHistory(world) ||
    world.nodes.some(node => sweepEvidenceSources(node)?.[1].experimentReference.projectId === world.id)), [mode, world])
  const agendaKey = needsHistoricalAgenda ? JSON.stringify([world.id, world.revision, executionPool,
    workerListeners?.map(({ workerId, state, modes, assignedRepositoryIds }) => [workerId, state, modes, assignedRepositoryIds]),
    repositories?.map(({ id, bindingId }) => [id, bindingId])]) : null
  useEffect(() => {
    if (!agendaKey || checkedAgenda?.key === agendaKey) return
    const request = new AbortController()
    const url = projectUrl(`/api/management/agenda?revision=${world.revision}`, world.id)
    workspaceRequest(url, undefined, { signal: request.signal }).then(({ revision, decision }) => {
      if (!request.signal.aborted) setCheckedAgenda({ key: agendaKey, decision: revision === world.revision ? decision : undefined })
    }).catch(() => {
      if (!request.signal.aborted) setCheckedAgenda({ key: agendaKey })
    })
    return () => request.abort()
  }, [agendaKey, checkedAgenda?.key, world.id, world.revision])
  const checkingAgenda = agendaKey && checkedAgenda?.key !== agendaKey
  const agendaReady = !agendaKey || (checkedAgenda?.key === agendaKey && Boolean(checkedAgenda.decision))
  const suggestion = mode === 'manager' ? (agendaKey && checkedAgenda?.key === agendaKey && checkedAgenda.decision) ||
    reviewProject(world, { executionPool, workerListeners, executionRepositories: repositories }) : null
  const readyToAssign = suggestion ? (management?.tasks ?? []).flatMap(task => {
    if (taskAssignmentCurrent(management, task, repositories)) return []
    const candidates = assignableWorkers(management, task, nodes, repositories)
    return candidates.length ? [{ task, native: candidates.filter(row => row.environment !== codexWriteTransport && nativeCodexWorker(row)) }] : []
  }) : []
  const reviewTask = suggestion?.proposal?.taskId && management?.tasks.find(task => task.id === suggestion.proposal.taskId)
  const disabled = pending || !onCommand
  async function run(command) {
    if (inFlight.current || !onCommand) return false
    inFlight.current = true
    setPending(true)
    setError('')
    try {
      await onCommand(command)
      return true
    } catch (failure) {
      setError(failure?.message || uiText('管理操作保存失败。'))
      return false
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }
  async function recordCurrentReview() {
    const id = creationId()
    if (agendaReady && await run({ type: 'review', id })) onOpenDecision?.(id)
  }
  const title = mode === 'manager' ? 'Manager' : 'Worker'
  return <WorkspacePane title={title} onClose={onClose} className="management-panel" aria-label={title}>
    {error && <p role="alert" className="management-warning">{error}</p>}
    {suggestion ? <>
      <Purpose purpose={suggestion.purpose}/>
      <h3>{suggestion.proposal?.title ?? (suggestion.action === 'ready' ? uiText('有任务可安排') : uiText('等待'))}</h3>
      <p>{suggestion.reason}</p>
      {checkingAgenda ? <p className="inspect-hint" role="status">{uiText("正在核对历史依据。")}</p>
        : !agendaReady && <div className="pane-actions">
          <p className="inspect-hint" role="status">{uiText("暂时无法核对历史依据。")}</p>
          <button type="button" className="pane-command" onClick={() => setCheckedAgenda(null)}>{uiText("重试核对")}</button>
        </div>}
      {suggestion.proposal?.reopensDecisionId && onOpenDecision &&
        <button type="button" className="pane-command" onClick={() => onOpenDecision(suggestion.proposal.reopensDecisionId)}>{uiText("查看此前评价")}</button>}
      <DecisionExecution execution={suggestion.execution} historical={false}/>
      <QuestionReviewLink world={world} proposal={suggestion.proposal} onInspectQuestion={onInspectQuestion}/>
      <LocationList ids={suggestion.proposal?.contextIds} {...{ nodes, onLocate }}/>
      {reviewTask && <BasisReviewForm key={reviewTask.id} task={reviewTask} {...{ run, disabled }}/>}
      {onOpenWorker && readyToAssign.length > 0 && <div className="pane-actions" aria-label={uiText("可分配任务")}>
        {readyToAssign.slice(0,4).map(({ task, native }) => {
          const state = native.length && workerListenerReadiness(workerListeners, native, 'assigned')
          const label = state === 'offline' ? uiText('等待派工监听') : state && uiText`派工监听 ${listenerStateLabels[state]}`
          return <button key={task.id} type="button" className="pane-command management-assign-task" onClick={() => onOpenWorker(task.id)}>
            <span>{uiText("分配 ")}{task.title}</span>{label && <ListenerStatus state={state}>{label}</ListenerStatus>}
          </button>
        })}
      </div>}
      <label className="inspect-value-line">{uiText("持续观察项目变化")}<input type="checkbox" checked={Boolean(management?.reviewEnabled)} disabled={disabled}
          onChange={event=>run({type:'observe',enabled:event.target.checked})}/></label>
      {management?.reviewEnabled&&<>
        <p className="inspect-hint" role="status">{management.observation?uiText('正在积累项目变化'):uiText('等待项目变化')}</p>
        <ModelReviewMonitor key={world.id} projectId={world.id} onOpenModelProposal={onOpenModelProposal}/>
      </>}
      <button type="button" className="pane-command" disabled={disabled || !agendaReady} onClick={recordCurrentReview}>{uiText("记录当前判断")}</button>
      <DecisionHistory key={world.id} decisions={management?.decisions ?? []}
        {...{ world, focusDecisionId, run, disabled, nodes, onLocate, scope, messages, onLocateMessage, onOpenWorker, onInspectQuestion }}/>
    </> : <>
      <Resources key={world.id} projectId={world.id} {...{ management, disabled, run, workerListeners, focusResources, localWorker }}/>
      <Tasks key={world.id} {...{ management, scope, run, disabled, nodes, onLocate, workers, messages, onLocateMessage,
        focusTaskId, executions, workerListeners, onReviewWriteback, repositories, repositoriesError, localWorker }}/>
    </>}
  </WorkspacePane>
}
