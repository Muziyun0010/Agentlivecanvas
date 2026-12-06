import { uiText } from './i18n.mjs'
import { handleEnter } from '@canvas-harness/core'
import { createRoot } from 'react-dom/client'
import { ResearchContent } from './ResearchContent.jsx'
import { Choice } from './Choice.jsx'
import { markdownEdit } from './markdown-edit.mjs'
import './canvas-markdown-editor.css'

const commands = [
  ['bold', uiText('加粗')], ['formula', uiText('公式')], ['code', uiText('代码块')], ['list', uiText('列表')], ['table', uiText('表格')],
]
const plainShortcuts = { b: 'bold', i: 'italic', e: 'inlineCode', k: 'link' }

export function mountMarkdownTools({ wrap, input, node, save, leave, cancel, isComposing, positionPreview }) {
  const doc = wrap.ownerDocument
  const life = new AbortController()
  const { signal } = life
  const sources = node.data?.sources ?? []
  const tools = doc.createElement('div')
  const preview = doc.createElement('div')
  const actions = doc.createElement('div')
  const status = doc.createElement('span')
  let previewRoot, citationRoot, frame

  function refresh() {
    if (signal.aborted || preview.hidden || frame !== undefined) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      const [title, ...body] = input.value.trim().split('\n')
      previewRoot.render(<>
        {title && <h2>{title}</h2>}
        <ResearchContent text={body.join('\n')} media={node.data?.media} sources={sources}/>
      </>)
    })
  }

  function replace(transform) {
    if (!transform || isComposing()) return
    if (transform.value.length > input.maxLength) {
      status.textContent = uiText('已达到正文长度上限。')
      return
    }
    input.focus({ preventScroll: true })
    // Change the smallest range so browser undo can retain the preceding draft.
    const old = input.value, next = transform.value
    if (old !== next) {
      let start = 0, end = old.length, nextEnd = next.length
      while (start < end && start < nextEnd && old[start] === next[start]) start++
      while (end > start && nextEnd > start && old[end - 1] === next[nextEnd - 1]) { end--; nextEnd-- }
      input.setSelectionRange(start, end)
      const replacement = next.slice(start, nextEnd)
      if (replacement) doc.execCommand?.('insertText', false, replacement)
      else doc.execCommand?.('delete')
      if (input.value !== next) {
        if (input.value === old) input.setRangeText(replacement, start, end)
        else input.value = next
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }
    input.setSelectionRange(transform.selStart, transform.selEnd)
    refresh()
  }

  function format(command, id) {
    replace(markdownEdit(input.value, input.selectionStart, input.selectionEnd, command, id))
  }

  function button(parent, label, action) {
    const element = doc.createElement('button')
    element.type = 'button'
    element.textContent = label
    element.addEventListener('click', action, { signal })
    parent.append(element)
    return element
  }

  tools.className = 'markdown-editor-tools'
  tools.setAttribute('role', 'group')
  tools.setAttribute('aria-label', uiText('Markdown 格式'))
  for (const [command, label] of commands) button(tools, label, () => format(command))
  if (sources.length) {
    const citation = doc.createElement('span')
    citation.className = 'markdown-editor-citation'
    tools.append(citation)
    citationRoot = createRoot(citation)
    citationRoot.render(<Choice value="" aria-label={uiText("插入来源引用")} onValueChange={id => { if (id) format('citation', id) }}>
      <option value="" disabled>{uiText("引用")}</option>
      {sources.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </Choice>)
  }

  preview.className = 'markdown-editor-preview'
  preview.setAttribute('aria-label', uiText('正文预览'))
  preview.setAttribute('role', 'region')
  preview.tabIndex = 0
  preview.hidden = true
  const toggle = button(tools, uiText('预览'), () => {
    preview.hidden = !preview.hidden
    toggle.setAttribute('aria-pressed', String(!preview.hidden))
    wrap.toggleAttribute('data-preview', !preview.hidden)
    positionPreview(!preview.hidden)
    if (!preview.hidden) {
      previewRoot ??= createRoot(preview)
      refresh()
    }
  })
  toggle.setAttribute('aria-pressed', 'false')
  actions.className = 'markdown-editor-actions'
  status.setAttribute('role', 'status')
  actions.append(status)
  const cancelButton = button(actions, uiText('取消'), cancel)
  cancelButton.title = uiText('取消 · Esc')
  const saveButton = button(actions, uiText('保存'), save)
  saveButton.title = uiText('保存 · Ctrl+Enter')

  wrap.classList.add('markdown-editor')
  wrap.prepend(tools)
  wrap.append(preview, actions)
  // Moving from Harness's textarea to another editor control keeps the edit open.
  wrap.addEventListener('blur', event => {
    if (event.target === input && wrap.contains(event.relatedTarget)) event.stopImmediatePropagation()
  }, { capture: true, signal })
  wrap.addEventListener('focusout', event => {
    if (event.target !== input && !wrap.contains(event.relatedTarget)) leave()
  }, { signal })
  // Canvas installs keyboard and clipboard handlers on the window.
  for (const type of ['keydown', 'copy', 'cut', 'paste']) {
    wrap.addEventListener(type, event => event.stopPropagation(), { signal })
  }
  wrap.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' && event.target.closest('button')) event.preventDefault()
  }, { signal })
  input.addEventListener('input', () => { status.textContent = ''; refresh() }, { signal })
  input.addEventListener('keydown', event => {
    if (isComposing() || event.isComposing || event.keyCode === 229 || event.altKey) return
    const modifier = event.ctrlKey || event.metaKey
    const key = event.key.toLowerCase()
    const command = modifier && (event.shiftKey ? key === 'x' && 'strike' : plainShortcuts[key])
    const continuation = !modifier && !event.shiftKey && key === 'enter' &&
      handleEnter(input.value, input.selectionStart, input.selectionEnd)
    if (!command && !continuation) {
      if (modifier && key === 'u') queueMicrotask(refresh)
      return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    if (command) format(command)
    else replace(continuation)
  }, { capture: true, signal })

  return { refresh, destroy() {
    life.abort()
    if (frame !== undefined) cancelAnimationFrame(frame)
    if (previewRoot) queueMicrotask(() => previewRoot.unmount())
    if (citationRoot) queueMicrotask(() => citationRoot.unmount())
  } }
}
