import { useState } from 'react'
import { SymbolAction } from './Glyph.jsx'
import { titleOf, resolveObject } from './project.mjs'
import { semanticRelationLabels } from './project-semantics.mjs'
import './workspace-pane.css'

export function WorkspacePane({ title, context, actions, meta, onClose, closeLabel = '关闭' + title, className = '', children, ...props }) {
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

const operations = { add: '新增', update: '修改', remove: '删除' }
const collections = {
  nodes: '对象', positions: '位置', relations: '关系', groups: '编组', project: '项目',
  messages: '消息', threads: '讨论', outline: '项目主旨', management: '项目管理', questionReviews: '问题复核',
}
const selectable = new Set(['nodes', 'positions', 'relations', 'groups'])
const fieldLabels = {
  title: '标题', text: '正文', kind: '类型', format: '格式', color: '颜色', tags: '标签', ports: '端口',
  parentId: '所属空间', sourceId: '复用来源', stable: '已确认', drawing: '绘图', media: '媒体',
  sources: '来源与引用', experiment: '实验定义', experimentRun: '实验记录', semantic: '项目语义',
  x: '横坐标', y: '纵坐标', w: '宽度', h: '高度', angle: '角度', groups: '所属编组',
  from: '起点', to: '终点', fromPort: '起点端口', toPort: '终点端口', label: '关系名称',
  meaning: '关系语义', direction: '方向', line: '线形', path: '路径', name: '名称', collapsed: '折叠状态',
}

function shownValue(field) {
  const value = field?.value
  return value === '' || value == null ? '—' : String(value)
}

export function WorkspaceChanges({ changes, chosen, onToggle, selectionKey, disabled, selectOutline = false }) {
  if (!changes.length) return <p className="inspect-hint">没有可显示的差异。</p>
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
      {canSelect && <input type="checkbox" aria-label={`选择${label} ${title}`}
        checked={checked} disabled={disabled} ref={input => { if (input) input.indeterminate = Boolean(partial) }}
        onChange={() => onToggle(selectionKey ? keys : objectKey)}/>}
      <details className="pane-fold">
        <summary><span className="pane-change-type" data-operation={change.operation}>{label}</span> {title}</summary>
        <dl>{diff.map(field => <div key={field.field}>
          <dt>{byField ? <label className="pane-change-field">
            <input type="checkbox" aria-label={`选择 ${title} ${fieldLabels[field.field] ?? field.field}`}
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
    ...affectedViews.map(({ id, space }) => ({ id, key: `view:${id}`, context: '复用位置 · ' + (space ? title(space) : '根空间') })),
    ...affected.map(({ id, meaning, viaId }) => ({ id, key: `impact:${id}`, context: `${semanticRelationLabels[meaning]} · 经 ${title(viaId)}` })),
  ]
  return <details className="pane-fold">
    <summary>影响范围 · {rows.length} 项</summary>
    <ul className="inspect-list">{rows.slice(0, limit).map(({ id, key, context }) => {
      const contents = <span className="inspect-item-text"><strong>{nodes.has(id) ? title(id) : id}</strong><small>{context}</small></span>
      return <li key={key}>{onLocate && nodes.has(id) ? <button type="button" className="inspect-item" onClick={()=>onLocate(id)}>{contents}</button> :
        <div className="inspect-item">{contents}</div>}</li>
    })}</ul>
    {rows.length > limit && <button type="button" className="pane-command" onClick={()=>setLimit(limit+30)}>显示更多影响对象</button>}
  </details>
}
