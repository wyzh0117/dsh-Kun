import { t, localeTag } from '../client/i18n.js'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { Send, SourceEvent, SourceInfo } from '../shared/protocol.js'
import type { MonitoringRequest } from './host.js'
import './sources.css'

type Workspace = { id: string; name: string }
type Compose = (text: string, source?: Send['source']) => void

type PanelProps = {
  sources: readonly SourceInfo[]
  events: readonly SourceEvent[]
  workspaces: readonly Workspace[]
  onCompose: Compose
  onSchedule: () => void
  onClose: () => void
}

function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => { node?.close() }
  }, [])
  return <dialog ref={dialog} className="kun-sources-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => { if (event.target === dialog.current) onClose() }}>
    <div className="kun-sources-shell">
      <header className="kun-sources-header">
        <h2 id={titleId}>{title}</h2>
        <button type="button" aria-label={t('关闭')} onClick={onClose}>×</button>
      </header>
      {children}
    </div>
  </dialog>
}

const severity = { notice: '通知', alert: '异常', decision: '待决策' }
const viewTime = (timestamp: number) => new Date(timestamp).toLocaleString(localeTag())

export function SourcePanel({ sources, events, workspaces, onCompose, onSchedule, onClose }: PanelProps) {
  const [selection, select] = useState<{ kind: 'source'; id: string } | { kind: 'event'; id: string; from?: string }>()
  const [filter, setFilter] = useState('')
  const source = selection?.kind === 'source' ? sources.find(row => row.id === selection.id) : undefined
  const event = selection?.kind === 'event' ? events.find(row => row.id === selection.id) : undefined
  const original = event?.url ?? sources.find(row => row.id === event?.source)?.url ?? source?.url
  const sourceName = (id: string) => sources.find(row => row.id === id)?.title ?? t('原信息源已断开')
  const workspaceName = (id?: string) => workspaces.find(row => row.id === id)?.name
  const feed = events.filter(row => (!source || row.source === source.id) && (!filter || row.workspaceId === filter))
  const list = <>
    <div className="kun-sources-feed-title">
      <h3>{source ? t('事件记录') : t('最近事件')}</h3>
      {!!workspaces.length && <select aria-label={t('筛选工作区')} value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="">{t('所有工作区')}</option>
        {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
      </select>}
    </div>
    {feed.length ? feed.map(row => <button key={row.id} type="button" className="kun-sources-entry"
      onClick={() => select({ kind: 'event', id: row.id, from: source?.id })}>
      <span><b>{row.title}</b><small>{[sourceName(row.source), workspaceName(row.workspaceId), viewTime(row.at)].filter(Boolean).join(' · ')}</small></span>
      <span data-kind={row.kind}>{t(severity[row.kind])}</span>
    </button>) : <p className="kun-sources-empty">{t('暂无事件')}</p>}
  </>
  return <Dialog title={event ? t('事件详情') : source?.title ?? t('信息源')} onClose={onClose}>
    <div className="kun-sources-main">
      {selection && <button type="button" className="kun-sources-back" onClick={() => {
        if (selection.kind === 'event' && selection.from) select({ kind: 'source', id: selection.from })
        else select(undefined)
      }}>{t('返回')}</button>}
      {event ? <>
        <div className="kun-sources-event">
          <h3>{event.title}</h3>
          <p>{[sourceName(event.source), workspaceName(event.workspaceId), t(severity[event.kind]), viewTime(event.at)].filter(Boolean).join(' · ')}</p>
          <blockquote>{event.body}</blockquote>
        </div>
      </> : <>
        {source ? <div className="kun-sources-event">
          <h3>{source.title}</h3>
          <p>{source.health}{source.events && t(' · 接收事件')}</p>
          {source.errors?.length ? <ul>{source.errors.map((error, index) => <li key={index}>{error}</li>)}</ul> : null}
        </div> : sources.map(row => <button key={row.id} type="button" className="kun-sources-entry"
          onClick={() => select({ kind:'source', id: row.id })}>
          <b>{row.title}</b><span>{row.health}</span>
        </button>)}
        {list}
      </>}
    </div>
    <footer className="kun-sources-actions">
      {original && <a href={original} target="_blank" rel="noopener noreferrer">
        {event?.url ? t('查看原始事件') : t('前往原管理界面')}</a>}
      {event && <button type="button" onClick={() => {
        const text = t('请根据引用事件，先核对原始情况并给出建议。')
        onCompose(text, { id: event.id, intent: text })
      }}>{t('引用到对话')}</button>}
      <button type="button" onClick={onSchedule}>{t('自动化任务')}</button>
    </footer>
  </Dialog>
}

export function MonitoringOptions({ request, onCompose, onClose }: {
  request: MonitoringRequest; onCompose: Compose; onClose: () => void
}) {
  const subject = JSON.stringify(request.subject)
  const choices = [
    { label: t('定期让模型检查'), detail: t('每次运行会消耗模型额度，并沿用该会话已有的来源权限。发送前可补充频率、时区和通知条件。'),
      draft: t('请用 DSH 的自动化任务定期让模型检查以下对象：{0}\n请先和我核对来源、频率、时区与通知条件，再创建任务。', subject) },
    { label: t('开发专用插件'), detail: t('需开发并维护事件接入，启用前核对读取权限。若来源提供事件接口，可减少定期模型调用。'),
      draft: t('请为以下监测对象开发专用 DSH 插件：{0}\n先核对可用事件接口、权限范围与维护成本。', subject) },
  ]
  return <Dialog title={t('选择监测方式')} onClose={onClose}>
    <div className="kun-sources-main">
      <div className="kun-sources-event"><h3>{request.subject}</h3><p>{request.reason}</p></div>
      {choices.map(({label, detail, draft}, index) => <button key={index} type="button" className="kun-sources-entry"
        onClick={() => { onClose(); onCompose(draft) }}><span><b>{label}</b><small>{detail}</small></span></button>)}
    </div>
    <footer className="kun-sources-actions"><button type="button" onClick={onClose}>{t('取消')}</button></footer>
  </Dialog>
}

export function SourceNotices({ events, onOpen }: { events: readonly SourceEvent[]; onOpen: () => void }) {
  const seen = useRef(new Set(events.map(event => event.id)))
  const [latest, setLatest] = useState<SourceEvent>()
  useEffect(() => {
    const incoming = events.filter(event => !seen.current.has(event.id))
    incoming.forEach(event => seen.current.add(event.id))
    const notice = incoming.find(event => event.kind === 'notice')
    if (notice) setLatest(notice)
  }, [events])
  useEffect(() => {
    if (!latest) return
    const hide = setTimeout(() => setLatest(undefined), 5000)
    return () => clearTimeout(hide)
  }, [latest])
  return latest && events.some(event => event.id === latest.id) && <div className="kun-source-notice" role="status">
    <button type="button" onClick={() => { setLatest(undefined); onOpen() }}>{latest.title}</button>
  </div>
}
