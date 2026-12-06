import { isDeepStrictEqual } from 'node:util'
import { archiveExperimentResult, ExperimentError, experimentFileLimit, isInteractiveExperiment, runExperiment } from './src/experiment.mjs'
import { attachExperimentEvidenceToQuestion, experimentEvidencePatch, experimentRerunBasis, questionExperimentRerunBasis,
  revalidatedExperimentEvidencePatch, rerunExperiment } from './src/experiment-workflow.mjs'
import { createSweepRecorder, experimentSweepLimit, experimentSweepPatch, planExperimentSweep, sweepResults } from './src/experiment-sweep.mjs'
import { validSweepSample } from './src/experiment-sweep-conditions.mjs'
import { InputError, resolveObject, titleOf } from './src/project.mjs'

function requireValue(condition, message) {
  if (!condition) throw new InputError(message)
}

export function validateExperimentRequest(request, recording = false) {
  const keys = ['revision', 'nodeId', 'inputs', 'events', 'referenceEvidenceId', 'sweep',
    ...(recording ? ['question'] : ['definition', 'projectId', 'offset', 'limit'])]
  requireValue(request && typeof request === 'object' && !Array.isArray(request) &&
      Object.keys(request).every(key => keys.includes(key)) && Number.isSafeInteger(request.revision) && request.revision >= 0,
    '运行实验须指定当前项目版本并提供有效参数。')
  const draft = request.definition !== undefined
  requireValue(draft ? request.nodeId === undefined && request.definition &&
    typeof request.definition === 'object' && !Array.isArray(request.definition) : typeof request.nodeId === 'string',
  recording ? '保存实验证据须指定已保存的实验节点。' : '请选择已保存的实验节点，或提供一份独立实验定义。')
  if (request.referenceEvidenceId !== undefined) {
    requireValue(!draft && typeof request.referenceEvidenceId === 'string' && request.referenceEvidenceId.length > 0 &&
      request.inputs === undefined && request.events === undefined, '请从原记录复验，或单独提供参数与操作。')
  }
  if (request.sweep !== undefined) {
    const { sweep } = request
    requireValue(request.referenceEvidenceId !== undefined && request.offset === undefined && request.limit === undefined &&
      sweep && typeof sweep === 'object' && !Array.isArray(sweep) &&
      Object.keys(sweep).every(key => ['parameterId', 'outputId', 'values', 'sampleIndex'].includes(key)) &&
      typeof sweep.parameterId === 'string' && typeof sweep.outputId === 'string' && validSweepSample(sweep.sampleIndex) &&
      Array.isArray(sweep.values) && sweep.values.length >= 2 && sweep.values.length <= experimentSweepLimit &&
      sweep.values.every(Number.isFinite), '参数扫描需要基线运行记录、参数、指标和 2 至 6 个数值。')
  }
  if (request.question !== undefined) {
    const { question } = request
    requireValue(question && typeof question === 'object' && !Array.isArray(question) &&
      Object.keys(question).every(key => ['id', 'meaning', 'targetId'].includes(key)) && typeof question.id === 'string' &&
      ['supports', 'contradicts'].includes(question.meaning), '关联研究问题须指定对象 ID 及支持或反驳。')
    if (question.targetId !== undefined) requireValue(typeof question.targetId === 'string' && question.targetId.length > 0 &&
      request.referenceEvidenceId !== undefined, '指定复验关联对象须同时提供原运行记录。')
  }
}

function executeSweep(world, { nodeId, referenceEvidenceId, sweep }, prepare) {
  const nodes = new Map(world.nodes.map(item => [item.id, item]))
  const node = experimentNode(nodes, nodeId, 'experiment')
  const basis = experimentRerunBasis(world.id, nodes, referenceEvidenceId)
  requireValue(basis?.experimentId && basis.experimentId === (node.sourceId ?? node.id),
    '请选择当前实验已有的运行记录。')
  try {
    const { parameter, metric, treatments, sampleIndex } = planExperimentSweep(basis.archive, sweep)
    const { runs, record } = createSweepRecorder()
    for (const treatment of treatments) record(treatment, runExperiment(treatment.definition, treatment.input))
    const results = sweepResults(metric.id, runs, sampleIndex)
    requireValue(results.every(Number.isFinite), '部分运行未生成可比较的数值结果。')
    return prepare({ node, basis, runs, parameter, metric, sampleIndex, results })
  } catch (error) {
    if (error instanceof ExperimentError) throw new InputError(error.message)
    throw error
  }
}

function experimentNode(nodes, nodeId, field) {
  const node = resolveObject(nodes.get(nodeId), nodes)
  requireValue(node?.[field], field === 'experiment' ? '请选择当前项目中的实验节点。' : '请选择当前项目中已保存的实验证据。')
  return node
}

function executeDefinition(definition, { inputs, events }) {
  const interactive = isInteractiveExperiment(definition)
  requireValue(interactive ? inputs === undefined : events === undefined,
    interactive ? '交互组件使用 events 记录操作。' : '定步实验使用 inputs 指定参数。')
  const input = interactive ? events : inputs
  return { definition, input, result: runExperiment(definition, input) }
}

function execute(world, { nodeId, definition: draft, inputs, events, referenceEvidenceId }) {
  try {
    if (draft !== undefined) {
      let json
      try { json = JSON.stringify(draft) }
      catch { throw new InputError('实验草稿的 JSON 结构过深。') }
      requireValue(Buffer.byteLength(json) <= experimentFileLimit, '实验草稿不得超过 128 KiB。')
      return executeDefinition(draft, { inputs, events })
    }
    const nodes = new Map(world.nodes.map(item => [item.id, item]))
    const node = experimentNode(nodes, nodeId, 'experiment')
    const definition = node.experiment
    if (referenceEvidenceId !== undefined) {
      const basis = experimentRerunBasis(world.id, nodes, referenceEvidenceId)
      requireValue(basis?.experimentId && basis.experimentId === (node.sourceId ?? node.id),
        '请选择当前实验已有的运行记录。')
      const result = rerunExperiment(basis.archive, definition)
      return { node: nodes.get(basis.experimentId), definition, input: result.input, result,
        reference: { objectId: basis.evidenceId, recordedAt: basis.archive.recordedAt } }
    }
    return { node, ...executeDefinition(definition, { inputs, events }) }
  } catch (error) {
    if (error instanceof ExperimentError) throw new InputError(draft === undefined ? error.message : error.message.slice(0, 320).toWellFormed())
    throw error
  }
}

function experimentSamples(definition, series, events, { offset = 0, limit = 12 }) {
  requireValue(Number.isSafeInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit >= 1 && limit <= 30,
    'offset 须非负，limit 须为 1 至 30。')
  const total = series[0].values.length
  const items = []
  let available = 48_000
  for (let index = offset; index < total && items.length < limit; index++) {
    const sample = { index, ...(events?.[index - 1] && { event: events[index - 1] }),
      values: Object.fromEntries(series.map(output => [output.id, output.values[index]])) }
    available -= JSON.stringify(sample).length + 1
    if (available < 0) break
    items.push(sample)
  }
  const outputs = definition.outputs.map(({ id, label, unit }, index) => ({
    id, label, unit, final: series[index].values.at(-1),
  }))
  return { outputs, samples: { offset, limit, total, items, nextOffset: offset + items.length < total ? offset + items.length : null } }
}

export function readExperimentRun(world, args) {
  const nodes = new Map(world.nodes.map(item => [item.id, item]))
  const node = experimentNode(nodes, args.nodeId, 'experimentRun')
  const { definition, inputs, series, events, recordedAt } = node.experimentRun
  const reference = node.sources?.find(source => source.id === 'reference-run')
  return {
    nodeId: node.id, evidenceId: node.sourceId ?? node.id, scopeId: node.parentId, title: titleOf(node), recordedAt,
    experimentId: node.sources?.find(source => source.id === 'experiment')?.objectId,
    referenceEvidenceId: reference?.objectId ?? reference?.experimentReference?.evidenceId,
    version: definition.version, inputs, ...experimentSamples(definition, series, events, args),
  }
}

export function runProjectExperiment(world, args) {
  if (args.sweep) return executeSweep(world, args, ({ node, basis, runs, parameter, metric, sampleIndex, results }) => ({
    projectId: world.id, revision: world.revision, nodeId: node.id, experimentId: basis.experimentId,
    scopeId: node.parentId, title: titleOf(node), version: basis.archive.definition.version, referenceEvidenceId: basis.evidenceId,
    sweep: { parameter: { id: parameter.id, label: parameter.label }, output: { id: metric.id, label: metric.label, unit: metric.unit },
      ...(sampleIndex !== undefined && { sampleIndex }),
      trials: runs.map((run, index) => ({ value: run.inputs[parameter.id],
        ...(sampleIndex === undefined ? { final: results[index] } : { measured: results[index] }), sampleCount: run.series[0].values.length })) },
  }))
  const { node, definition, input, result, reference } = execute(world, args)
  return {
    projectId: world.id, revision: world.revision,
    ...(node ? { nodeId: node.id, experimentId: node.sourceId ?? node.id, scopeId: node.parentId, title: titleOf(node) }
      : { draft: true }),
    version: definition.version, inputs: result.inputs,
    ...(reference && { referenceEvidenceId: reference.objectId }),
    ...experimentSamples(definition, result.series, isInteractiveExperiment(definition) ? input : undefined, args),
  }
}

export function prepareExperimentEvidence(world, request) {
  if (request.sweep) return executeSweep(world, request, ({ basis, runs }) => {
    const patch = experimentSweepPatch(world, { appearanceId: request.referenceEvidenceId, evidenceId: basis.evidenceId,
      scope: world.nodes.find(node => node.id === request.referenceEvidenceId)?.parentId ?? null,
      archive: basis.archive, settings: request.sweep, runs })
    return { revision: world.revision, ...(request.question ? attachExperimentEvidenceToQuestion(world, patch, request.question) : patch) }
  })
  const { node, definition, input, result, reference } = execute(world, request)
  const run = archiveExperimentResult(definition, input, result)
  const question = request.question
  if (question?.targetId !== undefined) {
    const basis = questionExperimentRerunBasis(world, question.id, request.referenceEvidenceId)
    requireValue(basis?.experimentId === node.id, '请选择当前问题关联的原运行记录。')
    try {
      return { revision: world.revision, ...revalidatedExperimentEvidencePatch(world, basis, run, question.meaning, question.targetId) }
    } catch (error) {
      if (error instanceof ExperimentError) throw new InputError(error.message)
      throw error
    }
  }
  const patch = experimentEvidencePatch(world, node, run, reference)
  return { revision: world.revision, ...(question ? attachExperimentEvidenceToQuestion(world, patch, question) : patch) }
}

function experimentDefinition(definition) {
  if (!definition) return undefined
  const { version, presentation, parameters, actions, outputs } = definition
  return { version, name: presentation?.name, instructions: presentation?.instructions,
    parameters: parameters.map(({ id, label, default: initial }) => ({ id, label, default: initial })),
    actions: (actions ?? []).map(({ id, label }) => ({ id, label })),
    outputs: outputs.map(({ id, label, unit }) => ({ id, label, unit })), definition }
}

export function previewExperimentChanges(current, next, changedNodes) {
  const before = new Map(current.nodes.map(node => [node.id, node]))
  const after = new Map(next.nodes.map(node => [node.id, node]))
  const items = []
  let total = 0, available = 2_000_000
  for (const id of changedNodes) {
    const previous = before.get(id), updated = after.get(id)
    const from = previous?.experiment, to = updated?.experiment
    const oldRun = previous?.experimentRun, run = updated?.experimentRun
    if (isDeepStrictEqual(from, to) && isDeepStrictEqual(oldRun, run)) continue
    total += 1
    if (items.length >= 8) continue
    const node = updated ?? previous
    const archive = run ?? oldRun
    const item = {
      id, title: titleOf(node).slice(0, 160), scopeId: node.parentId,
      action: !previous || (!from && !oldRun) ? 'added' : !updated || (!to && !run) ? 'removed' : 'updated',
      before: experimentDefinition(from), after: experimentDefinition(to),
      ...(archive && !isDeepStrictEqual(oldRun, run) && {
        run: archive, sourceId: (run ? updated : previous).sources?.find(source => source.id === 'experiment')?.objectId,
      }),
    }
    const size = JSON.stringify(item).length
    if (size > available) continue
    items.push(item)
    available -= size
  }
  return { items, total }
}
