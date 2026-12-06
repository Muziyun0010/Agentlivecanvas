import { repositoryIdentity } from './repository-ir.mjs'
import { sameIr, SemanticError, validateSemantic } from './project-semantics.mjs'
import { nextAdjacentPosition } from './workspace-view.mjs'
import { canonicalExperimentJson, ExperimentError, runExperiment } from './experiment.mjs'
import { experimentNodeDraft } from './experiment-workflow.mjs'

export class WorkerWritebackError extends Error {}

export function taskWritebackScope(world, task) {
  const contextIds = [...new Set([task.scopeId, ...task.contextIds].filter(Boolean))]
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  const objects = contextIds.map(id => nodes.get(id)).filter(node => node && !node.sourceId)
  const experiments = objects.filter(node => node.kind === 'experiment' && node.experiment)
  const experimentDefinitions = []
  let remaining = 36_000
  for (const { id: objectId, experiment: definition } of experiments) {
    if (experimentDefinitions.length === 3) break
    const row = { objectId, definition }
    const size = JSON.stringify(row).length + 1
    if (size > remaining) continue
    remaining -= size
    experimentDefinitions.push(row)
  }
  return { contextIds, irObjectIds: objects.filter(node => node.semantic?.ir).map(node => node.id),
    ...(experiments.length && { experimentObjectIds: experiments.map(node => node.id), experimentDefinitions }) }
}

function requireValue(condition, message) {
  if (!condition) throw new WorkerWritebackError(message)
}

function fields(value, keys, label) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key)),
    `${label}包含未知字段或格式无效。`)
}

const objectId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/.test(value)
const draftKey = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(value)

function text(value, limit, label) {
  requireValue(typeof value === 'string' && value.trim() && value.length <= limit, `${label}须为 ${limit} 字符以内的非空文字。`)
  return value.trim()
}

function items(value, limit, label) {
  requireValue(value === undefined || Array.isArray(value) && value.length <= limit, `${label}最多 ${limit} 项。`)
  return value ?? []
}

function httpUrl(value) {
  text(value, 2048, '证据地址')
  let url
  try { url = new URL(value) } catch { throw new WorkerWritebackError('证据地址须使用 HTTP 或 HTTPS。') }
  requireValue(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password, '证据地址须使用 HTTP 或 HTTPS。')
  return value.trim()
}

function validateIr(ir) {
  try { validateSemantic({ ir }) }
  catch (error) {
    if (error instanceof SemanticError) throw new WorkerWritebackError(error.message)
    throw error
  }
  return ir
}

function basisIds(value, label) {
  const ids = [...new Set(items(value, 12, label))]
  requireValue(ids.every(objectId), `${label}须使用对象 ID。`)
  return ids
}

function validateExperimentDefinition(definition) {
  try { runExperiment(definition) }
  catch (error) {
    if (error instanceof ExperimentError) throw new WorkerWritebackError(error.message)
    throw error
  }
  return definition
}

export function normalizeWorkerWriteback(value) {
  fields(value, ['evidence', 'ir', 'experiments'], 'Worker 回写')
  requireValue(JSON.stringify(value).length <= 54_000, 'Worker 回写内容过长。')
  const keys = new Set()
  const evidence = items(value.evidence, 6, '回写证据').map(row => {
    fields(row, ['key', 'title', 'text', 'contextIds', 'url'], '回写证据')
    requireValue(draftKey(row.key) && !keys.has(row.key), '回写证据代号无效或重复。')
    keys.add(row.key)
    const contextIds = basisIds(row.contextIds, '证据依据')
    return { key: row.key, title: text(row.title, 160, '证据标题').replace(/\s+/g, ' '), text: text(row.text, 5000, '证据正文'),
      contextIds, ...(row.url !== undefined && { url: httpUrl(row.url) }) }
  })
  const targets = new Set()
  const ir = items(value.ir, 4, '回写 IR 对象').map(row => {
    fields(row, ['objectId', 'bindings', 'code'], 'IR 回写')
    requireValue(objectId(row.objectId) && !targets.has(row.objectId), 'IR 回写的目标对象无效或重复。')
    targets.add(row.objectId)
    const bindings = items(row.bindings, 6, '回写 SDK 绑定').map(binding => {
      requireValue(binding && typeof binding === 'object' && !Array.isArray(binding), 'SDK 绑定须为 JSON 对象。')
      if (binding.evidenceKey !== undefined) {
        requireValue(keys.has(binding.evidenceKey) && binding.evidence === undefined, 'SDK 绑定须引用现有证据或一个有效的回写证据代号。')
      }
      return binding
    })
    const code = items(row.code, 6, '回写代码映射')
    requireValue(code.every(location => location && typeof location === 'object' && location.observed === undefined), 'Worker 的新代码映射须使用仓库、版本和文件位置。')
    requireValue(bindings.length || code.length, 'IR 回写须包含 SDK 绑定或代码映射。')
    validateIr({ version: 'draft', bindings: bindings.map(({ evidenceKey, ...binding }) => evidenceKey === undefined
      ? binding : { ...binding, evidence: { objectId: 'writeback-evidence:' + evidenceKey } }), code })
    return { objectId: row.objectId, bindings, code }
  })
  const experimentKeys = new Set(), experimentTargets = new Set()
  const experiments = items(value.experiments, 3, '回写实验').map(row => {
    fields(row, ['key', 'title', 'objectId', 'definition', 'contextIds'], '回写实验')
    requireValue(draftKey(row.key) && !experimentKeys.has(row.key), '回写实验代号无效或重复。')
    experimentKeys.add(row.key)
    if (row.objectId !== undefined) {
      requireValue(objectId(row.objectId) && !experimentTargets.has(row.objectId) && row.title === undefined && row.contextIds === undefined,
        '实验修订须指向不同的既有对象，并仅提供新的定义。')
      experimentTargets.add(row.objectId)
      return { key: row.key, objectId: row.objectId, definition: validateExperimentDefinition(row.definition) }
    }
    return { key: row.key, title: text(row.title, 160, '实验标题').replace(/\s+/g, ' '),
      definition: validateExperimentDefinition(row.definition), contextIds: basisIds(row.contextIds, '实验依据') }
  })
  requireValue(evidence.length || ir.length || experiments.length, '请提供至少一项证据、IR 或实验回写。')
  return { evidence, ir, ...(experiments.length && { experiments }) }
}

export const bindingKey = row => JSON.stringify([row.ecosystem, row.package.toLowerCase(), repositoryIdentity(row.repository), row.symbol])
export const codeKey = row => JSON.stringify([repositoryIdentity(row.repository), row.path, row.symbol ?? ''])

function upsert(existing = [], received, key) {
  const result = [...existing]
  const updated = new Set()
  for (const entry of received) {
    const id = key(entry)
    requireValue(!updated.has(id), '回写包含重复的绑定或代码映射。')
    updated.add(id)
    const index = result.findIndex(item => key(item) === id)
    requireValue(index < 0 || result.findLastIndex(item => key(item) === id) === index, 'IR 中已有多条同名绑定或代码映射，请先核对。')
    if (index < 0) result.push(entry)
    else result[index] = entry
  }
  return result
}

function reviewedRows(previous = [], next = []) {
  const before = [], after = []
  for (const [index, row] of next.entries()) {
    if (sameIr(row, previous[index])) continue
    if (previous[index]) before.push(previous[index])
    after.push(row)
  }
  return { before, after }
}

function reserveId(occupied, prefix) {
  let id = prefix
  for (let suffix = 2; occupied.has(id); suffix++) id = `${prefix}:${suffix}`
  occupied.add(id)
  return id
}

const basisSources = ids => ids.map((id, index) => ({ id: 'basis-' + (index + 1), label: '任务依据 ' + (index + 1), objectId: id }))

export function workerWritebackContextIds(task) {
  const draft = task.result.writeback
  return new Set([task.scopeId, ...task.contextIds, ...draft.evidence.flatMap(row => row.contextIds),
    ...draft.ir.flatMap(row => [row.objectId, ...row.bindings.map(binding => binding.evidence?.objectId)]),
    ...(draft.experiments ?? []).flatMap(row => row.contextIds ?? [row.objectId])].filter(Boolean))
}

export function planWorkerWriteback(world, task) {
  const { writeback, basisRevision } = task.result
  const objects = new Map(world.nodes.map(node => [node.id, node]))
  const evidenceIds = new Map()
  const occupied = new Set([...world.nodes, ...world.relations, ...(world.groups ?? [])].map(row => row.id))
  const allowed = new Set([task.scopeId, ...task.contextIds].filter(Boolean))
  const nodes = [], positions = [], evidence = [], ir = [], experiments = []
  const width = 310, height = 168, gap = 40
  const siblings = world.positions.filter(position => objects.get(position.id)?.parentId === task.scopeId)
  const anchorId = task.contextIds.find(id => objects.get(id)?.parentId === task.scopeId)
  const anchor = siblings.find(position => position.id === anchorId)
  const columnHeight = Math.max(1, writeback.evidence.length) * (height + gap) - gap
  const origin = nextAdjacentPosition(siblings, anchor, { width, height: columnHeight, gap })
  for (const [index, row] of writeback.evidence.entries()) {
    requireValue(row.contextIds.every(id => allowed.has(id) && objects.has(id)), '证据包含任务依据范围以外的对象。')
    const id = reserveId(occupied, `worker-evidence:${writeback.recordedRevision}:${index + 1}`)
    evidenceIds.set(row.key, id)
    const sources = [{ id: 'worker-result', label: 'Worker 原始结果', excerpt: `${task.title}\n执行依据 r${basisRevision}`,
      ...(row.url && { url: row.url }) }, ...basisSources(row.contextIds)]
    nodes.push({ id, kind: 'evidence', parentId: task.scopeId, text: row.title + '\n\n' + row.text,
      format: 'markdown', sources, semantic: { status: 'proposed', lifecycle: 'proposed' } })
    positions.push({ id, x: origin.x, y: origin.y + index * (height + gap), w: width, h: height })
    evidence.push({ id, title: row.title, text: row.text, url: row.url, contextIds: row.contextIds })
  }
  for (const change of writeback.ir) {
    const node = objects.get(change.objectId)
    const original = node?.semantic?.ir
    requireValue(allowed.has(change.objectId) && node && !node.sourceId && original, 'IR 回写必须指向任务依据中的原有 IR 对象。')
    const next = { ...original }
    if (change.bindings.length) {
      const bindings = change.bindings.map(({ evidenceKey, ...binding }) => {
        const evidenceId = evidenceIds.get(evidenceKey)
        const reference = binding.evidence?.objectId && objects.get(binding.evidence.objectId)
        const canonical = reference?.sourceId ? objects.get(reference.sourceId) : reference
        requireValue(!binding.evidence?.objectId || canonical && canonical.kind === 'evidence' &&
          (!binding.evidence.sourceId || canonical.sources?.some(source => source.id === binding.evidence.sourceId)), 'SDK 绑定引用的原有证据不可用。')
        return evidenceId ? { ...binding, evidence: { objectId: evidenceId } } : binding
      })
      next.bindings = upsert(original.bindings, bindings, bindingKey)
    }
    if (change.code.length) next.code = upsert(original.code, change.code, codeKey)
    validateIr(next)
    if (sameIr(original, next)) continue
    nodes.push({ id: node.id, semantic: { ...node.semantic, ir: next } })
    const title = node.text?.trim().split('\n', 1)[0]?.slice(0, 160) || node.id
    const bindings = reviewedRows(original.bindings, next.bindings)
    const code = reviewedRows(original.code, next.code)
    ir.push({ objectId: node.id, title, before: { bindings: bindings.before, code: code.before },
      after: { bindings: bindings.after, code: code.after } })
  }
  for (const row of writeback.experiments ?? []) {
    if (row.objectId) {
      const node = objects.get(row.objectId)
      requireValue(allowed.has(row.objectId) && node && !node.sourceId && node.kind === 'experiment' && node.experiment,
        '实验修订必须指向任务依据中的原有实验对象。')
      if (canonicalExperimentJson(node.experiment) === canonicalExperimentJson(row.definition)) continue
      const edit = nodes.find(entry => entry.id === node.id)
      if (edit) edit.experiment = row.definition
      else nodes.push({ id: node.id, experiment: row.definition })
      experiments.push({ id: node.id, mode: 'revise', title: node.text?.trim().split('\n', 1)[0]?.slice(0, 160) || node.id })
      continue
    }
    requireValue(row.contextIds.every(id => allowed.has(id) && objects.has(id)), '实验包含任务依据范围以外的对象。')
    const id = reserveId(occupied, `worker-experiment:${writeback.recordedRevision}:${row.key}`)
    const { data, size: { w, h } } = experimentNodeDraft(row.definition)
    const position = nextAdjacentPosition([...siblings, ...positions], anchor, { width: w, height: h, gap })
    nodes.push({ id, parentId: task.scopeId, text: row.title, ...data,
      sources: [{ id: 'worker-result', label: 'Worker 原始结果', excerpt: `${task.title}\n执行依据 r${basisRevision}` }, ...basisSources(row.contextIds)] })
    positions.push({ id, ...position, w, h })
    experiments.push({ id, title: row.title, mode: 'create', contextIds: row.contextIds })
  }
  requireValue(nodes.length > 0, 'Worker 回写没有可应用的变化。')
  return { nodes, positions, evidence, ir, experiments }
}
