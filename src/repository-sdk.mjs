import { repositoryIdentity, windowsRepositoryPath } from './repository-ir.mjs'

export const dependencyEcosystems = ['npm', 'nuget']
const npmName = /^(?:@[a-z\d][a-z\d_.-]*\/)?[a-z\d][a-z\d_.-]*$/i
const nugetName = /^[a-z\d][a-z\d_.-]*$/i

export function isDependencyName(ecosystem, name) {
  if (typeof name !== 'string' || name.length > 160) return false
  return ecosystem === 'npm' ? npmName.test(name) : ecosystem === 'nuget' && nugetName.test(name)
}

const versionPattern = /^v?(\d+)(?:\.(\d+)(?:\.(\d+)(?:\.(\d+))?)?)?(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i

function readVersion(value, ecosystem) {
  const match = versionPattern.exec(value)
  if (!match || (ecosystem === 'npm' && (!match[3] || match[4] || match.slice(1, 4).some(part => /^0\d/.test(part))))) return undefined
  const numbers = match.slice(1, 5).map(part => Number(part ?? 0))
  if (!numbers.every(Number.isSafeInteger)) return undefined
  const release = ecosystem === 'nuget' ? match[5]?.toLowerCase() : match[5]
  const identifiers = release?.split('.')
  if (ecosystem === 'npm' && identifiers?.some(part => /^0\d+$/.test(part))) return undefined
  return { numbers, release: identifiers }
}

function compareVersions(left, right) {
  for (const [index, value] of left.numbers.entries()) {
    if (value !== right.numbers[index]) return Math.sign(value - right.numbers[index])
  }
  if (!left.release || !right.release) return Number(!left.release) - Number(!right.release)
  for (const [index, part] of left.release.entries()) {
    const other = right.release[index]
    if (other === undefined) return 1
    if (part === other) continue
    const numeric = /^\d+$/.test(part), otherNumeric = /^\d+$/.test(other)
    if (numeric !== otherNumeric) return numeric ? -1 : 1
    if (numeric) return Math.sign(part.length - other.length) || (part < other ? -1 : 1)
    return part < other ? -1 : 1
  }
  return Math.sign(left.release.length - right.release.length)
}

function numericTupleMatches(left, right) {
  return left.numbers.every((part, index) => part === right.numbers[index])
}

function matchesNugetInterval(expected, actual, ecosystem) {
  const [, open, lower, upper, close] = /^([[(])\s*([^,\s]*)\s*,\s*([^,\s]*)\s*([\])])$/.exec(expected) ?? []
  if (!open || (!lower && open !== '(') || (!upper && close !== ')') || (!lower && !upper)) return undefined
  const min = lower ? readVersion(lower, ecosystem) : undefined
  const max = upper ? readVersion(upper, ecosystem) : undefined
  if ((lower && !min) || (upper && !max)) return undefined
  const first = min ? compareVersions(actual, min) : 1
  const last = max ? compareVersions(actual, max) : -1
  return (first > 0 || (first === 0 && open === '[')) && (last < 0 || (last === 0 && close === ']'))
}

function matchesComparatorSet(expected, actual, ecosystem) {
  const comparators = expected.trim().split(/\s+/).map(term => {
    const [, operator, value] = /^(<=|>=|=|<|>|~|\^)?(.+)$/.exec(term) ?? []
    return { operator, version: readVersion(value, ecosystem) }
  })
  if (comparators.some(({ operator, version }) => !version || (ecosystem !== 'npm' && ['^', '~'].includes(operator)))) return undefined
  const acceptsRelease = comparators.some(({ version }) => version.release && numericTupleMatches(actual, version))
  if (actual.release && !acceptsRelease) return false
  return comparators.every(({ operator, version }) => {
    const comparison = compareVersions(actual, version)
    if (operator === '>=') return comparison >= 0
    if (operator === '<=') return comparison <= 0
    if (operator === '>') return comparison > 0
    if (operator === '<') return comparison < 0
    if (operator === '^' || operator === '~') {
      const [major, minor] = version.numbers
      const stablePrefix = operator === '~' || major === 0 ? (operator === '^' && minor === 0 ? 3 : 2) : 1
      return comparison >= 0 && version.numbers.slice(0, stablePrefix).every((part, index) => part === actual.numbers[index])
    }
    return comparison === 0
  })
}

export function sdkVersionMatches(expected, observed, ecosystem) {
  const actual = readVersion(observed, ecosystem)
  if (!actual) return undefined
  expected = expected.trim()
  if (ecosystem === 'nuget' && /^[[(]/.test(expected)) {
    if (expected.startsWith('[') && expected.endsWith(']') && !expected.includes(',')) {
      const version = readVersion(expected.slice(1, -1).trim(), ecosystem)
      return version ? compareVersions(actual, version) === 0 : undefined
    }
    return matchesNugetInterval(expected, actual, ecosystem)
  }
  const terms = expected.split('||')
  const results = terms.map(term => matchesComparatorSet(term, actual, ecosystem))
  if (results.includes(true)) return true
  return results.includes(undefined) ? undefined : false
}

const dependencyKey = (ecosystem, name) => `${ecosystem}:${name.toLowerCase()}`

function dependencyFacts(observations, binding) {
  const key = dependencyKey(binding.ecosystem, binding.package)
  const versions = { installed: new Set(), locked: new Set() }
  for (const { dependencies } of observations) {
    for (const entry of dependencies) {
      if (dependencyKey(entry.ecosystem ?? 'npm', entry.name) !== key) continue
      for (const basis of ['installed', 'locked']) if (entry[basis]) versions[basis].add(entry[basis].version)
    }
  }
  if (versions.installed.size > 1 || versions.locked.size > 1) return { reason: 'conflicting-observations' }
  const installed = versions.installed.values().next().value, locked = versions.locked.values().next().value
  return { ...(installed && { installed }), ...(locked && { locked }) }
}

function referencedEvidence(binding, nodes) {
  const { objectId, sourceId } = binding.evidence ?? {}
  const reference = nodes.get(objectId)
  const object = reference?.sourceId ? nodes.get(reference.sourceId) : reference
  if (!object || object.semantic?.status === 'rejected') return undefined
  if (sourceId) return object.sources?.find(source => source.id === sourceId)
  return { id: object.id, kind: object.kind, text: object.text, sources: object.sources }
}

export function sdkBindingStatusResolver(nodes) {
  const objects = new Map(nodes.map(node => [node.id, node]))
  const repositories = new Map()
  for (const node of nodes) {
    const { repository, observedAt, status } = node.semantic ?? {}
    if (node.sourceId || !repository || status === 'rejected') continue
    const key = repositoryIdentity(repository.path)
    const time = Date.parse(observedAt) || 0
    const latest = repositories.get(key)
    const entry = { id: node.id, ...repository }
    if (!latest || time > latest.time) repositories.set(key, { time, observations: [entry] })
    else if (time === latest.time) latest.observations.push(entry)
  }
  return binding => {
    if (binding.verification !== 'verified') return { state: 'unverified' }
    if (!binding.evidence?.url && !referencedEvidence(binding, objects)) return { state: 'unknown', reason: 'missing-evidence' }
    let repository = repositories.get(repositoryIdentity(binding.repository))
    if (!repository) {
      const matches = [...repositories.values()].filter(({ observations: [entry] }) =>
        windowsRepositoryPath(entry.path) ? entry.name.toLowerCase() === binding.repository.toLowerCase() : entry.name === binding.repository)
      if (matches.length > 1) return { state: 'unknown', reason: 'repository-ambiguous' }
      repository = matches[0]
    }
    if (!repository) return { state: 'unknown', reason: 'missing-version' }
    const observationId = repository.observations[0].id
    const { installed, locked, reason } = dependencyFacts(repository.observations, binding)
    const observedVersion = installed ?? locked
    if (!observedVersion) return { state: 'unknown', reason: reason ?? 'missing-version', observationId }
    const basis = installed ? 'installed' : 'locked'
    const facts = { observedVersion, basis, observationId, ...(installed && locked && { lockedVersion: locked }) }
    const matches = [observedVersion, ...(installed && locked && installed !== locked ? [locked] : [])]
      .map(version => sdkVersionMatches(binding.version, version, binding.ecosystem))
    if (matches.includes(false)) return { state: 'changed', reason: 'version-mismatch', ...facts }
    if (matches.includes(undefined)) return { state: 'unknown', reason: 'unsupported-version', ...facts }
    return { state: 'current', ...facts }
  }
}

export function sdkBindingStatuses(nodes, bindings) {
  return bindings?.length ? bindings.map(sdkBindingStatusResolver(nodes)) : []
}

export function changedSdkBindings(previous, next) {
  const previousBindings = new Map(previous.filter(node => !node.sourceId && node.semantic?.ir?.bindings?.length)
    .map(node => [node.id, node.semantic.ir.bindings]))
  if (!previousBindings.size) return []
  const previousStatus = sdkBindingStatusResolver(previous), currentStatus = sdkBindingStatusResolver(next)
  const previousNodes = new Map(previous.map(node => [node.id, node])), currentNodes = new Map(next.map(node => [node.id, node]))
  const basis = ({ state, observedVersion, lockedVersion, reason }) => JSON.stringify([state, observedVersion, lockedVersion, reason])
  return next.filter(node => {
    const bindings = node.semantic?.ir?.bindings
    return !node.sourceId && bindings?.length && JSON.stringify(previousBindings.get(node.id)) === JSON.stringify(bindings) &&
      bindings.some(binding => basis(previousStatus(binding)) !== basis(currentStatus(binding)) ||
        JSON.stringify(referencedEvidence(binding, previousNodes)) !== JSON.stringify(referencedEvidence(binding, currentNodes)))
  }).map(node => node.id)
}
