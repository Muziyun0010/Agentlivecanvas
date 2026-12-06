import { isDeepStrictEqual } from 'node:util'
import { InputError, applyProjectPatch, schemaVersion } from './src/project.mjs'
import { retryableDiscussionTask } from './src/management.mjs'
import { isId } from './server-collaboration.mjs'
import { discussionCitation, isDiscussionCitationSource, validDiscussionCitations } from './src/discussion-citations.mjs'
import { semanticBasisChangeLabels, verifiedArtifact } from './src/project-semantics.mjs'

const projectTable = `CREATE TABLE project (
  id TEXT PRIMARY KEY,
  primary_project INTEGER NOT NULL CHECK (primary_project IN (0, 1)),
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  document TEXT NOT NULL
)`

export function createProjectStore(db, seed) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const columns = db.prepare('PRAGMA table_info(project)').all()
    if (columns.some(column => column.name === 'singleton')) {
      const old = db.prepare('SELECT revision, document FROM project WHERE singleton = 1').get()
      db.exec('ALTER TABLE project RENAME TO project_before_multiple')
      db.exec(projectTable)
      if (old) {
        const { id } = JSON.parse(old.document)
        if (!isId(id)) throw new Error('旧项目缺少有效的项目 ID。')
        db.prepare('INSERT INTO project VALUES (?, 1, ?, ?, ?)').run(id, old.revision, new Date().toISOString(), old.document)
      }
      db.exec('DROP TABLE project_before_multiple')
    } else if (!columns.length) db.exec(projectTable)
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS project_primary ON project (primary_project) WHERE primary_project = 1')
    db.exec(`CREATE TABLE IF NOT EXISTS project_branch (
      id TEXT PRIMARY KEY REFERENCES project(id),
      source_id TEXT NOT NULL REFERENCES project(id),
      base_revision INTEGER NOT NULL
    )`)
    if (!db.prepare('SELECT id FROM project WHERE primary_project = 1').get()) {
      const initial = seed()
      if (!isId(initial.id)) throw new Error('初始项目缺少有效的项目 ID。')
      db.prepare('INSERT INTO project VALUES (?, 1, 0, ?, ?)').run(initial.id, new Date().toISOString(), JSON.stringify(initial))
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const primaryId = db.prepare('SELECT id FROM project WHERE primary_project = 1').get().id
  const select = db.prepare('SELECT revision, document FROM project WHERE id = ?')
  const selectRevision = db.prepare('SELECT revision FROM project WHERE id = ?')
  const has = db.prepare('SELECT 1 FROM project WHERE id = ?')
  const selectAll = db.prepare(`SELECT project.id, json_extract(document, '$.title') AS title, revision, updated_at AS updatedAt,
    source_id AS branchOf, base_revision AS baseRevision FROM project LEFT JOIN project_branch USING (id)
    ORDER BY primary_project DESC, updated_at DESC, project.id`)
  const selectBranch = db.prepare('SELECT source_id AS branchOf, base_revision AS baseRevision FROM project_branch WHERE id = ?')
  const insert = db.prepare('INSERT OR IGNORE INTO project VALUES (?, 0, 0, ?, ?)')
  const insertBranch = db.prepare('INSERT INTO project_branch (id, source_id, base_revision) VALUES (?, ?, ?)')
  const update = db.prepare('UPDATE project SET document = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?')
  return {
    primaryId,
    list() { return { primaryId, projects: selectAll.all() } },
    row(id) { return select.get(id) },
    revision(id) { return selectRevision.get(id)?.revision },
    has(id) { return Boolean(has.get(id)) },
    branch(id) { return selectBranch.get(id) },
    read(id) {
      const row = select.get(id)
      if (!row) return null
      const document = JSON.parse(row.document)
      if (document.schemaVersion !== schemaVersion) throw new Error(`不支持的数据版本 ${document.schemaVersion}。`)
      return { ...document, revision: row.revision }
    },
    insert(id, body) { return insert.run(id, new Date().toISOString(), body).changes },
    insertBranch(id, branchOf, baseRevision) { insertBranch.run(id, branchOf, baseRevision) },
    update(id, revision, body) { return update.run(body, new Date().toISOString(), id, revision).changes },
  }
}

function records(value) {
  if (!Array.isArray(value)) throw new InputError('项目文件中的记录须为数组。')
  return value
}

// Historical discussion records can legitimately refer to objects that were
// subsequently removed. Their shapes are checked independently of the graph.
function discussionRecords(threads, messages) {
  const threadIds = new Set()
  const byId = new Map()
  for (const thread of threads) {
    if (!isId(thread?.id) || threadIds.has(thread.id) || typeof thread.title !== 'string' ||
        typeof thread.createdAt !== 'string' || !Number.isFinite(Date.parse(thread.createdAt)) ||
        !Array.isArray(thread.contextIds) || !thread.contextIds.every(isId)) throw new InputError('项目文件包含无效讨论。')
    threadIds.add(thread.id)
  }
  for (const message of messages) {
    if (!isId(message?.id) || byId.has(message.id) || typeof message.text !== 'string' ||
        !Number.isFinite(Date.parse(message.ts)) || !Number.isSafeInteger(message.contextRevision) ||
        !['user', 'agent', 'gpt', 'codex'].includes(message.sender ?? 'user') ||
        (message.threadId !== undefined && !threadIds.has(message.threadId)) ||
        !validDiscussionCitations(message.citations, message.id) ||
        (message.replyTo !== undefined && !validDiscussionCitations([message.replyTo], message.id)) ||
        !Array.isArray(message.contextIds) || !message.contextIds.every(isId)) throw new InputError('项目文件包含无效讨论消息。')
    byId.set(message.id, message)
  }
  const prior = new Set()
  for (const message of messages) {
    if (message.replyTo) {
      const source = byId.get(message.replyTo.messageId)
      if (isDiscussionCitationSource(message.replyTo, source) &&
          (!prior.has(source.id) || source.threadId !== message.threadId || !isDeepStrictEqual(message.replyTo, discussionCitation(source)))) {
        throw new InputError('项目文件的回复与讨论原消息不一致。')
      }
    }
    for (const citation of message.citations ?? []) {
      const source = byId.get(citation.messageId)
      if (isDiscussionCitationSource(citation, source) && !isDeepStrictEqual(citation, discussionCitation(source))) {
        throw new InputError('项目文件的笔记引用与原笔记不一致。')
      }
    }
    prior.add(message.id)
  }
}

function validateDiscussionTasks(tasks, threads, messages) {
  const byId = new Map(messages.map(message => [message.id, message]))
  const topicIds = new Set(threads.map(thread => thread.id))
  const taskIds = new Set()
  const latestByRequest = new Map()
  for (const task of tasks) {
    if (taskIds.has(task.id)) throw new InputError('项目文件包含重复任务 ID。')
    taskIds.add(task.id)
    if (task.discussion === undefined) continue
    const { requestId, threadId, text, citations, retryOf } = task.discussion ?? {}
    const request = byId.get(requestId)
    const reply = byId.get(task.id)
    const previous = latestByRequest.get(requestId)
    if (task.capability !== 'research' || !Array.isArray(task.contextIds) || !task.contextIds.every(isId) ||
        !isId(requestId) || requestId === task.id ||
        (threadId !== null && !topicIds.has(threadId)) || typeof text !== 'string' || !text.trim() || text.length > 10000 ||
        !validDiscussionCitations(citations, requestId) ||
        (request && (request.sender !== 'user' || (request.threadId ?? null) !== threadId || request.text !== text ||
          !isDeepStrictEqual(request.citations ?? [], citations ?? []))) ||
        (reply && (reply.sender !== 'codex' || (reply.threadId ?? null) !== threadId || task.status !== 'completed'))) {
      throw new InputError('项目文件包含无效的讨论任务关联。')
    }
    const validRetry = previous ? retryOf === previous.id && retryableDiscussionTask(previous) &&
      threadId === previous.discussion.threadId && text === previous.discussion.text &&
      isDeepStrictEqual(citations ?? [], previous.discussion.citations ?? []) && task.scopeId === previous.scopeId &&
      isDeepStrictEqual(task.contextIds, previous.contextIds) && task.estimatedTokens === previous.estimatedTokens : retryOf === undefined
    if (!validRetry) {
      throw new InputError('项目文件包含无效的讨论重试记录。')
    }
    latestByRequest.set(requestId, task)
  }
}

export function projectDocument({ id, title, document }) {
  if (!isId(id) || typeof title !== 'string' || !title.trim() || title.length > 200) {
    throw new InputError('请提供有效的项目 ID 和名称。')
  }
  const blank = { schemaVersion, id, title: title.trim(), nodes: [], positions: [], relations: [], messages: [] }
  if (document === undefined) return blank
  if (document?.schemaVersion !== schemaVersion) throw new InputError('项目文件版本不受支持。')
  const { nodes, positions, relations, groups, threads, messages, outline, management, verificationReviews } = document
  const threadRows = records(threads ?? [])
  const messageRows = records(messages ?? [])
  discussionRecords(threadRows, messageRows)
  const world = applyProjectPatch({ ...blank, messages: messageRows, threads: threadRows }, {
    revision: 0, nodes: records(nodes), positions: records(positions), relations: records(relations), groups: records(groups ?? []), outline,
  }, { allowSuggestionNodes: true, preserveHistoricalExperimentClaims: true })
  if (verificationReviews !== undefined) {
    const eligible = new Set(world.nodes.filter(verifiedArtifact).map(node => node.id))
    const seen = new Set()
    const reviews = records(verificationReviews).map(row => {
      if (!eligible.has(row?.id) || seen.has(row.id) || !Array.isArray(row.causes) || row.causes.length === 0 ||
        row.causes.length > 12 || row.causes.some(cause => !isId(cause?.id) || !Object.hasOwn(semanticBasisChangeLabels, cause.change))) {
        throw new InputError('项目文件包含无效的复验记录。')
      }
      seen.add(row.id)
      return { id: row.id, revision: 0, causes: row.causes.map(({ id, change }) => ({ id, change })) }
    })
    if (reviews.length) world.verificationReviews = reviews
  }
  if (management !== undefined) {
    if (!management?.resources || !['workers', 'tasks', 'decisions'].every(key =>
      Array.isArray(management[key]) && management[key].every(row => isId(row?.id)))) {
      throw new InputError('项目文件包含无效管理记录。')
    }
    if (management.workers.some(({ tokenBudget }) => tokenBudget != null &&
        (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0 || tokenBudget > 1_000_000_000))) {
      throw new InputError('项目文件中的执行资源额度无效。')
    }
    const external = new Set(management.workers.filter(worker => worker.dispatch === 'external').map(worker => worker.id))
    const invalidRun = management.tasks.some(task => {
      const running = task.status === 'running' && external.has(task.workerId)
      return running && !Array.isArray(task.activity) || task.leaseId !== undefined && (!running || !isId(task.leaseId))
    })
    if (invalidRun) {
      throw new InputError('项目文件包含无效的 Worker 执行记录。')
    }
    validateDiscussionTasks(management.tasks, threadRows, messageRows)
    world.management = { ...management, tasks: management.tasks.map(task => {
      if (task.status !== 'queued' || !task.assignment) return task
      // Imported history remains readable. Local execution approval is project-specific.
      const { assignment, staleContextIds, staleExpirations, stalePurpose, staleRevision, ...queued } = task
      return queued
    }) }
  }
  return world
}
