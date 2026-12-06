import { uiText, uiLocale } from './i18n.mjs'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Glyph } from './Glyph.jsx'
import { Choice } from './Choice.jsx'
import { WorkspacePane } from './WorkspacePane.jsx'

import { notePalette } from './editor-model.mjs'
import { questionAssessment, semanticFreshness, semanticImpact } from './project-semantics.mjs'
import { useProjectAttention } from './project-attention.mjs'
import { repositoryDocumentation, repositoryDraft, repositoryTag } from './repository-observation.mjs'
import { repositoryIRFiles, repositoryIRIndex } from './repository-ir.mjs'
import { RepositoryExcerpt } from './RepositoryExcerpt.jsx'
import { experimentRunLength } from './experiment.mjs'
import './world-panel.css'
import { kinds, titleOf, artifactLifecycles, semanticFreshnessLabels, semanticRelationLabels, semanticStatuses, attentionLabels } from './ui-labels.mjs'

const views = {
  artifacts: uiText('产物'), ir: 'IR', evidence: uiText('证据'), requirements: uiText('需求与约束'), questions: uiText('研究问题'),
  freshness: uiText('待复验'), impact: uiText('影响范围'), repository: uiText('仓库认知'),
}

function paths(node, index) {
  const parents = []
  let parent = index.get(node.parentId)
  while (parent) {
    parents.unshift(titleOf(parent))
    parent = index.get(parent.parentId)
  }
  return parents.length ? parents.join(' / ') : uiText('根空间')
}

function RecordRow({ node, index, onLocate, label, attention }) {
  const freshness = attention?.freshness ?? semanticFreshness(node)
  const status = semanticStatuses[node.semantic?.status]
  const metadata = [...new Set([paths(node, index), status ?? artifactLifecycles[node.semantic?.lifecycle],
    attention?.reason === 'question-review' ? attentionLabels[attention.reason] : null,
    ['expired', 'unchecked', 'basis-changed'].includes(freshness) ? semanticFreshnessLabels[freshness] : null,
    label].filter(Boolean))]
  return <li><button type="button" className="inspect-item world-record" onClick={() => onLocate(node.id)}>
    <i className="kind-symbol" data-kind={node.kind} style={{ color: notePalette(node.kind, node.color).accent }} title={kinds[node.kind]} />
    <span className="inspect-item-text"><strong>{titleOf(node)}</strong><small>{metadata.join(' · ')}</small></span>
    <Glyph name="locate" size={14} />
  </button></li>
}

function RecordList({ nodes, index, onLocate, describe, records }) {
  const [limit, setLimit] = useState(40)
  return <>
    <ul className="inspect-list">{nodes.slice(0, limit).map(node => <RecordRow key={node.id}
      attention={records?.get(node.id)} label={describe?.(node)} {...{ node, index, onLocate }} />)}</ul>
    {nodes.length > limit && <button type="button" className="inspect-text-action"
      onClick={() => setLimit(limit + 40)}>{uiText("显示更多（余 ")}{nodes.length - limit}{uiText(" 项）")}</button>}
  </>
}

function ViewResults({ view, world, nodes, index, onLocate, onInspectSemantic }) {
  const { records } = useProjectAttention(world)
  const selected = nodes.filter(node => {
    if (view === 'ir') return node.kind === 'ir' || node.semantic?.ir
    if (view === 'evidence') return node.kind === 'evidence' || node.experimentRun
    if (view === 'requirements') return node.kind === 'requirement' || node.kind === 'constraint'
    if (view === 'questions') return node.kind === 'question'
    if (view === 'freshness') return Boolean(records.get(node.id)?.freshness)
    return true
  })
  const stable = node => records.get(node.id)?.calm
  const needsReview = id => ['question-review', 'basis-changed', 'expired', 'disputed'].includes(records.get(id)?.reason)
  const attention = selected.filter(node => !stable(node))
    .sort((a, b) => Number(needsReview(b.id)) - Number(needsReview(a.id)))
  const folded = selected.filter(stable)
  function describe(node) {
    if (view === 'ir') {
      const ir = node.semantic?.ir
      return ir ? uiText`版本 ${ir.version} · ${ir.interfaces?.length ?? 0} 个接口 · ${ir.code?.length ?? 0} 项来源映射${ir.bindings?.length ? uiText` · ${ir.bindings.length} 项 SDK 绑定` : ''}`
        : uiText('待编写结构化 IR')
    }
    if (view === 'evidence') {
      if (node.experimentRun) return uiText`${experimentRunLength(node.experimentRun)} · ${node.experimentRun.series.length} 条实验轨迹`
      return node.sources?.length ? uiText`${node.sources.length} 条来源` : undefined
    }
    if (view === 'questions') {
      const { candidates, support, counterevidence } = questionAssessment(world, node.id)
      return uiText`${candidates.length} 个候选 · ${support.length} 条支持 · ${counterevidence.length} 条矛盾证据`
    }
    return view === 'artifacts' || view === 'requirements' ? kinds[node.kind] : undefined
  }
  const openRecord = id => (view === 'questions' || records.get(id)?.reason) && onInspectSemantic ? onInspectSemantic(id) : onLocate(id)
  if (!selected.length) return <div className="inspect-hint" role="status">{uiText("当前范围没有符合条件的对象。")}</div>
  return <>
    <RecordList key={view} nodes={attention} onLocate={openRecord} {...{ index, describe, records }} />
    {folded.length > 0 && <details className="pane-fold world-disclosure">
      <summary>{uiText("稳定与已验证（")}{folded.length}）</summary>
      <RecordList key={view + '-stable'} nodes={folded} onLocate={openRecord} {...{ index, describe, records }} />
    </details>}
  </>
}

function ImpactView({ world, nodes, index, onLocate }) {
  const [selectedId, setSelectedId] = useState('')
  const seed = nodes.find(node => node.id === selectedId)
  const results = useMemo(() => seed ? semanticImpact(world, [seed.id]) : [], [world, seed])
  const byId = new Map(results.map(result => [result.id, result]))
  return <>
    <label className="inspect-value-line world-field">{uiText("查看对象")}<Choice aria-label={uiText("查看对象")} value={seed?.id ?? ''} onValueChange={setSelectedId}>
        <option value="">{uiText("选择上游对象")}</option>
        {nodes.map(node => <option key={node.id} value={node.id}>{titleOf(node)}</option>)}
      </Choice>
    </label>
    {seed && (results.length > 0 ? <RecordList nodes={results.map(result => index.get(result.id))}
      describe={node => {
        const result = byId.get(node.id)
        return uiText`${semanticRelationLabels[result.meaning]} · 经 ${titleOf(index.get(result.viaId))} · ${result.distance} 层`
      }} {...{ index, onLocate }} /> : <div className="inspect-hint" role="status">{uiText("该对象没有登记的下游影响。")}</div>)}
  </>
}

const revisionLabels = { match: uiText('修订吻合'), different: uiText('修订待复验'), unknown: uiText('修订待核对') }

function RepositoryFileImpact({ observation, world, index, onLocate, source, monitoring }) {
  const [path, setPath] = useState('')
  const [line, setLine] = useState(null)
  const explicit = source && (source.explicitFiles ?? source.files)
  const files = useMemo(() => {
    const indexed = repositoryIRFiles(observation)
    const files = new Map(indexed.map(file => [file.key, file]))
    for (const path of explicit ?? []) {
      const key = observation.group.windows ? path.toLowerCase() : path
      if (!files.has(key)) files.set(key, { key, path, mappings: [], anchors: [] })
    }
    return [...files.values()].sort((a, b) => a.path.localeCompare(b.path))
  }, [observation, explicit])
  const documentation = repositoryDocumentation(observation.node)
  const selected = files.find(file => file.key === path)
  const sampleable = selected && (selected.file || selected.excerptSource || selected.mappedFile?.status === 'present')
  const pinned = selected && explicit?.some(file => (observation.group.windows ? file.toLowerCase() : file) === selected.key)
  const pending = monitoring.pending
  const isFileCommand = command => command?.id === source?.id && command?.path === selected?.path &&
    ['sample', 'unpin'].includes(command?.action)
  const fileError = isFileCommand(monitoring.commandError?.command) ? monitoring.commandError.message : ''
  const mapped = useMemo(() => {
    const entries = new Map()
    for (const mapping of selected?.mappings ?? []) {
      if (!entries.has(mapping.node.id)) entries.set(mapping.node.id, [])
      entries.get(mapping.node.id).push(mapping)
    }
    return entries
  }, [selected])
  const downstream = useMemo(() => new Map(mapped.size ? semanticImpact(world, [...mapped.keys()]).map(entry => [entry.id, entry]) : []),
    [world, mapped])
  if (!files.length && !documentation) return null
  function selectFile(key, focusLine = null) {
    setPath(key)
    setLine(focusLine)
  }
  function changeSample() {
    void monitoring.run({ action: pinned ? 'unpin' : 'sample', id: source.id, bindingId: source.bindingId,
      path: selected.path })
  }
  const indexedFile = files.find(file => file.path === documentation?.index)
  const documentationStates = { captured: uiText('已采样'), indexed: uiText('已索引，未采样'), unavailable: uiText('当前无法读取') }
  const mappedFile = selected?.mappedFile
  const mappedStatus = { present: mappedFile?.digest ? uiText('已核验完整内容') : uiText('已确认文件存在'),
    missing: uiText('已确认文件缺失'), unavailable: uiText('本次无法核验映射文件') }[mappedFile?.status]
  const fileDetails = selected?.file && (!mappedFile || mappedFile.status === 'present') &&
    uiText`${selected.file.bytes} B · 文件时间 ${new Date(selected.file.modifiedAt).toLocaleString(uiLocale)}`
  return <details className="pane-fold">
    <summary>{uiText("文件与 IR · ")}{files.length}</summary>
    {documentation && <section aria-label={uiText("仓库阅读入口")}>
      <h3 className="repository-impact-title">{uiText("仓库阅读入口")}</h3>
      <p className="inspect-hint">{uiText("顺序来自 ")}{indexedFile
        ? <button type="button" className="inspect-text-action" onClick={() => selectFile(indexedFile.key)}>{documentation.index}</button>
        : documentation.index}</p>
      <ol className="repository-documentation">{documentation.links.map(link => {
        const file = link.state !== 'unavailable' && files.find(item => item.path === link.path)
        const parent = link.from && files.find(item => item.path === link.from && item.excerptSource)
        return <li key={link.path}>
          {file ? <button type="button" className="inspect-text-action" onClick={() => selectFile(file.key)}>{link.label}</button>
            : <span>{link.label}</span>}
          <small>{link.path} · {documentationStates[link.state]} · {parent
            ? <button type="button" className="inspect-text-action" onClick={() => selectFile(parent.key, link.line)}>
              {link.from}{uiText(" 第 ")}{link.line}{uiText(" 行")}</button>
            : uiText`${link.from ?? uiText('索引')}第 ${link.line} 行`}</small>
        </li>
      })}</ol>
      {documentation.truncated && <p className="inspect-hint">{uiText("阅读入口已达到本次索引上限。")}</p>}
    </section>}
    {files.length > 0 && <label className="inspect-value-line world-field">{uiText("查阅文件")}<Choice aria-label={uiText("查阅文件")} value={selected?.key ?? ''} onValueChange={key => selectFile(key)} disabled={isFileCommand(pending)}>
        <option value="">{uiText("选择仓库内的文件")}</option>
        {files.map(file => <option key={file.key} value={file.key}>
          {file.path}{file.mappings.length ? uiText` · ${file.mappings.length} 个映射` : ''}
        </option>)}
      </Choice>
    </label>}
    {selected && <>
      <p className="inspect-hint" role="status">{[mappedStatus, fileDetails, pinned && uiText('已固定摘录'),
        selected.excerpt === undefined && (pinned ? uiText('本次未取得文本') : uiText('未采样'))].filter(Boolean).join(' · ')}</p>
      {source?.bindingId && source.scope !== undefined && (sampleable || pinned) && <div className="pane-actions">
        <button type="button" className="pane-command" disabled={Boolean(pending)} onClick={changeSample}
          title={pinned ? uiText('从固定摘录中移除此文件，项目历史中的摘录仍可查阅') : uiText('读取仓库内的文件开头，并在后续检查时更新摘录')}>
          {isFileCommand(pending) ? pinned ? uiText('正在取消…') : uiText('正在采样…') : pinned ? uiText('取消固定') : uiText('采样并固定')}
        </button>
      </div>}
      {fileError && <p className="repository-source-error" role="alert">{fileError}</p>}
      {selected.anchors?.length > 0 && <label className="inspect-value-line world-field">{uiText("摘录位置")}<Choice aria-label={uiText("摘录位置")} value={line === null ? '' : String(line)} onValueChange={value => setLine(Number(value) || null)}>
          <option value="">{uiText("文件摘录")}</option>
          {selected.anchors.map(({ location }) => <option key={location.startLine} value={String(location.startLine)}>
            {location.symbol}{uiText(" · 第 ")}{location.startLine}{uiText(" 行")}</option>)}
        </Choice>
      </label>}
      <RepositoryExcerpt key={selected.key} file={selected} focusLine={line} open={pinned}/>
      {mapped.size > 0 ? <>
        <h3 className="repository-impact-title">{uiText("映射到此文件的 IR")}</h3>
        <RecordList nodes={[...mapped.values()].map(entries => entries[0].node)}
          describe={node => mapped.get(node.id).map(({ location, revision, modifiedAfterCheck }) =>
            [location.symbol ?? location.path, location.startLine && uiText`第 ${location.startLine} 行`,
              location.revision === 'working-tree' ? uiText('工作树定位') : revisionLabels[revision],
              modifiedAfterCheck && uiText('文件时间晚于核验')].filter(Boolean).join(' · ')).join(' ｜ ')}
          {...{ index, onLocate }}/>
      </> : <p className="inspect-hint">{uiText("此文件没有登记的 IR 映射。")}</p>}
      {downstream.size > 0 && <>
        <h3 className="repository-impact-title">{uiText("下游影响")}</h3>
        <RecordList nodes={[...downstream.keys()].map(id => index.get(id))}
          describe={node => {
            const result = downstream.get(node.id)
            return uiText`${semanticRelationLabels[result.meaning]} · 经 ${titleOf(index.get(result.viaId))} · ${result.distance} 层`
          }}
          {...{ index, onLocate }}/>
      </>}
    </>}
  </details>
}

function repositorySourceStatus(source) {
  if (!source.enabled) return uiText('监测已暂停')
  if (source.error) return uiText('监测异常')
  return source.lastCheckedAt ? uiText('持续监测') : uiText('等待首次检查')
}

function RepositorySource({ source, observation, monitoring }) {
  const { run, pending, commandError } = monitoring
  const busy = pending?.id === source.id
  const error = commandError?.command.id === source.id && !['sample', 'unpin'].includes(commandError.command.action)
    ? commandError.message : ''
  const node = observation?.node
  const available = node?.kind === 'evidence' && node.semantic.repository.path === source.directory && node.tags?.includes(repositoryTag)
  return <div className="repository-source" aria-busy={busy || undefined}>
    {source.directory !== node?.semantic.repository.path && <div className="repository-source-path">{source.directory}</div>}
    <p>{source.lastCheckedAt ? <>{uiText("最近检查 ")}<time dateTime={source.lastCheckedAt}>{new Date(source.lastCheckedAt).toLocaleString(uiLocale)}</time></>
      : uiText('尚无检查记录')}{source.files.length > 0 && uiText` · 摘录 ${source.files.length} 个文件`}</p>
    {source.onboard && <p>{uiText("跟随 README 阅读索引")}{source.explicitFiles?.length > 0 && uiText` · ${source.explicitFiles.length} 个固定摘录`}</p>}
    {source.error && <p className="repository-source-error">{source.error}</p>}
    {!available && !source.enabled && !source.error && <p>{uiText("恢复绑定的仓库观察后可继续监测。")}</p>}
    <div className="pane-actions">
      {source.enabled && <button type="button" className="pane-command" disabled={Boolean(pending) || !available}
        onClick={() => run({ id: source.id, action: 'refresh' })}>{busy && pending.action === 'refresh' ? uiText('检查中…') : uiText('立即刷新')}</button>}
      {(source.enabled || available) && <button type="button" className="pane-command" disabled={Boolean(pending)}
        onClick={() => run({ id: source.id, action: source.enabled ? 'pause' : 'enable' })}>
        {busy && ['pause', 'enable'].includes(pending.action) ? uiText('正在更新…') : source.enabled ? uiText('暂停监测') : uiText('继续监测')}
      </button>}
      <button type="button" className="pane-command" data-tone="muted" disabled={Boolean(pending)}
        title={uiText("停止本机监测，保留已记录的仓库证据与历史")} onClick={() => run({ id: source.id, action: 'detach' })}>
        {busy && pending.action === 'detach' ? uiText('正在解除…') : uiText('解除绑定')}
      </button>
    </div>
    {error && <p className="repository-source-error" role="alert">{error}</p>}
  </div>
}

function RepositoryDependencies({ dependencies }) {
  if (!dependencies.length) return null
  return <details className="pane-fold">
    <summary>{uiText("依赖版本证据 · ")}{dependencies.length}</summary>
    <ul className="inspect-list repository-dependencies">{dependencies.map(({ ecosystem, name, version, development, declaredAt, locked, installed }, index) =>
      <li key={`${ecosystem}:${name}:${declaredAt}:${index}`}>
        <div><strong>{name}</strong> <small>{ecosystem === 'nuget' ? 'NuGet' : 'npm'}{development && uiText(' · 开发依赖')}</small></div>
        <dl>
          <div><dt>{uiText("声明版本")}</dt><dd>{version ?? uiText('未记录')}{declaredAt && <code>{declaredAt}</code>}</dd></div>
          {locked && <div><dt>{uiText("锁定版本")}</dt><dd>{locked.version}<code>{locked.path}</code></dd></div>}
          {installed && <div><dt>{uiText("安装版本")}</dt><dd>{installed.version}<code>{installed.path}</code></dd></div>}
        </dl>
        {locked && installed && locked.version !== installed.version && <small className="repository-dependency-mismatch">{uiText("安装与锁定版本不同")}</small>}
      </li>)}
    </ul>
  </details>
}

function RepositoryFacts({ observation, world, index, onLocate, source, monitoring }) {
  const { node } = observation
  const { repository,observedAt } = node.semantic
  const { environment } = repository
  return <details className="pane-fold world-disclosure">
    <summary>{titleOf(node)} <small>{source ? repositorySourceStatus(source) : observedAt && new Date(observedAt).toLocaleString(uiLocale)}</small></summary>
    <div className="pane-actions"><button type="button" className="pane-command" onClick={()=>onLocate(node.id)}>
      <Glyph name="locate" size={14}/>{uiText("定位证据")}</button></div>
    <dl className="repository-facts">
      <dt>{uiText("本机目录")}</dt><dd>{repository.path}</dd>
      {source && observedAt && <><dt>{uiText("事实记录")}</dt><dd><time dateTime={observedAt}>{new Date(observedAt).toLocaleString(uiLocale)}</time></dd></>}
      {repository.revision && <><dt>{uiText("Git 修订")}</dt><dd><code>{repository.revision}</code>{repository.ref && <div>{repository.ref}</div>}</dd></>}
      <dt>{uiText("运行环境")}</dt><dd>{environment.platform} · {environment.architecture} · Node {environment.node}</dd>
      {environment.dotnetSdk && <><dt>.NET SDK</dt><dd>{environment.dotnetSdk}</dd></>}
      {environment.runtimePins.length > 0 && <><dt>{uiText("版本声明")}</dt><dd>{environment.runtimePins.map(pin=><div key={pin.name}>{pin.name} · {pin.value}</div>)}</dd></>}
      {repository.manifests.length > 0 && <><dt>{uiText("依赖清单")}</dt><dd>{repository.manifests.join(' · ')}</dd></>}
      {repository.entrypoints.length > 0 && <><dt>{uiText("项目入口")}</dt><dd>{repository.entrypoints.join(' · ')}</dd></>}
      {repository.npmScripts?.length > 0 && <><dt>{uiText("脚本声明 · package.json")}</dt>
        <dd><ul className="repository-root-entries">{repository.npmScripts.map(name => <li key={name}><code>{name}</code></li>)}</ul></dd></>}
    </dl>
    {source && <RepositorySource {...{ source, observation, monitoring }}/>}
    {repository.layout?.entries.length > 0 && <details className="pane-fold">
      <summary>{uiText("根目录结构 · ")}{repository.layout.entries.length}{repository.layout.truncated && '+'}</summary>
      <ul className="repository-root-entries">{repository.layout.entries.map(({ name, type }) =>
        <li key={name}><code>{name}{type === 'directory' && '/'}</code></li>)}</ul>
    </details>}
    <RepositoryDependencies dependencies={repository.dependencies}/>
    <RepositoryFileImpact {...{ observation, world, index, onLocate, source, monitoring }}/>
  </details>
}

function RepositoryBinding({ scope, monitoring, onAddFolder, focusRepository }) {
  const { pending, commandError } = monitoring
  const [rawDirectory, setDirectory] = useState('')
  const [paste, setPaste] = useState(false)
  const entry = useRef(null)
  useEffect(() => { if (focusRepository) entry.current?.focus() }, [focusRepository])
  const directory = rawDirectory.trim().replace(/^"(.+)"$/, '$1')
  const busy = ['choose', 'bind'].includes(pending?.action)
  const error = ['choose', 'bind'].includes(commandError?.command.action) ? commandError.message : ''

  async function bind(event) {
    event.preventDefault()
    if (pending || !directory) return
    const result = await onAddFolder(scope ?? null, directory)
    if (!result) return
    setDirectory('')
    setPaste(false)
  }

  return <form className="pane-form repository-binding" aria-label={uiText("添加项目文件夹")} onSubmit={bind}>
    <div className="pane-actions">
      <button ref={entry} type="button" className="pane-command" disabled={Boolean(pending)} onClick={() => onAddFolder(scope ?? null)}>
        <Glyph name="folder-add" size={15}/>{busy ? uiText('正在添加…') : uiText('添加文件夹')}
      </button>
      {!paste && <button type="button" className="pane-command" data-tone="muted" disabled={Boolean(pending)}
        onClick={() => setPaste(true)}>{uiText("输入路径")}</button>}
    </div>
    {paste ? <label>{uiText("本机仓库目录")}<input type="text" value={rawDirectory} autoComplete="off" spellCheck={false} autoFocus disabled={busy}
        onChange={event => setDirectory(event.target.value)}/>
    </label> : null}
    {paste && <div className="pane-actions">
      <button type="submit" className="pane-command" disabled={!directory || Boolean(pending)}>{uiText("添加")}</button>
      <button type="button" className="pane-command" data-tone="muted" disabled={busy}
        onClick={() => { setDirectory(''); setPaste(false) }}>{uiText("取消")}</button>
    </div>}
    {error && <p className="repository-source-error" role="alert">{error}</p>}
  </form>
}

function RepositoryView({ world, scope, nodes, index, monitoring, onLocate, onRecordObservation, onAddFolder, focusRepository }) {
  const [status, setStatus] = useState('')
  const [reading, setReading] = useState(false)
  const observations = nodes.filter(node => node.semantic?.repository || node.tags?.includes(repositoryTag))
  const reverseIndex = useMemo(() => repositoryIRIndex(world.nodes), [world.nodes])
  const bound = new Map(monitoring.sources?.map(source => [source.id, source]))
  const unmaterialized = monitoring.sources?.filter(source => !reverseIndex.has(source.id)) ?? []
  const legacy = observations.filter(node=>!node.semantic?.repository)
  const mappings = nodes.filter(node => node.semantic?.ir?.code?.length)

  async function load(event) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    if (file.size > 1024 * 1024) { setStatus(uiText('仓库观察 JSON 须小于 1 MB。')); return }
    setReading(true)
    setStatus('')
    try {
      const draft = repositoryDraft(JSON.parse(await file.text()))
      await onRecordObservation(draft)
      setStatus(uiText('已添加仓库观察。'))
    } catch (error) {
      setStatus(error instanceof SyntaxError ? uiText('请选择有效的仓库观察 JSON。') : error.message)
    } finally { setReading(false) }
  }

  return <>
    {onAddFolder && <RepositoryBinding {...{ scope, monitoring, onAddFolder, focusRepository }} />}
    {onRecordObservation && <label className="pane-command world-import" data-disabled={reading}>
      <input type="file" accept="application/json,.json" disabled={reading} onChange={load} />
      {reading ? uiText('正在导入…') : uiText('导入仓库观察')}
    </label>}
    {status && <div className="inspect-hint" role="status">{status}</div>}
    {monitoring.readError && <div className="repository-source-notice" role="status">
      <span>{monitoring.readError}</span><button type="button" className="pane-command" onClick={monitoring.load}>{uiText("重试")}</button>
    </div>}
    {observations.filter(node=>node.semantic?.repository).map(node=>
      <RepositoryFacts key={node.id} observation={reverseIndex.get(node.id)} source={bound.get(node.id)} {...{ world, index, onLocate, monitoring }}/>)}
    {unmaterialized.map(source => <details className="pane-fold world-disclosure" key={source.id}>
      <summary>{source.enabled && !source.error ? uiText('等待画布同步') : uiText('仓库观察未找到')} <small>{repositorySourceStatus(source)}</small></summary>
      <RepositorySource {...{ source, monitoring }}/>
    </details>)}
    {legacy.length > 0 && <RecordList nodes={legacy} {...{ index, onLocate }} />}
    {!observations.length && !unmaterialized.length && <div className="inspect-hint" role="status">{uiText("当前筛选范围没有仓库观察。")}</div>}
    {mappings.length > 0 && <details className="pane-fold world-disclosure" open>
      <summary>{uiText("IR 文件映射（")}{mappings.length}{uiText(" 个对象）")}</summary>
      <RecordList nodes={mappings} describe={node => node.semantic.ir.code
        .map(entry => `${entry.repository} / ${entry.path} @ ${entry.revision}`).join(' · ')} {...{ index, onLocate }} />
    </details>}
  </>
}

export function WorldPanel({ world, scope, monitoring, onLocate, onInspectSemantic, onClose, onRecordObservation, onAddFolder,
  initialView = 'artifacts', focusRepository = false }) {
  const [view, setView] = useState(focusRepository ? 'repository' : initialView)
  useEffect(() => { if (focusRepository) setView('repository') }, [focusRepository])
  const [query, setQuery] = useState('')
  const [localOnly, setLocalOnly] = useState(false)
  const index = useMemo(() => new Map(world.nodes.map(node => [node.id, node])), [world.nodes])
  const canonical = world.nodes.filter(node => !node.sourceId)
  const visibleInScope = new Set(world.nodes.filter(node => node.parentId === scope).map(node => node.sourceId ?? node.id))
  const term = query.trim().toLocaleLowerCase()
  const nodes = canonical.filter(node => (!localOnly || visibleInScope.has(node.id))
    && (!term || `${node.text} ${kinds[node.kind] || ''} ${(node.tags ?? []).join(' ')}`.toLocaleLowerCase().includes(term)))
  return <WorkspacePane className="world-panel" title={uiText("项目世界")} context={'r' + world.revision} onClose={onClose} data-context="project-world">
    <nav className="world-views" aria-label={uiText("项目世界视图")}>
      {Object.entries(views).map(([key, label]) => <button key={key} type="button" aria-pressed={view === key}
        onClick={() => setView(key)}>{label}</button>)}
    </nav>
    <div className="world-filters">
      <input className="pane-field" aria-label={uiText("筛选项目对象")} placeholder={uiText("筛选对象")} value={query} onChange={event => setQuery(event.target.value)} />
      <label><input type="checkbox" checked={localOnly} onChange={event => setLocalOnly(event.target.checked)} />{uiText(" 当前空间")}</label>
    </div>
    {view === 'impact' ? <ImpactView {...{ world, nodes, index, onLocate }} />
      : view === 'repository' ? <RepositoryView key={world.id}
        {...{ world, scope, nodes, index, monitoring, onLocate, onRecordObservation, onAddFolder, focusRepository }} />
      : <ViewResults {...{ view, world, nodes, index, onLocate, onInspectSemantic }} />}
  </WorkspacePane>
}
