import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { paste, readClipboardFromDataTransfer, writeSelectionToDataTransfer } from '@canvas-harness/core'
import { build } from 'esbuild'
import { boardTextIntake } from '../src/board-intake.mjs'
import { boardPatch, makeBoard } from '../src/board-store.mjs'
import { applyProjectPatch, defaultPlacement } from '../src/project.mjs'
import { sourceEvidencePatch } from '../src/source-evidence.mjs'

const { outputFiles: [bundle] } = await build({
  entryPoints: [fileURLToPath(new URL('../src/Board.jsx', import.meta.url))], bundle: true,
  jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' }, logOverride: { 'empty-import-meta': 'silent' },
})
const require = createRequire(import.meta.url)
const module = { exports: {} }
const react = {
  ...require('react'),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: current => ({ current }),
  useId: () => 'board',
  useMemo: compute => compute(),
  useCallback: callback => callback,
  useEffect() {},
  useLayoutEffect() {},
}
const canvas = { Canvas() {}, useSelection: () => [], useNodes: () => [], useEdges: () => [], useInteractionMode: () => 'idle' }
new Function('require', 'module', 'exports', bundle.text)(
  name => name === 'react' ? react : name === '@canvas-harness/react' ? canvas : require(name),
  module, module.exports,
)
const { Board } = module.exports
const world = JSON.parse(await readFile(new URL('../examples/reading-lab.json', import.meta.url)))
const scope = 'observation-space'

function dataTransfer(plain = '', uriList = '', files = []) {
  const values = new Map([['text/plain', plain], ['text/uri-list', uriList]])
  return {
    files, types: ['text/plain', 'text/uri-list'],
    getData: key => values.get(key) ?? '',
    setData: (key, value) => values.set(key, value),
  }
}

function inputEvent(data, { editor = false, x = 420, y = 224 } = {}) {
  return {
    clipboardData: data, dataTransfer: data, clientX: x, clientY: y, target: { closest: () => editor },
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.propagationStopped = true },
  }
}

function board() {
  const store = makeBoard(world, scope, { x: 100, y: -40, z: 2 }, () => null)
  const notices = []
  const view = { world, scope, store, canvasHistory: {} }
  const props = Board({ view, childCounts: new Map(), reusableCounts: new Map(), onNotice: value => notices.push(value),
    appearance: {}, direction: 'switch' }).props.children.props
  props.ref.current = {
    isConnected: true,
    getBoundingClientRect: () => ({ width: 800, height: 600, top: 24, left: 20, right: 820 }),
    closest: () => ({ querySelector: () => null }),
    querySelector: () => null,
  }
  return { props, store, notices }
}

test('ordinary paste preserves complete Markdown and saves a selected note in the active space', () => {
  const { props, store, notices } = board()
  const original = '# 延迟信号\r\n\r\nhttps://example.test/report\r\n\r\n```js\r\nconst sample = "[引用](https://example.test)";\r\n```\r\n'
  const event = inputEvent(dataTransfer(original, 'https://example.test/report'))
  props.onPasteCapture(event)
  assert.equal(event.defaultPrevented, true)
  assert.equal(event.propagationStopped, true)
  assert.deepEqual(notices, [])
  const patch = boardPatch(world, scope, store)
  assert.equal(patch.nodes.length, 1)
  const [note] = patch.nodes
  assert.equal(note.text, '延迟信号\n\n' + original)
  assert.equal(note.format, 'markdown')
  assert.equal(note.parentId, scope)
  assert.equal(note.media, undefined)
  assert.deepEqual(store.getSelection(), [note.id])
  assert.equal(patch.positions[0].x + defaultPlacement.w / 2, 300)
  assert.equal(applyProjectPatch(world, patch).nodes.find(row => row.id === note.id).text, note.text)
})

test('a pasted address creates a real citation-ready link; drop positions the same object at the pointer', () => {
  const { props, store } = board()
  const url = 'https://example.test/research'
  const event = inputEvent(dataTransfer(' ' + url + ' '))
  props.onPasteCapture(event)
  const [node] = boardPatch(world, scope, store).nodes
  const [attachment] = node.media
  assert.deepEqual(attachment, { type: 'link', name: 'example.test', url })
  const saved = applyProjectPatch(world, boardPatch(world, scope, store))
  const evidence = sourceEvidencePatch(saved, { appearanceId: node.id, sourceId: node.id, scope,
    evidenceId: 'web-excerpt', target: { kind: 'attachment', media: attachment }, excerpt: '网页中的原文内容。' })
  assert.equal(evidence.nodes[0].sources[0].url, url)

  const drop = inputEvent(dataTransfer('外部网页标题', '# browser drag\r\n' + url))
  props.onDrop(drop)
  assert.equal(drop.defaultPrevented, true)
  const second = store.getSelection()[0]
  assert.equal(store.getNode(second).x, 300)
  assert.equal(store.getNode(second).y, 60)
  assert.deepEqual(store.getNode(second).data.media, [attachment])
})

test('nested editors keep native input and recognized Workbench copy stays with Harness', async () => {
  const { props, store, notices } = board()
  const edit = inputEvent(dataTransfer('这些字应留在输入框'), { editor: true })
  props.onPasteCapture(edit)
  props.onDrop(edit)
  assert.equal(edit.defaultPrevented, undefined)
  assert.equal(boardPatch(world, scope, store), null)

  store.setSelection(['observation-template'])
  const transfer = dataTransfer()
  writeSelectionToDataTransfer(store, transfer)
  const internal = inputEvent(transfer)
  props.onPasteCapture(internal)
  assert.equal(internal.defaultPrevented, undefined)
  assert.equal(boardPatch(world, scope, store), null)
  await paste(store, readClipboardFromDataTransfer(store, transfer))
  const [copy] = boardPatch(world, scope, store).nodes
  assert.equal(copy.text, world.nodes.find(row => row.id === 'observation-template').text)

  const tooLong = inputEvent(dataTransfer('字'.repeat(20_001)))
  props.onPasteCapture(tooLong)
  assert.equal(tooLong.defaultPrevented, true)
  assert.match(notices[0], /超过便签容量/)
  assert.equal(boardPatch(world, scope, store).nodes.length, 1)
})

test('invalid standalone credentials or unsafe schemes stay inert, and Markdown is not reduced to a URL', () => {
  assert.equal(boardTextIntake(dataTransfer('\n\t ')), null)
  assert.equal(boardTextIntake(dataTransfer('https://user:secret@example.test')).data.media, undefined)
  assert.equal(boardTextIntake(dataTransfer('javascript:alert(1)')).data.media, undefined)
  const multiline = 'https://example.test\n\n研究中的这段话应当保留。'
  assert.ok(boardTextIntake(dataTransfer(multiline), true).text.endsWith(multiline))
  const code = '`https://example.test`'
  const markdown = boardTextIntake(dataTransfer(code, 'https://example.test'))
  assert.ok(markdown.text.endsWith(code))
  assert.equal(markdown.data.media, undefined)
})
