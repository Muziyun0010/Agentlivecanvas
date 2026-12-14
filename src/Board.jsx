import { uiText } from './i18n.mjs'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createDefaultTextareaEditor, hitTestAny, nodeAABB, nodeLocalToWorld, paste, readClipboardFromDataTransfer, screenToWorld } from '@canvas-harness/core'
import { Canvas, useCamera, useEdges, useInteractionMode, useNode, useNodes, useSelection } from '@canvas-harness/react'
import { accent, addBoardObject, addRelation, applyBoardAttention, canvasBackground, noteStyle, noteAttention,
  noteAttentionColor, noteFooterOutside, noteFrameLayout, noteIsFolded, noteType, noteUsesCompactLayout, portEnd } from './board-store.mjs'
import { attachBoardInput, sampleDrawingColor } from './board-input.mjs'
import { boardTextIntake } from './board-intake.mjs'
import { clampDrawingRadius, defaultDrawingRadii, stepDrawingRadius } from './drawing-radius.mjs'
import { attachBoardMinimap } from './board-minimap.mjs'
import { defaultPlacement } from './project.mjs'
import { alignSelection, canvasHistoryControls, fitCamera, placeholderZoom, structureSelection, tierNames, viewBookmarkKey, zoomTier } from './workspace-view.mjs'
import { noteLayout, palette } from './theme.mjs'
import { isHexColor, localPort, notePalette, portsOf } from './editor-model.mjs'
import { groupBounds } from './canvas-projection.mjs'
import { clearEdgeLabel, detachSuggestionCopy, duplicateObjects, objectRemovalProblem, portEdges, removeObjects } from './editor-actions.mjs'
import { requestPortRemoval } from './EditorControls.jsx'
import { attachNodeFluid, visualContour, restingWorldPort, surfaceAnchor, warpSpaceField } from './node-fluid.mjs'
import { playSpacePortal } from './space-portal.mjs'
import { usePanelPresence, useTransientDismiss } from './transient-ui.mjs'
import { nodeBubbleFoil, nodeBubbleRipple, nodePrism } from './prism.mjs'
import { Glyph, SymbolAction } from './Glyph.jsx'
import { ColorPicker, drawingColorPresets } from './ColorPicker.jsx'
import { Choice } from './Choice.jsx'
import { PenPath } from './PenPath.jsx'
import { DrawingCursor } from './DrawingCursor.jsx'
import { ResearchContent } from './ResearchContent.jsx'
import { mountMarkdownTools } from './CanvasMarkdownEditor.jsx'
import { Experiment } from './Experiment.jsx'
import { loadExperimentDefinition } from './experiment-runtime.mjs'
import { experimentEvidenceDraft, experimentNodeDraft, isExperimentFileName } from './experiment-workflow.mjs'
import { groupSelection, layoutSelection, objectDragType, readObjectDrag, ungroupSelection } from './research-actions.mjs'
import { CanvasCandidates } from './CanvasCandidates.jsx'
import { childPendingProposals } from './proposal-targets.mjs'
import { useProjectAttention } from './project-attention.mjs'

import './research-workspace.css'
import './board-tools.css'
import { kinds, titleOf, directions, layoutModes, attentionLabels, activityLabels } from './ui-labels.mjs'

const drawingTools = { ink: uiText('手绘'), path: uiText('钢笔'), eraser: uiText('橡皮'), bucket: uiText('油漆桶'), rect: uiText('矩形'), ellipse: uiText('椭圆'), text: uiText('文字标注'), frame: uiText('区域框') }
const drawingGlyph = key => key === 'ink' || !drawingTools[key] ? 'draw' : key
const drawingShortcuts = { b: 'ink', p: 'path', e: 'eraser', g: 'bucket', v: 'select' }
const shortcutForDrawing = tool => Object.entries(drawingShortcuts).find(([, value]) => value === tool)?.[0].toUpperCase()
const drawingToolPreference = 'workbench:drawing-tool'
const drawingColorPreference = 'workbench:drawing-colors'
const recentColorLimit = 7
const stabilizerLevels = Array.from({ length: 16 }, (_, index) => String(index))
const strongStabilizerLevels = Array.from({ length: 7 }, (_, index) => `S-${index + 1}`)
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])

const textTarget = target => target.closest('input, textarea, select, [contenteditable], .canvas-editor')

function readDrawingColors() {
  try {
    const saved = JSON.parse(localStorage.getItem(drawingColorPreference))
    const color = isHexColor(saved?.color) ? saved.color.toLowerCase() : palette.ink
    const recent = Array.isArray(saved?.recent) ? [...new Set(saved.recent.filter(isHexColor)
      .map(value => value.toLowerCase()))].slice(0, recentColorLimit) : []
    const stabilizer = [...stabilizerLevels, ...strongStabilizerLevels].includes(saved?.stabilizer) ? saved.stabilizer : '0'
    const radii = {
      ink: clampDrawingRadius('ink', saved?.radii?.ink),
      eraser: clampDrawingRadius('eraser', saved?.radii?.eraser),
    }
    return { color, recent, stabilizer, radii }
  } catch { return { color: palette.ink, recent: [], stabilizer: '0', radii: defaultDrawingRadii } }
}

function radiusShortcut(event) {
  if (event.key === '[' || event.key === ']') {
    if (!(event.ctrlKey || event.metaKey || event.altKey) || event.getModifierState('AltGraph')) return event.key === '[' ? -1 : 1
  }
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return 0
  return event.code === 'BracketLeft' ? -1 : event.code === 'BracketRight' ? 1 : 0
}

function DrawingRadius({ tool, value, onChange, onExit }) {
  const [draft, setDraft] = useState(null)
  const cancel = useRef(false)
  const label = uiText`${drawingTools[tool]}半径`
  const unit = tool === 'ink' ? uiText('画布像素') : uiText('屏幕像素')
  function finish(event) {
    const text = event.currentTarget.value.trim().replace(',', '.')
    if (!cancel.current && /^-?(?:\d+\.?\d*|\.\d+)$/.test(text)) {
      onChange(tool, Number(text))
    }
    cancel.current = false
    setDraft(null)
  }
  return <label className="drawing-radius" title={uiText`${label} · ${unit} · [ / ] 调节`}>
    <span>{uiText("半径")}</span>
    <input type="text" inputMode="decimal" maxLength={8} aria-label={`${label}，${unit}`} value={draft ?? String(value)}
      onChange={event => setDraft(event.target.value)} onBlur={finish}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || !['Enter', 'Escape'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        cancel.current = event.key === 'Escape'
        event.currentTarget.blur()
        onExit()
      }}/>
    <span aria-hidden="true">px</span>
  </label>
}

function DrawingColors({ preferences, onChange, sampling, onSample }) {
  const { color, recent } = preferences
  const [open, setOpen] = useState(false)
  const paletteRef = useRef(null), trigger = useRef(null)
  const latestCustomColor = useRef(null)
  const panelId = useId()
  const values = [...recent.map(value => [null, value]),
    ...drawingColorPresets.filter(([, value]) => !recent.includes(value))].slice(0, recentColorLimit)
  const inside = target => paletteRef.current?.contains(target)
  useTransientDismiss(open, inside, dismiss, { escapeFrom: target => !inside(target) })

  function dismiss() {
    if (latestCustomColor.current) onChange(latestCustomColor.current, true)
    latestCustomColor.current = null
    setOpen(false)
  }

  function close() {
    dismiss()
    trigger.current?.focus({ preventScroll: true })
  }
  return <div className="drawing-colors" role="group" aria-label={uiText("绘图色卡")} ref={paletteRef} data-board-control
    onKeyDown={event => {
      if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }}>
    <SymbolAction name="eyedropper" size={18} label={uiText("取色")} title={uiText("画布取色 · Alt 临时取色 · Shift + 点击取屏幕色")}
      pressed={Boolean(sampling)} onClick={event => { dismiss(); onSample({ screen: event.shiftKey }) }}/>
    {values.map(([name, value]) => <button key={value} type="button" className="drawing-color-choice"
      aria-label={name ? uiText`预设绘图色 ${name} ${value}` : uiText`最近使用的绘图色 ${value}`}
      aria-pressed={color === value} title={name ? `${name} · ${value}` : value}
      onClick={() => { dismiss(); onChange(value, true) }}>
      <span style={{ '--drawing-color': value }}/>
    </button>)}
    <button type="button" className="drawing-color-choice drawing-color-custom" aria-label={uiText`自由调色，当前色 ${color}`}
      ref={trigger} title={uiText`自由调色 · ${color}`} aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={() => open ? dismiss() : setOpen(true)}><span style={{ '--drawing-color': color }}/></button>
    {open && <ColorPicker id={panelId} initialColor={color} onClose={close} onChange={value => {
      latestCustomColor.current = value
      onChange(value)
    }}/>}
  </div>
}

function canvasRight(host, { width, left, right }) {
  const panel = host.closest('.workspace').querySelector('.context-panel[data-open="true"]')
  // The edge sheet reveals without changing the camera or the canvas.
  // Reserve its final extent rather than sampling the animation's width.
  const panelLeft = panel ? right-(panel.querySelector('.glass-body')?.offsetWidth??panel.offsetWidth) : undefined
  return panelLeft > left + 320 && panelLeft < right ? panelLeft - left - 24 : width
}

function noteEditor(options) {
  if (options.node.data?.kind === 'suggestion') {
    let disposed = false
    queueMicrotask(() => { if (!disposed) options.onCancel() })
    return { getValue: () => options.node.content ?? '', focus() {}, setValue() {}, destroy() { disposed = true } }
  }
  let closed = false, composing = false, deferredCommit = false
  function commit(value) {
    if (closed) return
    if (composing) { deferredCommit = true; return }
    closed = true
    options.onCommit(value)
  }
  function cancel() {
    if (closed) return
    closed = true
    options.onCancel()
  }
  const editor = createDefaultTextareaEditor({...options,onCommit:commit,onCancel:cancel})
  const input = options.container.querySelector('textarea')
  const edge = options.node.id.startsWith('__edge-label:')
  const markdown = !edge && options.node.type === noteType && options.node.data?.format === 'markdown'
  input.setAttribute('aria-label', edge ? uiText('连接名称') : options.node.type === 'text' ? uiText('文字标注') : uiText('便签标题与正文'))
  input.parentElement.classList.add('canvas-editor')
  input.maxLength = edge ? 500 : 20000
  input.placeholder = edge ? uiText('连接名称') : options.node.type === 'text' ? uiText('文字标注')
    : markdown ? uiText('第一行写标题，换行写 Markdown 正文…') : uiText('第一行写标题，换行写正文…')
  const host = options.container.closest('[tabindex="0"]')
  const wrap = input.parentElement
  if(edge)wrap.classList.add('edge-label-editor')
  const right = canvasRight(host, host.getBoundingClientRect())
  const oldWidth=parseFloat(wrap.style.width),oldHeight=parseFloat(wrap.style.minHeight)
  const oldLeft=parseFloat(wrap.style.left),oldTop=parseFloat(wrap.style.top)
  const width = Math.min(right - 20, markdown ? 690 : Infinity, Math.max(edge ? 140 : markdown ? 365 : 238, oldWidth))
  const height = Math.min(host.clientHeight * 0.52, Math.max(edge ? 23 : markdown ? 150 : 86, oldHeight))
  function positionPreview(show) {
    const hostHeight = host.clientHeight
    const needed = show ? Math.min(hostHeight * 0.76, Math.max(height, 400)) : height
    const top = Math.max(8, Math.min(hostHeight - needed - 16, oldTop + (edge ? (oldHeight - height) / 2 : 0)))
    wrap.style.top = top + 'px'
    if (markdown) wrap.style.maxHeight = Math.max(height, hostHeight - top - 16) + 'px'
  }
  wrap.style.width = width + 'px'
  wrap.style.minHeight = height + 'px'
  wrap.style.left = Math.max(10, Math.min(right - width - 10, oldLeft+(edge?(oldWidth-width)/2:0))) + 'px'
  positionPreview(false)
  const saveAndFocus = () => { commit(input.value); if (closed) host.focus({ preventScroll: true }) }
  const cancelAndFocus = () => { cancel(); host.focus({ preventScroll: true }) }

  input.addEventListener('compositionstart', () => { composing = true })
  input.addEventListener('compositionend', () => {
    composing = false
    if (deferredCommit) queueMicrotask(() => commit(input.value))
  })
  const keys = markdown ? wrap : input
  keys.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) { event.stopImmediatePropagation(); return }
    if (event.key === 'Escape' || (event.key === 'Enter'&&(edge&&!event.shiftKey||event.ctrlKey||event.metaKey))) {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') cancelAndFocus()
      else saveAndFocus()
    }
  }, true)
  const tools = markdown ? mountMarkdownTools({ wrap, input, node: options.node, save: saveAndFocus,
    leave: () => commit(input.value), cancel: cancelAndFocus, isComposing: () => composing, positionPreview }) : null
  const outside=event=>{if(!wrap.contains(event.target))commit(input.value)}
  document.addEventListener('pointerdown',outside,true)
  return {
    ...editor,
    setValue(value) { editor.setValue(value); tools?.refresh() },
    destroy() {
      closed = true
      document.removeEventListener('pointerdown', outside, true)
      tools?.destroy()
      editor.destroy()
    },
  }
}

function PortHandle({ port, nodeId, style, lod = false }) {
  return <span className={'port'+(lod?' lod-port world-anchor':'')} data-port={port.direction}
    data-port-id={port.id} data-port-node={nodeId} data-port-side={port.side}
    title={(port.name ? port.name+' · ' : '')+directions[port.direction]+uiText(' · 拖动连接，右键管理')} style={style}>
    {port.name && <span className="port-name">{port.name}</span>}
  </span>
}

function NodeSkin({node,store,colors}){
  const uid=useId(),m=nodePrism(colors),{w,h}=node
  const d=visualContour(store,node).path
  const stops=values=>values.map(([offset,color])=><stop key={offset} offset={offset} stopColor={color}/>)
  const grad=(suffix,x2,values)=><linearGradient id={uid+suffix} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={x2} y2={h}>{stops(values)}</linearGradient>
  const url=suffix=>'url(#'+uid+suffix+')'
  return <svg className="node-skin" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
    <defs>
      {grad('-body',w*.30,m.body)}{grad('-rim',w,m.rim)}{grad('-focus',w,m.focus)}
      <linearGradient id={uid+'-foil'} className="node-foil-field" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={w} y2={h}>
        {stops(nodeBubbleFoil)}
      </linearGradient>
      <radialGradient id={uid+'-press'} className="node-press-field" gradientUnits="userSpaceOnUse" cx={w/2} cy={h/2} r="1">
        {stops(nodeBubbleRipple)}
      </radialGradient>
    </defs>
    <path data-node-contour className="node-outline" d={d} style={{fill:url('-body'),stroke:'none'}}/>
    <path data-node-contour className="node-sink" d={d} fill={palette.canvas} stroke="none"/>
    <path data-node-contour className="node-foil" d={d} fill={url('-foil')} stroke="none"/>
    <path data-node-contour className="node-press" d={d} fill={url('-press')} stroke="none"/>
    <path data-node-contour className="node-rim" d={d} stroke={url('-rim')} fill="none"/>
    <path data-node-contour className="node-focus" d={d} stroke={url('-focus')} fill="none"/>
  </svg>
}

export function NoteCard({ id, store, selected, childrenCount, pendingCount = 0, open, tier, onMenu, onInspect, projectId }) {
  const node = useNode(id)
  const [properties, setProperties] = useState(false)
  const propertiesPresent = usePanelPresence(properties, 180)
  const propertyArea = useRef(null)
  const propertyTrigger = useRef(null)
  useTransientDismiss(properties,target=>propertyArea.current?.contains(target)||propertyTrigger.current?.contains(target),
    ()=>setProperties(false),{wheel:true})
  useEffect(()=>{
    if(!properties)return
    return store.subscribe('interaction',state=>{if(state.mode!=='idle')setProperties(false)})
  },[store,properties])
  const body = useRef(null)
  const heading = useRef(null)
  const footer = useRef(null)
  const previousHeight = useRef(null)
  const [overflow, setOverflow] = useState(false)
  const [footerWidth, setFooterWidth] = useState(0)
  const [titleHeight,setTitleHeight]=useState(noteLayout.titleLine)
  const folded = node && noteIsFolded(node)
  const experiment = node?.data.experiment
  useLayoutEffect(() => {
    const region = body.current
    if (!region) return
    const measure = () => {
      if (heading.current) setTitleHeight(heading.current.offsetHeight)
      setOverflow(region.scrollHeight > region.clientHeight + 1)
      if (footer.current) {
        const children = [...footer.current.children]
        const gap = Number.parseFloat(getComputedStyle(footer.current).columnGap) || 0
        setFooterWidth(children.reduce((width, child) => width +
          (child.classList.contains('note-tags') ? Math.min(child.scrollWidth, 48) :
            Math.max(child.scrollWidth, child.offsetWidth)), 0) + Math.max(0, children.length - 1) * gap)
      }
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(region)
    if (heading.current) observer.observe(heading.current)
    if (footer.current) for (const child of footer.current.children) observer.observe(child)
    // Worker results can resize the content while the scrollable body stays fixed.
    if (region.firstElementChild) observer.observe(region.firstElementChild)
    return () => observer.disconnect()
  }, [node?.content, node?.data, node?.w, node?.h, tier, titleHeight, folded, experiment, childrenCount, pendingCount])
  if (!node) return null
  const text = node.content ?? ''
  const suggestion = node.data.kind === 'suggestion'
  const lines = text.trim().split('\n')
  const editProperties = (kind, stable) => {
    structureSelection(store, kind, stable, [id])
    setProperties(false)
  }
  const edit = () => { store.setSelection([id]); store.beginEdit(id) }
  const attention = noteAttention(node)
  const compact = noteUsesCompactLayout(node)
  const colors = notePalette(node.data.kind,node.data.color)
  const ports = portsOf(node)
  const tags = node.data.tags ?? []
  const media = node.data.media ?? []
  const description = lines.slice(1).join('\n')
  const { top, bottom, metaLine, bodyLine, footLine, gap } = noteFrameLayout(node)
  const hasExpandableContent = Boolean(description || media.length || experiment)
  const outsideFooter = noteFooterOutside(node, titleHeight, footerWidth, hasExpandableContent && !folded)
  const bodyRoom = node.h - top - bottom - metaLine - titleHeight - gap * 2 - (outsideFooter ? 0 : footLine + gap)
  const bodyHeight = Math.max(0, Math.floor(bodyRoom / bodyLine) * bodyLine)
  const showExpand = hasExpandableContent && (overflow || node.data.stable || (previousHeight.current !== null && node.h > previousHeight.current))
  function expand() {
    const p = body.current
    if (compact || overflow) {
      if (experiment) {
        previousHeight.current ??= node.h
        const required = Math.ceil(p.scrollHeight / bodyLine) * bodyLine
        const titleGrowth = node.h < 150 ? noteLayout.titleLine : 0
        const fitted = node.h + Math.max(0, required - bodyRoom) + titleGrowth
        const minimum = folded ? experimentNodeDraft(experiment).size.h : defaultPlacement.h
        store.updateNode(id, { h: Math.max(minimum, fitted) })
      } else {
        previousHeight.current = node.h
        store.updateNode(id, { h: Math.max(defaultPlacement.h, node.h + p.scrollHeight - p.clientHeight + 2) })
      }
    } else {
      store.updateNode(id, { h: node.data.stable ? 108 : previousHeight.current ?? defaultPlacement.h })
      previousHeight.current = null
    }
  }
  function saveEvidence(run) {
    const { position, data, text: evidenceText, relation } = experimentEvidenceDraft({ ...node.data, id, text }, node, run)
    let evidence
    store.batch(() => {
      evidence = addBoardObject(store, position, data, evidenceText)
      if (relation) addRelation(store, id, evidence, relation.label, undefined, { fromPort: relation.fromPort })
    })
    store.setSelection([evidence])
  }
  return <article className="research-note" data-note-id={id} data-selected={selected}
    data-space-drop={node.data.sourceId ?? id}
    data-kind={node.data.kind} data-folded={folded} data-tone={colors.dark ? 'dark' : 'light'} style={{ '--body-height': bodyHeight + 'px',
      '--note-top':top+'px','--note-bottom':bottom+'px','--note-gap':gap+'px',
      '--node-surface':colors.bg,'--node-ink':colors.ink,'--node-muted':colors.muted,'--node-accent':colors.cardAccent,
      '--title-lines':node.h>=150&&!folded?2:1 }}>
    <NodeSkin {...{node,store,colors}}/>
    <div className="note-surface-content">
    <header className="note-meta">
      <div className="note-type"><button ref={propertyTrigger} className="note-kind card-control" type="button"
        aria-label={suggestion ? uiText('查看管理建议') : uiText('便签属性 · ') + kinds[node.data.kind]} aria-expanded={suggestion ? undefined : properties}
        onClick={() => suggestion ? onInspect(id) : setProperties(!properties)}>
        <i className="kind-symbol" aria-hidden="true"/>{kinds[node.data.kind]}</button>
        {attention ? <button className="card-control note-review stable-label" type="button"
          style={{ '--note-review-ink': colors.dark ? noteAttentionColor : '#7c4106' }} title={attentionLabels[attention] + uiText(' · 查看项目语义')}
          onClick={() => onInspect(id)}>{attentionLabels[attention]}</button>
          : node.data.stable && <span className="stable-label">{uiText("· 已稳定")}</span>}</div>
      <div className="note-actions">
        <button className="card-control node-icon" type="button" draggable data-object-drag-source
          aria-label={uiText("拖动对象到其他空间")} title={uiText("拖到项目树、其他节点或面包屑移动到空间")}
          onDragStart={event=>{
            const ids=(selected?store.getSelection():[id]).filter(value=>store.getNode(value))
            event.dataTransfer.setData(objectDragType,JSON.stringify({projectId,ids}))
            event.dataTransfer.effectAllowed='move'
          }} onClick={()=>onInspect(id)}><Glyph name="pan" size={14}/></button>
        {!suggestion && <button className="card-control node-icon" type="button" title={uiText("编辑")} aria-label={uiText("编辑节点")} onClick={edit}>
          <Glyph name="edit" size={15}/></button>}
        <button className="card-control node-icon" type="button" title={uiText("节点操作")} aria-label={uiText("节点操作")}
          onClick={e=>onMenu(e,id)}><Glyph name="more" size={15}/></button>
      </div>
    </header>
    <h2 ref={heading} title={titleOf({ text })}>{titleOf({ text })}</h2>
    <div ref={body} className={'note-description'+(folded ? ' folded-text' : '')} data-experiment={Boolean(experiment)}>
      {!folded && experiment ? <Experiment definition={experiment} onSaveEvidence={saveEvidence}/>
        : <ResearchContent text={description} format={node.data.format ?? 'plain'} media={media} sources={node.data.sources} preview/>}
    </div>
    <div className="note-foot" ref={footer} data-outside={outsideFooter}>
      {(childrenCount>0 || pendingCount>0) ? <button className="card-control space-action" data-populated="true"
        onClick={() => open(id)}><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6 3v10"/></svg>{childrenCount > 0 ? uiText`${childrenCount} 个子节点` : null}{pendingCount > 0 && <span className="note-space-pending">{childrenCount > 0 ? ' · ' : ''}{uiText`${pendingCount} 待审`}</span>}<span aria-hidden="true"> ↗</span></button>
        : node.data.sourceId ? <button className="card-control" title={uiText("查看原对象与复用位置")} onClick={()=>onInspect(id)}>{uiText("共享对象 ↗")}</button>
        : tags.length ? <div className="note-tags" title={tags.join(' · ')}>{tags.map(tag=><span key={tag}>#{tag}</span>)}</div>
        : <span className="note-port-count" title={uiText("入口与出口数量")}>{ports.length ? <><i aria-hidden="true"/>{ports.filter(p=>p.direction==='in').length}<span aria-hidden="true">/</span>{ports.filter(p=>p.direction==='out').length}</> : uiText('无端口')}</span>}
      {hasExpandableContent && <button className="card-control more-text" data-available={Boolean(showExpand)}
        disabled={!showExpand} aria-hidden={!showExpand || undefined} onClick={expand}>{compact || overflow ? uiText('展开') : uiText('收起')}</button>}
    </div>
    {propertiesPresent && !suggestion && <div ref={propertyArea} className="note-properties" data-open={properties} inert={!properties}>
      <Choice aria-label={uiText("节点类型")} value={node.data.kind} onValueChange={editProperties}>
        {Object.entries(kinds).filter(([key]) => key !== 'suggestion').map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Choice>
      <button className="card-control" onClick={() => editProperties(undefined, !node.data.stable)}>
        {node.data.stable ? uiText('取消稳定') : uiText('标为稳定')}</button>
      <button className="card-control" onClick={() => {setProperties(false);onInspect(id)}}>{uiText("更多")}</button>
    </div>}
    </div>
    {ports.map(port => {
      const p=surfaceAnchor(node,localPort(node,port),null)
      return <PortHandle key={port.id} port={port} nodeId={id} style={{left:p.x,top:p.y}}/>
    })}
  </article>
}

const worldAnchor = ({ x, y }) => ({ '--world-x': x + 'px', '--world-y': y + 'px' })
const presentationLevel = camera => camera.z < placeholderZoom ? 'hidden' : zoomTier(camera.z)

function SelectionOverlay({ store, id, level }) {
  const mode = useInteractionMode()
  if (!['idle', 'panning', 'zooming'].includes(mode)) return null
  const node = store.getNode(id)
  if (!node || level !== 'structure') return null
  return portsOf(node).map(port => {
    const end = portEnd(node, port.direction === 'out',port.id)
    const p=restingWorldPort(node,end.localOffset)
    return <PortHandle key={port.id} port={port} nodeId={id} lod style={worldAnchor(p)}/>
  })
}

function SpaceMarkers({ nodes }) {
  const mode = useInteractionMode()
  const camera = useCamera()
  if (mode === 'dragging' || mode === 'resizing') return null
  return nodes.map(({ node, count }) => {
    const point = nodeLocalToWorld({ x: node.w, y: node.h }, node)
    const outside = node.w * camera.z < (String(count).length + 3) * 6 + 10 || node.h * camera.z < 26
    return <span key={node.id} className="space-marker world-anchor" data-outside={outside} aria-hidden="true"
      style={worldAnchor(point)}>↳ {count}</span>
  })
}

function ZoomControls({ changeZoom, fit }) {
  const camera = useCamera()
  const editing = useInteractionMode() === 'editing'
  return <div className="zoom-controls" aria-label={uiText("视口缩放")}
    onPointerDown={event => { if (editing) event.preventDefault() }}>
    <SymbolAction name="minus" label={uiText("缩小")} disabled={editing} onClick={() => changeZoom(.8)}/>
    <span className="zoom-level" title={uiText('当前缩放 · ')+tierNames[zoomTier(camera.z)]+uiText('视图')}>{Math.round(camera.z*100)}%</span>
    <SymbolAction name="plus" label={uiText("放大")} disabled={editing} onClick={() => changeZoom(1.25)}/>
    <SymbolAction name="fit" label={uiText("适应画布")} disabled={editing} onClick={() => fit()}/>
  </div>
}

function BoardOverview({ store, viewport, open = true }) {
  const canvas = useRef(null)
  useLayoutEffect(() => {
    const host = viewport.current?.querySelector('[data-canvas-host]')
    if (host) return attachBoardMinimap(canvas.current, host, store, accent)
  }, [store, viewport])
  return <div className="board-overview" data-open={open} inert={!open} data-board-control>
    <canvas ref={canvas} aria-label={uiText("小地图")}/>
    <span className="board-overview-limit">{uiText("对象过多，无法预览")}</span>
  </div>
}

function GroupMarkers({ view, liveNodes, onToggle }) {
  const { world, scope, store } = view
  return store.getAllGroups().map(group => {
    const members = group.collapsed ? world.positions.filter(p => p.groups?.includes(group.id))
      : liveNodes.filter(node => node.groups.includes(group.id))
    const bounds = groupBounds(members, group.collapsed)
    if (!bounds) return null
    return <section key={group.id} className="canvas-group world-anchor" data-collapsed={Boolean(group.collapsed)}
      style={{ ...worldAnchor({ x: bounds.left, y: bounds.top }), width: bounds.right - bounds.left,
        height: bounds.bottom - bounds.top }} aria-label={group.name || uiText('编组')}>
      <div className="canvas-group-title" data-board-control>
        <button type="button" disabled={group.collapsed} onClick={()=>store.setSelection(members.map(member=>member.id))}>
          {group.name || uiText('编组')} · {members.length}</button>
        <button type="button" aria-label={group.collapsed ? uiText('展开编组') : uiText('折叠编组')}
          onClick={()=>onToggle({ id: group.id, scope, collapsed: !group.collapsed })}>{group.collapsed ? '▸' : '▾'}</button>
      </div>
    </section>
  })
}

export function Board({ view, attach, childCounts, reusableCounts, onNotice, direction, portal, openSpace, onInspect, onGroupToggle, onInterrupt, onTransfer, onNewExperiment, editNodePort, traverseHistory, appearance, participants = [], collaboration, session, onOpenProposal, candidateNavigation, onNavigateCandidate, onNavigationHandled }) {
  const { store, scope, needsFit, focusId, focusVersion } = view
  const { records } = useProjectAttention(view.world)
  useLayoutEffect(() => applyBoardAttention(store, records), [store, records])
  const viewport = useRef(null)
  const draftNoteHost = useRef(null)
  const draftNoteEditor = useRef(null)
  useEffect(() => () => { draftNoteEditor.current?.destroy(); draftNoteEditor.current = null }, [store])
  const selected = useSelection()
  const liveNodes = useNodes()
  useEdges() // Recompute connected socket states on graph changes.
  const interaction = useInteractionMode()
  const { canUndo, canRedo } = canvasHistoryControls(view, interaction)
  const [hand, setHand] = useState(false)
  const [tool, setTool] = useState('select')
  const [lastDrawingTool, setLastDrawingTool] = useState(() => {
    try {
      const stored = localStorage.getItem(drawingToolPreference)
      if (Object.hasOwn(drawingTools, stored)) return stored
    } catch { /* The toolbar can still retain its choice for the current view. */ }
    return 'ink'
  })
  const [drawMenu, setDrawMenu] = useState(null)
  const [drawingColors, setDrawingColors] = useState(readDrawingColors)
  const colorPreferences = useRef(drawingColors)
  const [eyedropper, setEyedropper] = useState(null)
  const [temporaryEyedropper, setTemporaryEyedropper] = useState(false)
  const eyedropperRequest = useRef(null)
  const [map, setMap] = useState(false)
  const mapPresent = usePanelPresence(map, 190)
  const [returnCamera, setReturnCamera] = useState(null)
  const bookmarkKey = viewBookmarkKey(view.world.id, scope)
  const [bookmark, setBookmark] = useState(() => {
    try { return JSON.parse(localStorage.getItem(bookmarkKey)) }
    catch { return null }
  })
  const bookmarkSave = useRef(null)
  const bookmarkMenuId = useId()
  const drawn = useRef(null), drawList = useRef(null), mediaPicker = useRef(null)
  const experimentPicker = useRef(null), experimentImportPoint = useRef(null)
  const fileImports = useRef(new Set())
  const drawMenuId = useId()
  const pan = tool === 'pan'
  const drawing = Object.hasOwn(drawingTools, tool)
  const canChooseColor = drawing && tool !== 'eraser'
  const canSizeDrawing = Object.hasOwn(defaultDrawingRadii, tool)
  const drawingShortcut = shortcutForDrawing(lastDrawingTool)
  const removal = useRef(null)
  useLayoutEffect(() => {
    removal.current = { childCounts, reusableCounts, nodes: view.world.nodes, onNotice }
  }, [childCounts, reusableCounts, view.world.nodes, onNotice])
  const [arrival] = useState(direction)
  const [level, setLevel] = useState(() => presentationLevel(store.getCamera()))
  const [menu,setMenu]=useState(null)
  const menuRef=useRef(null)
  const bookmarkMenu = menu?.bookmark
  const [help,setHelp]=useState(false)
  const helpPresent = usePanelPresence(help, 180)
  const helpRef=useRef(null)
  const tier = level === 'hidden' ? 'structure' : level
  const onPresent = useCallback((camera, previous) => {
    const next = presentationLevel(camera)
    if (!previous || next !== presentationLevel(previous)) return () => setLevel(next)
  }, [])
  const createDrawing = useCallback((type, position, color) => {
    const id = addBoardObject(store, position, { drawing: { type }, ports: [], color }, type === 'frame' ? uiText('区域') : '')
    store.setSelection([id])
    if (type === 'text') store.beginEdit(id)
  }, [store])
  const persistDrawingPreferences = useCallback(next => {
    colorPreferences.current = next
    setDrawingColors(next)
    try { localStorage.setItem(drawingColorPreference, JSON.stringify(next)) } catch { /* Keep the options for this view. */ }
  }, [])
  function setStabilizer(level) {
    persistDrawingPreferences({ ...colorPreferences.current, stabilizer: level })
  }
  function setDrawingRadius(kind, value) {
    const previous = colorPreferences.current
    const size = clampDrawingRadius(kind, value)
    if (size !== previous.radii[kind]) {
      persistDrawingPreferences({ ...previous, radii: { ...previous.radii, [kind]: size } })
    }
  }
  const rememberDrawingColor = useCallback((value, used = false) => {
    if (!isHexColor(value)) return
    const color = value.toLowerCase(), previous = colorPreferences.current
    if (previous.color === color && (!used || previous.recent[0] === color)) return
    const recent = used ? [color, ...previous.recent.filter(item => item !== color)].slice(0, recentColorLimit) : previous.recent
    const next = { ...previous, color, recent }
    persistDrawingPreferences(next)
  }, [persistDrawingPreferences])
  const drawingColorUsed = useCallback(color => rememberDrawingColor(color, true), [rememberDrawingColor])
  const receiveSample = useCallback((color, manual) => {
    if (!isHexColor(color)) {
      removal.current.onNotice(uiText('无法读取这里的颜色，请试试画布上的其他位置。'))
      return
    }
    rememberDrawingColor(color, true)
    if (manual) setEyedropper(null)
  }, [rememberDrawingColor])
  useLayoutEffect(() => attachBoardInput(viewport.current, store, {
    createDrawing, drawingColor: () => colorPreferences.current.color, brushStabilizer: () => colorPreferences.current.stabilizer,
    drawingRadius: kind => colorPreferences.current.radii[kind],
    onUseColor: drawingColorUsed, onSampleColor: receiveSample,
    removalProblem: id => objectRemovalProblem(id, removal.current),
    onNotice: message => removal.current.onNotice(message),
  }), [store, createDrawing, drawingColorUsed, receiveSample])
  useEffect(() => () => eyedropperRequest.current?.abort(), [store])
  useEffect(() => attachNodeFluid(viewport.current,store,appearance.motion),[store,appearance.motion])
  useEffect(() => {
    const pending = fileImports.current
    return () => pending.forEach(controller => controller.abort())
  }, [store])
  useTransientDismiss(Boolean(menu),target=>menuRef.current?.contains(target),()=>setMenu(null),{
    wheel:true, escapeFrom:target=>!bookmarkMenu||!menuRef.current?.contains(target),
  })
  useLayoutEffect(() => {
    if (!menu || !menuRef.current || !viewport.current) return
    const element = menuRef.current, host = viewport.current
    const visual = window.visualViewport
    const margin = 8, gap = 4
    const place = () => {
      const box = host.getBoundingClientRect()
      const left = Math.max(box.left, visual?.offsetLeft ?? box.left) + margin
      const top = Math.max(box.top, visual?.offsetTop ?? box.top) + margin
      const right = Math.min(box.right, visual ? visual.offsetLeft + visual.width : box.right) - margin
      const bottom = Math.min(box.bottom, visual ? visual.offsetTop + visual.height : box.bottom) - margin
      element.style.maxWidth = Math.max(1, right-left) + 'px'
      element.style.maxHeight = Math.max(1, bottom-top) + 'px'
      const width = element.offsetWidth, height = element.offsetHeight
      const anchor = menu.bookmark?.getBoundingClientRect()
      const x = anchor?.left ?? menu.x
      const above = (anchor?.top ?? menu.y)-gap
      const below = (anchor?.bottom ?? menu.y)+gap
      const opensAbove = Boolean(anchor) || (below+height>bottom && above-top>bottom-below)
      const desiredTop = opensAbove ? above-height : below
      element.style.left = Math.max(left, Math.min(x, right-width))-box.left + 'px'
      element.style.top = Math.max(top, Math.min(desiredTop, bottom-height))-box.top + 'px'
      element.style.transformOrigin = opensAbove ? 'left bottom' : 'left top'
    }
    place()
    if (bookmarkMenu) element.querySelector('button')?.focus({ preventScroll: true })
    const life = new AbortController()
    visual?.addEventListener('resize',place,{signal:life.signal})
    visual?.addEventListener('scroll',place,{signal:life.signal})
    const resize = new ResizeObserver(place)
    resize.observe(host)
    resize.observe(element)
    return () => { life.abort(); resize.disconnect() }
  }, [menu, bookmarkMenu])
  useTransientDismiss(help,target=>helpRef.current?.contains(target),()=>setHelp(false),{wheel:true})
  useTransientDismiss(Boolean(drawMenu), target => drawn.current?.contains(target), () => setDrawMenu(null), {
    wheel: true, escapeFrom: target => !drawn.current?.contains(target),
  })
  useLayoutEffect(() => {
    if (drawMenu) (drawList.current.querySelector('[aria-checked="true"]') ?? drawList.current.firstElementChild)?.focus({ preventScroll: true })
  }, [drawMenu])
  useEffect(()=>{
    return store.subscribe('interaction',state=>{
      if(state.mode!=='idle'){setMenu(null);setHelp(false)}
    })
  },[store])
  useLayoutEffect(() => {
    if (arrival !== 'switch') viewport.current.querySelector('[data-canvas-host]')?.focus({ preventScroll: true })
  }, [arrival])
  useEffect(() => {
    const release = event => {
      if (event.type === 'blur' || event.code === 'Space') setHand(false)
      if (event.type === 'blur' || event.key === 'Alt') setTemporaryEyedropper(false)
    }
    window.addEventListener('keyup', release)
    window.addEventListener('blur', release)
    return () => { window.removeEventListener('keyup', release); window.removeEventListener('blur', release) }
  }, [])

  function visibleArea() {
    const host = viewport.current
    const bounds = host.getBoundingClientRect()
    const { width, height } = bounds
    const end = canvasRight(host, bounds)
    const margin = width < 650 ? 24 : 52
    // The canvas extends behind the top inscriptions. Fit the content
    // into the readable area without creating a separate header band.
    const hud = host.closest('.workspace')?.querySelector('.workspace-hud')
    const options = viewport.current.querySelector('.drawing-options')
    const controls = options ?? hud
    const hudBottom = controls ? controls.getBoundingClientRect().bottom - bounds.top + 18 : (scope===null?72:96)
    const top = Math.min(Math.max(margin,hudBottom),Math.max(24,height*.38))
    const bottom = width < 420 ? 110 : 64
    return { x: margin, y: top, width: Math.max(1, end - margin * 2), height: Math.max(1, height - top - bottom) }
  }

  const fit = useCallback(id => {
    if (store.getInteractionState().mode === 'editing') return
    const focused = id && store.getNode(id)
    store.setCamera(fitCamera(focused ? [focused] : store.getAllNodes(), visibleArea(), 0.18, focused ? 1.24 : 1))
  }, [store,scope])

  useLayoutEffect(() => { if (needsFit) fit(focusId) }, [needsFit, fit, focusId, focusVersion])
  useLayoutEffect(() => {
    const host = viewport.current
    if (!host || (arrival !== 'enter' && arrival !== 'exit')) return
    const cam = store.getCamera()
    const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight)
    let ox = portal?.originX ?? 0.5, oy = portal?.originY ?? 0.5
    let rect = arrival === 'enter' ? (portal?.rect ?? null) : null
    if (arrival === 'exit' && portal?.fromScope) {
      const originNode = store.getNode(portal.fromScope)
      if (originNode) {
        const sw = originNode.w * cam.z, sh = originNode.h * cam.z
        const cx = (originNode.x - cam.x) * cam.z + sw / 2
        const cy = (originNode.y - cam.y) * cam.z + sh / 2
        ox = Math.min(0.94, Math.max(0.06, cx / w))
        oy = Math.min(0.94, Math.max(0.06, cy / h))
        const halfW = Math.max(24, sw / 2), halfH = Math.max(18, sh / 2)
        const radius = Math.min(halfW, halfH, Math.max(4, 11 * cam.z))
        rect = { cx, cy, halfW, halfH, radius }
      }
    }
    host.style.setProperty('--portal-x', (ox * 100).toFixed(2) + '%')
    host.style.setProperty('--portal-y', (oy * 100).toFixed(2) + '%')
    warpSpaceField(store, {
      cx: rect?.cx ?? w * ox,
      cy: rect?.cy ?? h * oy,
      direction: arrival,
      duration: arrival === 'enter' ? 290 : 280,
    })
    if (portal?.portalHandled) return
    return playSpacePortal(host.closest('.workspace') ?? host, {
      direction: arrival,
      originX: ox,
      originY: oy,
      rect,
      duration: arrival === 'enter' ? 420 : 360,
    })
  }, [arrival, store])

  function center() {
    const { x, y, width, height } = visibleArea()
    return { x: x + width / 2, y: y + height / 2 }
  }

  function zoom(factor) {
    if (store.getInteractionState().mode === 'editing') return
    const point = center()
    const camera = store.getCamera()
    const worldPoint = screenToWorld(point, camera)
    const z = Math.min(3, Math.max(0.18, camera.z * factor))
    store.setCamera({ x: worldPoint.x - point.x / z, y: worldPoint.y - point.y / z, z })
  }

  function addExperiment(point = screenToWorld(center(), store.getCamera())) {
    onNewExperiment(point)
  }

  async function addFiles(files, point = screenToWorld(center(), store.getCamera()), mode = 'drop') {
    if (!files.length) return
    const pending = fileImports.current
    const controller = new AbortController()
    const { signal } = controller
    pending.add(controller)
    const entries = [], failures = []
    try {
      for (const file of files.slice(0, 16)) {
        if (signal.aborted) return
        try {
          if (mode === 'experiment' || mode === 'drop' && isExperimentFileName(file.name)) {
            const definition = await loadExperimentDefinition(file, signal)
            entries.push(experimentNodeDraft(definition, file.name))
          } else {
            const res = await fetch('/api/assets', { method: 'POST', body: file, signal, headers: {
              'Content-Type': file.type || 'application/octet-stream', 'X-Workbench-Filename': encodeURIComponent(file.name),
            } })
            const result = await res.json()
            if (!res.ok) throw Error(result.error)
            const type = imageTypes.has(file.type) ? 'image' : file.type === 'application/pdf' || /\.pdf$/i.test(file.name) ? 'pdf' : 'file'
            const attachment = { type, name: file.name.slice(0, 240), url: result.url }
            entries.push({ size: { w: 330, h: type === 'image' ? 290 : 166 },
              data: { media: [attachment], format: 'markdown' }, text: file.name })
          }
        } catch (error) { if (!signal.aborted) failures.push(`${file.name}：${error.message}`) }
      }
      if (signal.aborted || !viewport.current?.isConnected) return
      if (entries.length) {
        const ids = []
        const separateExperiments = entries.some(entry => entry.data.kind === 'experiment')
        store.batch(() => entries.forEach(({ size, data, text }, index) => {
          const x = point.x + (separateExperiments ? index % 2 * 412 : index * 30)
          const y = point.y + (separateExperiments ? Math.floor(index / 2) * 512 : index * 38)
          ids.push(addBoardObject(store, { x, y, ...size }, data, text))
        }))
        store.setSelection(ids)
      }
      if (failures.length) onNotice(failures[0])
      else if (files.length > 16) onNotice(uiText('一次最多导入 16 个文件。'))
    } finally {
      pending.delete(controller)
    }
  }

  function addIncomingText(event, data, point, linkDrag) {
    const incoming = boardTextIntake(data, linkDrag)
    if (!incoming) return
    event.preventDefault()
    event.stopPropagation()
    if (incoming.error) {
      onNotice(incoming.error)
      return
    }
    const { w, h } = defaultPlacement
    const position = point ?? screenToWorld(center(), store.getCamera())
    const x = position.x - (point ? 0 : w / 2)
    const y = position.y - (point ? 0 : h / 2)
    const id = addBoardObject(store, { x, y, w, h }, incoming.data, incoming.text)
    store.setSelection([id])
  }

  function dropContent(event) {
    const data = event.dataTransfer
    if (textTarget(event.target)) return
    if (data.types.includes(objectDragType)) {
      const destination=event.target.closest('[data-space-drop]')?.dataset.spaceDrop
      if(destination) {
        event.preventDefault()
        const ids=readObjectDrag(data,view.world.id)
        if(ids.length)void onTransfer(ids,destination)
      }
      return
    }
    const files = Array.from(data.files)
    const bounds = viewport.current.getBoundingClientRect()
    const point = screenToWorld({ x: event.clientX - bounds.left, y: event.clientY - bounds.top }, store.getCamera())
    if (files.length) {
      event.preventDefault()
      void addFiles(files, point)
      return
    }
    addIncomingText(event, data, point, true)
  }

  function add(point) {
    if (draftNoteEditor.current) { draftNoteEditor.current.focus(); return }
    if (!draftNoteHost.current || store.getInteractionState().mode === 'editing') return
    const { w, h } = defaultPlacement
    const p = point ?? screenToWorld(center(), store.getCamera())
    const position = { x:p.x-w/2,y:p.y-h/2 }
    const data = { kind:appearance.template,format:'markdown',stable:false }
    const finish = () => {
      const editor = draftNoteEditor.current
      draftNoteEditor.current = null
      editor?.destroy()
    }
    // Until the first non-empty save, the note is only an editor. No canvas
    // change, autosave, or undo record is created by opening or cancelling it.
    store.setSelection([])
    draftNoteEditor.current = noteEditor({
      node:{...defaultPlacement,...position,id:'__draft-note',type:noteType,content:'',data,style:noteStyle,groups:[]},
      container:draftNoteHost.current,camera:store.getCamera(),dpr:window.devicePixelRatio||1,
      onCommit:value=>{ finish(); if(value.trim()){const id=addBoardObject(store,position,data,value);store.setSelection([id])} },
      onCancel:finish,
    })
  }

  function remove(ids=store.getSelection()) {
    removeObjects(store,ids,removal.current)
  }

  function showMenu(event,id,portId) {
    event.preventDefault()
    event.stopPropagation()
    if(store.getInteractionState().mode==='editing')return
    if(id && !store.getSelection().includes(id))store.setSelection([id])
    const host=viewport.current
    const rect=host.getBoundingClientRect()
    const x=event.clientX-rect.left,y=event.clientY-rect.top
    setMenu({id,portId,x:event.clientX,y:event.clientY,
      point:screenToWorld({x,y},store.getCamera())})
  }
  function contextMenu(event) {
    if(event.target.closest?.('.canvas-context-menu,textarea,input,select,[data-candidate-control]'))return
    if (['creating-ink', 'erasing-ink', 'creating-shape'].includes(store.getInteractionState().mode)) {
      event.preventDefault()
      return
    }
    const port=event.target.closest?.('[data-port-id]')
    if(port)return showMenu(event,port.dataset.portNode,port.dataset.portId)
    const card=event.target.closest?.('[data-note-id]')
    if(card)return showMenu(event,card.dataset.noteId)
    const rect=viewport.current.getBoundingClientRect()
    const worldPoint=screenToWorld({x:event.clientX-rect.left,y:event.clientY-rect.top},store.getCamera())
    const hit=hitTestAny(store,worldPoint,store.getCamera().z)
    showMenu(event,hit?.nodeId??hit?.edgeId)
  }

  function saveBookmark() {
    const camera = store.getCamera()
    try { localStorage.setItem(bookmarkKey, JSON.stringify(camera)) }
    catch { onNotice(uiText('无法保存当前空间视角。')); return }
    setBookmark(camera)
    onNotice(uiText('已保存当前空间视角。'))
  }

  function showBookmarkMenu(event) {
    event.preventDefault()
    event.stopPropagation()
    if (!bookmark) return
    const target = event.currentTarget.getBoundingClientRect()
    setMenu({ bookmark: event.currentTarget, x: target.left, y: target.top })
  }

  function bookmarkTriggerKeys(event) {
    if (!event.nativeEvent.isComposing && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
      showBookmarkMenu(event)
    }
  }

  function bookmarkMenuKeys(event) {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    setMenu(null)
    bookmarkMenu.focus({ preventScroll: true })
  }

  function removeBookmark() {
    try { localStorage.removeItem(bookmarkKey) }
    catch { onNotice(uiText('无法删除当前空间的视角书签。')); return }
    setBookmark(null)
    setMenu(null)
    bookmarkSave.current?.focus({ preventScroll: true })
    onNotice(uiText('已删除当前空间的视角书签。'))
  }

  function editOrInspect(id) {
    if (store.getNode(id)?.data?.kind === 'suggestion') onInspect(id)
    else store.beginEdit(id)
  }

  function inspectSuggestionOnDoubleClick(event) {
    if (hand || tool !== 'select' || textTarget(event.target) || event.target.closest('button, [data-board-control]')) return
    const host = event.target.closest('[data-canvas-host]')
    if (!host) return
    const box = host.getBoundingClientRect(), camera = store.getCamera()
    const point = screenToWorld({ x: event.clientX - box.left, y: event.clientY - box.top }, camera)
    const hit = hitTestAny(store, point, camera.z)
    if (hit?.kind !== 'body' || !('nodeId' in hit) || store.getNode(hit.nodeId)?.data?.kind !== 'suggestion') return
    event.preventDefault()
    event.stopPropagation()
    onInspect(hit.nodeId)
  }

  function activateTool(next) {
    cancelEyedropper()
    setTemporaryEyedropper(false)
    setTool(next)
    setDrawMenu(null)
    if (Object.hasOwn(drawingTools, next) && next !== lastDrawingTool) {
      setLastDrawingTool(next)
      try { localStorage.setItem(drawingToolPreference, next) } catch { /* Keep the current view's tool. */ }
    }
    viewport.current?.querySelector('[data-canvas-host]')?.focus({ preventScroll: true })
  }

  function cancelEyedropper() {
    eyedropperRequest.current?.abort()
    eyedropperRequest.current = null
    setEyedropper(null)
  }

  async function beginEyedropper({ screen }) {
    if (eyedropper) { cancelEyedropper(); return }
    if (store.getInteractionState().mode !== 'idle') return
    const host = viewport.current.querySelector('[data-canvas-host]')
    host?.focus({ preventScroll: true })
    function useCanvasPicker() {
      setEyedropper('local')
      onNotice(uiText('点画布取色，或按 Enter 取画布中央的颜色。按 Esc 退出。'))
    }
    if (!screen || typeof globalThis.EyeDropper !== 'function') { useCanvasPicker(); return }
    const request = new AbortController()
    eyedropperRequest.current = request
    setEyedropper('native')
    try {
      const { sRGBHex } = await new globalThis.EyeDropper().open({ signal: request.signal })
      if (!request.signal.aborted) {
        setEyedropper(null)
        rememberDrawingColor(sRGBHex, true)
      }
    } catch (error) {
      if (request.signal.aborted) return
      if (error.name === 'AbortError') setEyedropper(null)
      else useCanvasPicker()
    } finally {
      if (eyedropperRequest.current === request) eyedropperRequest.current = null
    }
  }

  function drawingContextMenu(event) {
    event.preventDefault()
    event.stopPropagation()
    setDrawMenu(event.currentTarget)
  }

  function drawingKeys(event) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && drawMenu) {
      event.preventDefault()
      event.stopPropagation()
      setDrawMenu(null)
      drawMenu.focus({ preventScroll: true })
      return
    }
    if (!drawMenu && (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey)) {
      event.preventDefault()
      event.stopPropagation()
      setDrawMenu(event.target)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    if (!drawMenu && !event.key.startsWith('Arrow')) return
    event.preventDefault()
    if (!drawMenu) { setDrawMenu(event.target); return }
    const items = [...drawList.current.children], index = items.indexOf(event.target)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (index + 1) % items.length : (index <= 0 ? items.length - 1 : index - 1)
    items[next].focus()
  }

  function keyDown(event) {
    if (textTarget(event.target) || event.target.closest?.('[data-candidate-control]') || event.nativeEvent.isComposing) return
    if (bookmarkMenu && menuRef.current?.contains(event.target)) return
    const command = event.ctrlKey || event.metaKey
    const key = event.key.toLowerCase()
    const host = event.target.closest('[data-canvas-host]')
    const inDrawingOptions = event.target.closest('.drawing-options, .drawing-colors')
    if (host && key === 'escape') onInterrupt?.()
    if (key === 'alt' && canChooseColor && !hand && !command && !event.shiftKey && (host || inDrawingOptions) &&
        (tool !== 'path' || viewport.current.dataset.penDraft !== 'true') && store.getInteractionState().mode === 'idle') {
      event.preventDefault()
      setTemporaryEyedropper(true)
      return
    }
    if (inDrawingOptions) return
    if (eyedropper && key === 'escape') {
      event.preventDefault()
      event.stopPropagation()
      cancelEyedropper()
      return
    }
    if (eyedropper === 'local' && host && key === 'enter' && !command && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      const box = host.getBoundingClientRect()
      receiveSample(sampleDrawingColor(host, store, box.left + box.width / 2, box.top + box.height / 2), true)
      return
    }
    if (key === 'escape' && tool !== 'select' && store.getInteractionState().mode === 'idle') {
      if (!drawMenu) setTool('select')
      return
    }
    if (event.target.closest('button, summary, [role="slider"]')) return
    if (!command && event.code === 'Space') {
      onInterrupt?.()
      event.preventDefault()
      if (['creating-ink', 'erasing-ink', 'creating-shape'].includes(store.getInteractionState().mode)) event.stopPropagation()
      else setHand(true)
      return
    }
    if (store.getInteractionState().mode !== 'idle') return
    const radiusStep = canSizeDrawing && host && !hand && !eyedropper && radiusShortcut(event)
    if (radiusStep) {
      event.preventDefault()
      event.stopPropagation()
      setDrawingRadius(tool, stepDrawingRadius(tool, colorPreferences.current.radii[tool], radiusStep))
      return
    }
    const shortcutTool = !command && !event.altKey && !event.shiftKey && host &&
      Object.hasOwn(drawingShortcuts, key) ? drawingShortcuts[key] : null
    const handle = shortcutTool ? () => { if (!event.repeat) activateTool(shortcutTool) }
      : key === 'delete' || key === 'backspace' ? () => remove()
      : command && key === 'd' ? () => duplicateObjects(store)
      : command && key === 'a' ? () => store.setSelection([...store.getAllNodes(),...store.getAllEdges()].map(o=>o.id))
      : key === 'enter' && selected.length === 1 ? () => editOrInspect(selected[0])
      : null
    if (handle) {
      onInterrupt?.()
      event.preventDefault()
      event.stopPropagation()
      handle()
    }
  }

  const menuNode=menu?.id?store.getNode(menu.id):null
  const menuEdge=menu?.id?store.getEdge(menu.id):null
  const menuPort=menuNode&&menu.portId?portsOf(menuNode).find(p=>p.id===menu.portId):null
  const menuConnections=menuPort ? portEdges(view.world,menu.id,menuPort.id).length : 0
  const runMenu=action=>{setMenu(null);action()}
  function runPortMenu(action) {
    runMenu(()=>{
      viewport.current?.querySelector('[data-canvas-host]')?.focus({preventScroll:true})
      void action()
    })
  }
  function guardCut(event) {
    if (event.target.closest?.('[data-candidate-control]') && !textTarget(event.target)) { event.preventDefault(); event.stopPropagation(); return }
    if (textTarget(event.target) || !selected.some(id => childCounts.has(id) || reusableCounts.has(id))) return
    event.preventDefault()
    event.stopPropagation()
    onNotice(uiText('请先处理选中对象的子空间或复用位置。'))
  }
  function guardPaste(event) {
    if (event.target.closest?.('[data-candidate-control]') && !textTarget(event.target)) { event.preventDefault(); event.stopPropagation(); return }
    const data = event.clipboardData
    if (!data || textTarget(event.target)) return
    const files = Array.from(data.files)
    if (files.length) {
      event.preventDefault()
      event.stopPropagation()
      void addFiles(files)
      return
    }
    const hasExternalUri = data.getData('text/uri-list') && !data.getData('text/plain') &&
      !data.getData('application/x-canvas-harness+json')
    const clip = !hasExternalUri && readClipboardFromDataTransfer(store, data)
    if (!clip) {
      addIncomingText(event, data)
      return
    }
    const nodes = clip.nodes.map(detachSuggestionCopy)
    const ids = new Set(nodes.map(n => n?.id))
    const compatible = nodes.every(n => (n?.type === noteType || n?.type === n?.data?.drawing?.type) && Object.hasOwn(kinds, n.data?.kind)
      && typeof n.content === 'string' && n.content.length <= 20000 && typeof n.data.stable === 'boolean'
      && (!n.data.sourceId || view.world.nodes.some(node=>node.id===n.data.sourceId))
      && [n.x, n.y, n.w, n.h, n.z, n.angle].every(Number.isFinite) && n.w > 0 && n.h > 0)
      && clip.edges.every(e => ids.has(e?.source?.nodeId) && ids.has(e?.target?.nodeId)
        && e.source.nodeId !== e.target.nodeId && typeof (e.content ?? '') === 'string' && (e.content?.length ?? 0) <= 500
        && [e.source, e.target].every(end => Number.isFinite(end.localOffset?.x) && Number.isFinite(end.localOffset?.y)))
    const detached = nodes.some((node, index) => node !== clip.nodes[index])
    if (compatible && !detached) return
    event.preventDefault()
    event.stopPropagation()
    if (compatible) void paste(store, { ...clip, nodes })
    else onNotice(uiText('剪贴板里的画布对象不符合工作台的便签或连接格式。'))
  }
  const childPendingCounts = useMemo(() => childPendingProposals(collaboration?.proposals, view.world, scope), [collaboration?.proposals, view.world, scope])
  return <main className="board" data-space-transition={arrival}>
    <div className="viewport" ref={viewport} data-hand={hand || pan} data-tier={tier} data-tool={tool} data-drawing={drawing ? tool : undefined}
      data-eyedropper={eyedropper ?? (temporaryEyedropper && canChooseColor ? 'temporary' : undefined)}
      onKeyDownCapture={keyDown} onCutCapture={guardCut} onPasteCapture={guardPaste} onDoubleClickCapture={inspectSuggestionOnDoubleClick}
      onBlurCapture={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setTemporaryEyedropper(false)
          if (eyedropper === 'local') cancelEyedropper()
        }
      }}
      onPointerDownCapture={onInterrupt} onWheelCapture={onInterrupt} onClickCapture={onInterrupt}
      onDragOver={event=>{
        if (textTarget(event.target)) return
        const types=event.dataTransfer.types
        if (types.includes(objectDragType) ? event.target.closest('[data-space-drop]') : types.some(type=>['Files','text/uri-list','text/plain'].includes(type))) event.preventDefault()
      }}
      onDrop={dropContent}
      onContextMenu={contextMenu}>
      <Canvas tool={hand ? 'pan' : drawing ? 'draw' : tool} background={canvasBackground} selectionColor={accent} onPresent={onPresent}
        maxDpr={3}
        editorAdapter={noteEditor}
        onDoubleClick={({ world: point, native }) => {
          if (!hand && tool==='select' && !native.target.closest('button, input, textarea, details, [data-board-control]') && !hitTestAny(store, point, store.getCamera().z)) add(point)
        }}
        renderCustomNodeView={id => <NoteCard id={id} store={store} open={openSpace} projectId={view.world.id}
          tier={tier} selected={selected.includes(id)} childrenCount={childCounts.get(id) ?? 0} pendingCount={childPendingCounts.get(id) ?? 0}
          onMenu={showMenu} onInspect={onInspect} />}>
        {level === 'structure' && <SpaceMarkers nodes={liveNodes.flatMap(node =>
          childCounts.has(node.id) ? [{ node, count: childCounts.get(node.id) }] : [])} />}
        {selected.length === 1 && <SelectionOverlay store={store} id={selected[0]} level={level} />}
        <GroupMarkers {...{view,liveNodes}} onToggle={onGroupToggle}/>
        <CanvasCandidates {...{store, view, selected, collaboration, session, onNotice, onOpenProposal, liveNodes}}
          {...{openSpace,candidateNavigation,onNavigateCandidate,onNavigationHandled}} onFocusCandidate={rows=>{
            const bounds=rows.map(row=>row.place??row.anchorBox).filter(Boolean)
            if(bounds.length)store.setCamera(fitCamera(bounds,visibleArea(),.18,1))
          }} renderSkin={(node, colors) => <NodeSkin {...{node, colors}}/>} suspended={hand || tool !== 'select' || interaction !== 'idle'}/>
        <div ref={draftNoteHost} data-board-control style={{position:'absolute',inset:0,pointerEvents:'none',zIndex:20}}/>
        {participants.filter(peer => peer.scope === scope).flatMap(peer => {
          const active = new Set(peer.activity?.ids)
          return [...new Set([...active, ...peer.selection])].filter(id => store.getNode(id)).slice(0, 8).map(id => {
            const bounds = nodeAABB(store.getNode(id))
            const name = peer.name || {gpt:'ChatGPT',codex:'Codex',agent:'AI',user:uiText('研究者')}[peer.actor]
            const label = active.has(id) && activityLabels[peer.activity.kind]
            const className = `peer-focus world-anchor${label ? ' peer-active' : ''}`
            return <span key={peer.id+':'+id} className={className} style={worldAnchor({x:bounds.x,y:bounds.y-17})}>
              {label ? `${name} · ${label}` : `◇ ${name}`}</span>
          })
        })}
      </Canvas>
      {menu && <div ref={menuRef} className="canvas-context-menu" role="menu" id={bookmarkMenu ? bookmarkMenuId : undefined}
        aria-label={bookmarkMenu ? uiText('视角书签') : uiText('画布操作')} style={{width:bookmarkMenu?148:undefined}}
        onKeyDown={bookmarkMenu ? bookmarkMenuKeys : undefined}
        onContextMenu={bookmarkMenu ? event => event.preventDefault() : undefined}
        onBlur={bookmarkMenu ? event => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setMenu(null)
        } : undefined}>
        {bookmarkMenu ? <button type="button" role="menuitem" className="danger" onClick={removeBookmark}>{uiText("删除视角书签")}</button>
        : menuPort ? <>
          <div className="menu-caption">{menuPort.name||directions[menuPort.direction]}</div>
          <button role="menuitem" onClick={()=>runMenu(()=>onInspect(menu.id,{section:'ports',portId:menuPort.id}))}>{uiText("管理端口")}</button>
          <button role="menuitem" className="danger" onClick={()=>runPortMenu(()=>requestPortRemoval(view.world,menu.id,menuPort,editNodePort))}>{uiText("删除端口 ")}{menuConnections>0&&<small>{menuConnections}{uiText(" 条连接")}</small>}</button>
        </> : menuNode ? <>
          <div className="menu-caption">{titleOf({text:menuNode.content,drawing:menuNode.data.drawing})}</div>
          <button role="menuitem" onClick={()=>runMenu(()=>editOrInspect(menu.id))}>
            {menuNode.data.kind === 'suggestion' ? uiText('查看管理建议') : uiText('编辑内容')} <small>Enter</small></button>
          <button role="menuitem" onClick={()=>runMenu(()=>onInspect(menu.id))}>{uiText("属性与颜色")}</button>
          {!menuNode.data.drawing&&<>
            <button role="menuitem" onClick={()=>runMenu(()=>onInspect(menu.id,{section:'ports'}))}>{uiText("管理端口")}</button>
            <button role="menuitem" disabled={portsOf(menuNode).length>=64}
              onClick={()=>runPortMenu(()=>editNodePort(menu.id,{type:'add',direction:'in'}))}>{uiText("添加入口")}</button>
            <button role="menuitem" disabled={portsOf(menuNode).length>=64}
              onClick={()=>runPortMenu(()=>editNodePort(menu.id,{type:'add',direction:'out'}))}>{uiText("添加出口")}</button>
          </>}
          <div className="menu-divider"/>
          <button role="menuitem" onClick={()=>runMenu(()=>duplicateObjects(store))}>
            {menuNode.data.kind === 'suggestion' ? uiText('复制为笔记') : uiText('复制副本')} <small>Ctrl+D</small></button>
          {selected.filter(id=>store.getNode(id)).length>1 && <>
            <button role="menuitem" onClick={()=>runMenu(()=>alignSelection(store,'left'))}>{uiText("左对齐")}</button>
            <button role="menuitem" onClick={()=>runMenu(()=>alignSelection(store,'top'))}>{uiText("顶部对齐")}</button>
            {Object.entries(layoutModes).map(([mode,label])=><button role="menuitem" key={mode}
              onClick={()=>runMenu(()=>layoutSelection(store,mode))}>{label}</button>)}
            <button role="menuitem" onClick={()=>runMenu(()=>groupSelection(store))}>{uiText("编组")}</button>
            {selected.filter(id=>store.getNode(id)).length>2 && <>
              <button role="menuitem" onClick={()=>runMenu(()=>alignSelection(store,'distribute-x'))}>{uiText("水平等距")}</button>
              <button role="menuitem" onClick={()=>runMenu(()=>alignSelection(store,'distribute-y'))}>{uiText("垂直等距")}</button>
            </>}
          </>}
          {menuNode.groups.length>0&&<button role="menuitem" onClick={()=>runMenu(()=>ungroupSelection(store))}>{uiText("解组")}</button>}
          <button role="menuitem" onClick={()=>runMenu(()=>attach(store.getSelection().filter(id=>store.getNode(id))))}>{uiText("引用到讨论")}</button>
          {!menuNode.data.drawing&&<button role="menuitem" onClick={()=>runMenu(()=>openSpace(menuNode.data.sourceId??menu.id))}>{uiText("进入子空间")}</button>}
          <button role="menuitem" onClick={()=>runMenu(()=>onInspect(menu.id))}>{uiText("移动或复用对象")}</button>
          {menuNode.data.kind!=='note' && menuNode.data.kind!=='suggestion' && <button role="menuitem" onClick={()=>runMenu(()=>structureSelection(store,'note',undefined,[menu.id]))}>{uiText("取消分类")}</button>}
          <button role="menuitem" className="danger" onClick={()=>runMenu(()=>remove())}>{uiText("删除所选 ")}<small>Del</small></button>
        </> : menuEdge ? <>
          <button role="menuitem" onClick={()=>runMenu(()=>store.beginEdit(menu.id))}>{uiText("编辑标签")}</button>
          <button role="menuitem" disabled={!menuEdge.content} onClick={()=>runMenu(()=>clearEdgeLabel(store,menu.id))}>{uiText("清除标签")}</button>
          <button role="menuitem" onClick={()=>runMenu(()=>onInspect(menu.id))}>{uiText("连接属性")}</button>
          <button role="menuitem" className="danger" onClick={()=>runMenu(()=>remove([menu.id]))}>{uiText("删除连接 ")}<small>Del</small></button>
        </> : <>
          <button role="menuitem" onClick={()=>runMenu(()=>add(menu.point))}>{uiText("新建笔记")}</button>
          <button role="menuitem" onClick={()=>runMenu(()=>addExperiment(menu.point))}>{uiText("新建实验")}</button>
          <button role="menuitem" onClick={()=>runMenu(()=>{
            experimentImportPoint.current = menu.point
            experimentPicker.current?.click()
          })}>{uiText("导入实验定义")}</button>
          <button role="menuitem" onClick={()=>runMenu(()=>mediaPicker.current?.click())}>{uiText("导入附件")}</button>
          <button role="menuitem" onClick={()=>runMenu(()=>fit())}>{uiText("适应画布")}</button>
          <button role="menuitem" onClick={()=>runMenu(()=>store.setSelection([...store.getAllNodes(),...store.getAllEdges()].map(o=>o.id)))}>{uiText("全选 ")}<small>Ctrl+A</small></button>
        </>}
      </div>}
      <input ref={mediaPicker} type="file" hidden multiple onChange={event=>{
        const files=Array.from(event.target.files);event.target.value='';void addFiles(files, undefined, 'attachment')
      }}/>
      <input ref={experimentPicker} type="file" accept=".json,application/json" hidden multiple onChange={event=>{
        const files = Array.from(event.currentTarget.files)
        event.currentTarget.value = ''
        void addFiles(files, experimentImportPoint.current, 'experiment')
      }}/>
      {mapPresent&&<BoardOverview store={store} viewport={viewport} open={map}/>}
      {!liveNodes.length && <div className="empty-board">
        <h2>{uiText("这个空间还是空的")}</h2><p>{uiText("双击画布，或用下方工具新建便签。")}</p>
      </div>}
      <PenPath enabled={tool === 'path'} active={tool === 'path' && !hand && !eyedropper && !temporaryEyedropper}
        store={store} color={drawingColors.color} width={2} onUseColor={drawingColorUsed} onNotice={onNotice}/>
      <DrawingCursor store={store} brushRadius={drawingColors.radii.ink} eraserRadius={drawingColors.radii.eraser}/>
      {canSizeDrawing && <div className="drawing-options" data-board-control>
        <DrawingRadius key={tool} tool={tool} value={drawingColors.radii[tool]} onChange={setDrawingRadius}
          onExit={() => viewport.current?.querySelector('[data-canvas-host]')?.focus({ preventScroll: true })}/>
        {tool === 'ink' && <div className="drawing-stabilizer"><span>{uiText("防抖")}</span>
          <Choice value={drawingColors.stabilizer} onValueChange={setStabilizer} aria-label={uiText("笔刷防抖")}>
            {stabilizerLevels.map(level => <option key={level} value={level}>{level === '0' ? uiText('关') : level}</option>)}
            <optgroup label={uiText("强稳定")}>{strongStabilizerLevels.map(level => <option key={level} value={level}>{level}</option>)}</optgroup>
          </Choice>
        </div>}
      </div>}
      <div className="board-bottom"><div className="tool-row">
          <div className="toolbar" role="group" aria-label={uiText("画布工具")}>
            <div className="tool-group">
              <SymbolAction name="note" label={uiText("新建便签")} onClick={()=>add()}/>
              <SymbolAction name="media" label={uiText("导入附件")} onClick={()=>mediaPicker.current?.click()}/>
              <SymbolAction name="experiment" label={uiText("新建实验")} data-pane-trigger="experiment" aria-controls="workspace-context"
                onClick={()=>addExperiment()}/>
            </div>
            <div className="tool-group">
              <SymbolAction name="select" label={uiText("选择工具")} title={uiText("选择工具 · V")} aria-keyshortcuts="V"
                pressed={tool==='select'} onClick={()=>activateTool('select')}/>
              <SymbolAction name="pan" label={uiText("平移工具")} title={uiText("平移 · 空格拖动")} pressed={pan} onClick={()=>activateTool('pan')}/>
              <div className="draw-tools" ref={drawn} onKeyDown={event => { if (!event.target.closest('.drawing-colors')) drawingKeys(event) }}
                onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setDrawMenu(null) }}>
                <SymbolAction name={drawingGlyph(lastDrawingTool)} label={drawingTools[lastDrawingTool]}
                  title={uiText`${drawingTools[lastDrawingTool]}${drawingShortcut ? ` · ${drawingShortcut}` : ''} · 右键切换`}
                  aria-keyshortcuts={drawingShortcut ? `${drawingShortcut} Shift+F10` : 'Shift+F10'}
                  pressed={drawing} onContextMenu={drawingContextMenu} onClick={()=>activateTool(lastDrawingTool)}/>
                <SymbolAction name="chevron-down" size={13} className="draw-tool-disclosure" label={uiText("切换绘图工具")}
                  expanded={Boolean(drawMenu)} aria-haspopup="menu" aria-controls={drawMenu ? drawMenuId : undefined}
                  onClick={event=>setDrawMenu(drawMenu ? null : event.currentTarget)}/>
                {!drawMenu && (canChooseColor || eyedropper === 'local') && <DrawingColors preferences={drawingColors}
                  onChange={rememberDrawingColor} sampling={eyedropper || temporaryEyedropper} onSample={beginEyedropper}/>}
                {drawMenu&&<div className="canvas-context-menu drawing-menu" id={drawMenuId} ref={drawList} role="menu" aria-label={uiText("绘图工具")}>
                  {Object.entries(drawingTools).map(([key,label])=><button type="button" key={key} role="menuitemradio"
                    aria-checked={lastDrawingTool === key} aria-keyshortcuts={shortcutForDrawing(key)}
                    tabIndex={-1} onClick={()=>activateTool(key)}>
                    <Glyph name={drawingGlyph(key)} size={17}/><span className="drawing-menu-label">{label}</span>
                    <small className="drawing-menu-shortcut" aria-hidden="true">{shortcutForDrawing(key)}</small>
                  </button>)}
                </div>}
              </div>
            </div>
            <div className="tool-group">
              <SymbolAction name="undo" label={uiText("撤销")} title={uiText("撤销 · Ctrl+Z")} disabled={!canUndo} onClick={()=>traverseHistory('undo')}/>
              <SymbolAction name="redo" label={uiText("重做")} title={uiText("重做 · Ctrl+Shift+Z")} disabled={!canRedo} onClick={()=>traverseHistory('redo')}/>
              <SymbolAction name="trash" label={uiText("删除所选")} title={uiText("删除所选 · Delete")} className="delete-tool" disabled={!selected.length} onClick={()=>remove()}/>
            </div>
          </div>
          <div className="view-tools" role="group" aria-label={uiText("视角")}>
            <SymbolAction name="map" label={uiText("小地图")} pressed={map} onClick={()=>setMap(!map)}/>
            <SymbolAction name="bookmark" ref={bookmarkSave} label={uiText("保存视角书签")} aria-haspopup={bookmark ? 'menu' : undefined}
              title={bookmark ? uiText('保存视角书签 · 右键管理') : uiText('保存视角书签')}
              expanded={bookmark ? bookmarkMenu === bookmarkSave.current : undefined}
              aria-controls={bookmarkMenu === bookmarkSave.current ? bookmarkMenuId : undefined}
              aria-keyshortcuts={bookmark ? 'Shift+F10' : undefined}
              onContextMenu={showBookmarkMenu} onKeyDown={bookmarkTriggerKeys} onClick={saveBookmark}/>
            {bookmark&&<SymbolAction name="locate" label={uiText("定位到视角书签")} aria-haspopup="menu"
              title={uiText("定位到视角书签 · 右键管理")} expanded={Boolean(bookmarkMenu && bookmarkMenu !== bookmarkSave.current)}
              aria-controls={bookmarkMenu && bookmarkMenu !== bookmarkSave.current ? bookmarkMenuId : undefined}
              aria-keyshortcuts="Shift+F10" onContextMenu={showBookmarkMenu} onKeyDown={bookmarkTriggerKeys}
              onClick={()=>{setReturnCamera(store.getCamera());store.setCamera(bookmark)}}/>}
            {returnCamera&&<SymbolAction name="back" label={uiText("返回上一视角")} onClick={()=>{store.setCamera(returnCamera);setReturnCamera(null)}}/>}
            <ZoomControls changeZoom={zoom} fit={()=>{setReturnCamera(store.getCamera());fit()}} />
          </div>
          <div className="board-help" ref={helpRef}>
            <SymbolAction name="help" label={uiText("画布快捷操作")} expanded={help} onClick={()=>setHelp(v=>!v)}/>
            {helpPresent&&<div className="board-help-popover" data-open={help} inert={!help}>{uiText("双击新建或编辑 · 拖动端口连线")}<br/>{uiText("B 手绘 · P 钢笔 · E 橡皮 · G 油漆桶 · V 选择")}<br/>{uiText("[ / ] 调节笔或橡皮半径")}<br/>{uiText("Alt 点击取色 · 手绘时按住 Shift 画直线")}<br/>{uiText("钢笔点击落点，拖出方向柄。Shift 约束角度，Alt 改转角，Enter 完成。")}<br/>{uiText("Shift 拖动缩放手柄保持比例")}<br/>{uiText("右键操作 · Delete 删除")}<br/>{uiText("滚轮平移 · Ctrl + 滚轮缩放")}<br/>{uiText("Shift 点选 · Ctrl + C / V 复制粘贴")}</div>}
          </div>
        </div>
      </div>
    </div>
  </main>
}
