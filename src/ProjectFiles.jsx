import { uiText, uiLocale } from './i18n.mjs'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSelection } from '@canvas-harness/react'
import { workspaceRequest } from './Collaboration.jsx'
import { projectUrl } from './session.mjs'
import { Glyph } from './Glyph.jsx'
import { Choice } from './Choice.jsx'
import { WorkspaceChanges, WorkspaceImpact, WorkspacePane } from './WorkspacePane.jsx'
import { CanvasStructureMap, structureBounds, structureRoutes } from './CanvasStructureMap.jsx'
import { BranchExperimentTrace } from './BranchExperimentTrace.jsx'
import { ExperimentOutputComparison, ExperimentRerun } from './Experiment.jsx'
import { experimentEventParameters, formatExperimentValue } from './experiment.mjs'
import { comparisonLabel } from './experiment-trace-comparison.mjs'
import { readExperimentArchive, rerunEvidencePatch, saveBranchExperimentComparison } from './experiment-workflow.mjs'
import { defaultPlacement, resolveObject } from './project.mjs'

import { ResearchContent } from './ResearchContent.jsx'
import { titleOf, semanticRelationLabels } from './ui-labels.mjs'

const dateFormat = new Intl.DateTimeFormat(uiLocale,{dateStyle:'short',timeStyle:'short'})
export function ProjectFiles({ view, session, folders, onAddFolder, onLocate, onSwitch, onClose }) {
  const [projects, setProjects] = useState([])
  const [title, setTitle] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const file = useRef(null)
  const { world } = view
  useEffect(() => {
    let live = true
    workspaceRequest('/api/projects').then(result=>{if(live)setProjects(result.projects)})
      .catch(error=>{if(live)setError(error.message)})
    return () => { live = false }
  }, [world.id])

  async function run(action) {
    setError('')
    setBusy(true)
    try { await action() }
    catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }

  async function create(document) {
    if (!await session.save() || session.hasUnsaved()) throw Error(uiText('请先保存当前项目。'))
    const importedTitle = document?.document?.title ?? document?.title
    const created = await workspaceRequest('/api/projects', { id: crypto.randomUUID(), title: (importedTitle||title).trim().slice(0,160), document })
    await onSwitch(created.id)
    setTitle('')
  }

  async function exportProject() {
    if (!await session.save() || session.hasUnsaved()) throw Error(uiText('请先保存当前项目。'))
    const bundle = await workspaceRequest(`/api/projects/${encodeURIComponent(world.id)}/export`)
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle,null,2)],{type:'application/json'}))
    const name = world.title.replace(/[\\/:*?"<>|]/g,'_') || 'agentlivecanvas'
    const link = Object.assign(document.createElement('a'),{href:url,download:`${name}.workbench.json`})
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),1000)
  }

  return <WorkspacePane title={uiText("项目")} onClose={onClose}>
    {onAddFolder && <section className="pane-section" aria-label={uiText("当前项目的文件夹")}>
      <div className="pane-actions">
        <h3>{uiText("项目文件夹")}</h3>
        <button className="pane-command" type="button" disabled={Boolean(folders.pending)} onClick={() => onAddFolder(null)}>
          <Glyph name="folder-add" size={15}/>{folders.pending?.action === 'choose' ? uiText('正在添加…') : uiText('添加文件夹')}
        </button>
      </div>
      {folders.readError && <p className="pane-alert" role="status">{folders.readError}</p>}
      {folders.commandError && <p className="pane-alert" role="alert">{folders.commandError.message}</p>}
      {folders.sources?.length > 0 && <ul className="inspect-list project-folder-list">{folders.sources.map(source => {
        const name = source.directory.split(/[\\/]/).filter(Boolean).at(-1) ?? source.directory
        const nodeExists = world.nodes.some(node => node.id === source.id)
        return <li key={source.id} className="inspect-value-line">
          <span className="inspect-item-text"><strong>{name}</strong><small title={source.directory}>{source.directory}</small></span>
          {nodeExists && <button className="pane-command" type="button" aria-label={uiText`定位 ${name} 的仓库观察`} onClick={() => onLocate(source.id)}>
            <Glyph name="locate" size={14}/>
          </button>}
          <button className="pane-command" type="button" data-tone="muted" disabled={Boolean(folders.pending)}
            title={uiText("从项目移除文件夹并停止监测，保留本机文件和已记录证据")}
            aria-label={uiText`从项目移除 ${source.directory}`} onClick={() => folders.run({ action: 'detach', id: source.id })}>{uiText("移除")}</button>
        </li>
      })}</ul>}
      {folders.sources?.length === 0 && !folders.pending && <p className="inspect-hint">{uiText("当前项目还没有文件夹。")}</p>}
    </section>}
    <ul className="inspect-list">{projects.map(project=>{
      const current = project.id === world.id
      const row = <><Glyph name={project.branchOf ? 'relation' : 'note'} size={16}/><span className="inspect-item-text">
        <strong>{project.title}</strong>
        <small>r{project.revision}{current ? uiText(' · 当前项目') : ''}{project.branchOf ? uiText(' · 研究分支') : ''}</small>
      </span></>
      return <li key={project.id}>{current ? <div className="inspect-item" aria-current="true">{row}</div>
        : <button className="inspect-item" type="button" disabled={busy} onClick={()=>run(()=>onSwitch(project.id))}>{row}</button>}</li>
    })}</ul>
    <form className="pane-form" onSubmit={event=>{event.preventDefault();void run(()=>create())}}>
      <label>{uiText("新项目名称")}<input value={title} maxLength={160} onChange={event=>setTitle(event.target.value)}/></label>
      <button className="pane-command" type="submit" disabled={busy || !title.trim()}>{uiText("创建项目")}</button>
    </form>
    <div className="pane-actions">
      <button className="pane-command" type="button" disabled={busy} onClick={()=>file.current?.click()}>{uiText("导入项目副本")}</button>
      <button className="pane-command" type="button" disabled={busy} onClick={()=>run(exportProject)}>{uiText("导出当前项目及附件")}</button>
    </div>
    <input type="file" ref={file} hidden accept=".json,application/json" onChange={event=>{
      const chosen=event.target.files?.[0];event.target.value=''
      if(chosen)void run(async()=>create(JSON.parse(await chosen.text())))
    }}/>
    {error&&<p className="pane-alert" role="alert">{error}</p>}
  </WorkspacePane>
}

function changeSelectionKey({ collection, id, operation }, field) {
  const row = collection === 'positions' && operation !== 'update' ? 'nodes' : collection
  return JSON.stringify([row, id, field])
}

function changeSelectionPayload(keys) {
  const rows = new Map()
  for (const key of keys) {
    const [collection, id, field] = JSON.parse(key)
    const rowKey = changeSelectionKey({ collection, id, operation: 'update' })
    const row = rows.get(rowKey) ?? { collection, id }
    if (field !== null) (row.fields ??= []).push(field)
    rows.set(rowKey, row)
  }
  return { selectedChanges: [...rows.values()] }
}

const branchSides = { original: uiText('原项目'), branch: uiText('研究分支') }

function structureFor(snapshots, changes) {
  const scoped = new Set(snapshots.branch.nodes.map(node => node.id))
  const changed = new Set()
  const changedRelations = new Set()
  for (const change of changes) {
    if (change.collection === 'nodes') {
      if (change.operation === 'remove') scoped.add(change.id)
    }
    if (change.collection === 'nodes' || change.collection === 'positions') changed.add(change.id)
    if (change.collection === 'relations') changedRelations.add(change.id)
  }
  function index(side) {
    const snapshot = snapshots[side]
    const nodes = new Map(snapshot.nodes.map(node => [node.id, node]))
    const positions = new Map(snapshot.positions.map(position => [position.id, position]))
    const rows = new Map()
    for (const id of scoped) {
      const node = nodes.get(id)
      if (!node) continue
      const canonical = resolveObject(node, nodes)
      rows.set(id, { id, parentId: node.parentId ?? null, title: titleOf(canonical), shared: Boolean(node.sourceId),
        drawing: canonical.drawing?.type, ports: canonical.ports, position: { ...defaultPlacement, ...positions.get(id) } })
    }
    const relations = snapshot.relations.filter(relation => rows.has(relation.from) && rows.has(relation.to))
    for (const relation of relations) if (changedRelations.has(relation.id)) {
      changed.add(relation.from)
      changed.add(relation.to)
    }
    const spaceTitle = id => id === null ? uiText('根空间') : nodes.has(id) ? titleOf(resolveObject(nodes.get(id),nodes)) : uiText('此版本没有对应空间')
    return { rows, relations, spaceTitle }
  }
  const original = index('original'), branch = index('branch')
  const subjects = [...scoped].flatMap(id => {
    const left = original.rows.get(id), right = branch.rows.get(id)
    if (!left && !right) return []
    const row = right ?? left
    const different = !left || !right || left.title !== right.title || left.parentId !== right.parentId || left.shared !== right.shared ||
      left.drawing !== right.drawing || ['x','y','w','h','angle'].some(field=>left.position[field]!==right.position[field])
    return [{ id, label: row.title, shared: row.shared, space: (right ? branch : original).spaceTitle(row.parentId),
      originalTitle: left && right && left.title !== right.title ? left.title : undefined,
      changed: changed.has(id) || different }]
  }).sort((a,b) => Number(b.changed) - Number(a.changed) || a.label.localeCompare(b.label, uiLocale) || a.id.localeCompare(b.id))
  return { original, branch, subjects }
}

function structureRegion(side, id, otherFocus) {
  const focus = side.rows.get(id)
  const anchor = focus ?? otherFocus
  const parent = anchor.parentId
  const incident = side.relations.filter(relation => relation.from === id || relation.to === id)
  const connected = new Set(incident.map(relation => relation.from === id ? relation.to : relation.from))
  const nodes = [...side.rows.values()].filter(row => row.parentId === parent)
  const distance = row => Math.hypot(row.position.x - anchor.position.x, row.position.y - anchor.position.y)
  nodes.sort((a,b) => Number(b.id === id) - Number(a.id === id) || Number(connected.has(b.id)) - Number(connected.has(a.id)) || distance(a) - distance(b))
  const local = nodes.slice(0, 14)
  const ids = new Set(local.map(row=>row.id))
  const region = { focus, nodes: local, incident, spaceTitle: side.spaceTitle(parent), rows: side.rows,
    relations: side.relations.filter(relation => ids.has(relation.from) && ids.has(relation.to)) }
  return { ...region, routes: structureRoutes(region) }
}

function StructureSide({ side, revision, region, bounds, busy, onLocate }) {
  const label = branchSides[side]
  const focus = region.focus
  return <figure className="branch-structure-side">
    <figcaption><strong>{label}</strong><small>r{revision} · {region.spaceTitle}</small></figcaption>
    <CanvasStructureMap nodes={region.nodes} routes={region.routes} bounds={bounds} focusId={focus?.id}/>
    {focus ? <><p className="branch-structure-name">{focus.title}{focus.shared && <small>{uiText("复用视图")}</small>}</p>
      {onLocate && <button type="button" className="pane-command" disabled={busy} onClick={()=>onLocate(focus.id)}
        aria-label={uiText`在${label}当前画布定位 ${focus.title}`}>{uiText("定位当前画布")}</button>}
    </> : <p className="inspect-hint">{uiText("此版本中没有对应位置")}</p>}
    {region.incident.length > 0 && <details className="branch-structure-links">
      <summary>{uiText("相关连接 · ")}{region.incident.length}</summary>
      <ul>{region.incident.map(relation=>{
        const outgoing = relation.from===focus?.id
        const other = region.rows.get(outgoing ? relation.to : relation.from)
        const direction = relation.direction==='both' ? '↔' : relation.direction==='forward' ? (outgoing ? '→' : '←') : '—'
        return <li key={relation.id}>{direction} {other.title}
          {(relation.label || relation.meaning) && <small>{relation.label || semanticRelationLabels[relation.meaning]}</small>}
          {other.parentId!==focus?.parentId && <small>{uiText("跨空间")}</small>}
        </li>
      })}</ul>
    </details>}
  </figure>
}

function BranchStructure({ comparison, busy, onRead, onLocate, initialId }) {
  const [snapshots, setSnapshots] = useState(null), [choice, setChoice] = useState('')
  const structure = useMemo(() => snapshots && structureFor(snapshots, comparison.changes), [snapshots, comparison.changes])
  const subjects = structure?.subjects ?? []
  const id = choice || subjects.find(row=>row.id===initialId)?.id || subjects[0]?.id
  const before = structure?.original.rows.get(id), after = structure?.branch.rows.get(id)
  const regions = id && { original: structureRegion(structure.original,id,after), branch: structureRegion(structure.branch,id,before) }
  const sameSpace = regions && (!before || !after || before.parentId===after.parentId)
  const sharedBounds = sameSpace && structureBounds([...regions.original.nodes,...regions.branch.nodes], [],
    [...regions.original.routes,...regions.branch.routes])
  return <details className="pane-fold branch-structure" onToggle={event=>{
    if (event.currentTarget.open && !busy && !snapshots) void onRead(setSnapshots)
  }}>
    <summary>{uiText("画布结构对照")}</summary>
    {!snapshots && <button type="button" className="pane-command" disabled={busy} onClick={()=>onRead(setSnapshots)}>{uiText("读取对照画布")}</button>}
    {regions && <>
      <div className="branch-structure-subject">{uiText("对照对象")}<Choice aria-label={uiText("对照对象")} value={id} onValueChange={setChoice}>
          {subjects.map(row=><option key={row.id} value={row.id}>
            {row.label}{row.shared ? uiText('（复用）') : ''} · {row.space}{row.originalTitle ? uiText` · 原项目名称 ${row.originalTitle}` : row.changed ? uiText(' · 有变化') : ''}
          </option>)}
        </Choice>
      </div>
      <div className="branch-structure-maps" role="group" aria-label={uiText("所选对象及邻近结构")}>{Object.entries(regions).map(([side,region])=><StructureSide key={side} {...{side,region,busy}}
        bounds={sharedBounds || structureBounds(region.nodes, [], region.routes)} revision={snapshots[side].revision} onLocate={onLocate[side]}/>)}</div>
    </>}
    {snapshots && !id && <p className="inspect-hint">{uiText("对比版本中已无可显示的分支对象。")}</p>}
  </details>
}

function CompareTable({ children, label }) {
  return <table className="branch-compare-table" aria-label={label}>
    <thead><tr><th scope="col">{label}</th><th scope="col">{uiText("原项目")}</th><th scope="col">{uiText("研究分支")}</th></tr></thead>
    <tbody>{children}</tbody>
  </table>
}

function RunEvents({ run }) {
  if (run?.mode !== 'interactive') return '—'
  if (!run.events?.length) return uiText`${run.eventCount} 次`
  const labels = new Map(run.parameters.map(({ id, label }) => [id, label]))
  return <details className="pane-fold branch-compare-events">
    <summary>{run.eventCount}{uiText(" 次")}</summary>
    <ol>{run.events.map(event => <li key={event.index} value={event.index}>
      {event.type === 'action' ? event.id : experimentEventParameters(event)
        .map(([id, value]) => `${labels.get(id) ?? id} = ${formatExperimentValue(value)}`).join('、')}
    </li>)}</ol>
    {run.eventsOmitted > 0 && <small>{uiText("中间 ")}{run.eventsOmitted}{uiText(" 次可在原始证据查看")}</small>}
  </details>
}

function RunComparison({ original, branch }) {
  const parameters = [original, branch].map(run => new Map(run?.parameters.map(param => [param.id, param])))
  const parameterIds = new Set(parameters.flatMap(params => [...params.keys()]))
  const parameterValue = param => param ? param.initial === param.value ? formatExperimentValue(param.value)
    : `${formatExperimentValue(param.initial)} → ${formatExperimentValue(param.value)}` : '—'
  const stepCount = run => run?.mode === 'timed' ? uiText`${run.steps} 步` : run?.mode === 'interactive' ? uiText('交互运行') : '—'
  return <>
    {original && branch && <p className="inspect-hint branch-overview">
      {original.logicDigest !== branch.logicDigest ? uiText('模型实现不同') : original.definitionDigest === branch.definitionDigest
        ? uiText('模型定义相同') : uiText('模型实现相同，定义配置不同')} · {original.inputDigest === branch.inputDigest ? uiText('运行条件相同') : uiText('运行条件不同')}
    </p>}
    <ExperimentOutputComparison left={original?.outputs} right={branch?.outputs} leftLabel={uiText("原项目")} rightLabel={uiText("研究分支")}/>
    <details className="pane-fold branch-compare-conditions">
      <summary>{uiText("运行条件")}</summary>
      <CompareTable label={uiText("条件")}>
        <tr><th scope="row">{uiText("执行模式")}</th><td>{stepCount(original)}</td><td>{stepCount(branch)}</td></tr>
        <tr><th scope="row">{uiText("格式版本")}</th><td>{original?.sourceVersion ?? '—'}</td><td>{branch?.sourceVersion ?? '—'}</td></tr>
        {(original?.mode === 'interactive' || branch?.mode === 'interactive') && <tr>
          <th scope="row">{uiText("交互记录")}</th><td><RunEvents run={original}/></td><td><RunEvents run={branch}/></td>
        </tr>}
        {[...parameterIds].map(id => {
          const [left, right] = parameters.map(group => group.get(id))
          return <tr key={id}><th scope="row">{comparisonLabel(id, left, right)}</th><td>{parameterValue(left)}</td><td>{parameterValue(right)}</td></tr>
        })}
      </CompareTable>
    </details>
  </>
}

function ExperimentRuns({ experiment, candidate, busy, stale, archiveVersions, onEvidence, onReadMore, onReadReference, onSaveRerun, onSaveComparison }) {
  const [selected, setSelected] = useState({})
  const [older, setOlder] = useState(null)
  const [rerun, setRerun] = useState(null)
  const current = Object.keys(branchSides).map(side => {
    const originalRuns = experiment[side].runs
    const runs = [...originalRuns, ...(older?.[side].runs ?? [])]
    return { side, runs, run: runs.find(run => run.id === selected[side]) ?? runs[0] }
  })
  const next = older ? older.nextRunOffset : experiment.nextRunOffset
  function append(data) {
    const page = data.experiments.find(item => item.id === experiment.id)
    if (!page) return
    setOlder(previous => ({
      original: { runs: [...(previous?.original.runs ?? []), ...page.original.runs] },
      branch: { runs: [...(previous?.branch.runs ?? []), ...page.branch.runs] },
      nextRunOffset: page.nextRunOffset,
    }))
  }
  const [original, branch] = current.map(item => item.run)
  const activeRerun = original && rerun?.reference.evidenceId === original.id ? rerun : null
  return <>
    <div className="branch-run-selectors">
      {current.map(({ side, runs, run }) => <section key={side} aria-label={branchSides[side]}>
        <div className="branch-run-choice">{branchSides[side]}
          {runs.length ? <Choice aria-label={uiText`${branchSides[side]}实验记录`} value={run.id} onValueChange={value => setSelected({ ...selected, [side]: value })}>
            {runs.map(item => <option key={item.id} value={item.id}>{item.title} · {dateFormat.format(new Date(item.recordedAt))}</option>)}
          </Choice> : <span className="inspect-hint">{uiText("没有实验记录")}</span>}
        </div>
        {run && onEvidence[side] && <button type="button" className="pane-command" disabled={busy}
          onClick={() => onEvidence[side](run.id)}><Glyph name="locate" size={13}/>{uiText("定位证据")}</button>}
        {side === 'branch' && run?.inBase && <small className="branch-run-note">{uiText("派生时已存在")}</small>}
        {run && experiment[side].currentLogicDigest && run.logicDigest !== experiment[side].currentLogicDigest &&
          <small className="branch-run-note">{uiText("记录与当前模型实现不同")}</small>}
      </section>)}
    </div>
    {next != null && <button type="button" className="pane-command" disabled={busy}
      onClick={() => onReadMore({ experimentId: experiment.id, runOffset: next }, append)}>{uiText("加载较早实验记录")}</button>}
    {candidate?.experiment && original && !activeRerun && <button type="button" className="pane-command" disabled={busy}
      onClick={() => onReadReference(original.id, reference => setRerun({ reference, definition: candidate.experiment }))}>{uiText("用原项目条件运行当前分支")}</button>}
    {activeRerun && <section className="experiment-rerun" aria-label={uiText("同条件对照预览")}>
      <div className="experiment-rerun-heading">
        <strong>{uiText("同条件对照预览")}</strong>
        <button type="button" className="pane-command" data-tone="muted" onClick={() => setRerun(null)}>{uiText("收起")}</button>
      </div>
      <ExperimentRerun definition={activeRerun.definition} archive={activeRerun.reference.archive} disabled={busy}
        referenceLabel={uiText("原项目")} currentLabel={uiText("分支预览")}
        onSaveEvidence={run => onSaveRerun(experiment.id, activeRerun.reference, run)}/>
    </section>}
    {(original || branch) && <RunComparison {...{ original, branch }}/>}
    {original && branch && <>
      <BranchExperimentTrace {...{ original, branch, stale }} versions={archiveVersions}/>
      <button type="button" className="pane-command" disabled={busy} onClick={() => onSaveComparison({ experimentId: experiment.id,
        originalEvidenceId: original.id, branchEvidenceId: branch.id })}>{uiText("记录此对照为证据")}</button>
    </>}
  </>
}

function BranchExperiments({ comparison, nodes, busy, stale, onEvidence, onReadMore, onReadReference, onSaveRerun, onSaveComparison }) {
  const [experimentId, setExperimentId] = useState('')
  const [older, setOlder] = useState(null)
  const experiments = [...comparison.experiments, ...(older?.experiments ?? [])]
  const current = experiments.find(item => item.id === experimentId) ?? experiments[0]
  const next = older ? older.nextExperimentOffset : comparison.nextExperimentOffset
  function append(page) {
    setOlder(previous => ({ experiments: [...(previous?.experiments ?? []), ...page.experiments], nextExperimentOffset: page.nextExperimentOffset }))
  }
  return <details className="pane-fold branch-experiments" open>
    <summary>{uiText("实验记录 · ")}{comparison.experimentCount}</summary>
    {current ? <>
      {experiments.length > 1 && <Choice aria-label={uiText("选择实验")} value={current.id} onValueChange={setExperimentId}>
        {experiments.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </Choice>}
      {experiments.length === 1 && <p className="branch-experiment-title">{current.title}</p>}
      {next != null && <button type="button" className="pane-command" disabled={busy}
        onClick={() => onReadMore({ offset: next }, append)}>{uiText("加载更多实验")}</button>}
      <ExperimentRuns key={current.id} experiment={current} candidate={nodes.find(node => node.id === current.id)}
        archiveVersions={{ original: comparison.original, branch: { id: comparison.branch.id, revision: comparison.branchRevision } }}
        {...{ busy, stale, onEvidence, onReadMore, onReadReference, onSaveRerun, onSaveComparison }}/>
    </> : <p className="inspect-hint">{uiText("原项目和研究分支均没有实验记录。")}</p>}
  </details>
}

const conflictLabels = { nodes: uiText('对象'), positions: uiText('位置'), relations: uiText('关系'), groups: uiText('编组') }

function branchConflictRows(conflicts, snapshot, changes) {
  const nodes = new Map(snapshot?.nodes.map(node => [node.id, node]))
  const nodeTitle = id => nodes.has(id) ? titleOf(resolveObject(nodes.get(id), nodes)) : undefined
  const fallbackTitles = new Map(changes.filter(change => change.title).map(change => [`${change.collection}:${change.id}`, change.title]))
  return conflicts.map(({ collection, id }) => {
    const relation = collection === 'relations' && snapshot?.relations.find(relation => relation.id === id)
    const group = collection === 'groups' && snapshot?.groups?.find(group => group.id === id)
    const object = collection === 'nodes' || collection === 'positions'
    const focus = relation ? relation.from
      : group ? snapshot.positions.find(row => row.groups?.includes(id))?.id ?? group.scope : object ? id : undefined
    const title = relation ? relation.label || semanticRelationLabels[relation.meaning] || [nodeTitle(relation.from), nodeTitle(relation.to)].filter(Boolean).join(' · ')
      : group ? group.name : object ? nodeTitle(id) : undefined
    return { collection, id, title: title || fallbackTitles.get(`${collection}:${id}`) || (object && fallbackTitles.get(`nodes:${id}`)) || id,
      focus: nodes.has(focus) ? focus : undefined, focusTitle: nodeTitle(focus) }
  })
}

function HistoryOutlineComparison({ projectId, fromRevision, toRevision }) {
  const [versions, setVersions] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(null)
  useEffect(() => () => request.current?.abort(), [])

  async function load() {
    if (request.current || versions) return
    const active = new AbortController()
    request.current = active
    setError('')
    setBusy(true)
    try {
      const snapshots = await Promise.all([fromRevision, toRevision].map(async revision => {
        const result = await workspaceRequest(projectUrl(`/api/project/history/${revision}?view=outline`, projectId),
          undefined, { signal: active.signal })
        if (result.revision !== revision || !Object.hasOwn(result, 'outline')) throw Error(uiText('未读到指定版本的项目主旨。'))
        return result
      }))
      if (!active.signal.aborted) setVersions(snapshots)
    } catch (failure) {
      if (!active.signal.aborted) setError(failure.message)
    } finally {
      if (!active.signal.aborted) setBusy(false)
      active.abort()
      if (request.current === active) request.current = null
    }
  }

  return <details className="pane-fold" onToggle={event => {
    if (event.target === event.currentTarget && event.currentTarget.open) void load()
  }}>
    <summary>{uiText("查看完整项目主旨")}</summary>
    {busy && <p className="inspect-hint" role="status">{uiText("正在读取两个版本的主旨…")}</p>}
    {error && <div>
      <p className="pane-alert" role="alert">{error}</p>
      <button className="pane-command" type="button" onClick={() => void load()}>{uiText("重试")}</button>
    </div>}
    {versions?.map(({ revision, outline }) => <section key={revision} className="pane-section" aria-label={uiText`r${revision} 的项目主旨`}>
      <h3>r{revision}{outline?.title && ` · ${outline.title}`}</h3>
      {outline?.text ? <ResearchContent text={outline.text}/>
        : <p className="inspect-hint">{outline?.title ? uiText('该版本没有主旨正文。') : uiText('该版本未填写项目主旨。')}</p>}
    </section>)}
  </details>
}

function BranchMergeConflicts({ rows, busy, onLocate }) {
  return <section className="branch-merge-preview" aria-label={uiText("合并冲突")}>
    <h4>{uiText("合并冲突")}</h4>
    <p className="pane-alert" role="status">{uiText("所选改动与原项目中的对象或关系冲突。核对关联内容后，可以调整选区并重新预览。")}</p>
    <ul className="inspect-list">{rows.map(({ collection, id, title, focus, focusTitle }) => {
      const contents = <span className="inspect-item-text"><strong>{title}</strong>
        <small>{conflictLabels[collection]} · {id}{focus && focus !== id ? uiText` · 定位 ${focusTitle}` : ''}</small>
      </span>
      return <li key={`${collection}:${id}`}>{onLocate && focus ? <button type="button" className="inspect-item" disabled={busy}
        aria-label={uiText`在原项目定位 ${focusTitle}`} onClick={() => onLocate(focus)}><Glyph name="locate" size={14}/>{contents}</button>
        : <div className="inspect-item">{contents}</div>}</li>
    })}</ul>
  </section>
}

export function ProjectHistory({ view, session, onSwitch, onNotice, onClose, onLocate, onLocateOriginal }) {
  const [history,setHistory] = useState(null), [projects,setProjects] = useState([])
  const [comparison,setComparison] = useState(null), [chosen,setChosen] = useState(new Set())
  const [preview,setPreview] = useState(null), [branchTitle,setBranchTitle] = useState('')
  const [mergeConflicts, setMergeConflicts] = useState(null)
  const [savedComparisonId, setSavedComparisonId] = useState(null)
  const [error,setError] = useState(''), [busy,setBusy] = useState(false), [limit,setLimit] = useState(18)
  const { world, projectId, store } = view
  const selected = useSelection().filter(id=>store.getNode(id))
  const current = projects.find(project=>project.id===world.id)
  const original = projects.find(project=>project.id===current?.branchOf)
  const childBranches = projects.filter(project => project.branchOf === world.id)
  const route = path => projectUrl('/api/project/history'+path,projectId)
  const branchRoute = path => `/api/projects/${encodeURIComponent(world.id)}/${path}`
  const readRevision = (id, revision, options) => workspaceRequest(projectUrl(`/api/project/history/${revision}`, id), undefined, options)
  const historicalComparison = comparison?.kind === 'restore' ? comparison : null
  const historyStale = historicalComparison && historicalComparison.toRevision !== world.revision
  const branchComparison = comparison?.kind === 'merge' ? comparison : null
  const branchStale = branchComparison && (branchComparison.invalidated || branchComparison.branchRevision !== world.revision ||
    original?.revision > branchComparison.original.revision)

  useEffect(()=>{
    let live = true
    Promise.all([workspaceRequest(projectUrl(`/api/project/history?limit=${limit}`,projectId)),workspaceRequest('/api/projects')]).then(([result, rows])=>{
      if(live){setHistory(result);setProjects(rows.projects)}
    }).catch(error=>{if(live)setError(error.message)})
    return ()=>{live=false}
  },[world.id,world.revision,projectId,limit])

  async function run(action) {
    setBusy(true)
    setError('')
    try { await action() }
    catch(error){setError(error.message)}
    finally{setBusy(false)}
  }

  function toggle(selection) {
    if (busy) return
    const keys = Array.isArray(selection) ? selection : [selection]
    setPreview(null)
    setMergeConflicts(null)
    setChosen(previous=>{
      const next=new Set(previous)
      const clear = keys.every(key => previous.has(key))
      for (const key of keys) {
        if (clear) next.delete(key)
        else next.add(key)
      }
      return next
    })
  }

  function showComparison(snapshot, kind) {
    setComparison({ ...snapshot, kind })
    setChosen(new Set())
    setPreview(null)
    setMergeConflicts(null)
  }

  async function compare(revision) {
    if (!await session.save() || session.hasUnsaved()) throw Error(uiText('请先保存本地改动。'))
    showComparison(await workspaceRequest(route(`/${revision}/diff`)), 'restore')
  }

  async function compareBranch() {
    if (!await session.save() || session.hasUnsaved()) throw Error(uiText('请先保存本地改动。'))
    showComparison(await workspaceRequest(branchRoute('comparison')), 'merge')
  }

  function invalidateBranch() {
    setComparison(previous => previous?.kind === 'merge' ? { ...previous, invalidated: true } : previous)
    setPreview(null)
    setMergeConflicts(null)
  }

  function readBranchPage(query, accept) {
    return run(async () => {
      const page = await workspaceRequest(branchRoute(`comparison?${new URLSearchParams(query)}`))
      if (page.branchRevision !== branchComparison.branchRevision || page.original.revision !== branchComparison.original.revision) {
        invalidateBranch()
        throw Error(uiText('对比期间项目版本已变化，请重新对比。'))
      }
      accept(page)
    })
  }

  function readRerunReference(evidenceId, accept) {
    return run(async () => {
      const { id: projectId, title: projectTitle, revision } = branchComparison.original
      const archive = await readExperimentArchive({ projectId, revision, evidenceId })
      accept({ projectId, projectTitle, revision, evidenceId, recordedAt: archive.recordedAt, archive })
    })
  }

  function readBranchStructure(accept) {
    return run(async () => {
      const [original, branch] = await Promise.all([
        readRevision(branchComparison.original.id, branchComparison.original.revision),
        readRevision(branchComparison.branch.id, branchComparison.branchRevision),
      ])
      accept({ original, branch })
    })
  }

  async function saveRerun(experimentId, reference, run) {
    await session.mutate(base => rerunEvidencePatch(base, branchComparison.branch, experimentId, run, reference))
    onNotice(uiText('已在研究分支中记录对照证据。'))
  }

  async function saveComparison(selection) {
    try {
      const id = await saveBranchExperimentComparison(session, branchComparison, selection)
      setSavedComparisonId(id)
      onNotice(uiText('已将选中的两次运行记为分支对照证据。'))
    } catch (error) {
      if (error.status === 409) {
        invalidateBranch()
        throw Error(uiText('项目版本已变化，请重新对比后记录证据。'))
      }
      throw error
    }
  }

  async function restore(previewOnly) {
    if (!chosen.size || !historicalComparison || (!previewOnly && preview?.kind !== 'restore')) return
    if (!await session.save() || session.hasUnsaved()) throw Error(uiText('请先保存本地改动。'))
    const revision = historicalComparison.toRevision
    if (session.read().world.revision !== revision) throw Error(uiText('项目版本已变化，请重新对比。'))
    const request = previewOnly ? { revision, ...changeSelectionPayload(chosen) } : preview.request
    try {
      const result = await workspaceRequest(route(`/${historicalComparison.fromRevision}/restore`), { ...request, preview: previewOnly })
      if (previewOnly) setPreview({ kind: 'restore', result, request })
      else {
        setPreview(null);setComparison(null);await session.sync();onNotice(uiText('已提交一条局部恢复记录。'))
      }
    } catch (error) {
      if (error.status === 409) {
        setPreview(null)
        await session.sync()
        throw Error(uiText('项目版本已变化，请重新对比。'))
      }
      throw error
    }
  }

  async function makeBranch(event) {
    event.preventDefault()
    const id=crypto.randomUUID()
    await run(async()=>{
      if(!await session.save()||session.hasUnsaved())throw Error(uiText('请先保存本地改动。'))
      const revision=session.read().world.revision
      await workspaceRequest(`/api/projects/${encodeURIComponent(world.id)}/branches`,{id,title:branchTitle.trim(),revision,objectIds:selected})
      await onSwitch(id)
    })
  }

  async function merge(previewOnly) {
    setPreview(null)
    setMergeConflicts(null)
    if(!await session.save()||session.hasUnsaved())throw Error(uiText('请先保存本地改动。'))
    const { branchRevision, original: target } = branchComparison
    if (branchStale || session.read().world.revision !== branchRevision) {
      invalidateBranch()
      throw Error(uiText('研究分支版本已变化，请重新对比。'))
    }
    const revision = target.revision
    try {
      const result = await workspaceRequest(branchRoute('merge'), { revision, branchRevision, ...changeSelectionPayload(chosen), preview:previewOnly })
      if (previewOnly) setPreview({ kind:'merge', result, revision, branchRevision })
      else {
        setPreview(null)
        await onSwitch(target.id)
        onNotice(uiText('已将所选研究修改合并回原项目。'))
      }
    } catch (error) {
      if (error.status === 409) {
        const details = error.details
        const conflicts = Array.isArray(details?.conflicts) && details.conflicts.filter(row =>
          typeof row?.id === 'string' && Object.hasOwn(conflictLabels, row.collection))
        if (details?.revision === revision && details?.branchRevision === branchRevision && conflicts?.length) {
          const snapshot = await readRevision(target.id, revision, { signal: AbortSignal.timeout(2500) }).catch(() => null)
          setMergeConflicts(branchConflictRows(conflicts, snapshot, branchComparison.changes))
          return
        }
        invalidateBranch()
      }
      throw error
    }
  }

  return <WorkspacePane title={uiText("版本与分支")} onClose={onClose}>
    <Choice aria-label={uiText("选择对比版本")} value={historicalComparison?.fromRevision??''} onValueChange={value=>run(()=>compare(Number(value)))} disabled={busy}>
      <option value="" disabled>{uiText("选择历史版本与当前版本对比")}</option>
      {history?.entries.map(row=><option key={row.revision} value={row.revision}>r{row.revision} · {row.createdAt?dateFormat.format(new Date(row.createdAt)):uiText('已有版本')}</option>)}
    </Choice>
    {history?.total>limit&&<button className="pane-command" type="button" onClick={()=>setLimit(limit+18)}>{uiText("加载更早版本")}</button>}
    {historicalComparison&&<section className="pane-section">
      <h3>r{historicalComparison.fromRevision} → r{historicalComparison.toRevision}</h3>
      {historyStale ? <p className="inspect-hint">{uiText("项目版本已更新，请重新对比。")}</p>
        : historicalComparison.changes.some(change => change.operation === 'update' && change.collection !== 'project') &&
          <p className="inspect-hint">{uiText("展开可恢复的改动可逐项勾选。")}</p>}
      <WorkspaceChanges changes={historicalComparison.changes} chosen={chosen} onToggle={toggle}
        selectionKey={changeSelectionKey} disabled={busy || historyStale} selectOutline/>
      {historicalComparison.changes.some(change => change.collection === 'outline') &&
        <HistoryOutlineComparison key={`${projectId}:${historicalComparison.fromRevision}:${historicalComparison.toRevision}`}
          {...{ projectId, fromRevision: historicalComparison.fromRevision, toRevision: historicalComparison.toRevision }}/>}
      <div className="pane-actions">
        {historyStale
          ? <button className="pane-command" type="button" disabled={busy}
            onClick={() => run(() => compare(historicalComparison.fromRevision))}>{uiText("重新对比此版本")}</button>
          : <button className="pane-command" type="button" disabled={busy || !chosen.size}
            onClick={() => run(() => restore(true))}>{uiText("预览恢复所选")}</button>}
      </div>
    </section>}
    {preview?.kind === 'restore' && !historyStale && <section className="pane-section">
      <h3>{uiText("局部恢复预览")}</h3>
      <WorkspaceChanges changes={preview.result.changes}/>
      <WorkspaceImpact impact={preview.result.impact} nodes={new Map(world.nodes.map(node=>[node.id,node]))} onLocate={onLocate}/>
      <button className="pane-command" type="button" disabled={busy || preview.request.revision !== world.revision || !preview.result.changes.length}
        onClick={()=>run(()=>restore(false))}>{uiText("恢复所选到当前项目")}</button>
    </section>}
    <section className="pane-section">
      <h3>{uiText("研究分支")}</h3>
      {original&&<div className="pane-actions"><button className="pane-command" type="button" disabled={busy} onClick={()=>run(compareBranch)}>
        {branchComparison ? uiText('重新对比原项目与分支') : uiText('对比原项目与分支')}</button>
        <button className="pane-command" data-tone="muted" type="button" disabled={busy} onClick={()=>run(()=>onSwitch(original.id))}>{uiText("返回 ")}{original.title}</button></div>}
      {branchComparison && <>
        <p className="inspect-hint">{branchComparison.original.title} r{branchComparison.original.revision} ↔ {branchComparison.branch.title} r{branchComparison.branchRevision}</p>
        <p className="inspect-hint">{uiText("派生自原项目 r")}{branchComparison.baseRevision}</p>
        {branchStale && <p className="pane-alert" role="status">{uiText("项目版本已变化。重新对比后可预览合并与加载记录。")}</p>}
        {onLocate && savedComparisonId && world.nodes.some(node => node.id === savedComparisonId) &&
          <button type="button" className="pane-command" disabled={busy} onClick={() => run(() => onLocate(savedComparisonId))}>
            <Glyph name="locate" size={13}/>{uiText("定位已保存的对照证据")}</button>}
        <BranchStructure key={`${branchComparison.original.revision}:${branchComparison.branchRevision}`} comparison={branchComparison} busy={busy}
          initialId={selected[0]} onRead={readBranchStructure} onLocate={{
            branch: onLocate && (id => run(() => onLocate(id))),
            original: onLocateOriginal && (id => run(() => onLocateOriginal(branchComparison.original.id, id))),
          }}/>
        <BranchExperiments key={`${branchComparison.original.revision}:${branchComparison.branchRevision}`} comparison={branchComparison} nodes={world.nodes}
          busy={busy || branchStale} stale={branchStale} onReadMore={readBranchPage} onReadReference={readRerunReference}
          onSaveRerun={saveRerun} onSaveComparison={selection => run(() => saveComparison(selection))} onEvidence={{
            branch: onLocate && (id => run(() => onLocate(id))),
            original: onLocateOriginal && (id => run(() => onLocateOriginal(branchComparison.original.id, id))),
          }}/>
        <details className="pane-fold" open>
          <summary>{uiText("分支改动 · ")}{branchComparison.changes.length}</summary>
          {branchComparison.changes.some(change => change.operation === 'update') &&
            <p className="inspect-hint">{uiText("展开修改可逐项勾选。")}</p>}
          <WorkspaceChanges changes={branchComparison.changes} chosen={chosen} onToggle={toggle}
            selectionKey={changeSelectionKey} disabled={busy || branchStale}/>
          <button className="pane-command" type="button" disabled={busy || branchStale || !chosen.size}
            onClick={() => run(() => merge(true))}>{uiText("预览合并所选改动")}</button>
        </details>
        {!branchStale && mergeConflicts && <BranchMergeConflicts rows={mergeConflicts} busy={busy}
          onLocate={onLocateOriginal && (id => run(() => onLocateOriginal(branchComparison.original.id, id)))}/>}
      </>}
      {preview?.kind === 'merge' && !branchStale && <div className="branch-merge-preview">
        <h4>{uiText("合并预览")}</h4>
        {preview.result.changes.length ? <>
          <WorkspaceChanges changes={preview.result.changes}/>
          <WorkspaceImpact impact={preview.result.impact} nodes={new Map(world.nodes.map(node=>[node.id,node]))} onLocate={onLocate}/>
          <button className="pane-command" type="button" disabled={busy || branchStale}
            onClick={()=>run(()=>merge(false))}>{uiText("合并到原项目")}</button>
        </> : <p className="inspect-hint">{uiText("所选改动已在原项目中。")}</p>}
      </div>}
      {childBranches.length > 0 && <ul className="inspect-list branch-project-list" aria-label={uiText("从此项目派生的研究分支")}>
        {childBranches.map(project => <li key={project.id}>
          <button type="button" className="inspect-item" disabled={busy} onClick={() => run(() => onSwitch(project.id))}>
            <Glyph name="relation" size={14}/><span className="inspect-item-text"><strong>{project.title}</strong><small>r{project.revision}</small></span>
          </button>
        </li>)}
      </ul>}
      <form className="pane-form" onSubmit={makeBranch}>
        <label>{uiText("分支名称")}<input value={branchTitle} maxLength={160} onChange={event=>setBranchTitle(event.target.value)}/></label>
        <button className="pane-command" type="submit" disabled={busy||!selected.length||!branchTitle.trim()}>{uiText("从 ")}{selected.length}{uiText(" 个所选对象创建分支")}</button>
      </form>
    </section>
    {error&&<p className="pane-alert" role="alert">{error}</p>}
  </WorkspacePane>
}
