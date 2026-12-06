import { isDependencyName } from '../src/repository-sdk.mjs'

const rowLimit = 240
const lockBytes = 2 * 1024 * 1024
const manifestBytes = 256 * 1024
const installedBytes = 64 * 1024
const projectFile = /^[a-z0-9][a-z0-9_. -]{0,120}\.(?:csproj|fsproj|vbproj)$/i
const npmExact = /^\d+\.\d+\.\d+(?:-[a-z\d-]+(?:\.[a-z\d-]+)*)?(?:\+[a-z\d-]+(?:\.[a-z\d-]+)*)?$/i
const npmAtom = /^(?:[~^=]|[<>]=?)?v?(?:\d+|[x*])(?:\.(?:\d+|[x*])){0,2}(?:-[a-z\d-]+(?:\.[a-z\d-]+)*)?(?:\+[a-z\d-]+(?:\.[a-z\d-]+)*)?$/i
const nugetExact = /^\d+(?:\.\d+){0,3}(?:-[a-z\d-]+(?:\.[a-z\d-]+)*)?(?:\+[a-z\d-]+(?:\.[a-z\d-]+)*)?$/i
const nugetFloat = /^(?:\d+\.){0,3}\*(?:-[a-z\d-]+(?:\.[a-z\d-]+)*)?$/i

function trimmedVersion(value) {
  return typeof value === 'string' && value.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : ''
}

export function npmVersionRange(value) {
  const version = trimmedVersion(value)
  if (!version) return null
  if (/^(?:latest|next|beta|canary|rc)$/i.test(version)) return version
  const valid = version.split('||').every(part => {
    const tokens = part.trim().replace(/([~^<>=]=?) +(?=[v\d*x])/ig, '$1').split(/ +/)
    const hyphen = tokens.length === 3 && tokens[1] === '-'
    return tokens.every((token, index) => hyphen && index === 1 || npmAtom.test(token))
  })
  return valid ? version : null
}

function nugetVersionRange(value) {
  const version = trimmedVersion(value)
  if (nugetExact.test(version) || nugetFloat.test(version)) return version
  const range = /^([[(])([^,)\]]*)(,([^)\]]*))?([\])])$/.exec(version)
  if (!range) return null
  const [, start, lower, interval, upper, end] = range
  if (interval === undefined) return start === '[' && end === ']' && nugetExact.test(lower.trim()) ? version : null
  const first = lower.trim()
  const last = upper.trim()
  return (first || last) && (!first || nugetExact.test(first)) && (!last || nugetExact.test(last)) ? version : null
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function keyed(registry, name) {
  return record(registry) && Object.hasOwn(registry, name) ? registry[name] : undefined
}

function npmDeclarations(manifest) {
  return [
    [manifest?.dependencies, false], [manifest?.devDependencies, true],
  ].flatMap(([values, development]) => record(values) ? Object.entries(values)
    .filter(([name]) => isDependencyName('npm', name))
    .map(([name, version]) => ({ name, version: npmVersionRange(version), development, ecosystem: 'npm', declaredAt: 'package.json' }))
    : []).slice(0, rowLimit)
}

function lockedNpmVersion(lock, name) {
  if (lock?.lockfileVersion === 1) {
    const entry = keyed(lock.dependencies, name)
    return npmExact.test(trimmedVersion(entry?.version)) ? entry.version.trim() : undefined
  }
  if (lock?.lockfileVersion !== 2 && lock?.lockfileVersion !== 3) return
  const entry = keyed(lock.packages, 'node_modules/' + name)
  const version = trimmedVersion(entry?.version)
  if (!entry?.link && (!entry?.name || entry.name === name) && npmExact.test(version)) return version
}

function preferredFile(files, names) {
  const name = names.find(candidate => files.has(candidate))
  return name && files.get(name).isFile() ? name : undefined
}

async function observeNpm(manifest, rootFiles, readJson) {
  const rows = npmDeclarations(manifest)
  if (!rows.length) return rows
  const lockPath = preferredFile(rootFiles, ['npm-shrinkwrap.json', 'package-lock.json'])
  const lock = lockPath ? await readJson(lockPath, lockBytes) : null
  const names = [...new Set(rows.map(row => row.name))]
  const installed = new Map()
  for (let offset = 0; offset < names.length; offset += 8) {
    await Promise.all(names.slice(offset, offset + 8).map(async name => {
      const path = 'node_modules/' + name + '/package.json'
      const local = await readJson(path, installedBytes)
      const version = trimmedVersion(local?.version)
      if (local?.name === name && npmExact.test(version)) installed.set(name, { version, path })
    }))
  }
  return rows.map(row => {
    const version = lockedNpmVersion(lock, row.name)
    return { ...row, ...(version ? { locked: { version, path: lockPath } } : {}),
      ...(installed.has(row.name) ? { installed: installed.get(row.name) } : {}) }
  })
}

function attributesOf(source) {
  const fields = new Map()
  const attribute = /[ \t\r\n]+([a-z_][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/iy
  for (let offset = 0; offset < source.length;) {
    attribute.lastIndex = offset
    const match = attribute.exec(source)
    if (!match) return null
    const key = match[1].toLowerCase()
    if (fields.has(key)) return null
    fields.set(key, match[3] ?? match[4])
    offset = attribute.lastIndex
  }
  return fields
}

// Read static root project declarations only. No imports, conditions or XML entities are evaluated.
function nugetDeclarations(source, path) {
  const xml = source.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, '')
  if (/<[!?]/.test(xml)) return []
  const tags = /<(\/?)([a-z][\w:.-]*)((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/ig
  const stack = []
  const declared = new Map()
  let offset = 0
  let rootSeen = false

  function finish(frame, content) {
    if (frame.versionOf) frame.versionOf.version = nugetVersionRange(content)
    if (!frame.dependency) return
    const key = frame.dependency.name.toLowerCase()
    const existing = declared.get(key)
    if (!existing) declared.set(key, frame.dependency)
    else if (existing.version !== frame.dependency.version) existing.version = null
  }

  for (const match of xml.matchAll(tags)) {
    const preceding = xml.slice(offset, match.index)
    offset = match.index + match[0].length
    if (preceding.includes('<') || (!stack.length && preceding.trim())) return []
    const [, close, rawTag, tail] = match
    const tag = rawTag.toLowerCase()
    if (close) {
      const frame = stack.pop()
      if (frame?.tag !== tag || tail.trim()) return []
      finish(frame, preceding)
      continue
    }
    const selfClosing = tail.endsWith('/')
    const attributes = attributesOf((selfClosing ? tail.slice(0, -1) : tail).trimEnd())
    if (!attributes || stack.at(-1)?.versionOf) return []
    if (!stack.length) {
      if (rootSeen || tag !== 'project') return []
      rootSeen = true
    }
    const parent = stack.at(-1)
    const conditional = attributes.has('condition') || Boolean(parent?.conditional)
    const frame = { tag, conditional }
    if (!conditional && tag === 'packagereference' && stack.length === 2 && parent.tag === 'itemgroup') {
      const name = attributes.get('include')
      if (isDependencyName('nuget', name) && !attributes.has('update') && !attributes.has('remove')) {
        frame.dependency = { name, version: nugetVersionRange(attributes.get('version')),
          development: false, ecosystem: 'nuget', declaredAt: path }
      }
    }
    if (!conditional && tag === 'version' && parent?.dependency) frame.versionOf = parent.dependency
    if (selfClosing) finish(frame, '')
    else stack.push(frame)
  }
  return stack.length || xml.slice(offset).trim() ? [] : [...declared.values()]
}

function lockedNugetVersions(lock) {
  if ((lock?.version !== 1 && lock?.version !== 2) || !record(lock.dependencies)) return new Map()
  const targets = Object.values(lock.dependencies)
  const direct = target => new Map((record(target) ? Object.entries(target) : []).flatMap(([name, dependency]) => {
    const version = trimmedVersion(dependency?.resolved)
    return dependency?.type === 'Direct' && nugetExact.test(version) ? [[name.toLowerCase(), version]] : []
  }))
  const versions = direct(targets[0])
  for (const target of targets.slice(1)) {
    const available = direct(target)
    for (const [name, version] of versions) if (available.get(name) !== version) versions.delete(name)
    if (!versions.size) break
  }
  return versions
}

async function observeNuget(rootFiles, readText, readJson, remaining) {
  const projects = [...rootFiles.values()].filter(file => file.isFile() && projectFile.test(file.name))
    .map(file => file.name).sort()
  const dependencies = []
  for (const project of projects.slice(0, 12)) {
    const source = await readText(project, manifestBytes)
    if (!source || source.truncated) continue
    const rows = nugetDeclarations(source.text, project).slice(0, remaining - dependencies.length)
    if (!rows.length) continue
    const projectLock = 'packages.' + project.slice(0, project.lastIndexOf('.')) + '.lock.json'
    const lockPath = preferredFile(rootFiles, projects.length === 1 ? [projectLock, 'packages.lock.json'] : [projectLock])
    const versions = lockedNugetVersions(lockPath ? await readJson(lockPath, lockBytes) : null)
    for (const row of rows) {
      const version = versions.get(row.name.toLowerCase())
      dependencies.push({ ...row, ...(version ? { locked: { version, path: lockPath } } : {}) })
    }
    if (dependencies.length === remaining) break
  }
  return dependencies
}

export async function observeDependencies({ entries, packageJson, readText, readJson }) {
  const rootFiles = new Map(entries.map(entry => [entry.name, entry]))
  const npm = await observeNpm(packageJson, rootFiles, readJson)
  const nuget = npm.length < rowLimit ? await observeNuget(rootFiles, readText, readJson, rowLimit - npm.length) : []
  return [...npm, ...nuget]
}

export function dependencyWatchPath(parts) {
  if (parts[0] !== 'node_modules') return false
  const owned = parts.slice(1)
  if (owned.at(-1) === 'package.json') owned.pop()
  if (!owned.length) return true
  if (owned.length === 1 && owned[0].startsWith('@')) return isDependencyName('npm', owned[0] + '/package')
  return isDependencyName('npm', owned.join('/'))
}
