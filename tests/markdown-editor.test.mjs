import assert from 'node:assert/strict'
import test from 'node:test'
import { insertObjectLink, markdownEdit } from '../src/markdown-edit.mjs'
import { parseInline, parseMarkdown } from '../src/research-markdown.mjs'

const body = value => value.split('\n').slice(1).join('\n')
const selection = edit => edit.value.slice(edit.selStart, edit.selEnd)

test('inline editing keeps the plain note title and reuses the rendered source identity', () => {
  const original = '研究问题\n\n测试依据'
  const offset = original.indexOf('测试依据')
  const bold = markdownEdit(original, offset, original.length, 'bold')
  assert.equal(bold.value, '研究问题\n\n**测试依据**')
  assert.equal(selection(bold), '测试依据')
  const formula = markdownEdit('研究问题', 0, 4, 'formula')
  assert.equal(formula.value, '研究问题\n\n\\(x_1\\)')
  assert.equal(selection(formula), 'x_1')
  assert.deepEqual(parseInline(body(formula.value).trim()), [{ type: 'math', text: 'x_1' }])
  const multiLine = '题目\n\nx_1\nx_2'
  const displayFormula = markdownEdit(multiLine, multiLine.indexOf('x_1'), multiLine.length, 'formula')
  assert.deepEqual(parseMarkdown(body(displayFormula.value)), [{ type: 'math', text: 'x_1\nx_2' }])
  const citation = markdownEdit(original, offset, original.length, 'citation', 'evidence:field-01')
  assert.equal(citation.value, original + ' [@evidence:field-01]')
  assert.deepEqual(parseInline(body(citation.value).trim()).at(-1), { type: 'citation', id: 'evidence:field-01' })
  assert.equal(markdownEdit(original, offset, offset, 'citation', 'invalid link'), null)
})

test('block commands render their inserted content and preserve surrounding text', () => {
  const code = 'const content = `a`\n```\nlast'
  const value = '实验说明\n\n开始\n' + code + '\n结束'
  const offset = value.indexOf(code)
  const fenced = markdownEdit(value, offset, offset + code.length, 'code')
  const blocks = parseMarkdown(body(fenced.value))
  assert.deepEqual(blocks, [
    { type: 'paragraph', text: '开始' },
    { type: 'code', language: 'js', text: code },
    { type: 'paragraph', text: '结束' },
  ])
  assert.equal(selection(fenced), code)

  const steps = '步骤\n\n观察\n复验'
  const listed = markdownEdit(steps, steps.indexOf('观察'), steps.length, 'list')
  const [list] = parseMarkdown(body(listed.value))
  assert.equal(list.type, 'list')
  assert.deepEqual(list.items.map(([item]) => item.text), ['观察', '复验'])

  const header = '结果\n\n样品 | 编号'
  const insertion = markdownEdit(header, header.indexOf('样品'), header.length, 'table')
  const [table] = parseMarkdown(body(insertion.value))
  assert.equal(table.type, 'table')
  assert.deepEqual(table.headings, ['样品 \\| 编号', '内容'])
  assert.equal(selection(insertion), '样品 \\| 编号')
})

test('outline object links preserve surrounding text and round-trip escaped names and selections', () => {
  const outline = '参看其余研究。'
  const title = '实验 [A] \\ 观察 | 结论'
  const caret = insertObjectLink(outline, 2, 2, 'result:9', title)
  assert.equal(caret.value.slice(0, 2), '参看')
  assert.equal(caret.value.slice(caret.selStart), '其余研究。')
  assert.equal(caret.selStart, caret.selEnd)
  assert.deepEqual(parseInline(caret.value), ['参看', { type: 'link', label: title, url: 'object:result:9' }, '其余研究。'])

  const selected = '先核对[原始记录]\n和表格|结论，再评估。'
  const link = insertObjectLink(selected, 3, selected.indexOf('，'), 'source-1', title)
  assert.deepEqual(parseInline(link.value), ['先核对',
    { type: 'link', label: '[原始记录] 和表格|结论', url: 'object:source-1' }, '，再评估。'])
  assert.equal(link.value.slice(link.selStart), '，再评估。')

  const afterSlash = insertObjectLink('\\后文', 1, 1, 'result', '结果')
  assert.deepEqual(parseInline(afterSlash.value).find(token => token.type === 'link'),
    { type: 'link', label: '结果', url: 'object:result' })
  const afterExclamation = insertObjectLink('注意！!', 4, 4, 'result', '结果')
  assert.deepEqual(parseInline(afterExclamation.value), ['注意！! ', { type: 'link', label: '结果', url: 'object:result' }])
  assert.equal(insertObjectLink(outline, 2, 2, '../other', title), null)
})
