import { toggleBold, toggleCode, toggleItalic, toggleStrike } from '@canvas-harness/core'
import { referencedObject } from './research-markdown.mjs'

const inline = { bold: toggleBold, italic: toggleItalic, inlineCode: toggleCode, strike: toggleStrike }

function insert(value, start, end, text, selectStart = text.length, selectEnd = selectStart) {
  return { value: value.slice(0, start) + text + value.slice(end), selStart: start + selectStart, selEnd: start + selectEnd }
}

export function insertObjectLink(value, start, end, id, title) {
  if (typeof id !== 'string') return null
  const destination = 'object:' + id
  if (!referencedObject(destination)) return null
  const label = (value.slice(start, end).trim() || title?.trim() || id)
    .replace(/\s+/g, ' ').replace(/[\\\[\]|]/g, '\\$&')
  let slashes = 0
  while (value[start - slashes - 1] === '\\') slashes++
  const separator = slashes % 2 || value[start - 1] === '!' ? ' ' : ''
  return insert(value, start, end, `${separator}[${label}](${destination})`)
}

function block(value, start, end, text, selectStart, selectEnd) {
  const before = value.slice(0, start)
  const after = value.slice(end)
  const prefix = before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
  const suffix = !after || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n'
  return insert(value, start, end, prefix + text + suffix, prefix.length + selectStart, prefix.length + selectEnd)
}

export function markdownEdit(value, start, end, command, citationId) {
  // The first nonblank line is the title in both canvas and inspector.
  let newline = value.indexOf('\n')
  const title = newline === -1 ? value : value.slice(0, newline)
  if (!title.trim()) {
    const fallback = '未命名便签'
    value = fallback + value
    if (newline !== -1) newline += fallback.length
    start += fallback.length
    end += fallback.length
  }
  if (newline === -1) {
    value += '\n\n'
    start = end = value.length
  } else if (start <= newline) {
    start = newline + 1
    end = Math.max(start, end)
  }

  if (Object.hasOwn(inline, command)) return inline[command](value, start, end)
  const selected = value.slice(start, end)
  switch (command) {
    case 'formula': {
      const content = selected || 'x_1'
      if (content.includes('\n')) return block(value, start, end, '\\[\n' + content + '\n\\]', 3, 3 + content.length)
      return insert(value, start, end, '\\(' + content + '\\)', 2, 2 + content.length)
    }
    case 'code': {
      const content = selected || 'const value = 1'
      const marker = '`'.repeat(Math.max(3, ...(content.match(/`{3,}/g) ?? []).map(run => run.length + 1)))
      const opening = marker + 'js\n'
      return block(value, start, end, opening + content + '\n' + marker, opening.length, opening.length + content.length)
    }
    case 'list': {
      const content = (selected.trim() || '项目').split('\n').filter(line => line.trim()).map(line => '- ' + line).join('\n')
      return block(value, start, end, content, 2, content.length)
    }
    case 'table': {
      const label = selected.trim().replace(/\r?\n/g, ' ').replace(/\|/g, '\\|') || '项目'
      return block(value, start, end, `| ${label} | 内容 |\n| --- | --- |\n|  |  |`, 2, 2 + label.length)
    }
    case 'link': {
      const label = selected || '链接文字'
      return insert(value, start, end, `[${label}](https://)`, label.length + 3, label.length + 11)
    }
    case 'citation': {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/.test(citationId ?? '')) return null
      const preceding = value[end - 1]
      const separator = preceding && !/\s/.test(preceding) ? ' ' : ''
      return insert(value, end, end, separator + '[@' + citationId + ']')
    }
    default: return null
  }
}
