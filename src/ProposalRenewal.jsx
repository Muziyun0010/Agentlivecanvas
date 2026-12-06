import { useEffect, useRef, useState } from 'react'

const objectKinds = { nodes: '对象', positions: '位置', relations: '连接', groups: '编组', project: '项目', outline: '项目主旨' }
const labels = { text: '正文', parentId: '所属空间', sourceId: '复用来源', ports: '端口', from: '来源对象', to: '目标对象',
  fromPort: '出口', toPort: '入口', crossSpace: '跨空间', direction: '方向', path: '路径', control: '控制点', line: '线型',
  groups: '编组成员关系', scope: '编组空间', collapsed: '折叠状态', kind: '对象类型', sources: '引用来源',
  semantic: '项目语义', experiment: '实验定义', media: '附件', color: '颜色', name: '名称', x: '横坐标', y: '纵坐标' }
const blockers = { 'delete-overlap': '拟删除的条目已被修改', 'id-in-use': '拟新增的标识已被占用',
  'row-removed': '拟修改的条目已被移除', 'changed-field': '同一字段已被修改', 'dependency-missing': '所依赖的条目已移除',
  'dependency-changed': '所依赖的对象或端口已改变', 'unreviewed-cascade': '会波及原提案之外的条目',
  'combined-patch-invalid': '与当前画布规则不兼容' }
const unavailable = { 'unsupported-proposal': '这类提案需要重新提交。', 'missing-basis': '缺少原提案依据的历史版本。',
  'proposal-cannot-be-replayed': '无法从历史版本重建原提案。' }

export function ProposalRenewalResult({ result, changed, busy, onCheck, onRenew, onReload }) {
  const { status, basisRevision, currentRevision, conflicts = [], changeCount, reason } = result
  if (changed || status === 'current') {
    return <>
      <p className="inspect-hint" role="status">待审提案已有新版本，请重新读取提案。</p>
      <button type="button" className="pane-command" disabled={busy} onClick={onReload}>重新读取提案</button>
    </>
  }
  if (status === 'ready') {
    return <>
      <p className="inspect-hint" role="status">r{basisRevision} 至 r{currentRevision} 未发现需要处理的重叠改动。{
        Number.isInteger(changeCount) ? `更新后有 ${changeCount} 项改动待审。` : '更新依据后，提案会等待您重新审阅。'
      }</p>
      <button type="button" className="pane-command" disabled={busy} onClick={onRenew}>用 r{currentRevision} 重新审阅</button>
    </>
  }
  if (status === 'conflict') {
    return <>
      <p className="pane-alert" role="status">当前 r{currentRevision} 有改动阻止更新依据，请核对下列条目。</p>
      {conflicts.length > 0 && <ul className="proposal-renewal-conflicts">{conflicts.map(({ collection, id, title, fields, reason }, index) =>
        <li key={`${collection}:${id}:${index}`}><strong>{title || id}</strong>
          <small>{[objectKinds[collection] ?? collection, blockers[reason], fields?.map(field => labels[field] ?? field).join('、')].filter(Boolean).join(' · ')}</small>
        </li>)}</ul>}
      <button type="button" className="pane-command" disabled={busy} onClick={onCheck}>重新核对</button>
    </>
  }
  return <p className="inspect-hint" role="status">{status === 'redundant'
    ? `提案的修改已在当前 r${currentRevision} 中。` : unavailable[reason] ?? '此提案目前无法按当前项目版本重新审阅。'}</p>
}

export function ProposalRenewal({ basisRevision, reviewId, worldRevision, busy, onCheck, onRenew, onReload }) {
  const [result, setResult] = useState(null)
  const [activity, setActivity] = useState('')
  const [error, setError] = useState('')
  const inFlight = useRef(null)
  const replacing = useRef(false)
  const changed = result && (result.basisRevision !== basisRevision || result.reviewId !== reviewId)
  useEffect(() => () => inFlight.current?.abort(), [])

  async function check() {
    if (inFlight.current || replacing.current) return
    const controller = new AbortController()
    inFlight.current = controller
    setActivity('checking')
    setResult(null)
    setError('')
    try {
      const next = await onCheck(controller.signal)
      if (!controller.signal.aborted) setResult(next)
    } catch (failure) { if (!controller.signal.aborted) setError(failure.message) }
    finally {
      if (!controller.signal.aborted) {
        inFlight.current = null
        setActivity('')
      }
    }
  }

  async function renew() {
    if (replacing.current || busy || result?.status !== 'ready' || changed || result.currentRevision < worldRevision) return
    replacing.current = true
    setActivity('renewing')
    setError('')
    try { await onRenew({ revision: result.currentRevision, basisRevision: result.basisRevision, reviewId: result.reviewId }) }
    catch (failure) { setResult(null); setError(failure.message) }
    finally { replacing.current = false; setActivity('') }
  }

  function toggle(event) {
    if (event.currentTarget.open) {
      if (!result && !error) void check()
      return
    }
    if (inFlight.current) {
      inFlight.current.abort()
      inFlight.current = null
      setActivity('')
    }
  }

  return <details className="pane-fold proposal-renewal" onToggle={toggle}>
    <summary>核对当前版本</summary>
    <div className="proposal-renewal-body">
      {activity === 'checking' && <p className="inspect-hint" role="status">正在核对项目改动…</p>}
      {activity === 'renewing' && <p className="inspect-hint" role="status">正在更新提案依据…</p>}
      {error && <p className="pane-alert" role="alert">{error}</p>}
      {!activity && !result && <button type="button" className="pane-command" disabled={busy} onClick={check}>核对当前版本</button>}
      {!activity && result && result.currentRevision < worldRevision && <>
        <p className="inspect-hint" role="status">项目现为 r{worldRevision}，请重新核对。</p>
        <button type="button" className="pane-command" disabled={busy} onClick={check}>重新核对</button>
      </>}
      {!activity && result && result.currentRevision >= worldRevision && <ProposalRenewalResult {...{result, busy, onReload}}
        changed={changed} onCheck={check} onRenew={renew}/>}
    </div>
  </details>
}
