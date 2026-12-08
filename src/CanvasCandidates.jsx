import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { nodeAABB } from '@canvas-harness/core'
import { useCamera } from '@canvas-harness/react'
import { workspaceRequest } from './Collaboration.jsx'
import { ResearchContent } from './ResearchContent.jsx'
import { Glyph } from './Glyph.jsx'
import { uiText } from './i18n.mjs'
import { defaultPlacement } from './project.mjs'
import { notePalette } from './editor-model.mjs'
import { kinds, titleOf } from './ui-labels.mjs'
import { proposalScopes } from './proposal-targets.mjs'
import { projectUrl } from './session.mjs'
import { useTransientDismiss } from './transient-ui.mjs'
import './canvas-candidates.css'

const keyOf = ({ id, reviewId }) => id + ':' + reviewId
const anchor = ({ x, y }) => ({ '--world-x': x + 'px', '--world-y': y + 'px' })
const path = (projectId, id, section = '') => projectUrl('/api/collaboration/proposals/' + encodeURIComponent(id) + section, projectId)
const brief = text => text?.trim().slice(0, 96).toWellFormed()
const proposalTitle = proposal => proposal.managementReview?.title || proposal.workerResult?.taskTitle || proposal.changes.find(c=>c.collection==='nodes')?.title || proposal.changes[0]?.title || uiText('候选修改')
const proposalActor = proposal => ({gpt:'ChatGPT',codex:'Codex',agent:proposal.managerOrigin?.managerId||'AI'})[proposal.actor]||proposal.actor
const overlaps = (a,b) => a.x<b.x+b.w && a.x+a.w>b.x && a.y<b.y+b.h && a.y+a.h>b.y
const readCandidate = (id, proposal, signal) =>
  workspaceRequest(path(id, proposal.id, '/candidate?reviewId=' + encodeURIComponent(proposal.reviewId)), undefined, { signal })
const button = (label, action, handler, disabled = false) =>
  <button type="button" data-candidate-action={action} disabled={disabled} onClick={handler}>{label}</button>

function withEdits(candidate, drafts) {
  const patch = structuredClone(candidate.patch)
  for (const [id, { text, position, label }] of Object.entries(drafts)) {
    for (const [collection, fields] of [['nodes', text === undefined ? null : { text }], ['positions', position],
      ['relations', label === undefined ? null : { label }]]) {
      if (!fields) continue
      const rows = patch[collection] ??= []
      const row = rows.find(row => row.id === id)
      if (row) Object.assign(row, fields)
      else rows.push({ id, ...fields })
    }
  }
  return patch
}

function atBoundary(box, target) {
  const mid = { x: box.x + box.w / 2, y: box.y + box.h / 2 }
  const dx = target.x - mid.x, dy = target.y - mid.y
  if (!dx && !dy) return mid
  const angle = box.angle ?? 0
  const cos = Math.cos(angle), sin = Math.sin(angle)
  const localX = dx * cos + dy * sin, localY = -dx * sin + dy * cos
  const t = .5 / Math.max(Math.abs(localX) / box.w, Math.abs(localY) / box.h)
  return { x: mid.x + dx * t, y: mid.y + dy * t }
}

function CandidateSurface({ panel, focus, ...props }) {
  const camera = useCamera()
  useLayoutEffect(() => {
    const el = panel.current
    const host = el?.parentElement
    if (!host) return
    const update = () => {
      const screenX = x => (x - camera.x) * camera.z
      const screenY = y => (y - camera.y) * camera.z
      const right = screenX(focus.at.x), left = screenX(focus.anchorBox?.x ?? focus.at.x)
      const top = screenY(focus.at.y)
      const width = el.offsetWidth, height = el.offsetHeight
      const gap = 12
      const slide = (value, total, size) => Math.max(gap, Math.min(value, total - gap - size))
      if (right + width + gap * 2 <= host.clientWidth && right >= 0) {
        el.style.left = right + gap + 'px'
        el.style.top = slide(top + 20, host.clientHeight, height) + 'px'
      } else if (left - width - gap * 2 >= 0 && left <= host.clientWidth) {
        el.style.left = left - width - gap + 'px'
        el.style.top = slide(top + 20, host.clientHeight, height) + 'px'
      } else {
        const bottom = screenY(focus.anchorBox ? focus.anchorBox.y + focus.anchorBox.h : focus.at.y)
        const below = host.clientHeight - bottom >= height + gap * 2 || top < height + gap * 2
        el.style.left = slide(left, host.clientWidth, width) + 'px'
        el.style.top = slide(below ? bottom + gap : top - height - gap, host.clientHeight, height) + 'px'
      }
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el); observer.observe(host)
    return () => observer.disconnect()
  }, [camera, focus, panel])
  return <section ref={panel} {...props}/>
}

// Projected rows are never entered into the Canvas Store: no selection history,
// dragging writes, Worker basis, or accidental commit through normal save.
function rowsForScope(view, detail, graph, proposal, drafts) {
  const live = graph.live
  const beforeNodes = new Map(detail?.before?.nodes.map(node => [node.id, node]))
  const afterNodes = new Map(detail?.after?.nodes.map(node => [node.id, node]))
  const beforePlaces = new Map(detail?.before?.positions.map(position => [position.id, position]))
  const afterPlaces = new Map(detail?.after?.positions.map(position => [position.id, position]))
  const object = id => afterNodes.get(id) ?? beforeNodes.get(id) ?? graph.nodes.get(id)
  const placement = id => {
    const base = afterPlaces.get(id) ?? beforePlaces.get(id) ?? live.get(id)
    return base && { ...base, ...drafts?.[id]?.position }
  }
  const subjects = new Map()
  const rows = [...(detail?.changes ?? proposal.changes)].sort((a, b) => Number(b.collection === 'nodes') - Number(a.collection === 'nodes'))
  for (const change of rows) {
    const { id, collection, operation } = change
    if (collection === 'relations') {
      const edge = detail?.after?.relations.find(row => row.id === id) ?? detail?.before?.relations.find(row => row.id === id) ?? graph.edges.get(id)
      if (!edge) continue
      const from = placement(edge.from), to = placement(edge.to)
      if (!from || !to || object(edge.from)?.parentId !== view.scope || object(edge.to)?.parentId !== view.scope) continue
      const center = place => ({ x: place.x + place.w / 2, y: place.y + place.h / 2 })
      const a = atBoundary(from, center(to)), b = atBoundary(to, center(from))
      const clipped = (b.x - a.x) * (to.x + to.w / 2 - from.x - from.w / 2) +
        (b.y - a.y) * (to.y + to.h / 2 - from.y - from.h / 2) <= 0
      const points = clipped ? undefined : [a, b]
      const mid = center(from), other = center(to)
      subjects.set(id, { id, collection, operation, text: drafts?.[id]?.label ?? edge.label, points, canLabel: operation !== 'remove' && Boolean(detail?.after?.relations.some(row => row.id === id)),
        at: points ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : { x: (mid.x + other.x) / 2, y: (mid.y + other.y) / 2 } })
      continue
    }
    if (!['nodes', 'positions'].includes(collection) || subjects.has(id)) continue
    const present = live.get(id)
    const oldHere = (beforeNodes.get(id) ?? graph.nodes.get(id))?.parentId === view.scope
    const newHere = (afterNodes.get(id) ?? graph.nodes.get(id))?.parentId === view.scope
    if (!oldHere && !newHere || !present && graph.nodes.has(id) && !afterNodes.has(id)) continue
    const oldPlace = beforePlaces.get(id) ?? present
    const newPlace = afterPlaces.get(id) ?? present ?? oldPlace
    if (!oldPlace && !newPlace) continue
    const prev = beforeNodes.get(id)
    const next = afterNodes.get(id)
    const leaving = !newHere || operation === 'remove'
    const state = leaving ? 'remove' : !oldHere || operation === 'add' ? 'add' : 'update'
    const place = { ...defaultPlacement, ...(leaving ? oldPlace ?? newPlace : newPlace), ...drafts?.[id]?.position }
    const content = (next ?? prev ?? graph.nodes.get(id))
    const resolved = content?.sourceId ? object(content.sourceId) : content
    const text = drafts?.[id]?.text ?? resolved?.text ?? change.title
    const b = nodeAABB(leaving ? present ?? place : place)
    subjects.set(id, { id, collection: 'nodes', operation: state, text,
      at: { x: b.x + b.w, y: b.y }, anchorBox: b, place, oldPlace, content: resolved, canMove: !leaving && Boolean(next ?? present),
      canText: !leaving && Boolean(content && !content.sourceId && !content.drawing && content.kind !== 'suggestion') })
  }
  for (const id of [...(proposal.managerOrigin?.anchorIds ?? []), ...(proposal.affectedViews ?? []).map(view => view.id), ...(proposal.managementReview?.contextIds ?? [])]) {
    const p = live.get(id)
    if (!p || subjects.has(id)) continue
    const b = nodeAABB(p)
    subjects.set(id, { id, collection: 'anchor', at: { x: b.x + b.w, y: b.y }, anchorBox: b, text: object(id)?.text })
  }
  return [...subjects.values()]
}

function CandidateCard({ row, renderSkin, active, stale, editable, editing, suspended, onSelect, onEdit, onText, onMove, onFinishEdit }) {
  const start = useRef()
  const camera = useCamera()
  const input = useRef(null)
  useEffect(() => { if (editing) input.current?.focus({ preventScroll: true }) }, [editing])
  const { place, content = {}, text = '' } = row
  const kind = content.kind ?? 'note', colors = notePalette(kind, content.color)
  const node = { ...place, id: row.id, data: { kind, ports: content.ports } }
  const interactive = row.operation !== 'remove' && !suspended && (active || row.operation === 'add')
  const stop = event => event.stopPropagation()
  return <div className="candidate-trace world-anchor" data-operation={row.operation} data-active={active}
    data-stale={stale || undefined} data-interactive={interactive || undefined} data-editing={editing || undefined}
    data-board-control data-candidate-control tabIndex={interactive ? 0 : undefined}
    aria-label={titleOf({text})} title={editing ? undefined : uiText('双击编辑候选 · 拖动调整位置')}
    style={{ ...anchor(place), '--trace-w': place.w + 'px', '--trace-h': place.h + 'px', '--trace-angle': place.angle + 'rad' }}
    onPointerDownCapture={event => {
      if (!interactive || event.button !== 0 || event.target.closest('textarea')) return
      stop(event)
      if (!onSelect()) return
      event.currentTarget.focus({preventScroll:true})
      if (!editable || !row.canMove) return
      event.currentTarget.setPointerCapture(event.pointerId)
      start.current = { x: event.clientX, y: event.clientY, position: place, z: camera.z, id: event.pointerId, moved: false }
    }} onPointerMoveCapture={event => {
      const p = start.current
      if (p?.id !== event.pointerId) return
      stop(event)
      if (!p.moved && Math.hypot(event.clientX-p.x,event.clientY-p.y)<4) return
      p.moved = true
      onMove({ x: p.position.x + (event.clientX - p.x) / p.z, y: p.position.y + (event.clientY - p.y) / p.z })
    }} onPointerUpCapture={event => {
      if (start.current?.id !== event.pointerId) return
      stop(event)
      start.current = undefined
    }}
    onPointerCancelCapture={() => { start.current = undefined }}
    onLostPointerCapture={() => { start.current = undefined }}
    onDoubleClickCapture={event => {
      if (event.target.closest('textarea')) return
      stop(event)
      if (interactive && editable && row.canText && onSelect()) onEdit()
    }}
    onContextMenuCapture={event => { if (!event.target.closest('textarea')) { event.preventDefault(); stop(event) } }}
    onKeyDownCapture={event => {
      stop(event)
      if (event.target.closest('textarea')) {
        if(event.key==='Escape'&&!event.nativeEvent.isComposing){event.preventDefault();onFinishEdit()}
        return
      }
      if (event.target !== event.currentTarget) return
      if (event.key === 'Enter' && interactive && editable && row.canText && onSelect()) {
        event.preventDefault(); stop(event); onEdit(); return
      }
      const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
      if (!direction || !interactive || !editable || !row.canMove || !onSelect()) return
      event.preventDefault(); stop(event)
      const step = event.shiftKey ? 10 : 1
      onMove({ x: place.x + direction[0] * step, y: place.y + direction[1] * step })
    }}>
    <article className="research-note candidate-note" data-kind={kind} data-tone={colors.dark ? 'dark' : 'light'}
      style={{'--node-surface':colors.bg,'--node-ink':colors.ink,'--node-muted':colors.muted,'--node-accent':colors.cardAccent,
        '--title-lines':place.h>=150?2:1}}>
      {renderSkin(node, colors)}
      <div className="note-surface-content">
        <header className="note-meta"><span className="note-type"><i className="kind-symbol"/>{kinds[kind] ?? kind}</span>
          <small className="candidate-note-status">{uiText(row.operation==='remove'?'待移除':stale?'待复核':'候选')}</small></header>
        {editing ? <textarea ref={input} data-candidate-text aria-label={uiText('候选内容')} maxLength={20000}
          value={text} onChange={event=>onText(event.target.value)} onBlur={onFinishEdit}/>
          : <><h2>{titleOf({text})}</h2><div className="note-description"><ResearchContent text={text.trim().split('\n').slice(1).join('\n')}
            format={content.format ?? 'plain'} media={content.media ?? []} sources={content.sources} preview/></div></>}
      </div>
    </article>
  </div>
}

export function CanvasCandidates({ view, selected, collaboration, session, onNotice, onOpenProposal, liveNodes, suspended, renderSkin,
  openSpace, candidateNavigation, onNavigateCandidate, onFocusCandidate, onNavigationHandled }) {
  const { scope, world } = view
  const [open, setOpen] = useState(null)
  const [drafts, setDrafts] = useState({})
  const [editingSubject, setEditingSubject] = useState(null)
  const [details, setDetails] = useState({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [indexOpen, setIndexOpen] = useState(false)
  const panel = useRef(null), indexRef = useRef(null)
  const navigationSeen = useRef(null)
  const camera = useCamera()
  const proposals = useMemo(() => [...(collaboration?.proposals ?? [])].sort((a,b) =>
    (a.createdAt??'').localeCompare(b.createdAt??'') || a.id.localeCompare(b.id)), [collaboration?.proposals])
  const graph = useMemo(() => ({
    nodes: new Map(world.nodes.map(node => [node.id, node])),
    edges: new Map(world.relations.map(edge => [edge.id, edge])),
    live: new Map(liveNodes.map(node => [node.id, node])),
  }), [world.nodes, world.relations, liveNodes])
  const locations = useMemo(() => new Map(proposals.map(p=>[p.id,proposalScopes(p,world)])),[proposals,world])
  const relevant = proposals.filter(p=>p.reviewId && locations.get(p.id).includes(scope))
  const childPending = new Map()
  for (const proposal of proposals) for (const target of locations.get(proposal.id)) {
    if (target===scope || target===null) continue
    let child=graph.nodes.get(target)
    const seen=new Set()
    while(child && child.parentId!==scope && !seen.has(child.id)) {
      seen.add(child.id);child=graph.nodes.get(child.parentId)
    }
    if(child && child.id!==scope && graph.live.has(child.id) && child.parentId===scope) {
      const ids=childPending.get(child.id)??new Set();ids.add(proposal.id);childPending.set(child.id,ids)
    }
  }
  const dirty=Object.keys(drafts).length!==0
  const navProposal=candidateNavigation?.projectId===world.id && candidateNavigation.scope===scope
    ? proposals.find(p=>p.id===candidateNavigation.id) : undefined
  const requested=[...new Map([...relevant,...(open?[open]:[]),...(navProposal?[navProposal]:[])].map(row=>[keyOf(row),row])).values()]
  const signature=requested.map(keyOf).join('|')
  useEffect(()=>{
    const req=new AbortController()
    const loaded=details
    setDetails(previous=>Object.fromEntries(requested.map(keyOf).filter(key=>previous[key]).map(key=>[key,previous[key]])))
    for(const proposal of requested) {
      const key=keyOf(proposal)
      if(loaded[key]?.currentRevision===world.revision || dirty&&open&&key===keyOf(open)&&loaded[key])continue
      readCandidate(world.id,proposal,req.signal).then(detail=>{
        if(!req.signal.aborted)setDetails(previous=>({...previous,[key]:detail}))
      }).catch(error=>{
        if(!req.signal.aborted && (proposal.id===open?.id||proposal.id===navProposal?.id))setError(error.message)
      })
    }
    return ()=>req.abort()
  },[world.id,world.revision,signature,dirty])
  const notice=open&&proposals.find(row=>row.id===open.id)
  const exact=open&&details[keyOf(open)]
  const changedReview=notice&&notice.reviewId!==open?.reviewId&&notice.reviewId!==open?.previousKey
  const stale=exact&&(exact.projectionRevision??exact.basisRevision)!==world.revision
  const needsRenewal=exact&&exact.basisRevision!==world.revision&&!stale&&exact.renewalStatus==='ready'
  const editable=Boolean(exact?.editable&&!stale&&!changedReview&&!suspended&&!busy)
  const activeRows=open&&rowsForScope(view,exact,graph,notice?.reviewId===open.reviewId?notice:open,drafts)
  const focus=activeRows?.find(row=>row.id===open.subjectId)??activeRows?.[0]??(open&&{
    id:'__proposal',collection:'anchor',text:proposalTitle(open),at:{x:camera.x+24/camera.z,y:camera.y+100/camera.z}
  })
  const changeCount=new Set((exact?.changes??open?.changes??[]).map(({collection,id})=>(collection==='positions'?'nodes':collection)+':'+id)).size
  const close=()=>{setOpen(null);setError('');setDrafts({});setEditingSubject(null)}
  useTransientDismiss(Boolean(open),target=>panel.current?.contains(target)||target.closest?.('[data-candidate-control]'),
    ()=>{if(!busy&&!dirty)close()},{windowBlur:false})
  useTransientDismiss(indexOpen,target=>indexRef.current?.contains(target),()=>setIndexOpen(false),{windowBlur:false})
  function inspect(proposal,subjectId) {
    setError('');setOpen({...proposal,subjectId});setDrafts({});setEditingSubject(null)
  }
  function selectCandidate(proposal,subjectId) {
    if(busy||suspended)return false
    if(open?.id===proposal.id) {
      if(open.subjectId!==subjectId){setOpen(previous=>({...previous,subjectId}));setEditingSubject(null)}
      return true
    }
    if(dirty){onNotice(uiText('请先保存当前候选修改。'));return false}
    inspect(proposal,subjectId)
    return true
  }
  useEffect(()=>{
    if(!navProposal||navigationSeen.current===candidateNavigation)return
    const detail=details[keyOf(navProposal)]
    if(!detail)return
    navigationSeen.current=candidateNavigation
    onNavigationHandled?.(candidateNavigation)
    if(dirty){onNotice(uiText('请先保存当前候选修改。'));return}
    inspect(navProposal)
    setIndexOpen(false)
    onFocusCandidate?.(rowsForScope(view,detail,graph,navProposal))
  },[candidateNavigation,navProposal,details,dirty])
  const draft=(id,fields)=>setDrafts(previous=>({...previous,[id]:{...previous[id],...fields}}))
  async function run(action) {
    if(!exact||busy||changedReview||suspended)return
    setBusy(true);setError('')
    try {
      if(action!=='dismiss'&&(session.hasUnsaved()||view.canvasPending))throw new Error(uiText('请先保存当前画布。'))
      const base=path(world.id,open.id)
      let current=exact,token={basisRevision:exact.basisRevision,reviewId:exact.reviewId}
      const adopt=detail=>{
        setDetails(previous=>({...previous,[keyOf(detail)]:detail}))
        setOpen({...open,reviewId:detail.reviewId,previousKey:current.reviewId})
        token={basisRevision:detail.basisRevision,reviewId:detail.reviewId}
        current=detail
      }
      if(needsRenewal&&(action==='apply'||action==='save'||action==='renew')) {
        const plan=await workspaceRequest(path(world.id,open.id,'/renewal'))
        if(plan.reviewId!==exact.reviewId||plan.status!=='ready'||plan.currentRevision!==world.revision)
          throw new Error(uiText('原依据有重叠变化，请切换到提案详情核对。'))
        const updated=await workspaceRequest(path(world.id,open.id,'/renewal'),{...token,revision:plan.currentRevision})
        adopt(await readCandidate(world.id,updated))
      }
      if(action==='save'||action==='apply'&&dirty) {
        adopt(await workspaceRequest(path(world.id,open.id,'/candidate'),{...token,patch:withEdits(current,drafts)}))
        setDrafts({});setEditingSubject(null)
      }
      if(action==='apply'||action==='dismiss') {
        await workspaceRequest(base,{...token,action})
        close();onNotice(action==='apply'?uiText('已采纳整组修改。'):uiText('已拒绝整组修改。'))
      }
      await Promise.allSettled([session.sync(),collaboration.refresh()])
    } catch(error) {
      setError(error.message)
      await Promise.allSettled([session.sync(),collaboration.refresh()])
    } finally {setBusy(false)}
  }
  if(!proposals.length&&!open)return null
  const candidates=[...relevant]
  if(open&&!candidates.some(row=>row.id===open.id))candidates.push(open)
  const markerSlots=new Map(),occupied=[]
  // Preserve independent groups. A later overlapping group never covers an
  // earlier one; the selected group's full preview takes precedence.
  const groups=candidates.map(proposal=>{
    const current=proposal.id===open?.id
    const detail=current?exact:details[keyOf(proposal)]
    const rows=current?activeRows:rowsForScope(view,detail,graph,proposal)
    return {proposal,current,detail,rows:rows??[]}
  }).sort((a,b)=>Number(b.current)-Number(a.current))
  for(const group of groups) {
    const bounds=group.rows.filter(row=>row.place&&row.operation!=='remove').map(row=>nodeAABB(row.place))
    group.show=group.current||(!open&&!bounds.some(a=>occupied.some(b=>overlaps(a,b))))
    if(group.show)occupied.push(...bounds)
  }
  const scopeTitle=id=>id===null?uiText('根画布'):titleOf(graph.nodes.get(id))
  return <div className="candidate-layer" data-suspended={suspended?'true':undefined}>
    <div className="candidate-index" ref={indexRef} data-board-control data-candidate-control>
      <button type="button" className="candidate-index-toggle" aria-expanded={indexOpen} onClick={()=>setIndexOpen(!indexOpen)}>{uiText`待审核 ${proposals.length}`}</button>
      {indexOpen&&<div className="candidate-index-list">
        {proposals.map(proposal=>{
          const spaces=locations.get(proposal.id),target=spaces.includes(scope)?scope:spaces[0]
          return <button type="button" key={proposal.id} data-active={open?.id===proposal.id} onClick={()=>{
            if(dirty||busy){onNotice(uiText('请先保存当前候选修改。'));return}
            setIndexOpen(false);onNavigateCandidate?.(proposal.id,target)
          }}><strong>{proposalTitle(proposal)}</strong><small>{proposalActor(proposal)} · {scopeTitle(target)}{spaces.length>1?` +${spaces.length-1}`:''}</small></button>
        })}
      </div>}
    </div>
    {[...childPending].map(([id,ids])=>{
      const b=nodeAABB(graph.live.get(id))
      return <button key={id} type="button" className="candidate-space-mark world-anchor" data-board-control data-candidate-control
        style={anchor({x:b.x+b.w,y:b.y+b.h})} onClick={()=>{
          if(dirty||busy){onNotice(uiText('请先保存当前候选修改。'));return}openSpace(id)
        }}>{uiText`子空间 · ${ids.size} 待审`}</button>
    })}
    {[...groups].reverse().flatMap(({proposal,current,detail,rows,show})=>{
      const primary=rows.find(row=>selected.includes(row.id))??rows[0]
      if(!primary)return []
      return rows.map(row=>{
        const removed=row.operation==='remove'
        const staleRow=detail?(detail.projectionRevision??detail.basisRevision)!==world.revision:proposal.stale
        const moved=row.place&&row.oldPlace&&(row.place.x!==row.oldPlace.x||row.place.y!==row.oldPlace.y)
        const ghost=show&&row.place&&detail?.projectionStatus==='ready'&&(row.operation==='add'||current||removed||moved)
        const actual=row.id===focus?.id
        const mark=row===primary||current||show&&row.operation==='add'
        const slotKey=Math.round(row.at.x*camera.z/72)+':'+Math.round(row.at.y*camera.z/28)
        const slot=markerSlots.get(slotKey)??0
        if(mark)markerSlots.set(slotKey,slot+1)
        return <div key={proposal.id+':'+row.id}>
          {ghost&&<CandidateCard {...{row,renderSkin,suspended}} active={Boolean(current)} stale={staleRow}
            editable={Boolean(detail?.editable&&!staleRow&&!busy&&!suspended&&(!current||!changedReview))}
            editing={Boolean(current&&editable&&editingSubject===row.id)} onSelect={()=>selectCandidate(proposal,row.id)}
            onEdit={()=>setEditingSubject(row.id)} onFinishEdit={()=>setEditingSubject(null)}
            onMove={position=>draft(row.id,{position})} onText={text=>draft(row.id,{text})}/>}
          {show&&row.points&&(current||!staleRow)&&<div className="candidate-edge-line world-anchor" aria-hidden="true"
            style={{...anchor(row.points[0]),'--edge-length':Math.hypot(row.points[1].x-row.points[0].x,row.points[1].y-row.points[0].y)+'px',
              '--edge-angle':Math.atan2(row.points[1].y-row.points[0].y,row.points[1].x-row.points[0].x)+'rad'}}/>}
          {mark&&<button type="button" className="candidate-mark world-anchor" data-board-control data-candidate-control
            data-proposal={proposal.id} data-subject={row.id} data-operation={row.operation}
            aria-expanded={Boolean(current&&actual)} style={{...anchor(row.at),'--mark-shift':slot*22+'px'}} disabled={suspended||busy}
            title={proposalActor(proposal)+' · '+proposalTitle(proposal)} aria-label={uiText('就地审阅候选修改')} onClick={()=>{
              if(current&&actual&&!dirty)close()
              else selectCandidate(proposal,row.id)
            }}><span aria-hidden="true">{removed?'−':row.operation==='add'?'+':'◇'}</span>
            {row===primary&&<span className="candidate-mark-word">{proposalTitle(proposal).slice(0,16)}{staleRow?' · '+uiText('待复核'):''}</span>}
          </button>}
        </div>
      })
    })}
    {open&&focus&&<CandidateSurface role="region" className="candidate-inline" {...{panel,focus}} data-board-control data-candidate-control
      aria-label={uiText('画布候选修改')} tabIndex={-1}
      onKeyDown={event=>{
        if(event.key==='Escape'&&!event.nativeEvent.isComposing&&!busy){
          event.preventDefault();event.stopPropagation();close()
        }
      }}>
      <header>
        <strong>{proposalActor(open)} · {proposalTitle(open)}<small>{changeCount>1&&uiText` · ${changeCount} 项`}</small></strong>
        {editable&&focus.canText&&<button type="button" aria-label={uiText('候选内容')} onClick={()=>setEditingSubject(focus.id)}><Glyph name="edit" size={15}/></button>}
        <button type="button" aria-label={uiText('关闭候选预览')} title={dirty?uiText('放弃未保存的候选修改'):undefined} onClick={close} disabled={busy}><Glyph name="close" size={16}/></button>
      </header>
      {exact&&changedReview&&<p role="status">{uiText('这份候选已有新版本。')}</p>}
      {exact&&stale&&!changedReview&&<p role="status">{uiText('项目依据已变化。先核对此修改，再采纳。')}</p>}
      {exact?.renewalStatus==='conflict'&&exact.conflicts?.length>0&&<div className="candidate-conflicts">{exact.conflicts.slice(0,4).map((conflict,i)=>
        <p key={i}>{conflict.title||conflict.id} · {conflict.fields?.join(', ')||conflict.reason}</p>)}</div>}
      {needsRenewal&&<p role="status">{uiText('已按最新画板预览，采纳时同步更新依据。')}</p>}
      {!exact?<p>{uiText('正在读取修改提案…')}</p>:editable&&focus.canLabel
        ?<textarea data-candidate-text rows={2} maxLength={500} aria-label={uiText('连接名称')} value={focus.text??''}
          onChange={event=>draft(focus.id,{label:event.target.value})}/>
        :<p className="candidate-excerpt">{(focus.collection==='anchor'?open.managerOrigin?.reason||open.managementReview?.title:brief(focus.text))||exact.subject||uiText('候选结构变更')}</p>}
      {error&&<p className="candidate-error" role="alert">{error}</p>}
      <footer>
        {changedReview&&notice?button(uiText('查看新版'),'reload',()=>inspect(notice,focus.id),busy):<>
          {(stale||!exact?.editable)&&onOpenProposal&&button(uiText('查看提案详情'),'details',()=>{
            close();onOpenProposal(open.id,exact?.reviewId??open.reviewId)
          },busy||dirty)}
          {needsRenewal&&button(uiText('核对新依据'),'renew',()=>run('renew'),busy||dirty||suspended)}
          {dirty&&button(uiText('保存候选'),'save',()=>run('save'),!editable)}
          {button(uiText('拒绝整组'),'dismiss',()=>run('dismiss'),busy||!exact||exact.status!=='pending')}
          {button(uiText('采纳整组'),'apply',()=>run('apply'),busy||stale||suspended||!exact||exact.status!=='pending'||dirty&&!editable)}
        </>}
      </footer>
    </CandidateSurface>}
  </div>
}
