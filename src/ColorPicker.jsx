import { uiText } from './i18n.mjs'
import { useLayoutEffect, useRef, useState } from 'react'
import { isHexColor } from './editor-model.mjs'
import { SymbolAction } from './Glyph.jsx'

const limit = (value, max = 1) => Math.max(0, Math.min(max, value))
const stop = event => event.stopPropagation()
export const drawingColorPresets = [
  [uiText('月白'), '#f4f8ff'], [uiText('星夜黑'), '#141926'], [uiText('星夜群青'), '#2d63d6'], [uiText('向日葵金'), '#f2cf5b'],
  [uiText('杏花松石'), '#39b5bd'], [uiText('鸢尾堇紫'), '#7b66e0'], [uiText('绯红葡萄'), '#d64b65'], [uiText('咖啡馆琥珀'), '#ef9d4f'],
  [uiText('杏花晴空'), '#9fd7dc'], [uiText('普鲁士蓝'), '#1e3a73'], [uiText('柏树翡翠'), '#2a9d7f'], [uiText('罗纳河青'), '#3688c9'],
  [uiText('暮光紫'), '#a58cf5'], [uiText('麦田暖黄'), '#f7e097'], [uiText('珊瑚霞'), '#eb7488'], [uiText('星尘银'), '#b8c8df'],
]

export function hexToHsv(hex, previousHue = 0) {
  const [r, g, b] = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255)
  const v = Math.max(r, g, b), span = v - Math.min(r, g, b)
  let h = previousHue
  if (span > 0) {
    const sector = v === r ? (g - b) / span : v === g ? (b - r) / span + 2 : (r - g) / span + 4
    h = (sector * 60 + 360) % 360
  }
  return { h, s: v ? span / v : 0, v }
}

export function hsvToHex({ h, s, v }) {
  function component(offset) {
    const phase = (offset + h / 60) % 6
    const channel = v * (1 - s * Math.max(0, Math.min(phase, 4 - phase, 1)))
    return Math.round(channel * 255).toString(16).padStart(2, '0')
  }
  return '#' + component(5) + component(3) + component(1)
}

function pointerColor(axis, event, color) {
  const bounds = event.currentTarget.getBoundingClientRect()
  const x = limit((event.clientX - bounds.left) / Math.max(1, bounds.width))
  if (axis === 'h') return { ...color, h: x * 360 }
  const y = limit((event.clientY - bounds.top) / Math.max(1, bounds.height))
  return { ...color, s: x, v: 1 - y }
}

export function ColorPicker({ id, initialColor, onChange, onClose }) {
  const [color, setColor] = useState(() => hexToHsv(initialColor))
  const [draft, setDraft] = useState(initialColor)
  const latest = useRef(color), published = useRef(initialColor), gesture = useRef(null)
  const saturation = useRef(null)
  const value = '#' + draft.trim().replace(/^#/, '')
  const currentHex = hsvToHex(color)

  useLayoutEffect(() => saturation.current?.focus({ preventScroll: true }), [])

  function setPicker(next, commit = false) {
    const hex = hsvToHex(next)
    latest.current = next
    setColor(next)
    setDraft(hex)
    if (commit && hex !== published.current) {
      published.current = hex
      onChange(hex)
    }
  }

  function cancelPointer(event) {
    if (gesture.current?.pointer !== event.pointerId) return
    const previous = gesture.current.previous
    gesture.current = null
    setPicker(previous)
  }

  function control(axis) {
    return {
      onPointerDown(event) {
        if (event.button !== 0 || event.isPrimary === false || gesture.current) return
        event.preventDefault()
        const target = event.currentTarget
        gesture.current = { pointer: event.pointerId, previous: latest.current }
        target.setPointerCapture(event.pointerId)
        const focusTarget = axis === 'h' ? target : saturation.current
        focusTarget?.focus({ preventScroll: true })
        setPicker(pointerColor(axis, event, latest.current))
      },
      onPointerMove(event) {
        if (gesture.current?.pointer === event.pointerId) setPicker(pointerColor(axis, event, latest.current))
      },
      onPointerUp(event) {
        if (gesture.current?.pointer !== event.pointerId) return
        gesture.current = null
        setPicker(pointerColor(axis, event, latest.current), true)
      },
      onPointerCancel: cancelPointer,
      onLostPointerCapture: cancelPointer,
    }
  }

  function hueKeys(event) {
    const step = event.shiftKey ? 10 : 1
    const changes = { ArrowRight: step, ArrowUp: step, ArrowLeft: -step, ArrowDown: -step, PageUp: 30, PageDown: -30 }
    const current = latest.current
    let next
    if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = 360
    else if (Object.hasOwn(changes, event.key)) next = limit(current.h + changes[event.key], 360)
    else return
    event.preventDefault()
    setPicker({ ...current, h: next }, true)
  }

  const percentage = value => Math.round(value * 100)
  return <form id={id} className="drawing-color-panel" aria-label={uiText("自由调色")} data-board-control
    onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onClick={stop} onDoubleClick={stop}
    onContextMenu={stop} onWheel={stop}
    onKeyDown={event => {
      event.stopPropagation()
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); onClose() }
    }}
    onSubmit={event => {
      event.preventDefault()
      if (!isHexColor(value)) return
      setPicker(hexToHsv(value, latest.current.h), true)
      onClose()
    }}>
    <div className="drawing-color-plane" role="group" aria-label={uiText("饱和度和明度")} {...control('sv')}
      style={{ '--picker-hue': color.h, '--picker-s': `${color.s * 100}%`, '--picker-v': `${(1 - color.v) * 100}%` }}>
      <input ref={saturation} type="range" min={0} max={100} aria-label={uiText("饱和度")} value={percentage(color.s)}
        onChange={event => setPicker({ ...latest.current, s: Number(event.target.value) / 100 }, true)}/>
      <span className="drawing-color-reading" aria-hidden="true">{uiText("饱和度 ")}{percentage(color.s)}%</span>
      <input type="range" min={0} max={100} aria-label={uiText("明度")} value={percentage(color.v)}
        onChange={event => setPicker({ ...latest.current, v: Number(event.target.value) / 100 }, true)}/>
      <span className="drawing-color-reading" aria-hidden="true">{uiText("明度 ")}{percentage(color.v)}%</span>
      <span className="drawing-color-marker" aria-hidden="true"/>
    </div>
    <div className="drawing-color-hue" role="slider" tabIndex={0} aria-label={uiText("色相")} aria-valuemin={0} aria-valuemax={360}
      aria-valuenow={Math.round(color.h)} aria-valuetext={`${Math.round(color.h)}°`} onKeyDown={hueKeys} {...control('h')}
      style={{ '--picker-s': `${color.h / 3.6}%`, '--picker-v': '50%' }}>
      <span className="drawing-color-marker" aria-hidden="true"/>
    </div>
    <div className="drawing-color-presets" role="group" aria-label={uiText("预设绘图色")}>
      <span aria-hidden="true">{uiText("预设")}</span>
      <div className="drawing-color-swatches">
        {drawingColorPresets.map(([name, hex]) => <button key={hex} type="button" className="drawing-color-choice"
          aria-label={`${name} ${hex}`} aria-pressed={currentHex === hex} title={`${name} · ${hex}`}
          onClick={() => { if (!gesture.current) setPicker(hexToHsv(hex, latest.current.h), true) }}>
          <span style={{ '--drawing-color': hex }}/>
        </button>)}
      </div>
    </div>
    <div className="drawing-color-fields">
      <label className="drawing-color-hex"><span aria-hidden="true" className="drawing-color-result" style={{ background: currentHex }}/>
        HEX <input type="text" maxLength={7} value={draft} autoComplete="off" spellCheck={false}
          onChange={event => setDraft(event.target.value)}/></label>
      <button className="pane-command" type="submit" disabled={!isHexColor(value)}>{uiText("应用")}</button>
      <SymbolAction name="close" size={14} label={uiText("关闭调色")} onClick={onClose}/>
    </div>
  </form>
}
