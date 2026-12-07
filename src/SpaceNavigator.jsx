import { uiText } from './i18n.mjs'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSelection } from '@canvas-harness/react'

import { notePalette } from './editor-model.mjs'
import { Glyph, SymbolAction } from './Glyph.jsx'
import { navigationMatches } from './navigation-model.mjs'
import { objectDragType, readObjectDrag, transferDestinationProblem } from './research-actions.mjs'
import { titleOf } from './ui-labels.mjs'

function ObjectMark({node}){
  return <span aria-hidden="true" className="nav-kind" data-kind={node.kind}
    style={{color:notePalette(node.kind,node.color).accent}}><i className="kind-symbol"/></span>
}

function OutlineBranch({node,byParent,scope,selected,expanded,ancestors,toggle,openNote,dropSpace}){
  const children=byParent.get(node.id)??[], space=children.length>0
  const open=space&&expanded.has(node.id)
  const current=scope===node.id
  const active=selected.includes(node.id)
  return <li className="nav-branch" data-ancestor={ancestors.has(node.id)}>
    <div className="nav-item" data-current={current} data-selected={active} {...dropSpace('object:'+node.id,node.sourceId??node.id,node.id)}>
      {space?<SymbolAction name="chevron-right" size={14} className="nav-disclose"
        label={(open?uiText('折叠 '):uiText('展开 '))+titleOf(node)} expanded={open} onClick={()=>toggle(node.id)}/>
        :<span className="nav-disclose-spacer" aria-hidden="true"/>}
      <button type="button" className="nav-object" aria-current={current?'location':undefined}
        title={(space?uiText('进入空间：'):uiText('定位：'))+titleOf(node)} onClick={()=>openNote(node,space)}>
        <ObjectMark node={node}/><span className="nav-object-title">{titleOf(node)}</span>
        {space&&<span className="nav-number" title={children.length+uiText(' 个子对象')}>{children.length}</span>}
      </button>
      {space&&<SymbolAction name="locate" size={15} className="nav-locate" label={uiText('定位空间节点 ')+titleOf(node)}
        onClick={()=>openNote(node,false)}/>}
    </div>
    {open&&<ul className="nav-children">
      {children.map(child=><OutlineBranch key={child.id} node={child}
        {...{byParent,scope,selected,expanded,ancestors,toggle,openNote,dropSpace}}/>)}
    </ul>}
  </li>
}

export function SpaceNavigator({world,scope,byParent,trail,visible,open=visible,close,openSpace,openNote,draggedIds,onTransfer}){
  const [query,setQuery]=useState('')
  const [expanded,setExpanded]=useState(()=>new Set(trail.map(n=>n.id)))
  const [cursor,setCursor]=useState(0)
  const [browse,setBrowse]=useState('current')
  const [dropHover,setDropHover]=useState(null)
  const search=useRef(null), results=useRef(null), selected=useSelection()
  const trailKey=trail.map(n=>n.id).join('/')
  const ancestors=useMemo(()=>new Set(trail.map(n=>n.id)),[trailKey])
  useEffect(()=>{
    setExpanded(previous=>{
      const next=new Set(previous)
      for(const id of ancestors)next.add(id)
      return next.size===previous.size?previous:next
    })
  },[ancestors])
  useEffect(()=>{if(open){search.current?.focus();search.current?.select()}},[open])
  const matches=useMemo(()=>navigationMatches(world,query),[world,query])
  const searching=Boolean(query.trim())
  const index=Math.min(cursor,Math.max(0,matches.length-1))
  const current = trail.at(-1)
  const displayed = byParent.get(browse==='project' ? null : scope) ?? []
  const objects=useMemo(()=>new Map(world.nodes.map(node=>[node.id,node])),[world.nodes])
  const moving=useMemo(()=>new Set(draggedIds),[draggedIds])
  useEffect(()=>setDropHover(null),[draggedIds,visible,browse,query])

  function dropSpace(key,destination,appearanceId=destination){
    if (!onTransfer || !moving.size || destination===scope || moving.has(appearanceId) || objects.get(destination)?.drawing ||
      transferDestinationProblem(objects,moving,destination)) return {}
    return {
      'data-drop-hover':dropHover===key || undefined,
      onDragOver:event=>{
        if(!event.dataTransfer.types.includes(objectDragType))return
        event.preventDefault()
        event.dataTransfer.dropEffect='move'
        setDropHover(key)
      },
      onDragLeave:event=>{
        if(!event.currentTarget.contains(event.relatedTarget))setDropHover(previous=>previous===key?null:previous)
      },
      onDrop:event=>{
        const payload=readObjectDrag(event.dataTransfer,world.id)
        if(payload.length!==draggedIds.length||payload.some((id,index)=>id!==draggedIds[index]))return
        event.preventDefault()
        event.stopPropagation()
        setDropHover(null)
        void onTransfer(payload,destination)
      },
    }
  }
  function toggle(id){
    setExpanded(previous=>{const next=new Set(previous);if(next.has(id))next.delete(id);else next.add(id);return next})
  }
  function searchKeys(e){
    if(e.nativeEvent.isComposing||!searching||!matches.length)return
    if(e.key==='Enter'){
      e.preventDefault()
      openNote(matches[index].node,false)
    }else if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault()
      const next=(index+matches.length+(e.key==='ArrowDown'?1:-1))%matches.length
      setCursor(next)
      results.current?.children[next]?.scrollIntoView({block:'nearest'})
    }
  }
  if (!visible) return null
  return <section id="space-navigator" className="navigator project-locator" role="dialog" aria-label={uiText("搜索与定位")}
    data-open={open} inert={!open}
    onKeyDown={e=>{if(e.key==='Escape'&&!e.nativeEvent.isComposing)close()}}>
    <div className="nav-search">
      <Glyph name="search" size={17}/>
      <input ref={search} value={query} onChange={e=>{setQuery(e.target.value);setCursor(0)}} onKeyDown={searchKeys}
        placeholder={uiText("搜索项目对象、标签或正文")} aria-label={uiText("搜索项目对象")}/>
      {query&&<SymbolAction name="close" size={14} label={uiText("清空搜索")} onClick={()=>{setQuery('');setCursor(0);search.current?.focus()}}/>}
      <SymbolAction name="close" size={16} label={uiText("关闭搜索与定位")} onClick={close}/>
    </div>
    <div className="nav-body">
      {searching?<><p className="nav-caption" role="status">{matches.length}{uiText(" 个匹配结果")}</p>
        <ul className="outline search-results" ref={results}>
          {matches.map(({node,path,excerpt},i)=><li key={node.id} className="nav-result" data-cursor={index===i}
            {...dropSpace('object:'+node.id,node.sourceId??node.id,node.id)}>
            <button className="nav-result-link" onClick={()=>openNote(node,false)} onPointerEnter={()=>setCursor(i)}>
              <ObjectMark node={node}/><span className="nav-result-text">
                <small>{path.join(' / ')}</small><strong>{titleOf(node)}</strong>
                {excerpt&&<span className="nav-excerpt">{excerpt}</span>}
              </span>
            </button>
            {(byParent.get(node.id)?.length??0)>0&&<SymbolAction name="space" size={16} className="nav-locate"
              label={uiText('进入子空间 ')+titleOf(node)} onClick={()=>openNote(node,true)}/>}
          </li>)}
        </ul>
        {!matches.length&&<p className="nav-empty">{uiText("没有匹配的对象")}</p>}
      </>:<>
        <nav className="locator-views" aria-label={uiText("浏览范围")}>
          <button className="pane-command" type="button" aria-pressed={browse==='current'} onClick={()=>setBrowse('current')}>{uiText("当前画布")}</button>
          <button className="pane-command" type="button" aria-pressed={browse==='project'} onClick={()=>setBrowse('project')}>{uiText("整个项目")}</button>
        </nav>
        {current&&browse==='current'&&<div className="nav-root" {...dropSpace('parent',current.parentId)}>
          <button className="nav-object" onClick={()=>openSpace(current.parentId)}>
            <Glyph name="back" size={15}/><span className="nav-object-title">{uiText("上一级 · ")}{trail.length>1 ? titleOf(trail.at(-2)) : world.title}</span>
          </button>
        </div>}
        {current&&browse==='project'&&<div className="nav-root" {...dropSpace('root',null)}>
          <button className="nav-object" onClick={()=>openSpace(null)}>
            <Glyph name="space" size={16}/><span className="nav-object-title">{world.title}{uiText(" · 根画布")}</span>
          </button>
        </div>}
        <ul className="outline nav-tree">
          {displayed.map(node=><OutlineBranch key={node.id} node={node}
            {...{byParent,scope,selected,expanded,ancestors,toggle,openNote,dropSpace}}/>)}
        </ul>
        {!displayed.length&&<p className="nav-empty">{uiText("当前范围没有对象")}</p>}
      </>}
    </div>
    {searching&&matches.length>0&&<footer className="nav-footer">{uiText("Enter 定位 · ↑ ↓ 选择")}</footer>}
  </section>
}
