import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { canonicalExperimentJson, experimentComputation, experimentConditions, isInteractiveExperiment } from './src/experiment.mjs'
import { compareExperimentTraces, comparisonLabel, comparisonTraceSample } from './src/experiment-trace-comparison.mjs'
import { InputError, titleOf } from './src/project.mjs'
import { nextAdjacentPosition } from './src/workspace-view.mjs'

const compareIds = (a, b) => a < b ? -1 : a > b ? 1 : 0
const sortById = (a, b) => compareIds(a.id, b.id)
const nodesOf = project => project?.nodes ?? []
const objectTitle = node => titleOf(node).slice(0, 160)
const eventPreviewSize = 16
const projectIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/

function digest(value) {
  return createHash('sha256').update(canonicalExperimentJson(value)).digest('hex')
}

function aliasesOf(project) {
  return new Map(nodesOf(project).filter(node => node.sourceId).map(node => [node.id, node.sourceId]))
}

function catalog(project, inheritedAliases, allowed) {
  const nodes = new Map(nodesOf(project).map(node => [node.id, node]))
  const experiments = new Map()
  const runs = new Map()
  for (const node of nodes.values()) {
    if (node.sourceId) continue
    if (node.experiment && (!allowed || allowed.has(node.id))) experiments.set(node.id, node)
    const archive = node.experimentRun
    if (!archive?.definition) continue
    const timestamp = Date.parse(archive.recordedAt)
    if (!Number.isFinite(timestamp)) continue
    const source = node.sources?.find(item => item.id === 'experiment')
    if (!source?.objectId) continue
    const sourceNode = nodes.get(source.objectId)
    const id = sourceNode?.sourceId ?? sourceNode?.id ?? inheritedAliases.get(source.objectId) ?? source.objectId
    if (allowed && !allowed.has(id)) continue
    const records = runs.get(id) ?? []
    if (!runs.has(id)) runs.set(id, records)
    records.push({ node, archive, source, timestamp })
  }
  return { experiments, runs }
}

function outputSummary(definition, series) {
  return definition.outputs.flatMap(({ id, label, unit }) => {
    const value = series.find(trace => trace.id === id)?.values.at(-1)
    if (!Number.isFinite(value) && !(Array.isArray(value) && value.every(Number.isFinite))) return []
    return [{ id, label, ...(unit === undefined ? {} : { unit }), value }]
  })
}

function summarize({ node, archive }, baseline) {
  const { version: sourceVersion, recordedAt, definition, inputs, series } = archive
  const interactive = isInteractiveExperiment(archive)
  const mode = interactive ? 'interactive' : 'timed'
  const parameters = definition.parameters.map(({ id, label, default: initial }) => ({
    id, label, initial: interactive ? initial : inputs[id], value: inputs[id],
  }))
  const seed = parameters.find(parameter => parameter.id === 'seed')?.value
  const events = interactive ? archive.events : []
  const eventCount = events.length
  const eventsOmitted = Math.max(0, eventCount - eventPreviewSize)
  const preview = events.flatMap((event, index) => {
    if (eventsOmitted && index >= eventPreviewSize / 2 && index < eventCount - eventPreviewSize / 2) return []
    return [{ index: index + 1, ...event }]
  })
  return {
    id: node.id,
    title: objectTitle(node),
    recordedAt,
    sourceVersion,
    definitionDigest: digest(definition),
    logicDigest: digest(experimentComputation(definition)),
    inputDigest: digest(experimentConditions(archive)),
    mode,
    ...(interactive ? { eventCount, events: preview, eventsOmitted } : { steps: definition.steps }),
    parameters,
    ...(seed === undefined ? {} : { seed }),
    outputs: outputSummary(definition, series),
    inBase: baseline !== undefined && isDeepStrictEqual(baseline, archive),
  }
}

function sideFor({ experiments, runs }, id, baseline, runOffset, runLimit) {
  const definition = experiments.get(id)?.experiment
  const records = runs.get(id) ?? []
  records.sort((a, b) => b.timestamp - a.timestamp || sortById(a.node, b.node))
  return {
    exists: Boolean(definition),
    ...(definition ? { currentDefinitionDigest: digest(definition), currentLogicDigest: digest(experimentComputation(definition)) } : {}),
    runCount: records.length,
    runOffset,
    runs: records.slice(runOffset, runOffset + runLimit).map(record => summarize(record, baseline.get(record.node.id))),
  }
}

function pageArgument(name, value, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new InputError(minimum === 0 ? `${name} 须为非负安全整数。` : `${name} 须为 ${minimum} 至 ${maximum} 的整数。`)
  }
}

function branchCatalogs(branch, branchBase, originalBase, experimentAdoptions) {
  const inheritedAliases = aliasesOf(originalBase)
  const base = catalog(branchBase, inheritedAliases)
  const sharedIds = new Set([...base.experiments.keys(), ...base.runs.keys(), ...experimentAdoptions])
  for (const [id, sourceId] of aliasesOf(branchBase)) inheritedAliases.set(id, sourceId)
  return { inheritedAliases, base, sharedIds, candidate: catalog(branch, inheritedAliases) }
}

export function compareBranchExperiments(original, branch, branchBase, {
  offset = 0, limit = 12, experimentId, runOffset = 0, runLimit = 6, originalBase, experimentAdoptions = [],
} = {}) {
  pageArgument('offset', offset, 0)
  pageArgument('limit', limit, 1, 24)
  pageArgument('runOffset', runOffset, 0)
  pageArgument('runLimit', runLimit, 1, 6)
  if (experimentId !== undefined && (typeof experimentId !== 'string' || !projectIdPattern.test(experimentId))) {
    throw new InputError('实验 ID 格式无效。')
  }
  const { inheritedAliases, base, sharedIds, candidate } = branchCatalogs(branch, branchBase, originalBase, experimentAdoptions)
  const ids = new Set([...sharedIds, ...candidate.experiments.keys(), ...candidate.runs.keys()])
  const selected = experimentId === undefined ? [...ids].sort(compareIds) : ids.has(experimentId) ? [experimentId] : []
  const visible = selected.slice(offset, offset + limit)
  const origin = catalog(original, inheritedAliases, new Set(visible.filter(id => sharedIds.has(id))))

  const experiments = visible.map(id => {
    const baseRecords = base.runs.get(id) ?? []
    const baseline = new Map(baseRecords.map(({ node, archive }) => [node.id, archive]))
    const originalSide = sideFor(origin, id, baseline, runOffset, runLimit)
    const branchSide = sideFor(candidate, id, baseline, runOffset, runLimit)
    const experiment = candidate.experiments.get(id) ?? origin.experiments.get(id) ?? base.experiments.get(id)
    const captured = candidate.runs.get(id)?.[0] ?? baseRecords[0] ?? origin.runs.get(id)?.[0]
    const title = experiment ? objectTitle(experiment) : captured?.source.label ?? id
    const nextRunOffset = runOffset + runLimit
    return {
      id, title, shared: sharedIds.has(id), original: originalSide, branch: branchSide,
      nextRunOffset: nextRunOffset < Math.max(originalSide.runCount, branchSide.runCount) ? nextRunOffset : null,
    }
  })
  return {
    experimentCount: selected.length,
    experimentOffset: offset,
    nextExperimentOffset: offset + limit < selected.length ? offset + limit : null,
    experiments,
  }
}

function evidenceSource(id, label, project, record) {
  return { id, label, experimentReference: { projectId: project.id, revision: project.revision,
    evidenceId: record.node.id, recordedAt: record.archive.recordedAt } }
}

const markdownLabel = value => value.replace(/\s+/g, ' ').replace(/[\\`*_<>\[\]{}$|]/g, '\\$&')

function differenceDetails(reference, current) {
  if (!Array.isArray(reference)) return `原项目 ${reference}，研究分支 ${current}`
  const index = reference.findIndex((value, component) => value !== current[component])
  return `第 ${index + 1} 个分量，原项目 ${reference[index]}，研究分支 ${current[index]}`
}

function comparisonEvidenceText(title, reference, current) {
  const text = [`分支实验对照 · ${markdownLabel(title)}`, '比较 [@comparison-original-run] 与 [@comparison-branch-run]。']
  const sameLogic = digest(experimentComputation(reference.definition)) === digest(experimentComputation(current.definition))
  const comparison = compareExperimentTraces(reference, current)
  if (!comparison) return [...text, '两次运行的运行条件及采样方式不同，可分别查看原记录。'].join('\n\n')

  const { sameConditions, mode, sharedSamples, samples, firstDifferentEvent, firstDifference, comparableIds } = comparison
  const conditions = sameConditions ? '运行条件相同' : '运行条件不同'
  text.push(`${sameLogic ? '模型实现相同' : '模型实现不同'}。${conditions}。两侧共有 ${sharedSamples} 个样本序号。`)
  if (sharedSamples !== samples) text.push('两侧的记录长度不同，仅对照共有的样本序号。')
  if (firstDifferentEvent !== null) text.push(`首个不同的事件为第 ${firstDifferentEvent} 次交互。`)
  if (!comparableIds.size) text.push('两条记录没有 ID、单位和结构一致的输出。')
  else if (!firstDifference) text.push('共有样本的可比输出相同。')
  else {
    const { index, ids } = firstDifference
    const { left, right } = comparisonTraceSample(comparison, index)
    const heading = `首个可比输出差异出现在${mode === 'timed' ? '步数' : '交互序号'} ${index}。`
    const details = ids.map(id => {
      const original = left.find(output => output.id === id)
      const branch = right.find(output => output.id === id)
      const label = markdownLabel(comparisonLabel(id, original, branch))
      const unit = original.unit ? `（${markdownLabel(original.unit)}）` : ''
      return `- ${label}${unit} · ${differenceDetails(original.value, branch.value)}`
    })
    text.push([heading, '', ...details].join('\n'))
    if (index < sharedSamples - 1 && !comparisonTraceSample(comparison, sharedSamples - 1).changed.size) {
      text.push('最后一个共有样本的可比输出相同。')
    }
  }
  return text.join('\n\n')
}

export function branchExperimentEvidencePatch(original, branch, branchBase, selection, { scope, originalBase, experimentAdoptions }) {
  const { id, experimentId, originalEvidenceId, branchEvidenceId } = selection
  if ([id, experimentId, originalEvidenceId, branchEvidenceId].some(value => typeof value !== 'string' || !projectIdPattern.test(value)) ||
      Object.keys(selection).some(key => !['id', 'experimentId', 'originalRevision', 'originalEvidenceId', 'branchEvidenceId'].includes(key))) {
    throw new InputError('请提供两侧选中的运行记录、实验 ID 和新证据 ID。')
  }
  const { inheritedAliases, base, sharedIds, candidate } = branchCatalogs(branch, branchBase, originalBase, experimentAdoptions)
  const origin = catalog(original, inheritedAliases, new Set([experimentId]))
  const reference = origin.runs.get(experimentId)?.find(record => record.node.id === originalEvidenceId)
  const current = candidate.runs.get(experimentId)?.find(record => record.node.id === branchEvidenceId)
  if (!sharedIds.has(experimentId) || !reference || !current) throw new InputError('找不到属于同一研究实验的选中记录。')
  const visible = branch.nodes.filter(node => node.parentId === scope)
  const visibleIds = new Set(visible.map(node => node.id))
  const siblings = branch.positions.filter(position => visibleIds.has(position.id))
  const model = visible.find(node => node.id === experimentId || node.sourceId === experimentId)
  const anchor = siblings.find(position => position.id === model?.id) ?? siblings.find(position => position.id === branchEvidenceId)
  const w = 336, h = 204
  const { x, y } = nextAdjacentPosition(siblings, anchor, { width: w, height: h, gap: 70 })
  const experiment = candidate.experiments.get(experimentId) ?? origin.experiments.get(experimentId) ?? base.experiments.get(experimentId)
  const title = experiment ? objectTitle(experiment).toWellFormed() : current.source.label
  return { nodes: [{ id, parentId: scope, kind: 'evidence', format: 'markdown',
    text: comparisonEvidenceText(title, reference.archive, current.archive),
    sources: [evidenceSource('comparison-original-run', '原项目运行记录', original, reference),
      evidenceSource('comparison-branch-run', '研究分支运行记录', branch, current)] }], positions: [{ id, x, y, w, h }] }
}
