import assert from 'node:assert/strict'
import test from 'node:test'
import { englishMessages, languageKey, readLanguagePreference, resolveLanguage, translateUi, writeLanguagePreference } from '../src/i18n.mjs'
import { noteFooterOutside } from '../src/board-store.mjs'

test('language preference resolves system locale and persists independently of project state', () => {
  const values = new Map()
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
  assert.equal(readLanguagePreference(storage), 'auto')
  assert.equal(resolveLanguage('auto', 'zh-Hans'), 'zh-CN')
  assert.equal(resolveLanguage('auto', 'ja-JP'), 'en')
  assert.equal(resolveLanguage('zh-CN', 'en-US'), 'zh-CN')
  writeLanguagePreference('en', storage)
  assert.equal(values.get(languageKey), 'en')
  assert.throws(() => writeLanguagePreference('invalid', storage))
})

test('translated templates preserve their values and unknown labels', () => {
  for (const [key, value] of Object.entries(englishMessages)) {
    const count = (key.match(/\{#\}/g) ?? []).length
    const slots = [...value.matchAll(/\{(#|\d+)\}/g)].map(match => match[1])
    assert.equal(slots.length, count, key)
    assert.ok(slots.every(slot => slot === '#' || Number(slot) < count), key)
  }
  assert.equal(translateUi('en', '检查'), 'Inspector')
  assert.equal(translateUi('en', '用户自己的研究正文'), '用户自己的研究正文')
  assert.equal(translateUi('zh-CN', '检查'), '检查')
})

test('small cards place the complete footer outside the card when height or width is insufficient', () => {
  const node = { w: 250, h: 160, data: { stable: false } }
  assert.equal(noteFooterOutside(node, 22, 120, true), false)
  assert.equal(noteFooterOutside({ ...node, h: 90 }, 22, 120, true), true)
  assert.equal(noteFooterOutside({ ...node, w: 100 }, 22, 120, true), true)
  assert.equal(noteFooterOutside({ ...node, h: 108, data: { stable: true } }, 22, 120, false), false)
})
