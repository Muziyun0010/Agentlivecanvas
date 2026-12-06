import assert from 'node:assert/strict'
import test from 'node:test'
import { attachBubbleFoilInspect, messageToolsGeometry, placeMessageMenu } from '../src/silverwolf/message-interaction.js'

function closedOutline(value) {
  assert.match(value, /^path\("M .* Z"\)$/)
  const vertices = value.match(/-?\d+(?:\.\d+)?/g).map(Number)
  assert.ok(vertices.every(Number.isFinite))
  const start = vertices.slice(0, 2)
  const curves = value.split(' C ').slice(1).map(part => part.match(/-?\d+(?:\.\d+)?/g).map(Number))
  assert.equal(curves.length, 8)
  // The cubic controls are serialized to three decimal places.
  assert.ok(curves.at(-1).slice(4).every((value, index) => Math.abs(value - start[index]) <= 0.001))
  for (const [index, curve] of curves.entries()) {
    assert.equal(curve.length, 6)
    const [x, y] = curve.slice(4)
    const [nextX, nextY] = curves[(index + 1) % curves.length]
    assert.ok(Math.abs(curve[2] + nextX - 2 * x) <= 0.002)
    assert.ok(Math.abs(curve[3] + nextY - 2 * y) <= 0.002)
  }
}

test('the vertical message ring reserves separate action targets even for one line', () => {
  const short = messageToolsGeometry(20)
  const medium = messageToolsGeometry(126)
  const tall = messageToolsGeometry(280)
  assert.deepEqual([short.height, medium.height, tall.height], [88, 103, 116])
  for (const { width, height, hitWidth, hitHeight, actions } of [short, medium, tall]) {
    const [top, middle, bottom] = actions
    assert.equal(width, 44)
    assert.equal(hitWidth, width)
    assert.equal(actions.length, 3)
    assert.ok(hitHeight > 0 && hitHeight <= 26)
    for (const { x, y } of actions) {
      assert.ok(x > 0 && x < width)
      assert.ok(y - hitHeight / 2 >= 0 && y + hitHeight / 2 <= height)
    }
    assert.ok(middle.y - top.y >= Math.max(20, hitHeight + 2))
    assert.ok(bottom.y - middle.y >= Math.max(20, hitHeight + 2))
    assert.equal(middle.y, height / 2)
    assert.ok(middle.x > top.x && middle.x > bottom.x)
    assert.equal(top.x, bottom.x)
    assert.ok(Math.abs(top.y + bottom.y - height) <= 0.001)
  }
})

test('the message ring maintains its original edge and bends along the control normals', () => {
  for (const bubbleHeight of [20, 126, 280]) {
    const { rest, actions } = messageToolsGeometry(bubbleHeight)
    const paths = [rest, ...actions.map(action => action.outline)]
    assert.equal(new Set(paths).size, 4)
    paths.forEach(closedOutline)
    assert.match(rest, /^path\("M 17\.2 2 /)
    assert.ok(actions.every(action => action.followX > 0))
    assert.ok(actions[0].followY < 0 && actions[2].followY > 0)
    assert.equal(actions[1].followY, 0)
  }
})

test('message menus open above the last row when the composer takes the space below it', () => {
  const anchor = { left: 360, right: 385, top: 358, bottom: 386 }
  const viewport = { left: 100, right: 440, top: 130, bottom: 400 }
  const keyboard = placeMessageMenu({ anchor, viewport, width: 144, height: 134 })
  assert.deepEqual(keyboard, { left: 241, top: 218, maxHeight: 218, originX: 131.5, side: 'above' })
  const pointer = placeMessageMenu({ anchor, viewport, point: { x: 426, y: 142 }, width: 144, height: 134 })
  assert.deepEqual(pointer, { left: 292, top: 148, maxHeight: 248, originX: 134, side: 'below' })
})

test('a short thread keeps the menu scrollable without covering the composer or header', () => {
  const viewport = { left: 100, right: 430, top: 200, bottom: 250 }
  const anchor = { left: 120, right: 350, top: 205, bottom: 245 }
  const menu = placeMessageMenu({ anchor, viewport, width: 144, height: 170 })
  assert.equal(menu.maxHeight, 36)
  assert.ok(menu.top >= viewport.top + 4)
  assert.ok(menu.top + menu.maxHeight <= viewport.bottom - 4)
  assert.ok(menu.originX >= 0 && menu.originX <= 144)
})

function discussionGestures(t) {
  const target = () => {
    const handlers = new Map()
    return { addEventListener: (type, fn) => handlers.set(type, fn), emit(type, props = {}) {
      const event = { ...props, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopImmediatePropagation() {} }
      handlers.get(type)?.(event)
      return event
    } }
  }
  const browser = target(), document = target()
  const touch = new Set()
  const rows = { ...target(), dataset: {}, toggleAttribute: (key, show) => show ? touch.add(key) : touch.delete(key),
    hasAttribute: key => touch.has(key), contains: value => value === body }
  const row = { parentNode: rows, querySelector: () => null }
  const body = { closest: selector => selector === '.message' ? row : null }
  const control = { closest: selector => selector === '.message' ? row : control }
  for (const [name, value] of Object.entries({ window: browser, document })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name])
  }
  const selections = [], menus = [], closes = []
  const life = new AbortController()
  t.after(() => life.abort())
  attachBubbleFoilInspect(rows, null, null, (message, event) => selections.push({ message, range: Boolean(event?.shiftKey) }),
    () => closes.push(true), { signal: life.signal, surfaceMotion: false, openContextMenu: message => menus.push(message) })
  const pointer = { pointerId: 1, pointerType: 'touch', target: body, button: 0, clientX: 10, clientY: 10, detail: 1 }
  function down(properties) {
    const event = { ...pointer, ...properties }
    browser.emit('pointerdown', event)
    rows.emit('pointerdown', event)
  }
  return { browser, rows, row, control, selections, menus, closes, down, pointer }
}

test('selection follows completed taps and modified clicks while a drag keeps the current selection', t => {
  const { browser, rows, row, selections, down, pointer } = discussionGestures(t)
  rows.dataset.selecting = 'true'
  down()
  assert.deepEqual(selections, [])
  assert.equal(rows.hasAttribute('data-touch-controls'), true)
  browser.emit('pointermove', { ...pointer, clientY: 45 })
  browser.emit('pointerup', pointer)
  rows.emit('click', pointer)
  assert.deepEqual(selections, [])

  down()
  browser.emit('pointerup', pointer)
  rows.emit('click', { ...pointer, pointerId: undefined })
  assert.deepEqual(selections, [{ message: row, range: false }])

  browser.emit('pointermove', { ...pointer, pointerType: 'mouse' })
  assert.equal(rows.hasAttribute('data-touch-controls'), false)
  down({ pointerType: 'mouse', shiftKey: true })
  rows.emit('click', { ...pointer, pointerType: 'mouse' })
  assert.deepEqual(selections.at(-1), { message: row, range: true })
})

test('touch long-press and desktop message context actions share one gesture handler', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { browser, rows, row, control, selections, menus, closes, down, pointer } = discussionGestures(t)
  down()
  const nativeTouchMenu = rows.emit('contextmenu', { target: pointer.target })
  assert.equal(nativeTouchMenu.defaultPrevented, true)
  assert.deepEqual(menus, [])
  t.mock.timers.tick(460)
  assert.deepEqual(selections, [{ message: row, range: false }])
  assert.equal(closes.length, 1)
  browser.emit('pointerup', pointer)
  rows.emit('click', pointer)
  assert.equal(selections.length, 1)

  rows.dataset.selecting = 'true'
  const menu = rows.emit('contextmenu', { ...pointer, pointerType: 'mouse', button: 2 })
  assert.equal(menu.defaultPrevented, true)
  assert.deepEqual(menus, [row])
  assert.equal(rows.emit('contextmenu', { ...pointer, pointerType: 'mouse', target: control }).defaultPrevented, false)
  assert.deepEqual(menus, [row])
})
