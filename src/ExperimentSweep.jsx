import { uiText } from './i18n.mjs'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Choice } from './Choice.jsx'
import { RecordEvidence } from './Experiment.jsx'
import { canonicalExperimentJson } from './experiment.mjs'
import { experimentRuntime } from './experiment-runtime.mjs'
import { experimentSweepLimit, runExperimentSweep, runSweepTreatments, sweepMetrics, sweepResults, sweepValues } from './experiment-sweep.mjs'
import { sweepSampleLabel } from './experiment-sweep-conditions.mjs'
import { planQuestionSweepRerun, readQuestionSweepArchives, sameQuestionSweepBasis } from './experiment-workflow.mjs'
import './experiment.css'

export function ExperimentSweep({ archive, onSave }) {
  const parameters = archive.definition.parameters
  const metrics = sweepMetrics(archive)
  const [parameterId, setParameter] = useState(() => parameters.find(item => item.id === 'seed')?.id ?? parameters[0]?.id)
  const [outputId, setOutput] = useState(() => metrics[0]?.id)
  const [input, setInput] = useState('')
  const [sample, setSample] = useState('')
  const [progress, setProgress] = useState(null)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const active = useRef(null)
  const inputId = useId()
  const archiveKey = useMemo(() => canonicalExperimentJson(archive), [archive])
  const parameter = parameters.find(({ id }) => id === parameterId) ?? parameters[0]
  const metric = metrics.find(({ id }) => id === outputId) ?? metrics[0]
  const current = result?.key === archiveKey
  useEffect(() => () => { active.current?.abort(); active.current = null }, [archiveKey])

  if (!parameter || !metric) return null

  function revise(setter, value) {
    setter(value)
    setResult(null)
    setError('')
  }

  async function run(event) {
    event.preventDefault()
    if (active.current || saving) return
    const controller = new AbortController()
    active.current = controller
    setResult(null)
    setError('')
    try {
      const settings = { parameterId: parameter.id, outputId: metric.id, values: sweepValues(input),
        ...(sample !== '' && { sampleIndex: Number(sample) }) }
      setProgress({ completed: 0, total: settings.values.length })
      const runs = await runExperimentSweep(archive, settings, { runtime: experimentRuntime, signal: controller.signal,
        onAdvance: (completed, total) => setProgress({ completed, total }) })
      setResult({ archive, key: archiveKey, settings, runs })
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.message)
    } finally {
      if (active.current === controller || !active.current) setProgress(null)
      if (active.current === controller) active.current = null
    }
  }

  async function save() {
    if (!current || progress || saving) return
    setSaving(true)
    setError('')
    try { await onSave(result); setResult(null) }
    catch (failure) { setError(failure.message) }
    finally { setSaving(false) }
  }

  const busy = Boolean(progress || saving)
  const values = current ? sweepResults(result.settings.outputId, result.runs, result.settings.sampleIndex) : []
  const unit = metric.unit ? `（${metric.unit}）` : ''
  return <details className="pane-fold experiment-sweep" data-board-control>
    <summary>{uiText("参数扫描")}</summary>
    <form className="pane-form" onSubmit={run}>
      <p className="inspect-hint">{uiText("每轮全程固定所选参数，保留基线中的其他输入和运行顺序。")}</p>
      <div className="experiment-sweep-field">
        <span>{uiText("固定参数")}</span>
        <Choice aria-label={uiText("固定参数")} value={parameter.id} disabled={busy} onValueChange={value => revise(setParameter, value)}>
          {parameters.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </Choice>
      </div>
      <label htmlFor={inputId}>{uiText("取值")}<input id={inputId} type="text" maxLength={180} required value={input} disabled={busy} aria-describedby={`${inputId}-range`}
          onChange={event => revise(setInput, event.target.value)} />
      </label>
      <span className="inspect-hint" id={`${inputId}-range`}>{uiText("范围 ")}{parameter.min}{uiText(" 至 ")}{parameter.max}{parameter.integer ? uiText(' 的整数') : ''}{uiText("。用空格或逗号分隔 2 至 ")}{experimentSweepLimit}{uiText(" 个值。")}</span>
      <div className="experiment-sweep-field">
        <span>{uiText("比较指标")}</span>
        <Choice aria-label={uiText("比较指标")} value={metric.id} disabled={busy} onValueChange={value => revise(setOutput, value)}>
          {metrics.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </Choice>
      </div>
      <label htmlFor={`${inputId}-sample`}>{uiText("测量样本序号")}<input id={`${inputId}-sample`} type="number" min={0} max={archive.series[0].values.length - 1} step={1}
          placeholder={uiText("末样本")} value={sample} disabled={busy} aria-describedby={`${inputId}-sample-hint`}
          onChange={event => revise(setSample, event.target.value)} />
      </label>
      <span className="inspect-hint" id={`${inputId}-sample-hint`}>{uiText("0 为初始状态，留空为末样本。")}</span>
      <div className="pane-actions">
        <button type="submit" className="pane-command" disabled={busy}>{uiText("运行扫描")}</button>
        {progress && <button type="button" className="pane-command" onClick={() => active.current?.abort()}>{uiText("取消")}</button>}
      </div>
    </form>
    {progress && <p className="inspect-hint" role="status">{uiText("已完成 ")}{progress.completed} / {progress.total}{uiText(" 轮。")}</p>}
    {result && !current && <p className="inspect-hint" role="status">{uiText("基线记录已变化。请重新运行扫描。")}</p>}
    {current && <div className="experiment-sweep-results">
      <table className="experiment-samples">
        <caption>{sweepSampleLabel(archive.definition, result.settings.sampleIndex)}</caption>
        <thead><tr><th scope="col">{parameter.label}</th><th scope="col">{metric.label}{unit}</th></tr></thead>
        <tbody>{result.settings.values.map((value, index) => <tr key={value}><td title={String(value)}>{value}</td>
          <td title={String(values[index])}>{values[index]}</td></tr>)}</tbody>
      </table>
      <p className="inspect-hint">{uiText("测量值范围 ")}{Math.min(...values)}{uiText(" 至 ")}{Math.max(...values)}{unit}。</p>
      <div className="pane-actions"><button type="button" className="pane-command" disabled={busy} onClick={save}>
        {saving ? uiText('正在保存…') : uiText('保存扫描与各轮记录')}
      </button></div>
    </div>}
    {error && <p className="pane-alert" role="alert">{error}</p>}
  </details>
}

export function QuestionSweepRevalidation({ basis, nodes, question, onSaveEvidence, locate }) {
  const [sources, setSources] = useState(null)
  const [selected, setSelected] = useState('')
  const [progress, setProgress] = useState('')
  const [finished, setFinished] = useState(null)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(null)
  const active = useRef(null)
  const basisKey = useMemo(() => canonicalExperimentJson(basis), [basis])
  useEffect(() => () => { active.current?.abort(); active.current = null }, [basisKey])

  const proof = sameQuestionSweepBasis(sources?.basis, basis) ? sources.proof : null
  const model = proof && nodes.get(proof.experimentId)
  const definition = model?.experiment
  const definitionKey = useMemo(() => canonicalExperimentJson(definition), [definition])
  const assessment = useMemo(() => {
    if (!proof) return {}
    try { return { plan: planQuestionSweepRerun(basis, { ...proof, definition }) } }
    catch (failure) { return { error: failure.message } }
  }, [proof, basis, definition])
  const { plan } = assessment
  const outputId = plan?.metrics.length === 1 ? plan.metrics[0].id : selected
  const metric = plan?.metrics.find(item => item.id === outputId)
  const result = finished?.sources === sources && proof && finished?.definitionKey === definitionKey && finished.result.outputId === outputId
    ? finished.result : null
  const originalValues = result && sweepResults(outputId, result.archives, plan.sampleIndex)
  const newValues = result && sweepResults(outputId, result.runs, plan.sampleIndex)

  async function perform(label, action) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setProgress(label)
    setError('')
    try { await action(controller.signal) }
    catch (failure) { if (!controller.signal.aborted) setError(failure.message) }
    finally {
      if (active.current === controller) active.current = null
      if (!active.current) setProgress('')
    }
  }

  async function read() {
    await perform(uiText('正在读取原扫描存档…'), async signal => {
      const pinned = await readQuestionSweepArchives(basis, { signal })
      if (signal.aborted) return
      const sources = { basis, proof: pinned }
      setSources(sources)
      setSelected('')
      setFinished(null)
      if (basis.sweep.settings) {
        const definition = nodes.get(pinned.experimentId)?.experiment
        const plan = planQuestionSweepRerun(basis, { ...pinned, definition })
        await calculate(sources, definition, plan, basis.sweep.settings.outputId, signal)
      }
    })
  }

  async function calculate(sources, definition, plan, outputId, signal) {
    setProgress(uiText('正在复验各轮…'))
    const runs = await runSweepTreatments(plan.treatments, { runtime: experimentRuntime, signal,
      onAdvance: (completed, total) => setProgress(uiText`已完成 ${completed} / ${total} 轮。`) })
    if (!sweepResults(outputId, runs, plan.sampleIndex).every(Number.isFinite)) throw Error(uiText('当前实验的这个测量时点已不再输出单个数值。'))
    if (!signal.aborted) setFinished({ sources, definitionKey: canonicalExperimentJson(definition), result: {
      archives: sources.proof.archives, experimentId: sources.proof.experimentId, definition, outputId, runs,
    } })
  }

  async function run() {
    if (!plan || !metric) return
    await perform(uiText('正在复验各轮…'), async signal => {
      setFinished(null)
      await calculate(sources, definition, plan, outputId, signal)
    })
  }

  async function save(record, meaning, targetId) {
    const id = await onSaveEvidence(sources.basis, record, meaning, targetId)
    setSaved({ result: record, id })
  }

  return <section className="experiment-rerun" aria-label={uiText("原条件扫描复验")}>
    <div className="pane-actions">
      {!proof && <button type="button" className="pane-command" disabled={Boolean(progress)} onClick={read}>
        {basis.sweep.settings ? uiText('按原条件复验各轮') : uiText('读取原扫描条件')}</button>}
      {plan && <button type="button" className="pane-command" disabled={!metric || Boolean(progress)} onClick={run}>
        {result ? uiText('重新复验各轮') : uiText('按原条件复验各轮')}</button>}
      {progress && <button type="button" className="pane-command" onClick={() => active.current?.abort()}>{uiText("取消")}</button>}
      {model && locate && <button type="button" className="pane-command" onClick={() => locate(model.id)}>{uiText("定位实验")}</button>}
      {locate && saved?.id && saved.result === result && <button type="button" className="pane-command" onClick={() => locate(saved.id)}>{uiText("定位扫描复验")}</button>}
    </div>
    {plan && <p className="inspect-hint">{uiText("原扫描的固定参数 ")}{plan.parameter.label}{uiText("，取值 ")}{plan.treatments.map(({ value }) => value).join('、')}。</p>}
    {plan && plan.metrics.length > 1 && <label className="experiment-sweep-field">{uiText("比较指标")}<Choice aria-label={uiText("比较指标")} disabled={Boolean(progress)} value={outputId} onValueChange={setSelected}>
        <option value="" disabled>{uiText("选择数值指标")}</option>
        {plan.metrics.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </Choice>
    </label>}
    {progress && <p className="inspect-hint" role="status">{progress}</p>}
    {finished && !result && !progress && <p className="inspect-hint" role="status">{uiText("复验依据或指标已变化。请重新运行。")}</p>}
    {(error || assessment.error) && <p className="pane-alert" role="alert">{error || assessment.error}</p>}
    {result && <div className="experiment-view experiment-sweep-results">
      <table className="experiment-samples">
        <caption>{metric.label}{metric.unit ? `（${metric.unit}）` : ''} · {sweepSampleLabel(definition, plan.sampleIndex)}</caption>
        <thead><tr><th scope="col">{plan.parameter.label}</th><th scope="col">{uiText("原扫描")}</th><th scope="col">{uiText("当前复验")}</th></tr></thead>
        <tbody>{plan.treatments.map(({ value }, index) => <tr key={value}><th scope="row">{value}</th>
          <td>{originalValues[index]}</td><td>{newValues[index]}</td></tr>)}</tbody>
      </table>
      <RecordEvidence {...{ result }} question={{ ...question, candidates: basis.questionTargets }} onSaveEvidence={save} disabled={Boolean(progress)}/>
    </div>}
  </section>
}
