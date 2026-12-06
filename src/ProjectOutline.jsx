import { uiText } from './i18n.mjs'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Glyph } from './Glyph.jsx'
import { ResearchContent } from './ResearchContent.jsx'
import { WorkspacePane } from './WorkspacePane.jsx'
import { insertObjectLink } from './markdown-edit.mjs'
import { navigationMatches } from './navigation-model.mjs'
import { projectPurpose } from './project-purpose.mjs'

import { useTransientDismiss } from './transient-ui.mjs'
import './project-outline.css'
import { titleOf } from './ui-labels.mjs'

const empty = { title: '', text: '' }
const titleLimit = 160
const textLimit = 120_000
const resultLimit = 24

function readMarkdown(text, fallbackTitle) {
  const markdown = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  const firstHeading = markdown.match(/^#[ \t]+([^\n]+)(?:\n|$)/)
  return firstHeading
    ? { title: firstHeading[1].trim().replace(/\s+#+\s*$/, ''), text: markdown.slice(firstHeading[0].length).trimStart() }
    : { title: fallbackTitle, text: markdown }
}

export function ProjectOutlineSummary({ outline, expanded, onOpen }) {
  const description = useId()
  const purpose = projectPurpose(outline)
  const excerpt = purpose?.excerpt.replace(/^#{1,6}\s+/, '').replace(/\[([^\]]+)\]\([^\)]+\)/g, '$1').replace(/[*_`]/g, '')
  return <button type="button" className="project-outline-summary" data-pane-trigger="outline" onClick={onOpen}
    title={purpose ? uiText`项目主旨 · ${purpose.title}` : uiText('填写项目主旨')}
    aria-label={purpose ? uiText`查看项目主旨 · ${purpose.title}` : uiText('填写项目主旨')} aria-describedby={excerpt ? description : undefined}
    aria-expanded={expanded} aria-controls="workspace-context">
    <Glyph name="note" size={17}/>
    <span className="project-outline-summary-text">
      <strong>{purpose?.title || uiText('填写项目主旨')}</strong>
      {excerpt && <span id={description}>{excerpt}</span>}
    </span>
  </button>
}

function OutlineObjectPicker({ id, world, onPick }) {
  const [query, setQuery] = useState('')
  const search = useRef(null), results = useRef(null)
  const matches = useMemo(() => navigationMatches(world, query).filter(({ node }) => !node.sourceId), [world, query])
  useEffect(() => { search.current?.focus() }, [])

  function searchKeys(event) {
    if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'ArrowDown')) return
    event.preventDefault()
    if (event.key === 'Enter' && matches.length) onPick(matches[0].node)
    if (event.key === 'ArrowDown') results.current?.querySelector('button')?.focus()
  }

  return <section id={id} className="project-outline-picker" aria-label={uiText("选择画布对象")}>
    <label>{uiText("搜索项目对象")}<input ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={searchKeys} placeholder={uiText("标题、标签或正文")}/>
    </label>
    {query.trim() && (matches.length ? <>
      {matches.length > resultLimit && <small role="status">{uiText("显示前 ")}{resultLimit}{uiText(" 项，共 ")}{matches.length}{uiText(" 项")}</small>}
      <ul ref={results} className="inspect-list">
        {matches.slice(0, resultLimit).map(({ node, path }) => <li key={node.id}>
          <button type="button" className="inspect-item" onClick={() => onPick(node)}>
            <Glyph name="relation" size={14}/>
            <span className="inspect-item-text"><strong>{titleOf(node)}</strong><small>{path.join(' / ')}</small></span>
          </button>
        </li>)}
      </ul>
    </> : <small role="status">{uiText("没有匹配的对象")}</small>)}
  </section>
}

export function ProjectOutline({ world, onChange, onClose, onLocate }) {
  const saved = world.outline ?? empty
  const objectIds = useMemo(() => new Set(world.nodes.map(node => node.id)), [world.nodes])
  const hasObject = id => objectIds.has(id)
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [pickingObject, setPickingObject] = useState(false)
  const picker = useRef(null)
  const textarea = useRef(null), pickerArea = useRef(null), insertion = useRef(null)
  const saving = useRef(false)
  const base = useRef(null)
  const pickerId = useId()

  useTransientDismiss(Boolean(draft && pickingObject), target => pickerArea.current?.contains(target),
    () => setPickingObject(false), { escapeFrom: () => false })

  function startEdit(value, notice = '') {
    base.current = { ...saved }
    setDraft(value)
    setPickingObject(false)
    setStatus(notice)
    setError('')
  }

  function toggleObjectPicker() {
    if (pickingObject) {
      setPickingObject(false)
      textarea.current?.focus({ preventScroll: true })
      return
    }
    const input = textarea.current
    if (!input) return
    insertion.current = { value: input.value, start: input.selectionStart, end: input.selectionEnd }
    setPickingObject(true)
  }

  function pickObject(node) {
    const input = textarea.current
    const range = insertion.current
    if (!input || !range || input.value !== range.value) {
      setError(uiText('正文已变化，请重新选择插入位置。'))
      setPickingObject(false)
      return
    }
    const edit = insertObjectLink(range.value, range.start, range.end, node.id, titleOf(node))
    if (!edit || edit.value.length > textLimit) {
      setError(!edit ? uiText('找不到可引用的对象。') : uiText('已达到正文长度上限。'))
      return
    }
    const replacement = edit.value.slice(range.start, edit.selStart)
    input.focus({ preventScroll: true })
    input.setSelectionRange(range.start, range.end)
    // Keep the insertion in the textarea's native undo history where supported.
    input.ownerDocument.execCommand?.('insertText', false, replacement)
    if (input.value === range.value) input.setRangeText(replacement, range.start, range.end, 'end')
    else if (input.value !== edit.value) input.value = edit.value
    input.setSelectionRange(edit.selStart, edit.selEnd)
    setDraft(value => ({ ...value, text: edit.value }))
    setPickingObject(false)
    setError('')
  }

  async function importMarkdown(event) {
    const file = event.currentTarget.files[0]
    event.currentTarget.value = ''
    if (!file) return
    try {
      const imported = readMarkdown(await file.text(), draft?.title || saved.title || file.name.replace(/\.[^.]+$/, ''))
      startEdit(imported, uiText('已载入草稿，保存后才会更新项目。'))
    } catch {
      setError(uiText('无法读取所选 Markdown 文件。'))
    }
  }

  async function save(event) {
    event.preventDefault()
    if (!onChange || saving.current) return
    const current = base.current
    if (current && (saved.title !== current.title || saved.text !== current.text)) {
      setError(uiText('项目主旨已有更新。请先核对已保存版本，再继续使用当前草稿。'))
      return
    }
    const next = { title: draft.title.trim(), text: draft.text }
    if (!next.title) {
      setError(uiText('请输入项目主旨标题。'))
      return
    }
    if (next.title.length > titleLimit || next.text.length > textLimit) {
      setError(uiText`标题最多 ${titleLimit} 字，正文最多 ${textLimit} 字。`)
      return
    }
    saving.current = true
    setBusy(true)
    setError('')
    try {
      await onChange(next, current ?? empty)
      setDraft(null)
      setPickingObject(false)
      setStatus('')
    } catch (failure) {
      setError(failure?.message ?? uiText('项目主旨未保存。'))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  const changedElsewhere = draft && base.current && (saved.title !== base.current.title || saved.text !== base.current.text)
  return <WorkspacePane title={saved.title || uiText('项目主旨')} context={saved.title ? uiText('项目主旨') : undefined}
    onClose={onClose} closeLabel={uiText("关闭项目主旨")} className="project-outline" aria-label={uiText("项目主旨")}>
    {draft ? <form className="pane-form" onSubmit={save}>
      <label>{uiText("标题")}<input name="title" value={draft.title} maxLength={titleLimit} required autoFocus
        onChange={event => { setDraft({ ...draft, title: event.target.value }); setError('') }}/></label>
      <label>{uiText("正文 · Markdown")}<textarea ref={textarea} className="project-outline-body" name="text"
        value={draft.text} rows={14} maxLength={textLimit}
        onChange={event => { setDraft({ ...draft, text: event.target.value }); setError('') }}/></label>
      <div ref={pickerArea} className="project-outline-links" onKeyDown={event => {
        if (pickingObject && event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          setPickingObject(false)
          textarea.current?.focus({ preventScroll: true })
        }
      }}>
        <button type="button" className="pane-command" aria-expanded={pickingObject}
          aria-controls={pickingObject ? pickerId : undefined} disabled={busy || !world.nodes.length} onClick={toggleObjectPicker}>
          <Glyph name="relation" size={15}/>{uiText("插入对象链接")}</button>
        {pickingObject && <OutlineObjectPicker id={pickerId} world={world} onPick={pickObject}/>}
      </div>
      {changedElsewhere && <details className="pane-fold project-outline-current">
        <summary>{uiText("查看已保存的最新版本")}</summary>
        <strong>{saved.title}</strong>
        <ResearchContent text={saved.text} onLocate={onLocate} hasObject={hasObject}/>
        <button type="button" className="pane-command" disabled={busy} onClick={() => {
          base.current = { ...saved }
          setDraft(value => ({ ...value }))
          setStatus(uiText('已按最新版本比较当前草稿。'))
          setError('')
        }}>{uiText("继续使用当前草稿")}</button>
      </details>}
      <div className="pane-actions">
        <button type="button" className="pane-command" data-tone="muted" disabled={busy} onClick={() => {
          setDraft(null); setPickingObject(false); setError(''); setStatus('')
        }}>{uiText("取消")}</button>
        <button type="submit" className="pane-command" disabled={busy || changedElsewhere || !onChange}>{uiText("保存项目主旨")}</button>
      </div>
    </form> : <>
      {saved.text && <ResearchContent text={saved.text} onLocate={onLocate} hasObject={hasObject}/>}
      <div className="pane-actions">
        <button type="button" className="pane-command" disabled={!onChange} onClick={() => startEdit(saved)}>
          <Glyph name="edit" size={15}/>{saved.title ? uiText('编辑项目主旨') : uiText('填写项目主旨')}
        </button>
        <button type="button" className="pane-command" disabled={!onChange} onClick={() => picker.current?.click()}>{uiText("导入 Markdown")}</button>
      </div>
    </>}
    <input type="file" accept=".md,.markdown,.mdown,text/markdown,text/plain" ref={picker} hidden onChange={importMarkdown}/>
    {status && <div role="status">{status}</div>}
    {error && <div className="pane-alert" role="alert">{error}</div>}
  </WorkspacePane>
}
