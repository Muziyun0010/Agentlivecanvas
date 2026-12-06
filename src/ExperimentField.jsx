import { uiText } from './i18n.mjs'
import { useState } from 'react'
import { rangePosition } from './experiment-plot.mjs'

const arrowSteps = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
const fieldTones = [10, 21, 32, 45, 58, 71, 87]

export function experimentFieldRange(frames) {
  let min = Infinity, max = -Infinity
  for (const frame of frames) for (const value of frame) {
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  return [min, max]
}

function fieldTone(value, min, max) {
  if (min === max) return fieldTones[value === 0 ? 0 : 3]
  const position = rangePosition(Math.min(max, Math.max(min, value)), min, max)
  return fieldTones[Math.min(fieldTones.length - 1, Math.floor(position * fieldTones.length / 100))]
}

export function ExperimentField({ label, unit, values, columns, range, selection, onSelect }) {
  const [hovered, setHovered] = useState(null)
  const [focused, setFocused] = useState(null)
  const rows = values.length / columns
  const selected = selection ? selection.y * columns + selection.x : null
  const inspection = hovered ?? focused ?? selected ?? 0
  const tabPoint = focused ?? selected ?? 0
  const [min, max] = range
  const exact = value => String(value) + (unit ? ' ' + unit : '')
  const position = index => `(${index % columns}, ${Math.floor(index / columns)})`

  function keyDown(event, x, y) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || !Object.hasOwn(arrowSteps, event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const [dx, dy] = arrowSteps[event.key]
    const nextX = Math.min(columns - 1, Math.max(0, x + dx))
    const nextY = Math.min(rows - 1, Math.max(0, y + dy))
    if (x === nextX && y === nextY) return
    const grid = event.currentTarget.closest('[role="grid"]')
    grid.querySelector(`[data-field-index="${nextY * columns + nextX}"]`)?.focus()
    setHovered(null)
    onSelect(nextX, nextY)
  }

  return <figure className="experiment-field">
    <figcaption>
      <span>{label}</span>
      <output aria-live="off">{position(inspection)} · {exact(values[inspection])}</output>
    </figcaption>
    <div className="experiment-field-scroll" data-board-control onPointerLeave={() => setHovered(null)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null) }}>
      <div className="experiment-field-grid" role="grid" aria-label={label} aria-readonly={!onSelect}
        style={{ '--field-columns': columns }}>
        {Array.from({ length: rows }, (_, y) => <div key={y} className="experiment-field-row" role="row">
          {values.slice(y * columns, (y + 1) * columns).map((value, x) => {
            const index = y * columns + x
            const reading = `${selection?.xLabel ?? uiText('横坐标')} ${x}，${selection?.yLabel ?? uiText('纵坐标')} ${y} · ${exact(value)}`
            return <div key={x} className="experiment-field-cell" role="gridcell"
              aria-selected={selection ? index === selected : undefined} aria-label={onSelect ? undefined : reading}
              title={reading} style={{ '--field-tone': fieldTone(value, min, max) + '%' }}
              onPointerEnter={event => { if (event.pointerType !== 'touch') setHovered(index) }}>
              {onSelect && <button type="button" tabIndex={index === tabPoint ? 0 : -1} data-field-index={index} aria-label={reading}
                onFocus={() => setFocused(index)} onKeyDown={event => keyDown(event, x, y)} onClick={event => {
                  event.currentTarget.focus({ preventScroll: true })
                  if (index !== selected) onSelect(x, y)
                }}/>}
            </div>
          })}
        </div>)}
      </div>
    </div>
    <div className="experiment-field-scale">
      <span>{exact(min)}</span>
      {min !== max && <><span className="experiment-field-bands" aria-hidden="true">
        {fieldTones.map(tone => <i key={tone} style={{ '--field-tone': tone + '%' }}/>)}
      </span><span>{exact(max)}</span></>}
    </div>
  </figure>
}
