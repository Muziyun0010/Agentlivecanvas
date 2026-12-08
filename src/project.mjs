import { portById, sides, directions, isHexColor } from './editor-model.mjs'
import { canonicalExperimentJson, experimentConditions, ExperimentError, validateExperiment, validateExperimentRun } from './experiment.mjs'
import { comparableSweepMetrics, sweepEvidenceSources, sweptParameter, validSweepSample } from './experiment-sweep-conditions.mjs'
import { reconcileQuestionReviews, reconcileVerificationReviews, SemanticError, semanticRelationLabels, validateSemantic } from './project-semantics.mjs'
import { ManagementError, applyManagementCommand, observeManagementChanges } from './management.mjs'
import { publishManagementSuggestion } from './management-suggestions.mjs'
import { WorkerWritebackError } from './worker-writeback.mjs'
import { isRepositoryExcerpt } from './repository-ir.mjs'
import { RepositoryObservationError, validateRepositorySourceFile } from './repository-observation.mjs'
import { discussionCitation, discussionMessageText, maxMessageQuotes } from './discussion-citations.mjs'
import { discussionRunIndex, discussionRunSummary } from './discussion-runs.mjs'

export const schemaVersion = 1
export const kinds = {
  note: '笔记',
  question: '问题',
  evidence: '证据',
  decision: '决定',
  ir: 'IR',
  hypothesis: '假设',
  requirement: '需求',
  constraint: '约束',
  reference: '引用',
  code: '代码',
  research: '研究',
  experiment: '实验',
  fact: '事实',
  suggestion: '管理建议',
}

export const defaultPlacement = { x: 0, y: 0, w: 264, h: 154, angle: 0, z: 0 }
export const maxSourceReferences = 24
export const titleOf = node => node?.text?.trim().split('\n', 1)[0] || ({ ink: '手绘', rect: '矩形', ellipse: '椭圆', text: '文字标注', frame: '区域', fill: '填色', path: '钢笔路径' })[node?.drawing?.type] || '未命名便签'
export const maxDrawingPoints = 12000
export const objectFields = ['text', 'kind', 'stable', 'ports', 'color', 'tags', 'format', 'drawing', 'media', 'sources', 'experiment', 'experimentRun', 'semantic', 'suggestion']

export function resolveObject(node, index) {
  return node?.sourceId ? { ...index.get(node.sourceId), ...node } : node
}

export class InputError extends Error {}

function requireValue(condition, message) {
  if (!condition) throw new InputError(message)
}

function fields(value, keys) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), '需要 JSON 对象。')
  for (const key of Object.keys(value)) requireValue(keys.includes(key), `未知字段 ${key}。`)
}

function validId(id) {
  requireValue(typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/.test(id), 'ID 格式无效。')
}

function list(value) {
  requireValue(Array.isArray(value), '需要 JSON 数组。')
  return value
}

function string(value, limit) {
  requireValue(typeof value === 'string' && value.length <= limit, `文本长度上限为 ${limit} 字符。`)
}

function uniqueEntries(value) {
  const ids = new Set()
  for (const item of list(value)) {
    validId(item?.id)
    requireValue(!ids.has(item.id), `本次修改包含重复 ID ${item.id}。`)
    ids.add(item.id)
  }
  return value
}

function validateColor(color) {
  requireValue(color === undefined || color === null || isHexColor(color), '颜色必须为六位十六进制或默认色。')
}

function validatePorts(ports) {
  if (ports === undefined) return
  const entries = uniqueEntries(ports)
  requireValue(entries.length <= 64, '单个节点最多 64 个端口。')
  for (const port of entries) {
    fields(port, ['id', 'direction', 'side', 'offset', 'name'])
    requireValue(Object.hasOwn(directions, port.direction), '端口方向无效。')
    requireValue(Object.hasOwn(sides, port.side), '端口位置无效。')
    requireValue(Number.isFinite(port.offset) && port.offset >= .05 && port.offset <= .95, '端口位置须在 5% 至 95% 内。')
    string(port.name, 120)
  }
}

function webUrl(url) {
  string(url, 2048)
  let parsed
  try { parsed = new URL(url) } catch { throw new InputError('需要有效的网页地址。') }
  requireValue(['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password, '来源须使用 HTTP 或 HTTPS 地址。')
}

function validateDrawing(drawing) {
  if (drawing == null) return
  const type = drawing.type
  requireValue(['ink', 'rect', 'ellipse', 'text', 'frame', 'fill', 'path'].includes(type), '绘制类型无效。')
  if (type === 'rect' || type === 'ellipse') {
    fields(drawing, ['type', 'fill'])
    validateColor(drawing.fill)
    return
  }
  if (type === 'fill') {
    fields(drawing, ['type', 'rings'])
    const rings = list(drawing.rings)
    let size = 0
    requireValue(rings.length > 0 && rings.every(ring => Array.isArray(ring) && ring.length >= 3 &&
      (size += ring.length) <= maxDrawingPoints && ring.every(point => Array.isArray(point) &&
        point.length === 2 && point.every(unitCoordinate))), '填色边界无效。')
    return
  }
  if (type === 'path') {
    fields(drawing, ['type', 'closed', 'anchors', 'fill'])
    const anchors = list(drawing.anchors)
    requireValue(typeof drawing.closed === 'boolean' && anchors.length >= (drawing.closed ? 3 : 2) &&
      anchors.length <= maxDrawingPoints, '路径锚点数量无效。')
    for (const anchor of anchors) {
      fields(anchor, ['x', 'y', 'dx', 'dy', 'inDx', 'inDy'])
      const handles = anchor.inDx === undefined && anchor.inDy === undefined
        ? [anchor.dx, anchor.dy] : [anchor.dx, anchor.dy, anchor.inDx, anchor.inDy]
      requireValue(unitCoordinate(anchor.x) && unitCoordinate(anchor.y) &&
        handles.every(value => Number.isFinite(value) && Math.abs(value) <= 32), '路径锚点无效。')
    }
    requireValue(drawing.closed || drawing.fill == null, '开放路径无法填色。')
    validateColor(drawing.fill)
    return
  }
  const inkFields = ['version', 'size', 'points', 'intrinsicWidth', 'intrinsicHeight', 'thinning', 'smoothing', 'streamline']
  fields(drawing, type === 'ink' ? ['type', ...inkFields] : ['type'])
  if (type !== 'ink') return
  requireValue(drawing.version === 1 && [drawing.size, drawing.intrinsicWidth, drawing.intrinsicHeight].every(n => Number.isFinite(n) && n > 0 && n <= 1e7), '笔划尺寸无效。')
  const points = list(drawing.points)
  requireValue(points.length > 0 && points.length <= maxDrawingPoints && points.every(point => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite) && point[2] >= 0 && point[2] <= 1), '笔划采样无效。')
  for (const key of ['thinning', 'smoothing', 'streamline']) {
    const n = drawing[key]
    requireValue(n === undefined || (Number.isFinite(n) && n >= (key === 'thinning' ? -1 : 0) && n <= 1), '笔划参数无效。')
  }
}

const unitCoordinate = value => Number.isFinite(value) && value >= 0 && value <= 1

function validateContent(node) {
  requireValue(node.format === undefined || ['plain', 'markdown'].includes(node.format), '正文格式无效。')
  validateDrawing(node.drawing)
  try {
    if (node.experiment != null) validateExperiment(node.experiment)
    if (node.experimentRun != null) validateExperimentRun(node.experimentRun)
    if (node.semantic !== undefined) validateSemantic(node.semantic)
  } catch (error) {
    if (error instanceof ExperimentError || error instanceof SemanticError) throw new InputError(error.message)
    throw error
  }
  if (node.media !== undefined) {
    const media = list(node.media)
    requireValue(media.length <= 16, '单个对象最多 16 个附件。')
    for (const item of media) {
      fields(item, ['type', 'name', 'url'])
      requireValue(['image', 'pdf', 'file', 'link'].includes(item.type), '附件类型无效。')
      string(item.name, 240)
      string(item.url, 2048)
      if (item.type === 'link') webUrl(item.url)
      else requireValue(/^\/api\/assets\/[a-f\d-]{36}$/i.test(item.url), '附件须引用工作台中的文件。')
    }
  }
  if (node.sources !== undefined) {
    const sources = uniqueEntries(node.sources)
    requireValue(sources.length <= maxSourceReferences, `单个对象最多 ${maxSourceReferences} 条引用。`)
    for (const source of sources) {
      fields(source, ['id', 'label', 'url', 'accessedAt', 'objectId', 'messageId', 'excerpt', 'reasoning', 'page', 'repositoryFile', 'experimentReference', 'experimentSweep'])
      string(source.label, 160)
      requireValue(source.label.trim(), '请输入引用名称。')
      if (source.url !== undefined) webUrl(source.url)
      if (source.accessedAt !== undefined) {
        string(source.accessedAt, 64)
        requireValue(source.url && Number.isFinite(Date.parse(source.accessedAt)), '网页来源的访问时间无效。')
      }
      if (source.objectId !== undefined) validId(source.objectId)
      if (source.messageId !== undefined) validId(source.messageId)
      if (source.excerpt !== undefined) string(source.excerpt, 4000)
      if (source.reasoning !== undefined) string(source.reasoning, 4000)
      if (source.page !== undefined) requireValue(Number.isSafeInteger(source.page) && source.page > 0, '来源页码须为正整数。')
      if (source.experimentReference !== undefined) {
        const reference = source.experimentReference
        fields(reference, ['projectId', 'revision', 'evidenceId', 'recordedAt'])
        const originalRun = source.id === 'reference-run' && node.experimentRun && source.objectId === undefined
        const sweepRun = /^sweep-run-[1-6]$/.test(source.id) && node.kind === 'evidence' && !node.experimentRun &&
          source.objectId === reference.evidenceId && source.objectId !== node.id
        const comparisonRun = ['comparison-original-run', 'comparison-branch-run'].includes(source.id) &&
          node.kind === 'evidence' && !node.experimentRun && source.objectId === undefined
        requireValue(originalRun || sweepRun || comparisonRun, '实验存档引用须属于运行记录、扫描证据或分支对照证据。')
        validId(reference.projectId)
        validId(reference.evidenceId)
        requireValue(Number.isSafeInteger(reference.revision) && reference.revision >= 0, '实验引用的项目版本无效。')
        string(reference.recordedAt, 64)
        requireValue(Number.isFinite(Date.parse(reference.recordedAt)), '实验引用的记录时间无效。')
      }
      if (source.experimentSweep !== undefined) {
        fields(source.experimentSweep, ['parameterId', 'outputId', 'sampleIndex'])
        const { parameterId, outputId, sampleIndex } = source.experimentSweep
        const symbol = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/
        requireValue(source.id === 'sweep-baseline' && sweepEvidenceSources(node) &&
          [parameterId, outputId].every(value => typeof value === 'string' && symbol.test(value)) && validSweepSample(sampleIndex),
          '扫描参数、指标或测量时点无效。')
      }
      if (source.repositoryFile !== undefined) {
        requireValue(isRepositoryExcerpt({ id: source.id }), '文件摘录来源无效。')
        if (source.repositoryFile !== null) {
          requireValue(typeof source.excerpt === 'string', '文件摘录来源无效。')
          try { validateRepositorySourceFile(source.repositoryFile) }
          catch (error) {
            if (error instanceof RepositoryObservationError) throw new InputError(error.message)
            throw error
          }
        }
      }
    }
  }
}

const sourceObjectId = (node, sourceId) => node?.sources?.find(source => source.id === sourceId)?.objectId
const sameExperimentValue = (left, right) => canonicalExperimentJson(left) === canonicalExperimentJson(right)

function canonicalSource(nodes, node, sourceId) {
  const source = nodes.get(sourceObjectId(node, sourceId))
  return source?.sourceId ? nodes.get(source.sourceId) : source
}

function validateExperimentClaims(project, nodes, entries) {
  const previous = new Map(project.nodes.map(node => [node.id, node]))
  const changed = new Set(entries.map(entry => entry.id))
  for (const entry of entries) {
    if (!Object.hasOwn(entry, 'experimentRun') && !Object.hasOwn(entry, 'sources')) continue
    const node = nodes.get(entry.id)
    for (const source of node.sources ?? []) {
      const reference = source.experimentReference
      if (!/^sweep-run-[1-6]$/.test(source.id) || reference?.projectId !== project.id) continue
      requireValue(reference.revision <= project.revision + 1, '扫描运行引用须指向真实保存的版本。')
      if (reference.revision < project.revision) continue
      const sameCommit = reference.revision === project.revision + 1
      const run = (sameCommit ? nodes : previous).get(reference.evidenceId)
      requireValue(run?.kind === 'evidence' && run.experimentRun?.recordedAt === reference.recordedAt &&
        (!sameCommit || (changed.has(run.id) && !previous.has(run.id) && run.parentId === node.id)),
      '扫描运行引用与保存的证据不一致。')
    }
    const [baseline, ...trials] = sweepEvidenceSources(node) ?? []
    if (baseline?.experimentSweep) {
      const { projectId, revision } = trials[0].experimentReference
      if (projectId === project.id && revision >= project.revision) {
        const snapshot = revision === project.revision ? previous : nodes
        const runs = trials.map(({ objectId }) => snapshot.get(objectId)?.experimentRun)
        const { parameterId, outputId, sampleIndex } = baseline.experimentSweep
        requireValue(sweptParameter(runs)?.id === parameterId &&
          comparableSweepMetrics(runs, runs[0]?.definition, sampleIndex).some(output => output.id === outputId),
          '扫描参数或指标与各轮存档不一致，请核对测量时点。')
      }
    }
    const referenceId = sourceObjectId(node, 'reference-run')
    if (!node.experimentRun || !referenceId) continue
    const former = previous.get(node.id)
    const modelId = sourceObjectId(node, 'experiment')
    if (former?.experimentRun && referenceId === sourceObjectId(former, 'reference-run') &&
        modelId === sourceObjectId(former, 'experiment') &&
        (!Object.hasOwn(entry, 'experimentRun') || sameExperimentValue(former.experimentRun, node.experimentRun))) continue

    const reference = canonicalSource(nodes, node, 'reference-run')
    const saved = previous.get(reference?.id)
    const model = canonicalSource(nodes, node, 'experiment')
    requireValue(model?.experiment && saved?.experimentRun && reference?.experimentRun &&
      model.id === canonicalSource(previous, saved, 'experiment')?.id &&
      model.id === canonicalSource(nodes, reference, 'experiment')?.id &&
      sameExperimentValue(saved.experimentRun, reference.experimentRun),
    '复验依据须引用同一实验的一条已保存记录。')

    const visited = new Set([node.id])
    for (let record = reference; record; record = canonicalSource(nodes, record, 'reference-run')) {
      requireValue(!visited.has(record.id), '复验引用不能形成循环。')
      visited.add(record.id)
    }
    requireValue(sameExperimentValue(node.experimentRun.definition, model.experiment) &&
      sameExperimentValue(experimentConditions(node.experimentRun), experimentConditions(saved.experimentRun)),
    '复验记录须使用当前实验定义及原记录的完整运行条件。')
  }
}

function validateSuggestion(node, old, allowSuggestionNodes) {
  if (node.kind !== 'suggestion') {
    requireValue(node.suggestion === undefined && old?.suggestion === undefined, '管理建议不能通过修改对象类型重新定义。')
    return
  }
  fields(node.suggestion, ['projectId', 'decisionId'])
  validId(node.suggestion.projectId)
  validId(node.suggestion.decisionId)
  requireValue(node.format === 'plain' && node.drawing == null && node.experiment == null && node.experimentRun == null,
    '管理建议须保留原判断的纯文本。')
  if (!old?.suggestion) {
    requireValue(allowSuggestionNodes, '管理建议由 Manager 的判断记录发布。')
    return
  }
  requireValue(node.text === old.text && node.suggestion.projectId === old.suggestion.projectId &&
    node.suggestion.decisionId === old.suggestion.decisionId, '管理建议的正文与判断来源不可更改。')
}

export function discussionEvidenceDraft(project, messageIds) {
  const selected = [...new Set(list(messageIds))]
  requireValue(selected.length > 0 && selected.length <= 24, '一次可将 1 至 24 条讨论笔记保存为证据。')
  const messages = new Map(project.messages.map(message => [message.id, message]))
  const topics = new Map((project.threads ?? []).map(thread => [thread.id, thread.title]))
  const runs = discussionRunIndex(project, messages)
  const sources = selected.map((messageId, index) => {
    validId(messageId)
    const message = messages.get(messageId)
    requireValue(message, '所选讨论笔记已删除。')
    const topic = (topics.get(message.threadId) ?? '项目讨论').slice(0, 132)
    const text = discussionMessageText(message)
    const run = runs.get(messageId)
    const reasoning = []
    if (run?.role === 'reply') {
      const { basisRevision, scopeId, requestMessageId, basisChangedAtResult } = discussionRunSummary(run)
      reasoning.push(`Codex 回帖记录于 r${message.contextRevision}。`)
      if (basisRevision !== undefined) reasoning.push(`执行依据 r${basisRevision}。`)
      if (scopeId !== undefined) reasoning.push(scopeId === null ? '执行范围为根空间。' : `执行空间 ID 为 ${scopeId}。`)
      reasoning.push(`原请求 ID 为 ${requestMessageId}。`)
      if (basisChangedAtResult) reasoning.push(`回写时已记录依据在 r${basisChangedAtResult.revision} 发生变化。`)
    }
    if (text.length > 4000) reasoning.push('已保留原文开头，完整内容见原笔记。')
    const label = run?.role === 'reply' ? 'Codex 回帖' : '笔记'
    return { id: 'discussion-' + (index + 1), label: topic + ' · ' + label + (selected.length > 1 ? ' ' + (index + 1) : ''),
      messageId, excerpt: text.slice(0, 4000).replace(/[\ud800-\udbff]$/, '').toWellFormed(),
      ...(reasoning.length && { reasoning: reasoning.join(' ') }) }
  })
  const first = messages.get(selected[0])
  const title = selected.length === 1 ? '讨论证据 · ' + titleOf({ text: discussionMessageText(first) }).slice(0, 88)
    : '讨论证据 · ' + selected.length + ' 条笔记'
  return { kind: 'evidence', format: 'markdown', text: title + '\n\n' + sources.map(source => '- [@' + source.id + ']').join('\n'), sources }
}

function contextIdsFor(value, nodes) {
  const ids = [...new Set(list(value))]
  requireValue(ids.every(id => nodes.has(id)), '所选上下文包含已删除的节点。')
  return ids
}

function recordMessage(world, message, nodes) {
  fields(message, ['id', 'text', 'contextIds', 'sender', 'threadId', 'quoteMessageIds',
    'replyToMessageId', 'replyToMessageRevision', 'replyToMessageTime'])
  validId(message.id)
  string(message.text, 10000)
  const contextIds = contextIdsFor(message.contextIds, nodes)
  if (message.threadId !== undefined) requireValue(world.threads?.some(row => row.id === message.threadId), '找不到对应的讨论。')
  requireValue(!world.messages.some(row => row.id === message.id), '笔记 ID 已存在。')
  const sender = message.sender ?? 'user'
  requireValue(['user', 'agent', 'gpt', 'codex'].includes(sender), '消息来源无效。')
  const { quoteMessageIds, replyToMessageId, replyToMessageRevision, replyToMessageTime, ...data } = message
  let replyTo
  if (replyToMessageId !== undefined) {
    validId(replyToMessageId)
    const source = world.messages.find(row => row.id === replyToMessageId && row.threadId === message.threadId)
    requireValue(source && (replyToMessageRevision === undefined || source.contextRevision === replyToMessageRevision) &&
      (replyToMessageTime === undefined || source.ts === replyToMessageTime), '这条讨论的原消息已变更或删除，请重新选择。')
    replyTo = discussionCitation(source)
  } else requireValue(replyToMessageRevision === undefined && replyToMessageTime === undefined, '请指定要回复的原消息 ID。')
  const quoteIds = quoteMessageIds === undefined ? [] : list(quoteMessageIds)
  requireValue(quoteIds.length <= maxMessageQuotes && new Set(quoteIds).size === quoteIds.length,
    `一条笔记最多引用 ${maxMessageQuotes} 条不同的笔记。`)
  const citations = quoteIds.map(id => {
    validId(id)
    requireValue(id !== message.id, '笔记不能引用自身。')
    const quoted = world.messages.find(row => row.id === id)
    requireValue(quoted, '引用的原笔记已删除，请移除这条引用后再保存。')
    return discussionCitation(quoted)
  })
  requireValue(message.text.trim() || (sender === 'user' && citations.length), '请填写笔记。')
  world.messages.push({ ...data, text: message.text.trim(), contextIds, sender, ...(citations.length && { citations }), ...(replyTo && { replyTo }),
    ts: new Date().toISOString(), contextRevision: world.revision + 1 })
}

function recordDiscussionReply(world, command, nodes) {
  const task = world.management.tasks.find(row => row.id === command.id)
  if (!task?.discussion) return
  const { result, discussion: { threadId } } = task
  const notice = result.basisChange ? `> 此回复基于项目 r${result.basisRevision}，项目依据已变化，请复核。\n\n` : ''
  const full = notice + result.text
  const ending = '\n\n完整结果见 Worker 任务。'
  const text = full.length > 10000 ? full.slice(0, 10000 - ending.length).toWellFormed() + ending : full
  recordMessage(world, { id: task.id, sender: 'codex', text, contextIds: task.contextIds.filter(id => nodes.has(id)),
    ...(threadId !== null && { threadId }) }, nodes)
}

function settleQuestionReview(world, command, nodes) {
  fields(command, ['id', 'revision', 'action'])
  validId(command.id)
  requireValue(['keep', 'reopen'].includes(command.action), '请选择保留当前结论或重新打开问题。')
  const review = world.questionReviews?.find(row => row.id === command.id)
  requireValue(review && review.revision === command.revision, '待复核证据已变化或依据已更新，请核对当前记录。')
  if (command.action === 'reopen') {
    const question = nodes.get(review.id)
    question.semantic = { ...question.semantic, status: 'open' }
  }
  const remaining = world.questionReviews.filter(row => row.id !== review.id)
  if (remaining.length) world.questionReviews = remaining
  else delete world.questionReviews
}

export function applyProjectPatch(project, patch, { executionPool, workerListeners, judgmentActor, automated, managerAuthority, allowSuggestionNodes = false,
  preserveHistoricalExperimentClaims = false, workerWriteback = false, executionRepositories, readHistorical } = {}) {
  fields(patch, ['revision', 'outline', 'nodes', 'positions', 'relations', 'groups', 'removeNodes', 'removeRelations', 'removeGroups', 'thread', 'message', 'removeMessages', 'management', 'questionReview'])
  if (patch.questionReview !== undefined) {
    requireValue(Object.keys(patch).every(key => key === 'revision' || key === 'questionReview'), '请单独提交问题复核决定。')
  }
  if (['review', 'taskReview', 'assign', 'unassign'].includes(patch.management?.type) ||
      (patch.management?.type === 'pause' && (patch.management.decisionId !== undefined || patch.management.reason !== undefined))) {
    requireValue(Object.keys(patch).every(key => key === 'revision' || key === 'management'),
      '请单独提交管理判断，按同一项目版本核对依据。')
  }
  if (patch.management?.type === 'retryDiscussion') {
    requireValue(Object.keys(patch).every(key => key === 'revision' || key === 'management'), '请单独重试讨论任务。')
  }
  if (patch.management?.writeback !== undefined && Object.keys(patch).some(key => key !== 'revision' && key !== 'management')) {
    throw new WorkerWritebackError('Worker 的结构化结果须与任务完成记录单独提交。')
  }
  const next = structuredClone(project)
  if (patch.outline !== undefined) {
    fields(patch.outline, ['title', 'text'])
    const outline = { title: '', text: '', ...next.outline, ...patch.outline }
    string(outline.title, 160)
    string(outline.text, 120000)
    next.outline = { title: outline.title.trim(), text: outline.text.trim() }
  }
  const nodes = new Map(next.nodes.map(node => [node.id, node]))
  const positions = new Map(next.positions.map(position => [position.id, position]))
  const relations = new Map(next.relations.map(relation => [relation.id, relation]))
  const groups = new Map((next.groups ?? []).map(group => [group.id, group]))
  const removeNodes = new Set(list(patch.removeNodes ?? []))
  for (const id of removeNodes) {
    validId(id)
    requireValue(nodes.delete(id), `找不到节点 ${id}。`)
    positions.delete(id)
  }
  for (const id of list(patch.removeRelations ?? [])) {
    validId(id)
    requireValue(relations.delete(id), `找不到连接 ${id}。`)
  }
  for (const [id, relation] of relations) {
    if (removeNodes.has(relation.from) || removeNodes.has(relation.to)) relations.delete(id)
  }
  for (const entry of uniqueEntries(patch.nodes ?? [])) {
    fields(entry, ['id', 'parentId', 'sourceId', ...objectFields])
    requireValue(!removeNodes.has(entry.id), '同一次修改不能删除并写入同一节点。')
    const old = nodes.get(entry.id)
    const sourceId = entry.sourceId ?? old?.sourceId
    if (sourceId !== undefined) {
      validId(sourceId)
      requireValue(!old || old.sourceId === sourceId, '复用视图不能更换原对象。')
      requireValue(objectFields.every(key => !Object.hasOwn(entry, key)), '请直接修改复用视图引用的原对象。')
    } else requireValue(!Object.hasOwn(entry, 'sourceId'), '复用视图需要原对象 ID。')
    const node = { ...(sourceId === undefined ? { text: '', kind: 'note', stable: false } : {}),
      parentId: null, ...old, ...entry, ...(sourceId === undefined ? {} : { sourceId }) }
    if (node.parentId !== null) validId(node.parentId)
    nodes.set(node.id, node)
    if (!positions.has(node.id)) positions.set(node.id, { id: node.id, ...defaultPlacement })
    if (sourceId !== undefined) continue
    string(node.text, 20000)
    requireValue(typeof node.kind === 'string' && Object.hasOwn(kinds, node.kind), '节点类型无效。')
    validateSuggestion(node, old, allowSuggestionNodes)
    requireValue(typeof node.stable === 'boolean', 'stable 必须是布尔值。')
    validatePorts(node.ports)
    validateColor(node.color)
    if (node.tags !== undefined) {
      const tags = list(node.tags)
      requireValue(tags.length <= 32 && new Set(tags).size === tags.length, '标签不得重复，最多 32 个。')
      for (const tag of tags) {
        string(tag, 48)
        requireValue(tag.trim() === tag && tag.length > 0, '标签不能为空或包含首尾空格。')
      }
    }
    validateContent(node)
  }
  for (const id of list(patch.removeGroups ?? [])) {
    validId(id)
    requireValue(groups.delete(id), `找不到编组 ${id}。`)
    for (const position of positions.values()) if (position.groups?.includes(id)) position.groups = position.groups.filter(group => group !== id)
  }
  for (const entry of uniqueEntries(patch.groups ?? [])) {
    fields(entry, ['id', 'scope', 'name', 'color', 'collapsed'])
    const group = { scope: null, name: '', ...groups.get(entry.id), ...entry }
    requireValue(group.scope === null || nodes.has(group.scope), '编组需要有效的空间。')
    string(group.name, 120)
    validateColor(group.color)
    requireValue(group.collapsed === undefined || typeof group.collapsed === 'boolean', '编组折叠状态无效。')
    groups.set(entry.id, group)
  }
  for (const entry of uniqueEntries(patch.positions ?? [])) {
    fields(entry, ['id', 'groups', ...Object.keys(defaultPlacement)])
    requireValue(nodes.has(entry.id), `找不到节点 ${entry.id}。`)
    const position = { ...positions.get(entry.id), ...entry }
    for (const key of Object.keys(defaultPlacement)) {
      requireValue(Number.isFinite(position[key]), `位置字段 ${key} 必须是有限数值。`)
    }
    requireValue(position.w > 0 && position.h > 0, '节点宽高必须大于零。')
    positions.set(entry.id, position)
  }
  for (const position of positions.values()) {
    const membership = list(position.groups ?? [])
    requireValue(membership.length <= 1 && membership.every(id => groups.has(id) && groups.get(id).scope === nodes.get(position.id).parentId), '对象只能在所在空间内加入一个编组。')
  }
  for (const [id, group] of groups) if (removeNodes.has(group.scope)) groups.delete(id)
  for (const node of nodes.values()) {
    if (node.sourceId !== undefined) {
      const source = nodes.get(node.sourceId)
      requireValue(source && source.id !== node.id && !source.sourceId, '复用视图需要现存的原对象。')
    }
    const seen = new Set([node.id])
    for (let parent = node.parentId; parent !== null; parent = nodes.get(parent).parentId) {
      requireValue(nodes.has(parent), `上级 ${parent} 缺失。请先处理其子节点。`)
      requireValue(!nodes.get(parent).sourceId, '复用视图的子空间归原对象所有。')
      requireValue(!seen.has(parent), '节点层级不能形成循环。')
      seen.add(parent)
    }
  }
  if (patch.nodes?.length && !preserveHistoricalExperimentClaims) validateExperimentClaims(project, nodes, patch.nodes)
  for (const entry of uniqueEntries(patch.relations ?? [])) {
    fields(entry, ['id', 'from', 'to', 'label', 'fromPort', 'toPort', 'color', 'crossSpace', 'direction', 'path', 'meaning', 'line', 'control'])
    const relation = { label: '', ...relations.get(entry.id), ...entry }
    validId(relation.from)
    validId(relation.to)
    string(relation.label, 500)
    if (relation.fromPort !== undefined) validId(relation.fromPort)
    if (relation.toPort !== undefined) validId(relation.toPort)
    validateColor(relation.color)
    requireValue(relation.crossSpace === undefined || typeof relation.crossSpace === 'boolean', '跨空间标记无效。')
    requireValue(relation.direction === undefined || ['forward', 'both', 'none'].includes(relation.direction), '连接方向无效。')
    requireValue(relation.path === undefined || ['bezier', 'straight', 'polyline'].includes(relation.path), '连接路径无效。')
    requireValue(relation.meaning == null || Object.hasOwn(semanticRelationLabels, relation.meaning), '连接语义无效。')
    requireValue(relation.line === undefined || ['solid', 'dash'].includes(relation.line), '连接线型无效。')
    if (relation.control != null) {
      const controls = list(relation.control)
      requireValue(controls.length <= (relation.path === 'polyline' ? 12 : 2), '连接控制点过多。')
      for (const point of controls) {
        fields(point, ['x', 'y'])
        requireValue([point.x, point.y].every(Number.isFinite), '连接控制点无效。')
      }
    }
    relations.set(entry.id, relation)
  }
  for (const { id, from, to, fromPort, toPort, crossSpace } of relations.values()) {
    requireValue(!nodes.has(id), `连接 ID ${id} 已被节点使用。`)
    requireValue(nodes.has(from) && nodes.has(to) && from !== to, '连接需要两个不同的现存节点。')
    requireValue(crossSpace || nodes.get(from).parentId === nodes.get(to).parentId, '跨空间连接须明确标记。')
    requireValue(portById(resolveObject(nodes.get(from), nodes), 'out', fromPort) && portById(resolveObject(nodes.get(to), nodes), 'in', toPort),
      '连接引用的入口或出口不存在。请先调整连接。')
  }
  next.nodes = [...nodes.values()]
  next.positions = [...positions.values()]
  next.relations = [...relations.values()]
  if (patch.nodes || patch.removeNodes || patch.relations || patch.removeRelations) {
    reconcileQuestionReviews(project, next)
    reconcileVerificationReviews(project, next)
  }
  if (patch.questionReview !== undefined) settleQuestionReview(next, patch.questionReview, nodes)
  if (next.groups || patch.groups || patch.removeGroups) next.groups = [...groups.values()]
  if (patch.thread !== undefined) {
    const thread = patch.thread
    fields(thread, ['id', 'title', 'contextIds'])
    validId(thread.id)
    string(thread.title, 160)
    requireValue(thread.title.trim(), '请输入讨论标题。')
    next.threads ??= []
    requireValue(!next.threads.some(row => row.id === thread.id), '讨论 ID 已存在。')
    next.threads.push({ ...thread, title: thread.title.trim(), contextIds: contextIdsFor(thread.contextIds, nodes), createdAt: new Date().toISOString() })
  }
  const removedMessages = new Set(list(patch.removeMessages ?? []))
  if (removedMessages.size) {
    const existingIds = new Set(next.messages.map(message=>message.id))
    for (const id of removedMessages) {
      validId(id)
      requireValue(existingIds.has(id), `找不到讨论消息 ${id}。`)
    }
    next.messages = next.messages.filter(message=>!removedMessages.has(message.id))
  }
  if (patch.message !== undefined) {
    const message = patch.message
    requireValue(!removedMessages.has(message?.id), '同一次修改不能删除并发送同一条消息。')
    requireValue(!next.management?.tasks.some(task => task.discussion && task.id === message?.id), '笔记 ID 已用于 Codex 任务的回复。')
    recordMessage(next, message, nodes)
  }
  const management = patch.management
  if (management !== undefined) {
    if (management?.requestMessageId !== undefined) {
      requireValue(patch.message?.id === management.requestMessageId, '任务须与对应的讨论消息一起提交。')
    }
    try { next.management = applyManagementCommand(next, management, { executionPool, workerListeners, judgmentActor, automated,
      workerWriteback, executionRepositories, readHistorical }) }
    catch (error) {
      if (error instanceof ManagementError) throw new InputError(error.message)
      throw error
    }
  }
  if (managerAuthority && management) {
    const decisions=next.management.decisions
    const decision=decisions.at(-1)
    if (decisions.length > (project.management?.decisions.length ?? 0)) {
      decision.managerId = managerAuthority.managerId
      decision.managerBasis = managerAuthority.basis
    } else if (management.type==='cancel') {
      const record=next.management.tasks.find(t=>t.id===management.id).activity.at(-1)
      record.managerId=managerAuthority.managerId
      record.managerBasis=managerAuthority.basis
    }
    const policy=managerAuthority.enqueuePolicy, suggestion=decision?.proposal
    if(policy && management.type==='review' && suggestion && policy.capabilities.includes(suggestion.capability)) {
      next.management=applyManagementCommand(next,{type:'enqueue',id:'task:'+management.id.substring(8),
        decisionId:decision.id,estimatedTokens:policy.maxTaskTokens})
      // Only the new task triggers the next observation, not the model's decision record.
      next.management=observeManagementChanges(project,next)
    }
  }
  const completing = management?.type === 'complete' ? next.management.tasks.find(task => task.id === management.id) : undefined
  if (next.management && management?.type !== 'review') {
    next.management = observeManagementChanges(project, next, completing?.discussion && completing.id)
  }
  if (management?.type === 'review') publishManagementSuggestion(next, next.management.decisions.at(-1))
  if (completing?.discussion) recordDiscussionReply(next, management, nodes)
  return next
}
