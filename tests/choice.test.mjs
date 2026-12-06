import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
const { outputFiles: [bundle] } = await build({ entryPoints: [fileURLToPath(new URL('../src/Choice.jsx', import.meta.url))],
  bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false,
  loader: { '.css': 'empty' },
})

function load(react = React) {
  const module = { exports: {} }
  new Function('require', 'module', 'exports', bundle.text)(name => name === 'react' ? react : require(name), module, module.exports)
  return module.exports.Choice
}

const item = (value, label, disabled) => React.createElement('option', { value, key: value, disabled }, label)

test('choice exposes the existing form value and grouped options without a native dropdown', () => {
  const Choice = load()
  const choices = [item('', '请选择', true), React.createElement('optgroup', { key: 'group', label: '稳定' },
    item('a', '常规'), item('b', '强稳定'))]
  const markup = renderToStaticMarkup(React.createElement(Choice, {
    name: 'stabilizer', defaultValue: 'b', 'aria-label': '防抖', required: true,
  }, choices))
  assert.match(markup, /role="combobox" aria-label="防抖"[^>]*aria-required="true"/)
  assert.match(markup, /role="group"[^>]*aria-label="稳定"/)
  assert.match(markup, /aria-selected="true" title="强稳定"/)
  assert.match(markup, /name="stabilizer" value="b"/)
  assert.doesNotMatch(markup, /<select\b/)
})

test('arrow navigation skips unavailable entries, adapts to option changes and commits with Enter', () => {
  const state = []
  let cursor = 0, open = false
  const Choice = load({ ...React, useId: () => 'choice', useEffect() {}, useLayoutEffect() {},
    useRef(value) { return state[cursor++] ??= { current: value } },
    useState(value) {
      const index = cursor++
      if (!(index in state)) state[index] = value
      return [state[index], next => { state[index] = next }]
    },
  })
  const values = []
  const menu = { matches: () => open, showPopover: () => { open = true }, hidePopover: () => { open = false },
    style: {}, scrollHeight: 72, offsetHeight: 72 }
  const button = { ownerDocument: { documentElement: { clientHeight: 570, clientWidth: 420 } },
    getBoundingClientRect: () => ({ left: 60, top: 52, bottom: 80, width: 115 }), focus() {} }
  let children = [item('a', '甲'), item('b', '乙', true), item('c', '丙')]
  function render() {
    cursor = 0
    const tree = Choice({ children, value: 'a', onValueChange: next => values.push(next), 'aria-label': '选择对象' })
    tree.props.children[0].props.ref.current = button
    tree.props.children[1].props.ref.current = menu
    return tree.props.children[0].props
  }
  function key(key) { render().onKeyDown({ key, nativeEvent: {}, preventDefault() {}, stopPropagation() {} }) }
  key('ArrowDown')
  assert.equal(open, true)
  assert.equal(render()['aria-activedescendant'], 'choice-option-2')
  children = [item('a', '甲'), item('d', '丁')]
  assert.equal(render()['aria-activedescendant'], 'choice-option-0')
  key('ArrowDown')
  key('Enter')
  assert.deepEqual(values, ['d'])
  assert.equal(open, false)
  key('Enter')
  key('Escape')
  assert.deepEqual(values, ['d'])
  assert.equal(open, false)
})
