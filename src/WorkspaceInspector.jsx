import { uiText } from './i18n.mjs'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Choice } from './Choice.jsx'
import { useEdges, useNodes, useSelection } from '@canvas-harness/react'
import { resolveObject } from './project.mjs'
import { relationStyle } from './board-store.mjs'
import { alignSelection, inspectorMode, structureSelection } from './workspace-view.mjs'
import { ColorPicker, NodeColorPicker, PortEditor, TagEditor } from './EditorControls.jsx'
import { clearEdgeLabel, duplicateObjects, removeObjects } from './editor-actions.mjs'
import { notePalette, portById, portIdFor, portsOf } from './editor-model.mjs'
import { Glyph, SymbolAction } from './Glyph.jsx'
import { ResearchContent, SourceEditor } from './ResearchContent.jsx'
import { citeCanvasEvidencePatch, researchBody, sourceEvidencePatch } from './source-evidence.mjs'
import { ExperimentDefinition, ExperimentRevalidation, ExperimentRun } from './Experiment.jsx'
import { ExperimentSweep } from './ExperimentSweep.jsx'
import { experimentSweepPatch, legacySweepTrials, pinLegacySweepPatch } from './experiment-sweep.mjs'
import { experimentDefinitionPatch, experimentFromArchivePatch, experimentRerunBasis, revalidatedExperimentEvidencePatch,
  revalidatedExperimentSweepPatch } from './experiment-workflow.mjs'
import { ProjectSemantics, RelationMeaning } from './ProjectSemantics.jsx'
import { editIrPatch, semanticGraph } from './project-semantics.mjs'
import { RepositoryLocations } from './RepositoryExcerpt.jsx'
import { changeRelationMeaning, connectAcrossSpaces, groupSelection, layoutSelection, linkQuestionEvidence, removeCrossSpaceRelation, transferObjects, ungroupSelection } from './research-actions.mjs'
import { managementSuggestionDecision } from './management-suggestions.mjs'
import { WorkspacePane } from './WorkspacePane.jsx'
import { proposalsForSelection } from './proposal-targets.mjs'
import './workspace-inspector.css'
import { kinds, titleOf, semanticStatuses, layoutModes } from './ui-labels.mjs'

const nodeTitle=node=>titleOf({text:node?.content??'',drawing:node?.data?.drawing})
const editableKinds=Object.entries(kinds).filter(([kind])=>kind!=='suggestion')
function Mark({node}){
  const kind=node?.data?.kind??'note'
  return <span className="inspector-kind" data-kind={kind} style={{color:notePalette(kind,node?.data?.color).accent}}>
    <i className="kind-symbol" aria-hidden="true"/>{kinds[kind]}
  </span>
}

function Group({title,summary,children,initial=true,reveal,onReveal}){
  const [expanded,setExpanded]=useState(initial), id=useId()
  const trigger=useRef(null),content=useRef(null)
  useLayoutEffect(()=>{
    if(!reveal)return
    if(!expanded){setExpanded(true);return}
    const row=reveal.portId&&[...content.current.querySelectorAll('[data-editor-port-id]')]
      .find(item=>item.dataset.editorPortId===reveal.portId)
    const preferred=row ? row.querySelector('input') :
      (reveal.evidenceId && content.current.querySelector('[data-sweep-focus] > summary')) || trigger.current
    preferred?.focus({preventScroll:true})
    preferred?.scrollIntoView({block:'nearest'})
    onReveal?.(reveal)
  },[reveal,expanded,onReveal])
  return <section className="inspect-group" data-expanded={expanded}>
    <button ref={trigger} type="button" className="inspect-group-toggle" aria-expanded={expanded} aria-controls={id}
      onClick={()=>setExpanded(v=>!v)}>
      <Glyph name="chevron-right" size={13}/><span>{title}</span>
      {summary!==undefined&&<small>{summary}</small>}
    </button>
    <div ref={content} className="inspect-disclosure" id={id} inert={!expanded} aria-hidden={!expanded}>
      <div className="inspect-group-content">{children}</div>
    </div>
  </section>
}

function Action({name,label,children,...props}){
  return <SymbolAction {...{name,label}} size={18} {...props}>{children}</SymbolAction>
}

function NodeMeta({node,store}){
  const {id,data}=node
  return <div className="inspect-meta">
    {data.kind==='suggestion' ? <Mark node={node}/> : <label className="type-choice" data-kind={data.kind} style={{color:notePalette(data.kind,data.color).accent}}>
      <i className="kind-symbol" aria-hidden="true"/>
      <Choice aria-label={uiText("节点类型")} value={data.kind} onValueChange={value=>structureSelection(store,value,undefined,[id])}>
        {editableKinds.map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </Choice>
    </label>}
    <Action name="check" label={data.stable?uiText('取消稳定标记'):uiText('标为稳定')} pressed={data.stable}
      className="stability-action" onClick={()=>structureSelection(store,undefined,!data.stable,[id])}>
      <span>{data.stable?uiText('已稳定'):uiText('标为稳定')}</span>
    </Action>
  </div>
}

function EdgeList({edges,byId,store,owner}){
  return <ul className="inspect-list relation-list">{edges.map(edge=>{
    const outgoing=owner&&edge.source.nodeId===owner, incoming=owner&&edge.target.nodeId===owner
    const from=byId.get(edge.source.nodeId),to=byId.get(edge.target.nodeId)
    return <li key={edge.id}>
      <button className="inspect-item" onClick={()=>store.setSelection([edge.id])}
        title={nodeTitle(from)+' / '+(edge.content||uiText('连接'))+' / '+nodeTitle(to)}>
        {owner?<i className="port-symbol" data-direction={outgoing?'out':'in'}/>:<Glyph name="relation" size={16}/>}
        <span className="inspect-item-text"><strong>{edge.content||uiText('未命名连接')}</strong>
          <small>{outgoing?uiText('通往 ')+nodeTitle(to):incoming?uiText('来自 ')+nodeTitle(from):nodeTitle(from)+' / '+nodeTitle(to)}</small></span>
      </button>
    </li>
  })}</ul>
}

function Overview({title,nodes,edges,childCounts,openSpace,session,store,close}){
  const spaces=nodes.filter(node=>childCounts.has(node.id))
  const stable=nodes.filter(n=>n.data.stable).length
  const counts=Object.entries(kinds).map(([kind,label])=>({kind,label,nodes:nodes.filter(n=>n.data.kind===kind)})).filter(item=>item.nodes.length)
  const context=[uiText`${nodes.length} 个对象`, uiText`${edges.length} 条连接`, stable>0&&uiText`${stable} 个已稳定`].filter(Boolean).join(' · ')
  return <WorkspacePane className="canvas-inspector" data-context="overview" {...{title,context}} onClose={close} closeLabel={uiText("折叠面板")}
    actions={<Action name="refresh" label={uiText("检查项目更新")} onClick={()=>session.sync()}/>}>
    {spaces.length>0&&<section className="pane-section">
      <h3>{uiText("子空间")}</h3>
      <ul className="inspect-list">{spaces.map(node=><li key={node.id}><button className="inspect-item" onClick={()=>openSpace(node.id)}>
        <Glyph name="space" size={18}/><span className="inspect-item-text"><strong>{nodeTitle(node)}</strong><small>{childCounts.get(node.id)}{uiText(" 个对象")}</small></span>
      </button></li>)}</ul>
    </section>}
    {counts.length>0&&<section className="pane-section">
      <h3>{uiText("按类型选择")}</h3>
      <ul className="inspect-list inspector-types">{counts.map(({kind,label,nodes:items})=><li key={kind}>
        <button type="button" className="inspect-item" onClick={()=>store.setSelection(items.map(n=>n.id))}
          aria-label={uiText`选择 ${items.length} 个${label}对象`}>
          <span data-kind={kind} className="inspector-kind" style={{color:notePalette(kind,null).accent}}><i className="kind-symbol" aria-hidden="true"/>{label}</span>
          <small className="inspect-count">{items.length}</small>
        </button>
      </li>)}</ul>
    </section>}
  </WorkspacePane>
}

function Transfer({ world, ids, scope, session, onNotice, locate }) {
  const byId = new Map(world.nodes.map(node => [node.id, node]))
  const spaces = world.nodes.filter(node => !node.sourceId && !node.drawing && !ids.includes(node.id))
  const [destination, setDestination] = useState(scope ?? '')
  const [busy, setBusy] = useState(false)
  const reuseLocations = ids.length === 1 ? world.nodes.filter(node => node.sourceId === (byId.get(ids[0])?.sourceId ?? ids[0]) && node.id !== ids[0]) : []
  const originals = ids.length === 1 && byId.get(ids[0])?.sourceId
  async function transfer(reuse) {
    setBusy(true)
    try {
      const scope = destination || null
      const result = await session.mutateCanvas(base => transferObjects(base, ids, scope, reuse))
      onNotice(reuse ? uiText('已在目标空间添加共享视图。') : uiText('已移动到目标空间。'))
      const existing = reuse ? result.nodes.filter(node=>node.parentId===scope && ids.some(id=>node.sourceId===(byId.get(id)?.sourceId??id))).at(-1)?.id : ids[0]
      if (existing) locate(existing)
    } catch (error) { onNotice(error.message) }
    finally { setBusy(false) }
  }
  return <div className="inspector-transfer">
    <label className="inspect-value-line">{uiText("目标空间 ")}<Choice aria-label={uiText("目标空间")} value={destination} onValueChange={setDestination}>
      <option value="">{uiText("根空间")}</option>
      {spaces.map(space=><option key={space.id} value={space.id}>{titleOf(space)}</option>)}
    </Choice></label>
    <div className="pane-actions">
      <button className="pane-command" type="button" disabled={busy || (destination || null) === scope} onClick={()=>transfer(false)}>{uiText("移动到目标空间")}</button>
      <button className="pane-command" type="button" disabled={busy} onClick={()=>transfer(true)}>{uiText("在目标空间复用")}</button>
    </div>
    {originals&&<button className="pane-command" type="button" onClick={()=>locate(originals)}>{uiText("定位原对象")}</button>}
    {reuseLocations.length>0&&<ul className="inspect-list">{reuseLocations.map(node=><li key={node.id}>
      <button className="inspect-item" type="button" onClick={()=>locate(node.id)}>
        <Glyph name="locate" size={14}/><span className="inspect-item-text"><strong>{node.parentId ? titleOf(byId.get(node.parentId)) : uiText('根空间')}</strong></span>
        <small>{uiText("复用位置")}</small>
      </button>
    </li>)}</ul>}
  </div>
}

function RemoteConnections({ id, world, scope, projectNodes, remoteRelations, session, locate }) {
  const [direction, setDirection] = useState('out')
  const [connection, setConnection] = useState('')
  const [meaning, setMeaning] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const owner = projectNodes.get(id)
  if (!owner) return null
  const ownPorts = portsOf(resolveObject(owner, projectNodes))
  const outgoing = [], incoming = []
  for (const node of world.nodes) {
    if (node.parentId === owner.parentId) continue
    const ports = portsOf(resolveObject(node, projectNodes))
    if (ports.some(port => port.direction === 'in')) outgoing.push(node)
    if (ports.some(port => port.direction === 'out')) incoming.push(node)
  }
  const canSend = outgoing.length > 0 && ownPorts.some(port => port.direction === 'out')
  const canReceive = incoming.length > 0 && ownPorts.some(port => port.direction === 'in')
  const reverse = canReceive && (!canSend || direction === 'in')
  const targets = reverse ? incoming : canSend ? outgoing : []
  const target = targets.some(node => node.id === connection) ? connection : ''

  async function save(prepare) {
    setError('')
    setBusy(true)
    try {
      await session.mutateCanvas(base => {
        if (base.id !== world.id || session.read().scope !== scope) throw Error(uiText('画布已切换，请在原空间中编辑连接。'))
        return prepare(base)
      })
      return true
    } catch (issue) {
      setError(issue.message)
      return false
    } finally { setBusy(false) }
  }

  async function connect() {
    const [from, to] = reverse ? [target, id] : [id, target]
    if (target && await save(base => connectAcrossSpaces(base, from, to, meaning))) setConnection('')
  }

  return <>
    {remoteRelations.length > 0 && <ul className="reference-list inspector-remote-relations">{remoteRelations.map(relation => {
      const outbound = relation.from === id
      const other = outbound ? relation.to : relation.from
      const title = titleOf(resolveObject(projectNodes.get(other), projectNodes))
      return <li key={relation.id}>
        <div className="inspector-remote-head">
          <button type="button" className="inspect-text-action" onClick={() => locate(other)}>
            {outbound ? uiText('目标') : uiText('来源')} · {relation.label ? `${relation.label} · ${title}` : title}
          </button>
          <Action name="trash" label={uiText`删除与${title}的连接`} className="delete-tool" disabled={busy}
            onClick={() => save(base => removeCrossSpaceRelation(base, relation))}/>
        </div>
        <RelationMeaning value={relation.meaning} disabled={busy} ariaLabel={uiText`${title}的连接语义`}
          onChange={value => save(base => changeRelationMeaning(base, relation, value))}/>
      </li>
    })}</ul>}
    {targets.length > 0 && <div className="inspector-cross-space">
      {canSend && canReceive && <label className="inspect-value-line">{uiText("跨空间方向")}<Choice aria-label={uiText("跨空间方向")} value={direction} disabled={busy} onValueChange={value => {
          setDirection(value)
          setConnection('')
        }}>
          <option value="out">{uiText("从此对象连出")}</option>
          <option value="in">{uiText("连入此对象")}</option>
        </Choice>
      </label>}
      <label className="inspect-value-line">{reverse ? uiText('来源对象') : uiText('目标对象')}
        <Choice aria-label={reverse ? uiText('跨空间连接的来源对象') : uiText('跨空间连接的目标对象')} value={target} disabled={busy}
          onValueChange={setConnection}>
          <option value="">{uiText("选择对象")}</option>
          {targets.map(node => <option value={node.id} key={node.id}>
            {titleOf(resolveObject(node, projectNodes))} · {node.parentId ? titleOf(projectNodes.get(node.parentId)) : uiText('根空间')}
          </option>)}
        </Choice>
      </label>
      <RelationMeaning value={meaning} disabled={busy} onChange={setMeaning}/>
      <button type="button" className="pane-command" disabled={busy || !target} onClick={connect}>{uiText("跨空间连接")}</button>
    </div>}
    {error && <p className="semantic-error" role="alert">{error}</p>}
  </>
}

const evidenceMeanings = { supports: uiText('支持证据'), contradicts: uiText('矛盾证据') }

export function QuestionEvidence({ appearanceId, world, scope, store, session, locate, onInspectQuestion }) {
  const [questionId, setQuestionId] = useState('')
  const [targetId, setTargetId] = useState('')
  const [meaning, setMeaning] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const { questions, objects, linked, candidates, canonicalId } = useMemo(() => {
    const objects = new Map(world.nodes.map(node => [node.id, node]))
    const questions = world.nodes.filter(node => !node.sourceId && node.kind === 'question')
      .sort((a, b) => titleOf(a).localeCompare(titleOf(b), 'zh-CN') || a.id.localeCompare(b.id))
    const questionIds = new Set(questions.map(node => node.id))
    const { objects: canonical, links } = semanticGraph(world)
    const canonicalId = canonical.get(appearanceId)
    const candidates = new Map(), questionsByTarget = new Map()
    for (const { targetId, sourceId, meaning } of links) {
      if (meaning !== 'candidate' || !questionIds.has(targetId)) continue
      if (!candidates.has(targetId)) candidates.set(targetId, new Set())
      candidates.get(targetId).add(sourceId)
      if (!questionsByTarget.has(sourceId)) questionsByTarget.set(sourceId, new Set())
      questionsByTarget.get(sourceId).add(targetId)
    }
    const linked = new Map()
    for (const { sourceId, targetId, meaning } of links) {
      if (sourceId !== canonicalId || !Object.hasOwn(evidenceMeanings, meaning)) continue
      const relevant = new Set(questionsByTarget.get(targetId))
      if (questionIds.has(targetId)) relevant.add(targetId)
      for (const id of relevant) {
        if (!linked.has(id)) linked.set(id, new Map())
        linked.get(id).set(JSON.stringify([targetId, meaning]), { targetId, meaning })
      }
    }
    return { questions, objects, linked, candidates, canonicalId }
  }, [world, appearanceId])
  const question = questions.find(node => node.id === questionId)
  const candidateIds = candidates.get(questionId)
  const target = !targetId ? question : candidateIds?.has(targetId) ? objects.get(targetId) : undefined
  const pendingReview = id => world.questionReviews?.some(review => review.id === id && review.evidenceIds.includes(canonicalId))
  const alreadyLinked = linked.get(question?.id)?.has(JSON.stringify([target?.id, meaning]))
  const inspect = onInspectQuestion ?? locate
  const stillHere = () => {
    const current = session.read()
    return current.world?.id === world.id && current.scope === scope && current.store === store
  }

  async function save(event) {
    event.preventDefault()
    if (inFlight.current || !question || !target || !Object.hasOwn(evidenceMeanings, meaning) || alreadyLinked) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      await session.mutateCanvas(base => {
        if (base.id !== world.id || !stillHere()) throw Error(uiText('画布已切换，请在原证据所在的空间关联问题。'))
        return linkQuestionEvidence(base, appearanceId, question.id, meaning, target.id)
      })
    } catch (failure) { setError(failure.message) }
    finally { inFlight.current = false; setBusy(false) }
  }

  if (!questions.length) return null
  return <details className="pane-fold evidence-question">
    <summary><Glyph name="relation" size={14}/>{uiText("关联研究问题")}{linked.size > 0 && `（${linked.size}）`}</summary>
    {linked.size > 0 && <ul className="inspect-list" aria-label={uiText("已关联的研究问题")}>{questions.filter(node => linked.has(node.id)).map(node => {
      const status = [...linked.get(node.id).values()].map(({ targetId, meaning }) => targetId === node.id
        ? evidenceMeanings[meaning] : `${evidenceMeanings[meaning]} · ${titleOf(objects.get(targetId))}`).join('、')
      const caption = <span className="inspect-item-text"><strong>{titleOf(node)}</strong>
        <small>{status}{pendingReview(node.id) && uiText(' · 新证据待复核')}</small></span>
      return <li key={node.id}>{inspect ? <button type="button" className="inspect-item" disabled={busy}
        onClick={() => { if (stillHere()) void inspect(node.id) }}>
        {caption}<Glyph name="locate" size={14}/>
      </button> : caption}</li>
    })}</ul>}
    <form className="pane-form" onSubmit={save}>
      <label>{uiText("研究问题")}<Choice aria-label={uiText("研究问题")} value={question?.id ?? ''} disabled={busy} onValueChange={value => {
          setQuestionId(value); setTargetId(''); setError('')
        }}>
          <option value="">{uiText("选择问题")}</option>
          {questions.map(node => <option key={node.id} value={node.id}>{titleOf(node)} · {
            node.parentId ? titleOf(objects.get(node.parentId)) : uiText('根空间')
          }{semanticStatuses[node.semantic?.status] && ` · ${semanticStatuses[node.semantic.status]}`}</option>)}
        </Choice>
      </label>
      {question && (candidateIds?.size > 0 || targetId) && <label>{uiText("证据指向")}<Choice aria-label={uiText("证据指向")} value={targetId} disabled={busy} onValueChange={value => {
          setTargetId(value); setError('')
        }}>
          <option value="">{uiText("研究问题本身")}</option>
          {!target && <option value={targetId} disabled>{uiText("候选解释已移除")}</option>}
          {[...(candidateIds ?? [])].map(id => <option key={id} value={id}>{titleOf(objects.get(id))}</option>)}
        </Choice>
      </label>}
      <label>{uiText("证据关系")}<Choice aria-label={uiText("证据关系")} value={meaning} disabled={busy} onValueChange={value => { setMeaning(value); setError('') }}>
          <option value="">{uiText("选择关系")}</option>
          {Object.entries(evidenceMeanings).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Choice>
      </label>
      <div className="pane-actions">
        <button type="submit" className="pane-command" disabled={busy || !question || !target || !meaning || alreadyLinked}>
          {busy ? uiText('正在关联…') : uiText('关联证据')}
        </button>
      </div>
      {alreadyLinked && <p className="inspect-hint" role="status">{uiText("已记录为")}{evidenceMeanings[meaning]}。</p>}
      {error && <p className="pane-alert" role="alert">{error}</p>}
    </form>
  </details>
}

function PinLegacySweep({ count, onPin }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function pin() {
    if (busy) return
    setBusy(true)
    setError('')
    try { await onPin() }
    catch (failure) { setError(failure.message) }
    finally { setBusy(false) }
  }
  return <div className="semantic-link-list">
    <p className="inspect-hint">{uiText("可将当前 ")}{count}{uiText(" 轮记录锁定为一组证据，用于评审研究问题。")}</p>
    <button type="button" className="pane-command" disabled={busy} onClick={pin}>{busy ? uiText('正在锁定…') : uiText('锁定各轮并标为证据')}</button>
    {error && <p className="pane-alert" role="alert">{error}</p>}
  </div>
}

function NodeDetails({node,edges,byId,world,store,edit,attach,openSpace,childCounts,onNotice,close,session,scope,locate,openDiscussion,locateMessage,reusableCounts,onOpenDecision,onInspectQuestion,reviewProposals,
  portFocus,onPortFocus,editNodePort,experimentFocus,pdfReaderAvailable}){
  const {id,data}=node, body=researchBody(node.content??'')
  const relations=edges.filter(edge=>edge.source.nodeId===id||edge.target.nodeId===id)
  const canonical=data.sourceId??id
  const sweepFocus=experimentFocus?.questionId===canonical ? experimentFocus : undefined
  const questionReview=world.questionReviews?.find(row=>row.id===canonical)
  const pendingVerification=world.verificationReviews?.some(row=>row.id===canonical)
  const projectNodes=new Map(world.nodes.map(node=>[node.id,node]))
  const savedSweep=projectNodes.get(canonical)
  const legacyTrials=legacySweepTrials(projectNodes,savedSweep)
  const suggestion=data.kind==='suggestion'
  const decision=suggestion ? managementSuggestionDecision(world,projectNodes.get(canonical)) : undefined
  const decisionContext=decision?.contextIds ?? decision?.proposal?.contextIds ?? []
  const mentions=ids=>ids.some(item=>item===canonical || projectNodes.get(item)?.sourceId===canonical)
  const references=world.messages.filter(m=>mentions(m.contextIds))
  const discussions=(world.threads??[]).filter(thread=>mentions(thread.contextIds))
  const remoteRelations=world.relations.filter(relation=>(relation.from===id||relation.to===id) && !relations.some(edge=>edge.id===relation.id))
  const childCount=childCounts.get(id)??0, ports=portsOf(node)
  const [full,setFull]=useState(false)
  const longBody=body.length>240||body.split('\n').length>6
  const update = changes => {
    const latest = store.getNode(id)
    if(latest)store.updateNode(id,{data:{...latest.data,...changes}})
  }
  const saveExperiment = (definition, expected) => session.mutateCanvas(base => {
    const current = session.read()
    if (base.id !== world.id || current.store !== store || current.scope !== scope) {
      throw Error(uiText('实验所在的画布已切换。请在原画布中保存草稿。'))
    }
    return experimentDefinitionPatch(base, id, canonical, expected, definition)
  })
  async function createExperimentFromArchive(definition, archive) {
    const stillHere = () => {
      const current = session.read()
      return current.world.id === world.id && current.store === store && current.scope === scope
    }
    let createdId
    await session.mutateCanvas(base => {
      if (!stillHere()) throw Error(uiText('实验记录所在的画布已切换，请在原画布中创建实验。'))
      const patch = experimentFromArchivePatch(base, { appearanceId: id, evidenceId: canonical, scope, archive, definition })
      createdId = patch.nodes[0].id
      return patch
    })
    if (stillHere()) {
      await session.open(scope, createdId)
      onNotice(uiText('已创建独立实验。'))
    }
  }
  async function saveExperimentSweep({ archive, settings, runs }) {
    const stillHere = () => {
      const current = session.read()
      return current.world.id === world.id && current.store === store && current.scope === scope
    }
    let summaryId
    await session.mutateCanvas(base => {
      if (!stillHere()) throw Error(uiText('画布已切换，请在原运行记录所在的空间中保存。'))
      const patch = experimentSweepPatch(base, { appearanceId: id, evidenceId: canonical, scope, archive, settings, runs })
      summaryId = patch.nodes[0].id
      return patch
    })
    if (stillHere()) {
      await session.open(scope, summaryId)
      onNotice(uiText('已保存参数扫描和各轮运行记录。'))
    }
  }
  async function pinLegacySweep() {
    await session.mutateCanvas(base => {
      const current = session.read()
      if (base.id !== world.id || current.scope !== scope || current.store !== store) {
        throw Error(uiText('画布已切换。请在原扫描汇总所在的空间中继续。'))
      }
      return pinLegacySweepPatch(base, id, canonical, savedSweep, legacyTrials)
    })
    onNotice(uiText('已锁定扫描证据。'))
  }
  const saveIr = (next, expected) => session.mutateCanvas(base => {
    if (base.id !== world.id) throw Error(uiText('项目已切换，请在原项目中继续编辑。'))
    return editIrPatch(base, id, canonical, expected, next)
  })
  const reviewQuestion = command => session.mutate(base => {
    if (base.id !== world.id) throw Error(uiText('项目已切换，请在原项目中复核。'))
    return { questionReview: command }
  })
  async function saveExcerpt(capture) {
    const stillHere = () => session.read().world.id === world.id && session.read().store === store && session.read().scope === scope
    await session.mutateCanvas(base => {
      if (!stillHere()) throw Error(uiText('画布已切换，请在原对象所在的空间中保存摘录。'))
      if (base.nodes.some(node => node.id === capture.evidenceId)) return null
      return sourceEvidencePatch(base, {...capture,appearanceId:id,sourceId:canonical,scope})
    })
    if (stillHere()) {
      await session.open(scope,capture.evidenceId)
      onNotice(uiText('已保存为画布证据。'))
    }
  }
  const citeEvidence = citation => session.mutateCanvas(base => {
    const current = session.read()
    if (base.id !== world.id || current.store !== store || current.scope !== scope) {
      throw Error(uiText('画布已切换，请在原笔记中添加引用。'))
    }
    return citeCanvasEvidencePatch(base, { ...citation, appearanceId: id, noteId: canonical, scope })
  })
  async function saveExperimentRevalidation(basis, run) {
    let evidenceId
    await session.mutate(base => {
      const patch = revalidatedExperimentEvidencePatch(base, basis, run)
      evidenceId = patch.nodes[0].id
      return patch
    })
    onNotice(uiText('复验证据已保存在实验所在空间。'))
    return evidenceId
  }
  async function saveQuestionRerun(basis, run, disposition, targetId) {
    let evidenceId
    await session.mutateCanvas(base => {
      const current = session.read()
      if (base.id !== world.id || current.scope !== scope || current.store !== store ||
          basis.questionId !== canonical) {
        throw Error(uiText('画布或研究问题已切换，请在原问题中保存复验。'))
      }
      const build = basis.sweep ? revalidatedExperimentSweepPatch : revalidatedExperimentEvidencePatch
      const patch = build(base, basis, run, disposition, targetId)
      evidenceId = patch.nodes[0].id
      return patch
    })
    if (disposition === 'record') onNotice(uiText('复验证据已保存在实验所在空间。'))
    else onNotice(uiText`复验证据已保存并关联${targetId && targetId !== basis.questionId ? uiText('候选解释') : uiText('当前问题')}。`)
    return evidenceId
  }
  return <WorkspacePane className="canvas-inspector" data-context="node" title={nodeTitle(node)}
    onClose={close} closeLabel={uiText("折叠面板")} meta={<NodeMeta {...{node,store}}/>}
    actions={<>{reviewProposals}{!suggestion&&<Action name="edit" label={uiText("编辑对象")} onClick={()=>edit(id)}/>}</>}>
    <div className="inspect-command" role="group" aria-label={uiText("对象操作")}>
      <Action name="discussion" label={uiText("围绕对象讨论")} onClick={()=>openDiscussion(id)}>{uiText("讨论")}</Action>
      <Action name="quote" label={uiText("引用到讨论")} onClick={()=>attach([id])}>{uiText("引用")}</Action>
      {!data.drawing&&<Action name="space" label={uiText('进入子空间')+(childCount?' · '+childCount+uiText(' 个对象'):'')} onClick={()=>openSpace(canonical)}>{uiText("子空间")}{childCount>0&&<small>{childCount}</small>}
      </Action>}
      <Action name="copy" label={suggestion?uiText('复制为笔记'):uiText('复制副本')} onClick={()=>duplicateObjects(store,[id])}/>
      <Action name="trash" label={uiText("删除节点")} className="delete-tool"
        onClick={()=>removeObjects(store,[id],{childCounts,reusableCounts,nodes:world.nodes,onNotice})}/>
    </div>
    {suggestion&&<div className="inspect-suggestion-origin">
      {decision ? <><span>{uiText("判断依据 r")}{decision.basisRevision}{decision.feedback&&uiText(' · 已评价')}</span>
        {onOpenDecision&&<button type="button" className="pane-command" onClick={()=>onOpenDecision(decision.id)}>{uiText("查看原始判断")}</button>}
      </> : <span>{uiText("已归档的管理建议")}</span>}
    </div>}
    {(body || data.media?.length>0 || data.sources?.length>0)&&<div className="inspect-content">
      <ResearchContent text={body} format={data.format??'plain'} media={data.media} sources={data.sources} onLocate={locate}
        pdfReaderAvailable={pdfReaderAvailable}
        bodyClassName={longBody&&!full?'research-reading-brief':undefined}
        onLocateMessage={locateMessage} hasMessage={id=>world.messages.some(message=>message.id===id)}
        hasObject={id=>projectNodes.has(id)} projectId={world.id} objectId={id} onCaptureEvidence={saveExcerpt}/>
      {longBody&&<button type="button" className="inspect-text-action" aria-expanded={full} onClick={()=>setFull(v=>!v)}>{full?uiText('收起正文'):uiText('展开正文')}</button>}
    </div>}
    {decisionContext.length>0&&<Group title={uiText("判断引用")} summary={decisionContext.length}>
      <ul className="inspect-list">{decisionContext.map(objectId=>{
        const target=resolveObject(projectNodes.get(objectId),projectNodes)
        return <li key={objectId}>{target ? <button type="button" className="inspect-item" onClick={()=>locate(objectId)}>
          <Glyph name="locate" size={14}/><span className="inspect-item-text"><strong>{titleOf(target)}</strong></span>
        </button> : <span className="inspect-hint">{uiText("原对象已删除 · ")}{objectId}</span>}</li>
      })}</ul>
    </Group>}
    {!suggestion&&<Group title={uiText("正文格式与来源")} initial={false}>
      <label className="inspect-value-line">{uiText("正文格式 ")}<Choice aria-label={uiText("正文格式")} value={data.format??'plain'} onValueChange={format=>update({format})}>
        <option value="plain">{uiText("纯文本")}</option><option value="markdown">Markdown</option></Choice></label>
      <SourceEditor sources={data.sources} onChange={sources=>update({sources})} nodes={world.nodes}
        objectId={canonical} format={data.format} onCite={data.drawing ? undefined : citeEvidence}/>
    </Group>}
    {data.experiment&&<Group title={uiText("实验定义")}><ExperimentDefinition definition={data.experiment} onChange={saveExperiment}/></Group>}
    {data.experimentRun&&<Group title={uiText("实验记录")}>
      <ExperimentRun run={data.experimentRun}/>
      <ExperimentDefinition key={canonical} definition={data.experimentRun.definition} archive={data.experimentRun}
        onCreate={createExperimentFromArchive}/>
      <ExperimentRevalidation basis={experimentRerunBasis(world.id, projectNodes, canonical)}
        onSaveEvidence={saveExperimentRevalidation} onLocate={locate}/>
      <ExperimentSweep key={id} archive={data.experimentRun} onSave={saveExperimentSweep}/>
    </Group>}
    {legacyTrials && <PinLegacySweep count={legacyTrials.length} onPin={pinLegacySweep}/>}
    {(data.kind==='evidence'||data.kind==='fact'||data.experimentRun)&&<QuestionEvidence appearanceId={id}
      {...{ world, scope, store, session, locate, onInspectQuestion }}/>}
    {!suggestion&&<Group title={uiText("项目语义")} summary={questionReview?.causes?.length?uiText('依据变化'):questionReview?uiText('新证据'):pendingVerification?uiText('待复验'):undefined}
      initial={Boolean(data.semantic) || ['ir', 'question'].includes(data.kind) || pendingVerification} reveal={sweepFocus}>
      <ProjectSemantics world={world} node={{...data,id:canonical,text:node.content}} locate={locate} onChange={semantic=>update({semantic})}
        onSaveIr={saveIr} onReviewQuestion={reviewQuestion} onSaveQuestionRerun={saveQuestionRerun} sweepFocus={sweepFocus}
        renderIrLocationPicker={props => <RepositoryLocations {...props}/>}/>
    </Group>}
    <Group title={uiText("空间与复用")} initial={Boolean(data.sourceId || reusableCounts.has(id))}>
      <Transfer {...{world,scope,session,onNotice,locate}} ids={[id]}/>
    </Group>
    <Group title={uiText("标签")} summary={data.tags?.length||undefined} initial={Boolean(data.tags?.length)}><TagEditor {...{store,node}}/></Group>
    <Group title={uiText("连接")} summary={relations.length+remoteRelations.length||undefined} initial={relations.length+remoteRelations.length>0}>
      {relations.length>0&&<EdgeList edges={relations} byId={byId} store={store} owner={id}/>}
      <RemoteConnections {...{ id, world, scope, projectNodes, remoteRelations, session, locate }}/>
    </Group>
    {!data.drawing&&<Group title={uiText("端口")} summary={ports.length||undefined} initial={Boolean(portFocus)} reveal={portFocus} onReveal={onPortFocus}>
      <PortEditor {...{world,node,editNodePort}}/>
    </Group>}
    <Group title={uiText("外观与几何")} initial={false}>
      <div className="inspect-value-line"><label htmlFor={'angle-'+id}>{uiText("旋转")}</label><span>
        <input id={'angle-'+id} aria-label={uiText("旋转角度")} className="geometry-input" type="number" step="15" key={node.angle}
          defaultValue={Math.round(node.angle*180/Math.PI*10)/10} onBlur={e=>{
            const angle=Number(e.target.value)*Math.PI/180
            if(e.target.value!==''&&Number.isFinite(angle)&&Math.abs(angle-node.angle)>.00001)store.updateNode(id,{angle})
            else e.target.value=String(Math.round(node.angle*180/Math.PI*10)/10)
          }} onKeyDown={e=>{if(e.key==='Enter')e.target.blur()}}/>°
      </span></div>
      <NodeColorPicker {...{store,node}}/>
    </Group>
    {(discussions.length>0||references.length>0)&&<Group title={uiText("相关讨论")} summary={discussions.length+references.length} initial={false}>
      {discussions.length>0&&<ul className="inspect-list">{discussions.map(thread=><li key={thread.id}>
        <button type="button" className="inspect-item" onClick={()=>openDiscussion(id,thread.id)}>
          <Glyph name="discussion" size={15}/><span className="inspect-item-text"><strong>{thread.title}</strong></span>
        </button>
      </li>)}</ul>}
      {references.length>0&&<ul className="reference-list">{references.map(message=><li key={message.id}>
        <details>
          <summary>{message.text.slice(0,86).replace(/\s+/g,' ')}{message.text.length>86?'…':''}</summary>
          <p>{message.text}</p>
          {locateMessage&&<button type="button" className="pane-command" onClick={()=>locateMessage(message.id)}>{uiText("查看原消息")}</button>}
        </details>
      </li>)}</ul>}
    </Group>}
  </WorkspacePane>
}

function Comparison({nodes,edges,byId,store,attach,childCounts,onNotice,close,world,scope,session,locate,reusableCounts,reviewProposals}){
  const title=nodes.length&&edges.length ? uiText('选区') : nodes.length ? uiText`选中 ${nodes.length} 个对象` : uiText`选中 ${edges.length} 条连接`
  const context=nodes.length>0&&edges.length>0 ? uiText`${nodes.length} 个对象 · ${edges.length} 条连接` : undefined
  const canClassify=nodes.some(node=>node.data.kind!=='suggestion')
  return <WorkspacePane className="canvas-inspector" data-context="selection" {...{title,context}} onClose={close}
    closeLabel={uiText("折叠面板")} actions={reviewProposals}>
    <div className="inspect-command" role="group" aria-label={uiText("选区操作")}>
      {nodes.length>0&&<><Action name="quote" label={uiText("引用所选对象")} onClick={()=>attach(nodes.map(n=>n.id))}>{uiText("引用")}</Action>
        <Action name="copy" label={uiText("复制所选")} onClick={()=>duplicateObjects(store)}/></>}
      <Action name="trash" label={uiText("删除所选")} className="delete-tool"
        onClick={()=>removeObjects(store,store.getSelection(),{childCounts,reusableCounts,nodes:world.nodes,onNotice})}/>
    </div>
    {(canClassify||nodes.length>1)&&<Group title={uiText("批量整理")}>
      {canClassify&&<label className="inspect-value-line">{uiText("统一类型")}<Choice aria-label={uiText("统一类型")} value="" onValueChange={value=>structureSelection(store,value)}>
        <option value="" disabled>{uiText("选择类型")}</option>{editableKinds.map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </Choice></label>}
      {nodes.length>1&&<label className="inspect-value-line"><span>{uiText("排列")}</span><Choice aria-label={uiText("对齐与分布")} value="" onValueChange={value=>alignSelection(store,value)}>
        <option value="" disabled>{uiText("对齐与分布")}</option><option value="left">{uiText("左对齐")}</option><option value="right">{uiText("右对齐")}</option>
        <option value="top">{uiText("顶部对齐")}</option><option value="bottom">{uiText("底部对齐")}</option>
        <option value="center-x">{uiText("水平居中")}</option><option value="center-y">{uiText("垂直居中")}</option>
        <option value="distribute-x" disabled={nodes.length<3}>{uiText("水平等距")}</option><option value="distribute-y" disabled={nodes.length<3}>{uiText("垂直等距")}</option>
      </Choice></label>}
      {nodes.length>1&&<label className="inspect-value-line">{uiText("布局")}<Choice aria-label={uiText("自动布局")} value="" onValueChange={value=>layoutSelection(store,value)}>
          <option value="" disabled>{uiText("选择布局方式")}</option>
          {Object.entries(layoutModes).map(([mode,label])=><option key={mode} value={mode}>{label}</option>)}
        </Choice>
      </label>}
      {nodes.length>1&&<div className="pane-actions">
        <button type="button" className="pane-command" onClick={()=>groupSelection(store)}>{uiText("编组")}</button>
        {nodes.some(node=>node.groups.length)&&<button type="button" className="pane-command" onClick={()=>ungroupSelection(store)}>{uiText("解组")}</button>}
      </div>}
    </Group>}
    {nodes.length>0&&<Group title={uiText("空间与复用")} initial={false}><Transfer {...{world,scope,session,locate,onNotice}} ids={nodes.map(node=>node.id)}/></Group>}
    <Group title={uiText("颜色")} initial={!nodes.length}><ColorPicker store={store} ids={store.getSelection()}/></Group>
    {nodes.length>0&&<Group title={uiText("所选对象")}>
      <ul className="compare-list">{nodes.map(node=><li key={node.id}>
        <div className="inspector-compare-heading"><strong>{nodeTitle(node)}</strong><Mark node={node}/></div>
        {node.content?.includes('\n')&&<p>{node.content.slice(node.content.indexOf('\n')+1)}</p>}
      </li>)}</ul>
    </Group>}
    {edges.length>0&&<Group title={uiText("所选连接")}><EdgeList {...{edges,byId,store}}/></Group>}
  </WorkspacePane>
}

function EdgeDetails({edge,byId,edit,locate,store,close,reviewProposals}){
  const from=byId.get(edge.source.nodeId),to=byId.get(edge.target.nodeId)
  const update = changes => {
    const current=store.getEdge(edge.id)
    const data = { ...current.data, ...changes }
    store.updateEdge(edge.id,{data,pathStyle:data.path??'bezier',style:{...edge.style,...relationStyle(data.color,data.direction)},
      ...(changes.path!==undefined&&data.path!==current.pathStyle?{control:undefined}:{})})
  }
  return <WorkspacePane className="canvas-inspector" data-context="edge" title={edge.content||uiText('未命名连接')}
    onClose={close} closeLabel={uiText("折叠面板")} actions={<>{reviewProposals}<Action name="edit" label={uiText("编辑标签")} onClick={()=>edit(edge.id)}/></>}>
    <div className="inspect-endpoints">
      {[from,to].map((node,index)=>node&&<button key={index} className="inspect-item" type="button" onClick={()=>locate(node.id)} title={uiText('定位 ')+nodeTitle(node)}>
        <i className="port-symbol" data-direction={index?'in':'out'} aria-hidden="true"/>
        <span className="inspect-item-text"><strong>{nodeTitle(node)}</strong>
          <small>{index?uiText('目标'):uiText('来源')} · {portById(node,index?'in':'out',portIdFor(edge,index?'in':'out'))?.name||(index?uiText('入口'):uiText('出口'))}</small></span>
      </button>)}
    </div>
    <div className="inspector-edge-fields">
      <RelationMeaning value={edge.data?.meaning} onChange={meaning=>update({meaning})}/>
      <label className="inspect-value-line">{uiText("方向 ")}<Choice aria-label={uiText("连接方向")} value={edge.data?.direction??''} onValueChange={direction=>update({direction})}>
        <option value="" disabled>{uiText("随端口")}</option><option value="forward">{uiText("单向")}</option><option value="both">{uiText("双向")}</option><option value="none">{uiText("无向")}</option></Choice></label>
      <label className="inspect-value-line">{uiText("路径 ")}<Choice aria-label={uiText("连接路径")} value={edge.data?.path??'bezier'} onValueChange={path=>update({path})}>
        <option value="bezier">{uiText("曲线")}</option><option value="straight">{uiText("直线")}</option><option value="polyline">{uiText("折线")}</option></Choice></label>
      <label className="inspect-value-line">{uiText("线型 ")}<Choice aria-label={uiText("连接线型")} value={edge.data?.line??'solid'} onValueChange={line=>update({line})}>
        <option value="solid">{uiText("实线")}</option><option value="dash">{uiText("虚线")}</option></Choice></label>
      {edge.pathStyle==='bezier'&&<p className="inspect-hint">{uiText("拖动连接中点调整曲线。")}</p>}
      {edge.control?.length>0&&<button type="button" className="pane-command" onClick={()=>store.updateEdge(edge.id,{control:undefined})}>{uiText("恢复自动路径")}</button>}
    </div>
    <Group title={uiText("颜色")} initial={false}><ColorPicker store={store} ids={[edge.id]} value={edge.data?.color}/></Group>
    <div className="inspect-command inspector-edge-actions" role="group" aria-label={uiText("连接操作")}>
      {edge.content&&<button type="button" className="pane-command" data-tone="muted" onClick={()=>clearEdgeLabel(store,edge.id)}>{uiText("清除标签")}</button>}
      <Action name="trash" label={uiText("删除连接")} className="delete-tool" onClick={()=>store.removeEdge(edge.id)}/>
    </div>
  </WorkspacePane>
}

export function WorkspaceInspector({view,childCounts,reusableCounts,openSpace,session,attach,edit,onNotice,close,locate,openDiscussion,locateMessage,onOpenDecision,onInspectQuestion,
  proposals=[],onReviewProposals,portFocus,onPortFocus,editNodePort,experimentFocus,pdfReaderAvailable}){
  const nodes=useNodes(),edges=useEdges(),selection=useSelection()
  const byId=new Map(nodes.map(n=>[n.id,n])),edgeById=new Map(edges.map(e=>[e.id,e]))
  const selectedNodes=selection.map(id=>byId.get(id)).filter(Boolean),selectedEdges=selection.map(id=>edgeById.get(id)).filter(Boolean)
  const mode=inspectorMode(selectedNodes,selectedEdges),{world,store,scope}=view
  const targets={nodes:selectedNodes.map(node=>node.id),relations:selectedEdges.map(edge=>edge.id)}
  const matches=onReviewProposals ? proposalsForSelection(proposals,targets,world) : []
  const reviewProposals=matches.length>0&&<button className="pane-command" type="button"
    aria-label={uiText`审阅 ${matches.length} 项相关提案`} onClick={()=>onReviewProposals(targets,matches.length===1?matches[0].proposal.id:undefined)}>{uiText("提案 ")}{matches.length}</button>
  if(mode==='node')return <NodeDetails key={selectedNodes[0].id} node={selectedNodes[0]}
    portFocus={portFocus?.id===selectedNodes[0].id ? portFocus : undefined} onPortFocus={onPortFocus} editNodePort={editNodePort} experimentFocus={experimentFocus}
    pdfReaderAvailable={pdfReaderAvailable}
    {...{edges,byId,world,store,edit,attach,openSpace,childCounts,onNotice,close,session,scope,locate,openDiscussion,locateMessage,reusableCounts,onOpenDecision,onInspectQuestion,reviewProposals}}/>
  if(mode==='selection')return <Comparison nodes={selectedNodes} edges={selectedEdges}
    {...{byId,store,attach,childCounts,onNotice,close,world,scope,session,locate,reusableCounts,reviewProposals}}/>
  if(mode==='edge')return <EdgeDetails key={selectedEdges[0].id} edge={selectedEdges[0]} {...{byId,edit,locate,store,close,reviewProposals}}/>
  const title=scope ? titleOf(world.nodes.find(node=>node.id===scope)) : uiText('根空间')
  return <Overview {...{title,nodes,edges,childCounts,openSpace,session,store,close}}/>
}
