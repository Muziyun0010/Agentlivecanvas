import { uiText } from './i18n.mjs'
import { useEffect, useState } from 'react'
import { CanvasStructureMap, structureBounds, structureRoutes } from './CanvasStructureMap.jsx'
import { Glyph } from './Glyph.jsx'
import { Choice } from './Choice.jsx'
import { resolveObject } from './project.mjs'
import { titleOf } from './ui-labels.mjs'

const labels = { nodes: uiText('对象'), relations: uiText('连线'), groups: uiText('编组') }
const operations = { add: uiText('新增'), update: uiText('修改'), remove: uiText('删除') }

function proposalSubjects(detail, objects) {
  const subjects = new Map()
  function add(collection, id, operation, title) {
    if (!Object.hasOwn(labels, collection)) return
    const key = `${collection}:${id}`
    if (subjects.has(key)) return
    const row = collection === 'nodes' && objects.get(id)
    subjects.set(key, { key, collection, id, operation, title: title || (row ? titleOf(resolveObject(row, objects)) : id) })
  }
  for (const { collection, id, operation, title } of detail.changes) {
    if (collection !== 'positions') add(collection, id, operation, title)
  }
  for (const { collection, id } of detail.changes) {
    if (collection === 'positions') add('nodes', id, 'update')
  }
  for (const { id } of detail.affectedViews ?? []) add('nodes', id, 'update')
  return [...subjects.values()]
}

function spacesFor(before, after) {
  const spaces = new Map()
  for (const [side, projection] of Object.entries({ before, after })) {
    for (const region of projection.regions) {
      const record = spaces.get(region.scope) ?? { scope: region.scope, title: region.spaceTitle }
      record[side] = region
      spaces.set(region.scope, record)
    }
  }
  return [...spaces.values()]
}

function localFocus(collection, focus, region) {
  if (!focus || !region) return null
  if (collection === 'relations') return focus.endpoints.some(node => node.parentId === region.scope) ? focus : null
  return (collection === 'nodes' ? focus.parentId : focus.scope) === region.scope ? focus : null
}

function structureTargets(collection, focus, region) {
  if (!focus) return []
  if (collection === 'nodes') return [focus]
  if (collection === 'relations') return focus.endpoints
  const members = new Set(focus.memberIds)
  return region.nodes.filter(node => members.has(node.id)).slice(0, 4)
}

function focusCaption(collection, focus) {
  if (collection === 'groups') return uiText`${focus.title} · ${focus.memberCount} 个成员${focus.collapsed ? uiText(' · 已折叠') : ''}`
  if (collection === 'relations') {
    const [from, to] = focus.endpoints
    const direction = focus.direction === 'both' ? '↔' : focus.direction === 'forward' ? '→' : '—'
    return `${from.title} ${direction} ${to.title}${focus.label ? ` · ${focus.label}` : ''}` +
      (from.parentId !== to.parentId ? uiText(' · 跨空间') : '')
  }
  return `${focus.title}${focus.shared ? uiText(' · 复用视图') : ''}${focus.hidden ? uiText(' · 已折叠') : ''}`
}

function StructureSide({ side, region, focus, subject, basisRevision, bounds, routes, locationState, onLocate }) {
  const collection = subject.collection
  const selected = localFocus(collection, focus, region)
  const targets = new Map(structureTargets(collection, selected, region).map(node => [node.id, node]))
  const omitted = region && Object.values(region.omitted).reduce((sum, count) => sum + count, 0)
  return <figure className="proposal-structure-side">
    <figcaption><strong>{side === 'before' ? uiText`提案依据 r${basisRevision}` : uiText('拟议结果')}</strong>
      {region && <small>{region.spaceTitle}</small>}
    </figcaption>
    {bounds && <CanvasStructureMap nodes={region?.nodes ?? []} routes={routes} groups={region?.groups ?? []}
      bounds={bounds} focusId={collection === 'nodes' ? selected?.id : undefined}
      focusRelationId={collection === 'relations' ? selected?.id : undefined} focusGroupId={collection === 'groups' ? selected?.id : undefined}/>}
    {selected ? <p>{focusCaption(collection, selected)}</p> : <p className="inspect-hint">{
      !region ? uiText('此侧没有该空间') : focus ? uiText`${labels[collection]}位于另一空间` : uiText`此侧没有该${labels[collection]}`
    }</p>}
    {onLocate && <div className="proposal-structure-locations">{[...targets.values()].map(target => {
      const state = locationState(target)
      if (state === 'folded') return <small key={target.id}>{target.title}{uiText(" · 当前位于折叠编组")}</small>
      if (state !== 'visible') return null
      return <button className="pane-command" type="button" key={target.id}
        aria-label={uiText`在当前画布定位 ${target.title}`} onClick={() => onLocate(target.id)}>
        <Glyph name="locate" size={13}/>{targets.size === 1 ? uiText('定位当前画布') : target.title}
      </button>
    })}</div>}
    {omitted > 0 && <small>{uiText("另有 ")}{omitted}{uiText(" 项未显示")}</small>}
  </figure>
}

export function ProposalStructureComparison({ projection, world, objects, onLocate, initialScope }) {
  const [spaceChoice, setSpaceChoice] = useState(initialScope)
  const { before, after, basisRevision, currentRevision, stale, subject } = projection
  const spaces = spacesFor(before, after)
  const selected = spaces.find(row => row.scope === spaceChoice) ?? spaces[0]
  const regions = [selected?.before, selected?.after].filter(Boolean)
  const regionNodes = regions.flatMap(region => region.nodes)
  const regionGroups = regions.flatMap(region => region.groups)
  const routes = { before: [], after: [] }
  for (const [side, result] of Object.entries({ before, after })) {
    const region = selected?.[side]
    if (region) routes[side] = structureRoutes(region, subject.collection === 'relations' ? result.focus : undefined)
  }
  const allRoutes = [...routes.before, ...routes.after]
  const bounds = structureBounds(regionNodes, regionGroups, allRoutes)
  const marked = new Set([...regionNodes, ...allRoutes, ...regionGroups].map(row => row.operation))
  const legend = Object.entries(operations).filter(([operation]) => marked.has(operation))
  const groups = new Set((world.groups ?? []).filter(group => group.collapsed).map(group => group.id))
  const hidden = new Set(world.positions.filter(row => row.groups?.some(id => groups.has(id))).map(row => row.id))
  const locationState = target => target.operation !== 'add' && objects.has(target.id) &&
    (hidden.has(target.id) ? 'folded' : 'visible')
  if (!selected) return <p className="inspect-hint">{uiText("此项没有可预览的画布位置。")}</p>

  return <>
    {(stale || world.revision !== basisRevision) && <p className="pane-alert" role="status">{uiText("此提案已过期。预览对应提案依据 r")}{basisRevision}{uiText("，当前项目为 r")}{Math.max(currentRevision, world.revision)}。
    </p>}
    {spaces.length > 1 && <div className="proposal-structure-choice">{uiText("受影响空间")}<Choice aria-label={uiText("受影响空间")} value={spaces.indexOf(selected)} onValueChange={value => setSpaceChoice(spaces[Number(value)].scope)}>
        {spaces.map((row, index) => <option key={row.scope ?? ''} value={index}>{row.title}</option>)}
      </Choice>
    </div>}
    <div className="proposal-structure-maps" role="group" aria-label={uiText("提案前后的画布结构")}>
      <StructureSide side="before" region={selected.before} focus={before.focus} routes={routes.before}
        {...{ subject, basisRevision, bounds, locationState, onLocate }}/>
      <StructureSide side="after" region={selected.after} focus={after.focus} routes={routes.after}
        {...{ subject, basisRevision, bounds, locationState, onLocate }}/>
    </div>
    {legend.length > 0 && <div className="proposal-structure-legend" aria-label={uiText("标记含义")}>{legend.map(([operation, label]) =>
      <span key={operation} data-operation={operation}>{label}</span>)}</div>}
  </>
}

export function ProposalStructure({ detail, world, objects, read, onLocate, initialSubject, initialScope }) {
  const [open, setOpen] = useState(Boolean(initialSubject))
  const [choice, setChoice] = useState(initialSubject)
  const [request, setRequest] = useState(null)
  const [retry, setRetry] = useState(0)
  const subjects = proposalSubjects(detail, objects)
  const chosen = subjects.find(row => row.key === choice) ?? subjects[0]
  const collection = chosen?.collection, id = chosen?.id
  const projectId = world.id, proposalId = detail.id, basisRevision = detail.basedOnRevision, reviewId = detail.reviewId

  useEffect(() => {
    if (!open || !id) return
    const controller = new AbortController()
    read(projectId, proposalId, { collection, id }, controller.signal).then(value => {
      if (value.basisRevision !== basisRevision || value.reviewId !== reviewId) throw Error(uiText('提案已更新，请重新读取提案。'))
      if (!controller.signal.aborted) setRequest({ collection, id, retry, value })
    }).catch(error => {
      if (!controller.signal.aborted) setRequest({ collection, id, retry, error: error.message })
    })
    return () => controller.abort()
  }, [open, projectId, proposalId, basisRevision, reviewId, collection, id, retry, read])

  if (!chosen) return null
  const current = request?.id === id && request.collection === collection && request.retry === retry ? request : null
  const data = current?.value

  return <details className="pane-fold proposal-structure" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{uiText("画布结构预览")}</summary>
    {open && <>
      <div className="proposal-structure-choice">{uiText("改动对象")}<Choice aria-label={uiText("改动对象")} value={chosen.key} onValueChange={setChoice}>
          {subjects.map(row => <option key={row.key} value={row.key}>{operations[row.operation]}{labels[row.collection]} · {
            (row.key === chosen.key && data?.subject?.title) || row.title
          }</option>)}
        </Choice>
      </div>
      {!current && <p className="inspect-hint" role="status">{uiText("正在读取提案依据…")}</p>}
      {current?.error && <div>
        <p className="pane-alert" role="alert">{current.error}</p>
        <button className="pane-command" type="button" onClick={() => setRetry(value => value + 1)}>{uiText("重新读取")}</button>
      </div>}
      {data?.status === 'unavailable' && <p className="inspect-hint">{data.reason === 'missing-basis'
        ? uiText('缺少提案依据的历史版本。') : uiText('无法从历史版本重建这次提案。')}{uiText("可继续查看下方变动明细。")}</p>}
      {data?.status === 'empty' && <p className="inspect-hint">{uiText("此项没有可预览的画布位置。")}</p>}
      {data?.status === 'ready' && <ProposalStructureComparison key={chosen.key} projection={data} {...{ world, objects, onLocate, initialScope }}/>}
    </>}
  </details>
}
