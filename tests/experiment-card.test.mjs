import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import * as canvasCore from '@canvas-harness/core'
import { attachBoardInput } from '../src/board-input.mjs'

function useGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, configurable: true })
  t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name])
}

test('the native board listener leaves vertical experiment scrolling to the browser and retains camera gestures', t => {
  const viewport = new EventTarget()
  viewport.dataset = {}
  viewport.querySelector = () => new EventTarget()
  useGlobal(t, 'document', new EventTarget())
  useGlobal(t, 'window', new EventTarget())
  let mode = 'idle'
  const dispose = attachBoardInput(viewport, { getInteractionState: () => ({ mode }) })
  t.after(dispose)
  const body = { scrollHeight: 400, clientHeight: 160, scrollTop: 0 }
  const nestedControl = { closest: selector => selector === '.note-description[data-experiment="true"]' ? body : null }
  function wheel(options = {}, target = nestedControl) {
    const event = Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), { deltaY: 1, deltaX: 0, ...options })
    Object.defineProperty(event, 'target', { value: target })
    viewport.dispatchEvent(event)
    return [event.cancelBubble, event.defaultPrevented]
  }
  assert.deepEqual(wheel({ deltaMode: 1 }), [true, false])
  assert.deepEqual(wheel({ deltaX: .1, deltaY: -.3 }), [true, false])
  body.scrollTop = body.scrollHeight - body.clientHeight
  assert.deepEqual(wheel({ deltaY: .25 }), [true, false])
  assert.deepEqual(wheel({ deltaX: 6, deltaY: .25 }), [false, false])
  assert.deepEqual(wheel({ shiftKey: true }), [false, false])
  assert.deepEqual(wheel({ ctrlKey: true }), [false, false])
  assert.deepEqual(wheel({ metaKey: true }), [false, false])
  viewport.dataset.hand = 'true'
  assert.deepEqual(wheel(), [false, false])
  viewport.dataset.hand = 'false'
  assert.deepEqual(wheel({}, viewport), [false, false])
  body.scrollHeight = body.clientHeight
  assert.deepEqual(wheel(), [false, false])
  mode = 'editing'
  assert.deepEqual(wheel({ ctrlKey: true }), [false, true])

  mode = 'idle'
  const field = { scrollWidth: 400, clientWidth: 200, scrollLeft: 100, scrollHeight: 320, clientHeight: 200, scrollTop: 120 }
  const fieldControl = { closest: selector => selector === '.experiment-field-scroll' ? field : null }
  assert.deepEqual(wheel({ deltaX: 25, deltaY: 0 }, fieldControl), [true, false])
  assert.deepEqual(wheel({ deltaY: 25, shiftKey: true }, fieldControl), [true, false])
  assert.deepEqual(wheel({ deltaY: -25 }, fieldControl), [true, false])
  assert.deepEqual(wheel({ deltaY: 25 }, fieldControl), [false, false])
  assert.deepEqual(wheel({ deltaY: -25, ctrlKey: true }, fieldControl), [false, false])
  field.scrollLeft = 0
  assert.deepEqual(wheel({ deltaX: -25, deltaY: 0 }, fieldControl), [false, false])
})

test('the mounted card measures late widget growth and fits the content in one expansion', async t => {
  const require = createRequire(import.meta.url)
  const { outputFiles: [bundle] } = await build({
    entryPoints: [fileURLToPath(new URL('../src/Board.jsx', import.meta.url))], bundle: true,
    jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
    loader: { '.css': 'empty' }, logOverride: { 'empty-import-meta': 'silent' },
  })
  const hooks = []
  let cursor = 0, pending, cleanup, deps
  const react = {
    ...require('react'),
    useEffect() {},
    useLayoutEffect(effect, nextDeps) {
      if (deps?.length === nextDeps.length && deps.every((value, index) => Object.is(value, nextDeps[index]))) return
      deps = nextDeps
      pending = effect
    },
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = initial
      return [hooks[index], value => { hooks[index] = value }]
    },
    useRef(value) {
      const index = cursor++
      return hooks[index] ??= { current: value }
    },
  }
  let observer
  useGlobal(t, 'ResizeObserver', class {
    constructor(notify) { this.notify = notify; this.targets = new Set(); observer = this }
    observe(element) { this.targets.add(element) }
    disconnect() { this.targets.clear() }
  })
  const module = { exports: {} }
  const node = { id: 'lab', w: 370, h: 238, content: '可交互实验', data: { kind: 'experiment', experiment: { version: 4 } } }
  const modules = { react, '@canvas-harness/core': canvasCore, '@canvas-harness/react': { useNode: () => node } }
  new Function('require', 'module', 'exports', bundle.text)(
    dependency => Object.hasOwn(modules, dependency) ? modules[dependency] : require(dependency),
    module, module.exports,
  )
  const { NoteCard } = module.exports
  const region = { scrollHeight: 32, firstElementChild: {} }
  const heading = { offsetHeight: 22 }
  function find(element, predicate) {
    if (Array.isArray(element)) return element.map(child => find(child, predicate)).find(Boolean)
    if (!element?.props) return
    return predicate(element) ? element : find(element.props.children, predicate)
  }
  function render() {
    cursor = 0
    const card = NoteCard({ id: node.id, tier: 'detail', store: { updateNode(_id, patch) { Object.assign(node, patch) } } })
    find(card, element => element.props.className === 'note-description').props.ref.current = region
    find(card, element => element.type === 'h2').props.ref.current = heading
    region.clientHeight = parseFloat(card.props.style['--body-height'])
    if (pending) {
      cleanup?.()
      cleanup = pending()
      pending = undefined
    }
    return find(card, element => element.props.className === 'card-control more-text')?.props
  }
  const initial = render()
  assert.equal(initial.disabled, true)
  assert.equal(initial['aria-hidden'], true)
  assert.equal(initial['data-available'], false)
  assert.deepEqual([...observer.targets], [region, heading, region.firstElementChild])
  region.scrollHeight = 159
  observer.notify([{ target: region.firstElementChild }])
  const expand = render()
  assert.equal(expand.children, '展开')
  assert.equal(expand.disabled, false)
  const original = node.h
  const previousObserver = observer
  expand.onClick()
  render()
  assert.ok(region.clientHeight >= region.scrollHeight)
  assert.equal(previousObserver.targets.size, 0)
  const collapse = render()
  assert.equal(collapse.children, '收起')
  assert.equal(collapse.disabled, false)
  collapse.onClick()
  assert.equal(node.h, original)
  render()
  region.scrollHeight = 32
  observer.notify([{ target: region.firstElementChild }])
  const idle = render()
  assert.equal(idle.disabled, true)
  assert.equal(idle['aria-hidden'], true)
  assert.equal(idle['data-available'], false)
  cleanup()
  assert.equal(observer.targets.size, 0)
})
