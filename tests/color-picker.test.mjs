import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
const { outputFiles: [bundle] } = await build({ entryPoints: [fileURLToPath(new URL('../src/ColorPicker.jsx', import.meta.url))],
  bundle: true, jsx: 'automatic', platform: 'node', format: 'cjs', packages: 'external', write: false })

function load(react) {
  const module = { exports: {} }
  new Function('require', 'module', 'exports', bundle.text)(name => name === 'react' && react ? react : require(name), module, module.exports)
  return module.exports
}

const { ColorPicker, hexToHsv, hsvToHex } = load()

test('opening the picker shows all color controls and exact HEX round trips', () => {
  const html = renderToStaticMarkup(createElement(ColorPicker, { id: 'drawing-color', initialColor: '#2c4182' }))
  assert.match(html, /aria-label="饱和度"/)
  assert.match(html, /aria-label="明度"/)
  assert.match(html, /role="slider"[^>]*aria-label="色相"/)
  assert.match(html, /value="#2c4182"/)
  assert.match(html, /role="group" aria-label="预设绘图色"/)
  assert.equal((html.match(/type="button" class="drawing-color-choice"/g) ?? []).length, 16)
  assert.doesNotMatch(html, /type="color"/)
  for (const value of ['#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#cc8123', '#2c4182']) {
    assert.equal(hsvToHex(hexToHsv(value)), value)
  }
  assert.equal(hexToHsv('#cccccc', 210).h, 210)
})

test('the visual plane, hue keys, cancellation and HEX use one current paint color', () => {
  let cursor = 0
  const hooks = []
  function useState(initial) {
    const index = cursor++
    if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
    return [hooks[index], value => { hooks[index] = value }]
  }
  function useRef(value) {
    const index = cursor++
    return hooks[index] ??= { current: value }
  }
  const { ColorPicker: interactive } = load({ useState, useRef, useLayoutEffect() {} })
  const chosen = []
  let closed = 0, captures = 0
  const render = () => {
    cursor = 0
    return interactive({ initialColor: '#d0d0d0', onChange: hex => chosen.push(hex), onClose: () => closed++ })
  }
  const target = { getBoundingClientRect: () => ({ left: 100, top: 200, width: 240, height: 150 }),
    setPointerCapture() { captures++ }, focus() {} }
  const pointer = (clientX, clientY) => ({ button: 0, pointerId: 1, currentTarget: target, clientX, clientY, preventDefault() {} })
  const group = name => render().props.children.find(child => child.props.className === 'drawing-color-' + name).props
  const plane = () => group('plane')
  const hue = () => group('hue')
  const hex = () => group('fields').children[0].props.children.at(-1).props
  const swatch = hex => group('presets').children[1].props.children.find(button => button.key === hex).props

  plane().onPointerDown(pointer(220, 200))
  plane().onPointerMove(pointer(500, 180))
  assert.equal(hex().value, '#ff0000')
  assert.deepEqual(chosen, [])
  plane().onPointerUp(pointer(500, 180))
  assert.equal(chosen.at(-1), '#ff0000')
  assert.equal(captures, 1)

  hue().onPointerDown(pointer(260, 205))
  hue().onPointerUp(pointer(260, 205))
  assert.equal(chosen.at(-1), '#0000ff')
  hue().onKeyDown({ key: 'ArrowRight', shiftKey: true, preventDefault() {} })
  assert.equal(chosen.at(-1), hsvToHex({ h: 250, s: 1, v: 1 }))
  const committed = chosen.at(-1)
  plane().onPointerDown(pointer(100, 350))
  assert.equal(hex().value, '#000000')
  plane().onPointerCancel(pointer(100, 350))
  assert.equal(hex().value, committed)
  assert.equal(chosen.at(-1), committed)

  const red = '#d64b65'
  assert.equal(swatch(red)['aria-pressed'], false)
  swatch(red).onClick()
  assert.equal(chosen.at(-1), red)
  assert.equal(hex().value, red)
  assert.equal(hue()['aria-valuenow'], Math.round(hexToHsv(red).h))
  assert.equal(swatch(red)['aria-pressed'], true)
  assert.equal(closed, 0)

  hex().onChange({ target: { value: '#xx12' } })
  render().props.onSubmit({ preventDefault() {} })
  assert.equal(closed, 0)
  hex().onChange({ target: { value: 'C4E3F0' } })
  render().props.onSubmit({ preventDefault() {} })
  assert.equal(chosen.at(-1), '#c4e3f0')
  assert.equal(closed, 1)
})
