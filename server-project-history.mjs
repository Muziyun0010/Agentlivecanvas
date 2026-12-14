import { isDeepStrictEqual } from 'node:util'
import { InputError, applyProjectPatch, resolveObject, titleOf } from './src/project.mjs'
import { observeManagementChanges } from './src/management.mjs'
import { reconcileQuestionReviews, reconcileVerificationReviews } from './src/project-semantics.mjs'

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/
const isId = value => typeof value === 'string' && idPattern.test(value)

function summarize(value) {
  if (value === undefined) return { present: false }
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return { present: true, value: text.slice(0, 1500), truncated: text.length > 1500 }
}

const outlineFields = ['title', 'text']
const outlineValues = world => ({ title: world.outline?.title ?? '', text: world.outline?.text ?? '' })
const changedOutlineFields = (before, after) => outlineFields.filter(field => before[field] !== after[field])

export function describeChanges(before, after, { outlineFields: includeOutlineFields = false } = {}) {
  const changes = []
  const collections = new Set([...Object.keys(before), ...Object.keys(after)])
  const oldNodes = new Map((before.nodes ?? []).map(row => [row.id, row]))
  const currentNodes = new Map((after.nodes ?? []).map(row => [row.id, row]))
  for (const collection of collections) {
    if (collection === 'revision') continue
    if (collection === 'outline' && includeOutlineFields) {
      const prior = outlineValues(before), current = outlineValues(after)
      const fields = changedOutlineFields(prior, current)
      if (fields.length) changes.push({
        collection, id: before.id, operation: 'update', fields, title: current.title || prior.title || '项目主旨',
        diff: fields.map(field => ({ field, before: summarize(prior[field]), after: summarize(current[field]) })),
      })
      continue
    }
    if (!Array.isArray(before[collection]) && !Array.isArray(after[collection])) {
      if (!isDeepStrictEqual(before[collection], after[collection])) changes.push({
        collection: 'project', id: before.id, operation: 'update', fields: [collection], title: before.title,
        diff: [{ field: collection, before: summarize(before[collection]), after: summarize(after[collection]) }],
      })
      continue
    }
    const previous = new Map((before[collection] ?? []).map(row => [row?.id, row]))
    const current = new Map((after[collection] ?? []).map(row => [row?.id, row]))
    for (const id of new Set([...previous.keys(), ...current.keys()])) {
      if (!isId(id)) continue
      const a = previous.get(id), b = current.get(id)
      if (isDeepStrictEqual(a, b)) continue
      const row = b ?? a
      const nodeIndex = b ? currentNodes : oldNodes
      const positioned = collection === 'positions' && nodeIndex.get(id)
      const title = positioned ? titleOf(resolveObject(positioned, nodeIndex))
        : row.title ?? row.text?.split('\n', 1)[0] ?? row.label ?? row.name
      const fields = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])]
        .filter(key => key !== 'id' && !isDeepStrictEqual(a?.[key], b?.[key]))
      changes.push({ collection, id, operation: !a ? 'add' : !b ? 'remove' : 'update',
        fields, title: title?.slice(0, 120), space: row.parentId ?? row.scope ?? row.scopeId,
        diff: fields.map(field => ({ field, before: summarize(a?.[field]), after: summarize(b?.[field]) })) })
    }
  }
  return changes
}

export function createRevisionHistory(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_revision (
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    actor TEXT NOT NULL,
    document TEXT NOT NULL,
    canvas TEXT,
    branch_merge TEXT,
    PRIMARY KEY (project_id, revision)
  )`)
  const columns = new Set(db.prepare('PRAGMA table_info(project_revision)').all().map(column => column.name))
  if (!columns.has('canvas')) {
    db.exec('ALTER TABLE project_revision ADD COLUMN canvas TEXT')
  }
  if (!columns.has('branch_merge')) {
    db.exec('ALTER TABLE project_revision ADD COLUMN branch_merge TEXT')
  }
  db.exec(`CREATE INDEX IF NOT EXISTS project_revision_canvas ON project_revision
    (project_id, json_extract(canvas, '$.clientId'), json_extract(canvas, '$.scope'), revision)
    WHERE canvas IS NOT NULL`)
  db.exec(`CREATE INDEX IF NOT EXISTS project_revision_branch_merge ON project_revision
    (project_id, json_extract(branch_merge, '$.branchId'), revision) WHERE branch_merge IS NOT NULL`)
  db.exec(`CREATE TABLE IF NOT EXISTS canvas_proposal_action (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    scope TEXT,
    at_revision INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('dismiss', 'undo', 'redo')),
    proposal_id TEXT NOT NULL,
    review_id TEXT NOT NULL,
    target_seq INTEGER
  );
  CREATE INDEX IF NOT EXISTS canvas_proposal_action_cursor
    ON canvas_proposal_action(project_id, client_id, scope, at_revision, seq);`)
  const insert = db.prepare(`INSERT OR IGNORE INTO project_revision
    (project_id, revision, created_at, actor, document, canvas, branch_merge) VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const record = db.prepare('SELECT document FROM project_revision WHERE project_id = ? AND revision = ?')
  const canvasMeta = db.prepare('SELECT canvas FROM project_revision WHERE project_id = ? AND revision = ?')
  const author = db.prepare('SELECT actor FROM project_revision WHERE project_id = ? AND revision = ?')
  const count = db.prepare('SELECT COUNT(*) AS total FROM project_revision WHERE project_id = ?')
  const list = db.prepare(`SELECT revision, created_at AS createdAt, actor FROM project_revision
    WHERE project_id = ? ORDER BY revision DESC LIMIT ? OFFSET ?`)
  const canvasRows = db.prepare(`SELECT revision, canvas FROM project_revision
    WHERE project_id = ? AND json_extract(canvas, '$.clientId') = ? AND json_extract(canvas, '$.scope') IS ?
      AND canvas IS NOT NULL AND revision <= ? ORDER BY revision`)
  const insertProposalAction = db.prepare(`INSERT INTO canvas_proposal_action
    (project_id, client_id, scope, at_revision, action, proposal_id, review_id, target_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const proposalActionRows = db.prepare(`SELECT seq, at_revision AS atRevision, action, proposal_id AS proposalId, review_id AS reviewId, target_seq AS targetSeq
    FROM canvas_proposal_action WHERE project_id = ? AND client_id = ? AND scope IS ? AND at_revision <= ? ORDER BY at_revision, seq`)
  const branchMerges = db.prepare(`SELECT revision, branch_merge AS merge FROM project_revision
    WHERE project_id = ? AND json_extract(branch_merge, '$.branchId') = ?
      AND branch_merge IS NOT NULL AND revision <= ? ORDER BY revision`)
  return {
    record(projectId, revision, document, actor, canvas, merge) {
      return insert.run(projectId, revision, new Date().toISOString(), actor, document,
        canvas ? JSON.stringify(canvas) : null, merge ? JSON.stringify(merge) : null).changes
    },
    canvasEntry(projectId, revision) {
      const raw = canvasMeta.get(projectId, revision)?.canvas
      return raw ? JSON.parse(raw) : null
    },
    recordProposalAction(projectId, { clientId, scope, atRevision, action, proposalId, reviewId, targetSeq = null }) {
      return insertProposalAction.run(projectId, clientId, scope, atRevision, action, proposalId, reviewId, targetSeq).lastInsertRowid
    },
    read(projectId, revision) {
      if (!Number.isSafeInteger(revision) || revision < 0) throw new InputError('项目版本无效。')
      const row = record.get(projectId, revision)
      return row ? { ...JSON.parse(row.document), revision } : null
    },
    actor: (projectId, revision) => author.get(projectId, revision)?.actor,
    list(projectId, revision, offset, limit) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new InputError('offset 须非负，limit 须为 1 至 100。')
      }
      return { revision, entries: list.all(projectId, limit, offset), offset, limit, total: count.get(projectId).total }
    },
    *branchMerges(projectId, branchId, revision) {
      for (const row of branchMerges.iterate(projectId, branchId, revision)) {
        yield { revision: row.revision, ...JSON.parse(row.merge) }
      }
    },
    canvasCursor(projectId, revision, { clientId, scope }) {
      const events = [
        ...canvasRows.all(projectId, clientId, scope, revision).map(row => ({
          kind: 'revision', rev: row.revision, order: 0, seq: 0, data: JSON.parse(row.canvas),
        })),
        ...proposalActionRows.all(projectId, clientId, scope, revision).map(row => ({
          kind: 'dismiss', rev: row.atRevision, order: 1, seq: row.seq, data: row,
        })),
      ].sort((a, b) => (a.rev - b.rev) || (a.order - b.order) || (a.seq - b.seq))
      const undo = [], redo = []
      for (const event of events) {
        if (event.kind === 'revision') {
          const { action, target } = event.data
          if (action === 'edit') { undo.push({ kind: 'revision', revision: event.rev }); redo.length = 0 }
          else if (action === 'undo' && undo.at(-1)?.kind === 'revision' && undo.at(-1).revision === target) redo.push(undo.pop())
          else if (action === 'redo' && redo.at(-1)?.kind === 'revision' && redo.at(-1).revision === target) undo.push(redo.pop())
        } else {
          const { action, seq, proposalId, reviewId, targetSeq } = event.data
          if (action === 'dismiss') { undo.push({ kind: 'dismiss', seq, proposalId, reviewId }); redo.length = 0 }
          else if (action === 'undo' && undo.at(-1)?.kind === 'dismiss' && undo.at(-1).seq === targetSeq) redo.push(undo.pop())
          else if (action === 'redo' && redo.at(-1)?.kind === 'dismiss' && redo.at(-1).seq === targetSeq) undo.push(redo.pop())
        }
      }
      return { undo: undo.at(-1), redo: redo.at(-1) }
    },
  }
}

export function canvasAddress({ clientId, scope }, world) {
  if (typeof clientId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId)) {
    throw new InputError('画布编辑器 ID 无效。')
  }
  if (scope !== null && (!isId(scope) || !world.nodes.some(node => node.id === scope && !node.sourceId))) {
    throw new InputError('找不到当前画布空间。')
  }
  return { clientId, scope }
}

export class CanvasHistoryConflict extends Error {}

const boardCollections = ['nodes', 'positions', 'relations', 'groups']

export const canvasGraphChanged = (before, after) => boardCollections.some(key => !isDeepStrictEqual(before[key] ?? [], after[key] ?? []))

function changeRows(current, expected, desired) {
  const actual = new Map(current.map(row => [row.id, row]))
  const before = new Map(expected.map(row => [row.id, row]))
  const after = new Map(desired.map(row => [row.id, row]))
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const from = before.get(id), to = after.get(id), live = actual.get(id)
    if (isDeepStrictEqual(from, to)) continue
    if (!from || !to) {
      if (!isDeepStrictEqual(live, from)) throw new CanvasHistoryConflict(`对象 ${id} 在后续版本中已修改。`)
      if (to) actual.set(id, to)
      else actual.delete(id)
      continue
    }
    if (!live) throw new CanvasHistoryConflict(`对象 ${id} 在后续版本中已移除。`)
    const merged = { ...live }
    for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
      if (isDeepStrictEqual(from[key], to[key])) continue
      if (!isDeepStrictEqual(live[key], from[key])) throw new CanvasHistoryConflict(`对象 ${id} 的 ${key} 在后续版本中已修改。`)
      if (Object.hasOwn(to, key)) merged[key] = to[key]
      else delete merged[key]
    }
    actual.set(id, merged)
  }
  return [...actual.values()]
}

export function applyCanvasHistory(current, expected, desired) {
  const rows = Object.fromEntries(boardCollections.map(key => [key, changeRows(current[key] ?? [], expected[key] ?? [], desired[key] ?? [])]))
  try {
    return replaceBoard(current, rows, { expected, desired })
  } catch (error) {
    if (error instanceof InputError) throw new CanvasHistoryConflict('后续的对象、连线或编组依赖当前内容。' + error.message)
    throw error
  }
}

export function selectedIds(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(isId)) throw new InputError('局部恢复需要现存或历史数据中的对象 ID。')
  return [...new Set(value)]
}

function restoreRows(current, historical, ids) {
  const result = new Map(current.map(row => [row.id, row]))
  const saved = new Map(historical.map(row => [row.id, row]))
  for (const id of ids) {
    if (saved.has(id)) result.set(id, saved.get(id))
    else if (!result.delete(id)) throw new InputError(`找不到 ID ${id}。`)
  }
  return [...result.values()]
}

function replaceBoard(current, rows, transition) {
  // Full rows allow removal of optional fields while the usual validator still
  // checks relationships, ports, spaces and group membership.
  const { management, ...metadata } = current
  const base = { ...metadata, nodes: [], positions: [], relations: [], groups: [] }
  const next = applyProjectPatch(base, { revision: current.revision, ...rows }, { allowSuggestionNodes: true, preserveHistoricalExperimentClaims: true })
  if (current.groups === undefined && next.groups?.length === 0) delete next.groups
  reconcileQuestionReviews(current, next)
  reconcileVerificationReviews(current, next, { acknowledgeVerification: false })
  if (transition) restoreVerificationReviews(current, next, transition)
  if (management !== undefined) next.management = observeManagementChanges(current, { ...next, management })
  return next
}

function restoreVerificationReviews(current, next, { expected, desired }) {
  const former = new Map(expected.verificationReviews?.map(row => [row.id, row]))
  const restored = new Map(desired.verificationReviews?.map(row => [row.id, row]))
  const live = new Map(current.verificationReviews?.map(row => [row.id, row]))
  const reviews = new Map(next.verificationReviews?.map(row => [row.id, row]))
  const historicalNodes = new Map(desired.nodes.map(row => [row.id, row]))
  const nextNodes = new Map(next.nodes.map(row => [row.id, row]))
  for (const id of new Set([...former.keys(), ...restored.keys()])) {
    if (isDeepStrictEqual(former.get(id), restored.get(id)) || !isDeepStrictEqual(former.get(id), live.get(id))) continue
    const node = nextNodes.get(id)
    const historical = historicalNodes.get(id)
    if (node?.sourceId !== historical?.sourceId || node?.stable !== historical?.stable ||
      !isDeepStrictEqual(node?.semantic, historical?.semantic)) continue
    if (node && restored.has(id)) reviews.set(id, restored.get(id))
    else reviews.delete(id)
  }
  if (reviews.size) next.verificationReviews = [...reviews.values()]
  else delete next.verificationReviews
}

export function restoreSelection(current, historical, input) {
  if (Object.hasOwn(input, 'selectedChanges')) return restoreSelectedChanges(current, historical, input)
  const { objectIds, relationIds, groupIds } = input
  const objects = selectedIds(objectIds), relations = selectedIds(relationIds), groups = selectedIds(groupIds)
  if (!objects.length && !relations.length && !groups.length) throw new InputError('请先选择要恢复的内容。')
  const rows = {
    nodes: restoreRows(current.nodes, historical.nodes, objects),
    positions: restoreRows(current.positions, historical.positions, objects),
    relations: restoreRows(current.relations, historical.relations, relations),
    groups: restoreRows(current.groups ?? [], historical.groups ?? [], groups),
  }
  return restoreBoard(current, rows, {
    memberships: new Set(objects), relations: new Set(relations), groups: new Set(groups),
  })
}

function restoreBoard(current, rows, selected) {
  const extantNodes = new Set(rows.nodes.map(node => node.id))
  const removedNodes = new Set(current.nodes.filter(node => !extantNodes.has(node.id)).map(node => node.id))
  const restoredGroups = rows.groups.filter(group => selected.groups.has(group.id) || !removedNodes.has(group.scope))
  const extantGroups = new Set(restoredGroups.map(group => group.id))
  const stripDeletedMembership = position => !position.groups?.some(id => !extantGroups.has(id)) ? position
    : { ...position, groups: position.groups.filter(id => extantGroups.has(id)) }
  const restoredPositions = rows.positions
    .filter(position => extantNodes.has(position.id))
    .map(position => selected.memberships.has(position.id) ? position : stripDeletedMembership(position))

  return replaceBoard(current, {
    nodes: rows.nodes,
    positions: restoredPositions,
    relations: rows.relations.filter(relation =>
      selected.relations.has(relation.id) || (!removedNodes.has(relation.from) && !removedNodes.has(relation.to))),
    groups: restoredGroups,
    ...(rows.outline && { outline: rows.outline }),
  })
}

function indexBoard(project) {
  return Object.fromEntries(boardCollections.map(key => [key, new Map((project[key] ?? []).map(row => [row.id, row]))]))
}

function fieldRecovery(current, historical, fields) {
  const next = { ...current }
  for (const field of fields) {
    if (Object.hasOwn(historical, field)) next[field] = historical[field]
    else delete next[field]
  }
  return next
}

function protectedRecord(node) {
  const sources = (node?.sources ?? []).filter(source =>
    source.experimentReference || ['experiment', 'reference-run'].includes(source.id))
    .map(({ id, objectId, experimentReference }) => ({ id, objectId, experimentReference }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return [node?.kind, node?.experimentRun, sources]
}

function restoreNodeFields(live, saved, fields) {
  const row = fieldRecovery(live, saved, fields)
  if (live.suggestion || saved.suggestion) {
    const suggestion = node => [node.kind, node.suggestion, node.text, node.format]
    if (!isDeepStrictEqual(suggestion(row), suggestion(live)) && !isDeepStrictEqual(suggestion(row), suggestion(saved))) {
      throw new InputError('恢复管理建议时，须一并恢复相应的正文、格式和判断来源。')
    }
  }
  if ((live.experimentRun || saved.experimentRun) && !isDeepStrictEqual(protectedRecord(row), protectedRecord(live)) &&
      !isDeepStrictEqual(protectedRecord(row), protectedRecord(saved))) {
    throw new InputError('实验记录及其对应的依据须一起恢复。')
  }
  return row
}

function restoreSelectedChanges(current, historical, input) {
  if (['objectIds', 'relationIds', 'groupIds'].some(key => Object.hasOwn(input, key))) {
    throw new InputError('请使用同一种方式选择历史改动。')
  }
  if (!Array.isArray(input.selectedChanges) || !input.selectedChanges.length) {
    throw new InputError('请先选择要恢复的内容。')
  }
  const live = indexBoard(current), saved = indexBoard(historical), choices = indexBoard({})
  let outline
  for (const item of input.selectedChanges) {
    const { collection, id, fields } = item ?? {}
    if (collection === 'outline') {
      if (id !== current.id || outline) throw new InputError('请选择当前项目的主旨一次。')
      const latest = outlineValues(current), original = outlineValues(historical)
      const changed = changedOutlineFields(latest, original)
      const requested = fields === undefined ? changed : fields
      if (!Array.isArray(requested) || !requested.length || new Set(requested).size !== requested.length ||
          !requested.every(field => changed.includes(field))) {
        throw new InputError('请选择项目主旨实际修改的标题或正文。')
      }
      outline = fieldRecovery(latest, original, requested)
      continue
    }
    if (!boardCollections.includes(collection) || !isId(id)) throw new InputError('该类历史改动不能单独恢复。')
    if (choices[collection].has(id)) throw new InputError(`历史改动 ${id} 重复选择。`)
    const before = live[collection].get(id), after = saved[collection].get(id)
    if (isDeepStrictEqual(before, after)) throw new InputError(`两个版本中没有 ID ${id} 的该类改动。`)
    const changed = before && after ? [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter(field => field !== 'id' && !isDeepStrictEqual(before[field], after[field])) : null
    if (fields !== undefined && (!changed || !Array.isArray(fields) || !fields.length ||
        new Set(fields).size !== fields.length || !fields.every(field => changed.includes(field)))) {
      throw new InputError(`请选择 ${id} 实际修改的字段。新增和删除需要选择整个对象。`)
    }
    choices[collection].set(id, fields ?? changed)
  }
  if (outline && !boardCollections.some(collection => choices[collection].size)) {
    return applyProjectPatch(current, { revision: current.revision, outline })
  }
  // Object existence and its placement change together, including when the placement row is selected first.
  for (const collection of ['nodes', 'positions']) {
    for (const [id, fields] of choices[collection]) {
      if (fields !== null || live.nodes.has(id) === saved.nodes.has(id)) continue
      choices.nodes.set(id, null)
      choices.positions.set(id, null)
    }
  }
  const memberships = new Set()
  for (const collection of boardCollections) {
    for (const [id, fields] of choices[collection]) {
      const before = live[collection].get(id), after = saved[collection].get(id)
      if (!after) live[collection].delete(id)
      else if (!fields) live[collection].set(id, after)
      else live[collection].set(id, collection === 'nodes'
        ? restoreNodeFields(before, after, fields) : fieldRecovery(before, after, fields))
      if (collection === 'positions' && (!fields || fields.includes('groups'))) memberships.add(id)
    }
  }
  const rows = Object.fromEntries(boardCollections.map(key => [key, [...live[key].values()]]))
  if (outline) rows.outline = outline
  return restoreBoard(current, rows, {
    memberships, relations: choices.relations, groups: choices.groups,
  })
}
