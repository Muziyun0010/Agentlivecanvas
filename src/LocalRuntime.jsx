import { uiText } from './i18n.mjs'
import { useEffect, useState } from 'react'
import { workspaceRequest } from './Collaboration.jsx'
import { WorkspacePane } from './WorkspacePane.jsx'

const helperRoles = { 'directory-picker': uiText('选择本机文件夹'), 'pdf-reader': uiText('读取 PDF 附件'), 'codex-worker': uiText('Codex 执行') }
const workerModes = { assigned: uiText('派工'), discussion: uiText('讨论') }

export function LocalRuntime({ onClose, onOpenWorkerResources }) {
  const [snapshot, setSnapshot] = useState(null)
  const [failure, setFailure] = useState('')

  useEffect(() => {
    const life = new AbortController()
    let pending = false
    async function refresh() {
      if (document.hidden || pending) return
      pending = true
      try {
        const runtime = await workspaceRequest('/api/runtime', undefined, { signal: life.signal })
        if (!life.signal.aborted) { setSnapshot(runtime); setFailure('') }
      } catch (error) {
        if (!life.signal.aborted) setFailure(error.status === 404 ? uiText('当前服务还未提供进程状态。') : error.message)
      } finally { pending = false }
    }
    void refresh()
    const timer = setInterval(refresh, 3500)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      life.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])

  const roles = snapshot && [
    [uiText('仓库监听'), snapshot.repository.watchers],
    [uiText('正在读取的仓库'), snapshot.repository.scans],
    [uiText('Manager 待复核'), snapshot.managerTimers],
    [uiText('Worker 租约计时'), snapshot.workerLeaseChecks],
    [uiText('执行池计时'), snapshot.executionPoolTimer ? 1 : 0],
    [uiText('工作台启动的 Codex 监听'), (snapshot.localWorkerSessions ?? []).filter(row => row.state !== 'failed').length],
    [uiText('协作实时连接'), snapshot.collaborationStreams],
  ]
  return <WorkspacePane title={uiText("本机运行")} className="local-runtime" onClose={onClose}>
    {failure && <p className="pane-alert" role="status">{failure}</p>}
    {!snapshot && !failure && <p className="inspect-hint" role="status">{uiText("正在读取工作台进程…")}</p>}
    {snapshot && <>
      <section aria-label={uiText("工作台主进程")}>
        <h3>{snapshot.application}</h3>
        <dl>
          <div className="inspect-value-line"><dt>{uiText("进程")}</dt><dd>PID {snapshot.pid}</dd></div>
          <div className="inspect-value-line"><dt>{uiText("本机端口")}</dt><dd>{snapshot.port}</dd></div>
          <div className="inspect-value-line"><dt>{uiText("启动时间")}</dt><dd>{new Date(snapshot.startedAt).toLocaleString()}</dd></div>
        </dl>
      </section>
      <section aria-label={uiText("进程内活动")}>
        <h3>{uiText("进程内活动")}</h3>
        <dl>{roles.map(([role, count]) => <div className="inspect-value-line" key={role}><dt>{role}</dt><dd>{count}</dd></div>)}</dl>
      </section>
      <section aria-label={uiText("临时子进程")}>
        <h3>{uiText("临时子进程")}</h3>
        {snapshot.helpers.length ? <dl>{snapshot.helpers.map(helper => <div className="inspect-value-line" key={helper.pid}>
          <dt>{helperRoles[helper.role] ?? helper.role}
            {helper.workerId && <small> · {helper.workerId} · {helper.projectId}</small>}</dt>
          <dd>PID {helper.pid}{uiText(" · 父进程 ")}{helper.parentPid}</dd>
        </div>)}</dl> : <p className="inspect-hint">{uiText("当前没有临时子进程。")}</p>}
      </section>
      <section aria-label={uiText("执行资源连接")}>
        <h3>{uiText("执行资源连接")}</h3>
        {snapshot.executionProjects?.length ? snapshot.executionProjects.map(project => <div key={project.id} className="runtime-project">
          <h4>{project.title}</h4>
          <dl>{project.workers.map(worker => <div key={worker.workerId} className="inspect-value-line">
            <dt>{worker.name ?? worker.workerId}</dt>
            <dd>{worker.modes.length ? worker.modes.map(mode => workerModes[mode]).join('、') + uiText('监听') : uiText('未检测到监听')}
              {worker.running ? uiText` · ${worker.running} 项执行中` : uiText(' · 空闲')}</dd>
          </div>)}</dl>
        </div>) : <p className="inspect-hint">{uiText("当前没有在线的 Worker 监听或执行。")}</p>}
      </section>
    </>}
    <button type="button" className="pane-command" onClick={onOpenWorkerResources}>{uiText("查看执行资源连接")}</button>
  </WorkspacePane>
}
