import { t } from '../client/i18n.js'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RequestDetails, RequestStatus, outcomeLabels, requestLabels, type RequestRendering, type RequestTask } from './cards.js'
import { RequestInbox, type QueueRow, type Filter } from './inbox.js'
import { queueOrder, queuePriority, type Answer, type Outcome } from './model.js'
import { RequestSource, type RequestRow } from './source.js'
import './requests.css'

export type { RequestTask } from './cards.js'

type Options = Omit<RequestRendering, 'source'> & {
  readonly activeSession: SessionId
  readonly tasks: readonly RequestTask[]
}

// Pause only a native version verified within the current connection.
const deferredRequests = new WeakMap<object, { generation: object; binding: object; version: string }>()
const versionOf = (ticket: NonNullable<RequestRow['ticket']>): string => JSON.stringify([ticket.channel, ticket.revision])

export function useRequests({ ctx, activeSession, tasks, openSession, openResult, SessionProvider, renderFactorySlot }: Options) {
  const source = useMemo(() => new RequestSource(ctx), [ctx])
  const { rows, health, questionSessions } = useSyncExternalStore(source.subscribe, source.getSnapshot)
  const runningKey = JSON.stringify(tasks.flatMap(task =>
    task.state === 'running' && task.sessionId ? [task.sessionId] : []).sort())
  useEffect(() => source.start(), [source])
  useEffect(() => {
    source.setRunning(JSON.parse(runningKey) as SessionId[])
  }, [source, runningKey])

  const bySession = new Map(tasks.flatMap(task => task.sessionId && task.requestOwner ? [[task.sessionId, task]] : []))
  bySession.set(activeSession, { sessionId: activeSession, title: t('Kun · 当前对话'), requestOwner: true, state: 'idle' })
  const byVersion = new Map<number, QueueRow>()
  for (const row of rows) {
    const task = bySession.get(row.sessionId)
    if (!task) continue
    const native = row.sessionId === activeSession
    const ticket = row.ticket
    const saved = ticket && deferredRequests.get(ticket.request)
    const deferred = row.kind === 'question' && !native && ticket !== undefined && saved?.generation === ticket.generation &&
      saved.binding === ticket.binding && saved.version === versionOf(ticket)
    byVersion.set(row.version, { row, task, deferred, native })
  }
  const present = [...byVersion.keys()].sort((first, second) => first - second)
  const [order, setOrder] = useState<number[]>([])
  const [, recalculateDeferred] = useState(0)
  const [collapsed, setCollapsed] = useState(false)
  const [inboxOpen, setInboxOpen] = useState<Filter>()
  const [notice, setNotice] = useState<Outcome | ''>('')
  const [arrival, setArrival] = useState<number>()
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const ids = queueOrder(order, present)
  const entries = ids.flatMap(id => byVersion.get(id) ?? []).sort((a, b) => queuePriority(a) - queuePriority(b))
  const pending = entries.filter(entry => !entry.deferred)
  const queue = pending.filter(entry => !entry.native)
  const questions = JSON.stringify((questionSessions ?? []).filter(id => bySession.has(id)).sort())
  const retained = useMemo(() => new Map<SessionId, () => void>(), [source])
  useEffect(() => () => {
    retained.forEach(release => release())
    retained.clear()
  }, [retained])
  useEffect(() => {
    const ids = new Set<SessionId>(health === 'ready' ? JSON.parse(questions) : [])
    for (const [id, release] of retained) {
      if (ids.has(id)) continue
      retained.delete(id)
      release()
    }
    for (const id of ids) {
      if (retained.has(id) || !ctx.sessions.list.getSnapshot().ids.includes(id)) continue
      let ref: SessionReference
      try { ref = ctx.sessions.retain(id, { source: 'kunRequest' }) }
      catch { continue } // A disappearing source cannot supply a live request channel.
      retained.set(id, () => ref.release())
      void ref.ready.catch(() => { /* No local channel without a live binding. */ })
    }
  }, [ctx, health, questions, retained])
  const liveCount = pending.filter(({ row }) => !row.observation).length
  const unchecked = pending.length - liveCount
  // Host membership can change before the native catalog catches up. Keep
  // only the committed total, never stale cards or their authorization.
  const confirmed = useRef<{source:RequestSource; count:number} | null>(null)
  useLayoutEffect(() => {
    if (health === 'ready') confirmed.current = { source, count: liveCount }
  }, [source, health, liveCount])
  const previous = confirmed.current?.source === source ? confirmed.current.count : undefined
  const hasSnapshot = health === 'ready' || previous !== undefined
  const count = health === 'ready' ? liveCount : previous ?? 0
  const statusText = health === 'ready' ? (unchecked > 0 ? t('{0} 个会话的请求状态待核对', unchecked) : '') :
    `${health === 'disconnected' ? t('连接已断开') : t('正在同步')} · ${hasSnapshot ? t('上次待处理 {0} 项', count) : t('待处理数量未知')}`
  const actionableQueue = queue.filter(({ row }) => !row.observation)
  const active = actionableQueue[0] ?? queue[0]
  const firstObserved = active ? Math.min(...queue.map(({ row }) => row.observedAt)) : undefined
  const anchor = firstObserved === undefined ? undefined : arrival ?? firstObserved

  const flash = (copy: Outcome): void => {
    clearTimeout(timer.current)
    setNotice(copy)
    timer.current = setTimeout(() => { setNotice('') }, 3500)
  }

  useEffect(() => () => { clearTimeout(timer.current) }, [])
  useEffect(() => {
    setArrival(previous => firstObserved === undefined ? undefined : previous ?? firstObserved)
    if (firstObserved === undefined) setCollapsed(false)
  }, [firstObserved])

  const presentKey = JSON.stringify(present)
  useEffect(() => {
    setOrder(previous => queueOrder(previous, JSON.parse(presentKey) as number[]))
  }, [presentKey])

  const render = { ctx, source, openSession, openResult, SessionProvider, renderFactorySlot }
  const submit = async (row: RequestRow, answer: Answer): Promise<void> => {
    clearTimeout(timer.current)
    setNotice('')
    const outcome = await source.answer(row, answer)
    flash(outcome)
    if (outcome === 'failed') throw new Error(outcomeLabels[outcome])
  }
  const openInbox = (): void => { setInboxOpen(count > 0 ? 'pending' : unchecked > 0 ? 'checking' : 'all') }
  const prioritize = (row: RequestRow): void => { setOrder([row.version, ...ids.filter(item => item !== row.version)]) }
  const moveLast = (row: RequestRow): void => { setOrder([...ids.filter(item => item !== row.version), row.version]) }
  const setDeferred = (row: RequestRow, deferred: boolean): void => {
    const ticket = row.ticket
    if (row.kind !== 'question' || ticket === undefined || row.sessionId === activeSession || !source.canAnswer(row)) return
    if (deferred) {
      deferredRequests.set(ticket.request, { generation: ticket.generation, binding: ticket.binding, version: versionOf(ticket) })
    } else {
      deferredRequests.delete(ticket.request)
    }
    recalculateDeferred(previous => previous + 1)
  }

  return {
    anchor, count, notice: notice && outcomeLabels[notice], health, hasSnapshot, statusText, openInbox, retry: source.retry,
    pendingIds: new Set<string>(entries.flatMap(({ row }) => row.observation ? [] : [row.sessionId])),
    archivedRequest(id: string) {
      const row = entries.find(item => item.row.sessionId === id)?.row
      if (!row) return null
      return <section className="kun-request-queue kun-scroll" aria-label={t('原会话当前请求')}>
        <header className="kun-request-line"><strong>{t('原会话当前请求')}</strong><span>{row.observation ? t('待核对') : requestLabels[row.kind]}</span></header>
        {health === 'ready' && !row.observation ? <RequestDetails key={row.version} rendering={render} row={row} onChoose={answer => submit(row, answer)} />
          : <p className="kun-request-note">{statusText}</p>}
      </section>
    },
    queue: queue.length > 0 && <section className="kun-request-queue" aria-label={t('跨会话待处理队列')}>
      <header className="kun-request-line">
        <button type="button" aria-expanded={!collapsed} onClick={() => { setCollapsed(!collapsed) }}>
          <strong>{actionableQueue.length > 0 ? t('待处理') : t('请求状态待核对')}</strong>
          {health === 'ready' && actionableQueue.length > 0 && <span className="kun-request-count">{actionableQueue.length}</span>}{collapsed ? ' ▾' : ' ▴'}
        </button>
        {collapsed && active && <span className="kun-request-note">{active.task.title}</span>}
        {statusText && <span className="kun-request-note">{statusText}</span>}
      </header>
      {!collapsed && queue.map(({ row, task }) => {
        const expanded = row === active?.row && !row.observation
        const submitting = source.answerStatus(row) === 'submitting'
        const title = [task.workspaceTitle, task.title].filter(Boolean).join(' / ')
        return <article className="kun-request-item" key={row.version}>
          <div className="kun-request-line">
            {expanded || row.observation || row.kind !== active?.row.kind ? <button type="button" disabled={health !== 'ready'} onClick={() => { openSession(row.sessionId) }}>{title} ↗</button>
              : <button type="button" aria-label={t('优先处理 {0}', title)} disabled={health !== 'ready'}
                onClick={() => { prioritize(row) }}>{title}</button>}
            {row.observation
              ? <span className="kun-request-note">{row.observation === 'sampled' ? t('上次状态 · {0}', requestLabels[row.kind]) : t('请求状态待核对')}</span>
              : <RequestStatus kind={row.kind} />}
          </div>
          {row.observation && <p className="kun-request-note">{t('请求详情在原会话中。')}</p>}
          {expanded && health === 'ready' && <>
            <RequestDetails rendering={render} row={row} onChoose={answer => submit(row, answer)} />
            <div className="kun-request-actions">
              {actionableQueue.some(item => item.row !== row && item.row.kind === row.kind) && <button type="button" disabled={submitting} onClick={() => { moveLast(row) }}>{t('移到队尾')}</button>}
              {row.kind === 'question' && row.ticket && <button type="button" disabled={!source.canAnswer(row)} onClick={() => { setDeferred(row, true) }}>{t('暂缓')}</button>}
            </div>
          </>}
        </article>
      })}
    </section>,
    inbox: inboxOpen && <RequestInbox initial={inboxOpen} rows={entries} tasks={tasks} rendering={render}
      health={health} statusText={statusText} prioritize={prioritize} moveLast={moveLast} setDeferred={setDeferred}
      onClose={() => { setInboxOpen(undefined) }} />,
  }
}
