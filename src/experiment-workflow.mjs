import { portsOf } from './editor-model.mjs'
import { boundedExperimentParameter, canonicalExperimentJson, ExperimentError, experimentComputation, experimentConditions, experimentEventParameters,
  experimentEvidenceText, isInteractiveExperiment, runExperiment } from './experiment.mjs'
import { comparableSweepMetrics, sweepEvidenceSources, sweptParameter, sweepResults } from './experiment-sweep-conditions.mjs'
import { saveSweepEvidence } from './experiment-sweep.mjs'
import { questionAssessment } from './project-semantics.mjs'
import { defaultPlacement, titleOf } from './project.mjs'
import { linkQuestionEvidence } from './research-actions.mjs'
import { nextAdjacentPosition } from './workspace-view.mjs'

export const isExperimentFileName = name => /\.experiment\.json$/i.test(name)

export function experimentNodeDraft(definition, fileName) {
  const fileTitle = fileName?.replace(/(?:\.experiment)?\.json$/i, '').replace(/\s+/g, ' ').trim()
  const title = definition.presentation?.name?.replace(/\s+/g, ' ').trim() || fileTitle || (fileName ? '导入实验' : '新建实验')
  return { size: { w: 370, h: 470 }, data: { kind: 'experiment', format: 'markdown', experiment: definition },
    text: title.slice(0, 160).toWellFormed() }
}

export function newExperimentPatch(world, { id, projectId, scope, point }, definition) {
  if (projectId !== world.id || (scope !== null && !world.nodes.some(node => node.id === scope))) {
    throw new ExperimentError('实验草稿所在的画布已切换或删除。')
  }
  const { size, data, text } = experimentNodeDraft(definition)
  return {
    nodes: [{ id, parentId: scope, ...data, text }],
    positions: [{ id, x: point.x - size.w / 2, y: point.y - size.h / 2, ...size }],
  }
}

export function experimentRerunInput(archive, definition) {
  const interactive = isInteractiveExperiment(archive)
  if (interactive !== isInteractiveExperiment(definition)) {
    throw new ExperimentError('候选实验的运行方式已改变，无法使用原记录的运行条件。')
  }
  const parameters = new Map(definition.parameters.map(parameter => [parameter.id, parameter]))
  const original = archive.definition.parameters
  if (parameters.size !== original.length || original.some(({ id }) => !parameters.has(id))) {
    throw new ExperimentError('候选实验的参数 ID 集合已改变，无法使用原记录的运行条件。')
  }
  if (interactive) {
    const changedDefault = original.find(parameter => parameter.default !== parameters.get(parameter.id).default)
    if (changedDefault) {
      throw new ExperimentError(`候选实验参数 ${changedDefault.id} 的初始值已改变，无法重现相同的初始条件。`)
    }
    const actions = new Set(definition.actions.map(({ id }) => id))
    const removedAction = archive.events.find(({ type, id }) => type === 'action' && !actions.has(id))
    if (removedAction) throw new ExperimentError(`候选实验缺少原记录使用的动作 ${removedAction.id}。`)
  } else if (archive.definition.steps !== definition.steps) {
    throw new ExperimentError('候选实验的运行步数已改变，无法按相同的步数运行。')
  }
  return interactive ? archive.events : archive.inputs
}

export function rerunExperiment(archive, definition) {
  const input = experimentRerunInput(archive, definition)
  return { input, ...runExperiment(definition, input) }
}

export function experimentEvidenceDraft(node, placement, run, reference) {
  const title = titleOf(node).slice(0, 160)
  const sources = [{ id: 'experiment', label: title, objectId: node.sourceId ?? node.id }]
  if (reference?.objectId) {
    sources.push({ id: 'reference-run', label: '复验依据', objectId: reference.objectId,
      excerpt: `原记录时间 ${reference.recordedAt}` })
  } else if (reference) {
    const { projectId, projectTitle, revision, evidenceId, recordedAt } = reference
    sources.push({ id: 'reference-run', label: '原项目运行记录',
      experimentReference: { projectId, revision, evidenceId, recordedAt },
      excerpt: `${projectTitle}（${projectId}，r${revision}）\n证据对象 ${evidenceId}\n记录时间 ${recordedAt}` })
  }
  const fromPort = portsOf(node).find(port => port.direction === 'out')?.id
  return {
    position: { x: placement.x + placement.w + 70, y: placement.y, w: 320, h: 180 },
    data: { kind: 'evidence', format: 'markdown', experimentRun: run, sources },
    text: experimentEvidenceText(title, run) + (reference ? '\n\n运行条件取自 [@reference-run]。' : ''),
    relation: fromPort ? { label: '实验结果', fromPort } : null,
  }
}

export async function readExperimentArchive({ projectId, revision, evidenceId, recordedAt }, {
  request = globalThis.fetch, signal,
} = {}) {
  const snapshot = await readExperimentRevision({ projectId, revision }, { request, signal })
  return archiveInRevision(new Map(snapshot.nodes?.map(node => [node.id, node])), { evidenceId, recordedAt })
}

async function readExperimentRevision({ projectId, revision }, { request = globalThis.fetch, signal }) {
  const query = new URLSearchParams({ projectId })
  const response = await request(`/api/project/history/${revision}?${query}`, { signal })
  if (!response.ok) throw new ExperimentError('原项目的这个历史版本无法读取。')
  const snapshot = await response.json()
  if (snapshot.id !== projectId || snapshot.revision !== revision) throw new ExperimentError('读取的实验版本与证据引用不一致。')
  return snapshot
}

function archiveInRevision(nodes, { evidenceId, recordedAt }) {
  const archive = nodes.get(evidenceId)?.experimentRun
  if (!archive || (recordedAt !== undefined && archive.recordedAt !== recordedAt)) {
    throw new ExperimentError('在引用的版本中找不到这条原始运行记录。')
  }
  return archive
}

export function rerunEvidencePatch(world, branch, experimentId, run, reference) {
  if (world.id !== branch.id || world.revision !== branch.revision) {
    throw new ExperimentError('研究分支版本已变化，请重新对比后运行。')
  }
  const experiment = world.nodes.find(node => node.id === experimentId)
  if (!experiment?.experiment) throw new ExperimentError('找不到候选实验，请重新对比。')
  return experimentEvidencePatch(world, experiment, run, reference)
}

export async function saveBranchExperimentComparison(session, comparison, { experimentId, originalEvidenceId, branchEvidenceId }) {
  const id = crypto.randomUUID()
  await session.mutateCanvas(world => {
    if (world.id !== comparison.branch.id || world.revision !== comparison.branchRevision) {
      throw new ExperimentError('研究分支版本已变化，请重新对比后记录证据。')
    }
    return { branchExperimentComparison: { id, experimentId, originalRevision: comparison.original.revision,
      originalEvidenceId, branchEvidenceId } }
  })
  return id
}

function canonicalNode(nodes, id) {
  const node = nodes.get(id)
  return node?.sourceId ? nodes.get(node.sourceId) : node
}

export function experimentDefinitionPatch(world, appearanceId, experimentId, expected, definition) {
  const experiment = canonicalNode(new Map(world.nodes.map(node => [node.id, node])), appearanceId)
  if (!experiment?.experiment || experiment.id !== experimentId) {
    throw new ExperimentError('画布上已找不到原实验。')
  }
  if (canonicalExperimentJson(experiment.experiment) !== expected) {
    throw new ExperimentError('实验定义已更新。请核对最新定义后再保存。')
  }
  if (canonicalExperimentJson(definition) === expected) return null
  return { nodes: [{ id: experiment.id, experiment: definition }] }
}

export function experimentFromArchivePatch(world, { appearanceId, evidenceId, scope, archive, definition }) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const appearance = nodes.get(appearanceId)
  const evidence = canonicalNode(nodes, appearanceId)
  if (!evidence?.experimentRun || evidence.id !== evidenceId || (appearance.parentId ?? null) !== scope ||
    !sameValue(evidence.experimentRun, archive)) {
    throw new ExperimentError('原运行记录或所在空间已变化，请重新打开实验草稿。')
  }
  const { text, size, data } = experimentNodeDraft(definition, titleOf(evidence))
  const caption = `${text.slice(0, 150).toWellFormed()}（实验副本）`
  const anchor = world.positions.find(position => position.id === appearanceId)
  const siblings = world.positions.filter(position => (nodes.get(position.id)?.parentId ?? null) === scope)
  const position = nextAdjacentPosition(siblings, anchor, { width: size.w, height: size.h, gap: 64 })
  const id = crypto.randomUUID()
  return {
    nodes: [{ id, parentId: scope, ...data, text: `${caption}\n\n基于 [@archived-run] 中的实验定义。`,
      sources: [{ id: 'archived-run', label: titleOf(evidence).slice(0, 160).toWellFormed(), objectId: evidence.id,
        excerpt: `原记录时间 ${archive.recordedAt}` }] }],
    positions: [{ id, ...size, ...position }],
  }
}

export function experimentRerunBasis(projectId, nodes, evidenceId) {
  const evidence = canonicalNode(nodes, evidenceId)
  if (!evidence?.experimentRun) return null
  const source = evidence.sources?.find(item => item.id === 'experiment')
  const experiment = canonicalNode(nodes, source?.objectId)
  return { projectId, evidenceId: evidence.id, experimentId: experiment?.id,
    archive: evidence.experimentRun, definition: experiment?.experiment }
}

function evidenceTarget(node) {
  return { title: titleOf(node), text: node.text, status: node.semantic?.status,
    verification: node.semantic?.verification, revalidateWhen: node.semantic?.revalidateWhen }
}

function questionSweepBasis(projectId, nodes, evidenceId) {
  const evidence = canonicalNode(nodes, evidenceId)
  const [baseline, ...trials] = sweepEvidenceSources(evidence) ?? []
  if (!baseline) return null
  const references = trials.map(({ experimentReference }) => experimentReference)
  return { projectId, evidenceId: evidence.id, sweep: { baselineId: baseline.objectId,
    settings: baseline.experimentSweep, references, recordedAt: references.map(reference => reference.recordedAt).sort().at(-1) } }
}

export function questionExperimentRuns(world, questionId, { includeSweeps = false } = {}) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const node = canonicalNode(nodes, questionId)
  if (node?.kind !== 'question') return []
  const question = evidenceTarget(node)
  const { support, counterevidence } = questionAssessment(world, node.id)
  const runs = new Map()
  for (const { sourceId, targetId, meaning } of [...support, ...counterevidence]) {
    if (!runs.has(sourceId)) {
      const basis = experimentRerunBasis(world.id, nodes, sourceId) ??
        (includeSweeps ? questionSweepBasis(world.id, nodes, sourceId) : null)
      if (!basis) continue
      runs.set(sourceId, { ...basis, title: titleOf(nodes.get(sourceId)), questionId: node.id, question, questionLinks: [] })
    }
    const { questionLinks } = runs.get(sourceId)
    if (questionLinks.some(link => link.targetId === targetId && link.meaning === meaning)) continue
    questionLinks.push({ targetId, meaning, title: titleOf(nodes.get(targetId)) })
  }
  for (const run of runs.values()) {
    const { questionLinks } = run
    questionLinks.sort((left, right) => left.targetId.localeCompare(right.targetId) || left.meaning.localeCompare(right.meaning))
    const candidateIds = new Set(questionLinks.map(link => link.targetId))
    candidateIds.delete(node.id)
    run.questionTargets = [...candidateIds].map(id => ({ id, ...evidenceTarget(nodes.get(id)) }))
  }
  const recordedAt = row => row.archive?.recordedAt ?? row.sweep.recordedAt
  return [...runs.values()].sort((left, right) => recordedAt(right).localeCompare(recordedAt(left))
    || left.evidenceId.localeCompare(right.evidenceId))
}

export function questionExperimentRerunBasis(world, questionId, evidenceId) {
  const canonicalId = world.nodes.find(node => node.id === evidenceId)?.sourceId ?? evidenceId
  return questionExperimentRuns(world, questionId).find(row => row.evidenceId === canonicalId) ?? null
}

function sameValue(left, right) {
  return left === right || canonicalExperimentJson(left) === canonicalExperimentJson(right)
}

function sameQuestionBasis(left, right) {
  return Boolean(left && right && left.projectId === right.projectId && left.evidenceId === right.evidenceId &&
    left.questionId === right.questionId && sameValue(left.question, right.question) &&
    sameValue(left.questionLinks, right.questionLinks) && sameValue(left.questionTargets, right.questionTargets))
}

export function sameExperimentRerunBasis(left, right) {
  return Boolean(left?.definition && right?.definition && sameQuestionBasis(left, right) &&
    left.experimentId === right.experimentId && sameValue(left.archive, right.archive) && sameValue(left.definition, right.definition))
}

export function sameQuestionSweepBasis(left, right) {
  return Boolean(left?.sweep && right?.sweep && sameQuestionBasis(left, right) && sameValue(left.sweep, right.sweep))
}

export async function readQuestionSweepArchives(basis, options = {}) {
  const source = basis.sweep.references[0]
  if (source.projectId !== basis.projectId) throw new ExperimentError('请在扫描证据的原项目中使用现有模型复验。')
  const snapshot = await readExperimentRevision(source, options)
  return resolveQuestionSweepArchives(basis, snapshot)
}

export function resolveQuestionSweepArchives(basis, snapshot, nodes = new Map(snapshot?.nodes?.map(node => [node.id, node]))) {
  const { references, settings } = basis.sweep
  if (snapshot?.id !== basis.projectId || !references.every(reference =>
    reference.projectId === snapshot.id && reference.revision === snapshot.revision)) {
    throw new ExperimentError('读取的实验版本与证据引用不一致。')
  }
  const archives = references.map(reference => archiveInRevision(nodes, reference))
  const origins = references.map(({ evidenceId }) => {
    const model = nodes.get(evidenceId)?.sources?.find(item => item.id === 'experiment')
    return canonicalNode(nodes, model?.objectId)
  })
  const historicalModel = origins[0]
  if (!historicalModel?.experiment || !origins.every(node => node?.id === historicalModel.id)) {
    throw new ExperimentError('各轮存档未指向同一个可辨认的原实验。')
  }
  const parameter = sweptParameter(archives)
  const metrics = parameter && comparableSweepMetrics(archives, archives[0].definition, settings?.sampleIndex)
  if (!parameter || !metrics.length || (settings && (settings.parameterId !== parameter.id ||
    !metrics.some(metric => metric.id === settings.outputId)))) {
    throw new ExperimentError('各轮存档与保存的扫描参数或指标不一致。')
  }
  return { archives, experimentId: historicalModel.id, parameter }
}

export function planQuestionSweepRerun(basis, { archives, parameter, definition }) {
  if (!definition) throw new ExperimentError('当前项目中找不到可复验的原实验。')
  const current = definition.parameters.find(({ id }) => id === parameter.id)
  if (!current) throw new ExperimentError('当前实验已移除原有扫描参数。')
  const scalar = new Set(experimentComputation(definition).outputs.filter(output => output.length === undefined).map(({ id }) => id))
  const sampleIndex = basis.sweep.settings?.sampleIndex
  const metrics = comparableSweepMetrics(archives, definition, sampleIndex)
    .filter(({ id }) => scalar.has(id) && (!basis.sweep.settings || id === basis.sweep.settings.outputId))
  if (!metrics.length) throw new ExperimentError('当前实验缺少相同单位的原数值指标。')
  const treatments = archives.map(archive => {
    const value = boundedExperimentParameter(current, archive.inputs[parameter.id])
    const interactive = isInteractiveExperiment(definition)
    const model = interactive ? { ...definition, parameters: definition.parameters.map(item =>
      item.id === parameter.id ? { ...item, default: value } : item) } : definition
    const input = experimentRerunInput(archive, model)
    const settings = interactive ? input.flatMap(experimentEventParameters) : Object.entries(input)
    for (const [id, setting] of settings) boundedExperimentParameter(definition.parameters.find(item => item.id === id), setting)
    return { value, definition: model, input }
  })
  return { parameter: current, metrics, treatments, sampleIndex }
}

function questionRerunLink(current, disposition, targetId, nodes) {
  if (current.questionId && !['record', 'supports', 'contradicts'].includes(disposition)) {
    throw new ExperimentError('请选择如何保存这次复验结果。')
  }
  const target = canonicalNode(nodes, targetId)
  if (targetId !== undefined && (!target || !current.questionId || disposition === 'record' ||
    (target.id !== current.questionId && !current.questionTargets.some(candidate => candidate.id === target.id)))) {
    throw new ExperimentError('请选择当前问题或原记录关联的候选解释。')
  }
  return current.questionId && disposition !== 'record'
    ? { id: current.questionId, meaning: disposition, targetId: target?.id } : null
}

export function revalidatedExperimentEvidencePatch(world, expected, run, disposition, targetId) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const current = expected.questionId ? questionExperimentRerunBasis(world, expected.questionId, expected.evidenceId)
    : experimentRerunBasis(world.id, nodes, expected.evidenceId)
  if (!sameExperimentRerunBasis(expected, current)) {
    throw new ExperimentError(expected.questionId ? '原记录、实验定义或研究问题的依据已变化，请重新复验。'
      : '原记录或实验定义已变化，请重新复验。')
  }
  if (!sameValue(current.definition, run.definition) || !sameValue(experimentConditions(current.archive), experimentConditions(run))) {
    throw new ExperimentError('结果的实验定义或运行条件与这次复验不一致。')
  }
  const link = questionRerunLink(current, disposition, targetId, nodes)
  const patch = experimentEvidencePatch(world, nodes.get(current.experimentId), run,
    { objectId: current.evidenceId, recordedAt: current.archive.recordedAt })
  return link ? attachExperimentEvidenceToQuestion(world, patch, link) : patch
}

export function revalidatedExperimentSweepPatch(world, expected, { archives, experimentId, definition, outputId, runs }, disposition, targetId) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const current = questionExperimentRuns(world, expected.questionId, { includeSweeps: true })
    .find(row => row.evidenceId === expected.evidenceId)
  const model = nodes.get(experimentId)
  if (!sameQuestionSweepBasis(expected, current) || !model?.experiment || !sameValue(model.experiment, definition)) {
    throw new ExperimentError('原扫描、当前实验或研究问题的依据已变化，请重新复验。')
  }
  const { references } = current.sweep
  const archiveParameter = sweptParameter(archives)
  if (!archiveParameter || archives.length !== references.length || !archives.every((run, index) => run.recordedAt === references[index].recordedAt) ||
      (current.sweep.settings && archiveParameter.id !== current.sweep.settings.parameterId)) {
    throw new ExperimentError('原扫描存档与所选证据不一致。')
  }
  const { parameter, metrics, treatments, sampleIndex } = planQuestionSweepRerun(current, { archives, parameter: archiveParameter, definition })
  const metric = metrics.find(m => m.id === outputId)
  if (!metric || runs.length !== archives.length || !sweepResults(outputId, runs, sampleIndex).every(Number.isFinite) ||
    !runs.every((run, index) => sameValue(run.definition, treatments[index].definition) &&
      sameValue(experimentConditions(archives[index]), experimentConditions(run)))) {
    throw new ExperimentError('复验结果与原扫描的指标或完整条件不一致。')
  }
  const link = questionRerunLink(current, disposition, targetId, nodes)
  const patch = saveSweepEvidence(world, { parameter, metric, treatments, runs, sampleIndex, scope: model.parentId ?? null, anchorId: model.id,
    title: `扫描复验 · ${titleOf(nodes.get(current.evidenceId)).slice(0, 120).toWellFormed()}`,
    model: { objectId: model.id, label: titleOf(model).slice(0, 160).toWellFormed() },
    source: { id: 'sweep-baseline', label: '原扫描证据', objectId: current.evidenceId },
    references: references.map((reference, index) => ({ id: 'reference-run', label: `原扫描的第 ${index + 1} 轮`, experimentReference: reference })) })
  return link ? attachExperimentEvidenceToQuestion(world, patch, link) : patch
}

export function experimentEvidencePatch(world, experiment, run, reference) {
  const experimentId = experiment.id
  const placement = world.positions.find(position => position.id === experimentId) ?? defaultPlacement
  const { position, data, text, relation } = experimentEvidenceDraft(experiment, placement, run, reference)
  const id = crypto.randomUUID()
  return {
    nodes: [{ id, parentId: experiment.parentId, ...data, text }],
    positions: [{ id, ...position }],
    ...(relation && { relations: [{ id: crypto.randomUUID(), from: experimentId, to: id, ...relation }] }),
  }
}

export function attachExperimentEvidenceToQuestion(world, patch, { id, meaning, targetId }) {
  const context = { ...world, nodes: [...world.nodes, ...patch.nodes] }
  const link = linkQuestionEvidence(context, patch.nodes[0].id, id, meaning, targetId)
  return { ...patch, relations: [...(patch.relations ?? []), ...link.relations] }
}
