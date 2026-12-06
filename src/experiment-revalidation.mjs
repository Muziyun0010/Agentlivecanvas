import { canonicalExperimentJson, experimentComputation, experimentConditions, ExperimentError } from './experiment.mjs'
import { sweepEvidenceSources } from './experiment-sweep-conditions.mjs'
import { planQuestionSweepRerun, resolveQuestionSweepArchives } from './experiment-workflow.mjs'
import { semanticGraph } from './project-semantics.mjs'

const closedQuestions = new Set(['verified', 'resolved', 'rejected', 'deferred'])
const inactive = node => ['rejected', 'deferred'].includes(node?.semantic?.status)
const compareId = (left, right) => left < right ? -1 : left > right ? 1 : 0
const maxOpportunities = 24
const maxContextEvidence = 6

function group(index, key) {
  if (!index.has(key)) index.set(key, new Map())
  return index.get(key)
}

export function experimentRevalidation(world, { readHistorical } = {}) {
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const questions = new Map(world.nodes.filter(node => !node.sourceId && node.kind === 'question'
    && (!node.stable || node.semantic?.status) && !closedQuestions.has(node.semantic?.status))
    .map(node => [node.id, new Set([node.id])]))
  if (!questions.size) return []

  const { objects, links } = semanticGraph(world)
  const relevant = new Set(questions.keys())
  for (const { sourceId, targetId, meaning } of links) {
    if (meaning !== 'candidate' || !questions.has(targetId) || inactive(nodes.get(sourceId))) continue
    questions.get(targetId).add(sourceId)
    relevant.add(sourceId)
  }

  const evidenceLinks = links.filter(({ targetId, meaning }) =>
    relevant.has(targetId) && (meaning === 'supports' || meaning === 'contradicts'))
  const sweepSources = new Map()
  if (readHistorical) {
    for (const id of new Set(evidenceLinks.map(({ sourceId }) => sourceId))) {
      const node = nodes.get(id)
      const [baseline, ...trials] = sweepEvidenceSources(node) ?? []
      if (baseline && !inactive(node) && trials[0].experimentReference.projectId === world.id) {
        sweepSources.set(id, { settings: baseline.experimentSweep, references: trials.map(trial => trial.experimentReference) })
      }
    }
  }
  const analyzed = new Map()
  const definitions = new WeakMap()

  function computation(definition) {
    if (!definitions.has(definition)) {
      let identity
      try {
        identity = canonicalExperimentJson([experimentComputation(definition),
          Object.fromEntries(definition.outputs.map(({ id, unit }) => [id, unit]))])
      } catch (error) {
        if (!(error instanceof ExperimentError)) throw error
      }
      definitions.set(definition, identity)
    }
    return definitions.get(definition)
  }

  function analyzeRun(id) {
    const evidence = nodes.get(id)
    const run = evidence?.experimentRun
    if (!run?.definition || !['evidence', 'fact'].includes(evidence.kind) || inactive(evidence)) return null
    const recordedAt = Date.parse(run.recordedAt)
    if (!Number.isFinite(recordedAt)) return null
    const source = evidence.sources?.find(item => item.id === 'experiment')
    const experimentId = objects.get(source?.objectId)
    const definition = nodes.get(experimentId)?.experiment
    if (!definition || inactive(nodes.get(experimentId))) return null
    const current = computation(definition)
    const recorded = computation(run.definition)
    if (!current || !recorded) return null
    return { experimentId, recordedAt, matches: current === recorded, condition: canonicalExperimentJson(experimentConditions(run)) }
  }

  // In a pass, load each historical version once and discard its full snapshot
  // after processing its linked sweeps. Do not infer conditions from live trials.
  let historicalRevision, snapshot, snapshotNodes
  for (const [id, sweep] of [...sweepSources].sort(([, left], [, right]) =>
    left.references[0].revision - right.references[0].revision)) {
    const { revision } = sweep.references[0]
    if (historicalRevision !== revision) {
      historicalRevision = revision
      snapshot = readHistorical(revision)
      snapshotNodes = new Map(snapshot?.nodes?.map(node => [node.id, node]))
    }
    if (!snapshot) continue
    const basis = { projectId: world.id, sweep }
    try {
      const proof = resolveQuestionSweepArchives(basis, snapshot, snapshotNodes)
      const model = nodes.get(proof.experimentId)
      if (!model?.experiment || inactive(model)) continue
      const plan = planQuestionSweepRerun(basis, { ...proof, definition: model.experiment })
      if (plan.metrics.length !== 1) continue
      // Legacy summaries never recorded a metric ID. Only infer one when the
      // exact historical runs expose a single scalar metric with this schema.
      if (!sweep.settings && proof.archives[0].series.filter(series => Number.isFinite(series.values.at(-1))).length !== 1) continue
      const current = computation(model.experiment)
      const recorded = computation(proof.archives[0].definition)
      if (!current || !recorded) continue
      const conditions = proof.archives.map(run => canonicalExperimentJson(experimentConditions(run))).sort()
      const sampleIndex = plan.sampleIndex ?? proof.archives[0].series[0].values.length - 1
      analyzed.set(id, { sweep: true, experimentId: model.id, recordedAt: Math.max(...proof.archives.map(run => Date.parse(run.recordedAt))),
        matches: current === recorded, condition: canonicalExperimentJson([plan.parameter.id, plan.metrics[0].id, sampleIndex, conditions]) })
    } catch (error) {
      if (!(error instanceof ExperimentError)) throw error
    }
  }

  // A new run covers the same evidence role only on the same target, in the
  // same direction, and with the same complete set of conditions.
  const targets = new Map()
  for (const { sourceId, targetId, meaning } of evidenceLinks) {
    if (!analyzed.has(sourceId)) analyzed.set(sourceId, analyzeRun(sourceId))
    const run = analyzed.get(sourceId)
    if (!run) continue
    const conditions = group(targets, targetId)
    const key = JSON.stringify([run.sweep, run.experimentId, meaning, run.condition])
    const basis = conditions.get(key) ?? { experimentId: run.experimentId, sweep: run.sweep, current: false, archived: new Map() }
    if (run.matches) basis.current = true
    else basis.archived.set(sourceId, run.recordedAt)
    conditions.set(key, basis)
  }

  const pending = new Map()
  for (const [targetId, conditions] of targets) {
    for (const { experimentId, sweep, current, archived } of conditions.values()) {
      if (current || !archived.size) continue
      const histories = group(group(pending, targetId), JSON.stringify([experimentId, Boolean(sweep)]))
      for (const [id, at] of archived) histories.set(id, at)
    }
  }

  const opportunities = []
  for (const questionId of [...questions.keys()].sort(compareId)) {
    const findings = new Map()
    for (const targetId of questions.get(questionId)) {
      for (const [experimentId, evidence] of pending.get(targetId) ?? []) {
        const histories = group(findings, experimentId)
        for (const [id, at] of evidence) histories.set(id, at)
      }
    }
    for (const key of [...findings.keys()].sort(compareId)) {
      const [experimentId, sweep] = JSON.parse(key)
      const evidence = findings.get(key)
      const evidenceIds = [...evidence].sort(([id, at], [otherId, otherAt]) => otherAt - at || compareId(id, otherId))
        .slice(0, maxContextEvidence).map(([id]) => id)
      opportunities.push({ questionId, experimentId, evidenceIds, evidenceCount: evidence.size, ...(sweep && { sweep }) })
      if (opportunities.length === maxOpportunities) return opportunities
    }
  }
  return opportunities
}
