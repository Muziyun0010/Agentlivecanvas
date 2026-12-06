import { CollaborationError } from './server-collaboration.mjs'
import { InputError } from './src/project.mjs'
import { mcpWorkerTransport } from './src/management.mjs'
import { isWorkerProgressPath, validWorkerAttemptTokens, workerFileKinds, workerProgressPhases } from './src/worker-progress.mjs'

function initialize(db) {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS worker_lease (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'draining')),
        model TEXT,
        environment TEXT,
        actor TEXT,
        progress TEXT,
        PRIMARY KEY (project_id, task_id)
      )
    `)
    const columns = new Set(db.prepare('PRAGMA table_info(worker_lease)').all().map(column => column.name))
    if (!columns.has('state')) {
      db.exec("ALTER TABLE worker_lease ADD COLUMN state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'draining'))")
    }
    if (!columns.has('model')) db.exec('ALTER TABLE worker_lease ADD COLUMN model TEXT')
    if (!columns.has('environment')) db.exec('ALTER TABLE worker_lease ADD COLUMN environment TEXT')
    if (!columns.has('actor')) db.exec('ALTER TABLE worker_lease ADD COLUMN actor TEXT')
    if (!columns.has('progress')) db.exec('ALTER TABLE worker_lease ADD COLUMN progress TEXT')
    db.exec(`
      CREATE INDEX IF NOT EXISTS worker_lease_expiry ON worker_lease(expires_at);
      CREATE TABLE IF NOT EXISTS worker_execution_pool (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL CHECK (version >= 0),
        capacity INTEGER CHECK (capacity BETWEEN 1 AND 64)
      );
      INSERT OR IGNORE INTO worker_execution_pool (singleton, version, capacity) VALUES (1, 0, NULL);
      COMMIT
    `)
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function conflict(code, message, details) {
  return new CollaborationError(409, message, { code, ...details })
}

function objectFields(value, allowed) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key))
}

export function workerProgressFrom(value) {
  if (!objectFields(value, ['sequence', 'phase', 'commands', 'failedCommands', 'tools', 'files', 'usedTokens'])) {
    throw new InputError('执行进度须使用结构化字段。')
  }
  const { sequence, phase, commands, failedCommands, tools, files, usedTokens } = value
  const validCount = count => Number.isInteger(count) && count >= 0 && count <= 1_000_000
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !workerProgressPhases.includes(phase) ||
      ![commands, failedCommands, tools].every(validCount) || failedCommands > commands ||
      (usedTokens !== undefined && !validWorkerAttemptTokens(usedTokens)) ||
      !Array.isArray(files) || files.length > 24 || !files.every(file => objectFields(file, ['path', 'kind']) &&
        isWorkerProgressPath(file.path) && workerFileKinds.includes(file.kind)) ||
      new Set(files.map(file => file.path)).size !== files.length) throw new InputError('执行阶段、计数或产物路径无效。')
  return { sequence, phase, commands, failedCommands, tools, files, ...(usedTokens !== undefined && { usedTokens }) }
}

export function createWorkerExecution(db, { clock = Date.now, leaseMs = 30_000, mcpLeaseMs = 5 * 60_000 } = {}) {
  initialize(db)
  const lifetime = environment => environment === mcpWorkerTransport ? mcpLeaseMs : leaseMs
  const poolRows = db.prepare(`
    SELECT version, capacity, model, environment, active, draining
    FROM worker_execution_pool
    LEFT JOIN (
      SELECT model, environment, SUM(state = 'active') AS active, SUM(state = 'draining') AS draining
      FROM worker_lease WHERE expires_at > ? GROUP BY model, environment
    ) AS occupancy ON TRUE
    WHERE singleton = 1
    ORDER BY model, environment
  `)
  const updateCapacity = db.prepare(`
    UPDATE worker_execution_pool SET capacity = ?, version = version + 1
    WHERE singleton = 1 AND version = ?
  `)
  const readExpiry = db.prepare(`
    SELECT expires_at FROM worker_lease
    WHERE project_id = ? AND task_id = ? AND lease_id = ? AND state = 'active' AND expires_at > ?
  `)
  const leaseDetails = db.prepare(`
    SELECT environment, actor FROM worker_lease WHERE project_id = ? AND task_id = ? AND lease_id = ?
  `)
  const taskState = db.prepare(`
    SELECT state FROM worker_lease WHERE project_id = ? AND task_id = ? AND expires_at > ?
  `)
  const admit = db.prepare(`
    INSERT INTO worker_lease (project_id, task_id, lease_id, expires_at, state, model, environment, actor)
    SELECT $projectId, $taskId, $leaseId, $expiresAt, 'active', $model, $environment, $actor
    WHERE NOT EXISTS (
      SELECT 1 FROM worker_lease WHERE project_id = $projectId AND task_id = $taskId AND expires_at > $now
    ) AND EXISTS (
      SELECT 1 FROM worker_execution_pool WHERE singleton = 1
        AND (capacity IS NULL OR (SELECT COUNT(*) FROM worker_lease WHERE expires_at > $now) < capacity)
    )
    ON CONFLICT (project_id, task_id) DO UPDATE SET
      lease_id = excluded.lease_id,
      expires_at = excluded.expires_at,
      state = excluded.state,
      model = excluded.model,
      environment = excluded.environment,
      actor = excluded.actor,
      progress = NULL
  `)
  const extend = db.prepare(`
    UPDATE worker_lease SET expires_at = ?
    WHERE project_id = ? AND task_id = ? AND lease_id = ? AND state = 'active' AND expires_at > ?
  `)
  const markDraining = db.prepare(`
    UPDATE worker_lease SET state = 'draining'
    WHERE project_id = ? AND task_id = ? AND lease_id = ? AND state = 'active' AND expires_at > ?
  `)
  const remove = db.prepare('DELETE FROM worker_lease WHERE project_id = ? AND task_id = ? AND lease_id = ?')
  const removeExpired = db.prepare(`
    DELETE FROM worker_lease WHERE project_id = ? AND task_id = ? AND lease_id = ? AND expires_at <= ?
  `)
  const removeDraining = db.prepare(`
    DELETE FROM worker_lease WHERE project_id = ? AND task_id = ? AND lease_id = ? AND state = 'draining'
  `)
  const drainDeadline = db.prepare(`
    SELECT MIN(expires_at) AS deadline FROM worker_lease WHERE state = 'draining' AND expires_at > ?
  `)
  const findProgress = db.prepare(`
    SELECT progress FROM worker_lease WHERE project_id = ? AND task_id = ? AND lease_id = ?
  `)
  const runningProgress = db.prepare(`
    SELECT task_id AS taskId, lease_id AS leaseId, actor, progress FROM worker_lease
    WHERE project_id = ? AND state = 'active' AND expires_at > ? AND progress IS NOT NULL
    ORDER BY rowid
  `)
  const saveProgress = db.prepare(`
    UPDATE worker_lease SET progress = ?
    WHERE project_id = ? AND task_id = ? AND lease_id = ? AND state = 'active' AND expires_at > ?
      AND (progress IS NULL OR (json_extract(progress, '$.participantId') = ? AND json_extract(progress, '$.execution.sequence') < ?
        AND json_extract(progress, '$.execution.commands') <= ? AND json_extract(progress, '$.execution.failedCommands') <= ?
        AND json_extract(progress, '$.execution.tools') <= ?
        AND (json_extract(progress, '$.execution.usedTokens') IS NULL OR json_extract(progress, '$.execution.usedTokens') <= ?)))
  `)

  function snapshot() {
    const rows = poolRows.all(clock())
    const { version, capacity: limit } = rows[0]
    const resources = rows.flatMap(({ model, environment, active, draining }) =>
      active === null ? [] : [{ model, environment, active, draining }])
    const active = resources.reduce((total, resource) => total + resource.active, 0)
    const draining = resources.reduce((total, resource) => total + resource.draining, 0)
    return { version, limit, active, draining, available: limit === null ? null : Math.max(0, limit - active - draining), resources }
  }

  return {
    snapshot,
    progress(projectId, taskId, leaseId) {
      const source = findProgress.get(projectId, taskId, leaseId)?.progress
      return source ? JSON.parse(source) : undefined
    },
    runningProgress(projectId) {
      return runningProgress.all(projectId, clock()).map(({ taskId, leaseId, actor, progress }) =>
        ({ taskId, leaseId, actor, ...JSON.parse(progress) }))
    },
    recordProgress(projectId, { taskId, leaseId, participantId, execution }) {
      const now = clock()
      const payload = JSON.stringify({ participantId, execution })
      if (saveProgress.run(payload, projectId, taskId, leaseId, now, participantId, execution.sequence,
          execution.commands, execution.failedCommands, execution.tools, execution.usedTokens ?? null).changes === 1) return true
      if (!readExpiry.get(projectId, taskId, leaseId, now)) throw conflict('worker-lease-invalid', '该 Worker 的执行权已失效。')
      const previous = JSON.parse(findProgress.get(projectId, taskId, leaseId).progress)
      if (previous?.participantId === participantId && previous.execution.sequence >= execution.sequence) return false
      throw conflict('worker-progress-conflict', '执行进度与当前执行记录不符。')
    },
    nextDrainExpiry: () => drainDeadline.get(clock()).deadline ?? undefined,
    configure(input) {
      const { version, limit } = input ?? {}
      if (!input || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key => key !== 'version' && key !== 'limit')
          || !Number.isSafeInteger(version) || version < 0
          || (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 64))) {
        throw new InputError('共享执行上限需提供配置版本，以及 1 至 64 的整数或 null。')
      }
      const changed = updateCapacity.run(limit, version).changes === 1
      const current = snapshot()
      if (!changed) throw conflict('execution-pool-version', '共享执行配置已更新。', { pool: current })
      return current
    },
    expiresAt(projectId, taskId, leaseId) {
      return readExpiry.get(projectId, taskId, leaseId, clock())?.expires_at ?? 0
    },
    details: (projectId, taskId, leaseId) => leaseDetails.get(projectId, taskId, leaseId),
    grant(projectId, taskId, leaseId, { model = null, environment = null, actor = null } = {}) {
      const now = clock()
      const expiresAt = now + lifetime(environment)
      const inserted = admit.run({ projectId, taskId, leaseId, expiresAt, model, environment, actor, now }).changes === 1
      if (inserted) return expiresAt
      const sameTask = taskState.get(projectId, taskId, now)
      if (sameTask?.state === 'draining') throw conflict('worker-stopping', '上次执行尚在停止，暂时无法领取任务。')
      if (sameTask) throw conflict('worker-lease-active', '该任务已有有效执行租约。')
      throw conflict('execution-pool-full', '共享执行名额已用完。', { pool: snapshot() })
    },
    renew(projectId, taskId, leaseId) {
      const now = clock()
      const expiresAt = now + lifetime(leaseDetails.get(projectId, taskId, leaseId)?.environment)
      if (extend.run(expiresAt, projectId, taskId, leaseId, now).changes !== 1) {
        throw conflict('worker-lease-invalid', '该 Worker 的执行权已失效。')
      }
      return expiresAt
    },
    revoke(projectId, taskId, leaseId, { drain = false } = {}) {
      if (!drain) return remove.run(projectId, taskId, leaseId).changes === 1
      const now = clock()
      return markDraining.run(projectId, taskId, leaseId, now).changes === 1
        || removeExpired.run(projectId, taskId, leaseId, now).changes === 1
    },
    acknowledge(projectId, taskId, leaseId) {
      return { released: removeDraining.run(projectId, taskId, leaseId).changes === 1 }
    },
  }
}
