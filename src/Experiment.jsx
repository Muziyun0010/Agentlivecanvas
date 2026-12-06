import { uiText, uiLocale } from './i18n.mjs'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { archiveExperimentResult, canonicalExperimentJson, experimentEventLimit, experimentEventParameters, experimentFileLimit,
  formatExperimentValue, isInteractiveExperiment } from './experiment.mjs'
import { appendWidgetInteraction, experimentRuntime, loadExperimentDefinition } from './experiment-runtime.mjs'
import { experimentPlotPoints, nearestPlotSample, plotDomain, rangePosition } from './experiment-plot.mjs'
import { experimentRerunInput, sameExperimentRerunBasis } from './experiment-workflow.mjs'
import { comparisonLabel } from './experiment-trace-comparison.mjs'
import { ExperimentField, experimentFieldRange } from './ExperimentField.jsx'
import { JsonValueEditor } from './JsonValueEditor.jsx'
import { ExperimentReuse } from './ExperimentReuse.jsx'
import { Choice } from './Choice.jsx'
import { Glyph } from './Glyph.jsx'
import './experiment.css'

const numberWithUnit = (value, unit) => formatExperimentValue(value) + (unit ? ' ' + unit : '')

function useExperimentResult(operation, args) {
  const [result, setResult] = useState(null)
  useEffect(() => {
    if (!args) return
    const request = new AbortController()
    function settle(outcome) {
      if (!request.signal.aborted) setResult({ operation, args, ...outcome })
    }
    experimentRuntime.request(operation, args, request.signal).then(run => settle({ run }), issue => settle({ error: issue.message }))
    return () => request.abort()
  }, [operation, args])
  if (!args) return {}
  return result?.args === args && result.operation === operation ? result : { pending: true }
}

function ExperimentParameter({ parameter, value, onChange }) {
  const [draft, setDraft] = useState(null)
  const { label, min, max, step, integer } = parameter

  function commit() {
    const next = Number(draft)
    if (draft?.trim() && Number.isFinite(next)) {
      const bounded = Math.max(min, Math.min(max, integer ? Math.round(next) : next))
      if (bounded !== value) onChange(bounded)
    }
    setDraft(null)
  }

  return <div className="experiment-parameter" data-board-control>
    <span>{label}</span>
    <input aria-label={label + uiText('滑块')} className="experiment-range" type="range" value={value} min={min} max={max} step={step}
      style={{ '--range-position': rangePosition(value, min, max) + '%' }}
      onChange={event => onChange(event.target.valueAsNumber)} />
    <input aria-label={label + uiText('数值')} type="number" inputMode={integer ? 'numeric' : 'decimal'} value={draft ?? value}
      min={min} max={max} step={integer ? 1 : 'any'} onChange={event => setDraft(event.target.value)} onBlur={commit}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Enter') commit()
        else setDraft(null)
      }} />
  </div>
}

function localPlotPoint(svg, event) {
  const transform = svg?.getScreenCTM()
  if (!transform) return null
  const point = svg.createSVGPoint()
  point.x = event.clientX
  point.y = event.clientY
  const { x, y } = point.matrixTransform(transform.inverse())
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x, y, scaleX: Math.hypot(transform.a, transform.b), scaleY: Math.hypot(transform.c, transform.d) }
}

function usePlotCursor(last, fallback, pointAt, selector) {
  const [picked, setPicked] = useState(null)
  const [hover, setHover] = useState(null)
  const reading = selector?.onChange ? selector.value : picked ?? selector?.value
  const index = Math.min(last, hover ?? reading ?? fallback)

  function pick(point) {
    if (!selector?.onChange) setPicked(point)
    else if (point !== null && point !== selector.value) selector.onChange(point)
  }

  function onKeyDown(event) {
    const change = ['ArrowLeft', 'ArrowDown'].includes(event.key) ? -1
      : ['ArrowRight', 'ArrowUp'].includes(event.key) ? 1 : 0
    const current = selector?.onChange ? selector.value : index
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
      : change ? Math.max(0, Math.min(last, current + change)) : null
    if (next === null && event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    setHover(null)
    pick(next)
  }

  return { index, controls: {
    onPointerMove(event) { if (last && event.pointerType !== 'touch') setHover(pointAt(event)) },
    onPointerLeave() { setHover(null) },
    onClick(event) {
      if (!last) return
      event.currentTarget.focus({ preventScroll: true })
      pick(pointAt(event))
    }, onKeyDown,
  } }
}

function ExperimentPlot({ label, unit, values, interactive = false, vector = false, selector }) {
  const plot = useRef(null)
  const { start, end, top, bottom } = plotDomain
  const last = values.length - 1
  const min = Math.min(...values)
  const max = Math.max(...values)
  const peak = min < -max ? values.indexOf(min) : values.indexOf(max)
  const wide = end - start
  const { index, controls } = usePlotCursor(last, vector ? peak : last, event => {
    const pointer = localPlotPoint(plot.current, event)
    if (!pointer) return null
    const ratio = Math.max(0, Math.min(1, (pointer.x - start) / wide))
    return vector ? Math.min(last, Math.floor(ratio * values.length)) : Math.round(ratio * last)
  }, selector)
  const value = numberWithUnit(values[index], unit)
  const position = point => selector ? uiText('索引 ') + point + ' / ' + last
    : vector ? uiText('分量 ') + (point + 1) + ' / ' + values.length
      : (interactive ? uiText('事件 ') : uiText('步 ')) + point + ' / ' + last
  const inputIndex = selector?.onChange ? selector.value : index
  const ariaOffset = vector && !selector ? 1 : 0
  const scaleMin = vector ? Math.min(0, min) : min
  const scaleMax = vector ? Math.max(0, max) : max
  const flat = scaleMin === scaleMax
  const slot = wide / values.length
  const yAt = number => flat ? (top + bottom) / 2
    : bottom - (bottom - top) * rangePosition(number, scaleMin, scaleMax) / 100
  const xAt = point => vector ? start + (point + .5) * slot : start + (last ? wide * point / last : 0)
  const points = vector ? null : values.map((number, point) => xAt(point) + ',' + yAt(number)).join(' ')
  const zero = vector ? yAt(0) : null

  return <figure className="experiment-chart" data-vector={vector}>
    <figcaption>
      <span>{label}</span>
      <output title={String(values[index]) + (unit ? ' ' + unit : '')}>{value}</output>
    </figcaption>
    <div className="experiment-plot" data-board-control data-scrubbable={last > 0} data-selectable={Boolean(selector?.onChange)}
      {...(last > 0 && { role: 'slider', tabIndex: 0, 'aria-label': selector?.onChange ? selector.label : label + uiText('采样位置'),
        'aria-valuemin': ariaOffset, 'aria-valuemax': last + ariaOffset, 'aria-valuenow': inputIndex + ariaOffset,
        'aria-valuetext': position(inputIndex) + ' · ' + numberWithUnit(values[inputIndex], unit) })}
      {...controls}>
      <svg ref={plot} viewBox="0 0 320 76" preserveAspectRatio="none" aria-hidden="true">
        {vector ? <>
          <line className="experiment-chart-guides" x1={start} x2={end} y1={zero} y2={zero} />
          {values.map((number, point) => <rect key={point} x={xAt(point) - slot * .33}
            y={Math.min(zero, yAt(number))} width={slot * .66} height={Math.max(1, Math.abs(yAt(number) - zero))}
            data-negative={number < 0} data-picked={index === point} data-selected={selector?.value === point} />)}
        </> : <>
          <path className="experiment-chart-guides" d="M4 5h312 M4 38h312 M4 71h312" />
          <polyline points={points} />
          <circle className="experiment-trace-end" cx={xAt(last)} cy={yAt(values[last])} r="2" />
          <circle cx={xAt(index)} cy={yAt(values[index])} r="2.9" />
        </>}
        {last > 0 && index !== selector?.value && <line className="experiment-chart-cursor"
          x1={xAt(index)} x2={xAt(index)} y1={top} y2={bottom} />}
        {selector && <line className="experiment-chart-selection"
          x1={xAt(selector.value)} x2={xAt(selector.value)} y1={top} y2={top + 6} />}
      </svg>
    </div>
    <div className="experiment-chart-domain">
      <span>{selector ? uiText`已选索引 ${selector.value}${index !== selector.value ? uiText` · 查看 ${index}` : ''}` : position(index)}</span>
      {min !== max && <span>{formatExperimentValue(min)} — {formatExperimentValue(max)}</span>}
    </div>
  </figure>
}

const scatterMarkers = [
  'm-1.45 0a1.45 1.45 0 1 0 2.9 0a1.45 1.45 0 1 0 -2.9 0z',
  'm0 -1.8l1.8 1.8l-1.8 1.8l-1.8 -1.8z',
  'm-1.35 -1.35h2.7v2.7h-2.7z',
  'm0 -1.8l1.7 2.9h-3.4z',
]

function WidgetPlot({ item, xOutput, yOutputs }) {
  const plot = useRef(null)
  const ySeries = useMemo(() => yOutputs.map(output => output.values), [yOutputs])
  const { x, y, points } = useMemo(() => experimentPlotPoints(xOutput?.values, ySeries), [xOutput?.values, ySeries])
  const last = ySeries[0].length - 1
  const title = item.label ?? yOutputs.map(output => output.label).join('、')
  const { index, controls } = usePlotCursor(last, last, event => {
    const pointer = localPlotPoint(plot.current, event)
    return pointer && nearestPlotSample(points, pointer)
  })
  const sample = uiText`事件 ${index} / ${last}`
  const xValue = xOutput && `${xOutput.label} ${numberWithUnit(xOutput.values[index], xOutput.unit)}`
  const yValues = yOutputs.map(output => numberWithUnit(output.values[index], output.unit))
  const axisRange = ({ min, max }, unit) => min === max ? numberWithUnit(min, unit)
    : `${formatExperimentValue(min)} — ${numberWithUnit(max, unit)}`
  const coordinate = points[0][index].x
  const scatter = item.geometry === 'scatter'
  const shapes = useMemo(() => points.map((series, position) => scatter
    ? series.map(({ x, y }) => `M${x},${y}${scatterMarkers[position]}`).join(' ')
    : series.map(({ x, y }) => `${x},${y}`).join(' ')), [points, scatter])
  return <figure className="experiment-chart experiment-widget-plot" data-geometry={item.geometry}>
    <figcaption><span>{title}</span><span className="experiment-chart-domain">{sample}</span></figcaption>
    <div className="experiment-plot" data-board-control data-scrubbable={last > 0}
      {...(last > 0 && { role: 'slider', tabIndex: 0, 'aria-label': uiText`${title}采样位置`, 'aria-valuemin': 0,
        'aria-valuemax': last, 'aria-valuenow': index,
        'aria-valuetext': [sample, xValue, ...yOutputs.map(({ label }, point) => `${label} ${yValues[point]}`)].filter(Boolean).join(' · '),
      })} {...controls}>
      <svg ref={plot} viewBox="0 0 320 76" preserveAspectRatio="none" aria-hidden="true">
        <path className="experiment-chart-guides" d="M4 5h312 M4 38h312 M4 71h312" />
        {last > 0 && <line className="experiment-chart-cursor" x1={coordinate} x2={coordinate} y1={plotDomain.top} y2={plotDomain.bottom} />}
        {points.map((series, position) => <g className="experiment-plot-series" data-series={position} key={yOutputs[position].id}>
          {scatter ? <path className="experiment-scatter-samples" d={shapes[position]} />
            : <polyline points={shapes[position]} />}
          <circle className="experiment-plot-pick" cx={series[index].x} cy={series[index].y} r="3" />
        </g>)}
      </svg>
    </div>
    <div className="experiment-chart-domain">
      <span>{xOutput ? uiText`横轴 ${xValue}` : uiText('横轴 交互事件')}</span>
      <span>{uiText("纵轴 ")}{axisRange(y, yOutputs[0].unit)}</span>
      {xOutput && x.min !== x.max && <span>{uiText("范围 ")}{axisRange(x, xOutput.unit)}</span>}
    </div>
    <dl className="experiment-plot-key">
      {yOutputs.map(({ id, label, values }, position) => <div className="experiment-plot-series" data-series={position} key={id}>
        <dt>{label}</dt><dd title={String(values[index])}>{yValues[position]}</dd>
      </div>)}
    </dl>
  </figure>
}

function SampleTable({ outputs, series }) {
  const [page, setPage] = useState(0)
  const perPage = 7
  const count = series[0].values.length
  const pages = Math.ceil(count / perPage)
  const offset = Math.min(page, pages - 1) * perPage
  const end = Math.min(count, offset + perPage)
  return <>
    <table className="experiment-samples" aria-label={uiText("逐步实验结果")}>
      <thead><tr><th scope="col">{uiText("步")}</th>{outputs.map(({ id, label, unit }) => <th key={id} scope="col"
        title={unit ? `${label}（${unit}）` : label}>{unit ? `${label}（${unit}）` : label}</th>)}</tr></thead>
      <tbody>{series[0].values.slice(offset, end).map((_, index) => {
        const step = offset + index
        return <tr key={step}><th scope="row">{step}</th>{series.map(({ id, values }) =>
          <td key={id} title={String(values[step])}>{formatExperimentValue(values[step])}</td>)}</tr>
      })}</tbody>
    </table>
    {pages > 1 && <div className="experiment-sample-controls" aria-label={uiText("实验结果分页")}>
      <button className="experiment-command" type="button" data-board-control disabled={offset === 0}
        onClick={() => setPage(offset / perPage - 1)}>{uiText("前一组")}</button>
      <span>{uiText("第 ")}{offset}–{end - 1}{uiText(" 步")}</span>
      <button className="experiment-command" type="button" data-board-control disabled={end === count}
        onClick={() => setPage(offset / perPage + 1)}>{uiText("后一组")}</button>
    </div>}
  </>
}

function RunResults({ definition, series }) {
  const [chosen, setChosen] = useState(null)
  const { outputs, presentation } = definition
  const view = presentation?.view ?? 'trace'
  const selected = Math.max(0, outputs.findIndex(output => output.id === (chosen ?? presentation?.defaultOutput)))
  return <div className="experiment-traces">
    {(view !== 'trace' || outputs.length > 1) && <div className="experiment-results" aria-label={uiText("末步输出")}>
      {outputs.map(({ id, label, unit }, index) => {
        const value = numberWithUnit(series[index].values.at(-1), unit)
        const result = <><span>{label}</span><output>{value}</output></>
        return view === 'trace'
          ? <button key={id} type="button" aria-pressed={index === selected} data-board-control
              onClick={() => setChosen(id)}>{result}</button>
          : <div key={id}>{result}</div>
      })}
    </div>}
    {view === 'trace' && <ExperimentPlot {...outputs[selected]} values={series[selected].values} />}
    {view === 'table' && <SampleTable {...{ outputs, series }} />}
  </div>
}

function downloadExperiment(definition, source) {
  const url = URL.createObjectURL(new Blob([source], { type: 'application/json' }))
  const link = document.createElement('a')
  const name = definition.presentation?.name?.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim()
  link.href = url
  link.download = name ? uiText`实验-${name}.experiment.json` : uiText('实验定义.experiment.json')
  try { link.click() }
  finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
}

export function ExperimentDefinition({ definition, onChange, archive, onCreate, onCancel, world, requestProject }) {
  const current = useMemo(() => canonicalExperimentJson(definition), [definition])
  const archiveKey = useMemo(() => archive && canonicalExperimentJson(archive), [archive])
  const newExperiment = Boolean(onCreate && !archive)
  const [draft, setDraft] = useState(() => newExperiment ? { base: current, source: JSON.stringify(definition, null, 2) } : null)
  const [fromRun, setFromRun] = useState(true)
  const [operation, setOperation] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const request = useRef(null), editButton = useRef(null), restoreFocus = useRef(false)
  const outdated = draft && (draft.base !== current || draft.archiveKey !== archiveKey)
  const canSave = draft?.candidate && !outdated && (onCreate || canonicalExperimentJson(draft.candidate) !== draft.base)
  const busy = Boolean(operation)
  const trial = useMemo(() => {
    if (!draft?.candidate || !draft.archive || !fromRun) return {}
    try { return { input: experimentRerunInput(draft.archive, draft.candidate) } }
    catch (issue) { return { error: issue.message } }
  }, [draft, fromRun])

  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    if (!draft && restoreFocus.current) {
      restoreFocus.current = false
      editButton.current?.focus({ preventScroll: true })
    }
  }, [draft])

  async function perform(name, run) {
    if (request.current) return
    const active = new AbortController()
    request.current = active
    setOperation(name)
    setNotice('')
    setError('')
    try { return await run(active.signal) }
    catch (issue) { if (!active.signal.aborted) setError(issue.message) }
    finally {
      if (request.current === active) {
        request.current = null
        if (!active.signal.aborted) setOperation('')
      }
    }
  }

  function begin() {
    setError('')
    setNotice('')
    setFromRun(true)
    setDraft({ base: current, source: JSON.stringify(definition, null, 2), archive, archiveKey,
      ...(archive && { candidate: definition }) })
  }

  function closeDraft() {
    if (operation === 'saving') return
    request.current?.abort()
    request.current = null
    if (newExperiment) { onCancel(); return }
    restoreFocus.current = true
    setOperation('')
    setError('')
    setDraft(null)
  }

  async function load(event) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    await perform('importing', async signal => {
      const candidate = await loadExperimentDefinition(file, signal)
      if (signal.aborted) return
      const loaded = { base: current, source: JSON.stringify(candidate, null, 2) }
      if (newExperiment) {
        setDraft(loaded)
        await experimentRuntime.request('run', [candidate], signal)
      }
      if (!signal.aborted) setDraft({ ...loaded, candidate })
    })
  }

  async function testDraft() {
    if (!draft?.source.trim() || draft.candidate) return
    await perform('testing', async signal => {
      const candidate = await experimentRuntime.request('import', [draft.source], signal)
      if (newExperiment) await experimentRuntime.request('run', [candidate], signal)
      if (!signal.aborted) setDraft(previous => previous === draft ? { ...draft, candidate } : previous)
    })
  }

  async function reuseDefinition(candidate) {
    return perform('importing', async signal => {
      await experimentRuntime.request('run', [candidate], signal)
      if (signal.aborted) return false
      setDraft({ base: current, source: JSON.stringify(candidate, null, 2), candidate })
      return true
    })
  }

  async function exportFile(candidate) {
    await perform('exporting', async signal => {
      const source = await experimentRuntime.request('export', [candidate], signal)
      if (!signal.aborted) downloadExperiment(candidate, source)
    })
  }

  async function apply() {
    if (!canSave) return
    await perform('saving', async signal => {
      if (onCreate) await onCreate(draft.candidate, draft.archive)
      else await onChange(draft.candidate, draft.base)
      if (!signal.aborted && !newExperiment) {
        restoreFocus.current = true
        setDraft(null)
        setNotice(onCreate ? uiText('已创建实验。') : uiText('实验定义已保存。'))
      }
    })
  }

  return <div className="experiment-definition-tools">
    {!draft && <div className="experiment-actions">
      <button className="inspect-text-action" type="button" data-board-control ref={editButton}
        disabled={busy} onClick={begin}>{onCreate ? uiText('用归档创建实验') : uiText('编辑并试运行')}</button>
      {!onCreate && <>
        <label className="inspect-text-action experiment-import" data-disabled={busy} data-board-control>
          <input type="file" aria-label={uiText("导入实验定义")} accept=".json,application/json" disabled={busy} onChange={load} />{uiText("导入文件")}</label>
        <button className="inspect-text-action" type="button" aria-label={uiText("导出实验定义")} data-board-control
          disabled={busy} onClick={() => exportFile(definition)}>{uiText("导出文件")}</button>
      </>}
    </div>}
    {draft && <>
      <form className="experiment-draft" data-board-control onPointerDown={event => event.stopPropagation()}
        onSubmit={event => { event.preventDefault(); void testDraft() }}>
        <JsonValueEditor source={draft.source} label={uiText("定义草稿")} maxLength={experimentFileLimit} readOnly={busy}
          onChange={source => { setError(''); setDraft({ ...draft, source, candidate: undefined }) }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              closeDraft()
            } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              event.stopPropagation()
              void testDraft()
            }
          }}/>
        {outdated && <div role="alert" className="experiment-error">
          {onCreate ? uiText('原运行记录已更新。可导出已验证的草稿，或取消后从最新记录开始。')
            : uiText('当前定义已更新。可导出已验证的草稿，再按最新定义编辑。')}</div>}
        <div className="experiment-actions">
          <button className="inspect-text-action" type="submit" title="Ctrl / ⌘ + Enter"
            disabled={busy || !draft.source.trim() || Boolean(draft.candidate)}>
            {operation === 'testing' ? uiText('正在验证…') : uiText('试运行')}</button>
          <button className="inspect-text-action" type="button" disabled={busy || !canSave} onClick={apply}>
            {operation === 'saving' ? uiText('正在保存…') : newExperiment ? uiText('添加到画布') : onCreate ? uiText('创建独立实验') : uiText('保存定义')}</button>
          {newExperiment && <label className="inspect-text-action experiment-import" data-disabled={busy}>
            <input type="file" aria-label={uiText("导入实验草稿")} accept=".json,application/json" disabled={busy} onChange={load} />{uiText("导入文件")}</label>}
          {draft.candidate && <button className="inspect-text-action" type="button" disabled={busy}
            onClick={() => exportFile(draft.candidate)}>{uiText("导出草稿")}</button>}
          <button className="inspect-text-action" type="button" disabled={operation === 'saving'} onClick={closeDraft}>{uiText("取消")}</button>
        </div>
      </form>
      {newExperiment && world && requestProject &&
        <ExperimentReuse key={world.id} world={world} request={requestProject} disabled={busy} onLoad={reuseDefinition}/>}
      {draft.candidate && <section className="experiment-draft-preview" aria-label={uiText("草稿试运行")} data-board-control>
        <span>{uiText("草稿试运行")}</span>
        {draft.archive && <label className="experiment-draft-conditions">
          <input type="checkbox" checked={fromRun} onChange={event => setFromRun(event.target.checked)}/>{uiText("试运行沿用原记录的条件")}</label>}
        {trial.error ? <p className="experiment-error" role="alert">{trial.error}</p> :
          <Experiment key={String(fromRun)} definition={draft.candidate} initialInput={trial.input}/>}
      </section>}
    </>}
    {error && <div className="experiment-error" role="alert">{error}</div>}
    {notice && <div className="inspect-hint" role="status">{notice}</div>}
  </div>
}

const rerunEvidenceRoles = {
  record: uiText('仅保存运行记录'),
  supports: uiText('支持证据'),
  contradicts: uiText('矛盾证据'),
}

export function RecordEvidence({ definition, input, result, onSaveEvidence, disabled, question }) {
  const roleGroup = useId()
  const [meaning, setMeaning] = useState('')
  const [selectedTarget, setSelectedTarget] = useState('')
  const [saving, setSaving] = useState(false)
  const [recorded, setRecorded] = useState(null)
  const [issue, setIssue] = useState(null)
  const inFlight = useRef(false)
  const added = Boolean(result && recorded === result)
  const error = issue?.result === result ? issue?.message : ''
  const candidateTargets = question?.candidates ?? []
  const linking = question && meaning && meaning !== 'record'
  const targetId = linking ? candidateTargets.length ? selectedTarget : question.id : undefined
  const canSave = !disabled && !saving && result && (!question || (meaning && !added && (!linking || targetId)))

  async function record() {
    if (!canSave || inFlight.current) return
    inFlight.current = true
    setSaving(true)
    setIssue(null)
    try {
      const archive = definition ? archiveExperimentResult(definition, input, result) : result
      if (question) await onSaveEvidence(archive, meaning, targetId)
      else await onSaveEvidence(archive)
      setRecorded(result)
    } catch (failure) { setIssue({ result, message: failure.message }) }
    finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  return <>
    {question && <fieldset className="experiment-evidence-purpose" disabled={disabled || saving || added} data-board-control>
      <legend>{uiText("复验结果用途")}</legend>
      <div className="experiment-evidence-options">
        {Object.entries(rerunEvidenceRoles).map(([role, label]) => <label key={role}>
          <input type="radio" name={roleGroup} value={role} checked={meaning === role}
            onChange={() => setMeaning(role)}/>{label}
        </label>)}
      </div>
      {linking && candidateTargets.length > 0 && <label className="experiment-evidence-target">{uiText("关联对象")}<Choice aria-label={uiText("关联对象")} value={selectedTarget} onValueChange={setSelectedTarget}>
          <option value="" disabled>{uiText("选择问题或候选解释")}</option>
          <option value={question.id}>{uiText("当前问题 · ")}{question.title}</option>
          {candidateTargets.map(({ id, title }) => <option key={id} value={id}>{uiText("原候选解释 · ")}{title}</option>)}
        </Choice>
      </label>}
    </fieldset>}
    <span className="experiment-evidence-action" aria-live="polite">
      {added && !saving && <span className="experiment-evidence-added"><Glyph name="check" size={14}/>
        {question ? (meaning === 'record' ? uiText('已保存运行记录') : uiText`已保存为${rerunEvidenceRoles[meaning]}`) : uiText('证据已添加')}
      </span>}
      {(!question || !added) && <button className="experiment-command" type="button" disabled={!canSave}
        data-board-control onClick={record}>{question ? (saving ? uiText('正在保存…') : uiText('保存复验结果'))
          : (saving ? uiText('正在记录…') : added ? uiText('再次记录') : uiText('记录为证据'))}</button>}
    </span>
    {error && <div className="experiment-error" role="alert">{error}</div>}
  </>
}

function RunTools({ definition, input, result, onSaveEvidence, pending, status, reset, resetLabel, canReset }) {
  return <>
    <div className="experiment-run-tools">
      <span className="experiment-run-stage" role="status">{pending ? uiText('计算中…') : status}</span>
      <div className="experiment-actions">
        {canReset && <button className="experiment-command experiment-secondary" aria-label={resetLabel}
          title={resetLabel} type="button" data-board-control onClick={reset}><Glyph name="refresh" size={14}/></button>}
        {onSaveEvidence && <RecordEvidence {...{ definition, input, result, onSaveEvidence }} disabled={pending} />}
      </div>
    </div>
    {definition.presentation?.instructions && <p className="experiment-instructions">{definition.presentation.instructions}</p>}
  </>
}

function TimedExperiment({ definition, onSaveEvidence, initialInput }) {
  const [inputs, setInputs] = useState(() => initialInput ?? {})
  const args = useMemo(() => [definition, inputs], [definition, inputs])
  const { run, pending, error } = useExperimentResult('run', args)
  return <>
    <RunTools {...{ definition, onSaveEvidence, pending }} input={inputs} result={run}
      status={definition.steps + uiText(' 步')} resetLabel={error ? uiText('用默认参数重试') : uiText('恢复默认参数')} canReset={Boolean(error) || Object.keys(inputs).length > 0}
      reset={() => setInputs({})} />
    {definition.parameters.map(parameter => <ExperimentParameter key={parameter.id}
      parameter={parameter} value={inputs[parameter.id] ?? parameter.default}
      onChange={value => setInputs(current => ({ ...current, [parameter.id]: value }))} />)}
    {run && <RunResults definition={definition} series={run.series} />}
    {error && <div className="experiment-error" role="alert">{error}</div>}
  </>
}

function WidgetLayout({ definition, result, pendingEvents = [], dispatch, fieldHistory = result.series }) {
  const { ui, parameters, actions, outputs } = definition
  const { inputs, series } = result
  const pendingInputs = new Map(pendingEvents.flatMap(experimentEventParameters))
  const fieldRanges = useMemo(() => new Map(ui.items.filter(item => item.type === 'field').map(item => [
    item.id, item.range ?? experimentFieldRange(fieldHistory.find(row => row.id === item.id).values),
  ])), [ui.items, fieldHistory])
  const traces = new Map(outputs.map((output, index) => [output.id, { ...output, values: series[index].values }]))

  function content(item) {
    const { type, id } = item
    if (type === 'parameter') {
      const parameter = parameters.find(item => item.id === id)
      if (!dispatch) return <div className="experiment-readout"><span>{parameter.label}</span>
        <output>{formatExperimentValue(inputs[id])}</output>
      </div>
      return <ExperimentParameter parameter={parameter} value={pendingInputs.get(id) ?? inputs[id]}
        onChange={value => dispatch({ type: 'set', id, value })} />
    }
    if (type === 'action') {
      const action = actions.find(item => item.id === id)
      return <button className="experiment-command experiment-widget-action" type="button" data-board-control
        onClick={() => dispatch({ type: 'action', id })}>{action.label}</button>
    }
    if (type === 'plot') return <WidgetPlot item={item} xOutput={traces.get(item.x)}
      yOutputs={item.series.map(output => traces.get(output))} />
    const { label, unit, values } = traces.get(id)
    if (type === 'trace') return <ExperimentPlot {...{ label, unit, values }} interactive />
    if (type === 'field') {
      const selection = item.select && {
        x: pendingInputs.get(item.select.x) ?? inputs[item.select.x],
        y: pendingInputs.get(item.select.y) ?? inputs[item.select.y],
        xLabel: parameters.find(row => row.id === item.select.x).label,
        yLabel: parameters.find(row => row.id === item.select.y).label,
      }
      return <ExperimentField {...{ label, unit, selection }} values={values.at(-1)} columns={item.columns}
        range={fieldRanges.get(id)} onSelect={selection && dispatch && ((x, y) => dispatch({
          type: 'set-many', values: { [item.select.x]: x, [item.select.y]: y },
        }))}/>
    }
    if (type === 'vector') {
      const parameter = item.select && parameters.find(parameter => parameter.id === item.select)
      const selector = parameter ? { value: pendingInputs.get(parameter.id) ?? inputs[parameter.id], label: parameter.label,
        onChange: dispatch && (value => dispatch({ type: 'set', id: parameter.id, value })) } : undefined
      return <ExperimentPlot {...{ label, unit, selector }} values={values.at(-1)} vector />
    }
    return <div className="experiment-readout"><span>{label}</span>
      <output>{numberWithUnit(values.at(-1), unit)}</output>
    </div>
  }

  return <div className="experiment-widget" data-layout={ui.layout}>
    {ui.items.filter(item => dispatch || item.type !== 'action').map(item =>
      <div className="experiment-widget-item" key={`${item.type}:${item.id}`}
        data-wide={item.wide ?? ['trace', 'vector', 'plot', 'field'].includes(item.type)}>{content(item)}</div>)}
  </div>
}

function WidgetExperiment({ definition, onSaveEvidence, initialInput }) {
  const [session, setSession] = useState(() => ({ events: initialInput ?? [], queue: [], archivedCount: initialInput?.length ?? 0 }))
  const { events, run, error, archivedCount } = session
  const next = session.queue[0]
  const pending = Boolean(next || (!run && !error))

  useEffect(() => {
    if (!pending) return
    const request = new AbortController()
    const changes = next ? experimentEventParameters(next) : []
    const unchanged = changes.length > 0 && run && changes.every(([id, value]) => run.inputs[id] === value)
    const input = next && !unchanged
      ? (events.length === archivedCount ? [...events, next] : appendWidgetInteraction(events, next)) : events

    function settle(result, issue) {
      if (request.signal.aborted) return
      setSession(previous => {
        if (previous.events !== events || previous.queue[0] !== next) return previous
        return { ...previous, events: result ? input : events, run: result ?? run,
          queue: next ? previous.queue.slice(1) : previous.queue, error: issue }
      })
    }

    if (unchanged) settle(run)
    else if (input.length > experimentEventLimit) settle(undefined, uiText('本轮交互已达上限，请记录证据后开始新一轮。'))
    else experimentRuntime.request('run', [definition, input], request.signal).then(
      result => settle(result), issue => settle(undefined, issue.message))
    return () => request.abort()
  }, [definition, events, next, pending, run, archivedCount])

  function dispatch(event) {
    setSession(previous => {
      const queue = appendWidgetInteraction(previous.queue, event)
      return queue.length <= experimentEventLimit ? { ...previous, queue, error: undefined }
        : { ...previous, error: uiText('待处理交互已达上限，请等待本轮计算。') }
    })
  }

  const count = events.length
  const status = count === 0 ? uiText('初始状态')
    : count >= experimentEventLimit - 5 ? count + ' / ' + experimentEventLimit + uiText(' 次交互')
      : count + uiText(' 次交互')
  return <>
    <RunTools {...{ definition, onSaveEvidence, status, pending }} input={events} result={run}
      resetLabel={uiText("开始新一轮")} canReset={Boolean(count || next || error)}
      reset={() => setSession({ events: [], queue: [], archivedCount: 0 })}/>
    {run && <WidgetLayout definition={definition} result={run} pendingEvents={session.queue} dispatch={dispatch} />}
    {error && <div className="experiment-error" role="alert">{error}</div>}
  </>
}

export function Experiment({ definition, onChange, onSaveEvidence, initialInput }) {
  if (!definition) return null
  const Component = isInteractiveExperiment(definition) ? WidgetExperiment : TimedExperiment
  return <div className="experiment-view" aria-label={uiText("交互实验")}>
    <Component key={JSON.stringify(definition)} {...{ definition, onSaveEvidence, initialInput }}/>
    {onChange && <ExperimentDefinition definition={definition} onChange={onChange} />}
  </div>
}

function OutputReading({ output, exact }) {
  if (!output) return '—'
  const { value, unit } = output
  const format = exact ? String : formatExperimentValue
  if (!Array.isArray(value)) return exact ? <code>{format(value)}{unit && ' ' + unit}</code> : numberWithUnit(value, unit)
  if (exact && value.length <= 4) return <code>[{value.map(format).join(', ')}]{unit && ' ' + unit}</code>
  return <details className="pane-fold branch-output-vector">
    <summary>{value.length}{uiText(" 个分量")}{unit && ' · ' + unit}</summary>
    <code>{value.map(format).join(', ')}</code>
  </details>
}

export function ExperimentOutputComparison({ left = [], right = [], leftLabel, rightLabel, label = uiText('最后输出'), changed, exact = false }) {
  const [reference, current] = [left, right].map(outputs => new Map(outputs.map(output => [output.id, output])))
  const ids = [...new Set([...reference.keys(), ...current.keys()])]
  return <table className="branch-compare-table" aria-label={label}>
    <thead><tr><th scope="col">{label}</th><th scope="col">{leftLabel}</th><th scope="col">{rightLabel}</th></tr></thead>
    <tbody>{ids.map(id => {
      const original = reference.get(id), candidate = current.get(id)
      return <tr key={id} data-difference={changed?.has(id) || undefined}><th scope="row">{comparisonLabel(id, original, candidate)}</th>
        <td><OutputReading output={original} exact={exact}/></td><td><OutputReading output={candidate} exact={exact}/></td></tr>
    })}</tbody>
  </table>
}

function lastOutputs({ definition, series }) {
  return definition.outputs.map((output, index) => ({ ...output, value: series[index].values.at(-1) }))
}

export function ExperimentRerun({ definition, archive, disabled, onSaveEvidence, question,
  referenceLabel = uiText('原运行记录'), currentLabel = uiText('当前实验') }) {
  const args = useMemo(() => [archive, definition], [archive, definition])
  const { run, error, pending } = useExperimentResult('rerun', args)
  if (error) return <p className="experiment-error" role="alert">{error}</p>
  if (pending) return <p className="inspect-hint" role="status">{uiText("正在计算同条件对照…")}</p>
  const record = onSaveEvidence && <RecordEvidence {...{ definition, disabled, onSaveEvidence, question }} input={run.input} result={run}/>
  return <div className="experiment-view" aria-label={uiText("同条件对照结果")}>
    <div className="experiment-run-tools">
      <span className="experiment-run-stage">{isInteractiveExperiment(definition) ? uiText`${run.input.length} 次交互` : uiText`${definition.steps} 步`}</span>
      {!question && record}
    </div>
    <ExperimentOutputComparison left={lastOutputs(archive)} right={lastOutputs({ definition, series: run.series })}
      leftLabel={referenceLabel} rightLabel={currentLabel}/>
    {question && record && <div className="experiment-question-record">{record}</div>}
    {isInteractiveExperiment(definition) ? <WidgetLayout definition={definition} result={run}/>
      : <RunResults definition={definition} series={run.series}/>}
  </div>
}

export function ExperimentRevalidation({ basis, question, onSaveEvidence, onLocate }) {
  const [preview, setPreview] = useState(null)
  const [saved, setSaved] = useState(null)
  const stale = preview && (!sameExperimentRerunBasis(preview.basis, basis) || preview.question?.id !== question?.id)

  if (!preview && !basis?.definition) return <p className="inspect-hint">{uiText("当前项目中找不到可复验的原实验。")}</p>

  async function record(run, meaning, targetId) {
    if (stale) throw Error(uiText('复验依据已变化，请重新复验。'))
    const id = preview.question ? await onSaveEvidence(preview.basis, run, meaning, targetId)
      : await onSaveEvidence(preview.basis, run)
    setSaved({ preview, id })
  }

  return <section className="experiment-rerun" aria-label={uiText("按原条件复验")}>
    <div className="experiment-rerun-heading">
      {(!preview || stale) && basis?.definition && <button type="button" className="inspect-text-action"
        onClick={() => setPreview(previous => ({ basis, question: question && { ...question, candidates: basis.questionTargets },
          generation: (previous?.generation ?? 0) + 1 }))}>{uiText("按原条件复验")}</button>}
      {preview && <button type="button" className="inspect-text-action" onClick={() => setPreview(null)}>{uiText("收起复验")}</button>}
      {onLocate && saved?.id && saved.preview === preview && <button type="button" className="inspect-text-action"
        onClick={() => onLocate(saved.id)}><Glyph name="locate" size={13}/>{preview.question ? uiText('定位复验记录') : uiText('定位复验证据')}</button>}
    </div>
    {stale && <p className="experiment-error" role="status">
      {preview.question?.id !== question?.id ? uiText('研究问题已切换。')
        : preview.question ? uiText('原记录、实验定义或研究问题的依据已变化。') : uiText('原记录或实验定义已变化。')}{uiText("请重新复验后再保存。")}</p>}
    {preview && <ExperimentRerun key={preview.generation} archive={preview.basis.archive} definition={preview.basis.definition}
      disabled={stale} question={preview.question} onSaveEvidence={onSaveEvidence && record}/>}
  </section>
}

function WidgetReplay({ run }) {
  const [selected, setSelected] = useState(null)
  const { definition, events } = run
  const index = Math.min(selected ?? events.length, events.length)
  const args = useMemo(() => index === events.length ? null : [definition, events.slice(0, index)], [definition, events, index])
  const replay = useExperimentResult('run', args)
  const result = args ? replay.run : run
  const event = events[index - 1]
  const eventLabel = event?.type === 'action' ? definition.actions.find(action => action.id === event.id).label
    : event ? experimentEventParameters(event).map(([id, value]) =>
      `${definition.parameters.find(parameter => parameter.id === id).label} ${formatExperimentValue(value)}`).join(' · ') : uiText('初始状态')
  return <>
    {events.length > 0 && <div className="experiment-replay" data-board-control>
      <div className="experiment-replay-line">
        <output>{index} / {events.length} · {eventLabel}</output>
        <div className="experiment-replay-actions">
          <button className="experiment-command experiment-previous" type="button" title={uiText("上一事件")} aria-label={uiText("上一事件")}
            disabled={index === 0} onClick={() => setSelected(index - 1)}><Glyph name="chevron-right" size={14}/></button>
          <button className="experiment-command" type="button" title={uiText("下一事件")} aria-label={uiText("下一事件")}
            disabled={index === events.length} onClick={() => setSelected(index + 1)}><Glyph name="chevron-right" size={14}/></button>
        </div>
      </div>
      <input className="experiment-range" type="range" aria-label={uiText("回放事件")} value={index} min={0} max={events.length}
        style={{ '--range-position': (index / events.length * 100) + '%' }}
        onChange={event => setSelected(event.target.valueAsNumber)} />
    </div>}
    {replay.pending && <p className="inspect-hint" role="status">{uiText("正在回放…")}</p>}
    {replay.error && <p className="experiment-error" role="alert">{replay.error}</p>}
    {result && <WidgetLayout definition={definition} result={result} fieldHistory={run.series} />}
  </>
}

export function ExperimentRun({ run }) {
  const [expanded, setExpanded] = useState(false)
  if (!run) return null
  const { definition, inputs, series, recordedAt } = run
  const interactive = isInteractiveExperiment(run)
  const time = new Date(recordedAt).toLocaleString(uiLocale, { hour12: false })
  return <div className="experiment-view" data-recorded="true" aria-label={uiText("已记录的实验")}>
    <div className="experiment-run-tools">
      <time dateTime={recordedAt}>{time}</time>
      <span className="experiment-run-stage">{interactive ? run.events.length + uiText(' 次交互') : definition.steps + uiText(' 步')}</span>
    </div>
    {interactive ? <WidgetReplay run={run} /> : <RunResults definition={definition} series={series} />}
    <details className="pane-fold experiment-record-data" data-board-control onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{uiText("原始记录")}</summary>
      {expanded && <>
        {definition.parameters.length > 0 && <dl className="experiment-inputs">
          {definition.parameters.map(({ id, label }) => <div key={id}>
            <dt>{label}</dt><dd>{formatExperimentValue(inputs[id])}</dd>
          </div>)}
        </dl>}
        <textarea readOnly aria-label={uiText("实验原始记录")} spellCheck={false}
          value={JSON.stringify(run, null, 2)} />
      </>}
    </details>
  </div>
}
