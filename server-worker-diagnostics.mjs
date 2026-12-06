import { constants } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

const hookKey = String.raw`(?:["']?hooks["']?)`
const hookFeature = String.raw`(?:["']?(?:codex_)?hooks["']?)\s*=\s*true\b`
const hookPolicyDeclarations = [
  new RegExp(String.raw`^\s*\[\[?\s*${hookKey}\s*[.\]]`, 'm'),
  new RegExp(String.raw`^\s*${hookKey}\s*(?:\.|=\s*\{)`, 'm'),
  new RegExp(String.raw`^\s*${hookFeature}`, 'm'),
  new RegExp(String.raw`^\s*["']?features["']?\s*\.\s*${hookFeature}`, 'm'),
  new RegExp(String.raw`^\s*["']?features["']?\s*=\s*\{(?:[^}\r\n]*,)?\s*${hookFeature}`, 'm'),
]

function windowsManagedPolicyFiles() {
  if (process.platform !== 'win32') return []
  const programDataDirectories = [String.raw`C:\ProgramData`, process.env.ProgramData]
  return [...new Set(programDataDirectories.filter(path => path && isAbsolute(path))
    .map(path => join(path, 'OpenAI', 'Codex', 'requirements.toml')))]
}

export async function hasWindowsManagedHooks(files = windowsManagedPolicyFiles()) {
  for (const file of files) {
    let source
    try { source = await readFile(file, 'utf8') }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw new Error('无法读取 Windows 的 Codex 托管策略 requirements.toml，已停止执行。')
    }
    // Check declared hook tables and enforced feature flags without exposing policy values.
    if (hookPolicyDeclarations.some(declaration => declaration.test(source))) return true
  }
  return false
}

export async function findCodexExecutable(path = process.env.PATH ?? '') {
  const windows = process.platform === 'win32'
  const executable = windows ? 'codex.exe' : 'codex'
  const directories = new Set(path.split(delimiter).map(entry => windows ? entry.replace(/^"(.*)"$/, '$1') : entry))
  let unreadable
  for (const directory of directories) {
    if (windows ? !/^[a-z]:[\\/]/i.test(directory) : !isAbsolute(directory)) continue
    const candidate = join(directory, executable)
    try {
      const resolved = await realpath(candidate)
      if (windows && !/^[a-z]:[\\/]/i.test(resolved)) continue
      if (!(await stat(resolved)).isFile()) continue
      await access(resolved, constants.X_OK)
      return resolved
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) unreadable = error
    }
  }
  if (unreadable) throw unreadable
  return null
}

export const hasCodexOnPath = async path => (await findCodexExecutable(path)) !== null

export async function inspectLocalWorkerRuntime({
  inspectHooks = hasWindowsManagedHooks, inspectCodex = hasCodexOnPath,
} = {}) {
  const [policy, cli] = await Promise.allSettled([inspectHooks(), inspectCodex()])
  return {
    managedHooks: policy.status === 'rejected' ? 'unreadable' : policy.value ? 'required' : 'not-detected',
    cli: cli.status === 'rejected' ? 'unreadable' : cli.value ? 'found' : 'not-found',
  }
}
