import { repositoryExcerptAnchors, repositoryExcerptKind } from './repository-anchors.mjs'

export function isRepositoryCommit(value) {
  return typeof value === 'string' && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value)
}

export function windowsRepositoryPath(path) {
  return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path)
}

export function repositoryIdentity(path) {
  return windowsRepositoryPath(path) ? path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
    : path.replace(/\/+$/, '') || '/'
}

function fileKey(path, windows) {
  const relative = path.replaceAll('\\', '/')
  return windows ? relative.toLowerCase() : relative
}

function repositoryObservations(nodes) {
  return nodes.filter(node => !node.sourceId && node.semantic?.repository)
}

export function isRepositoryExcerpt(source) {
  return source.repositoryFile !== null && /^repository-file-(?:\d+|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(source.id)
}

function observationFiles(node) {
  const { repository } = node.semantic
  const windows = windowsRepositoryPath(repository.path)
  const files = new Map((repository.files ?? []).map(file => [fileKey(file.path, windows), file]))
  const mappedFiles = new Map((repository.mappedFiles ?? []).map(file => [fileKey(file.path, windows), file]))
  const excerpts = new Map()
  for (const source of node.sources ?? []) {
    if (!isRepositoryExcerpt(source) || typeof source.excerpt !== 'string') continue
    // Older 160-character labels may be clipped and cannot establish an exact path.
    const legacyPath = typeof source.label === 'string' && source.label.length < 160 ? source.label : undefined
    const suppliedPath = source.repositoryFile?.path ?? legacyPath
    if (!suppliedPath) continue
    const key = fileKey(suppliedPath, windows)
    const path = (source.repositoryFile?.path ?? files.get(key)?.path ?? suppliedPath).replaceAll('\\', '/')
    if (/[:\u0000-\u001f\u007f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) continue
    const truncated = source.repositoryFile?.truncated ?? (source.reasoning === '记录了文件开头。' || source.excerpt.length === 4000)
    excerpts.set(key, { path, source, truncated })
  }
  return { files, excerpts, mappedFiles }
}

function addAlias(aliases, name, group) {
  if (!aliases.has(name)) aliases.set(name, new Set())
  aliases.get(name).add(group)
}

export function repositoryIRIndex(nodes) {
  const groups = new Map()
  const observations = new Map()
  const names = new Map()
  const windowsNames = new Map()
  for (const node of repositoryObservations(nodes)) {
    const { repository } = node.semantic
    const key = repositoryIdentity(repository.path)
    if (!groups.has(key)) groups.set(key, { key, windows: windowsRepositoryPath(repository.path), mappings: new Map() })
    const group = groups.get(key)
    addAlias(group.windows ? windowsNames : names, group.windows ? repository.name.toLowerCase() : repository.name, group)
    observations.set(node.id, { node, group, ...observationFiles(node) })
  }
  function resolve(reference) {
    const exact = groups.get(repositoryIdentity(reference))
    if (exact) return exact
    const aliases = new Set([...(names.get(reference) ?? []), ...(windowsNames.get(reference.toLowerCase()) ?? [])])
    if (aliases.size === 1) return aliases.values().next().value
  }
  for (const node of nodes) {
    if (node.sourceId) continue
    for (const location of node.semantic?.ir?.code ?? []) {
      const group = resolve(location.repository)
      if (!group) continue
      const key = fileKey(location.path, group.windows)
      if (!group.mappings.has(key)) group.mappings.set(key, [])
      group.mappings.get(key).push({ node, location })
    }
  }
  return observations
}

function revisionStatus(mapped, observed) {
  if (!isRepositoryCommit(observed) || !/^[a-f\d]{7,64}$/i.test(mapped)) return 'unknown'
  return observed.toLowerCase().startsWith(mapped.toLowerCase()) ? 'match' : 'different'
}

export function repositoryMappedPaths({ group, files, excerpts }) {
  return [...group.mappings.entries()].map(([key, mappings]) =>
    files.get(key)?.path ?? excerpts.get(key)?.path ?? mappings[0].location.path).sort()
}

export function repositoryIRFiles(observation) {
  const { node, files, excerpts, mappedFiles, group } = observation
  return [...new Set([...files.keys(), ...excerpts.keys(), ...mappedFiles.keys(), ...group.mappings.keys()])].map(key => {
    const file = files.get(key)
    const excerptRecord = excerpts.get(key)
    const mappedFile = mappedFiles.get(key)
    const mappings = (group.mappings.get(key) ?? []).map(entry => {
      const checkedAt = entry.node.semantic.checkedAt ?? entry.node.semantic.observedAt
      return { ...entry, revision: revisionStatus(entry.location.revision, node.semantic.repository.revision),
        modifiedAfterCheck: Boolean(file && checkedAt && Date.parse(file.modifiedAt) > Date.parse(checkedAt)) }
    })
    const path = excerptRecord?.path ?? file?.path ?? mappedFile?.path ?? mappings[0].location.path
    const entry = { key, path, file, mappedFile, mappings, anchors: [] }
    if (!excerptRecord) return entry
    const { source: excerptSource, truncated: excerptTruncated } = excerptRecord
    const { excerpt } = excerptSource
    const { repository, observedAt } = node.semantic
    const kind = repositoryExcerptKind(path)
    const location = {
      repository: repository.path, path, revision: 'working-tree',
      ...(kind ? { kind } : {}),
      ...(observedAt ? { observed: { observationId: node.id, sourceId: excerptSource.id, at: observedAt } } : {}),
    }
    const anchors = repositoryExcerptAnchors(path, excerpt, excerptTruncated).map(({ type, ...span }) =>
      ({ type, location: { ...location, ...span } }))
    return { ...entry, excerpt, excerptSource, excerptTruncated, location, anchors }
  }).sort((a, b) => a.path.localeCompare(b.path))
}

function capturedSpan(record, { symbol, startLine, endLine }) {
  const { source: { excerpt }, truncated, path } = record
  if (startLine === undefined) {
    const matches = symbol && repositoryExcerptAnchors(path, excerpt, truncated).filter(anchor => anchor.symbol === symbol)
    if (matches?.length !== 1) return { status: 'span-unresolved' }
    startLine = matches[0].startLine
    endLine = matches[0].endLine
  }
  const lines = excerpt.split(/\r\n|\r|\n/)
  if (truncated || /[\r\n]$/.test(excerpt)) lines.pop()
  if (!excerpt || startLine > lines.length) return { status: 'outside-capture' }
  const requestedEnd = endLine ?? startLine
  const capturedEnd = Math.min(requestedEnd, lines.length, startLine + 5)
  const selected = lines.slice(startLine - 1, capturedEnd).join('\n')
  const text = selected.slice(0, 480).toWellFormed()
  const textEnd = text.length < selected.length ? startLine + text.replace(/\n$/, '').split('\n').length - 1 : capturedEnd
  return { status: 'captured', startLine, endLine: textEnd, text,
    ...(capturedEnd < requestedEnd || text.length < selected.length ? { truncated: true } : {}) }
}

export function repositoryIRContextResolver(nodes) {
  const observations = repositoryIRIndex(nodes.filter(node =>
    !node.semantic?.repository || node.semantic.status !== 'rejected' && node.semantic.lifecycle !== 'superseded'))
  const latest = new Map()
  for (const observation of observations.values()) {
    const { node, group } = observation
    const previous = latest.get(group)?.node
    const at = Date.parse(node.semantic.observedAt) || 0
    const before = Date.parse(previous?.semantic.observedAt) || 0
    if (!previous || at > before || (at === before && node.id < previous.id)) latest.set(group, observation)
  }
  const locations = new Map()
  for (const current of latest.values()) {
    for (const [key, mappings] of current.group.mappings) {
      for (const mapping of mappings) locations.set(mapping.location, { current, key, node: mapping.node })
    }
  }
  return location => {
    const mapping = locations.get(location)
    if (!mapping) return { status: 'repository-unresolved' }
    const { current, key, node } = mapping
    const { repository, observedAt } = current.node.semantic
    const file = current.files.get(key)
    const mappedStatus = current.mappedFiles.get(key)?.status
    const checkedAt = node.semantic.checkedAt ?? node.semantic.observedAt
    const observation = { id: current.node.id, at: observedAt, head: repository.revision,
      checkout: revisionStatus(location.revision, repository.revision), mappedStatus,
      ...(file && checkedAt && Date.parse(file.modifiedAt) > Date.parse(checkedAt) ? { modifiedAfterCheck: true } : {}) }

    const original = location.observed && observations.get(location.observed.observationId)
    const originalExcerpt = original?.excerpts.get(key)
    const exact = original?.group === current.group && originalExcerpt?.source.id === location.observed?.sourceId &&
      Date.parse(original.node.semantic.observedAt) === Date.parse(location.observed.at)
    const basis = exact ? original : current
    const currentExcerpt = mappedStatus === 'missing' ? undefined : current.excerpts.get(key)
    const record = exact ? originalExcerpt : currentExcerpt
    const originalCapture = location.observed && (exact ? 'available' : 'unavailable')
    const evidence = record ? { basis: exact ? 'mapped-observation' : 'current-observation',
      observationId: basis.node.id, sourceId: record.source.id, at: basis.node.semantic.observedAt,
      revision: 'working-tree', path: record.path, ...capturedSpan(record, location),
    } : { status: 'not-captured' }
    return { observation, ...(originalCapture && { originalCapture }), evidence }
  }
}

function differentExcerpt(previous, next) {
  if (previous === undefined || next === undefined) return false
  const length = Math.min(previous.length, next.length)
  return previous.slice(0, length) !== next.slice(0, length)
}

function mappedFileProof(row) {
  if (!row || row.status === 'unavailable') return row?.lastKnown
  const { status, digest } = row
  return { status, ...(digest !== undefined && { digest }) }
}

export function retainMappedFileProof(previous, current) {
  if (!current.mappedFiles) return current
  const windows = windowsRepositoryPath(current.path)
  const comparable = previous && repositoryIdentity(previous.path) === repositoryIdentity(current.path)
  const before = new Map((comparable ? previous.mappedFiles ?? [] : []).map(row => [fileKey(row.path, windows), row]))
  const mappedFiles = current.mappedFiles.map(({ lastKnown: _retained, ...file }) => {
    if (file.status !== 'unavailable') return file
    const lastKnown = mappedFileProof(before.get(fileKey(file.path, windows)))
    return lastKnown ? { ...file, lastKnown } : file
  })
  return { ...current, mappedFiles }
}

export function changedRepositoryIR(previous, next) {
  const before = new Map(repositoryObservations(previous).map(node => [node.id, node]))
  let observations
  const changes = []
  for (const node of repositoryObservations(next)) {
    const existing = before.get(node.id)
    if (!existing) continue
    const priorRepository = existing.semantic.repository
    const currentRepository = node.semantic.repository
    if (repositoryIdentity(priorRepository.path) !== repositoryIdentity(currentRepository.path)) continue
    const prior = observationFiles(existing)
    const current = observationFiles(node)
    const contentChanges = new Set()
    for (const key of new Set([...current.files.keys(), ...current.excerpts.keys(), ...current.mappedFiles.keys()])) {
      const old = prior.files.get(key)
      const file = current.files.get(key)
      const mapped = current.mappedFiles.get(key)
      const oldReceipt = prior.mappedFiles.get(key)
      const oldMapped = mappedFileProof(oldReceipt)
      if (mapped?.status === 'unavailable' || (oldReceipt?.status === 'unavailable' && !oldMapped)) continue
      if (mapped?.status === 'missing') {
        if (oldMapped?.status === 'present' || (!oldMapped && (old || prior.excerpts.has(key)))) contentChanges.add(key)
        continue
      }
      if (mapped?.status === 'present' && (oldMapped?.status === 'missing' ||
          (oldMapped?.digest && mapped.digest && oldMapped.digest !== mapped.digest))) {
        contentChanges.add(key)
        continue
      }
      if (oldMapped?.status === 'missing') continue
      // A touched timestamp or a change in scan coverage cannot establish content changed.
      if ((old && file && old.bytes !== file.bytes) ||
          differentExcerpt(prior.excerpts.get(key)?.source.excerpt, current.excerpts.get(key)?.source.excerpt)) {
        contentChanges.add(key)
      }
    }
    const oldRevision = priorRepository.revision
    const newRevision = currentRepository.revision
    const checkoutChanged = isRepositoryCommit(oldRevision) && isRepositoryCommit(newRevision) &&
      oldRevision.toLowerCase() !== newRevision.toLowerCase()
    if (!contentChanges.size && !checkoutChanged) continue

    observations ??= repositoryIRIndex(next)
    const { group } = observations.get(node.id)
    const keys = new Set(contentChanges)
    if (checkoutChanged) for (const key of group.mappings.keys()) keys.add(key)
    for (const key of keys) {
      const entries = group.mappings.get(key) ?? []
      // A new commit invalidates a previously matching pin even when sampled file
      // contents are unchanged. Worktree anchors still depend on actual samples.
      const mapped = contentChanges.has(key) ? entries : entries.filter(({ location }) =>
        revisionStatus(location.revision, oldRevision) === 'match' &&
        revisionStatus(location.revision, newRevision) === 'different')
      if (!contentChanges.has(key) && !mapped.length) continue
      changes.push({ observationId: node.id,
        path: current.excerpts.get(key)?.path ?? current.files.get(key)?.path ?? current.mappedFiles.get(key)?.path ?? mapped[0]?.location.path ?? key,
        mappedIds: [...new Set(mapped.map(({ node }) => node.id))] })
    }
  }
  return changes
}
