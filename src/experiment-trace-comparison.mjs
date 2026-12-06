import { canonicalExperimentJson, experimentConditions } from './experiment.mjs'

function tracesOf({ definition, series }) {
  return new Map(series.map(({ id, values }, index) => [id, { ...definition.outputs[index], values }]))
}

function comparable(left, right) {
  if (!left || !right || (left.unit ?? '') !== (right.unit ?? '')) return false
  const a = left.values[0], b = right.values[0]
  return Array.isArray(a) ? Array.isArray(b) && a.length === b.length : !Array.isArray(b)
}

function different(left, right) {
  return Array.isArray(left) ? left.some((value, component) => value !== right[component]) : left !== right
}

function firstDifferentEvent(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const a = left[index], b = right[index]
    if (canonicalExperimentJson(a) !== canonicalExperimentJson(b)) return index + 1
  }
  return null
}

export function compareExperimentTraces(original, branch) {
  const leftConditions = experimentConditions(original), rightConditions = experimentConditions(branch)
  const { mode } = leftConditions
  if (mode !== rightConditions.mode) return null

  const sides = [original, branch].map(run => {
    const conditions = experimentConditions(run)
    return { definition: run.definition, events: conditions.events, traces: tracesOf(run), samples: run.series[0].values.length }
  })
  const [left, right] = sides
  const paired = [...left.traces.values()].filter(trace => comparable(trace, right.traces.get(trace.id)))
  const sharedSamples = Math.min(left.samples, right.samples)
  let firstDifference = null
  for (let index = 0; index < sharedSamples; index++) {
    const changed = paired.filter(trace => different(trace.values[index], right.traces.get(trace.id).values[index]))
    if (changed.length) {
      firstDifference = { index, ids: changed.map(trace => trace.id) }
      break
    }
  }
  return { sides, mode, sharedSamples, samples: Math.max(left.samples, right.samples),
    firstDifferentEvent: mode === 'interactive' ? firstDifferentEvent(left.events, right.events) : null,
    sameConditions: canonicalExperimentJson(leftConditions) === canonicalExperimentJson(rightConditions),
    comparableIds: new Set(paired.map(trace => trace.id)), firstDifference }
}

export function comparisonLabel(id, left, right) {
  return left?.label && right?.label && left.label !== right.label ? `${left.label} / ${right.label}` : left?.label ?? right?.label ?? id
}

export function comparisonTraceSample({ sides, comparableIds }, index) {
  const [left, right] = sides.map(({ traces }) => [...traces.values()].flatMap(({ values, ...output }) =>
    index < values.length ? [{ ...output, value: values[index] }] : []))
  const rightById = new Map(right.map(output => [output.id, output]))
  const changed = new Set(left.filter(output => comparableIds.has(output.id) && rightById.has(output.id) &&
    different(output.value, rightById.get(output.id).value)).map(output => output.id))
  return { left, right, changed }
}
