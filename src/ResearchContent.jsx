import { uiText, uiLocale } from './i18n.mjs'
import { createElement, useEffect, useId, useMemo, useRef, useState } from 'react'
import { SymbolAction } from './Glyph.jsx'
import { Choice } from './Choice.jsx'
import { ExperimentRun } from './Experiment.jsx'
import { readExperimentArchive } from './experiment-workflow.mjs'
import { readableAttachmentKind, webAttachmentText } from './attachment-reading.mjs'
import { isRepositoryExcerpt } from './repository-ir.mjs'
import { maxSourceReferences } from './project.mjs'
import { assetUrl, highlightCode, imageUrl, parseInline, parseMarkdown, parseMath, referencedObject, researchWebLinks, webUrl } from './research-markdown.mjs'
import { canvasEvidenceReference, excerptLimit, isCitableEvidence, nextSourceReferenceId } from './source-evidence.mjs'
import './research-content.css'
import { titleOf } from './ui-labels.mjs'

function MathNotation({ text, display }) {
  const render = ([tag, ...children], key = 0) => createElement(tag, { key }, ...children.map((child, i) =>
    typeof child === 'string' ? child : render(child, i)))
  return <math display={display ? 'block' : 'inline'} aria-label={text}>{render(parseMath(text))}</math>
}

function TextLink({ url, children, onLocate, hasObject, preview }) {
  const id = referencedObject(url)
  const href = webUrl(url) ?? assetUrl(url)
  if (id && hasObject?.(id) === false) {
    return <span className="research-source-unavailable" title={uiText("当前项目中找不到关联对象")}>{children}</span>
  }
  if (id && onLocate && !preview) {
    return <button className="research-link" type="button" onClick={() => onLocate(id)}>{children}</button>
  }
  if (href && !preview) {
    return <a className="research-link" href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  }
  return <span className={id || href ? 'research-link' : undefined}>{children}</span>
}

function Citation({ id, context }) {
  const source = context.sources.get(id)
  if (!source) return <>[@{id}]</>
  if (context.preview) return <span className="research-citation" title={source.label}>[{source.label}]</span>
  return <button className="research-link research-citation" type="button" onClick={() => {
    const details = document.getElementById(context.sourceId(id))
    if (!details) return
    details.open = true
    details.scrollIntoView({ block: 'nearest' })
    details.querySelector('summary')?.focus({ preventScroll: true })
  }}>[{source.label}]</button>
}

function Inline({ text, tokens = parseInline(text), context }) {
  return tokens.map((token, i) => {
    if (typeof token === 'string') return token
    const key = i
    switch (token.type) {
      case 'code': return <code key={key}>{token.text}</code>
      case 'math': return <MathNotation key={key} text={token.text}/>
      case 'citation': return <Citation key={key} id={token.id} context={context}/>
      case 'link': return <TextLink key={key} url={token.url} {...context}>{token.label}</TextLink>
      case 'image': {
        const src = imageUrl(token.url)
        return src ? <img key={key} src={src} alt={token.label} loading="lazy" draggable="false"/>
          : <TextLink key={key} url={token.url} {...context}>{token.label}</TextLink>
      }
      case 'strong': return <strong key={key}><Inline tokens={token.tokens} context={context}/></strong>
      case 'emphasis': return <em key={key}><Inline tokens={token.tokens} context={context}/></em>
      case 'delete': return <del key={key}><Inline tokens={token.tokens} context={context}/></del>
      default: return null
    }
  })
}

function Blocks({ blocks, context }) {
  return blocks.map((block, i) => {
    const inline = text => <Inline text={text} context={context}/>
    switch (block.type) {
      case 'heading': {
        const Heading = 'h' + Math.min(block.level + 2, 6)
        return <Heading key={i}>{inline(block.text)}</Heading>
      }
      case 'separator': return <hr key={i}/>
      case 'quote': return <blockquote key={i}><Blocks blocks={block.blocks} context={context}/></blockquote>
      case 'math': return <MathNotation key={i} text={block.text} display/>
      case 'code':
        return <pre key={i}><code>{highlightCode(block.text, block.language).map((token, j) => typeof token === 'string' ? token
          : <span key={j} className={'research-code-' + token.type}>{token.text}</span>)}</code></pre>
      case 'list': {
        const List = block.ordered ? 'ol' : 'ul'
        return <List key={i} start={block.start}>{block.items.map((item, j) => <li key={j}><Blocks blocks={item} context={context}/></li>)}</List>
      }
      case 'table':
        return <div className="research-table" key={i}><table><thead><tr>{block.headings.map((cell, j) =>
          <th key={j} scope="col" style={{ textAlign: block.align[j] }}>{inline(cell)}</th>)}</tr></thead>
          <tbody>{block.rows.map((row, j) => <tr key={j}>{block.headings.map((_, col) =>
            <td key={col} style={{ textAlign: block.align[col] }}>{inline(row[col] ?? '')}</td>)}</tr>)}</tbody></table></div>
      default: return <p key={i}>{inline(block.text)}</p>
    }
  })
}

function MediaList({ media, preview, onExcerpt, capturing, reading, onRead, canRead }) {
  return <ul className="research-media">{media.map((attachment, i) => {
    const { type, name, url } = attachment
    const image = type === 'image' ? imageUrl(url) : null
    const local = assetUrl(url)
    const href = local ?? webUrl(url)
    return <li key={i} className={onExcerpt ? 'research-media-source' : undefined}>
      {image ? <img src={image} alt={name} title={name} loading="lazy" draggable="false"/>
      : preview || !href ? <span>{name}</span>
        : local && type !== 'link' ? <a className="research-link" href={href} download={name}>{name}</a>
          : <TextLink url={url}>{name}</TextLink>}
      {onRead && canRead(attachment) && <button type="button" className="research-excerpt-action"
        aria-label={uiText('阅读附件 ') + name} aria-expanded={reading?.attachment.url === url && reading.attachment.name === name &&
          reading.attachment.type === type} disabled={capturing}
        onClick={event => onRead(attachment, event.currentTarget)}>{uiText("阅读")}</button>}
      {href && onExcerpt && <button type="button" className="research-excerpt-action" aria-label={uiText('摘录附件 ') + name}
        disabled={capturing} onClick={event => onExcerpt({ kind: 'attachment', media: attachment }, event.currentTarget)}>{uiText("摘录为证据")}</button>}
    </li>
  })}</ul>
}

function HistoricalExperimentSource({ reference }) {
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState(null)
  useEffect(() => {
    if (!open || result) return
    const request = new AbortController()
    const settle = value => { if (!request.signal.aborted) setResult(value) }
    readExperimentArchive(reference, { signal: request.signal })
      .then(run => settle({ run }), issue => settle({ error: issue.message }))
    return () => request.abort()
  }, [open, result, reference])
  return <div>
    <button type="button" className="research-link" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? uiText('收起原始运行') : uiText`回放原始运行 · r${reference.revision}`}</button>
    {open && (!result ? <p role="status">{uiText("正在读取原始运行…")}</p> :
      result.error ? <p role="status">{result.error}</p> : <ExperimentRun run={result.run}/>)}
  </div>
}

function SourceDetails({ sources, context }) {
  return <div className="research-sources">{sources.map(source => <details key={source.id} id={context.sourceId(source.id)}>
    <summary>{source.label}</summary>
    {source.url && <TextLink url={source.url}>{source.url}</TextLink>}
    {source.accessedAt && <time className="research-source-page" dateTime={source.accessedAt}>{uiText("访问于 ")}{new Date(source.accessedAt).toLocaleString()}</time>}
    {source.objectId && (context.hasObject?.(source.objectId) === false
      ? <span className="research-source-unavailable">{uiText("原关联对象已删除")}</span>
      : <TextLink url={'object:' + source.objectId} onLocate={context.onLocate}>{uiText("查看关联对象")}</TextLink>)}
    {source.messageId && (context.onLocateMessage && context.hasMessage?.(source.messageId)
      ? <button className="research-link" type="button" onClick={() => context.onLocateMessage(source.messageId)}>{uiText("查看原讨论笔记")}</button>
      : context.hasMessage && <span className="research-source-unavailable">{uiText("原讨论笔记已删除")}</span>)}
    {source.experimentReference && <HistoricalExperimentSource key={JSON.stringify(source.experimentReference)}
      reference={source.experimentReference}/>}
    {source.page !== undefined && <span className="research-source-page">{uiText("第 ")}{source.page}{uiText(" 页")}</span>}
    {source.excerpt && <blockquote>{source.excerpt}</blockquote>}
    {source.reasoning && <p>{source.reasoning}</p>}
  </details>)}</div>
}

const empty = []
const sourceIdPattern = '[a-zA-Z0-9][a-zA-Z0-9_:\\-]{0,95}'

function selectedExcerpt(body) {
  const selection = body?.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return ''
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i)
    if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return ''
  }
  return selection.toString()
}

function AttachmentReader({ attachment, objectId, projectId, capturing, onExcerpt, onClose }) {
  const heading = useId()
  const headingRef = useRef(null)
  const bodyRef = useRef(null)
  const highlighted = useRef('')
  const [page, setPage] = useState(1)
  const [retry, setRetry] = useState(0)
  const [reading, setReading] = useState(null)
  const [selectionError, setSelectionError] = useState('')
  const result = reading?.page === page && reading?.retry === retry ? reading : null
  const pageCount = reading?.pageCount
  const kind = readableAttachmentKind(attachment)
  const pdf = kind === 'pdf'
  const web = kind === 'web'
  const unit = pdf ? uiText('页') : uiText('段')

  useEffect(() => { headingRef.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const abort = new AbortController()
    const query = new URLSearchParams({ projectId, ...(!web && { page: String(page), kind }) })
    async function read() {
      try {
        const response = await fetch(web ? `/api/attachments/read-link?${query}` : `${assetUrl(attachment.url)}/text?${query}`, {
          signal: abort.signal,
          ...(web && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ objectId, url: attachment.url }) }),
        })
        const body = await response.json()
        if (!response.ok) throw new Error(body.error || uiText('无法读取附件。'))
        if (!abort.signal.aborted) setReading({ ...(web ? webAttachmentText(body, headingRef.current.ownerDocument) : body), retry })
      } catch (error) {
        if (!abort.signal.aborted) setReading(previous => ({ page, retry, pageCount: previous?.pageCount, error: error.message }))
      }
    }
    void read()
    return () => abort.abort()
  }, [attachment.url, objectId, projectId, page, kind, web, retry])

  function go(next) {
    if (next === page || !Number.isSafeInteger(next) || next < 1 || (pageCount && next > pageCount)) return
    highlighted.current = ''
    setSelectionError('')
    setPage(next)
  }
  function capture(event) {
    const excerpt = selectedExcerpt(bodyRef.current) || (event.detail > 0 ? highlighted.current : '')
    highlighted.current = ''
    if (!excerpt.trim() || excerpt.length > excerptLimit) {
      setSelectionError(excerpt.length > excerptLimit ? uiText`请选择不超过 ${excerptLimit} 字符的摘录。` : uiText('请先在阅读区选中需要引用的原文。'))
      bodyRef.current?.focus({ preventScroll: true })
      return
    }
    setSelectionError('')
    onExcerpt({ kind: 'attachment', media: attachment, ...(web && { snapshot: {
      url: result.url, title: result.title, accessedAt: result.accessedAt,
    } }) }, event.currentTarget, excerpt, pdf ? page : undefined, true)
  }
  return <section className="research-attachment-reader" aria-labelledby={heading}>
    <div className="research-reader-heading">
      <h3 id={heading} ref={headingRef} tabIndex={-1}>{result?.title ?? attachment.name}</h3>
      <button type="button" className="research-excerpt-action" disabled={capturing} onClick={onClose}>{uiText("关闭阅读")}</button>
    </div>
    {web && result?.url && <TextLink url={result.url}>{uiText("打开原网页")}</TextLink>}
    {(pdf || pageCount > 1) && <div className="research-source-actions research-reader-pages">
      <button type="button" disabled={capturing || page <= 1} onClick={() => go(page - 1)}>{uiText("上一")}{unit}</button>
      <span aria-live="polite">{uiText("第 ")}{page} {unit}{pageCount ? uiText` / 共 ${pageCount} ${unit}` : ''}</span>
      <button type="button" disabled={capturing || !pageCount || page >= pageCount} onClick={() => go(page + 1)}>{uiText("下一")}{unit}</button>
      {pdf && pageCount > 2 && <form key={page} onSubmit={event => {
        event.preventDefault()
        go(event.currentTarget.elements.page.valueAsNumber)
      }}>
        <input aria-label={uiText("跳转页码")} name="page" type="number" min={1} max={pageCount} step={1} defaultValue={page} required disabled={capturing}/>
        <button type="submit" disabled={capturing}>{uiText("跳转")}</button>
      </form>}
    </div>}
    {!result && <p role="status">{uiText("正在读取…")}</p>}
    {result?.error && <div className="research-reader-error"><p role="alert">{result.error}</p>
      <button type="button" className="research-excerpt-action" disabled={capturing} onClick={() => setRetry(retry + 1)}>{uiText("重试")}</button>
    </div>}
    {result?.text && <>
      <pre key={page} ref={bodyRef} tabIndex={0} aria-label={web ? uiText('网页文字') : uiText`第 ${page} ${unit}原文`}>{result.text}</pre>
      {result.truncated && <p role="status">{web ? uiText('此处显示网页开头。完整内容可打开原网页查看。') : uiText('此页只显示文字开头。完整内容可下载原附件查看。')}</p>}
      <button type="button" className="research-excerpt-action" disabled={capturing}
        onPointerDown={() => { highlighted.current = selectedExcerpt(bodyRef.current) }} onClick={capture}>{uiText("摘录选中的文字")}</button>
      {selectionError && <p className="research-source-error" role="alert">{selectionError}</p>}
    </>}
    {result?.text === '' && <p role="status">{web ? uiText('此网页没有可提取的静态文字。可打开原网页查看。') :
      pdf ? uiText('此页没有可提取的文字。可下载原附件查看。') : uiText('此附件没有文字。')}</p>}
  </section>
}

function CaptureExcerpt({ capture, onSave, onClose }) {
  const heading = useId()
  const attempt = useRef(null)
  const [excerpt, setExcerpt] = useState(capture.excerpt)
  const [reasoning, setReasoning] = useState('')
  const [page, setPage] = useState(capture.page === undefined ? '' : String(capture.page))
  const [webAddress, setWebAddress] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function save(event) {
    event.preventDefault()
    if (pending || !excerpt.trim() || excerpt.length > excerptLimit) return
    setPending(true)
    setError('')
    try {
      const key = JSON.stringify([excerpt, reasoning, page, webAddress])
      if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() }
      const target = webAddress ? { ...capture.target, url: webAddress } : capture.target
      await onSave({ evidenceId: attempt.current.id, target, excerpt, reasoning, ...(page !== '' && { page: Number(page) }) })
      onClose(false)
    } catch (error) {
      setError(error.message)
      setPending(false)
    }
  }
  return <form className="research-source-form research-excerpt-form" aria-labelledby={heading} onSubmit={save}>
    <h3 id={heading}>{uiText("摘录")}{capture.target.media ? ' · ' + capture.target.media.name : uiText('正文')}</h3>
    {capture.webLinks.length > 0 && <div className="research-excerpt-origin">
      <div className="research-excerpt-source">{uiText("摘录来源")}<Choice aria-label={uiText("摘录来源")} value={webAddress} onValueChange={setWebAddress} disabled={pending}>
          <option value="">{uiText("当前对象正文")}</option>
          {capture.webLinks.map(({ url, label }) => <option key={url} value={url}>{label} · {new URL(url).hostname}</option>)}
        </Choice>
      </div>
      {webAddress && <TextLink url={webAddress}>{webAddress}</TextLink>}
    </div>}
    <label>{uiText("原文摘录")}<textarea rows={4} placeholder={uiText("粘贴所引用的原文")} maxLength={excerptLimit} value={excerpt}
      required autoFocus readOnly={pending || capture.fromReader} onChange={event => setExcerpt(event.target.value)}/></label>
    {capture.page !== undefined ? <span className="research-source-page">{uiText("PDF 第 ")}{capture.page}{uiText(" 页")}</span>
    : capture.target.media?.type === 'pdf' && <label>{uiText("PDF 页码（可选）")}<input type="number" min="1" max={Number.MAX_SAFE_INTEGER} step="1"
      value={page} readOnly={pending} onChange={event => setPage(event.target.value)}/></label>}
    <label>{uiText("推导依据（可选）")}<textarea rows={2} maxLength={excerptLimit} value={reasoning} readOnly={pending}
      onChange={event => setReasoning(event.target.value)}/></label>
    {(error || excerpt.length > excerptLimit) && <div role="alert" className="research-source-error">
      {excerpt.length > excerptLimit ? uiText`请选择不超过 ${excerptLimit} 字符的摘录。` : error}
    </div>}
    <div className="research-source-actions" aria-busy={pending}>
      <button type="button" disabled={pending} onClick={() => onClose(true)}>{uiText("取消")}</button>
      <button type="submit" disabled={pending || !excerpt.trim() || excerpt.length > excerptLimit}>{pending ? uiText('正在保存…') : uiText('保存为证据')}</button>
    </div>
  </form>
}

export function ResearchContent({ text = '', format = 'markdown', media = empty, sources = empty, onLocate, onLocateMessage,
  hasMessage, hasObject, onCaptureEvidence, objectId, projectId, preview = false, className = '', bodyClassName, pdfReaderAvailable = true }) {
  const anchor = useId()
  const bodyRef = useRef(null)
  const highlighted = useRef('')
  const restoreFocus = useRef(null)
  const [capture, setCapture] = useState(null)
  const [reader, setReader] = useState(null)
  const blocks = useMemo(() => format === 'markdown' ? parseMarkdown(text) : [], [text, format])
  const sourcesById = useMemo(() => new Map(sources.map(source => [source.id, source])), [sources])
  const context = { sources: sourcesById, onLocate, onLocateMessage, hasMessage, hasObject, preview, sourceId: id => `${anchor}-${id}` }
  const body = format === 'markdown' ? <Blocks blocks={blocks} context={context}/> : text && <p>{text}</p>
  const canCapture = !preview && Boolean(onCaptureEvidence)
  function canRead(attachment) {
    const kind = readableAttachmentKind(attachment)
    return Boolean(kind) && (kind !== 'pdf' || pdfReaderAvailable)
  }
  const reading = canCapture && projectId && reader?.projectId === projectId && reader.objectId === objectId && canRead(reader.attachment) && media.some(item => item.type === reader.attachment.type &&
    item.url === reader.attachment.url && item.name === reader.attachment.name) ? reader : null
  useEffect(() => {
    if (!capture && restoreFocus.current) {
      restoreFocus.current.focus({ preventScroll: true })
      restoreFocus.current = null
    }
  }, [capture, reading])
  function openCapture(target, trigger, excerpt = '', page, fromReader = false) {
    const webLinks = target.kind === 'body' ? researchWebLinks(blocks) : empty
    setCapture({ target, excerpt, trigger, page, fromReader, webLinks })
  }
  function closeCapture(restore) {
    if (restore) restoreFocus.current = capture.trigger
    setCapture(null)
  }
  function toggleReader(attachment, trigger) {
    if (reading?.trigger === trigger) setReader(null)
    else setReader({ attachment, trigger, objectId, projectId })
  }
  function closeReader() {
    restoreFocus.current = reading.trigger
    setReader(null)
  }
  return <div className={'research-content ' + className}>
    {bodyClassName || (canCapture && text) ? <div ref={bodyRef} className={bodyClassName}>{body}</div> : body}
    {canCapture && text && <button type="button" className="research-excerpt-action" disabled={Boolean(capture)}
      onPointerDown={() => { highlighted.current = selectedExcerpt(bodyRef.current) }}
      onClick={event => {
        const excerpt = selectedExcerpt(bodyRef.current) || (event.detail > 0 ? highlighted.current : '')
        highlighted.current = ''
        openCapture({ kind: 'body', text, format }, event.currentTarget, excerpt)
      }}>{uiText("摘录正文")}</button>}
    {media.length > 0 && <MediaList media={media} preview={preview} onExcerpt={canCapture ? openCapture : undefined}
      capturing={Boolean(capture)} reading={reading} canRead={canRead} onRead={canCapture && projectId ? toggleReader : undefined}/>}
    {reading && <AttachmentReader key={JSON.stringify([projectId, objectId, reading.attachment.url, reading.attachment.name, reading.attachment.type])}
      attachment={reading.attachment} objectId={objectId} projectId={projectId} capturing={Boolean(capture)} onExcerpt={openCapture} onClose={closeReader}/>}
    {canCapture && capture && <CaptureExcerpt capture={capture} onSave={onCaptureEvidence} onClose={closeCapture}/>}
    {!preview && sources.length > 0 && <SourceDetails sources={sources} context={context}/>}
  </div>
}

function newSource(sources) {
  return { id: nextSourceReferenceId(sources), label: '', url: '', objectId: '', excerpt: '', reasoning: '' }
}

function EvidenceReferencePicker({ nodes, objectId, format, onCite }) {
  const [pickedId, setPickedId] = useState('')
  const [sourceChoice, setSourceChoice] = useState('')
  const [insert, setInsert] = useState(true)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const choices = useMemo(() => {
    const index = new Map(nodes.map(node => [node.id, node]))
    return nodes.filter(node => isCitableEvidence(node) && node.id !== objectId).map(node => {
      const spaces = []
      let parent = index.get(node.parentId)
      while (parent) {
        spaces.unshift(titleOf(parent))
        parent = index.get(parent.parentId)
      }
      const title = titleOf(node)
      return { id: node.id, node, label: `${title} · ${spaces.join(' / ') || uiText('根空间')}` }
    }).sort((left, right) => left.label.localeCompare(right.label, uiLocale))
  }, [nodes, objectId])
  const selected = choices.find(row => row.id === pickedId)?.node
  const available = selected?.sources ?? empty
  const selection = sourceChoice || (available.length === 1 ? 'source:' + available[0].id : 'object')
  const source = selection === 'object' ? undefined : available.find(row => 'source:' + row.id === selection)
  const markdown = format === 'markdown'

  async function cite(event) {
    event.preventDefault()
    if (!selected || inFlight.current || (selection !== 'object' && !source)) return
    inFlight.current = true
    setBusy(true)
    setStatus('')
    setError('')
    try {
      await onCite({ evidenceId: selected.id, sourceId: source?.id, expected: canvasEvidenceReference(selected, source), insert: markdown && insert })
      setStatus(markdown && insert ? uiText('引用已加入正文。') : uiText('已添加画布证据来源。'))
      setPickedId('')
      setSourceChoice('')
    } catch (failure) { setError(failure.message) }
    finally { inFlight.current = false; setBusy(false) }
  }

  if (!choices.length) return null
  return <details className="pane-fold research-reference-picker">
    <summary>{uiText("引用画布证据")}</summary>
    <form className="research-source-form" onSubmit={cite} aria-busy={busy || undefined}>
      <label>{uiText("证据对象 ")}<Choice aria-label={uiText("证据对象")} value={selected?.id ?? ''} disabled={busy} onValueChange={id => {
        setPickedId(id)
        setSourceChoice('')
        setError('')
        setStatus('')
      }}>
        <option value="" disabled>{uiText("选择项目里的证据")}</option>
        {choices.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </Choice></label>
      {(available.length > 0 || selection !== 'object') && <label>{uiText("原始来源 ")}<Choice aria-label={uiText("原始来源")} value={selection} disabled={busy}
        onValueChange={value => { setSourceChoice(value); setError('') }}>
        <option value="object">{uiText("仅引用证据对象")}</option>
        {selection !== 'object' && !source && <option value={selection} disabled>{uiText("这条来源已移除，请重选")}</option>}
        {available.map(row => <option key={row.id} value={'source:' + row.id}>
          {row.label}{row.page !== undefined && uiText` · 第 ${row.page} 页`}
        </option>)}
      </Choice></label>}
      {source?.excerpt && <blockquote className="research-reference-excerpt" tabIndex={0}>{source.excerpt}</blockquote>}
      {markdown && <label className="research-reference-insert"><input type="checkbox" checked={insert} disabled={busy}
        onChange={event => setInsert(event.target.checked)}/>{uiText("在正文末尾插入引用")}</label>}
      <div className="research-source-actions"><button type="submit" disabled={!selected || busy || (selection !== 'object' && !source)}>
        {busy ? uiText('正在保存…') : uiText('添加引用')}
      </button></div>
      {error && <div role="alert" className="research-source-error">{error}</div>}
      {status && <div role="status">{status}</div>}
    </form>
  </details>
}

export function SourceEditor({ sources = empty, onChange, onCite, nodes = empty, objectId, format }) {
  const [draft, setDraft] = useState(null)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState('')
  function edit(source) {
    setDraft(source ?? newSource(sources))
    setEditing(Boolean(source))
    setError('')
  }
  function save(event) {
    event.preventDefault()
    const { id, label, url, objectId, messageId, excerpt, reasoning, experimentReference, experimentSweep } = draft
    const page = draft.page === undefined || draft.page === '' ? undefined : Number(draft.page)
    if (!label.trim()) { setError(uiText('请输入来源名称。')); return }
    if (!editing && sources.some(source => source.id === id)) { setError(uiText('这个引用标识已使用。')); return }
    if (url?.trim() && !webUrl(url.trim())) { setError(uiText('来源网址须为完整的 HTTP 或 HTTPS 地址。')); return }
    if (page !== undefined && (!Number.isSafeInteger(page) || page < 1)) { setError(uiText('来源页码须为正整数。')); return }
    const source = { id, label: label.trim(), ...(url?.trim() && { url: url.trim() }),
      ...(objectId?.trim() && { objectId: objectId.trim() }), ...(messageId && { messageId }),
      ...(excerpt && { excerpt }), ...(reasoning && { reasoning }), ...(page !== undefined && { page }),
      ...(experimentReference && { experimentReference }), ...(experimentSweep && { experimentSweep }) }
    const recorded = sources.find(item => item.id === id)
    if (recorded?.accessedAt && recorded.url === source.url && recorded.excerpt === source.excerpt) source.accessedAt = recorded.accessedAt
    if (isRepositoryExcerpt({ id })) {
      if (recorded?.repositoryFile && recorded.excerpt === excerpt) {
        source.excerpt = excerpt
        source.repositoryFile = recorded.repositoryFile
      } else if (!recorded || recorded.repositoryFile !== undefined || recorded.excerpt !== excerpt || recorded.label !== source.label) {
        source.repositoryFile = null
      }
    }
    onChange(editing ? sources.map(item => item.id === id ? source : item) : [...sources, source])
    setDraft(null)
  }
  const change = key => event => {
    setDraft({ ...draft, [key]: event.target.value })
    setError('')
  }
  return <div className="research-source-editor">
    {sources.map(source => <div className="research-source-row" key={source.id}>
      <span><strong>{source.label}</strong><code>[@{source.id}]</code></span>
      <SymbolAction name="edit" size={15} label={uiText('编辑来源 ') + source.label} onClick={() => edit(source)}/>
      <SymbolAction name="trash" size={15} label={uiText('删除来源 ') + source.label} onClick={() => {
        const remaining = sources.filter(item => item.id !== source.id)
        onChange(/^sweep-run-[1-6]$/.test(source.id) ? remaining.map(({ experimentSweep, ...item }) => item) : remaining)
        if (draft?.id === source.id) setDraft(null)
      }}/>
    </div>)}
    {draft ? <form onSubmit={save} className="research-source-form">
      <label>{uiText("引用标识")}<input value={draft.id} onChange={change('id')} pattern={sourceIdPattern} maxLength={96} readOnly={editing} required/></label>
      <label>{uiText("来源名称")}<input value={draft.label} onChange={change('label')} maxLength={160} required autoFocus/></label>
      <label>{uiText("原文网址")}<input type="url" value={draft.url ?? ''} onChange={change('url')} maxLength={2048}/></label>
      {!draft.experimentReference && !draft.experimentSweep && <label>{uiText("关联对象 ID")}<input value={draft.objectId ?? ''} onChange={change('objectId')} pattern={sourceIdPattern} maxLength={96}/></label>}
      <label>{uiText("页码")}<input type="number" min="1" max={Number.MAX_SAFE_INTEGER} step="1" value={draft.page ?? ''} onChange={change('page')}/></label>
      <label>{uiText("原文摘录")}<textarea value={draft.excerpt ?? ''} onChange={change('excerpt')} rows={3} maxLength={excerptLimit}/></label>
      <label>{uiText("推导依据")}<textarea value={draft.reasoning ?? ''} onChange={change('reasoning')} rows={3} maxLength={excerptLimit}/></label>
      {error && <div role="alert" className="research-source-error">{error}</div>}
      <div className="research-source-actions"><button type="button" onClick={() => setDraft(null)}>{uiText("取消")}</button><button type="submit">{uiText("保存来源")}</button></div>
    </form> : <>
      {onCite && <EvidenceReferencePicker {...{ nodes, objectId, format, onCite }}/>}
      {sources.length < maxSourceReferences && <SymbolAction name="plus" size={15} label={uiText("添加来源")} onClick={() => edit()}/>}
    </>}
  </div>
}
