import { t } from '../client/i18n.js'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { StateDot, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ApprovalCardInput, PendingApproval } from '@deepseek-ai/dsh-client-ui-approval/client'
import type { PendingQuestion, QuestionAnswer } from '@deepseek-ai/dsh-client-ui-user-questions/client'
import type { RenderFactorySlot, SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { optionValue, type Answer, type Outcome, type RequestKind } from './model.js'
import type { RequestRow, RequestSource } from './source.js'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    kunRequest: unknown
  }
}

export interface RequestTask {
  readonly id?: string
  readonly sessionId?: SessionId
  readonly resultLabel?: string
  readonly updateMessage?: string
  readonly at?: number
  readonly requestOwner?: boolean
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  readonly title: string
  readonly state: 'running' | 'completed' | 'checking' | 'idle'
  readonly groupId?: string
  readonly groupTitle?: string
}

export interface RequestRendering {
  readonly openResult: (id:string) => void
  readonly ctx: Context
  readonly source: RequestSource
  readonly openSession: (sessionId: SessionId) => void
  readonly SessionProvider: SessionProviderComponent
  readonly renderFactorySlot: RenderFactorySlot
}

export const requestLabels: Record<RequestKind, string> = {
  get approval() { return t('待审批') },
  get question() { return t('待回答') },
  get 'plan-review'() { return t('计划待审') },
  get other() { return t('需要处理') },
}

export function RequestStatus({ kind, deferred = false }: { kind: RequestKind; deferred?: boolean }) {
  const label = deferred ? t('已暂缓 · {0}', requestLabels[kind]) : requestLabels[kind]
  return <Tooltip label={label} side="bottom" delayMs={500} portal>
    <span className="kun-request-status">
      <span aria-hidden="true"><StateDot state={deferred ? 'idle' : 'warning'} size={7} /></span>
      {label}
    </span>
  </Tooltip>
}

export const outcomeLabels: Record<Outcome, string> = {
  get accepted() { return t('原会话已接收') },
  get expired() { return t('请求已过期或变更') },
  get checking() { return t('已提交，等待核对') },
  get failed() { return t('提交失败，请在原会话核对') },
  get unavailable() { return t('请在原会话处理') },
  get syncing() { return t('正在同步，暂不能提交') },
}

export function answerLabel(answer: Answer): string {
  if ('approval' in answer) return answer.approval === 'allowed-once' ? t('允许一次') : t('拒绝')
  if ('revisePlan' in answer) return t('要求修改')
  return answer.answers.map(item => [...item.selected, item.custom].filter(Boolean).join(t('、')) || t('跳过')).join(' · ')
}

interface CardProps {
  readonly rendering: RequestRendering
  readonly row: RequestRow
  readonly onChoose: (answer: Answer) => Promise<void>
  readonly staged?: Answer
  readonly staging?: boolean
}

export function RequestDetails(props: CardProps) {
  const { rendering, row } = props
  const request = row.request
  if (!request) return <p className="kun-request-note">{t('请求详情在原会话中。')}</p>
  if (request.kind === 'approval') return <ApprovalDetails {...props} request={request} />
  return <QuestionDetails {...props} request={request} key={row.version} />
}

export function requestSummary(ctx: Context, request: RequestRow['request']) {
  if (!request) return
  if (request.kind === 'approval') {
    return (request.displayReason === undefined ? request.reason : ctx.locale.resolveText(request.displayReason))
      ?? request.toolName
  }
  const item = request.questions[0]
  return item?.intent?.kind === 'approval' && item.intent.display
    ? ctx.locale.resolveText(item.intent.display.question)
    : item?.question
}

function ApprovalDetails({ rendering, row, request, onChoose, staged, staging }: CardProps & { request: PendingApproval }) {
  const { ctx, source, SessionProvider, renderFactorySlot } = rendering
  const [ready, setReady] = useState<{ row: RequestRow; reference: SessionReference }>()
  useEffect(() => {
    if (row.ticket === undefined || ctx.sessions.binding(request.sessionId) !== row.ticket.binding) return
    const reference = ctx.sessions.retain(request.sessionId, {
      source: 'kunRequest',
      connection: request.callId !== undefined,
      facets: request.callId !== undefined ? { conversation: true } : undefined,
    })
    let active = true
    void reference.ready.then(binding => {
      if (active && binding === row.ticket?.binding) setReady({ row, reference })
    }, () => {})
    return () => {
      active = false
      reference.release()
    }
  }, [ctx, request, row])

  const reason = requestSummary(ctx, request) ?? request.toolName
  const status = source.answerStatus(row)
  const fallback = <p className="kun-request-note">{reason} · {status === 'submitting' ? t('提交中…')
    : status ? outcomeLabels[status] : t('请在原会话处理。')}</p>
  if (ready?.row !== row || !source.canAnswer(row)) return fallback
  const input: ApprovalCardInput = {
    requestKey: `kun:${row.version}:${staging ? 'review' : 'inline'}:${staged && 'approval' in staged ? staged.approval : ''}`,
    title: reason,
    ...(request.callId === undefined ? {} : { callId: request.callId }),
    canAnswer: () => source.canAnswer(row),
    onAllow: () => onChoose({ approval: 'allowed-once' }),
    onReject: () => onChoose({ approval: 'rejected' }),
  }
  return <SessionProvider session={ready.reference} empty={() => fallback}>
    <ApprovalFactory renderFactorySlot={renderFactorySlot} input={input} fallback={fallback} />
  </SessionProvider>
}

/** Factory occurrence lives beneath the original Session scope so dsh-chat can render the correlated tool command. */
function ApprovalFactory({ renderFactorySlot, input, fallback }: {
  renderFactorySlot: RenderFactorySlot
  input: ApprovalCardInput
  fallback: ReactNode
}) {
  return <div className="kun-request-native">
    {renderFactorySlot('conversation.approval.card', input, { fallback })}
  </div>
}

type Draft = { labels: string[]; custom: string; skip: boolean }
const emptyDraft: Draft = { labels: [], custom: '', skip: false }

function QuestionDetails({ rendering, row, request, onChoose, staged, staging }: CardProps & { request: PendingQuestion }) {
  const snapshot = useSyncExternalStore(request.subscribe, request.getSnapshot)
  const [draft, setDraft] = useState<Record<string, Draft>>({})
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const status = rendering.source.answerStatus(row)
  const canAnswer = !busy && status === undefined
  const note = status === 'submitting' || busy ? t('提交中…') : status && outcomeLabels[status]
  const answer: QuestionAnswer = {
    answers: request.questions.map(item => {
      const value = draft[item.id] ?? emptyDraft
      const custom = value.custom.trim()
      return value.skip ? { id: item.id, selected: [] } : {
        id: item.id,
        selected: value.labels.map(label => optionValue(item, label)),
        ...(custom === '' ? {} : { custom }),
      }
    }),
  }
  const complete = request.questions.every((item, index) =>
    answer.answers[index].selected.length > 0 || answer.answers[index].custom !== undefined || draft[item.id]?.skip)
  const countdown = snapshot.autoReject ?? snapshot.countdown
  const submit = (choice: Answer): void => {
    if (sending.current || !rendering.source.canAnswer(row)) return
    sending.current = true
    setBusy(true)
    void onChoose(choice).catch(() => {}).finally(() => {
      sending.current = false
      setBusy(false)
    })
  }
  const edit = (id: string, update: (previous: Draft) => Draft): void => {
    setDraft(previous => ({ ...previous, [id]: update(previous[id] ?? emptyDraft) }))
  }
  if (request.kind === 'plan-review') {
    const item = request.questions[0]
    const approve = item.intent?.kind === 'plan-review' ? item.intent.approve : undefined
    const planDecision = (label: string): Answer => ({ answers: [{ id: item.id, selected: [label] }] })
    return <>
      <p>{item.question}</p>
      <details className="kun-request-plan" open>
        <summary>{t('计划全文')}</summary>
        <pre>{item.detail}</pre>
      </details>
      <div className="kun-request-actions">
        {request.dismissal === 'cancel' && snapshot.channel === 'waterfall' &&
          <button type="button" disabled={!canAnswer} onClick={() => { submit({ revisePlan: true }) }}>{t('要求修改')}</button>}
        {item.options?.map(option => <button type="button" key={option.label} title={option.description}
          disabled={!canAnswer} data-primary={option.label === approve}
          onClick={() => { submit(planDecision(option.label)) }}>{option.label}</button>)}
      </div>
      {note && <p className="kun-request-note">{note}</p>}
    </>
  }
  return <>
    {countdown && <p className="kun-request-note">{t('剩余 {0} 秒', Math.ceil(countdown.remainingMs / 1000))}</p>}
    {request.questions.map(item => {
      const value = draft[item.id] ?? emptyDraft
      const approval = item.intent?.kind === 'approval' ? item.intent : undefined
      const display = approval?.display
      return <fieldset key={item.id} disabled={!canAnswer} className="kun-request-question">
        <legend>{display ? rendering.ctx.locale.resolveText(display.question) : item.question}</legend>
        {item.header && <p className="kun-request-note">{item.header}</p>}
        {approval?.subject && <strong>{approval.subject.name}</strong>}
        {(display?.detail || item.detail) &&
          <pre>{display?.detail ? rendering.ctx.locale.resolveText(display.detail) : item.detail}</pre>}
        <div className="kun-request-options">
          {item.options?.map(option => <button type="button" aria-pressed={value.labels.includes(option.label)}
            key={option.label} onClick={() => { edit(item.id, previous => ({
              labels: item.multiSelect
                ? previous.labels.includes(option.label)
                  ? previous.labels.filter(label => label !== option.label)
                  : [...previous.labels, option.label]
                : [option.label],
              custom: item.multiSelect ? previous.custom : '',
              skip: false,
            })) }}>
            {option.label}{option.description && <span>{option.description}</span>}
          </button>)}
        </div>
        {!approval && <label>{t('自定义回答')}<textarea value={value.custom}
          onChange={event => {
            const custom = event.currentTarget.value
            edit(item.id, previous => ({ labels: item.multiSelect ? previous.labels : [], custom, skip: false }))
          }} /></label>}
        {!approval && <button type="button" aria-pressed={value.skip} onClick={() => {
          edit(item.id, previous => previous.skip ? emptyDraft : { ...emptyDraft, skip: true })
        }}>{t('跳过')}</button>}
      </fieldset>
    })}
    <div className="kun-request-actions">
      <button type="button" data-primary="true" disabled={!complete || !canAnswer}
        onClick={() => { submit(answer) }}>{staged ? t('更新选择') : staging ? t('加入核对') : t('提交回答')}</button>
      {note && <span className="kun-request-note">{note}</span>}
    </div>
  </>
}
