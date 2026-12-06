import { canonicalExperimentJson, experimentComputation, experimentConditions, experimentEventLimit, experimentEventParameters,
  experimentEventWithParameter, isInteractiveExperiment } from './experiment.mjs'

export function summarySources(summary) {
  if (summary?.sourceId || summary?.experimentRun || !['evidence', 'research'].includes(summary?.kind)) return null
  const baseline = summary.sources?.find(source => source.id === 'sweep-baseline' && source.objectId)
  const trials = summary.sources?.filter(source => /^sweep-run-[1-6]$/.test(source.id))
    .sort((left, right) => left.id.localeCompare(right.id)) ?? []
  if (!baseline || trials.length < 2 || new Set(trials.map(source => source.objectId)).size !== trials.length ||
    !trials.every((source, index) => source.id === `sweep-run-${index + 1}` && source.objectId && source.objectId !== baseline.objectId)) return null
  return { baseline, trials }
}

export function sweepEvidenceSources(summary) {
  const sources = summarySources(summary)
  if (summary?.kind !== 'evidence' || !sources?.trials.every(source => source.experimentReference?.evidenceId === source.objectId)) return null
  const first = sources.trials[0].experimentReference
  if (!sources.trials.every(({ experimentReference }) => experimentReference.projectId === first.projectId &&
    experimentReference.revision === first.revision)) return null
  return [sources.baseline, ...sources.trials]
}

export function sweptParameter(runs) {
  if (runs.length < 2 || runs.some(run => !run?.definition)) return null
  const first = runs[0]
  const logic = canonicalExperimentJson(experimentComputation(first.definition))
  if (!runs.every(run => canonicalExperimentJson(experimentComputation(run.definition)) === logic)) return null
  const conditions = runs.map(experimentConditions)
  const matched = first.definition.parameters.filter(({ id }) => {
    const values = runs.map(run => run.inputs[id])
    if (!values.every(Number.isFinite) || new Set(values).size !== runs.length) return false
    const held = conditions.map(({ initial, events, ...mode }, index) => {
      const { [id]: chosen, ...fixed } = initial
      if (chosen !== values[index] || events.some(event => experimentEventParameters(event)
        .some(([parameter, value]) => parameter === id && value !== chosen))) return null
      return canonicalExperimentJson({ initial: fixed, ...mode,
        events: events.map(event => experimentEventWithParameter(event, id, 0)) })
    })
    return held[0] && held.every(condition => condition === held[0])
  })
  return matched.length === 1 ? matched[0] : null
}

export function validSweepSample(sampleIndex) {
  return sampleIndex === undefined || Number.isInteger(sampleIndex) && sampleIndex >= 0 && sampleIndex <= experimentEventLimit
}

export function sweepSampleLabel(definition, sampleIndex) {
  if (sampleIndex === undefined) return '末样本'
  if (sampleIndex === 0) return '初始状态'
  return isInteractiveExperiment(definition) ? `第 ${sampleIndex} 次交互后` : `第 ${sampleIndex} 步后`
}

export function sweepResults(outputId, runs, sampleIndex) {
  if (!validSweepSample(sampleIndex)) return runs.map(() => undefined)
  return runs.map(run => run.series.find(({ id }) => id === outputId)?.values.at(sampleIndex ?? -1))
}

export function comparableSweepMetrics(runs, definition = runs[0]?.definition, sampleIndex) {
  return (definition?.outputs ?? []).filter(({ id, length, unit }) => length === undefined &&
    sweepResults(id, runs, sampleIndex).every(Number.isFinite) && runs.every(run => {
      const output = run.definition.outputs.find(item => item.id === id)
      return output && (output.unit ?? '') === (unit ?? '')
    }))
}
