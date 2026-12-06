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
  '#1b202b', '#26364d', '#203b3a', '#343049', '#40352a',
  '#432f3c', '#2b3b31', '#283b49', '#505a6b', '#e1e7f0',
]
const kindColors = {
  note: '#222839', question: '#41302d', evidence: '#244050',
  decision: '#293b64', ir: '#3b2c56',
  hypothesis: '#403250', requirement: '#263653', constraint: '#432e3c',
  reference: '#29354b', code: '#2c2f48', research: '#21374d', suggestion: '#49342c',
}
const kindAccents = {
  note: '#a4b1c8', question: '#e6c18b', evidence: '#8bd0bc',
  decision: '#91baff', ir: '#c1abf2',
  hypothesis: '#c9aff0', requirement: '#93bfff', constraint: '#f0acaa',
  reference: '#a4c6d9', code: '#a6b5e8', research: '#91cdd9', suggestion: '#e5b178',
}
export const isHexColor = value => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
export function notePalette(kind, color) {
  const bg = isHexColor(color) ? color : kindColors[kind] ?? kindColors.note
  const rgb = bg.slice(1).match(/../g).map(n => parseInt(n, 16) / 255)
  const l = rgb.map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
  const luminance = .2126*l[0] + .7152*l[1] + .0722*l[2]
  const dark = luminance < .179
  return { bg, dark, ink: dark ? '#f0f3fa' : '#151924',
    muted: dark ? 'rgba(233,239,250,.76)' : 'rgba(21,25,36,.78)',
    accent: dark ? kindAccents[kind] ?? kindAccents.note : '#293e62' }
}

export const portIdFor = (edge, direction) =>
  edge?.data?.[direction === 'out' ? 'fromPort' : 'toPort'] ?? direction

export function newPort(_node, direction) {
  const side = direction === 'in' ? 'left' : 'right'
  const id = 'p-' + crypto.randomUUID()
  return { id, direction, side, offset: .5, name: directions[direction] }
}
