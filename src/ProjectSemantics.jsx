import { uiText, uiLocale } from './i18n.mjs'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Choice } from './Choice.jsx'
import { IrEditor, irDirections } from './IrEditor.jsx'

import { questionAssessment, semanticFreshness, semanticImpact, semanticLinks, validateSemantic } from './project-semantics.mjs'
import { sdkBindingStatuses } from './repository-sdk.mjs'
import { webUrl } from './research-markdown.mjs'
import { ExperimentRevalidation } from './Experiment.jsx'
import { QuestionSweepRevalidation } from './ExperimentSweep.jsx'
import { questionExperimentRuns } from './experiment-workflow.mjs'
import { sweepEvidenceSources } from './experiment-sweep.mjs'
import { ResearchContent } from './ResearchContent.jsx'
import { researchBody } from './source-evidence.mjs'
import './project-semantics.css'
import { titleOf, artifactLifecycles, semanticBasisChangeLabels, semanticFreshnessLabels, semanticRelationLabels, semanticStatuses, temporalClasses } from './ui-labels.mjs'

const localTime = value => value ? new Date(value).toLocaleString(uiLocale, { hour12: false }) : '—'

function localDateField(value) {
  if (!value) return ''
  const date = new Date(value)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

export function RelationMeaning({ value, onChange, disabled, ariaLabel }) {
  return <label className="inspect-value-line">{uiText("关系语义")}<Choice value={value ?? ''} disabled={disabled} aria-label={ariaLabel ?? uiText('关系语义')} onValueChange={value => onChange(value || null)}>
      <option value="">{uiText("普通连接")}</option>
      {Object.entries(semanticRelationLabels).map(([meaning, label]) => <option key={meaning} value={meaning}>{label}</option>)}
    </Choice>
  </label>
}

function SweepEvidenceBreakdown({ node, nodes, locate }) {
  const [open, setOpen] = useState(false)
  const sources = sweepEvidenceSources(node)
  if (!sources) return null
  return <details className="pane-fold semantic-experiments" onToggle={event => {
    if (event.target === event.currentTarget) setOpen(event.currentTarget.open)
  }}>
    <summary>{uiText("查看扫描条件与 ")}{sources.length - 1}{uiText(" 轮存档")}</summary>
    {open && <ResearchContent text={researchBody(node.text)} format={node.format} sources={sources}
      hasObject={id => nodes.has(id)} onLocate={locate}/>}
  </details>
}

function SemanticLinkList({ title, entries, nodes, locate, showSweep }) {
  if (!entries.length) return null
  return <div className="semantic-link-list">
    <h4>{title}</h4>
    <ul>{entries.map(({ relationId, id, meaning, distance, targetId }) => <li key={relationId + '-' + id}>
      <button type="button" className="inspect-item" onClick={() => locate(id)}>
        <span className="inspect-item-text">
          <strong>{titleOf(nodes.get(id))}</strong>
          <small>{targetId ? `${semanticRelationLabels[meaning]} · ${titleOf(nodes.get(targetId))}`
            : `${semanticRelationLabels[meaning]}${distance > 1 ? uiText` · ${distance} 层` : ''}`}</small>
        </span>
      </button>
      {showSweep && <SweepEvidenceBreakdown node={nodes.get(id)} {...{ nodes, locate }}/>}
    </li>)}</ul>
  </div>
}

const sdkStates = {
  current: uiText('观察版本匹配'), changed: uiText('版本超出核验范围'), unknown: uiText('待复核'), unverified: uiText('待核验'),
}
const sdkReasons = {
  'missing-version': uiText('尚无安装或锁定版本证据。'),
  'missing-evidence': uiText('原核验证据已缺失或失效。'),
  'repository-ambiguous': uiText('有同名仓库，请填写完整仓库路径。'),
  'unsupported-version': uiText('版本或范围格式无法比较。'),
  'conflicting-observations': uiText('最新仓库观察中有互相冲突的版本。'),
}

export function QuestionExperimentRuns({ runs, nodes, locate, onSaveEvidence, sweepFocus }) {
  const [selectedId, setSelectedId] = useState(sweepFocus?.evidenceId ?? '')
  const details = useRef(null)
  useLayoutEffect(() => {
    if (sweepFocus && details.current) {
      details.current.open = true
      setSelectedId(sweepFocus.evidenceId)
    }
  }, [sweepFocus])
  if (!runs.length) return null
  const basis = runs.find(item => item.evidenceId === selectedId) ?? runs.find(item => item.definition || item.sweep) ?? runs[0]
  const question = { id: basis.questionId, title: titleOf(nodes.get(basis.questionId)) }
  const model = nodes.get(basis.experimentId)
  const recordedAt = run => run.archive?.recordedAt ?? run.sweep.recordedAt
  return <details ref={details} open={sweepFocus ? true : undefined}
    className="pane-fold semantic-experiments" data-sweep-focus={sweepFocus ? '' : undefined}>
    <summary>{uiText("关联实验记录 · ")}{runs.length}</summary>
    <div className="semantic-experiment-detail">
      {sweepFocus && !runs.some(run => run.evidenceId === sweepFocus.evidenceId) &&
        <p className="inspect-hint">{uiText("原扫描已无法在当前问题的证据中找到。")}</p>}
      {runs.length > 1 ? <label className="semantic-experiment-selector">{uiText("原实验证据")}<Choice aria-label={uiText("原实验证据")} value={basis.evidenceId} onValueChange={setSelectedId}>
          {runs.map(run => <option key={run.evidenceId} value={run.evidenceId}>
            {run.title} · {localTime(recordedAt(run))}
          </option>)}
        </Choice>
      </label> : <strong>{basis.title}</strong>}
      {(runs.length === 1 || model) && <small className="semantic-experiment-context">
        {runs.length === 1 && <time dateTime={recordedAt(basis)}>{localTime(recordedAt(basis))}</time>}
        {model && ((runs.length === 1 ? ' · ' : '') + titleOf(model))}
      </small>}
      {basis.questionLinks.length > 0 && <ul className="semantic-experiment-links">{basis.questionLinks.map(({ targetId, meaning, title }) => <li key={`${targetId}:${meaning}`}>
        {semanticRelationLabels[meaning]} · {targetId === question.id ? uiText('此问题') : title}
      </li>)}</ul>}
      {locate && <div className="pane-actions">
        <button type="button" className="pane-command" onClick={() => locate(basis.evidenceId)}>{uiText("定位原记录")}</button>
        {model && <button type="button" className="pane-command" onClick={() => locate(model.id)}>{uiText("定位实验")}</button>}
      </div>}
      {basis.sweep ? <QuestionSweepRevalidation key={basis.evidenceId} {...{ basis, nodes, question, onSaveEvidence, locate }}/>
        : <ExperimentRevalidation key={basis.evidenceId} {...{ basis, question, onSaveEvidence }} onLocate={locate}/>}
    </div>
  </details>
}

function SdkBindingEvidence({ evidence, locate, nodes }) {
  if (!evidence) return null
  const url = webUrl(evidence.url)
  const reference = nodes.get(evidence.objectId)
  const evidenceNode = reference?.sourceId ? nodes.get(reference.sourceId) : reference
  const source = evidenceNode?.sources?.find(item => item.id === evidence.sourceId)
  return <div className="semantic-sdk-evidence">
    {url && <a href={url} target="_blank" rel="noopener noreferrer" className="research-link">{uiText("打开核验网页")}</a>}
    {evidence.objectId && (evidenceNode && locate ? <button type="button" className="inspect-text-action" onClick={() => locate(evidenceNode.id)}>{uiText("定位证据 · ")}{titleOf(evidenceNode)}
    </button> : <span>{evidenceNode ? titleOf(evidenceNode) : uiText`证据对象已移除 · ${evidence.objectId}`}</span>)}
    {evidence.sourceId && <div>{source?.label ?? uiText`来源已移除 · ${evidence.sourceId}`}</div>}
    {source?.excerpt && <details className="pane-fold"><summary>{uiText("查看摘录")}</summary><blockquote>{source.excerpt}</blockquote></details>}
  </div>
}

function IrSdkBindings({ bindings, statuses, nodes, locate }) {
  if (!bindings?.length) return null
  return <details className="pane-fold semantic-sdk-bindings">
    <summary>{uiText("SDK 绑定（")}{bindings.length}）</summary>
    {bindings.map((binding, index) => {
      const { state, basis, observedVersion, lockedVersion, reason, observationId } = statuses[index]
      const ecosystem = binding.ecosystem === 'nuget' ? 'NuGet' : 'npm'
      const differentLock = lockedVersion && lockedVersion !== observedVersion
      const observationExists = nodes.has(observationId)
      return <details className="pane-fold semantic-sdk-binding" key={index}>
        <summary><code>{binding.package}</code> · {binding.symbol} <small data-sdk-state={state}>{sdkStates[state]}</small></summary>
        <dl>
          <div><dt>{uiText("核验版本")}</dt><dd>{ecosystem} · {binding.version}</dd></div>
          <div><dt>{uiText("使用仓库")}</dt><dd>{binding.repository}</dd></div>
          {observedVersion && <div><dt>{basis === 'installed' ? uiText('观察到的安装版本') : uiText('观察到的锁定版本')}</dt><dd>{observedVersion}
            {differentLock && uiText` · 锁定 ${lockedVersion}`}</dd></div>}
          {[['signature', uiText('调用签名')], ['import', uiText('导入方式')], ['conditions', uiText('使用条件')], ['configuration', uiText('配置')],
            ['caveats', uiText('限制和注意事项')], ['provenance', uiText('核验依据')]].map(([key, label]) => binding[key] &&
            <div key={key}><dt>{label}</dt><dd>{key === 'signature' || key === 'import' ? <code>{binding[key]}</code> : binding[key]}</dd></div>)}
        </dl>
        {sdkReasons[reason] && <p className="inspect-hint">{sdkReasons[reason]}</p>}
        {observationExists && locate && <button type="button" className="inspect-text-action" onClick={() => locate(observationId)}>{uiText("定位仓库观察")}</button>}
        <SdkBindingEvidence evidence={binding.evidence} {...{ nodes, locate }}/>
      </details>
    })}
  </details>
}

function IrView({ ir, nodes, locate, bindingStatuses }) {
  return <div className="semantic-ir">
    <div className="inspect-value-line"><span>{uiText("IR 版本")}</span><code>{ir.version}</code></div>
    {ir.boundary && <div className="inspect-value-line"><span>{uiText("边界")}</span><span>{ir.boundary}</span></div>}
    {ir.interfaces?.length > 0 && <details><summary>{uiText("接口（")}{ir.interfaces.length}）</summary>
      <ul>{ir.interfaces.map(({ id, direction, type, details }) => <li key={id}>
        <code>{id}</code> · {irDirections[direction]} · {type}{details && <div>{details}</div>}
      </li>)}</ul>
    </details>}
    {ir.behaviors?.length > 0 && <details><summary>{uiText("行为（")}{ir.behaviors.length}）</summary>
      <dl>{ir.behaviors.map(({ id, when, effect }) => <div key={id}>
        <dt><code>{id}</code> · {when}</dt><dd>{effect}</dd>
      </div>)}</dl>
    </details>}
    {ir.dataFlows?.length > 0 && <details><summary>{uiText("数据流（")}{ir.dataFlows.length}）</summary>
      <dl>{ir.dataFlows.map(({ from, to, data }, index) => <div key={index}>
        <dt><code>{from} → {to}</code></dt><dd>{data}</dd>
      </div>)}</dl>
    </details>}
    {ir.code?.length > 0 && <details><summary>{uiText("来源映射（")}{ir.code.length}）</summary>
      <dl>{ir.code.map(({ repository, revision, path, symbol, startLine, endLine, kind, observed }, index) => <div key={index}>
        <dt>{kind === 'document' ? uiText('文档') : uiText('代码')} · <code>{path}{startLine ? `:${startLine}${endLine ? `–${endLine}` : ''}` : ''}</code></dt>
        <dd>{repository} · {revision}{symbol ? ` · ${symbol}` : ''}
          {observed && <div className="semantic-observation">
            {locate && nodes.has(observed.observationId) ? <button type="button" className="inspect-text-action"
              onClick={() => locate(observed.observationId)}>{uiText("定位仓库观察")}</button> : <span>{uiText("仓库观察")}</span>}
            <time dateTime={observed.at}>{localTime(observed.at)}</time>
          </div>}
        </dd>
      </div>)}</dl>
    </details>}
    {[['invariants', uiText('不变量')], ['acceptance', uiText('验收条件')]].map(([key, label]) => ir[key]?.length > 0 &&
      <details key={key}><summary>{label}（{ir[key].length}）</summary>
        <ul>{ir[key].map((item, index) => <li key={index}>{item}</li>)}</ul>
      </details>)}
    <IrSdkBindings bindings={ir.bindings} statuses={bindingStatuses} {...{ nodes, locate }}/>
  </div>
}

export function ProjectSemantics({ world, node, locate, onChange, onSaveIr, onReviewQuestion, onSaveQuestionRerun, renderIrLocationPicker, sweepFocus }) {
  const [error, setError] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const review = world.questionReviews?.find(row => row.id === node.id)
  const verificationReview = world.verificationReviews?.find(row => row.id === node.id)
  const { nodes, links, impact, question } = useMemo(() => ({
    nodes: new Map(world.nodes.map(item => [item.id, item])),
    links: semanticLinks(world, node.id), impact: semanticImpact(world, [node.id]),
    question: node.kind === 'question' ? questionAssessment(world, node.id) : null,
  }), [world, node.id, node.kind])
  const questionRuns = useMemo(() => node.kind === 'question' ? questionExperimentRuns(world, node.id, { includeSweeps: true }) : [], [world, node.id, node.kind])
  const { observedAt, checkedAt, expiresAt, revalidateWhen, verification, ir, confidence } = node.semantic ?? {}
  const bindings = ir?.bindings
  const bindingStatuses = useMemo(() => sdkBindingStatuses(world.nodes, bindings), [world.nodes, bindings])
  const freshness = semanticFreshness(node, Date.now(), verificationReview)

  function set(key, value) {
    const next = { ...node.semantic }
    if (value === node.semantic?.[key] || ((value === null || value === '') && node.semantic?.[key] === undefined)) return
    if (value === null || value === '') delete next[key]
    else next[key] = value
    try {
      onChange(Object.keys(next).length ? validateSemantic(next) : null)
      setError('')
    } catch (issue) {
      setError(issue.message)
    }
  }

  async function settleReview(action) {
    setError('')
    setReviewing(true)
    try { await onReviewQuestion({ id: review.id, revision: review.revision, action }) }
    catch (issue) { setError(issue.message) }
    finally { setReviewing(false) }
  }

  const evidenceTypes = new Set(['candidate', 'supports', 'contradicts'])
  const upstream = links.upstream.filter(link => !question || !evidenceTypes.has(link.meaning))
    .map(link => ({ ...link, id: link.sourceId, targetId: undefined }))
  const summary = ir && <IrView {...{ ir, locate, nodes, bindingStatuses }}/>
  const reviewedLinks = review && question ? [...question.support, ...question.counterevidence] : []
  return <div className="semantic-editor">
    {review && <div className="semantic-link-list">
      <h4>{uiText("问题待复核 · r")}{review.revision}</h4>
      {review.causes?.length > 0 && <ul aria-label={uiText("上游依据变更")}>{review.causes.map(({ id, change }) => <li key={id}>
        {change !== 'removed' && nodes.has(id) ? <button type="button" className="inspect-item" onClick={() => locate(id)}>
          <span className="inspect-item-text"><strong>{titleOf(nodes.get(id))}</strong><small>{semanticBasisChangeLabels[change]}</small></span>
        </button> : <span>{semanticBasisChangeLabels[change]} · {id}</span>}
      </li>)}</ul>}
      {review.evidenceIds.length > 0 && <ul aria-label={uiText("新证据")}>{review.evidenceIds.map(id => {
        const roles = new Set(reviewedLinks.filter(link => link.sourceId === id).map(({ meaning, targetId }) => {
          const label = semanticRelationLabels[meaning]
          return targetId === node.id ? label : `${label} ${titleOf(nodes.get(targetId))}`
        }))
        return <li key={id}>
          <button type="button" className="inspect-item" onClick={() => locate(id)}>
            <span className="inspect-item-text"><strong>{titleOf(nodes.get(id))}</strong>
              <small>{[uiText('新证据'), ...roles].join(' · ')}</small></span>
          </button>
          <SweepEvidenceBreakdown node={nodes.get(id)} {...{ nodes, locate }}/>
        </li>
      })}</ul>}
      {onReviewQuestion && <div className="pane-actions">
        <button type="button" className="pane-command" disabled={reviewing} onClick={() => settleReview('reopen')}>{uiText("重新打开问题")}</button>
        <button type="button" className="pane-command" data-tone="muted" disabled={reviewing} onClick={() => settleReview('keep')}>
          {node.semantic.status === 'deferred' ? uiText('保持搁置') : uiText('保留结论')}
        </button>
      </div>}
    </div>}
    {verificationReview && <div className="semantic-link-list">
      <h4>{uiText("待复验 · r")}{verificationReview.revision}</h4>
      <ul>{verificationReview.causes.map(({ id, change }) => <li key={id + '-' + change}>
        {id !== node.id && nodes.has(id) ? <button type="button" className="inspect-item" onClick={() => locate(id)}>
          <strong>{titleOf(nodes.get(id))}</strong><small>{semanticBasisChangeLabels[change]}</small>
        </button> : <span>{semanticBasisChangeLabels[change]}{id !== node.id && ` · ${id}`}</span>}
      </li>)}</ul>
    </div>}
    {onSaveQuestionRerun && questionRuns.length > 0 && <QuestionExperimentRuns runs={questionRuns} {...{ nodes, locate }}
      onSaveEvidence={onSaveQuestionRerun} sweepFocus={sweepFocus}/>}
    {sweepFocus && !questionRuns.length && <p className="inspect-hint">{uiText("原扫描已无法在当前问题的证据中找到。")}</p>}
    {[['status', uiText('语义状态'), semanticStatuses], ['lifecycle', uiText('产物阶段'), artifactLifecycles],
      ['temporalClass', uiText('时间类型'), temporalClasses]].map(([field, title, options]) =>
      <label className="inspect-value-line" key={field}>{title}
        <Choice aria-label={title} value={node.semantic?.[field] ?? ''} onValueChange={value => set(field, value)}>
        <option value="">{uiText("未设定")}</option>
        {Object.entries(options).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Choice>
      </label>)}
    <label className="inspect-value-line">{uiText("置信度")}<span>
      <input className="geometry-input" aria-label={uiText("置信度百分比")} type="number" min={0} max={100} step="any"
        key={confidence ?? 'none'} defaultValue={confidence === undefined ? '' : confidence * 100}
        onBlur={event => set('confidence', event.target.value ? event.target.valueAsNumber / 100 : null)} />%
    </span></label>
    <div className="inspect-value-line"><span>{uiText("时效")}</span>
      <span data-freshness={freshness}>{freshness === 'current' && !expiresAt
        ? (checkedAt ? uiText('已记录验证') : uiText('已记录观察')) : semanticFreshnessLabels[freshness]}</span>
    </div>
    {observedAt && <div className="inspect-value-line"><span>{uiText("观察时间")}</span><span>{localTime(observedAt)}</span></div>}
    <div className="inspect-value-line"><span>{uiText("最近验证")}</span><span>{localTime(checkedAt)}</span></div>
    <label className="inspect-value-line">{uiText("有效至")}<input type="datetime-local" key={expiresAt ?? 'none'} defaultValue={localDateField(expiresAt)} onBlur={event => {
        const value = event.currentTarget.value
        if (value === localDateField(expiresAt)) return
        const date = new Date(value)
        if (!value || Number.isFinite(date.getTime())) set('expiresAt', value ? date.toISOString() : null)
      }} />
    </label>
    <button type="button" className="inspect-text-action semantic-action"
      onClick={() => set('checkedAt', new Date().toISOString())}>{verificationReview ? uiText('按当前依据记录验证') : uiText('记录一次验证')}</button>
    <label className="semantic-text-label">{uiText("重新验证条件")}<textarea rows={2} key={revalidateWhen ?? 'none'} defaultValue={revalidateWhen}
        maxLength={1600} onBlur={event => set('revalidateWhen', event.currentTarget.value.trim())} />
    </label>
    {question && <>
      <label className="semantic-text-label">{uiText("验证方案")}<textarea rows={3} key={verification ?? 'none'} defaultValue={verification}
          maxLength={3200} onBlur={event => set('verification', event.currentTarget.value.trim())} />
      </label>
      {!review && ['resolved', 'deferred'].includes(node.semantic?.status) && <button type="button" className="inspect-text-action semantic-action"
        onClick={() => set('status', 'open')}>{uiText("重新打开问题")}</button>}
      <SemanticLinkList title={uiText("候选解释")} entries={question.candidates.map(link => ({ ...link, id: link.sourceId, targetId: undefined }))}
        nodes={nodes} locate={locate} />
      <SemanticLinkList title={uiText("支持证据")} entries={question.support.map(link => ({ ...link, id: link.sourceId }))}
        nodes={nodes} locate={locate} showSweep />
      <SemanticLinkList title={uiText("矛盾证据")} entries={question.counterevidence.map(link => ({ ...link, id: link.sourceId }))}
        nodes={nodes} locate={locate} showSweep />
    </>}
    {error && <div role="alert" className="semantic-error">{error}</div>}
    <SemanticLinkList title={uiText("相关上游")} entries={upstream} nodes={nodes} locate={locate} />
    <SemanticLinkList title={uiText("下游影响范围")} entries={impact} nodes={nodes} locate={locate} />
    {onSaveIr ? <IrEditor key={node.id} value={ir} available={node.kind === 'ir' || Boolean(ir)} summary={summary} world={world}
      onSave={onSaveIr} renderLocationPicker={renderIrLocationPicker}/> : summary}
  </div>
}
