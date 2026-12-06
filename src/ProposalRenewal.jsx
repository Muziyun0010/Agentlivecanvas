import { uiText } from './i18n.mjs'
import { useEffect, useRef, useState } from 'react'

const objectKinds = { nodes: uiText('对象'), positions: uiText('位置'), relations: uiText('连接'), groups: uiText('编组'), project: uiText('项目'), outline: uiText('项目主旨') }
const labels = { text: uiText('正文'), parentId: uiText('所属空间'), sourceId: uiText('复用来源'), ports: uiText('端口'), from: uiText('来源对象'), to: uiText('目标对象'),
  fromPort: uiText('出口'), toPort: uiText('入口'), crossSpace: uiText('跨空间'), direction: uiText('方向'), path: uiText('路径'), control: uiText('控制点'), line: uiText('线型'),
  groups: uiText('编组成员关系'), scope: uiText('编组空间'), collapsed: uiText('折叠状态'), kind: uiText('对象类型'), sources: uiText('引用来源'),
  semantic: uiText('项目语义'), experiment: uiText('实验定义'), media: uiText('附件'), color: uiText('颜色'), name: uiText('名称'), x: uiText('横坐标'), y: uiText('纵坐标') }
const blockers = { 'delete-overlap': uiText('拟删除的条目已被修改'), 'id-in-use': uiText('拟新增的标识已被占用'),
  'row-removed': uiText('拟修改的条目已被移除'), 'changed-field': uiText('同一字段已被修改'), 'dependency-missing': uiText('所依赖的条目已移除'),
  'dependency-changed': uiText('所依赖的对象或端口已改变'), 'unreviewed-cascade': uiText('会波及原提案之外的条目'),
  'combined-patch-invalid': uiText('与当前画布规则不兼容') }
const unavailable = { 'unsupported-proposal': uiText('这类提案需要重新提交。'), 'missing-basis': uiText('缺少原提案依据的历史版本。'),
  'proposal-cannot-be-replayed': uiText('无法从历史版本重建原提案。') }

export function ProposalRenewalResult({ result, changed, busy, onCheck, onRenew, onReload }) {
  const { status, basisRevision, currentRevision, conflicts = [], changeCount, reason } = result
  if (changed || status === 'current') {
    return <>
      <p className="inspect-hint" role="status">{uiText("待审提案已有新版本，请重新读取提案。")}</p>
      <button type="button" className="pane-command" disabled={busy} onClick={onReload}>{uiText("重新读取提案")}</button>
    </>
  }
  if (status === 'ready') {
    return <>
      <p className="inspect-hint" role="status">r{basisRevision}{uiText(" 至 r")}{currentRevision}{uiText(" 未发现需要处理的重叠改动。")}{
        Number.isInteger(changeCount) ? uiText`更新后有 ${changeCount} 项改动待审。` : uiText('更新依据后，提案会等待您重新审阅。')
      }</p>
      <button type="button" className="pane-command" disabled={busy} onClick={onRenew}>{uiText("用 r")}{currentRevision}{uiText(" 重新审阅")}</button>
    </>
  }
  if (status === 'conflict') {
    return <>
      <p className="pane-alert" role="status">{uiText("当前 r")}{currentRevision}{uiText(" 有改动阻止更新依据，请核对下列条目。")}</p>
      {conflicts.length > 0 && <ul className="proposal-renewal-conflicts">{conflicts.map(({ collection, id, title, fields, reason }, index) =>
        <li key={`${collection}:${id}:${index}`}><strong>{title || id}</strong>
          <small>{[objectKinds[collection] ?? collection, blockers[reason], fields?.map(field => labels[field] ?? field).join('、')].filter(Boolean).join(' · ')}</small>
        </li>)}</ul>}
      <button type="button" className="pane-command" disabled={busy} onClick={onCheck}>{uiText("重新核对")}</button>
    </>
  }
  return <p className="inspect-hint" role="status">{status === 'redundant'
    ? uiText`提案的修改已在当前 r${currentRevision} 中。` : unavailable[reason] ?? uiText('此提案目前无法按当前项目版本重新审阅。')}</p>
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
    <summary>{uiText("核对当前版本")}</summary>
    <div className="proposal-renewal-body">
      {activity === 'checking' && <p className="inspect-hint" role="status">{uiText("正在核对项目改动…")}</p>}
      {activity === 'renewing' && <p className="inspect-hint" role="status">{uiText("正在更新提案依据…")}</p>}
      {error && <p className="pane-alert" role="alert">{error}</p>}
      {!activity && !result && <button type="button" className="pane-command" disabled={busy} onClick={check}>{uiText("核对当前版本")}</button>}
      {!activity && result && result.currentRevision < worldRevision && <>
        <p className="inspect-hint" role="status">{uiText("项目现为 r")}{worldRevision}{uiText("，请重新核对。")}</p>
        <button type="button" className="pane-command" disabled={busy} onClick={check}>{uiText("重新核对")}</button>
      </>}
      {!activity && result && result.currentRevision >= worldRevision && <ProposalRenewalResult {...{result, busy, onReload}}
        changed={changed} onCheck={check} onRenew={renew}/>}
    </div>
  </details>
}
