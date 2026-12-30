import { t, localeTag } from '../client/i18n.js'
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RequestDetails, RequestStatus, requestSummary, answerLabel, outcomeLabels, requestLabels, type RequestRendering, type RequestTask } from './cards.js'
import type { Answer, Outcome } from './model.js'
import type { RequestHealth, RequestRow } from './source.js'

export type Filter = 'all' | 'pending' | 'checking' | 'deferred' | 'running' | 'completed'
const filters: Record<Filter, string> = {
  get all() { return t('全部') },
  get pending() { return t('待处理') },
  get checking() { return t('待核对') },
  get deferred() { return t('已暂缓') },
  get running() { return t('进行中') },
  get completed() { return t('已结束') },
}

export interface QueueRow {
  readonly row: RequestRow
  readonly task: RequestTask
  readonly deferred: boolean
  readonly native: boolean
}

interface InboxItem {
  readonly task: RequestTask
  readonly entry?: QueueRow
  readonly state: Exclude<Filter, 'all'>
}

interface Selection extends QueueRow {
  readonly answer: Answer
}

export function RequestInbox({ rows, tasks, rendering, onClose, initial, health, statusText, prioritize, moveLast, setDeferred }: {
  initial: Filter
  health: RequestHealth
  statusText: string
  prioritize: (row: RequestRow) => void
  moveLast: (row: RequestRow) => void
  setDeferred: (row: RequestRow, deferred: boolean) => void
  rows: readonly QueueRow[]
  tasks: readonly RequestTask[]
  rendering: RequestRendering
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const submitting = useRef(false)
  const [filter, setFilter] = useState<Filter>(initial)
  const [workspaceId, setWorkspace] = useState('')
  const [choices, setChoices] = useState<ReadonlyMap<number, Selection>>(new Map())
  const [review, setReview] = useState(false)
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<readonly { choice: Selection; outcome: Outcome }[]>([])
  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const pendingIds = new Set(rows.flatMap(({ row }) => row.observation ? [] : [row.sessionId]))
  const liveVersions = new Set(rows.filter(entry => !entry.native && !entry.deferred && health === 'ready').map(({ row }) => row.version))
  const workspaces = new Map([...tasks, ...rows.map(entry => entry.task)].flatMap(task => task.workspaceId ? [[task.workspaceId, task.workspaceTitle || t('项目不可用')]] : []))
  const items: InboxItem[] = [
    ...rows.map(entry => ({ entry, task: entry.task, state: entry.row.observation ? 'checking' as const : entry.deferred ? 'deferred' as const : 'pending' as const })),
    ...tasks.flatMap(task =>
      task.state !== 'idle' && (task.state !== 'running' || !task.requestOwner || task.sessionId === undefined || !pendingIds.has(task.sessionId))
        ? [{ task, state: task.state }]
        : []),
  ]
  const groups = new Map<string, InboxItem[]>()
  const counts: Record<Filter, number> = { all: 0, pending: 0, checking: 0, deferred: 0, running: 0, completed: 0 }
  const tickets = new Set<string>()
  const sessions = new Set<string>()
  const requestCount = rows.filter(({row,task,deferred})=>!row.observation && !deferred &&
    (!workspaceId || task.workspaceId===workspaceId)).length
  for (const item of items) {
    if (workspaceId && item.task.workspaceId !== workspaceId) continue
    if (item.task.groupId) tickets.add(item.task.groupId)
    else if (item.task.sessionId) sessions.add(item.task.sessionId)
    counts.all = tickets.size + sessions.size
    counts[item.state] += 1
    if (filter !== 'all' && filter !== item.state) continue
    const group = item.task.groupId ? 'ticket:'+item.task.groupId : 'session:'+item.task.sessionId
    const groupItems = groups.get(group)
    if (groupItems) groupItems.push(item)
    else groups.set(group, [item])
  }
  const close = (): void => { if (!submitting.current) onClose() }
  const openSession = (sessionId: SessionId): void => {
    close()
    rendering.openSession(sessionId)
  }
  const choose = (entry: QueueRow, answer: Answer): Promise<void> => {
    if (!submitting.current && !entry.deferred && !entry.native && rendering.source.canAnswer(entry.row)) {
      setChoices(previous => new Map(previous).set(entry.row.version, { ...entry, answer }))
    }
    return Promise.resolve()
  }
  const remove = (version: number): void => {
    setChoices(previous => {
      const next = new Map(previous)
      next.delete(version)
      return next
    })
  }
  const submit = async (): Promise<void> => {
    if (submitting.current || choices.size === 0 || health !== 'ready') return
    submitting.current = true
    setBusy(true)
    setResults([])
    try {
      for (const choice of choices.values()) {
        let outcome: Outcome
        try { outcome = liveVersions.has(choice.row.version) ? await rendering.source.answer(choice.row, choice.answer) : 'expired' }
        catch { outcome = 'failed' }
        setResults(previous => [...previous, { choice, outcome }])
      }
    } finally {
      setChoices(new Map())
      setReview(false)
      setBusy(false)
      submitting.current = false
    }
  }
  return <dialog ref={dialog} className="kun-request-inbox" aria-label={t('任务收件箱')}
    onCancel={event => { event.preventDefault(); close() }}>
    <header className="kun-request-inbox-head">
      <h2>{t('任务收件箱')}</h2>
      <button type="button" aria-label={t('关闭任务收件箱')} onClick={close} disabled={busy}>×</button>
    </header>
    <div className="kun-request-inbox-body">
      {statusText && <p className="kun-request-note" role="status"><span>{statusText}</span>
        {health !== 'ready' && <button type="button" onClick={rendering.source.retry}>{t('重新同步')}</button>}
      </p>}
      {review ? <>
        <h3>{t('核对逐项决定')}</h3>
        {[...choices.values()].map(({ row, task, answer }) => <div className="kun-request-review" key={row.version}>
          <div>
            <strong>{task.title}</strong>
            <p className="kun-request-note">{task.workspaceTitle || t('普通会话')} · {requestLabels[row.kind]}</p>
          </div>
          <p>{answerLabel(answer)}</p>
          <div className="kun-request-review-state">
            {!liveVersions.has(row.version) && <span className="kun-request-note">{outcomeLabels.expired}</span>}
            <button type="button" disabled={busy} onClick={() => { remove(row.version) }}>{t('移除')}</button>
          </div>
        </div>)}
      </> : <>
        {health==='ready' && <p className="kun-request-note">{t('{0} 个委托 · {1} 个待处理请求', tickets.size, requestCount)}{sessions.size>0 && t(' · 另有 {0} 个会话', sessions.size)}</p>}
        <div className="kun-request-inbox-filters">
          {(Object.keys(filters) as Filter[]).map(value => <button type="button" aria-pressed={filter === value}
            key={value} onClick={() => { setFilter(value) }}>{filters[value]} {health === 'ready' ? counts[value] : undefined}</button>)}
          <label aria-label={t('按项目筛选')}><select value={workspaceId} onChange={event => { setWorkspace(event.currentTarget.value) }}>
            <option value="">{t('所有项目')}</option>
            {[...workspaces].map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select></label>
        </div>
        {health === 'ready' && filter === 'pending' && counts.pending > 0 &&
          <p className="kun-request-note">{t('在此逐项选择决定，核对后统一提交。')}</p>}
        {health === 'ready' && groups.size === 0 && <p className="kun-request-note">{t('当前筛选下没有任务。')}</p>}
        {[...groups].map(([key, group]) => <details className="kun-request-group" key={key}
          open={group.some(item => item.state === 'pending') || group.length === 1}>
          <summary><strong>{group[0].task.groupTitle || group[0].task.title}</strong>
            <span>{[...new Set(group.map(item=>item.task.workspaceTitle || t('普通会话')))].join(t('、'))} · {t('{0} 项', group.length)}</span>
          </summary>
          {group.map(({ task, entry, state }, index) => {
            const request = entry?.row
            const movable = entry && rows.some(other => other.row !== entry.row && !other.native && !other.deferred &&
              !other.row.observation && other.row.kind === entry.row.kind)
            const selected = request && liveVersions.has(request.version) && choices.get(request.version)
            const live = health === 'ready' && !busy && (!request || rendering.source.answerStatus(request) !== 'submitting')
            return <article key={request?.version ?? task.id ?? task.sessionId ?? index} className="kun-request-inbox-item">
              <div className="kun-request-line">
                {task.sessionId ? <button type="button" disabled={!live} onClick={() => { openSession(task.sessionId!) }}>
                  {[task.workspaceTitle, task.title].filter(Boolean).join(' / ')} ↗
                </button> : <span>{task.title}</span>}
                {!request && task.id && task.state==='completed' && <button type="button" disabled={!live}
                  onClick={()=>{ close(); rendering.openResult(task.id!) }}>{t('查看原件')}</button>}
                {request?.observation
                  ? <span className="kun-request-note">{request.observation === 'sampled' ? t('上次状态 · {0}', requestLabels[request.kind]) : t('请求状态待核对')}</span>
                  : entry ? <RequestStatus kind={entry.row.kind} deferred={entry.deferred} />
                  : <span className="kun-request-note">{task.resultLabel ?? filters[state]}</span>}
              </div>
              {task.updateMessage && <div className="kun-request-note">{task.updateMessage}</div>}
              {!request && task.at && <div className="kun-request-metadata">
                <time dateTime={new Date(task.at).toISOString()}>{new Date(task.at).toLocaleString(localeTag())}</time>
              </div>}
              {request && <div className="kun-request-metadata">
                <span>{health === 'ready' && requestSummary(rendering.ctx, request.request)}</span>
                <time dateTime={new Date(request.observedAt).toISOString()}>{new Date(request.observedAt).toLocaleTimeString(localeTag())}</time>
              </div>}
              {entry?.row.ticket && !entry.native && live && <div className="kun-request-actions">
                {entry.deferred
                  ? <button type="button" onClick={() => { setDeferred(entry.row, false) }}>{t('恢复处理')}</button>
                  : <>
                    {movable && <>
                      <button type="button" onClick={() => { prioritize(entry.row) }}>{t('优先处理')}</button>
                      <button type="button" onClick={() => { moveLast(entry.row) }}>{t('移到队尾')}</button>
                    </>}
                    {entry.row.kind === 'question' && rendering.source.canAnswer(entry.row) &&
                      <button type="button" onClick={() => { remove(entry.row.version); setDeferred(entry.row, true) }}>{t('暂缓')}</button>}
                  </>}
              </div>}
              {entry && !request?.observation && !entry.deferred && live && (entry.native
                ? <p className="kun-request-note">{t('请在当前 Kun 对话的原生卡片处理。')}</p>
                : <details className="kun-request-inbox-details">
                  <summary>{t('请求详情')}</summary>
                  <RequestDetails rendering={rendering} row={entry.row} onChoose={answer => choose(entry, answer)}
                    staged={selected ? selected.answer : undefined} staging />
                </details>)}
              {selected && <div className="kun-request-actions">
                <span>{t('已选 {0}', answerLabel(selected.answer))}</span>
                <button type="button" onClick={() => { remove(selected.row.version) }}>{t('撤回选择')}</button>
              </div>}
            </article>
          })}
        </details>)}
      </>}
      {results.length > 0 && <section className="kun-request-results" aria-label={t('提交结果')} role="status">
        {results.map(({ choice, outcome }) => <div key={choice.row.version} className="kun-request-line">
          <span>{choice.task.title} · {answerLabel(choice.answer)}</span><strong>{outcomeLabels[outcome]}</strong>
        </div>)}
      </section>}
    </div>
    <footer className="kun-request-inbox-foot">
      <button type="button" disabled={busy} onClick={() => { if (review) setReview(false); else close() }}>
        {review ? t('返回选择') : t('关闭')}
      </button>
      {review ? <button type="button" data-primary="true" disabled={busy || choices.size === 0 || health !== 'ready'}
        onClick={() => { void submit() }}>{busy ? t('提交中…') : t('逐条提交')}</button>
        : <button type="button" data-primary="true" disabled={choices.size === 0}
          onClick={() => { setReview(true) }}>{t('核对已选 {0} 项', choices.size)}</button>}
    </footer>
  </dialog>
}
