import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, parse as parsePath, resolve } from 'node:path'
import { normalizeRepositoryFiles, observeRepository, publishRepository, watchRepository } from './scripts/observe-repository.mjs'
import { InputError } from './src/project.mjs'
import { RepositoryObservationError, repositoryEvidenceFileLimit, repositoryExcerptReason, repositoryReadme, repositoryTag } from './src/repository-observation.mjs'
import { isRepositoryExcerpt, repositoryIRIndex, repositoryMappedPaths } from './src/repository-ir.mjs'
import { CollaborationError, isId } from './server-collaboration.mjs'

const missingEvidence = '画布上的仓库观察已移除或已改为其他对象。请核对对应证据。'
const unavailableRepository = '无法读取绑定的仓库或所选文件。请核对目录和文件是否仍可访问。'
const unavailableWatcher = '暂时无法监听此仓库。工作台会定期检查目录。'
const sourceChanged = () => new CollaborationError(409, '绑定已被暂停或更新，请重新读取。')
const now = () => new Date().toISOString()
const fileList = files => JSON.stringify(files)
const watchKey = row => row.projectId + '/' + row.id

class InvalidAnchor extends Error {}
class DirectoryAlreadyBound extends Error {}

function observation(world, id) {
  return world.nodes.find(node => node.id === id)
}

function observationMatches(node, directory) {
  return node?.kind === 'evidence' && !node.sourceId && node.tags?.includes(repositoryTag) &&
    node.semantic?.repository?.path === directory
}

function mappedPathsFor(world, id, directory) {
  const nodes = observation(world, id) ? world.nodes : [...world.nodes, {
    id, semantic: { repository: { path: directory, name: basename(directory) } },
  }]
  const indexed = repositoryIRIndex(nodes).get(id)
  return indexed ? repositoryMappedPaths(indexed) : []
}

function publicSource(row, world) {
  if (!row) return null
  const { projectId, generation, files, enabled, onboard, ...source } = row
  const node = world && observation(world, row.id)
  const explicitFiles = JSON.parse(files)
  const found = observationMatches(node, row.directory)
  return { ...source, ...(found && { scope: node.parentId }), enabled: Boolean(enabled),
    files: onboard && found ? (node.sources ?? []).filter(isRepositoryExcerpt).flatMap(source =>
      source.repositoryFile ? [source.repositoryFile.path] : []) : explicitFiles,
    ...(onboard && { onboard: true, explicitFiles }) }
}

function localDirectory(directory) {
  return typeof directory === 'string' && directory.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(directory) &&
    !/^[\\/]{2}/.test(directory) && isAbsolute(directory) && parsePath(directory).root !== resolve(directory) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(directory))
}

export async function resolveRepositoryDirectory(directory) {
  if (!localDirectory(directory)) throw new InputError('请选择具体的本机文件夹绝对路径。')
  let path
  try {
    path = await realpath(resolve(directory))
    if (!(await stat(path)).isDirectory()) throw new Error()
  } catch { throw new InputError(unavailableRepository) }
  if (!localDirectory(path)) throw new InputError('请选择具体的本机文件夹绝对路径。')
  return path
}

export function createRepositorySources(db, { readProject, commit, transact, watchDelay = 500, reconcileDelay = 60_000,
  scan = observeRepository, watch = watchRepository }) {
  db.exec(`CREATE TABLE IF NOT EXISTS repository_source (
    project_id TEXT NOT NULL REFERENCES project(id), id TEXT NOT NULL, directory TEXT NOT NULL,
    files TEXT NOT NULL, scope TEXT, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    onboard INTEGER NOT NULL DEFAULT 0 CHECK (onboard IN (0, 1)),
    generation TEXT NOT NULL, binding_id TEXT NOT NULL, last_checked_at TEXT, last_changed_at TEXT, error TEXT,
    PRIMARY KEY (project_id, id)
  )`)
  transact(() => {
    const columns = new Set(db.prepare('PRAGMA table_info(repository_source)').all().map(column => column.name))
    if (!columns.has('onboard')) {
      db.exec('ALTER TABLE repository_source ADD COLUMN onboard INTEGER NOT NULL DEFAULT 0 CHECK (onboard IN (0, 1))')
    }
    if (!columns.has('binding_id')) {
      db.exec('ALTER TABLE repository_source ADD COLUMN binding_id TEXT')
      db.exec('UPDATE repository_source SET binding_id = generation')
    }
  })
  const projection = `SELECT project_id AS projectId, id, directory, files, scope, enabled, onboard, generation, binding_id AS bindingId,
    last_checked_at AS lastCheckedAt, last_changed_at AS lastChangedAt, error FROM repository_source`
  const binding = db.prepare(projection + ' WHERE project_id = ? AND id = ?')
  const projectBindings = db.prepare(projection + ' WHERE project_id = ? ORDER BY rowid')
  const activeBindings = db.prepare(projection + ' WHERE enabled = 1')
  const insert = db.prepare(`INSERT OR IGNORE INTO repository_source
    (project_id,id,directory,files,scope,enabled,onboard,generation,binding_id,last_checked_at,last_changed_at,error)
    VALUES (?,?,?,?,?,1,?,?,?,?,?,NULL)`)
  const rebind = db.prepare(`UPDATE repository_source SET directory=?, files=?, scope=?, enabled=1, onboard=?,
    generation=?, last_checked_at=?, last_changed_at=COALESCE(?,last_changed_at), error=NULL
    WHERE project_id=? AND id=? AND generation=?`)
  const updateMode = db.prepare(`UPDATE repository_source SET enabled=?, generation=?, error=?,
    last_checked_at=COALESCE(?,last_checked_at)
    WHERE project_id=? AND id=? AND generation=?`)
  const updateFiles = db.prepare(`UPDATE repository_source SET files=?, generation=?, error=NULL, last_checked_at=?,
    last_changed_at=COALESCE(?,last_changed_at) WHERE project_id=? AND id=? AND generation=?`)
  const detachSource = db.prepare('DELETE FROM repository_source WHERE project_id=? AND id=? AND generation=?')
  const checked = db.prepare(`UPDATE repository_source SET last_checked_at=?,
    last_changed_at=COALESCE(?,last_changed_at), error=? WHERE project_id=? AND id=? AND generation=? AND enabled=1`)
  const watchers = new Map()
  const scans = new Map()
  let timer, closed = false, started = false

  function ensureOpen() {
    if (closed) throw new CollaborationError(503, '仓库观察服务已关闭。')
  }

  function get(projectId, id) {
    if (!isId(id)) throw new InputError('请提供有效的仓库观察 ID。')
    const row = binding.get(projectId, id)
    if (!row) throw new CollaborationError(404, '找不到该项目的仓库绑定。')
    return row
  }

  function current(row) {
    if (closed) return null
    return binding.get(row.projectId, row.id)
  }

  function stillEnabled(row) {
    const live = current(row)
    return live?.generation === row.generation && live.enabled === 1
  }

  function stopWatcher(row) {
    const key = watchKey(row)
    const entry = watchers.get(key)
    if (entry?.generation !== row.generation) return
    watchers.delete(key)
    entry.controller.abort()
  }

  function changeMode(row, enabled, error) {
    if (updateMode.run(Number(enabled), randomUUID(), error, error ? now() : null,
      row.projectId, row.id, row.generation).changes !== 1) return false
    stopWatcher(row)
    return true
  }

  function verifyAnchor(world, row, required = true) {
    const node = observation(world, row.id)
    if ((required || node) && !observationMatches(node, row.directory)) throw new InvalidAnchor(missingEvidence)
    return node
  }

  function recordCheck(row, at, changed, error) {
    return checked.run(at, changed ? at : null, error, row.projectId, row.id, row.generation).changes === 1
  }

  function status(row) {
    const live = current(row)
    return live && publicSource(live, readProject(row.projectId))
  }

  async function scanSource(row) {
    try {
      const world = readProject(row.projectId)
      verifyAnchor(world, row)
      const snapshot = await scan(row.directory, { files: JSON.parse(row.files), requireCanonical: true, onboard: Boolean(row.onboard),
        mappedPaths: mappedPathsFor(world, row.id, row.directory), tolerateExplicitExcerptLoss: true })
      if (!stillEnabled(row)) return status(row)
      const at = now()
      const request = patch => {
        if (!stillEnabled(row)) throw sourceChanged()
        const world = readProject(row.projectId)
        verifyAnchor(world, row)
        if (!patch) return world
        return commit(row.projectId, patch, 'repository', () => {
          if (!recordCheck(row, at, true, null)) throw sourceChanged()
        })
      }
      const published = await publishRepository(request, snapshot, { id: row.id, requireExisting: true })
      if (stillEnabled(row) && !published) {
        verifyAnchor(readProject(row.projectId), row)
        recordCheck(row, at, false, null)
      }
    } catch (error) {
      if (!stillEnabled(row)) return status(row)
      if (error instanceof InvalidAnchor) changeMode(row, false, missingEvidence)
      else recordCheck(row, now(), false, unavailableRepository)
    }
    return status(row)
  }

  function refreshSource(row) {
    const key = watchKey(row)
    const previous = scans.get(key)
    if (previous?.generation === row.generation) return previous.promise
    const entry = { generation: row.generation }
    entry.promise = scanSource(row).finally(() => {
      if (scans.get(key) === entry) scans.delete(key)
    })
    scans.set(key, entry)
    return entry.promise
  }

  async function setSampleFile(projectId, id, { bindingId, path }, pinned) {
    ensureOpen()
    const row = get(projectId, id)
    let canonical
    if (typeof path === 'string' && path.length <= 400) {
      try { [canonical] = normalizeRepositoryFiles(row.directory, [path]) } catch {}
    }
    if (!isId(bindingId) || canonical === undefined || canonical !== path) throw new InputError('请选择仓库内的相对文件路径。')
    if (row.bindingId !== bindingId) throw sourceChanged()
    function checkedWorld() {
      ensureOpen()
      if (current(row)?.generation !== row.generation) throw sourceChanged()
      const world = readProject(projectId)
      try { verifyAnchor(world, row) }
      catch (error) { if (error instanceof InvalidAnchor) throw new CollaborationError(409, error.message); throw error }
      return world
    }
    const key = watchKey(row)
    while (scans.get(key)?.generation === row.generation) {
      await scans.get(key).promise
      checkedWorld()
    }
    const world = checkedWorld()
    const observed = repositoryIRIndex(world.nodes).get(id)
    const pathKey = file => observed.group.windows ? file.toLowerCase() : file
    const selected = pathKey(path)
    const paths = JSON.parse(row.files)
    const exists = paths.some(file => pathKey(file) === selected)
    if (exists === pinned) return status(row)
    if (pinned && !(observed.files.has(selected) || observed.excerpts.has(selected) ||
        observed.mappedFiles.get(selected)?.status === 'present' || observed.node.semantic.repository.documentation?.links
          .some(link => link.state !== 'unavailable' && pathKey(link.path) === selected))) {
      throw new InputError('请选择此仓库已观察或索引的文件。')
    }
    const files = pinned ? [...paths, path] : paths.filter(file => pathKey(file) !== selected)
    if (files.length > repositoryEvidenceFileLimit) throw new InputError('最多固定 8 个文件，请先取消固定其他文件。')

    const entry = { generation: row.generation }
    const operation = (async () => {
      let snapshot
      try {
        snapshot = await scan(row.directory, { files, requireCanonical: true, onboard: Boolean(row.onboard),
          mappedPaths: repositoryMappedPaths(observed), tolerateExplicitExcerptLoss: true })
      } catch { throw new InputError(unavailableRepository) }
      if (pinned && !snapshot.source.some(file => !file.automatic && pathKey(file.path) === selected)) {
        throw new InputError('无法采样此文件。请核对它仍是仓库内可读取的文本文件。')
      }
      const at = now(), generation = randomUUID()
      function persist(changed) {
        if (updateFiles.run(fileList(files), generation, at, changed ? at : null, projectId, id, row.generation).changes !== 1) {
          throw sourceChanged()
        }
      }
      let published
      try {
        published = await publishRepository(patch => {
          const currentWorld = checkedWorld()
          return patch ? commit(projectId, patch, 'repository', () => persist(true)) : currentWorld
        }, snapshot, { id, requireExisting: true })
      } catch (error) {
        if (error instanceof RepositoryObservationError) throw new InputError(error.message)
        throw error
      }
      if (!published) transact(() => {
        const latest = checkedWorld()
        if (Date.parse(observation(latest, id).semantic.observedAt) > Date.parse(snapshot.observedAt)) throw sourceChanged()
        persist(false)
      })
      stopWatcher(row)
      const stored = get(projectId, id)
      ensureWatcher(stored)
      return status(stored)
    })().finally(() => { if (scans.get(key) === entry) scans.delete(key) })
    entry.promise = operation.catch(() => status(row))
    scans.set(key, entry)
    return operation
  }

  function ensureWatcher(row) {
    if (!started || !row.enabled || closed) return
    const key = watchKey(row)
    const previous = watchers.get(key)
    if (previous?.generation === row.generation) return
    if (previous) previous.controller.abort()
    const controller = new AbortController()
    const entry = { generation: row.generation, controller }
    watchers.set(key, entry)
    void watch(row.directory, () => {
      if (stillEnabled(row)) return refreshSource(row)
      stopWatcher(row)
    }, { signal: controller.signal, delay: watchDelay, requireCanonical: true, onError: () => {
      if (stillEnabled(row)) recordCheck(row, now(), false, unavailableRepository)
    } }).catch(() => {
      if (stillEnabled(row)) recordCheck(row, now(), false, unavailableWatcher)
    }).finally(() => {
      if (watchers.get(key) === entry) watchers.delete(key)
      controller.abort()
    })
  }

  async function register(projectId, input, { uniqueDirectory = false } = {}) {
    ensureOpen()
    const { id, directory, files = [], scope, onboard = false } = input ?? {}
    if (!isId(id) || !localDirectory(directory) || !Array.isArray(files) || files.length > 8 || typeof onboard !== 'boolean' ||
        (scope !== undefined && scope !== null && !isId(scope))) {
      throw new InputError('请提供有效的观察 ID、本机绝对目录，以及至多 8 个仓库内文件。')
    }
    const first = readProject(projectId)
    const previous = binding.get(projectId, id)
    const initialNode = observation(first, id)
    const required = Boolean(previous || initialNode)
    let snapshot, explicitFiles
    const path = await resolveRepositoryDirectory(directory)
    ensureOpen()
    if (previous && previous.directory !== path) throw new CollaborationError(409, '当前 ID 已绑定到其他仓库目录。')
    const row = { projectId, id, directory: path }
    if ((required && !observationMatches(initialNode, path))) throw new CollaborationError(409, missingEvidence)
    if (!initialNode && scope != null && !observation(first, scope)) throw new InputError('找不到仓库观察的目标空间。')
    try {
      explicitFiles = normalizeRepositoryFiles(path, files)
      snapshot = await scan(path, { files: explicitFiles, requireCanonical: true, onboard,
        mappedPaths: mappedPathsFor(first, id, path) })
    }
    catch { throw new InputError(unavailableRepository) }
    ensureOpen()
    const normalizedFiles = fileList(onboard ? explicitFiles : snapshot.source.map(source => source.path))
    const at = now(), generation = randomUUID()
    const placement = initialNode ? initialNode.parentId : scope ?? null
    function registrationWorld() {
      ensureOpen()
      if (binding.get(projectId, id)?.generation !== previous?.generation) throw sourceChanged()
      const world = readProject(projectId)
      try { verifyAnchor(world, row, required) }
      catch (error) { if (error instanceof InvalidAnchor) throw new CollaborationError(409, error.message); throw error }
      return world
    }
    function persist(changed) {
      if (uniqueDirectory && projectBindings.all(projectId).some(row => row.directory === path && row.id !== id)) {
        throw new DirectoryAlreadyBound()
      }
      const checkedAt = changed ? at : null
      const result = previous
        ? rebind.run(path, normalizedFiles, placement, Number(onboard), generation, at, checkedAt, projectId, id, previous.generation)
        : insert.run(projectId, id, path, normalizedFiles, placement, Number(onboard), generation, generation, at, checkedAt)
      if (result.changes !== 1) throw sourceChanged()
    }
    let published
    try {
      published = await publishRepository(patch => {
        const world = registrationWorld()
        if (!patch) return world
        return commit(projectId, patch, 'repository', () => persist(true))
      }, snapshot, { id, scope: required ? undefined : placement, requireExisting: required })
    } catch (error) {
      if (error instanceof RepositoryObservationError) throw new InputError(error.message)
      throw error
    }
    if (!published) transact(() => { registrationWorld(); persist(false) })
    ensureOpen()
    if (previous) stopWatcher(previous)
    const stored = get(projectId, id)
    ensureWatcher(stored)
    return status(stored)
  }

  async function bind(projectId, { directory, scope }) {
    ensureOpen()
    if (scope !== undefined && scope !== null && !isId(scope)) throw new InputError('仓库观察空间无效。')
    const path = await resolveRepositoryDirectory(directory)
    ensureOpen()
    const world = readProject(projectId)
    function existing() {
      const current = readProject(projectId)
      const rows = projectBindings.all(projectId).filter(row => row.directory === path)
      const row = rows.find(row => observationMatches(observation(current, row.id), path))
      if (rows.length && !row) throw new CollaborationError(409, '此目录的旧观察对象已不存在。请先解除旧绑定，再重新添加文件夹。')
      return row && { source: row.enabled ? status(row) : setEnabled(projectId, row.id, true), created: false }
    }
    const linked = existing()
    if (linked) return linked
    const prior = world.nodes.find(node => observationMatches(node, path) && !binding.get(projectId, node.id))
    const repository = prior?.semantic.repository
    const automatic = new Set([...(repository?.entrypoints ?? []), ...(repository?.documentation?.links.map(link => link.path) ?? [])])
    const files = (prior?.sources ?? []).filter(isRepositoryExcerpt).flatMap(source => {
      const path = source.repositoryFile?.path
      if (!path || source.reasoning?.startsWith(repositoryExcerptReason.automatic)) return []
      return source.reasoning?.startsWith(repositoryExcerptReason.explicit) || (!repositoryReadme(path) && !automatic.has(path)) ? [path] : []
    })
    const onboard = files.length < repositoryEvidenceFileLimit || files.some(repositoryReadme)
    try {
      const source = await register(projectId, { id: prior?.id ?? `repository-${randomUUID()}`, directory: path, scope, files, onboard },
        { uniqueDirectory: true })
      return { source, created: true }
    } catch (error) {
      if (error instanceof DirectoryAlreadyBound || error.status === 409) {
        ensureOpen()
        const reuse = existing()
        if (reuse) return reuse
        if (error instanceof DirectoryAlreadyBound) throw sourceChanged()
      }
      throw error
    }
  }

  function setEnabled(projectId, id, enabled) {
    ensureOpen()
    if (typeof enabled !== 'boolean') throw new InputError('请提供仓库观察的启用状态。')
    const world = readProject(projectId)
    const row = get(projectId, id)
    if (enabled && !observationMatches(observation(world, id), row.directory)) {
      if (row.enabled) changeMode(row, false, missingEvidence)
      throw new CollaborationError(409, missingEvidence)
    }
    if (Boolean(row.enabled) !== enabled && !changeMode(row, enabled, null)) throw sourceChanged()
    const stored = get(projectId, id)
    ensureWatcher(stored)
    return status(stored)
  }

  return {
    runtimeStatus: () => ({ watchers: watchers.size, scans: scans.size }),
    list(projectId) {
      ensureOpen()
      const world = readProject(projectId)
      return projectBindings.all(projectId).map(row => publicSource(row, world))
    },
    attached(projectId, world = readProject(projectId)) {
      ensureOpen()
      const nodes = new Map(world.nodes.map(node => [node.id, node]))
      return projectBindings.all(projectId).filter(row => observationMatches(nodes.get(row.id), row.directory))
        .map(({ id, directory, bindingId }) => ({ id, directory, bindingId }))
    },
    register,
    bind,
    setSampleFile,
    refresh(projectId, id) {
      ensureOpen()
      readProject(projectId)
      const row = get(projectId, id)
      if (!row.enabled) throw new CollaborationError(409, '仓库观察已暂停。请启用后再检查。')
      ensureWatcher(row)
      return refreshSource(row)
    },
    setEnabled,
    detach(projectId, id) {
      ensureOpen()
      readProject(projectId)
      const row = get(projectId, id)
      if (detachSource.run(projectId, id, row.generation).changes !== 1) throw sourceChanged()
      stopWatcher(row)
    },
    start() {
      ensureOpen()
      if (started) return
      started = true
      for (const row of activeBindings.all()) ensureWatcher(row)
      timer = setInterval(() => {
        for (const row of activeBindings.all()) {
          ensureWatcher(row)
          void refreshSource(row).catch(() => {})
        }
      }, reconcileDelay)
      timer.unref()
    },
    close() {
      if (closed) return
      closed = true
      clearInterval(timer)
      for (const { controller } of watchers.values()) controller.abort()
      watchers.clear()
      scans.clear()
    },
  }
}
