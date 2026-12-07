import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { buildWorkbenchUi } from './build-ui.mjs'
import { connectionManifest } from '../plugin/connection.mjs'

const root = await realpath(fileURLToPath(new URL('../', import.meta.url)))
const destination = join(root, 'dist-plugin')
const marker = '.workbench-package.json'
const pluginFiles = ['plugin.json', 'launch.mjs', 'connection.mjs']

async function writePortableManifest(directory, origin, clientMode) {
  if (!origin) return
  const connection = connectionManifest(origin, clientMode)
  const manifest = JSON.parse(await readFile(join(directory, 'plugin.json'), 'utf8'))
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.name ?? '') || manifest.name.length > 64) {
    throw Error('插件名称须为不超过 64 个字符的小写连字符格式。')
  }
  const target = join(directory, 'package', manifest.name)
  await mkdir(target, { recursive: true })
  await cp(join(directory, 'plugin.json'), join(target, 'plugin.json'))
  await writeFile(join(target, 'mcp.json'), JSON.stringify(connection, null, 2) + '\n')
}

function moduleDirectory(input) {
  const parts = input.split('/')
  const start = parts.lastIndexOf('node_modules') + 1
  if (!start) return null
  return parts.slice(0, start + (parts[start].startsWith('@') ? 2 : 1)).join('/')
}

async function copyLicenses(directory, ...metafiles) {
  const dependencies = new Set(metafiles.flatMap(({ inputs }) => Object.keys(inputs).map(moduleDirectory).filter(Boolean)))
  const licenseRoot = join(directory, 'licenses')
  await mkdir(licenseRoot, { recursive: true })
  for (const dependency of dependencies) {
    const source = join(root, dependency)
    const { name, version } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
    const notices = (await readdir(source, { withFileTypes: true })).filter(file =>
      file.isFile() && /^(licen[cs]e|notice|copying)(\.|$)/i.test(file.name))
    if (!notices.length) throw Error(`缺少发行依赖的许可证 ${name}@${version}`)
    const target = join(licenseRoot, name, version)
    await mkdir(target, { recursive: true })
    for (const file of notices) await cp(join(source, file.name), join(target, file.name))
  }
  await cp(join(root, 'THIRD_PARTY.md'), join(licenseRoot, 'THIRD_PARTY.md'))
}

async function bundledServer(directory) {
  const { outputFiles: [server], metafile } = await build({
    absWorkingDir: root,
    entryPoints: ['server.mjs'],
    outfile: join(directory, 'server.mjs'),
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    minifySyntax: true,
    metafile: true,
    define: { WORKBENCH_NO_DESKTOP: 'true' },
    external: ['./server-host-runtime.mjs'],
  })
  for (const output of Object.values(metafile.outputs)) {
    for (const imported of output.imports) {
      if (imported.external && (!imported.path.startsWith('node:') || imported.path === 'node:child_process')) {
        throw Error(`发行服务仍依赖外部组件 ${imported.path}`)
      }
    }
  }
  await writeFile(server.path, server.contents)
  return metafile
}

async function packageFiles(directory, scope = directory) {
  const files = []
  for (const file of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, file.name)
    if (file.isDirectory()) {
      const entries = await packageFiles(path, scope)
      if (!entries.length) throw Error(`插件目录包含未生成的空目录 ${relative(scope, path)}`)
      files.push(...entries)
    } else if (file.isFile()) files.push(relative(scope, path).replaceAll('\\', '/'))
    else throw Error(`插件目录包含非普通文件 ${relative(scope, path)}`)
  }
  return files.sort()
}

async function removeBuild(directory) {
  // Only directories allocated by this builder under the checkout may be removed.
  const path = await realpath(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!path) return
  if (dirname(directory) !== root || path !== directory || !/^\.dist-plugin-(build|previous)-[A-Za-z\d]+$/.test(relative(root, directory))) {
    throw Error('无法清理插件构建目录。')
  }
  await rm(directory, { recursive: true, force: true })
}

async function publishBuild(stage, packageName) {
  const existing = await lstat(destination).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  let backup
  if (existing) {
    if (!existing.isDirectory() || await realpath(destination) !== destination) throw Error('插件构建目录必须是本项目中的普通目录。')
    const files = await packageFiles(destination)
    const record = files.includes(marker) && JSON.parse(await readFile(join(destination, marker), 'utf8'))
    // Accept a verified package from before the rename so it can be upgraded safely.
    if (![packageName, 'research-workbench'].includes(record?.name) ||
      JSON.stringify(record.files) !== JSON.stringify(files.filter(file => file !== marker))) {
      throw Error('已有 dist-plugin 包含本脚本未生成的内容，请先保留该目录。')
    }
    backup = await mkdtemp(join(root, '.dist-plugin-previous-'))
    try { await rename(destination, join(backup, 'previous')) }
    catch (error) {
      await removeBuild(backup)
      throw error
    }
  }
  try { await rename(stage, destination) }
  catch (error) {
    if (backup) {
      try { await rename(join(backup, 'previous'), destination) }
      catch (recovery) { throw Error(`插件包更新失败，原文件保留在 ${backup}。`, { cause: new AggregateError([error, recovery]) }) }
      await removeBuild(backup)
    }
    throw error
  }
  if (backup) await removeBuild(backup)
}

const stage = await mkdtemp(join(root, '.dist-plugin-build-'))
let published = false
try {
  const project = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const [ui, server] = await Promise.allSettled([buildWorkbenchUi(join(stage, 'dist')), bundledServer(stage)])
  for (const result of [ui, server]) if (result.status === 'rejected') throw result.reason
  for (const name of pluginFiles) {
    const source = join(root, 'plugin', name)
    if (!(await lstat(source)).isFile()) throw Error(`插件组件必须是普通文件 ${name}`)
    await cp(source, join(stage, name))
  }
  await writeFile(join(stage, 'package.json'), JSON.stringify({ name: project.name, version: project.version,
    private: true, type: 'module', engines: project.engines }, null, 2) + '\n')
  await writePortableManifest(stage, process.env.CANVAS_PUBLIC_ORIGIN, process.env.CANVAS_OAUTH_CLIENT_MODE)
  await copyLicenses(stage, ui.value, server.value)
  const files = await packageFiles(stage)
  await writeFile(join(stage, marker), JSON.stringify({ name: project.name, files }, null, 2) + '\n')
  await publishBuild(stage, project.name)
  published = true
  console.log(`Agentlivecanvas 插件服务已构建到 ${destination}`)
} finally {
  if (!published) await removeBuild(stage)
}
