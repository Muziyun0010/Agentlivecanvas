import { dependencyEcosystems, isDependencyName } from './repository-sdk.mjs'
import { isRepositoryCommit, windowsRepositoryPath } from './repository-ir.mjs'

export const repositoryTag = '仓库观察'
export const repositoryDocumentationLimit = 20
export const repositoryEvidenceFileLimit = 8
export const repositoryNestedSampleLimit = 4
export const repositoryEntryExcerptLimit = 2
export const repositoryMappedFileLimit = 16
export const repositoryRootEntryLimit = 120
export const repositoryScriptLimit = 32
export const repositoryExcerptReason = Object.freeze({ automatic: '采集自仓库入门观察。', explicit: '采集自明确选择的仓库文件。' })

export class RepositoryObservationError extends Error {}

function check(condition, message) {
  if (!condition) throw new RepositoryObservationError(message)
}

function record(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key)), '仓库观察包含无效字段。')
}

function text(value, maximum) {
  check(typeof value === 'string' && Boolean(value.trim()) && value.length <= maximum &&
    !/[\u0000-\u001f\u007f]/.test(value), '仓库观察包含无效文本。')
}

function list(value, limit) {
  check(Array.isArray(value) && value.length <= limit, '仓库观察的记录数量无效。')
  return value
}

const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
const pathWithinRepository = value => !/^(?:[A-Za-z]:|[\\/])/.test(value) &&
  !value.split(/[\\/]/).some(part => !part || part === '.' || part === '..')

function canonicalSourcePath(path) {
  return typeof path === 'string' && path.length <= 400 && Boolean(path.trim()) &&
    !/[\\:\u0000-\u001f\u007f]/.test(path) && pathWithinRepository(path)
}

export const isRepositoryRootEntryName = name => canonicalSourcePath(name) && name.length <= 180 &&
  !name.startsWith('.') && !name.includes('/')
export const isRepositoryScriptName = name => typeof name === 'string' && /^[a-z\d][\w.:-]{0,63}$/i.test(name)

const markdownPath = path => canonicalSourcePath(path) && /\.m(?:d|arkdown)$/i.test(path)
export const repositoryReadme = path => typeof path === 'string' && /^readme\.m(?:d|arkdown)$/i.test(path)

function validateDocumentation(value) {
  record(value, ['index', 'links', 'truncated'])
  check(repositoryReadme(value.index) && (value.truncated === undefined || value.truncated === true), '仓库文档索引无效。')
  const seen = new Set([value.index])
  const direct = new Set()
  for (const link of list(value.links, repositoryDocumentationLimit)) {
    record(link, ['path', 'label', 'line', 'state', 'from'])
    text(link.label, 160)
    check(markdownPath(link.path) && !seen.has(link.path) && Number.isSafeInteger(link.line) && link.line > 0 &&
      ['captured', 'indexed', 'unavailable'].includes(link.state), '仓库文档路径、引用行或观察状态无效。')
    if (link.from === undefined) direct.add(link.path)
    else check(direct.has(link.from), '引用来源须为从根索引找到的文档。')
    seen.add(link.path)
  }
}

export function repositoryDocumentation(node) {
  const documentation = node?.semantic?.repository?.documentation
  if (!documentation) return undefined
  const captured = new Map((node.sources ?? []).filter(source => source.repositoryFile && typeof source.excerpt === 'string')
    .map(source => [source.repositoryFile.path, source.id]))
  const indexSourceId = captured.get(documentation.index)
  return { ...documentation, indexSourceId, links: documentation.links.map(link => {
    const sourceId = captured.get(link.path)
    const fromSourceId = link.from && captured.get(link.from)
    return { ...link, state: sourceId ? 'captured' : link.state === 'captured' ? 'indexed' : link.state, sourceId,
      ...(fromSourceId && { fromSourceId }) }
  }) }
}

export function validateRepositorySourceFile(value) {
  record(value, ['path', 'truncated'])
  check(canonicalSourcePath(value.path) && typeof value.truncated === 'boolean', '仓库摘录需要确切的仓库相对路径及截断状态。')
  return value
}

export function repositoryExcerpt(text, wasTruncated, limit) {
  const truncated = Boolean(wasTruncated || text.length > limit)
  const prefix = text.slice(0, limit)
  const excerpt = truncated ? prefix.slice(0, prefix.lastIndexOf('\n') + 1) : prefix
  return { excerpt: excerpt.toWellFormed(), truncated }
}

export function validateRepositoryObservation(value) {
  record(value, ['name','path','revision','ref','environment','manifests','entrypoints','dependencies','files','documentation','mappedFiles',
    'layout', 'npmScripts'])
  text(value.name, 120)
  text(value.path, 1024)
  if (value.revision !== null) check(isRepositoryCommit(value.revision), '仓库修订无效。')
  if (value.ref !== null) text(value.ref, 240)
  record(value.environment, ['platform','architecture','node','dotnetSdk','runtimePins'])
  for (const key of ['platform','architecture','node']) text(value.environment[key], 120)
  if (value.environment.dotnetSdk !== null) text(value.environment.dotnetSdk, 120)
  for (const pin of list(value.environment.runtimePins, 8)) {
    record(pin, ['name','value'])
    text(pin.name, 120)
    text(pin.value, 1024)
  }
  for (const values of [value.manifests, value.entrypoints]) {
    for (const path of list(values, 40)) {
      text(path, 400)
      check(pathWithinRepository(path), '清单和入口须指向仓库内文件。')
    }
  }
  if (value.layout !== undefined) {
    record(value.layout, ['entries', 'truncated'])
    const entries = list(value.layout.entries, repositoryRootEntryLimit)
    check(entries.length === new Set(entries.map(entry => entry?.name)).size &&
      (value.layout.truncated === undefined || value.layout.truncated === true), '仓库根目录记录无效。')
    for (const entry of entries) {
      record(entry, ['name', 'type'])
      check(isRepositoryRootEntryName(entry.name) && ['directory', 'file', 'other'].includes(entry.type), '仓库目录条目无效。')
    }
  }
  if (value.npmScripts !== undefined) {
    const scripts = list(value.npmScripts, repositoryScriptLimit)
    check(value.manifests.includes('package.json') && scripts.length === new Set(scripts).size &&
      scripts.every(isRepositoryScriptName), '仓库脚本声明无效。')
  }
  for (const dependency of list(value.dependencies, 240)) {
    record(dependency, ['name','version','development','ecosystem','declaredAt','locked','installed'])
    text(dependency.name, 160)
    if (dependency.version !== null) text(dependency.version, 120)
    check(typeof dependency.development === 'boolean', '依赖类型无效。')
    if (dependency.ecosystem !== undefined) check(dependencyEcosystems.includes(dependency.ecosystem) &&
      isDependencyName(dependency.ecosystem, dependency.name), '依赖生态或名称无效。')
    if (dependency.declaredAt !== undefined) check(canonicalSourcePath(dependency.declaredAt), '依赖清单路径无效。')
    for (const fact of [dependency.locked, dependency.installed]) {
      if (fact === undefined) continue
      record(fact, ['version', 'path'])
      text(fact.version, 120)
      check(/^[v\d][\da-z.+-]*$/i.test(fact.version) && canonicalSourcePath(fact.path), '观测到的依赖版本或路径无效。')
    }
  }
  for (const file of list(value.files, 80)) {
    record(file, ['path','bytes','modifiedAt'])
    text(file.path, 400)
    check(pathWithinRepository(file.path) && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && date(file.modifiedAt),
      '仓库文件记录无效。')
  }
  const mappedPaths = new Set()
  const windows = windowsRepositoryPath(value.path)
  for (const row of list(value.mappedFiles ?? [], repositoryMappedFileLimit)) {
    record(row, ['path', 'status', 'digest', 'lastKnown'])
    check(canonicalSourcePath(row.path) && ['present', 'missing', 'unavailable'].includes(row.status) &&
      validMappedDigest(row),
      '映射文件核验记录无效。')
    if (row.lastKnown !== undefined) {
      record(row.lastKnown, ['status', 'digest'])
      check(row.status === 'unavailable' && ['present', 'missing'].includes(row.lastKnown.status) && validMappedDigest(row.lastKnown),
        '映射文件的上次可用核验无效。')
    }
    const path = windows ? row.path.toLowerCase() : row.path
    check(!mappedPaths.has(path), '映射文件核验存在重复路径。')
    mappedPaths.add(path)
  }
  if (value.documentation !== undefined) validateDocumentation(value.documentation)
  return value
}

function validMappedDigest({ digest, status }) {
  return digest === undefined || (status === 'present' && typeof digest === 'string' && /^[\da-f]{64}$/.test(digest))
}

const compact = (value, maximum) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maximum) : ''
const paths = values => (Array.isArray(values) ? values : []).filter(value => typeof value === 'string').slice(0, 40)

export function repositoryDraft(scan) {
  const { repository, environment, observedAt } = scan ?? {}
  check(repository && environment && date(observedAt), '请选择仓库观察程序生成的 JSON。')
  if (Array.isArray(scan.mappedFiles)) check(scan.mappedFiles.every(row => !row || !Object.hasOwn(row, 'lastKnown')),
    '新的仓库观察只接受本次映射文件核验。')
  const manifests = paths(scan.manifests)
  const rootEntries = Array.isArray(scan.topLevel) ? scan.topLevel.filter(entry => isRepositoryRootEntryName(entry?.name)) : undefined
  const dependencies = scan.dependencies ?? [false,true].flatMap(development => Object.entries((development ? scan.package?.devDependencies : scan.package?.dependencies) ?? {})
    .map(([name, version])=>({name,version,development}))).slice(0,240)
  const facts = validateRepositoryObservation({
    name: compact(repository.name,120), path: repository.path, revision: repository.revision ?? null, ref: repository.ref ?? null,
    environment: { platform:environment.platform, architecture:environment.architecture, node:environment.node,
      dotnetSdk:scan.dotnetSdk??null, runtimePins:Object.entries(scan.runtimePins??{}).flatMap(([name,value])=>{
        const clean=compact(value,1024)
        return clean ? [{name,value:clean}] : []
      }) },
    manifests, entrypoints:paths(scan.entrypoints), dependencies, files:scan.files??[],
    ...(rootEntries && { layout: { entries: rootEntries, ...(scan.topLevelTruncated && { truncated: true }) } }),
    ...(scan.npmScripts !== undefined && manifests.includes('package.json') && { npmScripts: scan.npmScripts }),
    ...(scan.documentation !== undefined && { documentation: scan.documentation }),
    ...(scan.mappedFiles !== undefined && { mappedFiles: scan.mappedFiles }),
  })
  const sourceLimit = repositoryEvidenceFileLimit + repositoryNestedSampleLimit + repositoryEntryExcerptLimit
  const sources = (Array.isArray(scan.source) ? scan.source : []).slice(0, sourceLimit).flatMap((entry,index) => {
    const path = entry?.path
    if (!canonicalSourcePath(path) || typeof entry.excerpt !== 'string') return []
    const { excerpt, truncated } = repositoryExcerpt(entry.excerpt, entry.truncated, 4000)
    return [{ id:'repository-file-'+index, label:compact(path,160).toWellFormed(), excerpt,
      repositoryFile:{ path, truncated },
      reasoning:repositoryExcerptReason[entry.automatic ? 'automatic' : 'explicit'] + (truncated ? '记录了文件开头的完整行。' : '') }]
  })
  return { text:'仓库观察 · ' + facts.name, kind:'evidence', tags:[repositoryTag], sources,
    semantic:{ observedAt, temporalClass:'slow-changing', revalidateWhen:'仓库版本、依赖清单或执行环境变化时复验。', repository:facts } }
}
