const sans = '"Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif'

// The original canvas is a separate surface. Interface controls use a
// neutral gray scale with a quiet accent for active and selected states.
export const palette = {
  canvas: '#05060a',
  surface: '#1c1c20',
  panel: '#151518',
  ink: '#ebebed',
  secondary: '#c9c9ce',
  muted: '#a3a3ac',
  line: '#303036',
  cardLine: '#46464f',
  edge: '#a0a0b4',
  accent: '#bfc5dd',
  selection: '#292932',
  error: '#eea7ac',
  warn: '#cbbda6',
  iris: '#b9afd4',
  glassCyan: '#c8d0e2',
  scanColor: '#e1e8fb',
  online: '#9cc4ad',
}

export const noteLayout = {
  radius: 11, inset: 15, top: 12, bottom: 11, gap: 6,
  meta: 11, metaLine: 18, title: 17, titleLine: 22, body: 13, bodyLine: 19, footLine: 18,
}
export const bubbleMaterial = {
  foil: [[.19, '#b8c8d600'], [.34, '#becdd910'], [.46, '#d0e0eb1d'],
    [.54, '#e5f1f827'], [.62, '#d3e0e91a'], [.72, '#bdcbd70e'], [.86, '#b7c7d400']],
  ripple: [[0, '#cbd7e000'], [.43, '#cbd7e000'], [.66, '#c7d9e514'],
    [.75, '#e5f1f830'], [.88, '#cbd9e312'], [1, '#b8c8d600']],
}
export const fonts = { sans, mono: 'ui-monospace, "Cascadia Mono", Consolas, monospace' }
const fontOptions = { system: sans, serif: '"Noto Serif CJK SC", "Songti SC", SimSun, Georgia, serif', mono: fonts.mono }
const preferencesKey = 'workbench:appearance'
const defaults = { font: 'system', motion: true, template: 'note' }

export function readAppearance() {
  let saved = {}
  try { saved = JSON.parse(globalThis.localStorage?.getItem(preferencesKey)) ?? {} } catch { /* Use defaults. */ }
  return { ...defaults,
    ...(Object.hasOwn(fontOptions,saved.font) ? { font:saved.font } : {}),
    ...(typeof saved.motion==='boolean' ? { motion:saved.motion } : {}),
    ...(['note','question','evidence','ir'].includes(saved.template) ? {template:saved.template} : {}),
  }
}

export function writeAppearance(value) {
  globalThis.localStorage?.setItem(preferencesKey,JSON.stringify(value))
}

export function applyAppearance(root, appearance = readAppearance()) {
  root.dataset.motion = appearance.motion ? 'system' : 'reduced'
  const cssName = key => key.replace(/[A-Z]/g, char => '-' + char.toLowerCase())
  for (const [key, color] of Object.entries(palette)) root.style.setProperty('--' + cssName(key), color)
  for (const [name, stops] of Object.entries(bubbleMaterial)) {
    root.style.setProperty('--bubble-' + name, stops.map(([offset, color]) => `${color} ${Math.round(offset * 100)}%`).join(', '))
  }
  for (const [key, value] of Object.entries(noteLayout)) root.style.setProperty('--note-' + cssName(key), value + 'px')
  fonts.sans = fontOptions[appearance.font]
  for (const [key, value] of Object.entries(fonts)) root.style.setProperty('--' + key, value)
}
