import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, parse, resolve } from 'node:path'
import { CollaborationError } from './server-collaboration.mjs'
import { legacyWorkbenchMcpName, workbenchMcpName } from './src/local-mcp.mjs'

const maxConfigBytes = 128 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
const inProgress = new Set()
const noFollow = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const keyToken = `(?:[A-Za-z0-9_-]+|"(?:[^"\\\\]|\\\\.)*"|'[^']*')`
const dotted = `${keyToken}(?:\\s*\\.\\s*${keyToken})*`
const assignment = new RegExp(`^(${dotted})\\s*=\\s*(.+)$`)
const bareTable = new RegExp(`^\\[\\s*(${dotted})\\s*\\]$`)
const arrayTable = new RegExp(`^\\[\\[\\s*(${dotted})\\s*\\]\\]$`)
const stringToken = /"(?:[^"\\]|\\.)*"|'[^']*'/g

class UnsafeConfig extends Error {}

const cannotEdit = () => new UnsafeConfig()

function keyPath(value) {
  return value.match(new RegExp(keyToken, 'g')).map(key => {
    if (key.startsWith('"')) return JSON.parse(key)
    return key.startsWith("'") ? key.slice(1, -1) : key
  })
}

function codeLine(raw) {
  let quote = ''
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    if (quote) {
      if (quote === '"' && char === '\\') index++
      else if (quote === char) quote = ''
    } else if (char === '"' || char === "'") {
      if (raw.slice(index, index + 3) === char.repeat(3)) throw cannotEdit()
      quote = char
    } else if (char === '#') return raw.slice(0, index).trim()
  }
  if (quote) throw cannotEdit()
  return raw.trim()
}

function trackValue(value, pending) {
  for (const char of value.replace(stringToken, '')) {
    if (char === '[' || char === '{') pending.push(char === '[' ? ']' : '}')
    else if ((char === ']' || char === '}') && pending.pop() !== char) throw cannotEdit()
  }
}

function matchingEndpoint(value, desired) {
  if (typeof value !== 'string' || !/^["']/.test(value)) return false
  try {
    const found = new URL(value.startsWith('"') ? JSON.parse(value) : value.slice(1, -1))
    const expected = new URL(desired)
    return found.protocol === expected.protocol && ['127.0.0.1', 'localhost'].includes(found.hostname) &&
      found.port === expected.port && found.pathname === expected.pathname && !found.username && !found.password && !found.hash &&
      found.searchParams.size === 1 && found.searchParams.get('projectId') === expected.searchParams.get('projectId')
  } catch { return false }
}

function configStateForName(bytes, desired, name) {
  const fields = new Map(), pending = []
  let section = [], targetTable = false, targetPresent = false
  for (const raw of decoder.decode(bytes).split(/\r?\n/)) {
    const line = codeLine(raw)
    if (!line) continue
    if (pending.length) { trackValue(line, pending); continue }
    if (line.startsWith('[')) {
      const standard = bareTable.exec(line)
      const table = standard ?? arrayTable.exec(line)
      if (!table) throw cannotEdit()
      section = keyPath(table[1])
      if (section[0] !== 'mcp_servers') continue
      if (!standard && (section.length === 1 || section[1] === name)) return 'conflict'
      if (section[1] !== name) continue
      targetPresent = true
      if (section.length === 2) {
        if (targetTable) return 'conflict'
        targetTable = true
      }
      continue
    }
    const entry = assignment.exec(line)
    if (!entry) throw cannotEdit()
    const path = [...section, ...keyPath(entry[1])]
    if (path[0] === 'mcp_servers' && (path.length === 1 || path[1] === name)) {
      if (path.length <= 2) return 'conflict'
      targetPresent = true
      if (path.length === 3) {
        if (fields.has(path[2])) return 'conflict'
        fields.set(path[2], entry[2])
      }
    }
    trackValue(entry[2], pending)
  }
  if (pending.length) throw cannotEdit()
  if (!targetPresent) return 'available'
  return matchingEndpoint(fields.get('url'), desired) && !fields.has('command') &&
    (!fields.has('enabled') || fields.get('enabled') === 'true') ? 'ready' : 'conflict'
}

function configState(bytes, desired) {
  const current = configStateForName(bytes, desired, workbenchMcpName)
  const legacy = configStateForName(bytes, desired, legacyWorkbenchMcpName)
  // Never overwrite or duplicate an existing connection under either name.
  if (current === 'conflict' || legacy === 'conflict') return 'conflict'
  return current === 'ready' || legacy === 'ready' ? 'ready' : 'available'
}

async function statIfPresent(path) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

async function safeFolder(path) {
  const info = await statIfPresent(path)
  if (!info?.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw cannotEdit()
}

async function configPath(directory, create = false) {
  if (!isAbsolute(directory) || resolve(directory) !== directory || parse(directory).root === directory ||
    (process.platform === 'win32' && !/^[a-z]:\\[^:]*$/i.test(directory))) throw cannotEdit()
  await safeFolder(directory)
  const folder = join(directory, '.codex')
  if (!await statIfPresent(folder)) {
    if (!create) return null
    try { await mkdir(folder, { mode: 0o700 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  await safeFolder(folder)
  return join(folder, 'config.toml')
}

async function verifyConfig(file, path) {
  const opened = await file.stat({ bigint: true })
  const linked = await statIfPresent(path)
  if (!opened.isFile() || opened.nlink !== 1n || opened.size > BigInt(maxConfigBytes) ||
    !linked?.isFile() || linked.isSymbolicLink() || opened.dev !== linked.dev || opened.ino !== linked.ino ||
    await realpath(path) !== path) throw cannotEdit()
}

async function readConfig(file) {
  const buffer = Buffer.allocUnsafe(maxConfigBytes + 1)
  const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
  if (bytesRead > maxConfigBytes) throw cannotEdit()
  return buffer.subarray(0, bytesRead)
}

async function inspectWorkspace(directory, url) {
  const path = await configPath(directory)
  if (!path) return 'available'
  const info = await statIfPresent(path)
  if (!info) return 'available'
  if (!info.isFile() || info.isSymbolicLink()) throw cannotEdit()
  const file = await open(path, constants.O_RDONLY | noFollow)
  try {
    await verifyConfig(file, path)
    return configState(await readConfig(file), url)
  } finally { await file.close() }
}

export async function codexWorkspaces(bindings, connection) {
  const workspaces = []
  for (const { id, directory } of bindings) {
    if (workspaces.some(workspace => workspace.directory === directory)) continue
    let state
    try { state = await inspectWorkspace(directory, connection.url) }
    catch { state = 'unavailable' }
    workspaces.push({ id, directory, state })
  }
  return workspaces
}

export async function connectCodexWorkspace({ id, directory }, connection) {
  if (inProgress.has(directory)) throw new CollaborationError(409, '该工作区的 Codex 配置正在更新。')
  inProgress.add(directory)
  try {
    const path = await configPath(directory, true)
    const info = await statIfPresent(path)
    if (!info) {
      const file = await open(path, 'wx', 0o600)
      try { await verifyConfig(file, path); await file.writeFile(connection.config); await file.sync() }
      finally { await file.close() }
    } else {
      if (!info.isFile() || info.isSymbolicLink()) throw cannotEdit()
      const file = await open(path, constants.O_RDWR | constants.O_APPEND | noFollow)
      try {
        await verifyConfig(file, path)
        const before = await readConfig(file)
        const state = configState(before, connection.url)
        if (state === 'conflict') throw new CollaborationError(409, '同名工作台配置已存在。请在原文件中核对连接。')
        if (state !== 'ready') {
          const newline = before.includes('\r\n') ? '\r\n' : '\n'
          const prefix = before.length === 0 ? '' : before.at(-1) === 10 ? newline : newline + newline
          const suffix = Buffer.from(prefix + connection.config.replaceAll('\n', newline))
          if (before.length + suffix.length > maxConfigBytes) throw cannotEdit()
          await verifyConfig(file, path)
          if (!before.equals(await readConfig(file))) throw new CollaborationError(409, 'Codex 配置已变化。请重新检查后重试。')
          await file.writeFile(suffix)
          await file.sync()
        }
      } finally { await file.close() }
    }
    return { id, directory, state: 'ready' }
  } catch (error) {
    if (error instanceof CollaborationError) throw error
    throw new CollaborationError(409, '无法安全更新该工作区的 Codex 配置。请检查目录、链接和现有文件。')
  } finally { inProgress.delete(directory) }
}
