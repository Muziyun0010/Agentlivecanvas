import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { chooseProjectFolder } from '../src/project-folders.mjs'

const require = createRequire(import.meta.url)
const panels = ['WorldPanel', 'ProjectFiles']
const { outputFiles } = await build({
  entryPoints: panels.map(name => fileURLToPath(new URL('../src/' + name + '.jsx', import.meta.url))),
  outdir: 'memory', bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs',
  packages: 'external', write: false, loader: { '.css': 'empty' },
})

function load(name) {
  const source = outputFiles.find(file => file.path.endsWith(name + '.js'))
  const module = { exports: {} }
  new Function('require', 'module', 'exports', source.text)(require, module, module.exports)
  return module.exports[name]
}

const world = { id: 'test-project', revision: 0, nodes: [], relations: [] }

test('project and repository panels offer direct folder addition and display independent project folders', () => {
  const sources = [
    { id: 'first', directory: 'D:\\Codes\\Research Prototype' },
    { id: 'second', directory: 'D:\\Codes\\Experiment fixtures' },
  ]
  const projects = renderToStaticMarkup(createElement(load('ProjectFiles'), {
    view: { world: { ...world, nodes: [{ id: 'first' }] } }, folders: { sources }, onAddFolder() {},
  }))
  assert.match(projects, /添加文件夹/)
  assert.ok(sources.every(source => projects.includes(source.directory)))
  assert.equal((projects.match(/aria-label="从项目移除 /g) ?? []).length, 2)
  assert.match(projects, /定位 Research Prototype 的仓库观察/)
  assert.doesNotMatch(projects, /定位 Experiment fixtures 的仓库观察/)

  const repository = renderToStaticMarkup(createElement(load('WorldPanel'), {
    world, scope: null, focusRepository: true, monitoring: { sources: [] }, onAddFolder() {},
  }))
  assert.match(repository, /aria-pressed="true">仓库认知/)
  assert.match(repository, /添加文件夹/)
  assert.doesNotMatch(projects + repository, /绑定仓库|接入 Codex|node scripts|观察对象ID/)
})

test('choosing a directory adds it to the displayed project after pending canvas changes are saved', async () => {
  const directory = 'D:\\Codes\\Research Prototype'
  const controller = new AbortController()
  const commands = []
  const result = await chooseProjectFolder(world.id, 'reading', controller.signal, () => commands.push('save'),
    async (projectId, signal, command) => {
      assert.equal(projectId, world.id)
      assert.equal(signal, controller.signal)
      commands.push(command)
      return command.action === 'pick' ? { directory } : { source: { directory } }
    })
  assert.deepEqual(commands, [{ action: 'pick' }, 'save', { action: 'bind', directory, scope: 'reading' }])
  assert.equal(result.source.directory, directory)
})

test('canceling the picker or switching projects while saving leaves the folder unbound', async () => {
  let commands = []
  const controller = new AbortController()
  const record = directory => async (projectId, signal, command) => {
    commands.push(command.action)
    return { directory }
  }
  const beforeBind = () => { throw Error('Canceled selection must not save.') }
  assert.equal(await chooseProjectFolder(world.id, null, controller.signal, beforeBind, record(null)), undefined)
  assert.deepEqual(commands, ['pick'])
  commands = []
  await assert.rejects(
    chooseProjectFolder(world.id, null, controller.signal, () => controller.abort(), record('D:\\Codes\\Other')),
    { name: 'AbortError' },
  )
  assert.deepEqual(commands, ['pick'])
})
