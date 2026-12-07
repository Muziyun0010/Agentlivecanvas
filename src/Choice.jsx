import { uiText } from './i18n.mjs'
import { Children, Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Glyph } from './Glyph.jsx'
import './choice.css'

function choices(children) {
  const options = []
  function read(items, disabled = false) {
    return Children.toArray(items).flatMap(item => {
      if (item.type === Fragment) return read(item.props.children, disabled)
      if (item.type === 'optgroup') {
        return [{ group: item.props.label, options: read(item.props.children, disabled || item.props.disabled) }]
      }
      if (item.type !== 'option') return []
      const contents = item.props.children
      const name = item.props.label ?? Children.toArray(contents).join('')
      const entry = { value: String(item.props.value ?? name), contents: item.props.label ?? contents,
        name, disabled: Boolean(disabled || item.props.disabled), index: options.length }
      options.push(entry)
      return [entry]
    })
  }
  const sections = read(children)
  return { options, sections }
}

function placeMenu(trigger, menu) {
  const { left, top, bottom, width } = trigger.getBoundingClientRect()
  const view = trigger.ownerDocument.documentElement
  const clearance = 8, gap = 4
  const below = view.clientHeight - bottom - clearance - gap
  const above = top - clearance - gap
  const size = Math.min(Math.max(width, 148), view.clientWidth - clearance * 2)
  menu.style.inlineSize = `${size}px`
  const needed = Math.min(menu.scrollHeight + 1, 300)
  const up = below < needed && above > below
  menu.style.maxBlockSize = `${Math.min(300, Math.max(0, up ? above : below))}px`
  menu.style.left = `${Math.max(clearance, Math.min(left, view.clientWidth - clearance - size))}px`
  menu.style.top = `${up ? top - gap - menu.offsetHeight : bottom + gap}px`
  if (menu.dataset) menu.dataset.side = up ? 'above' : 'below'
}

export function Choice({ children, value, defaultValue, onValueChange, name, disabled, required, className,
  'aria-label': label, 'aria-labelledby': labelledBy, ...triggerProps }) {
  const id = useId(), listId = `${id}-list`
  const trigger = useRef(null), menu = useRef(null), field = useRef(null)
  const search = useRef({ text: '', at: 0 })
  const { options, sections } = choices(children)
  const fallback = String(defaultValue ?? options.find(option => !option.disabled)?.value ?? '')
  const [local, setLocal] = useState(fallback)
  const [expanded, setExpanded] = useState(false)
  const [activeValue, setActiveValue] = useState(null)
  const first = options.find(option => !option.disabled)?.index ?? -1
  const last = options.findLast(option => !option.disabled)?.index ?? -1
  const current = String(value ?? local)
  const selected = options.find(option => option.value === current)
  const active = options.find(option => !option.disabled && option.value === activeValue)?.index ?? first
  const setActive = index => setActiveValue(options[index]?.value ?? null)
  const optionId = index => `${id}-option-${index}`

  function close() {
    if (menu.current?.matches(':popover-open')) menu.current.hidePopover()
    setExpanded(false)
    search.current.text = ''
  }

  function open(index = selected && !selected.disabled ? selected.index : first) {
    if (disabled || !options.length) return
    setActive(index)
    if (!menu.current.matches(':popover-open')) menu.current.showPopover()
    placeMenu(trigger.current, menu.current)
    setExpanded(true)
  }

  useEffect(() => {
    if (disabled) close()
  }, [disabled])

  useEffect(() => {
    const form = field.current?.form
    if (!form || value !== undefined) return
    function reset(event) {
      queueMicrotask(() => { if (!event.defaultPrevented) { setLocal(fallback); close() } })
    }
    form.addEventListener('reset', reset)
    return () => form.removeEventListener('reset', reset)
  }, [fallback, value, name, required])

  useLayoutEffect(() => {
    if (!expanded) return
    const button = trigger.current, list = menu.current
    const item = list.ownerDocument.getElementById(optionId(active))
    if (item) {
      const visible = list.getBoundingClientRect(), row = item.getBoundingClientRect()
      if (row.top < visible.top) list.scrollTop -= visible.top - row.top
      if (row.bottom > visible.bottom) list.scrollTop += row.bottom - visible.bottom
    }
    const reposition = event => { if (event.target !== list) placeMenu(button, list) }
    const window = button.ownerDocument.defaultView
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [expanded, active, id])

  function choose(option) {
    if (!option || option.disabled) return
    if (value === undefined) setLocal(option.value)
    if (option.value !== current) onValueChange?.(option.value)
    close()
  }

  function move(from, amount) {
    for (let index = from + amount; index >= 0 && index < options.length; index += amount) {
      if (!options[index].disabled) return index
    }
    return from
  }

  function onKeyDown(event) {
    if (event.nativeEvent.isComposing) return
    const { key } = event
    if (key === 'Tab') { if (expanded) close(); return }
    if (key === 'Escape' && !expanded) return
    if (key === 'Escape') close()
    else if (key === 'Enter' || key === ' ') {
      if (expanded) choose(options[active])
      else open()
    } else if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      const direction = key === 'ArrowUp' ? -1 : 1
      const from = expanded ? active : selected?.index ?? (direction > 0 ? -1 : options.length)
      const next = key === 'Home' ? first : key === 'End' ? last : move(from, direction)
      if (expanded) setActive(next)
      else open(next)
    } else if (key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const now = performance.now(), character = key.toLocaleLowerCase()
      const prefix = now - search.current.at < 600 ? search.current.text + character : character
      search.current = { text: prefix, at: now }
      const from = expanded ? active : selected?.index ?? -1
      const start = prefix.length === 1 ? from + 1 : Math.max(0, from)
      const ordered = [...options.slice(start), ...options.slice(0, start)]
      const match = ordered.find(option => !option.disabled && option.name.toLocaleLowerCase().startsWith(prefix))
      if (match) { if (expanded) setActive(match.index); else open(match.index) }
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  function optionRow(option) {
    return <div key={option.index} id={optionId(option.index)} role="option" className="choice-option"
      aria-disabled={option.disabled || undefined} aria-selected={current === option.value} data-active={active === option.index || undefined}
      title={option.name} onMouseDown={event => event.preventDefault()}
      onClick={event => { event.preventDefault(); choose(option) }}>{option.contents}</div>
  }

  return <span className="choice-control" data-board-control>
    <button {...triggerProps} ref={trigger} className={['choice-trigger', className].filter(Boolean).join(' ')} type="button"
      role="combobox" aria-label={label} aria-labelledby={labelledBy} aria-expanded={expanded} aria-controls={listId}
      aria-activedescendant={expanded && active >= 0 ? optionId(active) : undefined} aria-required={required || undefined}
      disabled={disabled} title={triggerProps.title ?? selected?.name} onKeyDown={onKeyDown}
      onClick={event => {
        event.currentTarget.focus({ preventScroll: true })
        if (expanded) close(); else open()
      }} onBlur={event => { if (!menu.current?.contains(event.relatedTarget)) close() }}>
      <span className="choice-value">{selected?.contents ?? uiText('选择')}</span><Glyph name="chevron-down" size={12}/>
    </button>
    <div ref={menu} popover="auto" id={listId} className="choice-menu" role="listbox" aria-label={label} aria-labelledby={labelledBy}
      onClick={event => { event.preventDefault(); event.stopPropagation() }}
      onToggle={event => {
        if (!event.currentTarget.matches(':popover-open')) { setExpanded(false); search.current.text = '' }
      }}>
      {sections.map((section, index) => section.options
        ? <div className="choice-group" role="group" key={`group-${index}`} aria-label={section.group}>
          <span aria-hidden="true">{section.group}</span>{section.options.map(optionRow)}
        </div> : optionRow(section))}
    </div>
    {(name || required) && <input className="choice-form-value" ref={field} type={required ? 'text' : 'hidden'}
      aria-hidden="true" tabIndex={-1} autoComplete="off" name={name} value={selected?.value ?? ''} required={required} disabled={disabled}
      onChange={() => {}} onInvalid={event => { event.preventDefault(); trigger.current.focus(); open() }}/>}
  </span>
}
