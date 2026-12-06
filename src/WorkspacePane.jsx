import { uiText } from './i18n.mjs'
import { useState } from 'react'
import { SymbolAction } from './Glyph.jsx'
import { resolveObject } from './project.mjs'

import './workspace-pane.css'
import { titleOf, semanticRelationLabels } from './ui-labels.mjs'

export function WorkspacePane({ title, context, actions, meta, onClose, closeLabel = uiText('关闭') + title, className = '', children, ...props }) {
  return <div className={'inspector-body workspace-pane ' + className} {...props}>
    <header className="pane-heading">
      <div className="pane-title">
        <div className="pane-identity">
          <h2>{title}</h2>
          {context && <p className="pane-context">{context}</p>}
        </div>
        {(actions || onClose) && <div className="pane-heading-actions">
          {actions}
          {onClose && <SymbolAction name="close" size={16} label={closeLabel} onClick={onClose}/>}
        </div>}
      </div>
      {meta}
    </header>
    {children}
  </div>
}

const operations = { add: uiText('新增'), update: uiText('修改'), remove: uiText('删除') }
const collections = {
  nodes: uiText('对象'), positions: uiText('位置'), relations: uiText('关系'), groups: uiText('编组'), project: uiText('项目'),
  messages: uiText('消息'), threads: uiText('讨论'), outline: uiText('项目主旨'), management: uiText('项目管理'), questionReviews: uiText('问题复核'),
}
const selectable = new Set(['nodes', 'positions', 'relations', 'groups'])
const fieldLabels = {
  title: uiText('标题'), text: uiText('正文'), kind: uiText('类型'), format: uiText('格式'), color: uiText('颜色'), tags: uiText('标签'), ports: uiText('端口'),
  parentId: uiText('所属空间'), sourceId: uiText('复用来源'), stable: uiText('已确认'), drawing: uiText('绘图'), media: uiText('媒体'),
  sources: uiText('来源与引用'), experiment: uiText('实验定义'), experimentRun: uiText('实验记录'), semantic: uiText('项目语义'),
  x: uiText('横坐标'), y: uiText('纵坐标'), w: uiText('宽度'), h: uiText('高度'), angle: uiText('角度'), groups: uiText('所属编组'),
  from: uiText('起点'), to: uiText('终点'), fromPort: uiText('起点端口'), toPort: uiText('终点端口'), label: uiText('关系名称'),
  meaning: uiText('关系语义'), direction: uiText('方向'), line: uiText('线形'), path: uiText('路径'), name: uiText('名称'), collapsed: uiText('折叠状态'),
}

function shownValue(field) {
  const value = field?.value
  return value === '' || value == null ? '—' : String(value)
}

export function WorkspaceChanges({ changes, chosen, onToggle, selectionKey, disabled, selectOutline = false }) {
  if (!changes.length) return <p className="inspect-hint">{uiText("没有可显示的差异。")}</p>
  return <ul className="pane-changes">{changes.map(change => {
    const changeKey = `${change.collection}:${change.id}`
    const objectKey = change.collection === 'positions' ? `nodes:${change.id}` : changeKey
    const canSelect = onToggle && (selectable.has(change.collection) || selectOutline && change.collection === 'outline')
    const byField = canSelect && selectionKey && change.operation === 'update'
    const diff = change.diff ?? []
    const keys = byField && diff.length ? diff.map(field => selectionKey(change, field.field))
      : [selectionKey ? selectionKey(change) : objectKey]
    const checked = canSelect && keys.every(key => chosen.has(key))
    const partial = canSelect && !checked && keys.some(key => chosen.has(key))
    const label = `${operations[change.operation]}${collections[change.collection] ?? change.collection}`
    const title = change.title || change.id
    return <li key={changeKey}>
      {canSelect && <input type="checkbox" aria-label={uiText`选择${label} ${title}`}
        checked={checked} disabled={disabled} ref={input => { if (input) input.indeterminate = Boolean(partial) }}
        onChange={() => onToggle(selectionKey ? keys : objectKey)}/>}
      <details className="pane-fold">
        <summary><span className="pane-change-type" data-operation={change.operation}>{label}</span> {title}</summary>
        <dl>{diff.map(field => <div key={field.field}>
          <dt>{byField ? <label className="pane-change-field">
            <input type="checkbox" aria-label={uiText`选择 ${title} ${fieldLabels[field.field] ?? field.field}`}
              checked={chosen.has(selectionKey(change, field.field))} disabled={disabled}
              onChange={() => onToggle(selectionKey(change, field.field))}/>
            {fieldLabels[field.field] ?? field.field}
          </label> : (change.collection === 'outline' ? fieldLabels[field.field] ?? field.field : field.field)}</dt>
          <dd><del>{shownValue(field.before)}</del></dd>
          <dd><ins>{shownValue(field.after)}</ins></dd>
        </div>)}</dl>
      </details>
    </li>
  })}</ul>
}

export function WorkspaceImpact({ impact, affectedViews = [], nodes, onLocate }) {
  const [limit, setLimit] = useState(30)
  const affected = impact?.affected ?? []
  if (!affected.length && !affectedViews.length) return null
  const title = id => titleOf(resolveObject(nodes.get(id), nodes))
  const rows = [
    ...affectedViews.map(({ id, space }) => ({ id, key: `view:${id}`, context: uiText('复用位置 · ') + (space ? title(space) : uiText('根空间')) })),
    ...affected.map(({ id, meaning, viaId }) => ({ id, key: `impact:${id}`, context: uiText`${semanticRelationLabels[meaning]} · 经 ${title(viaId)}` })),
  ]
  return <details className="pane-fold">
    <summary>{uiText("影响范围 · ")}{rows.length}{uiText(" 项")}</summary>
    <ul className="inspect-list">{rows.slice(0, limit).map(({ id, key, context }) => {
      const contents = <span className="inspect-item-text"><strong>{nodes.has(id) ? title(id) : id}</strong><small>{context}</small></span>
      return <li key={key}>{onLocate && nodes.has(id) ? <button type="button" className="inspect-item" onClick={()=>onLocate(id)}>{contents}</button> :
        <div className="inspect-item">{contents}</div>}</li>
    })}</ul>
    {rows.length > limit && <button type="button" className="pane-command" onClick={()=>setLimit(limit+30)}>{uiText("显示更多影响对象")}</button>}
  </details>
}
