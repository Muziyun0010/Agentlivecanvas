const objectIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,95}$/
const assetPath = /^\/api\/assets\/[a-zA-Z0-9_-]+$/
const inlineImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]+={0,2}$/i

export function webUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return null
  try {
    const url = new URL(value)
    return url.username || url.password ? null : url.href
  } catch {
    return null
  }
}

export function assetUrl(value) {
  return typeof value === 'string' && assetPath.test(value) ? value : null
}

export function imageUrl(value) {
  return assetUrl(value) ?? (typeof value === 'string' && inlineImage.test(value) ? value : null)
}

export function referencedObject(value) {
  const id = value.startsWith('object:') ? value.slice(7) : ''
  return objectIdPattern.test(id) ? id : null
}

const inlinePattern = new RegExp([
  String.raw`\\\((?<tex>(?:(?!\\\()[^\n])+?)\\\)`,
  String.raw`\\(?<escaped>[\\\`*{}\[\]()#+.!_$>|~-])`,
  String.raw`(?<!\`)(?<ticks>\`+)(?!\`)(?<code>[^\n]*?)(?<!\`)\k<ticks>(?!\`)`,
  String.raw`(?<image>!?)\[(?<label>(?:\\[\\\[\]|]|[^\\\[\]\n]|\\(?![\\\[\]|]))+)\]\((?<destination><[^>\n]+>|[^\s)]+)\)`,
  String.raw`\[@(?<citation>[\w:-]+)\]`,
  String.raw`(?<!\$)\$(?<dollars>[^\s$](?:[^$\n]*?[^\s$])?)\$(?![\d$])`,
  String.raw`(?<mark>\*\*|__|~~|\*|_)(?=\S)(?<body>[^\n]+?)\k<mark>`,
].join('|'), 'g')

export function parseInline(text, depth = 0) {
  if (depth >= 5) return [text]
  const tokens = []
  let cursor = 0
  for (const match of text.matchAll(inlinePattern)) {
    if (match.index > cursor) tokens.push(text.slice(cursor, match.index))
    cursor = match.index + match[0].length
    const { tex, escaped, ticks, code, image, label, destination, citation, dollars, mark, body } = match.groups
    if (escaped) tokens.push(escaped)
    else if (ticks) tokens.push({ type: 'code', text: code })
    else if (destination) tokens.push({ type: image ? 'image' : 'link', label: label.replace(/\\([\\\[\]|])/g, '$1'),
      url: destination.replace(/^<|>$/g, '') })
    else if (citation) tokens.push({ type: 'citation', id: citation })
    else if (tex || dollars) tokens.push({ type: 'math', text: tex ?? dollars })
    else if (mark) tokens.push({ type: mark === '~~' ? 'delete' : mark.length === 2 ? 'strong' : 'emphasis', tokens: parseInline(body, depth + 1) })
    else tokens.push(match[0])
  }
  if (cursor < text.length) tokens.push(text.slice(cursor))
  return tokens
}

const fence = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$/
const heading = /^ {0,3}(#{1,6})\s+(.*)$/
const horizontalRule = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const quote = /^ {0,3}>\s?/
const listItem = /^( *)([-+*]|\d{1,9}[.)])\s+(.*)$/
const displayMath = /^\s*(\$\$|\\\[)/

function tableRow(line) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim())
}

function tableAlign(line, separator) {
  if (!line?.includes('|') || !separator?.includes('|')) return null
  const cells = tableRow(separator)
  if (cells.length !== tableRow(line).length || !cells.every(cell => /^:?-{3,}:?$/.test(cell))) return null
  return cells.map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left')
}

function itemAt(line) {
  const match = line?.match(listItem)
  if (!match) return null
  const [, indent, marker, body] = match
  return { indent: indent.length, marker, ordered: marker.length > 1, body, gap: match[0].length - body.length }
}

function beginsBlock(lines, i) {
  const line = lines[i]
  return fence.test(line) || heading.test(line) || horizontalRule.test(line) || quote.test(line) ||
    listItem.test(line) || displayMath.test(line) || tableAlign(line, lines[i + 1])
}

function collectList(lines, i, first, depth) {
  const items = []
  while (i < lines.length) {
    const item = itemAt(lines[i])
    if (!item || item.indent !== first.indent || item.ordered !== first.ordered) break
    const body = [item.body]
    i += 1
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) break
      const indent = line.length - line.trimStart().length
      if (indent <= first.indent) break
      body.push(line.slice(Math.min(item.gap, indent)))
      i += 1
    }
    items.push(parseBlocks(body, depth + 1))
  }
  return [{ type: 'list', ordered: first.ordered, start: first.ordered ? Number.parseInt(first.marker, 10) : undefined, items }, i]
}

function collectMath(lines, i, opener) {
  const closing = opener[1] === '$$' ? '$$' : '\\]'
  const chunks = [lines[i].slice(opener[0].length)]
  // An unmatched delimiter stays in the paragraph so unfinished edits are visible.
  if (chunks[0].trimEnd().endsWith(closing)) return [chunks[0].trimEnd().slice(0, -closing.length).trim(), i + 1]
  let end = i + 1
  while (end < lines.length && !lines[end].trimEnd().endsWith(closing)) end += 1
  if (end === lines.length) return null
  chunks.push(...lines.slice(i + 1, end), lines[end].trimEnd().slice(0, -closing.length))
  return [chunks.join('\n').trim(), end + 1]
}

function parseBlocks(lines, depth) {
  if (depth >= 8) return [{ type: 'paragraph', text: lines.join('\n') }]
  const blocks = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i += 1; continue }
    const fenced = line.match(fence)
    const header = line.match(heading)
    const align = tableAlign(line, lines[i + 1])
    const item = itemAt(line)
    const mathOpener = line.match(displayMath)
    const math = mathOpener && collectMath(lines, i, mathOpener)
    if (fenced) {
      const [, marker, language] = fenced
      const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`)
      const code = []
      for (i += 1; i < lines.length && !close.test(lines[i]); i += 1) code.push(lines[i])
      blocks.push({ type: 'code', text: code.join('\n'), language })
      i += 1
    } else if (header) {
      blocks.push({ type: 'heading', level: header[1].length, text: header[2].replace(/\s+#+\s*$/, '') })
      i += 1
    } else if (horizontalRule.test(line)) {
      blocks.push({ type: 'separator' })
      i += 1
    } else if (quote.test(line)) {
      const nested = []
      for (; i < lines.length && quote.test(lines[i]); i += 1) nested.push(lines[i].replace(quote, ''))
      blocks.push({ type: 'quote', blocks: parseBlocks(nested, depth + 1) })
    } else if (math) {
      blocks.push({ type: 'math', text: math[0] })
      i = math[1]
    } else if (align) {
      const rows = []
      for (i += 2; i < lines.length && lines[i].includes('|') && !fence.test(lines[i]); i += 1) rows.push(tableRow(lines[i]))
      blocks.push({ type: 'table', headings: tableRow(line), align, rows })
    } else if (item) {
      const [list, end] = collectList(lines, i, item, depth)
      blocks.push(list)
      i = end
    } else {
      const linesOfText = [line]
      for (i += 1; i < lines.length && lines[i].trim() && !beginsBlock(lines, i); i += 1) linesOfText.push(lines[i])
      blocks.push({ type: 'paragraph', text: linesOfText.join('\n') })
    }
  }
  return blocks
}

export function parseMarkdown(text) {
  return parseBlocks(text.replace(/\r\n?/g, '\n').split('\n'), 0)
}

function researchLinks(blocks, resolve) {
  const links = new Map()
  function collectInline(tokens) {
    for (const token of tokens) {
      if (token.type === 'link') {
        const link = resolve(token)
        const key = link?.url ?? link?.id
        if (key && !links.has(key)) links.set(key, link)
      } else if (token.tokens) collectInline(token.tokens)
    }
  }
  function collectBlocks(rows) {
    for (const block of rows) {
      switch (block.type) {
        case 'heading':
        case 'paragraph':
          collectInline(parseInline(block.text))
          break
        case 'quote':
          collectBlocks(block.blocks)
          break
        case 'list':
          block.items.forEach(collectBlocks)
          break
        case 'table':
          block.headings.forEach(cell => collectInline(parseInline(cell)))
          block.rows.forEach(row => row.slice(0, block.headings.length).forEach(cell => collectInline(parseInline(cell))))
          break
      }
    }
  }
  collectBlocks(blocks)
  return [...links.values()]
}

export function researchWebLinks(blocks) {
  return researchLinks(blocks, token => {
    const url = webUrl(token.url)
    if (url && url.length <= 2048) return { url, label: token.label }
  })
}

export function researchObjectLinks(blocks) {
  return researchLinks(blocks, token => {
    const id = referencedObject(token.url)
    if (id) return { id, label: token.label }
  })
}

const mathVariables = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π',
  rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
}
const mathOperators = {
  cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠',
  neq: '≠', approx: '≈', equiv: '≡', sim: '∼', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆',
  cup: '∪', cap: '∩', land: '∧', lor: '∨', neg: '¬', forall: '∀', exists: '∃', to: '→', rightarrow: '→',
  leftarrow: '←', mapsto: '↦', Rightarrow: '⇒', Leftrightarrow: '⇔', sum: '∑', prod: '∏', int: '∫',
  oint: '∮', infty: '∞', partial: '∂', nabla: '∇', cdots: '⋯', ldots: '…', dots: '…',
}
const mathFunctions = new Set(['arcsin', 'arccos', 'arctan', 'cos', 'det', 'exp', 'ln', 'lim', 'log', 'max', 'min', 'sin', 'tan'])

export function parseMath(source) {
  if (source.length > 800) return ['mtext', source]
  const pieces = source.match(/\\[A-Za-z]+|\\.|[0-9]+(?:\.[0-9]+)?|[^\s]/gu) ?? []
  let i = 0
  function atom(depth) {
    if (i >= pieces.length || pieces[i] === '}') return ['mrow']
    const value = pieces[i++]
    if (depth > 12) return ['mtext', value]
    if (value === '{') {
      const row = sequence(depth + 1)
      if (pieces[i] === '}') i += 1
      return row
    }
    if (value[0] === '\\') {
      const command = value.slice(1)
      if (command === 'frac') return ['mfrac', atom(depth + 1), atom(depth + 1)]
      if (command === 'sqrt') return ['msqrt', atom(depth + 1)]
      if (command === 'left' || command === 'right') return atom(depth + 1)
      if (Object.hasOwn(mathVariables, command)) return ['mi', mathVariables[command]]
      if (Object.hasOwn(mathOperators, command)) return ['mo', mathOperators[command]]
      if (mathFunctions.has(command)) return ['mi', command]
      if (/^[{}|%&#_$ ]$/.test(command)) return ['mo', command]
      return ['mtext', value]
    }
    if (/^\d/.test(value)) return ['mn', value]
    if (/^\p{L}$/u.test(value)) return ['mi', value]
    return ['mo', value === '-' ? '−' : value]
  }
  function sequence(depth) {
    const row = ['mrow']
    while (i < pieces.length && pieces[i] !== '}') {
      const base = atom(depth)
      let sub, sup
      while (pieces[i] === '_' && !sub || pieces[i] === '^' && !sup) {
        if (pieces[i++] === '_') sub = atom(depth + 1)
        else sup = atom(depth + 1)
      }
      row.push(sub && sup ? ['msubsup', base, sub, sup] : sub ? ['msub', base, sub] : sup ? ['msup', base, sup] : base)
    }
    return row
  }
  const row = sequence(0)
  return i < pieces.length ? ['mtext', source] : row
}

const commonKeywords = 'as async await break case catch class const continue def do else enum except export extends false False finally fn for from function if impl import in interface let loop match mod new nil None null pass private protected pub public raise return self static struct super switch this throw true True try type typeof undefined use var void where while with yield'
const sqlKeywords = 'alter and as asc between by case create cross delete desc distinct drop else end exists from group having in insert into is join left limit like not null on or order outer right select set then union update values when where with'
const keywordSets = { common: new Set(commonKeywords.split(' ')), sql: new Set(sqlKeywords.split(' ')) }
const commonLanguages = new Set('js javascript ts typescript jsx tsx json py python c cpp cs csharp c++ java rs rust go rb ruby sh bash shell powershell ps1'.split(' '))
const codePattern = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|--[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b(?:0[xob][\da-f]+|\d+(?:\.\d+)?)\b|[a-z_$][\w$]*/gi

export function highlightCode(text, language) {
  const name = language.toLowerCase()
  const sql = name === 'sql'
  if (!sql && !commonLanguages.has(name)) return [text]
  const tokens = []
  let cursor = 0
  for (const match of text.matchAll(codePattern)) {
    if (match.index > cursor) tokens.push(text.slice(cursor, match.index))
    const value = match[0]
    cursor = match.index + value.length
    const keyword = sql ? keywordSets.sql.has(value.toLowerCase()) : keywordSets.common.has(value)
    const comment = sql ? /^(?:--|\/\*)/.test(value) : /^(?:\/\/[\s\S]*|\/\*|#)/.test(value)
    const type = comment ? 'comment' : /^["'`]/.test(value) ? 'string' : /^\d/.test(value) ? 'number' : keyword ? 'keyword' : null
    tokens.push(type ? { type, text: value } : value)
  }
  return tokens
}
