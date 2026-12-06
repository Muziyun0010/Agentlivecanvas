import { uiText, uiLocale } from './i18n.mjs'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Choice } from './Choice.jsx'
import { repositoryIRFiles, repositoryIRIndex } from './repository-ir.mjs'

import './repository-excerpt.css'
import { titleOf } from './ui-labels.mjs'

function locationLabel(anchor) {
  const { symbol, startLine } = anchor.location
  return uiText`${symbol} · 第 ${startLine} 行`
}

const anchorKeyFor = ({ location }) => `${location.startLine}:${location.symbol}`

export function RepositoryExcerpt({ file, focusLine, open }) {
  const lineList = useRef(null)
  useEffect(() => {
    const list = lineList.current
    const row = focusLine && list?.children[focusLine - 1]
    if (row) list.scrollTop = Math.max(0, row.offsetTop - list.clientHeight / 3)
  }, [file, focusLine])
  if (file.excerpt === undefined) return null
  const lines = file.excerpt.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/)
  if (lines.at(-1) === '') lines.pop()
  return <details className="pane-fold repository-excerpt" open={open || focusLine ? true : undefined}>
    <summary>{uiText("已记录摘录")}{file.excerptTruncated && uiText(' · 部分内容')}</summary>
    {lines.length ? <ol aria-label={uiText("文件摘录")} ref={lineList}>
      {lines.map((text, index) => <li key={index} value={index + 1} data-focus={index + 1 === focusLine}>
        <code>{text || ' '}</code>
      </li>)}
    </ol> : <p className="inspect-hint">{uiText("这次读取未保存完整文本行。")}</p>}
  </details>
}

export function RepositoryLocations({ world, onPick }) {
  const [sourceId, setSourceId] = useState('')
  const [fileKey, setFileKey] = useState('')
  const [anchorKey, setAnchorKey] = useState('')
  const options = useMemo(() => [...repositoryIRIndex(world.nodes).values()].flatMap(observation => {
    const files = repositoryIRFiles(observation).filter(file => file.location)
    return files.length ? [{ observation, files }] : []
  }), [world.nodes])
  if (!options.length) return null
  const chosen = options.find(({ observation }) => observation.node.id === sourceId) ?? options[0]
  const { observation, files } = chosen
  const file = files.find(item => item.key === fileKey) ?? (files.length === 1 ? files[0] : undefined)
  const anchor = file?.anchors.find(item => anchorKeyFor(item) === anchorKey)
  const outdatedAnchor = Boolean(anchorKey && !anchor)
  const location = anchor?.location ?? file?.location
  return <details className="pane-fold repository-location-picker">
    <summary>{uiText("从仓库摘录选择位置")}</summary>
    {options.length > 1 && <label>{uiText("仓库观察")}<Choice aria-label={uiText("仓库观察")} value={observation.node.id} onValueChange={id => {
      setSourceId(id)
      setFileKey('')
      setAnchorKey('')
    }}>
      {options.map(({ observation }) => <option key={observation.node.id} value={observation.node.id}>
        {titleOf(observation.node)}
      </option>)}
    </Choice></label>}
    <label>{uiText("文件")}<Choice aria-label={uiText("文件")} value={file?.key ?? ''} onValueChange={key => { setFileKey(key); setAnchorKey('') }}>
      {!file && <option value="">{uiText("选择已摘录的文件")}</option>}
      {files.map(item => <option key={item.key} value={item.key}>{item.path}</option>)}
    </Choice></label>
    {file && <>
      {(file.anchors.length > 0 || outdatedAnchor) && <label>{uiText("位置")}<Choice aria-label={uiText("位置")} value={anchorKey} onValueChange={setAnchorKey}>
        {outdatedAnchor && <option value={anchorKey} disabled>{uiText("摘录已更新，请重新选择")}</option>}
        <option value="">{uiText("文件级映射")}</option>
        {file.anchors.map(item => <option key={anchorKeyFor(item)} value={anchorKeyFor(item)}>{locationLabel(item)}</option>)}
      </Choice></label>}
      <p className="inspect-hint">{uiText("来源为本机工作树摘录")}{location?.observed?.at && ` · ${new Date(location.observed.at).toLocaleString(uiLocale)}`}</p>
      <RepositoryExcerpt file={file} focusLine={anchor?.location.startLine}/>
      <button type="button" className="pane-command" disabled={outdatedAnchor} onClick={() => onPick(location)}>{uiText("添加到 IR 草稿")}</button>
    </>}
  </details>
}
