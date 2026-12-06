import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assetUrl, highlightCode, imageUrl, parseInline, parseMarkdown, parseMath, referencedObject, researchWebLinks, webUrl } from '../src/research-markdown.mjs'

test('research Markdown keeps nested lists, fenced content, table alignment and references', () => {
  const blocks = parseMarkdown('## Notes\n\n1. First\n   - Nested\n2. Next\n\nName | Value\n--- | ---:\na\\|b | 2\n\n```js\nconst n = 2\n```\n\n$$\\frac{a}{b}$$')
  assert.deepEqual(blocks.map(block => block.type), ['heading', 'list', 'table', 'code', 'math'])
  assert.equal(blocks[1].items[0][1].type, 'list')
  assert.deepEqual(blocks[2].align, ['left', 'right'])
  assert.deepEqual(parseInline(blocks[2].rows[0][0]), ['a', '|', 'b'])
  assert.deepEqual(highlightCode(blocks[3].text, blocks[3].language).filter(token => typeof token !== 'string').map(token => token.type), ['keyword', 'number'])
  assert.deepEqual(parseInline('[@lab] [原文](object:evidence-2) \\(x_2\\)'), [
    { type: 'citation', id: 'lab' }, ' ', { type: 'link', label: '原文', url: 'object:evidence-2' }, ' ', { type: 'math', text: 'x_2' },
  ])
  assert.deepEqual(parseMath(blocks[4].text), ['mrow', ['mfrac', ['mrow', ['mi', 'a']], ['mrow', ['mi', 'b']]]])
})

test('research content only accepts web destinations, registered asset paths and raster data', () => {
  for (const unsafe of ['javascript:alert(1)', 'https://user:pass@example.test', 'file:///C:/private.txt', '//example.test']) {
    assert.equal(webUrl(unsafe), null)
  }
  assert.equal(webUrl('https://example.test/read#page=4'), 'https://example.test/read#page=4')
  assert.equal(assetUrl('/api/assets/abc-123'), '/api/assets/abc-123')
  assert.equal(assetUrl('/api/assets/../../project'), null)
  assert.equal(assetUrl('/api/assets/abc?download=true'), null)
  assert.equal(imageUrl('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA')
  assert.equal(imageUrl('data:image/svg+xml;base64,AAAA'), null)
  assert.equal(imageUrl('https://example.test/tracker.png'), null)
  assert.equal(referencedObject('object:evidence-2'), 'evidence-2')
  assert.equal(referencedObject('object:../../evidence-2'), null)
})

test('web provenance choices use rendered link tokens in document order and skip code, images and unsafe targets', () => {
  const original = parseMarkdown([
    '## [文章](HTTPS://Example.test:443/article#section)',
    '',
    '> - **[引用中的来源](http://archive.example/paper)**',
    '',
    '证据 | [表头来源](https://table.example/head)',
    '--- | ---',
    '方法 | [表格来源](https://table.example/cell) | [超出表头](https://not-visible.example/extra)',
    '',
    '```md',
    '[只是示例](https://not-visible.example/fenced)',
    '```',
    '',
    '`[行内代码](https://not-visible.example/code)` ![图片](https://not-visible.example/image.png)',
    '[重名](https://example.test/article#section) [对象](object:target) [附件](/api/assets/target)',
    '[非法地址](https://user:secret@not-visible.example/article) [无效协议](file:///private.txt)',
    `[编码后过长](https://not-visible.example/${'文'.repeat(240)})`,
  ].join('\n'))
  assert.deepEqual(researchWebLinks(original), [
    { url: 'https://example.test/article#section', label: '文章' },
    { url: 'http://archive.example/paper', label: '引用中的来源' },
    { url: 'https://table.example/head', label: '表头来源' },
    { url: 'https://table.example/cell', label: '表格来源' },
  ])
})
