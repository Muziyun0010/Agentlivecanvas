import { uiText } from './i18n.mjs'
import { useEffect, useState } from 'react'
import { colorSwatches, notePalette, portsOf } from './editor-model.mjs'
import { portEdges, setObjectColor } from './editor-actions.mjs'
import { palette } from './theme.mjs'
import { Glyph, SymbolAction } from './Glyph.jsx'
import { Choice } from './Choice.jsx'
import { directions, sides } from './ui-labels.mjs'

export function ColorPicker({ store, ids, value, fallback }) {
  const choose = color => setObjectColor(store, ids, color)
  return <div className="color-picker" aria-label={uiText("颜色")}>
    <div className="color-swatches">
      <button type="button" className="swatch default-swatch" aria-label={uiText("默认颜色")}
        title={uiText("默认颜色")} aria-pressed={value == null} onClick={() => choose(null)}>∕</button>
      {colorSwatches.map(color => <button key={color} type="button" className="swatch"
        style={{'--swatch':color}} title={color} aria-label={uiText('颜色 ')+color}
        aria-pressed={value === color} onClick={() => choose(color)} />)}
    </div>
    <label className="custom-color">
      <input aria-label={uiText("自定义颜色")} type="color" value={value ?? fallback ?? palette.edge}
        onChange={e=>choose(e.target.value)} />
      <span>{uiText("自定义")}</span><code>{value ?? uiText('默认')}</code>
    </label>
  </div>
}

export function requestPortRemoval(world, id, port, editNodePort, confirm = message => window.confirm(message)) {
  const connectedIds = portEdges(world, id, port.id).map(edge => edge.id)
  const name = port.name || directions[port.direction]
  if (connectedIds.length && !confirm(uiText`端口「${name}」有 ${connectedIds.length} 条连接。删除端口及这些连接？`)) return false
  return editNodePort(id, { type: 'remove', portId: port.id, connectedIds })
}

function PortRow({ world, node, port, editNodePort }) {
  const [name,setName]=useState(port.name)
  const [offset,setOffset]=useState(String(Math.round(port.offset*100)))
  useEffect(()=>setName(port.name),[port.name])
  useEffect(()=>setOffset(String(Math.round(port.offset*100))),[port.offset])
  const update=changes=>editNodePort(node.id,{type:'update',portId:port.id,changes})
  const count=portEdges(world,node.id,port.id).length
  const nameLabel=port.name||directions[port.direction]
  return <div className="port-row" data-editor-port-id={port.id}>
    <div className="port-row-main">
      <span className="port-symbol" data-direction={port.direction} title={directions[port.direction]} />
      <input aria-label={directions[port.direction]+uiText('名称')} placeholder={directions[port.direction]}
        maxLength={120} value={name} onChange={e=>setName(e.target.value)}
        onBlur={async()=>{
          const next=name.trim()
          setName(next)
          if(next!==port.name && !await update({name:next})) setName(current=>current===next?port.name:current)
        }} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)e.target.blur()}}/>
      <button type="button" className="pane-command port-delete" aria-label={uiText`删除端口 ${nameLabel}${count ? uiText`，关联 ${count} 条连接` : ''}`}
        onClick={async event=>{
          const button=event.currentTarget
          const heading=button.closest('.port-section')?.querySelector('.port-heading')
          if (!await requestPortRemoval(world,node.id,port,editNodePort) || !heading?.isConnected) return
          const active=button.ownerDocument.activeElement
          if (active===button || active===button.ownerDocument.body) heading.focus({preventScroll:true})
        }}><Glyph name="trash" size={14}/>{uiText("删除")}</button>
    </div>
    <div className="port-row-detail">
      <Choice aria-label={uiText("端口所在边")} value={port.side} onValueChange={side=>{if(side!==port.side)void update({side})}}>
        {Object.entries(sides).map(([side,label])=><option key={side} value={side}>{label}{uiText("侧")}</option>)}
      </Choice>
      <label><input aria-label={uiText("端口位置百分比")} type="number" min={5} max={95} step={1}
        value={offset} onChange={e=>setOffset(e.target.value)} onBlur={async()=>{
          const before=Math.round(port.offset*100)
          const next=String(Math.max(5,Math.min(95,offset==='' ? before : Number(offset))))
          setOffset(next)
          if(Number(next)!==before && !await update({offset:Number(next)/100})) setOffset(current=>current===next?String(before):current)
        }} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)e.target.blur()}}/>%</label>
      <span className="port-link-state">{count ? count+uiText(' 条连接') : uiText('未连接')}</span>
    </div>
  </div>
}

export function PortEditor({ world, node, editNodePort }) {
  const ports=portsOf(node)
  return <div className="port-editor">
    {ports.length > 0 && <button type="button" className="pane-command port-arrange"
      onClick={()=>void editNodePort(node.id,{type:'arrange'})}>{uiText("自动排列端口")}</button>}
    {['in','out'].map(direction=><div key={direction} className="port-section">
      <div className="port-heading" tabIndex={-1}><span>{directions[direction]} <small>{ports.filter(p=>p.direction===direction).length}</small></span>
        <SymbolAction name="plus" size={16} disabled={ports.length>=64} onClick={()=>void editNodePort(node.id,{type:'add',direction})}
          label={uiText('添加')+directions[direction]}/></div>
      {ports.filter(p=>p.direction===direction).map(port=><PortRow key={port.id} {...{world,node,port,editNodePort}}/>)}
    </div>)}
  </div>
}

export function NodeColorPicker({ store, node }) {
  return <ColorPicker store={store} ids={[node.id]} value={node.data.color}
    fallback={notePalette(node.data.kind,null).bg}/>
}

export function TagEditor({ store, node }) {
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(null)
  const [name, setName] = useState('')
  const tags = node.data.tags ?? []
  const update = next => store.updateNode(node.id, { data: { ...store.getNode(node.id).data, tags: next } })
  function rename() {
    const next=name.trim()
    if(next&&next!==editing&&!tags.includes(next))update(tags.map(t=>t===editing?next:t))
    setEditing(null)
  }
  function add(e) {
    e.preventDefault()
    const tag = draft.trim()
    if (tag && !tags.includes(tag) && tags.length < 32) update([...tags, tag])
    setDraft('')
  }
  return <div className="tag-editor">
    <div className="tag-editor-list">{tags.map(tag => <span key={tag} className="editable-tag">
      {editing===tag?<input className="tag-rename" autoFocus aria-label={uiText("修改标签")} maxLength={48} value={name}
        onChange={e=>setName(e.target.value)} onBlur={rename} onKeyDown={e=>{
          if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();rename()}
          if(e.key==='Escape'){e.stopPropagation();setEditing(null)}
        }}/>:<button type="button" className="plain tag-name" title={uiText("修改标签")} onClick={()=>{setName(tag);setEditing(tag)}}>{tag}</button>}
      <button type="button" className="plain" title={uiText('删除标签 ')+tag} aria-label={uiText('删除标签 ')+tag}
        onClick={() => update(tags.filter(t => t !== tag))}>×</button>
    </span>)}</div>
    <form onSubmit={add} className="tag-entry">
      <input value={draft} maxLength={48} onChange={e => setDraft(e.target.value)} placeholder={uiText("添加自定义标签")} aria-label={uiText("新标签")}/>
      <button className="plain" type="submit" disabled={!draft.trim() || tags.length>=32} title={uiText("添加标签")}>＋</button>
    </form>
  </div>
}
