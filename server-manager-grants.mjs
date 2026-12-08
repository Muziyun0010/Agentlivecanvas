import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { CollaborationError, isId } from './server-collaboration.mjs'
import { InputError } from './src/project.mjs'
import { codexWriteTransport, managementCapabilities } from './src/management.mjs'

const hash = key => createHash('sha256').update(key).digest('hex')
const allowed = ['candidate', 'wait', 'suggest', 'enqueue', 'assign', 'unassign', 'cancel', 'task-pause', 'task-review']
const deny = () => { throw new CollaborationError(403, 'Manager 授权不存在、已撤销或已过期。') }
const valid = (ok, message) => { if (!ok) throw new InputError(message) }
const exact = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every(k => keys.includes(k))
const label = (s, n) => typeof s === 'string' && s.trim().length > 0 && s.length <= n
const list = (xs, test) => Array.isArray(xs) && xs.length <= 64 && new Set(xs).size === xs.length && xs.every(test)
const natural = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max

function validate(input, world, bindings) {
  const { managerId, model, mode, goal, actions, capabilities, workerIds, workerModels, bindingIds, scopeIds = [],
    maxCalls, maxTaskTokens, expiresAt } = input
  valid(exact(input, ['action', 'managerId', 'model', 'mode', 'goal', 'actions', 'capabilities', 'workerIds', 'workerModels',
    'bindingIds', 'scopeIds', 'maxCalls', 'maxTaskTokens', 'expiresAt']), '未知的 Manager 授权字段。')
  valid(isId(managerId) && label(model, 120) && label(goal, 1000) && ['interactive', 'listener'].includes(mode),
    '请指定 Manager、模型、模式和工作目标。')
  valid(list(actions, x => allowed.includes(x)) && list(capabilities, x => Object.hasOwn(managementCapabilities, x)) &&
    list(workerIds, id => world.management?.workers.some(w => w.id === id)) && list(workerModels, x => label(x, 120)) &&
    list(scopeIds, id => world.nodes.some(n => n.id === id && !n.sourceId)) &&
    list(bindingIds, id => bindings.some(b => b.bindingId === id)), '请列出允许的操作、能力、Worker、模型和已确认的目录绑定。')
  valid(natural(maxCalls, 100000) && maxCalls > 0 && natural(maxTaskTokens, 1000000000) &&
    Number.isSafeInteger(expiresAt) && expiresAt > Date.now(), '请设置有限的评估次数、Worker 预计用量上限和到期时间。')
  return { managerId, model, mode, goal, actions, capabilities, workerIds, workerModels, bindingIds, scopeIds,
    maxCalls, maxTaskTokens, expiresAt }
}

function scope(policy, choice, task, worker) {
  if (!policy.actions.includes(choice.action)) return false
  if (policy.scopeIds.length && [...choice.basisIds ?? [], ...choice.contextIds ?? []].some(id => !policy.scopeIds.includes(id))) return false
  if (task && (!policy.capabilities.includes(task.capability) || task.discussion || task.estimatedTokens > policy.maxTaskTokens ||
    (policy.scopeIds.length && (!task.contextIds.length || !task.contextIds.every(id => policy.scopeIds.includes(id)) ||
      (task.scopeId && !policy.scopeIds.includes(task.scopeId)))))) return false
  if (task && choice.action !== 'assign') {
    const { assignment, workerId } = task
    if ((workerId && !policy.workerIds.includes(workerId)) ||
      (assignment && (!policy.workerIds.includes(assignment.workerId) || !policy.workerModels.includes(assignment.model) ||
        (assignment.repository && !policy.bindingIds.includes(assignment.repository.bindingId))))) return false
  }
  if (choice.action === 'assign') {
    if (!worker || !policy.workerIds.includes(worker.id) || !policy.workerModels.includes(worker.model)) return false
    if (worker.environment === codexWriteTransport && !policy.bindingIds.includes(choice.repositoryBindingId)) return false
  }
  return !(choice.action === 'task-review' && ['keep-result', 'discard-result'].includes(choice.disposition))
}

// Host authority deliberately does not import, branch or restore with a World document.
export function createManagerGrants(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_manager_grant (
    project TEXT PRIMARY KEY, id TEXT NOT NULL, credential TEXT, policy TEXT NOT NULL, calls INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS manager_assignment_authority (
    project TEXT NOT NULL, decision TEXT NOT NULL, grant_id TEXT NOT NULL, PRIMARY KEY(project,decision))`)
  const get = db.prepare('SELECT * FROM project_manager_grant WHERE project=?')
  const use = db.prepare('UPDATE project_manager_grant SET calls=calls+1 WHERE project=? AND id=? AND credential IS NOT NULL')
  const link = db.prepare('INSERT INTO manager_assignment_authority VALUES (?,?,?)')
  const source = db.prepare('SELECT grant_id FROM manager_assignment_authority WHERE project=? AND decision=?')
  function current(id) {
    const row = get.get(id)
    if (row) return { id: row.id, policy: JSON.parse(row.policy), calls: row.calls, revoked: row.credential === null }
  }
  const live = row => row && !row.revoked && row.policy.expiresAt > Date.now()
  return {
    current, live, scope,
    configure(world, input, bindings) {
      if (input?.action === 'revoke' && exact(input, ['action', 'grantId'])) {
        valid(typeof input.grantId === 'string', '请指定要撤销的授权。')
        const changed = db.prepare('UPDATE project_manager_grant SET credential=NULL WHERE project=? AND id=?').run(world.id, input.grantId)
        if (!changed.changes) throw new CollaborationError(409, '授权已被替换。')
        return current(world.id)
      }
      valid(input?.action === 'grant', '请选择授权或撤销。')
      const policy = validate(input, world, bindings), token = randomBytes(32).toString('hex'), id = randomUUID()
      db.prepare(`INSERT INTO project_manager_grant VALUES (?,?,?,?,0)
        ON CONFLICT(project) DO UPDATE SET id=excluded.id,credential=excluded.credential,policy=excluded.policy,calls=0`)
        .run(world.id, id, hash(token), JSON.stringify(policy))
      return { ...current(world.id), token }
    },
    authenticate(project, token) {
      const row = current(project)
      if (!live(row) || !label(token, 256) || get.get(project).credential !== hash(token)) deny()
      return row
    },
    charge(project, row) {
      if (row.calls >= row.policy.maxCalls) throw new CollaborationError(403, '该 Manager 没有可用的持续评估额度。')
      if (!use.run(project, row.id).changes) deny()
    },
    link(project, decision, id) { link.run(project, decision, id) },
    checkWorker(world, task) {
      if (!task?.assignment) return
      const ref = source.get(world.id, task.assignment.decisionId)
      if (!ref) return // A human independently confirmed this assignment.
      const row = current(world.id), worker = world.management.workers.find(w => w.id === task.assignment.workerId)
      if (!world.management.reviewEnabled || !live(row) || row.id !== ref.grant_id ||
        !scope(row.policy, { action: 'assign', repositoryBindingId: task.assignment.repository?.bindingId }, task, worker)) deny()
    },
  }
}
