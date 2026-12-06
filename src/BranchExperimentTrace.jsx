import { useEffect, useMemo, useState } from 'react'
import { ExperimentOutputComparison } from './Experiment.jsx'
import { experimentEventParameters } from './experiment.mjs'
import { readExperimentArchive } from './experiment-workflow.mjs'
import { compareExperimentTraces, comparisonTraceSample } from './experiment-trace-comparison.mjs'

function eventText({ definition, events, samples }, index) {
  if (index >= samples) return '无此样本'
  if (!index) return '初始状态'
  const event = events[index - 1]
  if (event.type === 'action') return definition.actions.find(item => item.id === event.id)?.label ?? event.id
  return experimentEventParameters(event).map(([id, value]) => {
    const label = definition.parameters.find(item => item.id === id)?.label ?? id
    return `${label} = ${value}`
  }).join('、')
}

function TraceSamples({ comparison }) {
  const { mode, samples, sides, firstDifference, firstDifferentEvent, sameConditions, comparableIds, sharedSamples } = comparison
  const [index, setIndex] = useState(firstDifference?.index ?? 0)
  const { left, right, changed } = comparisonTraceSample(comparison, index)
  const interactive = mode === 'interactive'
  const axis = interactive ? '交互序号' : '步数'
  return <>
    <p className="inspect-hint">
      {sameConditions ? `运行条件相同，按${axis}并排对照。` : `按${axis}并排查看，两侧运行条件有差异。`}
      {firstDifferentEvent !== null && `首个不同的事件为第 ${firstDifferentEvent} 次交互。`}
      {sharedSamples !== samples && '较短的记录结束后，该侧显示无样本。'}
    </p>
    {firstDifference ? <button type="button" className="pane-command" onClick={() => setIndex(firstDifference.index)}>
      首个输出差异 · {firstDifference.index}
    </button> : <span className="inspect-hint">{comparableIds.size ? '共同样本的可比输出相同。' : '这两条记录没有单位和结构一致的同名输出。'}</span>}
    <label className="branch-trace-axis">
      <span>{axis} <output>{index} / {samples - 1}</output></span>
      <input className="experiment-range" type="range" aria-label={`对照${axis}`} min={0} max={samples - 1}
        value={index} disabled={samples < 2} style={{ '--range-position': `${samples > 1 ? index / (samples - 1) * 100 : 0}%` }}
        onChange={event => setIndex(event.target.valueAsNumber)}/>
    </label>
    {interactive && <dl className="branch-trace-events">
      <div><dt>原项目事件</dt><dd>{eventText(sides[0], index)}</dd></div>
      <div><dt>分支事件</dt><dd>{eventText(sides[1], index)}</dd></div>
    </dl>}
    <ExperimentOutputComparison {...{ left, right, changed }} exact label="当前样本输出" leftLabel="原项目" rightLabel="研究分支"/>
  </>
}

function ArchiveTracePair({ references }) {
  const [result, setResult] = useState(null)
  useEffect(() => {
    const request = new AbortController()
    Promise.all(references.map(reference => readExperimentArchive(reference, { signal: request.signal })))
      .then(([left, right]) => {
        if (!request.signal.aborted) setResult({ comparison: compareExperimentTraces(left, right) })
      }).catch(issue => {
        if (!request.signal.aborted) setResult({ error: issue.message })
        request.abort()
      })
    return () => request.abort()
  }, [references])

  if (!result) return <p className="inspect-hint" role="status">正在读取两侧归档轨迹…</p>
  if (result.error) return <p className="pane-alert" role="alert">{result.error} 收起后可重新展开。</p>
  if (!result.comparison) return <p className="inspect-hint">两条记录的采样方式不同。末步结果仍可在上方查看。</p>
  return <TraceSamples comparison={result.comparison}/>
}

export function BranchExperimentTrace({ original, branch, versions, stale }) {
  const [open, setOpen] = useState(false)
  const { id: originalId, recordedAt: originalAt, mode: originalMode } = original
  const { id: branchId, recordedAt: branchAt, mode: branchMode } = branch
  const { id: originalProject, revision: originalRevision } = versions.original
  const { id: branchProject, revision: branchRevision } = versions.branch
  const references = useMemo(() => [
    { projectId: originalProject, revision: originalRevision, evidenceId: originalId, recordedAt: originalAt },
    { projectId: branchProject, revision: branchRevision, evidenceId: branchId, recordedAt: branchAt },
  ], [originalProject, originalRevision, originalId, originalAt, branchProject, branchRevision, branchId, branchAt])
  return <details className="pane-fold branch-trace" onToggle={event => {
    if (event.currentTarget === event.target) setOpen(event.currentTarget.open)
  }}>
    <summary>比较完整轨迹</summary>
    {open && (stale ? <p className="inspect-hint">重新对比项目版本后读取轨迹。</p>
      : originalMode !== branchMode ? <p className="inspect-hint">两条记录的采样方式不同。末步结果仍可在上方查看。</p>
        : <ArchiveTracePair key={JSON.stringify(references)} references={references}/>)}
  </details>
}
