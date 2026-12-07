// Stable project-level port identities, independent of canvas coordinates.
export const defaultPorts = Object.freeze([
  Object.freeze({ id: 'in', direction: 'in', side: 'left', offset: .5, name: '' }),
  Object.freeze({ id: 'out', direction: 'out', side: 'right', offset: .5, name: '' }),
])
export const sides = { left: '左', right: '右', top: '上', bottom: '下' }
export const directions = { in: '入口', out: '出口' }
export const portsOf = node => node?.data?.ports ?? node?.ports ?? defaultPorts
export const portById = (node, direction, id = direction) =>
  portsOf(node).find(port => port.id === id && port.direction === direction)

export function localPort(node, port) {
  const { side, offset } = port
  if (side === 'left' || side === 'right')
    return { x: side === 'left' ? 0 : node.w, y: node.h * offset }
  return { x: node.w * offset, y: side === 'top' ? 0 : node.h }
}

export function arrangePorts(ports, selectedSides = Object.keys(sides)) {
  const offsets = new Map()
  const affected = typeof selectedSides === 'string' ? [selectedSides] : selectedSides
  for (const side of affected) {
    const entries = ports.filter(port => port.side === side).sort((left, right) => left.offset - right.offset)
    const middle = (entries.length - 1) / 2
    const step = Math.min(.24, .72 / Math.max(1, entries.length - 1))
    entries.forEach(({ id }, index) => offsets.set(id, Number((.5 + (index - middle) * step).toFixed(6))))
  }
  return ports.map(port => {
    const offset = offsets.get(port.id)
    return offset === undefined || offset === port.offset ? port : { ...port, offset }
  })
}

export const colorSwatches = [
  '#1a3366', '#1e4596', '#174b7a', '#145463', '#16544d',
  '#3c3085', '#7a2b40', '#df9f5d', '#e5ca78', '#96cbd4',
]
const kindColors = {
  note: '#1a3366', question: '#e5ca78', evidence: '#145463',
  decision: '#1e4596', ir: '#3c3085',
  hypothesis: '#4b358f', requirement: '#174b7a', constraint: '#7a2b40',
  reference: '#234a73', code: '#23336e', research: '#16544d', suggestion: '#df9f5d',
}
const kindAccents = {
  note: '#8fc5ff', question: '#f6d66b', evidence: '#7ceee6',
  decision: '#96ceff', ir: '#c7b2ff',
  hypothesis: '#d4bdff', requirement: '#84d2ff', constraint: '#ff9ea8',
  reference: '#96cbd4', code: '#a6beff', research: '#7be8c9', suggestion: '#f5b868',
}
export const isHexColor = value => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
export function notePalette(kind, color) {
  const bg = isHexColor(color) ? color : kindColors[kind] ?? kindColors.note
  const rgb = bg.slice(1).match(/../g).map(n => parseInt(n, 16) / 255)
  const l = rgb.map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
  const luminance = .2126*l[0] + .7152*l[1] + .0722*l[2]
  const dark = luminance < .179
  const accent = kindAccents[kind] ?? kindAccents.note
  return { bg, dark, ink: dark ? '#f5f9ff' : '#121826',
    muted: dark ? 'rgba(238,244,255,.84)' : 'rgba(18,24,38,.78)',
    accent, cardAccent: dark ? accent : '#1a366b' }
}

export const portIdFor = (edge, direction) =>
  edge?.data?.[direction === 'out' ? 'fromPort' : 'toPort'] ?? direction

export function newPort(_node, direction) {
  const side = direction === 'in' ? 'left' : 'right'
  const id = 'p-' + crypto.randomUUID()
  return { id, direction, side, offset: .5, name: directions[direction] }
}
