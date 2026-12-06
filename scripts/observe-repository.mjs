import { watch } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { maxSourceReferences } from '../src/project.mjs'
import { isRepositoryRootEntryName, isRepositoryScriptName, repositoryDocumentationLimit, repositoryDraft, repositoryEntryExcerptLimit,
  repositoryEvidenceFileLimit, repositoryExcerpt, repositoryMappedFileLimit, repositoryNestedSampleLimit, repositoryReadme, repositoryRootEntryLimit,
  repositoryScriptLimit, repositoryTag } from '../src/repository-observation.mjs'
import { isRepositoryCommit, isRepositoryExcerpt, retainMappedFileProof, windowsRepositoryPath } from '../src/repository-ir.mjs'
import { isDependencyName } from '../src/repository-sdk.mjs'
import { parseInline } from '../src/research-markdown.mjs'
import { nextAdjacentPosition } from '../src/workspace-view.mjs'
import { dependencyWatchPath, npmVersionRange, observeDependencies } from './repository-dependencies.mjs'

const ignoredDirectories = new Set(['node_modules', 'dist', 'build', 'target', '__pycache__', 'vendor', 'data'])
const manifests = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'packages.lock.json',
  'pnpm-lock.yaml', 'yarn.lock', 'deno.json', 'bun.lock',
  'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'global.json', 'pyproject.toml', 'requirements.txt', 'uv.lock',
  'Pipfile', 'Pipfile.lock', 'Gemfile', 'Gemfile.lock', 'composer.json', 'pom.xml', 'build.gradle', 'build.gradle.kts'])
const knownEntryFiles = ['server.mjs', 'server.js', 'index.js', 'src/main.jsx', 'src/main.tsx', 'src/main.ts', 'src/index.js',
  'src/index.ts', 'main.py', 'app.py', 'main.go', 'src/main.rs', 'Program.cs']
const executableSource = /\.(?:[cm]?[jt]sx?|py|go|rs|cs|fs|java|kt|rb|php|sh|ps1)$/i
const standardNpmScripts = ['build', 'start', 'dev', 'test', 'check', 'lint', 'typecheck', 'preview']
const runtimeFiles = ['.nvmrc', '.node-version', '.python-version', '.tool-versions']
const sourceFile = /\.(?:md|mjs|cjs|jsx?|tsx?|py|go|rs|cs|json|toml|ya?ml)$/i
const networkPath = /^[\\/]{2}/
const credentialPath = /^(?:\.env(?:\.|$)|\.(?:git|aws|ssh|gnupg|npmrc|netrc|pypirc|git-credentials)$|\.?(?:credentials?|secrets?)(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$))|\.(?:key|p12|pfx|kdbx|pem)$/i
const sensitiveDoc = /^(?:api[-_]?keys?|passwords?|(?:access[-_])?tokens?|private[-_]?keys?)(?:[._ -]|$)/i
const documentSegment = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._@+-]*$/u
const evidenceFileLimit = repositoryEvidenceFileLimit
const mappedFileByteLimit = 1024 * 1024

function within(root, path) {
  const location = relative(root, path)
  return !isAbsolute(location) && location !== '..' && !location.startsWith('..' + sep)
}

async function checkedRepositoryRoot(directory, { canonical = false, local = canonical } = {}) {
  if (typeof directory !== 'string' || !directory.trim()) throw Error('请指定要观察的本地仓库目录。')
  const selected = resolve(directory)
  if ((canonical && !isAbsolute(directory)) || (local && networkPath.test(selected))) throw Error('绑定目录须为本机绝对路径。')
  const root = await realpath(selected)
  if (local && networkPath.test(root)) throw Error('绑定目录须为本机绝对路径。')
  if (canonical && root !== directory) throw Error('已绑定的仓库目录已改变，请重新确认目录。')
  return root
}

function selectableRepositoryFile(root, input) {
  const file = typeof input === 'string' ? input.replaceAll('\\', '/') : ''
  if (!file || isAbsolute(file) || /[:\u0000-\u001f\u007f]/.test(file)) return null
  const actual = resolve(root, file)
  const path = relative(root, actual).split(sep).join('/')
  if (!path || !within(root, actual) || path.split('/').some(part => credentialPath.test(part))) return null
  return path
}

export function normalizeRepositoryFiles(root, files = []) {
  if (!Array.isArray(files) || files.length > evidenceFileLimit) throw Error('一次最多读取 8 个明确选择的源文件。')
  return [...new Set(files.map(file => {
    const path = selectableRepositoryFile(root, file)
    if (!path) throw Error('持续观测的摘录路径须指向仓库内的非凭据文件。')
    return path
  }))]
}

async function fileDetails(root, path, requireCanonical = false) {
  if (isAbsolute(path) || !within(root,resolve(root,path))) return null
  try {
    const actual = await realpath(resolve(root,path))
    if (!within(root,actual) || (requireCanonical && relative(resolve(root,path),actual) !== '')) return null
    const info = await stat(actual)
    if (!info.isFile()) return null
    return { path:relative(root,requireCanonical ? actual : resolve(root,path)).split(sep).join('/'), bytes:info.size, modifiedAt:info.mtime.toISOString() }
  } catch (error) {
    if (['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code)) return null
    throw error
  }
}

function documentPath(index, url) {
  const target = url.split('#', 1)[0]
  if (/%(?:2f|5c)/i.test(target)) return null
  let decoded
  try { decoded = decodeURIComponent(target) }
  catch { return null }
  if (decoded.length > 400 || !/\.m(?:d|arkdown)$/i.test(decoded)) return null
  const parts = index.split('/').slice(0, -1)
  for (const part of decoded.split('/')) {
    if (part === '.') continue
    if (part === '..') {
      if (!parts.length) return null
      parts.pop()
    } else {
      if (!documentSegment.test(part) || part.endsWith(' ') || part.endsWith('.') || ignoredDirectories.has(part.toLowerCase()) ||
          credentialPath.test(part) || sensitiveDoc.test(part)) return null
      parts.push(part)
    }
  }
  const path = parts.join('/')
  return path.length <= 400 ? path : null
}

function* inlineLinks(tokens) {
  for (const token of tokens) {
    if (token.type === 'link') yield token
    else if (token.tokens) yield* inlineLinks(token.tokens)
  }
}

const documentKey = path => process.platform === 'win32' ? path.toLowerCase() : path

async function inspectDocumentation(root, source, captured, seen, limit, from) {
  const sample = repositoryExcerpt(source.excerpt, source.truncated, 4000)
  const lines = sample.excerpt.replace(/<!--[\s\S]*?(?:-->|$)/g, comment => comment.replace(/[^\r\n]/g, ' ')).split(/\r?\n/)
  const declarations = []
  let fence, truncated = sample.truncated
  for (const [i, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      continue
    }
    if (marker) { fence = marker[1]; continue }
    if (/^(?: {4}|\t)/.test(line)) continue
    for (const token of inlineLinks(parseInline(line))) {
      const path = documentPath(source.path, token.url)
      if (!path) continue
      const key = documentKey(path)
      if (seen.has(key)) continue
      seen.add(key)
      const label = token.label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 160).toWellFormed()
      declarations.push({ path, label: label || path.slice(0, 160).toWellFormed(), line: i + 1, ...(from && { from }) })
      if (declarations.length > limit) break
    }
    if (declarations.length > limit) { truncated = true; break }
  }
  const links = await Promise.all(declarations.slice(0, limit).map(async link => {
    const file = await fileDetails(root, link.path, true)
    const path = file?.path ?? link.path
    const state = file ? captured.has(documentKey(path)) ? 'captured' : 'indexed' : 'unavailable'
    return { ...link, path, state }
  }))
  return { links, ...(truncated && { truncated }) }
}

async function readExcerpt(root, path, requireCanonical) {
  const preview = await readText(root, path, 16384, requireCanonical)
  return preview && { path: preview.path, ...repositoryExcerpt(preview.text, preview.truncated, 16384) }
}

async function repositoryReadmeSource(root, entries, source, onboard) {
  let readme = source.find(file => repositoryReadme(file.path))
  if (!readme && onboard) {
    const candidates = entries.filter(entry => entry.isFile() && repositoryReadme(entry.name)).map(entry => entry.name)
      .sort((a, b) => a.length - b.length || a.localeCompare(b))
    for (const name of candidates) {
      readme = await readExcerpt(root, name, true)
      if (readme) {
        if (source.length < evidenceFileLimit) source.push({ ...readme, automatic: true })
        break
      }
    }
  }
  return readme && await fileDetails(root, readme.path, true) ? readme : undefined
}

async function repositoryDocumentationSources(root, readme, source, onboard) {
  if (!readme) return undefined
  const captured = new Map(source.map(file => [documentKey(file.path), file]))
  const seen = new Set([documentKey(readme.path)])
  const direct = await inspectDocumentation(root, readme, captured, seen, repositoryDocumentationLimit)
  const documentation = { index: readme.path, ...direct }
  if (!onboard) return documentation

  async function capture(links, remaining) {
    for (const link of links) {
      if (remaining <= 0) break
      if (link.state !== 'indexed') continue
      const file = await readExcerpt(root, link.path, true)
      link.state = file ? 'captured' : 'unavailable'
      if (file) {
        const excerpt = { ...file, automatic: true }
        source.push(excerpt)
        captured.set(documentKey(file.path), excerpt)
        remaining--
      }
    }
  }

  await capture(direct.links, evidenceFileLimit - source.length)
  const nested = []
  for (const link of direct.links) {
    const parent = captured.get(documentKey(link.path))
    if (!parent || link.state !== 'captured') continue
    const result = await inspectDocumentation(root, parent, captured, seen,
      repositoryDocumentationLimit - direct.links.length - nested.length, link.path)
    nested.push(...result.links)
    if (result.truncated) documentation.truncated = true
  }
  await capture(nested, repositoryNestedSampleLimit)
  documentation.links = [...direct.links, ...nested]
  return documentation
}

async function addTrackedFiles(root, directories, candidates) {
  const pending = directories.map(path=>({path,level:1}))
  for (let index=0;index<pending.length && index<40 && candidates.size<80;index++) {
    const { path,level } = pending[index]
    const entries = await readdir(join(root,path),{withFileTypes:true}).catch(error=>{
      if (['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code)) return []
      throw error
    })
    for (const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || ignoredDirectories.has(entry.name)) continue
      const child = join(path,entry.name)
      if (entry.isFile() && sourceFile.test(entry.name)) candidates.add(child)
      else if (entry.isDirectory() && level<3 && pending.length<40) pending.push({path:child,level:level+1})
      if (candidates.size>=80) break
    }
  }
}

async function readText(root, path, maximum, requireCanonical) {
  if (typeof path !== 'string' || isAbsolute(path)) return null
  const selected = resolve(root, path)
  if (!within(root, selected)) return null
  let handle
  try {
    const actual = await realpath(selected)
    if (!within(root, actual) || (requireCanonical && relative(selected, actual) !== '')) return null
    if (!(await stat(actual)).isFile()) return null
    handle = await open(actual, 'r')
    const info = await handle.stat()
    if (!info.isFile()) return null
    const buffer = Buffer.alloc(Math.min(info.size, maximum))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (buffer.subarray(0, bytesRead).includes(0)) return null
    return { text: buffer.toString('utf8', 0, bytesRead), truncated: info.size > bytesRead,
      path:relative(root, requireCanonical ? actual : selected).split(sep).join('/') }
  } catch (error) {
    if (['ENOENT', 'EISDIR', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return null
    throw error
  } finally {
    await handle?.close()
  }
}

async function readJson(root, path, requireCanonical, maximum = 256 * 1024) {
  const source = await readText(root, path, maximum, requireCanonical)
  if (!source || source.truncated) return null
  try { return JSON.parse(source.text.replace(/^\uFEFF/, '')) }
  catch { return null }
}

async function missingRepositoryPath(root, path) {
  let checked = root
  try {
    if (await realpath(root) !== root) return false
  } catch { return false }
  for (const part of path.split('/')) {
    checked = join(checked, part)
    try {
      if ((await lstat(checked)).isSymbolicLink()) return false
    } catch (error) {
      return error.code === 'ENOENT'
    }
  }
  return false
}

const sameFileVersion = (first, second) => first.dev === second.dev && first.ino === second.ino &&
  first.size === second.size && first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs

async function checkMappedFile(root, path) {
  const selected = resolve(root, path)
  const unavailable = { path, status: 'unavailable' }
  let actual
  try { actual = await realpath(selected) }
  catch (error) {
    return error.code === 'ENOENT' && await missingRepositoryPath(root, path) ? { path, status: 'missing' } : unavailable
  }
  if (!within(root, actual) || relative(selected, actual) !== '') return unavailable
  const present = { path, status: 'present' }
  let handle
  try {
    const identified = await lstat(actual)
    if (!identified.isFile()) return unavailable
    if (identified.size > mappedFileByteLimit) return present
    handle = await open(actual, 'r')
    const before = await handle.stat()
    if (!sameFileVersion(identified, before)) return unavailable
    const bytes = Buffer.alloc(before.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) return unavailable
      offset += bytesRead
    }
    if (!sameFileVersion(before, await handle.stat()) || !sameFileVersion(before, await lstat(selected)) ||
        relative(selected, await realpath(selected)) !== '') return unavailable
    return { ...present, digest: createHash('sha256').update(bytes).digest('hex') }
  } catch {
    return unavailable
  } finally {
    await handle?.close()
  }
}

async function gitHead(root, requireCanonical) {
  const head = (await readText(root, '.git/HEAD', 1024, requireCanonical))?.text.trim()
  if (isRepositoryCommit(head)) return { revision: head, ref: null }
  const ref = /^ref: (refs\/[\w./-]+)$/.exec(head ?? '')?.[1]
  if (!ref || ref.split('/').some(part => !part || part === '.' || part === '..')) return { revision: null, ref: null }
  const loose = (await readText(root, '.git/' + ref, 1024, requireCanonical))?.text.trim()
  if (isRepositoryCommit(loose)) return { revision: loose, ref }
  const packed = (await readText(root, '.git/packed-refs', 2 * 1024 * 1024, requireCanonical))?.text ?? ''
  const match = packed.split(/\r?\n/).map(line => line.split(' '))
    .find(([revision, candidate]) => candidate === ref && isRepositoryCommit(revision))
  return { revision: match?.[0] ?? null, ref }
}

function engineVersions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([name]) => /^[a-z\d][a-z\d_.-]{0,119}$/i.test(name))
    .slice(0, 240).map(([name, version]) => [name, npmVersionRange(version)]))
}

function declaredNpmScripts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const names = Object.entries(value).filter(([name, command]) =>
    isRepositoryScriptName(name) && typeof command === 'string' && command.trim()).map(([name]) => name)
  const detected = new Set(names)
  return [...standardNpmScripts.filter(name => detected.has(name)),
    ...names.filter(name => !standardNpmScripts.includes(name)).sort()].slice(0, repositoryScriptLimit)
}

function packageEntryPaths(manifest) {
  if (!manifest || typeof manifest !== 'object') return []
  const paths = new Set()
  function add(path, exported = false) {
    if (typeof path === 'string' && path.length <= 400 && !path.includes('*') && (!exported || path.startsWith('./')) && paths.size < 24) {
      paths.add(path)
    }
  }
  function readExports(value, depth) {
    if (typeof value === 'string') return add(value, true)
    if (!value || typeof value !== 'object' || depth >= 5 || paths.size >= 24) return
    const keys = Object.keys(value)
    if (Object.hasOwn(value, '.')) readExports(value['.'], depth + 1)
    for (const key of keys.slice(0, 24)) {
      if (key !== '.' && !key.includes('*') && key !== 'types' && !key.startsWith('types@')) readExports(value[key], depth + 1)
    }
  }
  add(manifest.main)
  add(manifest.module)
  if (manifest.bin && typeof manifest.bin === 'object' && !Array.isArray(manifest.bin)) {
    for (const path of Object.values(manifest.bin).slice(0, 8)) add(path)
  } else add(manifest.bin)
  readExports(manifest.exports, 0)
  add(manifest.browser)
  return [...paths]
}

async function captureEntrypoints(root, entrypoints, source) {
  const captured = new Set(source.map(file => documentKey(file.path)))
  let added = 0
  for (const path of entrypoints) {
    if (added >= repositoryEntryExcerptLimit) break
    const key = documentKey(path)
    if (captured.has(key) || !executableSource.test(path) || /\.d\.[cm]?ts$/i.test(path) ||
      path.split('/').some(part => credentialPath.test(part) || sensitiveDoc.test(part))) continue
    const file = await readExcerpt(root, path, true)
    if (!file) continue
    source.push({ ...file, automatic: true })
    captured.add(key)
    added += 1
  }
}

export async function observeRepository(directory, { files = [], requireCanonical = false, onboard = false,
  mappedPaths = [], tolerateMappedExcerptLoss = false, tolerateExplicitExcerptLoss = false } = {}) {
  if (!Array.isArray(files) || files.length > evidenceFileLimit) throw Error('一次最多读取 8 个明确选择的源文件。')
  const root = await checkedRepositoryRoot(directory, { canonical: requireCanonical, local: requireCanonical || onboard })
  const strict = requireCanonical || onboard
  const selectedFiles = strict ? normalizeRepositoryFiles(root, files) : files
  const mapped = new Map()
  for (const candidate of mappedPaths) {
    if (mapped.size >= repositoryMappedFileLimit) break
    const path = selectableRepositoryFile(root, candidate)
    if (path && path.length <= 400) mapped.set(documentKey(path), path)
  }
  const [entries, git, packageJson, dotnet, runtime, source] = await Promise.all([
    readdir(root, { withFileTypes: true }), gitHead(root, strict),
    readJson(root, 'package.json', true), readJson(root, 'global.json', strict),
    Promise.all(runtimeFiles.map(async file => {
      const value = await readText(root, file, 2048, strict)
      return value && !value.truncated ? [file, value.text.trim()] : null
    })),
    Promise.all(selectedFiles.map(async file => {
      const preview = await readExcerpt(root, file, strict)
      if (!preview && !tolerateExplicitExcerptLoss && !(tolerateMappedExcerptLoss && mapped.has(documentKey(file)))) {
        throw Error(`无法读取仓库内的文本文件 ${file}。`)
      }
      return preview
    })).then(entries => entries.filter(Boolean)),
  ])
  const entryCandidates = new Set([...packageEntryPaths(packageJson), ...knownEntryFiles])
  const sourceEntries = await Promise.all([...entryCandidates].map(async path => {
    const selected = selectableRepositoryFile(root, path)
    return selected && (await fileDetails(root, selected, strict))?.path
  }))
  const entrypoints = [...new Set(sourceEntries.filter(Boolean))]
  const readme = await repositoryReadmeSource(root, entries, source, onboard)
  const documentation = await repositoryDocumentationSources(root, readme, source, onboard)
  if (onboard) await captureEntrypoints(root, entrypoints, source)
  const documentFiles = documentation?.links.filter(link => link.state !== 'unavailable').map(link => link.path) ?? []
  const topLevel = entries.filter(({ name }) => isRepositoryRootEntryName(name) && !ignoredDirectories.has(name.toLowerCase()) &&
    !credentialPath.test(name) && !sensitiveDoc.test(name))
    .map(entry => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const candidates = new Set([...source.map(file=>file.path), ...documentFiles, ...entrypoints, ...runtimeFiles,
    ...topLevel.filter(entry=>entry.type==='file' && sourceFile.test(entry.name)).map(entry=>entry.name)])
  await addTrackedFiles(root,topLevel.filter(entry=>entry.type==='directory').map(entry=>entry.name),candidates)
  const [sample, dependencies, mappedFiles] = await Promise.all([
    Promise.all([...new Set([...candidates].map(path=>path.split(sep).join('/')))].slice(0,80)
      .map(path=>fileDetails(root,path))),
    observeDependencies({
      entries, packageJson,
      readText: (path, limit) => selectableRepositoryFile(root, path) === path ? readText(root, path, limit, true) : null,
      readJson: (path, limit) => selectableRepositoryFile(root, path) === path ? readJson(root, path, true, limit) : null,
    }),
    Promise.all([...mapped.values()].map(path => checkMappedFile(root, path))),
  ])
  const fileFacts = sample.filter(Boolean).sort((a,b)=>a.path.localeCompare(b.path))
  const npmVersions = development => Object.fromEntries(dependencies
    .filter(row => row.ecosystem === 'npm' && row.development === development)
    .map(({ name, version }) => [name, version]))
  const npmScripts = declaredNpmScripts(packageJson?.scripts)
  const detectedManifests = entries.filter(entry => entry.isFile() && (manifests.has(entry.name) || /\.(?:sln|csproj|fsproj|vbproj)$/i.test(entry.name)))
    .map(entry => entry.name).sort()
  return {
    repository: { name: basename(root), path: root, ...git }, observedAt: new Date().toISOString(),
    environment: { platform: process.platform, architecture: process.arch, node: process.version },
    topLevel: topLevel.slice(0, repositoryRootEntryLimit), topLevelTruncated: topLevel.length > repositoryRootEntryLimit,
    manifests: detectedManifests, entrypoints,
    ...(npmScripts.length && detectedManifests.includes('package.json') && { npmScripts }),
    runtimePins: Object.fromEntries(runtime.filter(Boolean)), dotnetSdk: typeof dotnet?.sdk?.version === 'string' ? dotnet.sdk.version : null,
    package: packageJson && {
      name: isDependencyName('npm', packageJson.name) ? packageJson.name : null,
      version: npmVersionRange(packageJson.version),
      engines: engineVersions(packageJson.engines), dependencies: npmVersions(false), devDependencies: npmVersions(true),
    },
    dependencies, source, files:fileFacts, ...(documentation && { documentation }), ...(mappedFiles.length > 0 && { mappedFiles }),
  }
}

function repositoryEndpoint(url, project, path) {
  const origin = new URL(url)
  if (origin.protocol!=='http:' || origin.hostname!=='127.0.0.1' || !origin.port || origin.pathname!=='/' ||
      origin.username || origin.password || origin.search || origin.hash) throw Error('请提供工作台的本机 HTTP 地址和端口。')
  const endpoint = new URL(path,origin)
  endpoint.searchParams.set('projectId',project)
  return endpoint
}

export function repositoryClient(url, project) {
  const endpoint = repositoryEndpoint(url, project, '/api/project')
  return async body => {
    const response = await fetch(endpoint, { redirect:'error', signal:AbortSignal.timeout(5000),
      ...(body && { method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) }) })
    const result = await response.json()
    if (!response.ok) throw Object.assign(Error(result.error ?? '工作台请求失败。'), { status:response.status })
    if (result.id!==project) throw Error('工作台返回了不同的项目。')
    return result
  }
}

function requestSourceRegistration(endpoint, body) {
  const payload = Buffer.from(JSON.stringify(body))
  return new Promise((done, fail) => {
    const request = httpRequest(endpoint, {
      method:'POST', signal:AbortSignal.timeout(5000),
      headers:{ 'Content-Type':'application/json', 'Content-Length':payload.length },
    }, async response => {
      try {
        const status = response.statusCode
        if (status >= 300 && status < 400) {
          response.resume()
          throw Error('工作台的仓库绑定请求不可重定向。')
        }
        const chunks = []
        let bytes = 0
        for await (const chunk of response) {
          bytes += chunk.length
          if (bytes > 64 * 1024) throw Error('工作台的仓库绑定响应过大。')
          chunks.push(chunk)
        }
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (status < 200 || status >= 300) throw Object.assign(Error(result.error ?? '工作台绑定请求失败。'), { status })
        done(result)
      } catch (error) { fail(error) }
    })
    request.once('error', fail)
    request.end(payload)
  })
}

export async function registerRepositorySource(url, project, { id, directory, files, scope, onboard = false }) {
  const endpoint = repositoryEndpoint(url, project, '/api/repository-sources')
  const path = await checkedRepositoryRoot(directory, { local:true })
  if (!(await stat(path)).isDirectory()) throw Error('绑定目录须为本机目录。')
  const result = await requestSourceRegistration(endpoint, { action:'register', id, directory:path,
    files:normalizeRepositoryFiles(path, files), ...(scope !== undefined && { scope }), ...(onboard && { onboard }) })
  if (!result?.source || result.source.id !== id || result.source.directory !== path) throw Error('工作台返回了不同的仓库绑定。')
  if (onboard && result.source.onboard !== true) throw Error('工作台没有启用持续入门观察。请确认服务已更新。')
  return result
}

function fitRepositorySources(draft, scan, recordedCount) {
  const repository = draft.semantic.repository
  const available = maxSourceReferences - recordedCount
  if (draft.sources.length <= available) return { sources: draft.sources, repository }
  const automatic = new Set(scan.source.filter(entry => entry.automatic).map(entry => entry.path))
  const explicitCount = draft.sources.filter(source => !automatic.has(source.repositoryFile.path)).length
  const selected = new Set(draft.sources.filter(source => automatic.has(source.repositoryFile.path))
    .slice(0, Math.max(0, available - explicitCount)))
  const sources = draft.sources.filter(source => !automatic.has(source.repositoryFile.path) || selected.has(source))
  if (!repository.documentation) return { sources, repository }
  const included = new Set(sources.map(source => source.repositoryFile.path))
  const documentation = { ...repository.documentation, links: repository.documentation.links.map(link =>
    link.state === 'captured' && !included.has(link.path) ? { ...link, state: 'indexed' } : link) }
  return { sources, repository: { ...repository, documentation } }
}

export async function publishRepository(request, scan, { id, scope, refresh = false, requireExisting = false }) {
  const draft = repositoryDraft(scan)
  for (let attempt=0;attempt<4;attempt++) {
    const world = await request()
    const existing = world.nodes.find(node=>node.id===id)
    if (requireExisting && !existing) throw Error('已绑定的仓库观察对象已不存在。')
    const prior = existing?.semantic?.repository
    if (existing && (prior?.path!==draft.semantic.repository.path || !existing.tags?.includes(repositoryTag))) {
      throw Error('指定对象已经存在，且并非这个目录的观察记录。')
    }
    if (existing && scope!==undefined && existing.parentId!==scope) throw Error('已保存的仓库观察位于其他空间。')
    const retained = (existing?.sources??[]).filter(source => !isRepositoryExcerpt(source))
    const previousSources = (existing?.sources??[]).filter(isRepositoryExcerpt)
    const fitted = fitRepositorySources(draft, scan, retained.length)
    const repository = retainMappedFileProof(prior, fitted.repository)
    const windows = windowsRepositoryPath(draft.semantic.repository.path)
    const pathKey = path => windows ? path.toLowerCase() : path
    const sourceIds = new Map(previousSources.flatMap(({ repositoryFile, label, id }) => {
      const path = repositoryFile?.path ?? (label?.length < 160 ? label.replaceAll('\\', '/') : undefined)
      return path ? [[pathKey(path), id]] : []
    }))
    const observed = !existing ? fitted.sources : fitted.sources.map(source => ({ ...source,
      id: sourceIds.get(pathKey(source.repositoryFile.path)) ?? `repository-file-${randomUUID()}` }))
    if (existing && Date.parse(existing.semantic.observedAt)>Date.parse(draft.semantic.observedAt)) return null
    if (existing && !refresh && isDeepStrictEqual(prior,repository) && isDeepStrictEqual(previousSources,observed)) return null
    const sources = [...retained,...observed]
    const parentId = scope ?? null
    let placement
    if (!existing) {
      const siblings = new Map(world.nodes.filter(node => node.parentId === parentId).map(node => [node.id, node]))
      const positions = world.positions.filter(position => siblings.has(position.id))
      const anchor = positions.findLast(position => siblings.get(position.id).semantic?.repository)
      const size = { w: 310, h: 154 }
      const point = positions.length ? nextAdjacentPosition(positions, anchor, { width: size.w, height: size.h, gap: 48 })
        : { x: 72, y: 72 }
      placement = { id, ...point, ...size }
    }
    try {
      const result = await request({ revision:world.revision, nodes:[existing ? { id, sources,
        semantic:{ ...existing.semantic, observedAt:draft.semantic.observedAt, repository } }
        : { ...draft, id, parentId, semantic: { ...draft.semantic, repository } }],
      ...(placement && { positions: [placement] }) })
      return { project:result.id, revision:result.revision, observation:id }
    } catch (error) {
      if (error.status!==409 || attempt===3) throw error
    }
  }
}

export async function watchRepository(root, collect, { signal, delay = 500, onError = console.error, requireCanonical = false } = {}) {
  const directory = requireCanonical ? await checkedRepositoryRoot(root, { canonical:true }) : root
  if (signal?.aborted) return
  return new Promise((done, fail) => {
    let timer, running = false, queued = false
    const observer = watch(directory,{recursive:true,signal},(_event,file)=>{
      const parts = (file??'').split(/[\\/]/)
      if (dependencyWatchPath(parts) || !parts.some(part=>ignoredDirectories.has(part))) schedule()
    })
    async function scan() {
      timer = undefined
      if (running) { queued = true; return }
      running = true
      try { await collect() }
      catch (error) { onError(error.message) }
      finally {
        running = false
        if (queued && !signal?.aborted) { queued = false; schedule() }
      }
    }
    function schedule() {
      clearTimeout(timer)
      timer = setTimeout(scan,delay)
    }
    observer.on('error', fail)
    observer.on('close',()=>{ clearTimeout(timer); done() })
    schedule()
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals:true, options:{
      file:{type:'string',multiple:true}, project:{type:'string'}, observation:{type:'string'}, scope:{type:'string'},
      url:{type:'string',default:'http://127.0.0.1:4317'}, watch:{type:'boolean'}, bind:{type:'boolean'}, onboard:{type:'boolean'},
    } })
    if (positionals.length!==1) throw Error('请指定一个本地仓库目录。')
    const [directory] = positionals
    const observe = () => observeRepository(directory, { files: values.file, onboard: values.onboard })
    if (values.bind && values.watch) throw Error('--bind 与 --watch 分别由服务和当前命令持续观测，请选择一种。')
    if (!(values.project || values.observation || values.scope || values.watch || values.bind)) {
      console.log(JSON.stringify(await observe(),null,2))
    } else {
      const id = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/
      if (!id.test(values.project??'') || !id.test(values.observation??'') || (values.scope!==undefined && !id.test(values.scope))) {
        throw Error('请指定有效的 --project 项目 ID、--observation 对象 ID 及可选的 --scope 空间 ID。')
      }
      if (values.bind) {
        console.log(JSON.stringify(await registerRepositorySource(values.url, values.project, {
          id:values.observation, directory, files:values.file, scope:values.scope, onboard:values.onboard })))
      } else {
        const request = repositoryClient(values.url,values.project)
        const publish = async (scan,refresh) => {
          const result = await publishRepository(request,scan,{ id:values.observation, scope:values.scope, refresh })
          if (result) console.log(JSON.stringify(result))
        }
        const initial = await observe()
        await publish(initial,!values.watch)
        if (values.watch) {
          const stop = new AbortController()
          process.once('SIGINT',()=>stop.abort())
          const root = initial.repository.path
          const refresh = async () => publish(await observeRepository(root, {
            files: values.file, onboard: values.onboard, requireCanonical: values.onboard,
          }))
          await watchRepository(root, refresh, { signal: stop.signal, requireCanonical: values.onboard })
        }
      }
    }
  } catch (error) {
    process.stderr.write(error.message + '\n')
    process.exitCode = 1
  }
}
