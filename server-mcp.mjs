import { isDeepStrictEqual } from 'node:util'
import { InputError, resolveObject, titleOf } from './src/project.mjs'
import { buildResearchContext, drawingSummary } from './src/research-context.mjs'
import { maxSharedSelection, maxViewportDimension, scopeData, scopeTargetIds, viewportBounds, visibleScopeNodes } from './src/canvas-projection.mjs'
import { discussionMessagePath, maxMessageQuotes } from './src/discussion-citations.mjs'
import { discussionRunIndex, discussionRunSummary } from './src/discussion-runs.mjs'
import { assignableWorkers, assignmentMatchesWorker, availableWorkers, canSupervisePause, codexWriteTransport, idleCodexWorker,
  managementAgenda, managementProposalFeedback, managementResources, taskAssignmentCurrent, taskBasisChange, taskBasisOptions,
  taskInputsAvailable } from './src/management.mjs'
import { managementDecisionContent, managementSuggestionDecision } from './src/management-suggestions.mjs'
import { repositoryIRFiles, repositoryIRIndex } from './src/repository-ir.mjs'
import { repositoryDocumentation } from './src/repository-observation.mjs'
import { sdkBindingStatuses } from './src/repository-sdk.mjs'
import { canvasContext } from './server-canvas-context.mjs'
import { CollaborationError, isId } from './server-collaboration.mjs'
import { readExperimentRun, runProjectExperiment, validateExperimentRequest } from './server-experiments.mjs'
import { experimentEventLimit } from './src/experiment.mjs'
import { experimentSweepLimit } from './src/experiment-sweep.mjs'
import { activityLabels, activityTargetLimit } from './src/collaboration-activity.mjs'
import { maxWorkerAttemptTokens, workerFileKinds, workerProgressPhases } from './src/worker-progress.mjs'
import { taskWritebackScope } from './src/worker-writeback.mjs'

const protocols = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']
const serverInfo = { name: 'agentlivecanvas', title: 'Agentlivecanvas', version: '0.1.0' }
const capabilities = { tools: {} }
const toolTextLimit = 80_000
const dependencyPageLimit = 12
const sdkPageLimit = 4
const instructions = '围绕项目版本与对象 ID 共同研究。用 workbench_read 读取当前空间、选区或讨论，用 workbench_propose 把有明确依据的修改交给画布用户核对。新增卡片时除非用户明确要求重排，否则不要移动或改动已有卡片的位置与尺寸，只需为新卡挑选最合适的位置与尺寸（按正文行数计算，参考 Hero / 支柱 / 核心 / 轻证据四档；尺寸反映内容与语义地位，同级并列允许等尺度，不强凑档数）；带文字标注的连线须留足弧长（约 120–230px，按字数递增）防止标注截断；优先用留白分组，除非用户明确要求否则不新建 groups（详见 docs/CANVAS_LAYOUT_GUIDE.md）。'
const str = { type: 'string' }
const idType = { ...str, maxLength: 96, pattern: '^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$' }
const nullableId = { anyOf: [idType, { type: 'null' }] }
const actorType = { enum: ['agent', 'gpt', 'codex'] }
const pageFields = { offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 30 } }
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const experimentRequestFields = {
  revision: { type: 'integer', minimum: 0 }, nodeId: idType,
  referenceEvidenceId: { ...idType, description: '此实验的基线运行证据。单独传入时按原条件在当前实验复验，配合 sweep 时扫描存档的模型和操作。与 inputs、events 互斥。' },
  sweep: { ...object({ parameterId: idType, outputId: idType,
    sampleIndex: { type: 'integer', minimum: 0, maximum: experimentEventLimit,
      description: '测量的样本序号。0 为初始状态，省略则读取末样本。' },
    values: { type: 'array', items: { type: 'number' },
    minItems: 2, maxItems: experimentSweepLimit, uniqueItems: true } }, ['parameterId', 'outputId', 'values']),
    description: '扫描基线运行存档中的一个参数，保留其他条件和操作顺序。须提供 nodeId 和 referenceEvidenceId，省略 offset 和 limit。' },
  inputs: { type: 'object', additionalProperties: { type: 'number' }, description: '定步实验的参数值。省略时使用默认值。' },
  events: { type: 'array', maxItems: experimentEventLimit, description: '交互实验从初始状态执行的动作与参数调整。set-many 同步设置 2 至 12 个参数，仅记录一步。',
    items: { type: 'object', oneOf: [
      object({ type: { const: 'action' }, id: idType }, ['type', 'id']),
      object({ type: { const: 'set' }, id: idType, value: { type: 'number' } }, ['type', 'id', 'value']),
      object({ type: { const: 'set-many' }, values: { type: 'object', minProperties: 2, maxProperties: 12,
        propertyNames: idType, additionalProperties: { type: 'number' } } }, ['type', 'values']),
    ] } },
}
const rows = { type: 'array', items: { type: 'object', properties: { id: idType }, required: ['id'] } }
const ids = { type: 'array', items: idType }
const workerActions = {
  start: { required: ['workerId', 'revision', 'actor'] },
  resume: { required: ['revision', 'actor'] },
  context: { required: ['leaseId'] },
  renew: { required: ['leaseId'] },
  progress: { required: ['leaseId', 'progress'] },
  pause: { required: ['leaseId', 'revision', 'actor'], optional: ['usedTokens'] },
  complete: { required: ['leaseId', 'revision', 'actor', 'result'], optional: ['usedTokens', 'evidenceIds', 'writeback'] },
  fail: { required: ['leaseId', 'revision', 'actor', 'result'], optional: ['usedTokens', 'evidenceIds'] },
}
const workerCount = { type: 'integer', minimum: 0, maximum: 1_000_000 }
const workerTokenCount = { type: 'integer', minimum: 0, maximum: maxWorkerAttemptTokens }
const workerFields = {
  workerId: idType, leaseId: idType, revision: { type: 'integer', minimum: 0 }, actor: actorType,
  result: { ...str, minLength: 1, maxLength: 12_000, description: '执行结果或失败说明，可使用 Markdown。' },
  usedTokens: workerTokenCount, evidenceIds: { ...ids, maxItems: 64 },
  progress: object({ sequence: { type: 'integer', minimum: 1 }, phase: { enum: workerProgressPhases }, commands: workerCount,
    failedCommands: workerCount, tools: workerCount, usedTokens: workerTokenCount,
    files: { type: 'array', maxItems: 24, items: object({ path: { ...str, maxLength: 320, description: '项目相对路径。' },
      kind: { enum: workerFileKinds } }, ['path', 'kind']) },
  }, ['sequence', 'phase', 'commands', 'failedCommands', 'tools', 'files']),
  writeback: object({
    evidence: { type: 'array', maxItems: 6, items: object({ key: str, title: { ...str, maxLength: 160 }, text: { ...str, maxLength: 5000 },
      contextIds: { ...ids, maxItems: 12 }, url: { ...str, maxLength: 2048 } }, ['key', 'title', 'text']) },
    ir: { type: 'array', maxItems: 4, items: object({ objectId: idType,
      bindings: { type: 'array', maxItems: 6, items: { type: 'object' }, description: 'SDK 绑定，evidenceKey 可引用此次回写的证据代号。' },
      code: { type: 'array', maxItems: 6, items: { type: 'object' }, description: '仓库、版本和文件位置。' },
    }, ['objectId']) },
    experiments: { type: 'array', maxItems: 3, items: { ...object({ key: str, title: { ...str, maxLength: 160 },
      objectId: idType, definition: { type: 'object' }, contextIds: { ...ids, maxItems: 12 },
    }, ['key', 'definition']), oneOf: [{ required: ['title'] }, { required: ['objectId'], not: { required: ['contextIds'] } }] } },
  }),
}
const workerSchema = {
  ...object({ action: { enum: Object.keys(workerActions) }, taskId: idType, ...workerFields }, ['action', 'taskId']),
  oneOf: Object.entries(workerActions).map(([action, { required, optional = [] }]) => ({ required,
    properties: { action: { const: action }, ...Object.fromEntries(Object.keys(workerFields)
      .filter(field => !required.includes(field) && !optional.includes(field)).map(field => [field, false])) },
  })),
}
const message = object({ id: idType, text: str, contextIds: ids, threadId: idType,
  replyToMessageId: { ...idType, description: '可选。明确回复同一讨论中的已有消息。' },
  replyToMessageRevision: { type: 'integer', minimum: 0, description: '已有消息的 contextRevision，防止 ID 重用。与 replyToMessageId 同传。' },
  replyToMessageTime: { ...str, description: '已有消息的 ts，防止 ID 重用。与 replyToMessageId 同传。' },
  quoteMessageIds: { ...ids, maxItems: maxMessageQuotes, uniqueItems: true, description: '可选。只引用当前项目中存在的历史笔记 ID。' },
}, ['id', 'text', 'contextIds'])
const patchSchema = object({
  revision: { type: 'integer', minimum: 0 },
  outline: object({ title: { ...str, maxLength: 160 }, text: { ...str, maxLength: 120000 } }),
  nodes: { ...rows, description: '节点或对象实例，每项为部分字段更新。常用字段 id、parentId、sourceId、text、kind、format、drawing、media、sources、experiment。使用 workbench_read 查看现存结构。' },
  positions: { ...rows, description: '节点表现位置 id、x、y、w、h、angle、z、groups。新增卡片时除非用户明确要求重排，否则不移动已有卡片，只为新卡选择最合适的位置与尺寸；尺寸反映内容和语义地位，同级并列允许等尺度，不强凑档数；带文字标注的连线须留足弧长（约 120–230px，按字数递增）确保标注完整显示不被截断；优先用留白分组，除非用户明确要求否则不新建 groups（详见 docs/CANVAS_LAYOUT_GUIDE.md）。' },
  relations: { ...rows, description: '连接 id、from、to，可指定 label 与端口。' }, groups: rows,
  removeNodes: ids, removeRelations: ids, removeGroups: ids, removeMessages: ids,
  thread: object({ id: idType, title: str, contextIds: ids }, ['id', 'title', 'contextIds']),
  message,
  management: { type: 'object', description: '项目管理操作。AI 管理判断单独提交 type:"review"、独立 id 和 judgment。judgment.action 为 wait 或 suggest，reason 为理由，可给 contextIds。suggest 须指定 manager 模式给出的 candidateKey 或有依据的新机会 opportunity:{id,title,capability}。任务依据复核单独提交 type:"taskReview"、任务 id、独立 decisionId、observedRevision、disposition、reason，使用 manager 返回的 basisChange 与 basisOptions。任务派工单独提交 type:"assign"、任务 id、独立 decisionId、workerId、reason，使用 manager 中该任务的 availableWorkerIds。已有项目文件夹的工作区写入分配还须提供 executionRepositories 中的 id 和 bindingId，分别填入 repositoryId、repositoryBindingId。' +
    '对 manager 中 pauseAllowed 为 true 的任务建议暂停时，单独提交 type:"pause"、任务 id、独立 decisionId、reason。用户采纳后暂停该次运行并记录理由。' },
}, ['revision'])

function tool(name, description, inputSchema, readOnlyHint) {
  return { name, description, inputSchema, annotations: {
    readOnlyHint, destructiveHint: false, openWorldHint: false,
  } }
}

const catalog = [
  tool('workbench_projects', '列出本机工作台项目，取得相应 projectId。', object({}), true),
  tool('workbench_read', '按范围读取 Project World。outline 读取共用项目主旨；context 查看共享视角、选区及相关研究对象和讨论；proposal 查阅待审状态和人审回执；manager 读取管理议程、任务、依据及资源；management_history 分页列出管理判断，可按 decisionId 查阅当时持久化的依据；node 读取对象、SDK 绑定状态与管理建议来源；sdk 按 nodeId 分页读取 SDK 绑定及其版本依据；discussion 查看指定讨论；overview/space 查看空间对象；comparison 读取研究分支的改动与实验记录；experiment_run 按证据节点 ID 分页读取已归档实验的完整轨迹；repository 读取已保存的仓库摘录、IR 映射与依赖版本依据。', object({
    mode: { enum: ['overview', 'outline', 'space', 'node', 'relations', 'discussion', 'context', 'proposal', 'comparison', 'experiment_run', 'repository', 'sdk', 'manager', 'management_history'] },
    scopeId: { ...nullableId, description: 'context 可独立查看指定空间，null 为根空间。显式 participantId 优先。' },
    selectionIds: { ...ids, uniqueItems: true, maxItems: maxSharedSelection,
      description: 'context 模式显式读取 scopeId 空间中的画布实例或连线。须同时给 scopeId，不能与 participantId 或 nodeId 混用。' },
    nodeId: { ...idType, description: 'context 可直接聚焦对象或复用实例；node 的大型绘图通过 drawing.samples.nextOffset 续读；management_history 可查原始依据对象。' }, threadId: nullableId,
    messageId: { ...idType, description: 'discussion 模式精确读取一条已保存的笔记。可用 threadId 核对讨论；用 textOffset、textLength 续读正文。' },
    messageRevision: { type: 'integer', minimum: 0, description: '已有消息的 contextRevision，与 messageId 同传可核对版本。' },
    messageTime: { ...str, description: '已有消息的 ts，与 messageId 同传可核对消息身份。' },
    proposalId: { ...idType, description: 'proposal 模式查询指定提案；省略时分页读取当前项目的处理回执。' },
    reviewId: { ...idType, description: '与 proposalId 同传，查询指定审阅版本，适用于提案续审或 ID 重用。' },
    revision: { type: 'integer', minimum: 0, description: '仅用于 experiment_run 模式。用已采纳回执的 resolvedRevision 读取当时的实验轨迹。' },
    participantId: { ...idType, description: 'context 可主动读取指定参与者共享的视角。没有指定参与者、空间或对象时，优先人类用户的前台视角，再按最近操作选择。' }, ...pageFields,
    decisionId: { ...idType, description: 'management_history 模式下读取指定判断及其依据。' },
    textOffset: { type: 'integer', minimum: 0 }, textLength: { type: 'integer', minimum: 1, maximum: 20_000 },
    experimentId: { ...idType, description: 'comparison 可用此 ID 续读同一实验的记录。' },
    runOffset: { type: 'integer', minimum: 0 }, changeOffset: { type: 'integer', minimum: 0 },
    repositoryPath: { ...str, minLength: 1, maxLength: 1024, description: 'repository 模式下以 nodeId 指定观察对象，再给出已记录的文件路径。' },
    dependencyOffset: { type: 'integer', minimum: 0, description: 'repository 模式指定观察 nodeId 并查看文件索引时，独立分页读取依赖。' },
    dependencyLimit: { type: 'integer', minimum: 1, maximum: dependencyPageLimit, description: '每页依赖数量，默认为 8。' },
  }), true),
  tool('workbench_search', '搜索节点正文和标签。可以限定空间。', object({
    query: { ...str, minLength: 1, maxLength: 500 }, scopeId: nullableId, ...pageFields,
  }, ['query']), true),
  tool('workbench_presence', '用同一个 id 分享自己的协作视角、选区和活动。活动 30 秒后结束显示，camera 保留 5 分钟供用户主动跟随。用原 id 和 actor 发送 action:"leave" 可撤回视角。', { ...object({
    id: idType, actor: actorType, name: { ...str, maxLength: 100 }, scope: nullableId,
    action: { enum: ['leave'], description: '撤回共享时只提供 id、actor、action 和可选的 projectId。' },
    selection: { ...ids, maxItems: 200 }, status: { ...str, maxLength: 500 },
    activity: { description: '当前操作及本空间中的对象或连线 ID。操作结束时省略或设为 null。', anyOf: [
      object({ kind: { enum: Object.keys(activityLabels) }, ids: { ...ids, maxItems: activityTargetLimit } }, ['kind', 'ids']),
      { type: 'null' },
    ] },
    camera: object({ x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number', exclusiveMinimum: 0 } }, ['x', 'y', 'z']),
    viewport: object({ width: { type: 'number', exclusiveMinimum: 0, maximum: maxViewportDimension },
      height: { type: 'number', exclusiveMinimum: 0, maximum: maxViewportDimension } }, ['width', 'height']),
  }, ['id', 'actor']), oneOf: [{ required: ['scope', 'selection'] }, { required: ['action'] }] }, false),
  tool('workbench_screenshot', '查看指定参与者主动分享的近期画布截图。先用 workbench_read context 获得参与者 ID。', object({
    participantId: idType,
  }, ['participantId']), true),
  tool('workbench_run_experiment', '试运行实验定义、复验已存条件，或扫描基线记录中的一个参数。单次运行返回最终读数及可分页轨迹；扫描返回各档参数和数值指标末值。此操作只读。', {
    ...object({ ...experimentRequestFields, ...pageFields,
      definition: { type: 'object', description: '完整的便携实验定义（版本 1 至 4，JSON 不超过 128 KiB）。传入时省略 nodeId 和 referenceEvidenceId。' },
    }, ['revision']),
    oneOf: [{ required: ['nodeId'] }, { required: ['definition'], not: { anyOf: [{ required: ['referenceEvidenceId'] }, { required: ['sweep'] }] } }],
  }, true),
  tool('workbench_reply', '向总讨论或指定讨论写入 AI 回复并返回直达链接。使用读取所得 revision。可指定回复的原消息。', object({
    revision: { type: 'integer', minimum: 0 }, actor: actorType, message,
  }, ['revision', 'actor', 'message']), false),
  tool('workbench_worker', '执行已批准并分派给 MCP Worker 的研究任务。先在 manager 模式读取任务及当前 revision，再领取或继续任务，使用返回的租约读取固定依据、续期和报告进度。完成时可提交待人工审阅的证据、IR 或实验定义。', workerSchema, false),
  tool('workbench_propose', '提交待审修改。普通画布修改可以引用仍可读取的历史 revision；修订同一候选请保留 id 并提供其当前 reviewId，仅提交需要补充的字段。二选一提交 patch 或 experimentRun。', {
    ...object({ id: idType, actor: actorType, reviewId: { ...idType, description:'修订已有普通画布候选时使用当前 reviewId。保留该候选的其他修改，且使用最新项目 revision。' }, patch: patchSchema,
      experimentRun: object({ ...experimentRequestFields,
        question: object({ id: idType, meaning: { enum: ['supports', 'contradicts'] },
          targetId: { ...idType, description: '提供 referenceEvidenceId 时可选。扫描可指定该问题的候选解释；单轮复验可指定原记录关联的候选解释。省略则直接关联问题。' },
        }, ['id', 'meaning']),
      }, ['revision', 'nodeId']),
    }, ['id', 'actor']),
    oneOf: [{ required: ['patch'] }, { required: ['experimentRun'] }],
  }, false),
].map(item => item.name === 'workbench_projects' ? item : {
  ...item, inputSchema: { ...item.inputSchema, properties: { ...item.inputSchema.properties, projectId: idType } },
})

function requireValue(condition, message) {
  if (!condition) throw new InputError(message)
}

function page(rows, { offset = 0, limit = 12 } = {}, projectRow) {
  requireValue(Number.isSafeInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit > 0 && limit <= 30,
    'offset 须非负，limit 须为 1 至 30。')
  const items = rows.slice(offset, offset + limit)
  return { items: projectRow ? items.map(projectRow) : items, total: rows.length, offset, limit,
    nextOffset: offset + limit < rows.length ? offset + limit : null }
}

function boundedDiscussionResult(result) {
  if (JSON.stringify(result).length <= toolTextLimit) return result
  const page = { ...result.messages, items: [] }
  const compact = { ...result, messages: page }
  let available = toolTextLimit - JSON.stringify(compact).length - 32
  for (const item of result.messages.items) {
    const size = JSON.stringify(item).length + 1
    if (size > available) break
    page.items.push(item)
    available -= size
  }
  if (!page.items.length && result.messages.items.length) {
    const { text, contextIds, ...item } = result.messages.items[0]
    const preview = { ...item, text: text.slice(0, 3000).toWellFormed(), contextIds: contextIds.slice(0, 12),
      textTruncated: text.length > 3000, contextCount: contextIds.length }
    if (JSON.stringify(preview).length <= available) page.items.push(preview)
  }
  if (!page.items.length) return result
  page.limit = page.items.length
  const next = page.offset + page.items.length
  page.nextOffset = next < page.total ? next : null
  return compact
}

function readText(value, { textOffset = 0, textLength = 20_000 } = {}, maximum = 20_000) {
  requireValue(Number.isSafeInteger(textOffset) && textOffset >= 0 &&
    Number.isInteger(textLength) && textLength > 0 && textLength <= 20_000,
  'textOffset 须为非负整数，textLength 须为 1 至 20000。')
  const total = value.length
  const splitsCharacter = index => index > 0 && /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(value.slice(index - 1, index + 1))
  const start = splitsCharacter(textOffset) ? textOffset - 1 : textOffset
  const length = Math.min(textLength, maximum)
  let end = start + length
  if (splitsCharacter(end)) end += length === 1 ? 1 : -1
  return { text: value.slice(start, end).toWellFormed(),
    ...(end < total || textOffset > 0 ? { textPage: { textOffset: start, textLength: length, total,
      nextTextOffset: end < total ? end : null } } : {}) }
}

function readOutline(outline, args) {
  if (!outline) return { outline: null }
  const { text, textPage } = readText(outline.text, args)
  return { outline: { title: outline.title, text }, ...(textPage && { outlinePage: textPage }) }
}

function proposalReviewPath(projectId, { id, reviewId }) {
  return '/?' + new URLSearchParams({ projectId, proposal: id, ...(reviewId && { reviewId }) })
}

function mcpAssignment({ repository, ...assignment }) {
  return { ...assignment, ...(isId(repository?.id) && { repository: { id: repository.id } }) }
}

function mcpProposal(proposal) {
  const taskAssignment = proposal.managementReview?.taskAssignment
  return taskAssignment ? { ...proposal, managementReview: { ...proposal.managementReview, taskAssignment: mcpAssignment(taskAssignment) } } : proposal
}

function boundedContextResult(result) {
  if (JSON.stringify(result).length <= toolTextLimit) return result
  const snippet = (text, length) => text?.slice(0, length).toWellFormed()
  const compactParticipant = row => row && ({ ...row, name: snippet(row.name, 36), status: snippet(row.status, 36),
    selection: row.selection.slice(0, 2),
    activity: row.activity && { ...row.activity, ids: row.activity.ids.slice(0, 2) },
    screenshot: row.screenshot && { ...row.screenshot, selection: row.screenshot.selection.slice(0, 2) },
    execution: row.execution && { ...row.execution, files: row.execution.files.slice(0, 1), fileCount: row.execution.files.length },
  })
  const compactPage = (original, compactItem) => {
    const limit = Math.min(original.limit, 6)
    const items = original.items.slice(0, limit).map(compactItem)
    const next = original.offset + items.length
    return { ...original, limit, items, nextOffset: next < original.total ? next : null }
  }
  const compactNode = ({ id, parentId, sourceId, kind, title, excerpt, position, semanticStatus, drawingType, drawingSummary }) =>
    ({ id, parentId, sourceId, kind, title: snippet(title, 64), excerpt: snippet(excerpt, 64), position, semanticStatus,
      drawingType, drawingSummary })
  const compactProposal = ({ changes, affectedViews, impact, managementReview, relationEndpoints, ...row }) => ({
    ...row, changeCount: changes.length, changes: changes.slice(0, 1).map(change => ({ ...change, title: snippet(change.title, 64) })),
    ...(changes[0]?.collection === 'relations' && Object.hasOwn(relationEndpoints ?? {}, changes[0].id) &&
      { relationEndpoints: { [changes[0].id]: relationEndpoints[changes[0].id] } }),
    ...(managementReview && { managementReview: { ...managementReview, reason: snippet(managementReview.reason, 180),
      contextIds: managementReview.contextIds.slice(0, 2) } }),
    affectedViews: affectedViews.slice(0, 1), impact: { changed: impact.changed.slice(0, 1),
      affected: impact.affected.slice(0, 1), reactivatable: impact.reactivatable.slice(0, 1) },
  })
  return { ...result, previewsTruncated: true, participant: compactParticipant(result.participant),
    participants: result.participants.map(compactParticipant), proposals: compactPage(result.proposals, compactProposal),
    selection: compactPage(result.selection, compactNode), space: compactPage(result.space, compactNode),
    ...(result.viewport && { viewport: { ...result.viewport, objects: compactPage(result.viewport.objects, compactNode) } }),
    ...(result.selectedRelations && { selectedRelations: compactPage(result.selectedRelations, ({ id, from, to, label }) =>
      ({ id, from, to, label: snippet(label, 64) })) }) }
}

function readRepository(world, args) {
  const { nodeId, repositoryPath, dependencyOffset, dependencyLimit } = args
  const observations = repositoryIRIndex(world.nodes)
  const info = ({ node }) => ({ id: node.id, name: node.semantic.repository.name, title: titleOf(node).slice(0, 160).toWellFormed(),
    observedAt: node.semantic.observedAt, gitHead: node.semantic.repository.revision })
  if (nodeId === undefined) {
    requireValue(repositoryPath === undefined && dependencyOffset === undefined && dependencyLimit === undefined,
      '请指定仓库观察的 nodeId。')
    return { observations: page([...observations.values()], args, info) }
  }
  const node = world.nodes.find(item => item.id === nodeId)
  const observation = observations.get(node?.sourceId ?? nodeId)
  requireValue(observation, '找不到该仓库观察。')
  const files = repositoryIRFiles(observation)
  const fileSummary = ({ path, file, mappedFile, excerpt, excerptTruncated, mappings }) => ({ path,
    size: file?.bytes, modifiedAt: file?.modifiedAt, hasExcerpt: excerpt !== undefined, excerptTruncated,
    mappingCount: mappings.length, ...(mappedFile && { mappedStatus: mappedFile.status, contentChecked: Boolean(mappedFile.digest) }) })
  if (repositoryPath === undefined) {
    const { layout, npmScripts } = observation.node.semantic.repository
    const limit = dependencyLimit ?? 8
    requireValue(Number.isInteger(limit) && limit >= 1 && limit <= dependencyPageLimit, 'dependencyLimit 须为 1 至 12。')
    const dependencies = page(observation.node.semantic.repository.dependencies ?? [], { offset: dependencyOffset, limit },
      ({ name, version, development, ecosystem = 'npm', declaredAt, locked, installed }) =>
        ({ name, version, development, ecosystem, declaredAt, locked, installed }))
    return { observation: info(observation), files: page(files, args, fileSummary), dependencies,
      ...(layout && { layout: { ...page(layout.entries, args), truncated: Boolean(layout.truncated) } }),
      ...(npmScripts?.length && { npmScripts }),
      documentation: repositoryDocumentation(observation.node) }
  }
  requireValue(typeof repositoryPath === 'string' && repositoryPath.length <= 1024, '请选择已记录的文件路径。')
  const recorded = files.find(file => file.path === repositoryPath)
  requireValue(recorded, '找不到此路径的已记录观察。')
  const { anchors, location, excerpt, mappings } = recorded
  const limit = args.limit ?? 8
  requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 30, 'limit 须为 1 至 30。')
  const paging = { offset: args.offset, limit: Math.min(8, limit) }
  return { observation: info(observation), file: { ...fileSummary(recorded), location, excerpt,
    anchors: page(anchors, paging), mappings: page(mappings, paging, ({ node, location, revision, modifiedAfterCheck }) => ({
      nodeId: node.id, location, revision, modifiedAfterCheck,
    })) } }
}

function readSdkBindings(nodes, bindings, { offset, limit = sdkPageLimit } = {}, budget = toolTextLimit - 4096) {
  requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 30, 'limit 须为 1 至 30。')
  const requested = page(bindings, { offset, limit: Math.min(limit, sdkPageLimit) })
  const statuses = sdkBindingStatuses(nodes, requested.items)
  const items = []
  let size = 0
  for (const [index, binding] of requested.items.entries()) {
    const row = { binding, status: statuses[index] }
    size += JSON.stringify(row).length
    if (size > budget) break
    items.push(row)
  }
  if (items.length === requested.items.length) return { ...requested, items }
  return { ...requested, items, limit: items.length, nextOffset: requested.offset + items.length }
}

function managerTask(task) {
  const { id, title, status, capability, scopeId, contextIds, workerId, basisRevision, assignment, estimatedTokens, usedTokens } = task
  const change = taskBasisChange(task)
  return { id, title, status, capability, scopeId, contextIds: contextIds.slice(0, 8), contextCount: contextIds.length,
    workerId, basisRevision, estimatedTokens, usedTokens,
    ...(task.discussion && { discussion: true }), ...(canSupervisePause(task) && { pauseAllowed: true }),
    ...(assignment && { assignment: mcpAssignment(assignment) }), ...(change && {
      basisChange: { ...change, contextIds: change.contextIds.slice(0, 8),
        ...(change.expiredIds && { expiredIds: change.expiredIds.slice(0, 8) }) },
      basisOptions: taskBasisOptions(task),
    }) }
}

function workerCommand({ projectId: _projectId, ...command }) {
  const { action, taskId } = command
  requireValue(typeof action === 'string' && Object.hasOwn(workerActions, action) && isId(taskId), '请提供有效的 Worker 操作和任务 ID。')
  const { required, optional = [] } = workerActions[action]
  requireValue(required.every(key => Object.hasOwn(command, key)) &&
    Object.keys(command).every(key => ['action', 'taskId', ...required, ...optional].includes(key)),
  'Worker 操作的参数不完整或包含多余字段。')
  return command
}

function workerToolResult(projectId, action, receipt) {
  if (action === 'renew') return { projectId, expiresAt: receipt.expiresAt }
  if (action === 'progress') return { projectId, recorded: receipt.recorded }
  if (action === 'context') {
    const { revision, expiresAt, task, basis } = receipt
    const decision = basis.management?.decisions.find(row => row.id === task.assignment?.decisionId)
    const context = buildResearchContext(basis, { scopeId: task.scopeId, selectionIds: task.contextIds })
    return { projectId, revision, expiresAt, task: managerTask(task), context, writebackScope: taskWritebackScope(basis, task),
      ...(decision?.reason && { assignmentReason: decision.reason.slice(0, 1200).toWellFormed() }) }
  }
  const { revision, taskId, workerId, status, basisRevision } = receipt
  return { projectId, revision, taskId, workerId, status, basisRevision,
    ...(action === 'start' || action === 'resume' ? { leaseId: receipt.leaseId, expiresAt: receipt.expiresAt }
      : { writebackPending: receipt.writebackPending }) }
}

function managerDispatch(management, task, nodes, listeners, pool, executionRepositories) {
  const assigned = taskAssignmentCurrent(management, task, executionRepositories)
  const candidates = assigned ? [] : assignableWorkers(management, task, nodes, executionRepositories)
  const claimable = task.status === 'queued' && !taskBasisChange(task) && taskInputsAvailable(task, nodes) && pool?.available !== 0
  const reachable = claimable ? (task.discussion || assigned
    ? availableWorkers(management, task).filter(worker => task.discussion || assignmentMatchesWorker(task.assignment, worker))
    : candidates) : []
  const ready = new Set(reachable.filter(worker => idleCodexWorker(worker, task, listeners) &&
    (worker.environment !== codexWriteTransport || !executionRepositories?.length || assigned)).map(worker => worker.id))
  const available = candidates.map(worker => worker.id)
  const availableWorkerIds = [...available.filter(id => ready.has(id)), ...available.filter(id => !ready.has(id))].slice(0, 6)
  return { ...(availableWorkerIds.length && { availableWorkerIds }),
    ...(task.status === 'queued' && { readyWorkerIds: [...ready].slice(0, 6) }) }
}

export function managerSnapshot(world, collaboration, args, pool, executionRepositories, readHistorical) {
  const { participants, workerListeners } = collaboration.snapshot(world.revision, world)
  const { candidates, decision } = managementAgenda(world, { executionPool: pool, workerListeners, executionRepositories,
    readHistorical: readHistorical && (revision => readHistorical(world, revision)) })
  const management = world.management
  const paging = { ...args, limit: args.limit === undefined ? 8 : Math.min(args.limit, 8) }
  requireValue(args.limit === undefined || (Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 30), 'limit 须为 1 至 30。')
  const agenda = page(candidates, paging, ({ contextIds, ...candidate }) =>
    ({ ...candidate, contextIds: contextIds.slice(0, 8), contextCount: contextIds.length }))
  const principles = page(world.nodes.filter(node => !node.sourceId && ['requirement', 'constraint', 'decision'].includes(node.kind) &&
    node.semantic?.status !== 'rejected'), paging, node => ({
    id: node.id, scopeId: node.parentId, kind: node.kind, status: node.semantic?.status,
    title: titleOf(node).slice(0, 140).toWellFormed(), excerpt: node.text?.slice(0, 320).toWellFormed(),
  }))
  const listeners = new Map(workerListeners.map(row => [row.workerId, row]))
  const attention = participants.filter(person => person.actor === 'user')
    .slice(0, 6).map(({ scope, selection }) => ({ scope, selection: selection.slice(0, 6) }))
  const emphasis = [...new Set([
    ...attention.flatMap(({ scope, selection }) => [...selection, scope]).filter(Boolean),
    ...agenda.items.flatMap(candidate => candidate.contextIds),
    ...principles.items.map(node => node.id),
  ])].slice(0, 12)
  const tasks = management?.tasks ?? []
  const nodes = new Set(world.nodes.map(node => node.id))
  const repositoryNames = new Map(world.nodes.filter(node => node.semantic?.repository)
    .map(node => [node.id, node.semantic.repository.name]))
  const pendingReview = new Set(candidates.map(candidate => candidate.taskId))
  const open = tasks.filter(task => ['running', 'paused', 'queued'].includes(task.status) || pendingReview.has(task.id))
    .sort((left, right) => (left.status === 'queued') - (right.status === 'queued'))
  const { running, workerUsage, ...resources } = managementResources(management)
  const last = management?.decisions.at(-1)
  const observation = management?.observation ?? management?.decisions.findLast(row=>row.automated)?.observation
  const touched = new Set(observation?.taskIds ?? [])
  const outcomes = tasks.filter(task=>touched.has(task.id) && task.result).slice(-8).map(task=>({
    taskId:task.id, status:task.status, basisRevision:task.result.basisRevision, at:task.result.at,
    // A worker report is a receipt; it is not necessarily a verified finding.
    report:task.result.text?.slice(0,600), evidenceIds:task.result.evidenceIds?.slice(0,8),
    ...(task.result.writeback && {candidateWriteback:task.result.writeback.appliedRevision===undefined}),
  }))
  const feedback = managementProposalFeedback(management).slice(0, 6).map(row => ({
    id: row.id, key: row.proposal.key, title: row.proposal.title, basisRevision: row.basisRevision,
    feedback: { ...row.feedback, note: row.feedback.note?.slice(0, 320).toWellFormed() },
  }))
  return {
    recommended: decision, agenda, principles, context: buildResearchContext(world, { scopeId: args.scopeId, selectionIds: emphasis }),
    attention, feedback, ...(outcomes.length && {outcomes}),
    tasks: page(open, paging, task => ({ ...managerTask(task), ...managerDispatch(management, task, nodes, listeners, pool, executionRepositories) })),
    ...(executionRepositories?.length && { executionRepositories: page(executionRepositories, paging,
      ({ id, bindingId }) => ({ id, bindingId, name: repositoryNames.get(id) })) }),
    workers: page(management?.workers ?? [], paging, ({ id, name, model, environment, dispatch, capabilities, scopeIds, concurrency, tokenBudget }) => {
      const { running = 0, usedTokens = 0, reservedTokens = 0 } = workerUsage.get(id) ?? {}
      return { id, name, model, environment, dispatch, capabilities, scopeIds: scopeIds.slice(0, 8), concurrency,
        running, tokenBudget: tokenBudget ?? null, usedTokens, reservedTokens, listener: listeners.get(id) }
    }),
    resources: { ...resources, running: running.length, ...(pool && { shared: {
      limit: pool.limit, active: pool.active, draining: pool.draining, available: pool.available,
    } }) },
    ...(last && { lastDecision: { id: last.id, basisRevision: last.basisRevision, action: last.action, reason: last.reason,
      author: last.author, feedback: last.feedback } }),
    ...(observation && { observation: { firstRevision: observation.firstRevision, lastRevision: observation.lastRevision,
      outlineChanged: observation.outlineChanged, resourcesChanged: observation.resourcesChanged,
      objectIds: observation.objectIds.slice(0, 12), objectCount: observation.objectIds.length,
      taskIds: observation.taskIds?.slice(0, 8), workerIds: observation.workerIds?.slice(0, 8),
      messageIds: observation.messageIds?.slice(0, 8), threadIds: observation.threadIds?.slice(0, 8) } }),
  }
}

function decisionSummary({ id, action, at, basisRevision, reason, author, proposal, taskReview, taskAssignment, taskPause }) {
  const clip = (value, length) => typeof value === 'string' ? value.slice(0, length).toWellFormed() : undefined
  return { id, action: clip(action, 24), at: clip(at, 50), basisRevision: Number.isSafeInteger(basisRevision) ? basisRevision : null,
    reason: clip(reason, 320), author: clip(author, 16),
    ...(proposal && { proposal: { key: clip(proposal.key, 1200), title: clip(proposal.title, 160),
      boardNodeId: isId(proposal.boardNodeId) ? proposal.boardNodeId : undefined } }),
    ...(taskReview && { taskReview: { taskId: clip(taskReview.taskId, 96), disposition: clip(taskReview.disposition, 16) } }),
    ...(taskPause && { taskPause: { taskId: clip(taskPause.taskId, 96), workerId: clip(taskPause.workerId, 96) } }),
    ...(taskAssignment && { taskAssignment: { taskId: clip(taskAssignment.taskId, 96), workerId: clip(taskAssignment.workerId, 96),
      ...(isId(taskAssignment.repository?.id) && { repository: { id: taskAssignment.repository.id } }) } }),
  }
}

export function decisionBirth(world, decision, readHistorical) {
  const { id, at, basisRevision } = decision
  if (!Number.isSafeInteger(basisRevision) || basisRevision < 0 || basisRevision >= world.revision) return
  const basis = readHistorical(world, basisRevision)
  const recorded = readHistorical(world, basisRevision + 1)
  if (!basis || !recorded || basis.management?.decisions.some(row => row.id === id)) return
  const original = recorded.management?.decisions.find(row => row.id === id && row.at === at && row.basisRevision === basisRevision)
  if (original) return { basis, recorded, original }
}

function historicalDiscussion(basis, args, { messageIds, threadIds } = {}) {
  if (!messageIds?.length && !threadIds?.length) return
  const messages = (basis.messages ?? []).filter(message => messageIds?.includes(message.id))
  const threads = (basis.threads ?? []).filter(thread => threadIds?.includes(thread.id))
  const paging = { offset: args.offset, limit: Math.min(args.limit ?? 6, 6) }
  return {
    messages: page(messages, paging, ({ id, sender, ts, threadId, text }) =>
      ({ id, sender, ts, threadId, text: text.slice(0, 320).toWellFormed(), textTruncated: text.length > 320 })),
    threads: page(threads, paging, ({ id, title, createdAt }) => ({ id, title, createdAt })),
  }
}

function managementHistory(world, args, readHistorical) {
  const project = { id: world.id, title: world.title, revision: world.revision }
  const decisions = world.management?.decisions ?? []
  const { decisionId, nodeId, textLength = 4_000 } = args
  if (decisionId === undefined) {
    requireValue(nodeId === undefined, '请先指定历史判断 decisionId。')
    return { project, decisions: page(decisions.toReversed(), args, decisionSummary) }
  }
  requireValue(isId(decisionId), '管理判断 ID 无效。')
  const latest = decisions.find(row => row.id === decisionId)
  requireValue(latest, '找不到该管理判断。')
  const entry = decisionBirth(world, latest, readHistorical)
  if (!entry) {
    const decision = decisionSummary(latest)
    return { project, decision, basis: { revision: decision.basisRevision, available: false, reason: 'missing-local-history' } }
  }
  const { basis, recorded, original } = entry
  const { management: previousManagement, revision } = basis
  const { revision: recordedRevision } = recorded
  const { observation, taskAssignment, ...rest } = original
  const decision = { ...rest, ...(taskAssignment && { taskAssignment: mcpAssignment(taskAssignment) }),
    ...(observation && { observation: Object.fromEntries(Object.entries(observation)
    .map(([key, value]) => [key, Array.isArray(value) ? page(value, args) : value])) }) }
  const result = { project, recordedRevision, decision, ...(latest.feedback && { feedback: latest.feedback }) }
  if (!isDeepStrictEqual(managementDecisionContent(basis), managementDecisionContent(recorded, { basis, decision: original }))) {
    return { ...result, basis: { revision, available: false, reason: 'compound-revision' } }
  }

  requireValue(Number.isInteger(textLength) && textLength >= 1 && textLength <= 20_000, 'textLength 须为 1 至 20000。')
  const textArgs = { textOffset: args.textOffset, textLength: Math.min(textLength, 4_000) }
  const taskId = original.taskReview?.taskId ?? original.taskAssignment?.taskId ?? original.taskPause?.taskId
  const task = previousManagement?.tasks.find(row => row.id === taskId)
  let scopeId = task?.scopeId ?? null
  let selectionIds = [...(original.contextIds ?? []), ...(original.proposal?.contextIds ?? []),
    ...(task?.contextIds ?? []), ...(original.taskReview?.observed.contextIds ?? []),
    ...(observation?.expiredIds ?? []), ...(observation?.objectIds ?? [])]
  let view
  if (nodeId !== undefined) {
    const nodes = new Map(basis.nodes.map(node => [node.id, node]))
    const node = nodes.get(nodeId)
    requireValue(node, '该判断依据版本没有此对象。')
    const object = resolveObject(node, nodes)
    selectionIds = [node.id]
    scopeId = node.parentId
    const position = basis.positions.find(row => row.id === nodeId)
    view = { node: { id: node.id, objectId: node.sourceId ?? node.id, kind: object.kind, parentId: scopeId, position,
      ...readText(object.text ?? '', textArgs) } }
  } else view = readOutline(basis.outline, textArgs)
  return { ...result, basis: { available: true, revision, ...view,
    context: buildResearchContext(basis, { selectionIds, scopeId, now: Date.parse(original.at) }),
    ...(task && { task: managerTask(task) }), observedDiscussion: historicalDiscussion(basis, args, observation) } }
}

function readDrawing(drawing, args) {
  if (drawing?.points?.length > 120) {
    const { points, ...details } = drawing
    return { ...details, samples: page(points, args) }
  }
  if (drawing?.anchors?.length > 120) {
    const { anchors, ...details } = drawing
    return { ...details, samples: page(anchors, args) }
  }
  if (drawing?.rings?.reduce((count, ring) => count + ring.length, 0) > 120) {
    const { rings, ...details } = drawing
    const vertices = rings.flatMap((ring, ringIndex) => ring.map((point, index) => ({ ringIndex, index, point })))
    return { ...details, ringCount: rings.length, samples: page(vertices, args) }
  }
  return drawing
}

function projectRead(world, collaboration, args, searching = false, executionPool, executionRepositories, readHistorical, readContextAuthority) {
  const { id, title, schemaVersion, revision, nodes, positions, relations, messages } = world
  const project = { id, title, schemaVersion, revision }
  const { mode = 'overview', scopeId = null, nodeId, threadId, participantId, messageId, proposalId, reviewId, selectionIds } = args
  const { messageRevision, messageTime } = args
  const byId = new Map(nodes.map(node => [node.id, node]))
  const location = new Map(positions.map(position => [position.id, position]))
  requireValue(scopeId === null || byId.has(scopeId), '找不到该空间。')
  requireValue(nodeId === undefined || byId.has(nodeId), '找不到该节点。')
  requireValue(messageId === undefined || (mode === 'discussion' && isId(messageId)), 'messageId 须为有效的讨论笔记 ID。')
  requireValue(messageRevision === undefined || (messageId && Number.isSafeInteger(messageRevision) && messageRevision >= 0),
    'messageRevision 须为与 messageId 同时给出的消息版本。')
  requireValue(messageTime === undefined || (messageId && typeof messageTime === 'string' && Number.isFinite(Date.parse(messageTime))),
    'messageTime 须为与 messageId 同时给出的消息时间。')
  requireValue(proposalId === undefined || (mode === 'proposal' && isId(proposalId)), 'proposalId 须为有效的提案 ID。')
  requireValue(reviewId === undefined || (mode === 'proposal' && proposalId !== undefined && isId(reviewId)),
    'reviewId 须和有效的 proposalId 一同提供。')
  if (selectionIds !== undefined) {
    requireValue(mode === 'context' && Object.hasOwn(args, 'scopeId') && nodeId === undefined && participantId === undefined,
      'selectionIds 须在 context 模式与 scopeId 同传，并单独指定选区。')
    requireValue(Array.isArray(selectionIds) && selectionIds.length <= maxSharedSelection && selectionIds.every(isId) &&
      new Set(selectionIds).size === selectionIds.length, '选区须包含最多 200 个不同的有效 ID。')
  }
  const children = (scope) => nodes.filter(node => node.parentId === scope)
  const usesObject = (ids, node) => ids.some(id => id === node.id ||
    ((byId.get(id)?.sourceId ?? id) === (node.sourceId ?? node.id)))
  const references = (message) => nodeId === undefined || usesObject(message.contextIds, byId.get(nodeId))
  const record = (node, full = false) => {
    const content = resolveObject(node, byId)
    const { text, media, experiment, experimentRun, drawing, sources, semantic, ...row } = content
    const base = { ...row, id: node.id, parentId: node.parentId, title: titleOf(content),
      position: location.get(node.id), hasMedia: Boolean(media), hasExperiment: Boolean(experiment),
      hasExperimentRun: Boolean(experimentRun), sourceCount: sources?.length ?? 0, drawingType: drawing?.type,
      ...(drawing && { drawingSummary: drawingSummary(drawing, content.color) }) }
    if (!full) return { ...base, excerpt: text?.slice(0, 400), semanticStatus: semantic?.status }
    const suggestionDecision = content.suggestion && managementSuggestionDecision(world, byId.get(node.sourceId) ?? node)
    return { ...base, text, media, experiment, experimentRun, sources, semantic, drawing: readDrawing(drawing, args),
      ...(suggestionDecision && { suggestionDecision: { id: suggestionDecision.id, basisRevision: suggestionDecision.basisRevision } }) }
  }
  const threads = world.threads ?? []
  if (searching) {
    requireValue(typeof args.query === 'string' && args.query.trim() && args.query.length <= 500, '关键词须为 1 至 500 字符。')
    const query = args.query.trim().toLowerCase()
    const matches = (Object.hasOwn(args, 'scopeId') ? children(scopeId) : nodes).filter(node => {
      const { text = '', tags = [] } = resolveObject(node, byId)
      return [text, ...tags].some(value => value.toLowerCase().includes(query))
    })
    return { project, nodes: page(matches, args, node => record(node)) }
  }
  switch (mode) {
    case 'manager':
      return { project, ...managerSnapshot(world, collaboration, args, executionPool?.(), executionRepositories?.(world), readHistorical) }
    case 'proposal': {
      if (proposalId === undefined) return { project, receipts: collaboration.proposalReceipts({ offset: args.offset, limit: args.limit }) }
      const proposal = collaboration.proposalStatus(proposalId, reviewId)
      return { project, proposal: { ...proposal, reviewPath: proposalReviewPath(id, proposal) } }
    }
    case 'outline':
      return { project, ...readOutline(world.outline, args) }
    case 'repository':
      return { project, ...readRepository(world, args) }
    case 'experiment_run':
      return { project, experimentRun: readExperimentRun(world, args) }
    case 'sdk': {
      requireValue(nodeId !== undefined, '请指定含 SDK 绑定的 nodeId。')
      const node = resolveObject(byId.get(nodeId), byId)
      return { project, nodeId, objectId: node.sourceId ?? node.id,
        sdkBindings: readSdkBindings(nodes, node.semantic?.ir?.bindings ?? [], args) }
    }
    case 'overview':
    case 'space': {
      const scope = mode === 'overview' ? null : scopeId
      const objects = children(scope)
      const scopedIds = new Set(objects.map(node => node.id))
      const groups = (world.groups ?? []).filter(group => group.scope === scope)
      return { project, ...(mode === 'overview' ? readOutline(world.outline, { textLength: 2000 }) : {}), scope,
        nodes: page(objects, args, node => record(node)), groups: page(groups, args),
        counts: { nodes: nodes.length, relations: relations.length, messages: messages.length,
          threads: threads.length, scopeRelations: relations.filter(r => scopedIds.has(r.from) || scopedIds.has(r.to)).length } }
    }
    case 'node': {
      requireValue(nodeId !== undefined, '请指定 nodeId。')
      const node = byId.get(nodeId)
      const objectId = node.sourceId ?? node.id
      const appearances = nodes.filter(row => (row.sourceId ?? row.id) === objectId)
      const detail = record(node, true)
      if (detail.experimentRun && JSON.stringify(detail.experimentRun).length > 35_000) {
        const { version, recordedAt, definition, inputs, series } = detail.experimentRun
        detail.experimentRun = { version, recordedAt, definition, inputs, sampleCount: series[0].values.length,
          next: { mode: 'experiment_run', projectId: world.id, nodeId } }
      }
      const bindings = detail.semantic?.ir?.bindings
      const result = { project, node: detail,
        appearances: page(appearances.map(({ id, parentId }) => ({ id, parentId, position: location.get(id) })), args),
        children: page(children(nodeId), args, child => record(child)),
        relations: page(relations.filter(row => row.from === nodeId || row.to === nodeId), args),
        discussionIds: page(messages.filter(references).map(row => row.id), args),
        threads: page(threads.filter(thread => usesObject(thread.contextIds, node)), args) }
      if (!bindings) return result
      const statuses = []
      const ir = { ...detail.semantic.ir, bindings: [] }
      detail.semantic = { ...detail.semantic, ir }
      const withSdk = { ...result, sdkBindingStatuses: statuses, sdkBindingTotal: bindings.length }
      const budget = toolTextLimit - JSON.stringify(withSdk).length
      for (const { binding, status } of readSdkBindings(nodes, bindings, {}, budget).items) {
        ir.bindings.push(binding)
        statuses.push(status)
      }
      return withSdk
    }
    case 'relations': {
      const scopeRelations = relations.filter(row => nodeId === undefined
        ? [row.from, row.to].some(id => byId.get(id)?.parentId === scopeId)
        : [row.from, row.to].includes(nodeId))
      return { project, relations: page(scopeRelations, args) }
    }
    case 'discussion': {
      requireValue(threadId == null || threads.some(thread => thread.id === threadId), '找不到该讨论。')
      const included = row => references(row) && (threadId === undefined || (row.threadId ?? null) === threadId)
      const target = messageId === undefined ? undefined : messages.find(row => row.id === messageId && included(row))
      requireValue(messageId === undefined || target, '指定范围内没有该讨论笔记。')
      requireValue(!target || (messageRevision === undefined || target.contextRevision === messageRevision) &&
        (messageTime === undefined || target.ts === messageTime), '该讨论笔记已变更或删除，请重新读取讨论。')
      const runs = discussionRunIndex(world)
      const withRun = row => {
        const run = runs.get(row.id)
        return run ? { ...row, codexRun: discussionRunSummary(run) } : row
      }
      if (target) {
        const { text, textPage } = readText(target.text, args, 4_000)
        const { items: contextIds, ...contextPage } = page(target.contextIds, args)
        return { project, message: { ...withRun(target), text, contextIds }, discussionPath: discussionMessagePath(id, target),
          ...(textPage && { messagePage: textPage }),
          ...(contextPage.offset > 0 || contextPage.nextOffset !== null ? { contextPage } : {}) }
      }
      return boundedDiscussionResult({ project, threads: page(threads.filter(thread => nodeId === undefined || usesObject(thread.contextIds, byId.get(nodeId))), args),
        messages: page(messages.filter(included).reverse(), args, withRun) })
    }
    case 'context': {
      const { participants, proposals } = collaboration.snapshot(revision, world)
      const explicitScope = Object.hasOwn(args, 'scopeId')
      const useHumanView = participantId === undefined && !explicitScope && nodeId === undefined
      const participant = useHumanView ? participants.find(row => row.actor === 'user')
        : participants.find(row => row.id === participantId)
      requireValue(participantId === undefined || participant, '该参与者当前未共享协作状态。')
      let scope = scopeId
      if (participant) scope = byId.has(participant.scope) ? participant.scope : null
      else if (!explicitScope && nodeId !== undefined) scope = byId.get(nodeId).parentId
      const space = scopeData(world, scope)
      const visibleIds = selectionIds !== undefined ? scopeTargetIds(space) : undefined
      const unavailable = selectionIds?.filter(id => !visibleIds.has(id))
      const selected = selectionIds?.filter(id => visibleIds.has(id)) ?? (nodeId === undefined ? participant?.selection ?? [] : [nodeId])
      const selection = selected.filter(id => byId.has(id))
      const selectedIds = new Set(selected)
      const selectedRelations = space.relations.filter(relation => selectedIds.has(relation.id))
      const bounds = participant?.scope === scope ? viewportBounds(participant.camera, participant.viewport) : undefined
      const visible = bounds ? visibleScopeNodes(space, bounds) : []
      const local = canvasContext(world, { scopeId: scope, selectionIds: selected, viewportIds: visible.map(node => node.id),
        rootScope: explicitScope || Boolean(participant), collaboration: { proposals, participants }, authority: readContextAuthority?.() })
      return boundedContextResult({ project, participant, participants, proposals: page(proposals, args, mcpProposal),
        selection: page(selection, args, id => record(byId.get(id))),
        ...(unavailable?.length && { unavailableSelectionIds: page(unavailable, args) }),
        ...(selectedRelations.length && { selectedRelations: page(selectedRelations, args) }),
        ...(bounds && { viewport: { size: participant.viewport, bounds, objects: page(visible, args, node => record(node)) } }),
        space: page(space.nodes, args, node => record(node)), ...local })
    }
    default: throw new InputError('未知读取模式。')
  }
}

function toolResult(payload, images = []) {
  const text = JSON.stringify(payload)
  const display = text.length <= toolTextLimit ? text : JSON.stringify({
    error: '工具结果过大。请缩小分页范围、按单个节点读取或用截图工具读取图片。',
  })
  const structuredContent = text.length <= toolTextLimit ? payload : JSON.parse(display)
  return { content: [...images, { type: 'text', text: display }], structuredContent, isError: Boolean(structuredContent.error) }
}

function branchComparison(readBranchComparison, id, args) {
  const { offset, experimentId, runOffset, changeOffset, limit = 3 } = args
  requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 30, 'limit 须为 1 至 30。')
  const { changes, experiments, ...comparison } = readBranchComparison(id, { offset, experimentId,
    runOffset, limit: Math.min(3, limit), runLimit: 2 })
  function compactSide({ runs, ...side }) {
    return { ...side, runs: runs.map(({ events, eventsOmitted, outputs, ...run }) => {
      const preview = events?.length > 8 ? [...events.slice(0, 4), ...events.slice(-4)] : events
      return { ...run,
        ...(preview && { events: preview, eventsOmitted: run.eventCount - preview.length }),
        outputs: outputs.map(({ value, ...output }) => ({ ...output, value: Array.isArray(value)
          ? { components: value.length, min: Math.min(...value), max: Math.max(...value) } : value })) }
    }) }
  }
  return { ...comparison, changes: page(changes, { offset: changeOffset, limit: 12 }, ({ diff, ...change }) => change),
    experiments: experiments.map(({ original, branch, ...experiment }) => ({ ...experiment,
      original: compactSide(original), branch: compactSide(branch) })) }
}

function scopedTools(tools, projectId) {
  const projectIdSchema = { ...idType, enum: [projectId], description: '此 MCP 地址连接的项目，可以省略。' }
  return tools.map(item => item.name === 'workbench_projects'
    ? { ...item, description: '列出此 MCP 地址连接的工作台项目。' }
    : { ...item, inputSchema: {
        ...item.inputSchema, properties: { ...item.inputSchema.properties, projectId: projectIdSchema },
      } })
}

function projectScopeError(projectIds, hasProject) {
  if (!projectIds.length) return
  const [projectId] = projectIds
  if (projectIds.length !== 1 || !isId(projectId)) {
    return new CollaborationError(400, 'MCP 地址须指定一个有效的 projectId。', { code: 'invalid-project-scope' })
  }
  if (!hasProject(projectId)) {
    return new CollaborationError(404, '找不到该项目。', { code: 'project-scope-missing' })
  }
}

export function createWorkbenchMcp({ openProject, hasProject, listProjects, readBranchComparison, readHistorical,
  executionPool, primaryId, toolScope, canvasOrigin, workerAction }) {
  const availableTools = workerAction ? catalog : catalog.filter(item => item.name !== 'workbench_worker')
  const tools = toolScope ? availableTools.map(item => {
    const securitySchemes = [{ type: 'oauth2', scopes: [toolScope] }]
    return { ...item, ...(item.name === 'workbench_projects' && { description: '列出共享画布上的项目、项目 ID 和画布链接。' }),
      securitySchemes, _meta: { securitySchemes } }
  }) : availableTools
  const link = path => canvasOrigin && path ? new URL(path, canvasOrigin).href : path
  function readResult(result) {
    if (result.discussionPath) return toolResult({ ...result, discussionPath: link(result.discussionPath) })
    if (result.proposal?.reviewPath) return toolResult({ ...result,
      proposal: { ...result.proposal, reviewPath: link(result.proposal.reviewPath) } })
    return toolResult(result)
  }

  function call({ name, arguments: args = {} }, scopedId) {
    requireValue(args && typeof args === 'object' && !Array.isArray(args), '工具参数须为对象。')
    if (scopedId !== undefined && Object.hasOwn(args, 'projectId') && args.projectId !== scopedId) {
      throw new CollaborationError(403, '此 MCP 地址只允许访问其指定的项目。', { code: 'project-scope-conflict' })
    }
    if (name === 'workbench_projects') {
      const available = listProjects()
      const result = scopedId === undefined ? available : {
        primaryId: scopedId, projects: available.projects.filter(project => project.id === scopedId),
      }
      return toolResult(canvasOrigin ? { ...result, projects: result.projects.map(project => ({ ...project,
        canvasUrl: link(`/?${new URLSearchParams({ projectId: project.id })}`),
      })) } : result)
    }
    const projectId = scopedId ?? args.projectId ?? primaryId
    if (name === 'workbench_worker' && workerAction) {
      const command = workerCommand(args)
      return toolResult(workerToolResult(projectId, command.action, workerAction(projectId, command)))
    }
    if (name === 'workbench_read' && args.mode === 'comparison') {
      return toolResult(branchComparison(readBranchComparison, projectId, args))
    }
    const { readProject, commit, collaboration, executionRepositories, readContextAuthority } = openProject(projectId)
    switch (name) {
      case 'workbench_read': {
        const world = readProject()
        if (args.revision !== undefined) {
          requireValue(args.mode === 'experiment_run' && Number.isSafeInteger(args.revision) && args.revision >= 0,
            'revision 须在 experiment_run 模式中提供非负整数。')
          const archived = args.revision === world.revision ? world : readHistorical(world, args.revision)
          if (archived?.id !== world.id || archived.revision !== args.revision) {
            throw new CollaborationError(404, '找不到该项目的实验记录版本。')
          }
          return toolResult(projectRead(archived, collaboration, args))
        }
        return readResult(args.mode === 'management_history' ? managementHistory(world, args, readHistorical)
          : projectRead(world, collaboration, args, false, executionPool, executionRepositories, readHistorical, readContextAuthority))
      }
      case 'workbench_search': return toolResult(projectRead(readProject(), collaboration, args, true))
      case 'workbench_presence': {
        const state = collaboration.presence(args, true)
        if (args.action === 'leave') return toolResult({ id: args.id, left: true })
        return toolResult({ participant: state.participants.find(row => row.id === args.id) })
      }
      case 'workbench_screenshot': {
        const { data, mimeType, ...info } = collaboration.screenshot(args.participantId)
        return toolResult({ participantId: args.participantId, mimeType, ...info }, [{ type: 'image', data, mimeType }])
      }
      case 'workbench_run_experiment': {
        validateExperimentRequest(args)
        const world = readProject()
        if (world.revision !== args.revision) {
          throw new CollaborationError(409, '实验依据版本已变化，请重新读取当前定义。', { revision: world.revision })
        }
        return toolResult(runProjectExperiment(world, args))
      }
      case 'workbench_reply': {
        requireValue(['agent', 'gpt', 'codex'].includes(args.actor) &&
          args.message && typeof args.message === 'object' && !Array.isArray(args.message),
        '请提供 AI 来源、讨论消息与读取时的 revision。')
        const world = commit({ revision: args.revision, message: { ...args.message, sender: args.actor } })
        const saved = world.messages.at(-1)
        const reply = { revision: world.revision, message: saved, discussionPath: link(discussionMessagePath(world.id, saved)) }
        if (JSON.stringify(reply).length <= toolTextLimit) return toolResult(reply)
        const { project, ...paged } = projectRead(world, collaboration, { mode: 'discussion', messageId: saved.id })
        return readResult({ revision: world.revision, ...paged })
      }
      case 'workbench_propose': {
        const { changes, affectedViews, impact, ...proposal } = mcpProposal(collaboration.propose(args))
        const reviewPath = link(proposalReviewPath(projectId, proposal))
        return toolResult({ ...proposal, reviewPath, changes: changes.slice(0, 32), changeCount: changes.length,
          affectedViews: affectedViews.slice(0, 32), affectedViewCount: affectedViews.length,
          affectedObjectCount: impact.affected.length, reactivatable: impact.reactivatable.slice(0, 32) })
      }
      default: throw new InputError('未知工作台工具。')
    }
  }

  return (message, headers, projectIds = []) => {
    const { id = null, jsonrpc, method, params = {} } = message
    const error = (status, code, message, data) => ({ status, body: { jsonrpc: '2.0', id, error: { code, message, data } } })
    const result = payload => ({ status: 200, body: { jsonrpc: '2.0', id, result: payload } })
    if (jsonrpc !== '2.0' || typeof method !== 'string' || !params || typeof params !== 'object' ||
        Array.isArray(params) || (id !== null && typeof id !== 'string' && !Number.isInteger(id))) {
      return error(400, -32600, 'Invalid Request')
    }
    if (!Object.hasOwn(message, 'id')) return { status: 202 }
    const version = headers['mcp-protocol-version']
    const modern = version === protocols[0]
    const declared = params._meta?.['io.modelcontextprotocol/protocolVersion']
    const reply = payload => result(modern ? { resultType: 'complete', ...payload, _meta: {
      'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/serverInfo': serverInfo,
    } } : payload)
    if (version && !protocols.includes(version)) return error(400, -32022, 'Unsupported protocol version',
      { requested: version, supported: protocols })
    if (modern && (declared !== version || headers['mcp-method'] !== method ||
        (method === 'tools/call' && headers['mcp-name'] !== params.name))) {
      return error(400, -32020, 'MCP headers do not match the request')
    }
    const [scopedId] = projectIds
    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion
        return result({ protocolVersion: protocols.slice(1).includes(requested) ? requested : protocols[1],
          capabilities, serverInfo, instructions })
      }
      case 'server/discover':
        if (modern) return reply({ supportedVersions: [protocols[0]], capabilities, instructions })
        return error(400, -32022, 'Unsupported protocol version', { requested: version ?? null, supported: protocols })
      case 'ping': return reply({})
      case 'tools/list': {
        const scopeError = projectScopeError(projectIds, hasProject)
        if (scopeError) return error(scopeError.status, -32602, scopeError.message, scopeError.details)
        return reply({ tools: scopedId === undefined ? tools : scopedTools(tools, scopedId) })
      }
      case 'tools/call':
        try {
          const scopeError = projectScopeError(projectIds, hasProject)
          if (scopeError) throw scopeError
          return reply(call(params, scopedId))
        }
        catch (failure) {
          if (failure instanceof InputError || failure instanceof CollaborationError) {
            return reply(toolResult({ error: failure.message, ...failure.details }))
          }
          throw failure
        }
      default: return error(modern ? 404 : 200, -32601, 'Method not found')
    }
  }
}
