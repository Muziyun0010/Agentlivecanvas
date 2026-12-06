import { uiText } from './i18n.mjs'
import { useEffect, useId, useRef, useState } from 'react'
import { Choice } from './Choice.jsx'

import { titleOf } from './ui-labels.mjs'

export function ExperimentReuse({ world, request, disabled, onLoad }) {
  const [open, setOpen] = useState(false)
  const [catalog, setCatalog] = useState(null)
  const [projectId, setProjectId] = useState(world.id)
  const [source, setSource] = useState(null)
  const [experimentId, setExperimentId] = useState('')
  const opener = useRef(null)
  const restoreFocus = useRef(false)
  const id = useId()
  const current = projectId === world.id

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    request('/api/projects', undefined, { signal: controller.signal }).then(({ projects }) => {
      if (!controller.signal.aborted) setCatalog({ projects })
    }).catch(error => {
      if (!controller.signal.aborted) setCatalog({ error: error.message })
    })
    return () => controller.abort()
  }, [open, request])

  useEffect(() => {
    if (!open || current) return
    const controller = new AbortController()
    const query = new URLSearchParams({ projectId })
    request(`/api/project?${query}`, undefined, { signal: controller.signal }).then(snapshot => {
      if (snapshot.id !== projectId) throw Error(uiText('读取的实验来源与所选项目不一致。'))
      if (!controller.signal.aborted) setSource({ projectId, snapshot })
    }).catch(error => {
      if (!controller.signal.aborted) setSource({ projectId, error: error.message })
    })
    return () => controller.abort()
  }, [open, current, projectId, request])

  useEffect(() => {
    if (!open && !disabled && restoreFocus.current) {
      restoreFocus.current = false
      opener.current?.focus({ preventScroll: true })
    }
  }, [open, disabled])

  function close() {
    restoreFocus.current = true
    setOpen(false)
    setCatalog(null)
    setProjectId(world.id)
    setSource(null)
    setExperimentId('')
  }

  const snapshot = current ? world : source?.projectId === projectId ? source.snapshot : null
  const nodes = new Map(snapshot?.nodes.map(node => [node.id, node]))
  const experiments = snapshot?.nodes.filter(node => !node.sourceId && node.experiment) ?? []
  const selected = experiments.find(node => node.id === experimentId)
  const error = catalog?.error ?? (source?.projectId === projectId ? source.error : undefined)

  return <div data-board-control onKeyDown={event => {
    if (!open || disabled || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    close()
  }}>
    <button ref={opener} type="button" className="inspect-text-action" aria-expanded={open} aria-controls={id} disabled={disabled}
      onClick={() => open ? close() : setOpen(true)}>{uiText("从项目复用")}</button>
    {open && <div id={id} className="pane-form">
      <div className="inspect-value-line"><span>{uiText("来源项目")}</span>
        <Choice aria-label={uiText("实验来源项目")} value={projectId} disabled={disabled} onValueChange={value => {
          setProjectId(value)
          setExperimentId('')
          setSource(null)
        }}>
          <option value={world.id}>{world.title}{uiText(" · 当前项目")}</option>
          {catalog?.projects?.filter(project => project.id !== world.id).map(project => <option key={project.id} value={project.id}>
            {project.title}{project.branchOf ? uiText(' · 研究分支') : ''}
          </option>)}
        </Choice>
      </div>
      {experiments.length > 0 && <div className="inspect-value-line"><span>{uiText("实验")}</span>
        <Choice aria-label={uiText("选择要复用的实验")} value={selected?.id ?? ''} disabled={disabled} onValueChange={setExperimentId}>
          <option value="" disabled>{uiText("选择实验")}</option>
          {experiments.map(node => <option key={node.id} value={node.id}>
            {titleOf(node)}{nodes.has(node.parentId) ? ` · ${titleOf(nodes.get(node.parentId))}` : ''}
          </option>)}
        </Choice>
      </div>}
      {!catalog && <span className="inspect-hint" role="status">{uiText("正在读取项目列表…")}</span>}
      {!snapshot && !source?.error && <span className="inspect-hint" role="status">{uiText("正在读取实验…")}</span>}
      {snapshot && !experiments.length && <span className="inspect-hint">{uiText("这个项目还没有实验。")}</span>}
      {error && <span className="pane-alert" role="alert">{error}</span>}
      <div className="experiment-actions">
        <button type="button" className="inspect-text-action" disabled={disabled || !selected}
          onClick={async () => { if (await onLoad(selected.experiment)) close() }}>{uiText("用此定义替换草稿")}</button>
      </div>
    </div>}
  </div>
}
