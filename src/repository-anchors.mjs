const anchorLimit = 40
const markdownExtensions = /^(?:md|markdown|mdown|mkdn|mkd)$/

// These patterns recognize visible declaration forms. They do not resolve symbols or scopes.
const jsDeclaration = /^[ \t]*(?:(?:export|default|declare|async|abstract)[ \t]+)*(?:class[ \t]+|function(?:[ \t]+\*?[ \t]*|\*[ \t]*))([A-Za-z_$][\w$]*)(?=$|[ \t(<{])/
const tsDeclaration = /^[ \t]*(?:(?:export|default|declare|abstract)[ \t]+)*(?:interface|type|enum|namespace)[ \t]+([A-Za-z_$][\w$]*)(?=$|[ \t<={])/
const pythonDeclaration = /^[ \t]*(?:async[ \t]+)?(?:def|class)[ \t]+([A-Za-z_]\w*)(?=[ \t]*[([:])/
const goDeclaration = /^[ \t]*(?:func[ \t]+(?:\([^()]*\)[ \t]+)?|type[ \t]+)([A-Za-z_]\w*)(?=$|[ \t[(=])/
const rustDeclaration = /^[ \t]*(?:pub(?:\([^()]*\))?[ \t]+)?(?:(?:async|unsafe|extern|const)[ \t]+)*(?:fn|struct|enum|trait|type|mod|union)[ \t]+([A-Za-z_]\w*)(?=$|[ \t(<{;=])/
const csharpDeclaration = /^[ \t]*(?:(?:public|private|protected|internal|file|sealed|abstract|static|partial|readonly|ref|unsafe|new)[ \t]+)*(?:namespace|class|record(?:[ \t]+(?:class|struct))?|struct|enum|interface)[ \t]+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(?=$|[ \t(<{;:])/
const csharpMethod = /^[ \t]*(?:public|private|protected|internal)[ \t]+(?:(?:protected|internal|new|static|virtual|sealed|override|async|extern|unsafe|partial|abstract|ref)[ \t]+)*(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*(?:<[^<>]*>)?(?:\[\]|\?)?[ \t]+([A-Za-z_]\w*)[ \t]*(?:<[^<>]*>[ \t]*)?\(/

const scriptTokens = /\/\/|\/\*|\x60|["']/g
const grammars = {
  javascript: { declarations: [jsDeclaration], tokens: scriptTokens },
  typescript: { declarations: [jsDeclaration, tsDeclaration], tokens: scriptTokens },
  python: { declarations: [pythonDeclaration], tokens: /#|"""|'''|["']/g },
  go: { declarations: [goDeclaration], tokens: /\/\/|\/\*|\x60|["']/g },
  rust: { declarations: [rustDeclaration],
    tokens: /\/\/|\/\*|(?:br|r|cr)#*"|"|'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.)|[^'\\\r\n])'/gu,
    nestedComments: true },
  csharp: { declarations: [csharpDeclaration, csharpMethod], tokens: /\/\/|\/\*|\$*"{3,}|(?:@\$?|\$@)"|["']/g },
}

function fileType(path) {
  const leaf = path.split('/').at(-1).toLowerCase()
  const dot = leaf.lastIndexOf('.')
  if (dot === -1) return /^(?:readme|license|changelog)$/.test(leaf) ? 'text' : undefined
  const extension = leaf.slice(dot + 1)
  if (markdownExtensions.test(extension)) return 'markdown'
  if (/^(?:js|mjs|cjs|jsx)$/.test(extension)) return 'javascript'
  if (/^(?:ts|mts|cts|tsx)$/.test(extension)) return 'typescript'
  if (extension === 'py' || extension === 'pyi') return 'python'
  if (extension === 'go') return 'go'
  if (extension === 'rs') return 'rust'
  if (extension === 'cs') return 'csharp'
  if (extension === 'txt') return 'text'
}

export function repositoryExcerptKind(path) {
  const type = fileType(path)
  return type === 'markdown' || type === 'text' ? 'document' : type ? 'code' : undefined
}

function excerptLines(excerpt, truncated) {
  const lines = excerpt.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)
  if (truncated && !/[\r\n]$/.test(excerpt)) lines.pop()
  return lines
}

function symbolText(value) {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240)
}

function markdownAnchors(lines) {
  const anchors = []
  let fence
  let comment = false
  let rawEnd
  let paragraph
  for (const [index, raw] of lines.entries()) {
    let line = raw
    const delimiter = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && /^[ \t]*$/.test(delimiter[2])) {
        fence = undefined
      }
      continue
    }
    if (comment) {
      if (line.includes('-->')) comment = false
      continue
    }
    if (rawEnd) {
      if (rawEnd.test(line)) rawEnd = undefined
      continue
    }
    const rawBlock = /^ {0,3}<(script|pre|style|textarea)(?=[ \t>]|$)/i.exec(line)
    if (rawBlock) {
      const closing = new RegExp('</' + rawBlock[1] + '[ \\t]*>', 'i')
      if (!closing.test(line)) rawEnd = closing
      paragraph = undefined
      continue
    }
    const commentStart = line.indexOf('<!--')
    if (commentStart >= 0) {
      comment = !line.includes('-->', commentStart + 4)
      line = line.slice(0, commentStart)
    }
    if (delimiter && (delimiter[1][0] === '~' || !delimiter[2].includes('\x60'))) {
      fence = delimiter[1]
      paragraph = undefined
      continue
    }
    const atx = /^ {0,3}#{1,6}[ \t]+(.*)$/.exec(line)
    if (atx) {
      const symbol = symbolText(atx[1].replace(/(?:^|[ \t]+)#+[ \t]*$/, ''))
      if (symbol) anchors.push({ type: 'heading', symbol, startLine: index + 1 })
      paragraph = undefined
      continue
    }
    if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
      if (paragraph?.single) {
        const symbol = symbolText(paragraph.line)
        if (symbol) anchors.push({ type: 'heading', symbol, startLine: index, endLine: index + 1 })
      }
      paragraph = undefined
      continue
    }
    const plainLine = /^ {0,3}(?![ \t>#<]|\x60{3}|~{3}|[-+*][ \t]|\d{1,9}[.)][ \t]|\[[^\]]+\]:)\S/.test(line)
    paragraph = plainLine && !comment ? { line, single: paragraph === undefined } : undefined
  }
  return anchors
}

function escaped(line, index) {
  let count = 0
  while (index > 0 && line[--index] === '\\') count++
  return count % 2 === 1
}

function closingOffset(line, offset, region) {
  if (region.depth !== undefined) {
    while (offset < line.length) {
      const end = line.indexOf('*/', offset)
      const nested = region.nested ? line.indexOf('/*', offset) : -1
      if (nested !== -1 && (end === -1 || nested < end)) {
        region.depth++
        offset = nested + 2
      } else if (end === -1) {
        break
      } else {
        region.depth--
        if (region.depth === 0) return end + 2
        offset = end + 2
      }
    }
    return -1
  }
  let end = line.indexOf(region.end, offset)
  while (end !== -1) {
    if (region.doubled && line[end + 1] === '"') end = line.indexOf(region.end, end + 2)
    else if (region.escape && escaped(line, end)) end = line.indexOf(region.end, end + 1)
    else return end + region.end.length
  }
  return -1
}

function regionFor(token, grammar) {
  if (token === '/*') return { end: '*/', depth: 1, nested: grammar.nestedComments ?? false }
  if (token.includes('@')) return { end: '"', doubled: true }
  if (token.endsWith('"') && /^(?:br|r|cr)/.test(token)) return { end: '"' + (token.match(/#+/)?.[0] ?? '') }
  if (/^\$*"{3,}$/.test(token) && grammar === grammars.csharp) return { end: token.replace(/^\$+/, '') }
  return { end: token, escape: grammar !== grammars.go || token !== '\x60',
    singleLine: token.length === 1 && token !== '\x60' && grammar !== grammars.rust }
}

function codeAnchors(lines, grammar) {
  const anchors = []
  const tokens = new RegExp(grammar.tokens)
  let region
  for (const [index, line] of lines.entries()) {
    let code = ''
    let offset = 0
    while (offset < line.length) {
      if (region) {
        const next = closingOffset(line, offset, region)
        if (next === -1) break
        region = undefined
        offset = next
      }
      tokens.lastIndex = offset
      const match = tokens.exec(line)
      if (!match) {
        code += line.slice(offset)
        break
      }
      code += line.slice(offset, match.index) + ' '
      if (match[0] === '//' || match[0] === '#') break
      offset = tokens.lastIndex
      if (grammar === grammars.rust && match[0].startsWith("'")) continue
      region = regionFor(match[0], grammar)
    }
    if (region?.singleLine && !escaped(line, line.length)) region = undefined
    for (const pattern of grammar.declarations) {
      const match = pattern.exec(code)
      if (!match) continue
      if (match[1].length <= 240) anchors.push({ type: 'declaration', symbol: match[1], startLine: index + 1 })
      break
    }
  }
  return anchors
}

export function repositoryExcerptAnchors(path, excerpt, truncated) {
  const type = fileType(path)
  if (type !== 'markdown' && !grammars[type]) return []
  const lines = excerptLines(excerpt, truncated)
  const anchors = type === 'markdown' ? markdownAnchors(lines) : codeAnchors(lines, grammars[type])
  return anchors.slice(0, anchorLimit)
}
