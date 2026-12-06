import { archiveExperimentResult, boundedExperimentParameter, canonicalExperimentJson, ExperimentError, experimentEventWithParameter,
  experimentEvidenceText, experimentRunLength, isInteractiveExperiment } from './experiment.mjs'
import { comparableSweepMetrics, summarySources, sweptParameter, sweepResults, sweepSampleLabel, validSweepSample } from './experiment-sweep-conditions.mjs'
import { titleOf } from './project.mjs'
import { nextAdjacentPosition } from './workspace-view.mjs'

export { sweepEvidenceSources, sweepResults } from './experiment-sweep-conditions.mjs'

export const experimentSweepLimit = 6
const maxBytes = 1_500_000
const encoder = new TextEncoder()
const bytes = value => encoder.encode(JSON.stringify(value)).byteLength
const sameValue = (left, right) => left === right || canonicalExperimentJson(left) === canonicalExperimentJson(right)

export const sweepMetrics = archive => comparableSweepMetrics([archive])

export function sweepValues(text) {
  const entries = text.trim().split(/[\s,，]+/).filter(Boolean)
  if (entries.some(value => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))) {
    throw new ExperimentError('请输入数字，用空格或逗号分隔。')
  }
  return entries.map(Number)
}

export function planExperimentSweep(archive, { parameterId, outputId, values, sampleIndex }) {
  const { definition } = archive
  if (!validSweepSample(sampleIndex) || (sampleIndex !== undefined && sampleIndex >= archive.series[0].values.length)) {
    throw new ExperimentError('测量时点须对应基线中的一个样本，0 为初始状态。')
  }
  const parameter = definition.parameters.find(({ id }) => id === parameterId)
  const metric = comparableSweepMetrics([archive], definition, sampleIndex).find(({ id }) => id === outputId)
  if (!parameter || !metric) throw new ExperimentError('请选择要扫描的参数和数值指标。')
  if (values.length < 2 || values.length > experimentSweepLimit || new Set(values).size !== values.length) {
    throw new ExperimentError(`请输入 2 至 ${experimentSweepLimit} 个不同的取值。`)
  }
  const treatments = values.map(value => boundedExperimentParameter(parameter, value)).map(value => {
    if (!isInteractiveExperiment(definition)) return { value, definition, input: { ...archive.inputs, [parameterId]: value } }
    // A parameter may initialize model state before the first action. Replace its
    // initial value and preserve the ordinal of every original event.
    return { value, definition: { ...definition, parameters: definition.parameters.map(item =>
      item.id === parameterId ? { ...item, default: value } : item) },
    input: archive.events.map(event => experimentEventWithParameter(event, parameterId, value)) }
  })
  return { parameter, metric, treatments, sampleIndex }
}

export function legacySweepTrials(nodes, summary) {
  const sources = summarySources(summary)
  if (!sources || sources.trials.some(source => source.experimentReference)) return null
  const results = sources.trials.map(source => nodes.get(source.objectId))
  const references = results.map(node => node?.sources?.find(source => source.id === 'reference-run')?.experimentReference)
  const baseline = references[0]
  if (!baseline || baseline.evidenceId !== sources.baseline.objectId ||
    !references.every(reference => sameValue(reference, baseline)) ||
    !results.every(node => node?.kind === 'evidence' && node.experimentRun &&
      node.sources.some(source => source.id === 'sweep-baseline' && source.objectId === baseline.evidenceId)) ||
    !sweptParameter(results.map(node => node.experimentRun))) return null
  return results
}

export function pinLegacySweepPatch(world, appearanceId, summaryId, expected, expectedTrials) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const summary = nodes.get(nodes.get(appearanceId)?.sourceId ?? appearanceId)
  const trials = legacySweepTrials(nodes, summary)
  if (summary?.id !== summaryId || !sameValue(expected, summary) || !trials || !sameValue(trials, expectedTrials)) {
    throw new ExperimentError('扫描汇总或运行记录已变化。请核对后重试。')
  }
  const trialById = new Map(trials.map(node => [node.id, node]))
  const sourceIds = new Set(summarySources(summary).trials.map(source => source.id))
  const sources = summary.sources.map(source => sourceIds.has(source.id)
    ? { ...source, experimentReference: { projectId: world.id, revision: world.revision,
      evidenceId: source.objectId, recordedAt: trialById.get(source.objectId).experimentRun.recordedAt } } : source)
  return { nodes: [{ id: summaryId, kind: 'evidence', sources }] }
}

export async function runExperimentSweep(archive, settings, { runtime, signal, onAdvance }) {
  const { treatments } = planExperimentSweep(archive, settings)
  return runSweepTreatments(treatments, { runtime, signal, onAdvance })
}

export async function runSweepTreatments(treatments, { runtime, signal, onAdvance }) {
  const { runs, record } = createSweepRecorder()
  for (const treatment of treatments) {
    signal?.throwIfAborted()
    const receipt = await runtime.request('run', [treatment.definition, treatment.input], signal)
    signal?.throwIfAborted()
    record(treatment, receipt)
    onAdvance?.(runs.length, treatments.length)
  }
  return runs
}

export function createSweepRecorder() {
  const runs = []
  let size = 0
  const record = ({ definition, input }, receipt) => {
    const run = archiveExperimentResult(definition, input, receipt)
    size += bytes(run)
    if (size > maxBytes) throw new ExperimentError('这组运行记录过大。请减少取值数量，或缩短基线实验。')
    runs.push(run)
  }
  return { runs, record }
}

export function experimentSweepPatch(world, { appearanceId, evidenceId, scope, archive, settings, runs }) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const appearance = nodes.get(appearanceId)
  const evidence = nodes.get(appearance?.sourceId ?? appearanceId)
  if (!evidence?.experimentRun || evidence.id !== evidenceId || (appearance.parentId ?? null) !== scope ||
    !sameValue(evidence.experimentRun, archive)) {
    throw new ExperimentError('基线运行记录或所在空间已变化。请打开最新记录后重新运行。')
  }
  const { parameter, metric, treatments, sampleIndex } = planExperimentSweep(archive, settings)
  const values = sweepResults(metric.id, runs, sampleIndex)
  if (runs.length !== treatments.length || !treatments.every(({ definition, input, value }, index) => {
    const run = runs[index]
    return sameValue(run.definition, definition) && sameValue(isInteractiveExperiment(definition) ? run.events : run.inputs, input) &&
      run.inputs[parameter.id] === value && Number.isFinite(values[index])
  })) throw new ExperimentError('扫描结果和所选运行条件不一致，请重新运行。')

  const source = { id: 'sweep-baseline', label: '基线运行记录', objectId: evidence.id,
    excerpt: `r${world.revision} · ${archive.recordedAt}` }
  const historicalSource = { id: 'reference-run', label: '基线运行存档',
    experimentReference: { projectId: world.id, revision: world.revision, evidenceId: evidence.id, recordedAt: archive.recordedAt } }
  const model = evidence.sources?.find(item => item.id === 'experiment' && item.objectId)
  return saveSweepEvidence(world, { parameter, metric, treatments, runs, sampleIndex, scope, anchorId: appearanceId, source,
    model, references: treatments.map(() => historicalSource), title: `参数扫描 · ${titleOf(evidence).slice(0, 120).toWellFormed()}` })
}

export function saveSweepEvidence(world, { parameter, metric, treatments, runs, sampleIndex, scope, anchorId, source, model, references, title }) {
  const summaryId = crypto.randomUUID()
  const values = sweepResults(metric.id, runs, sampleIndex)
  const archivedBasis = { ...source, experimentSweep: { parameterId: parameter.id, outputId: metric.id,
    ...(sampleIndex !== undefined && { sampleIndex }) } }
  const trials = runs.map((run, index) => ({ id: crypto.randomUUID(), parentId: summaryId,
    kind: 'evidence', format: 'markdown', experimentRun: run,
    text: `参数扫描 · ${parameter.id} = ${treatments[index].value}\n\n${experimentEvidenceText('独立运行', run)}\n\n运行条件取自 [@reference-run]。`,
    sources: [source, references[index], ...(model ? [{ id: 'experiment', label: model.label, objectId: model.objectId }] : [])] }))
  const runRefs = trials.map(({ id, experimentRun }, index) => ({ id: `sweep-run-${index + 1}`, label: `运行 ${index + 1}`, objectId: id,
    experimentReference: { projectId: world.id, revision: world.revision + 1, evidenceId: id, recordedAt: experimentRun.recordedAt } }))
  const unit = metric.unit ? ` ${metric.unit}` : ''
  const resultLines = treatments.map(({ value }, index) => `- ${parameter.id} = ${value}，测量值 ${values[index]}${unit} [@${runRefs[index].id}]`)
  const summary = { id: summaryId, parentId: scope, kind: 'evidence', format: 'markdown',
    text: `${title}\n\n` +
      `根据 [@sweep-baseline]，全程固定参数 ${parameter.label}（${parameter.id}），保留其余输入和原运行顺序。` +
      `每轮${experimentRunLength(runs[0])}。测量 ${sweepSampleLabel(runs[0].definition, sampleIndex)}的${metric.label}（${metric.id}）。\n\n${resultLines.join('\n')}`,
    sources: [archivedBasis, ...runRefs] }
  const size = { w: 340, h: 200 }
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const anchor = world.positions.find(position => position.id === anchorId)
  const siblings = world.positions.filter(position => (nodes.get(position.id)?.parentId ?? null) === scope)
  const patch = { nodes: [summary, ...trials], positions: [
    { id: summaryId, ...size, ...nextAdjacentPosition(siblings, anchor, { width: size.w, height: size.h, gap: 64 }) },
    ...trials.map(({ id }, index) => ({ id, ...size, x: (index % 2) * 390, y: Math.floor(index / 2) * 250 })),
  ] }
  // Leave room under the existing canvas request limit for its revision and scope.
  if (bytes(patch) > maxBytes) throw new ExperimentError('扫描记录过大，无法在一次修改中保存。请减少取值数量。')
  return patch
}
