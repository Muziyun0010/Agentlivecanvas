import { uiText, uiLocale } from './i18n.mjs'
import { useId, useMemo, useRef, useState } from 'react'
import { Choice } from './Choice.jsx'
import { sameIr, validateSemantic } from './project-semantics.mjs'

import './ir-editor.css'
import { titleOf } from './ui-labels.mjs'

export const irDirections = { input: uiText('输入'), output: uiText('输出'), bidirectional: uiText('双向') }
const initialIr = { version: '1' }
const listFields = ['interfaces', 'behaviors', 'dataFlows', 'invariants', 'acceptance', 'code', 'bindings']
const locationIdentity = new Set(['repository', 'revision', 'path', 'symbol', 'startLine', 'endLine'])
const maxJsonBytes = 2_000_000
const bindingLimit = 20
const bindingDetails = [
  ['signature', uiText('签名'), 1600], ['import', uiText('导入方式'), 600], ['conditions', uiText('调用条件'), 1600],
  ['configuration', uiText('配置'), 1600], ['caveats', uiText('限制和注意事项'), 1600],
]
const bindingContractFields = new Set(['ecosystem', 'package', 'repository', 'version', 'symbol', 'signature', 'import', 'conditions', 'configuration'])

function readIr(value) {
  return value === null ? null : validateSemantic({ ir: value }).ir
}

function withoutStaleAttribution(ir, baseline) {
  if (!ir?.code || !baseline?.code) return ir
  return { ...ir, code: ir.code.map(location => {
    const observed = location.observed
    if (!observed) return location
    const previous = baseline.code.filter(item => item.observed?.observationId === observed.observationId &&
      item.observed?.sourceId === observed.sourceId && item.observed?.at === observed.at)
    if (!previous.length || previous.some(item => [...locationIdentity].every(field => item[field] === location[field]))) return location
    const manual = { ...location }
    delete manual.observed
    return manual
  }) }
}

function makeDraft(ir, nextId) {
  if (!ir) return null
  const draft = { ...ir }
  for (const field of listFields) {
    if (ir[field]) draft[field] = ir[field].map(value => ({ key: nextId(), value }))
  }
  const ids = new Map([...(draft.interfaces ?? []), ...(draft.behaviors ?? [])].map(row => [row.value.id, row.key]))
  if (draft.dataFlows) draft.dataFlows = draft.dataFlows.map(row => ({ ...row,
    value: { ...row.value, from: ids.get(row.value.from), to: ids.get(row.value.to) },
  }))
  return draft
}

function removeBlank(object, fields) {
  const next = { ...object }
  for (const field of fields) {
    if (typeof next[field] === 'string' && !next[field].trim()) delete next[field]
  }
  return next
}

function plainDraft(draft) {
  if (!draft) return null
  const ir = removeBlank(draft, ['boundary'])
  for (const field of listFields) {
    if (draft[field]) ir[field] = draft[field].map(row => row.value)
  }
  const ids = new Map([...(draft.interfaces ?? []), ...(draft.behaviors ?? [])].map(row => [row.key, row.value.id]))
  if (ir.interfaces) ir.interfaces = ir.interfaces.map(item => removeBlank(item, ['details']))
  if (ir.dataFlows) ir.dataFlows = ir.dataFlows.map(item => ({ ...item, from: ids.get(item.from) ?? '', to: ids.get(item.to) ?? '' }))
  if (ir.code) ir.code = ir.code.map(item => {
    const location = removeBlank(item, ['symbol', 'startLine', 'endLine'])
    for (const line of ['startLine', 'endLine']) {
      if (typeof location[line] === 'string' && /^\d+$/.test(location[line].trim())) location[line] = Number(location[line])
    }
    return location
  })
  if (ir.bindings) ir.bindings = ir.bindings.map(item => {
    const binding = removeBlank(item, [...bindingDetails.map(([key]) => key), 'provenance'])
    if (binding.evidence) {
      const evidence = removeBlank(binding.evidence, ['url', 'objectId', 'sourceId'])
      if (Object.keys(evidence).length) binding.evidence = evidence
      else delete binding.evidence
    }
    return binding
  })
  return ir
}

function Field({ label, value, onChange, multiline, ...props }) {
  const Control = multiline ? 'textarea' : 'input'
  return <label>{label}<Control {...props} value={value ?? ''} onChange={event => onChange(event.target.value)}/></label>
}

function SelectField({ label, value, options, onChange }) {
  return <label>{label}<Choice aria-label={label} value={value ?? ''} onValueChange={onChange}>
    {options.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
  </Choice></label>
}

function ListSection({ title, rows = [], addLabel, onAdd, limit = 40, children }) {
  return <details className="pane-fold ir-edit-section">
    <summary>{title}{rows.length ? ` · ${rows.length}` : ''}</summary>
    <div className="ir-edit-list">{children}</div>
    <button type="button" className="inspect-text-action" disabled={rows.length >= limit} onClick={onAdd}>{addLabel}</button>
  </details>
}

function RemoveRow({ label = uiText('移除'), onClick }) {
  return <button type="button" className="inspect-text-action ir-remove-row" onClick={onClick}>{label}</button>
}

function ObservedDependencyPicker({ observations, onPick }) {
  const [observationId, setObservationId] = useState('')
  const [dependencyIndex, setDependencyIndex] = useState('')
  const observation = observations.find(item => item.id === observationId) ?? (observations.length === 1 ? observations[0] : null)
  const repository = observation?.semantic.repository
  const item = dependencyIndex === '' ? null : repository?.dependencies[Number(dependencyIndex)]
  if (!observations.length) return null
  return <details className="pane-fold ir-binding-picker">
    <summary>{uiText("从仓库依赖添加")}</summary>
    <div className="ir-edit-list">
      <SelectField label={uiText("仓库观察")} value={observation?.id} options={[
        ['', uiText('选择仓库')], ...observations.map(node => [node.id, `${titleOf(node)} · ${node.semantic.repository.path}`]),
      ]} onChange={id => { setObservationId(id); setDependencyIndex('') }}/>
      {repository && <SelectField label={uiText("已观察依赖")} value={dependencyIndex} options={[
        ['', uiText('选择依赖')], ...repository.dependencies.map((dependency, index) => [String(index),
          `${dependency.ecosystem ?? 'npm'} · ${dependency.name}${dependency.installed ? uiText` · 安装 ${dependency.installed.version}`
            : dependency.locked ? uiText` · 锁定 ${dependency.locked.version}` : ''}`]),
      ]} onChange={setDependencyIndex}/>}
      {item && <button type="button" className="inspect-text-action" onClick={() => onPick({
        ecosystem: item.ecosystem ?? 'npm', package: item.name, repository: repository.path,
        version: item.installed?.version ?? item.locked?.version ?? '', symbol: '', verification: 'unverified',
      })}>{uiText("用此依赖建立绑定")}</button>}
    </div>
  </details>
}

function SdkBindingRow({ item, nodes, evidenceOptions, change, remove }) {
  const evidence = item.evidence ?? {}
  const reference = nodes.get(evidence.objectId)
  const evidenceNode = reference?.sourceId ? nodes.get(reference.sourceId) : reference
  const sources = evidenceNode?.sources ?? []
  const sourceOptions = [['', uiText('引用整个对象')], ...sources.map(source => [source.id, source.label ?? source.id])]
  if (evidence.sourceId && !sources.some(source => source.id === evidence.sourceId)) {
    sourceOptions.push([evidence.sourceId, uiText`已移除来源 · ${evidence.sourceId}`])
  }
  function changeEvidence(field, value) {
    const next = { ...evidence, [field]: value }
    if (field === 'objectId' && value !== evidence.objectId) delete next.sourceId
    change('evidence', next)
  }
  return <div className="ir-edit-row">
    <div className="ir-edit-inline">
      <SelectField label={uiText("包生态")} options={[[ 'npm', 'npm' ], [ 'nuget', 'NuGet' ]]}
        value={item.ecosystem} onChange={value => change('ecosystem', value)}/>
      <Field label={uiText("包名")} value={item.package} onChange={value => change('package', value)} maxLength={160} spellCheck={false}/>
    </div>
    <Field label={uiText("仓库")} value={item.repository} onChange={value => change('repository', value)} maxLength={1024}/>
    <div className="ir-edit-inline">
      <Field label={uiText("版本或范围")} value={item.version} onChange={value => change('version', value)} maxLength={120} spellCheck={false}/>
      <Field label={uiText("符号")} value={item.symbol} onChange={value => change('symbol', value)} maxLength={240} spellCheck={false}/>
    </div>
    <details className="pane-fold ir-binding-contract">
      <summary>{uiText("调用契约")}</summary>
      <div className="ir-edit-list">{bindingDetails.map(([key, label, limit]) => <Field key={key} label={label}
        multiline rows={2} value={item[key]} onChange={value => change(key, value)} maxLength={limit}/>)}</div>
    </details>
    <details className="pane-fold ir-binding-contract">
      <summary>{uiText("核验与证据 · ")}{item.verification === 'verified' ? uiText('已核验') : uiText('待核验')}</summary>
      <div className="ir-edit-list">
        <Field label={uiText("核验依据")} multiline rows={2} value={item.provenance} onChange={value => change('provenance', value)} maxLength={600}/>
        <Field label={uiText("证据网址")} type="url" value={evidence.url} onChange={value => changeEvidence('url', value)} maxLength={2048}/>
        <Field label={uiText("证据对象 ID")} list={evidenceOptions} value={evidence.objectId} onChange={value => changeEvidence('objectId', value)}
          maxLength={96} spellCheck={false}/>
        {evidence.objectId && <SelectField label={uiText("对象内来源")} value={evidence.sourceId} options={sourceOptions}
          onChange={value => changeEvidence('sourceId', value)}/>}
        <SelectField label={uiText("核验状态")} options={[[ 'unverified', uiText('待核验') ], [ 'verified', uiText('已核验') ]]}
          value={item.verification ?? 'unverified'} onChange={value => change('verification', value)}/>
      </div>
    </details>
    <RemoveRow onClick={remove}/>
  </div>
}

function SdkBindings({ rows, nodes, entries, add, change, remove }) {
  const evidenceOptions = useId()
  const observations = entries.filter(node => node.semantic?.repository?.dependencies.length && node.semantic.status !== 'rejected')
  return <ListSection title={uiText("SDK 绑定")} rows={rows} limit={bindingLimit} addLabel={uiText("手动添加 SDK 绑定")}
    onAdd={() => add({ ecosystem: 'npm', package: '', repository: '', version: '', symbol: '', verification: 'unverified' })}>
    {(rows?.length ?? 0) < bindingLimit && <ObservedDependencyPicker {...{ observations }} onPick={add}/>}
    {rows?.length > 0 && <datalist id={evidenceOptions}>
      {entries.filter(node => node.kind === 'evidence' || node.sources?.length).map(node => <option key={node.id} value={node.id}>{titleOf(node)}</option>)}
    </datalist>}
    {rows?.map(({ key, value: item }) => <SdkBindingRow key={key} {...{ item, nodes, evidenceOptions }}
      change={(name, value) => change(key, name, value)} remove={() => remove(key)}/>)}
  </ListSection>
}

function IrFields({ value, update, addRow, world, renderLocationPicker }) {
  const nodes = useMemo(() => new Map(world.nodes.map(node => [node.id, node])), [world.nodes])
  const entries = useMemo(() => world.nodes.filter(node => !node.sourceId), [world.nodes])
  function changeField(field, entry) { update(ir => ({ ...ir, [field]: entry })) }
  function changeItem(field, key, write) {
    update(ir => ({ ...ir, [field]: ir[field].map(row => row.key === key ? { ...row, value: write(row.value) } : row) }))
  }
  function changeItemField(field, key, fieldName, value) {
    changeItem(field, key, item => {
      const next = { ...item, [fieldName]: value }
      if (field === 'code' && locationIdentity.has(fieldName) && String(item[fieldName] ?? '') !== String(value)) delete next.observed
      if (field === 'bindings' && bindingContractFields.has(fieldName) && item[fieldName] !== value && item.verification === 'verified') {
        next.verification = 'unverified'
      }
      return next
    })
  }
  function remove(field, key, endpoint = false) {
    update(ir => ({ ...ir, [field]: ir[field].filter(row => row.key !== key),
      ...(endpoint && ir.dataFlows && { dataFlows: ir.dataFlows.filter(flow => flow.value.from !== key && flow.value.to !== key) }),
    }))
  }
  const endpoints = [['', uiText('选择端点')], ...['interfaces', 'behaviors'].flatMap(field => (value[field] ?? []).map(({ key, value: item }) =>
    [key, `${item.id || uiText('未命名')} · ${field === 'interfaces' ? uiText('接口') : uiText('行为')}`]))]

  function endpointRow(field, { key, value: item }) {
    const isInterface = field === 'interfaces'
    const affected = value.dataFlows?.filter(flow => flow.value.from === key || flow.value.to === key).length ?? 0
    const change = (name, next) => changeItemField(field, key, name, next)
    return <div className="ir-edit-row" key={key}>
      <Field label={uiText("端点 ID")} value={item.id} onChange={value => change('id', value)} maxLength={64} spellCheck={false}/>
      {isInterface ? <>
        <SelectField label={uiText("方向")} value={item.direction} options={Object.entries(irDirections)} onChange={value => change('direction', value)}/>
        <Field label={uiText("类型")} value={item.type} onChange={value => change('type', value)} maxLength={240}/>
        <Field label={uiText("说明")} multiline rows={2} value={item.details} onChange={value => change('details', value)} maxLength={1600}/>
      </> : <>
        <Field label={uiText("触发条件")} multiline rows={2} value={item.when} onChange={value => change('when', value)} maxLength={1600}/>
        <Field label={uiText("行为结果")} multiline rows={2} value={item.effect} onChange={value => change('effect', value)} maxLength={1600}/>
      </>}
      <RemoveRow label={affected ? uiText`移除端点及 ${affected} 条关联数据流` : uiText('移除')} onClick={() => remove(field, key, true)}/>
    </div>
  }

  return <>
    <Field label={uiText("IR 版本")} value={value.version} onChange={entry => changeField('version', entry)} maxLength={160} autoFocus/>
    <Field label={uiText("边界")} multiline rows={2} value={value.boundary} onChange={entry => changeField('boundary', entry)} maxLength={1600}/>
    <ListSection title={uiText("接口")} rows={value.interfaces} addLabel={uiText("添加接口")} onAdd={() => addRow('interfaces', { id: '', direction: 'input', type: '' })}>
      {value.interfaces?.map(row => endpointRow('interfaces', row))}
    </ListSection>
    <ListSection title={uiText("行为")} rows={value.behaviors} addLabel={uiText("添加行为")} onAdd={() => addRow('behaviors', { id: '', when: '', effect: '' })}>
      {value.behaviors?.map(row => endpointRow('behaviors', row))}
    </ListSection>
    <ListSection title={uiText("数据流")} rows={value.dataFlows} addLabel={uiText("添加数据流")} limit={80}
      onAdd={() => addRow('dataFlows', { from: '', to: '', data: '' })}>
      {value.dataFlows?.map(({ key, value: item }) => <div key={key} className="ir-edit-row">
        <div className="ir-edit-inline">
          <SelectField label={uiText("从")} options={endpoints} value={item.from} onChange={entry => changeItemField('dataFlows', key, 'from', entry)}/>
          <SelectField label={uiText("到")} options={endpoints} value={item.to} onChange={entry => changeItemField('dataFlows', key, 'to', entry)}/>
        </div>
        <Field label={uiText("流经数据")} multiline rows={2} value={item.data} onChange={entry => changeItemField('dataFlows', key, 'data', entry)} maxLength={1600}/>
        <RemoveRow onClick={() => remove('dataFlows', key)}/>
      </div>)}
    </ListSection>
    {[['invariants', uiText('不变量')], ['acceptance', uiText('验收条件')]].map(([field, title]) => <ListSection key={field} title={title}
      rows={value[field]} addLabel={uiText`添加${title}`} onAdd={() => addRow(field, '')}>
      {value[field]?.map(({ key, value: item }) => <div className="ir-edit-row" key={key}>
        <Field label={title} multiline rows={2} value={item} onChange={entry => changeItem(field, key, () => entry)} maxLength={1600}/>
        <RemoveRow onClick={() => remove(field, key)}/>
      </div>)}
    </ListSection>)}
    <ListSection title={uiText("来源映射")} rows={value.code} addLabel={uiText("手动添加来源")} onAdd={() => addRow('code', { repository: '', revision: '', path: '' })}>
      {(value.code?.length ?? 0) < 40 && renderLocationPicker?.({ world, onPick: location => addRow('code', location) })}
      {value.code?.map(({ key, value: item }) => {
        const change = (field, next) => changeItemField('code', key, field, next)
        return <div className="ir-edit-row" key={key}>
          <SelectField label={uiText("来源类型")} options={[[ 'code', uiText('代码') ], [ 'document', uiText('文档') ]]}
            value={item.kind ?? 'code'} onChange={value => change('kind', value)}/>
          <Field label={uiText("仓库")} value={item.repository} onChange={value => change('repository', value)} maxLength={1024}/>
          <Field label={uiText("版本")} value={item.revision} onChange={value => change('revision', value)} maxLength={160}/>
          <Field label={uiText("文件相对路径")} value={item.path} onChange={value => change('path', value)} maxLength={1024} spellCheck={false}/>
          <Field label={uiText("符号或章节")} value={item.symbol} onChange={value => change('symbol', value)} maxLength={240}/>
          <div className="ir-edit-inline">
            <Field label={uiText("起始行")} value={item.startLine} onChange={value => change('startLine', value)} inputMode="numeric"/>
            <Field label={uiText("结束行")} value={item.endLine} onChange={value => change('endLine', value)} inputMode="numeric"/>
          </div>
          {item.observed && <small>{uiText("已关联仓库观察 · ")}{new Date(item.observed.at).toLocaleString(uiLocale)}</small>}
          <RemoveRow onClick={() => remove('code', key)}/>
        </div>
      })}
    </ListSection>
    <SdkBindings rows={value.bindings} {...{ nodes, entries }} add={item => addRow('bindings', item)}
      change={(key, field, entry) => changeItemField('bindings', key, field, entry)} remove={key => remove('bindings', key)}/>
  </>
}

export function IrEditor({ value, available, summary, world, onSave, renderLocationPicker }) {
  const [edit, setEdit] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const nextKey = useRef(0)
  const busy = useRef(false)
  const fileInput = useRef(null)
  const rowKey = () => String(++nextKey.current)
  const outdated = edit && !sameIr(edit.baseline, value)

  function begin() {
    setEdit({ baseline: value ?? null, mode: 'form', form: makeDraft(value ?? initialIr, rowKey) })
    setError('')
  }

  function update(write) {
    setEdit(previous => ({ ...previous, form: write(previous.form) }))
    setError('')
  }

  function addRow(field, entry) {
    const key = rowKey()
    const limit = field === 'dataFlows' ? 80 : field === 'bindings' ? bindingLimit : 40
    update(ir => (ir[field]?.length ?? 0) < limit ? { ...ir, [field]: [...(ir[field] ?? []), { key, value: entry }] } : ir)
  }

  function candidate() {
    const ir = edit.mode === 'json' ? readIr(JSON.parse(edit.json)) : readIr(plainDraft(edit.form))
    return withoutStaleAttribution(ir, edit.baseline)
  }

  function report(issue) {
    setError(issue instanceof SyntaxError ? uiText('请输入有效的 JSON。') : issue.message)
  }

  function changeMode() {
    try {
      if (edit.mode === 'form') setEdit({ baseline: edit.baseline, mode: 'json', json: JSON.stringify(plainDraft(edit.form), null, 2) })
      else setEdit({ baseline: edit.baseline, mode: 'form', form: makeDraft(candidate(), rowKey) })
      setError('')
    } catch (issue) { report(issue) }
  }

  async function importJson(event) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    if (file.size > maxJsonBytes) { setError(uiText('IR JSON 文件须小于或等于 2 MB。')); return }
    try {
      const json = (await file.text()).replace(/^\uFEFF/, '')
      setEdit(previous => previous === edit ? { ...previous, json } : previous)
      try { readIr(JSON.parse(json)); setError('') }
      catch (issue) { report(issue) }
    } catch (issue) { report(issue) }
  }

  function exportJson() {
    try {
      const json = edit.mode === 'json' ? edit.json : JSON.stringify(plainDraft(edit.form), null, 2)
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
      const link = Object.assign(document.createElement('a'), { href: url, download: 'project-ir.json' })
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setError('')
    } catch (issue) { report(issue) }
  }

  async function save(event) {
    event.preventDefault()
    if (outdated || busy.current) return
    busy.current = true
    setSaving(true)
    try {
      const next = candidate()
      if (!sameIr(edit.baseline, next)) await onSave(next, edit.baseline)
      setEdit(null)
      setError('')
    } catch (issue) { report(issue) }
    finally { busy.current = false; setSaving(false) }
  }

  if (!edit) return <>
    {summary}
    {available && <button type="button" className="inspect-text-action" data-board-control onClick={begin}>
      {value ? uiText('编辑结构化 IR') : uiText('添加结构化 IR')}
    </button>}
  </>

  return <form className="ir-edit" data-board-control onSubmit={save} onPointerDown={event => event.stopPropagation()}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || saving) return
      event.stopPropagation()
      setEdit(null)
    }}>
    <fieldset disabled={saving} aria-label={uiText("结构化 IR 草稿")}>
      <div className="ir-edit-actions">
        <button type="button" className="inspect-text-action" onClick={changeMode}>{edit.mode === 'form' ? uiText('高级 JSON') : uiText('返回表单')}</button>
        <button type="button" className="inspect-text-action" title={uiText("导出为 JSON 文件")} onClick={exportJson}>{uiText("导出草稿")}</button>
        {edit.mode === 'json' && <>
          <button type="button" className="inspect-text-action" onClick={() => fileInput.current?.click()}>{uiText("导入 JSON")}</button>
          <input type="file" hidden ref={fileInput} accept="application/json,.json" onChange={importJson}/>
        </>}
      </div>
      {edit.mode === 'json' ? <Field label={uiText("结构化 IR JSON")} multiline rows={10} autoFocus spellCheck={false} value={edit.json} onChange={json => {
        setEdit({ ...edit, json }); setError('')
      }}/> : edit.form ? <IrFields value={edit.form} {...{ update, addRow, world, renderLocationPicker }}/>
        : <div className="ir-edit-actions"><span>{uiText("保存后会移除结构化 IR。")}</span>
          <button type="button" className="inspect-text-action" onClick={() => update(() => makeDraft(initialIr, rowKey))}>{uiText("新建 IR")}</button>
        </div>}
    </fieldset>
    {outdated && <p className="semantic-error" role="alert">{uiText("IR 已在其他位置更新。可导出当前草稿，再关闭并重新编辑。")}</p>}
    {error && <p className="semantic-error" role="alert">{error}</p>}
    <div className="ir-edit-actions">
      <button type="submit" className="inspect-text-action" disabled={saving || outdated}>{saving ? uiText('正在保存…') : uiText('保存 IR')}</button>
      <button type="button" className="inspect-text-action" disabled={saving} onClick={() => setEdit(null)}>{uiText("取消")}</button>
      {edit.mode === 'form' && edit.form && edit.baseline && <button type="button" className="inspect-text-action ir-remove-row"
        disabled={saving} onClick={() => update(() => null)}>{uiText("移除整个 IR")}</button>}
    </div>
  </form>
}
