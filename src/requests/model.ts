import type { ApprovalDecision, PendingApproval } from '@deepseek-ai/dsh-client-ui-approval/client'
import type { PendingQuestion, QuestionAnswer } from '@deepseek-ai/dsh-client-ui-user-questions/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

export type NativeRequest = PendingApproval | PendingQuestion
export type RequestKind = 'approval' | 'question' | 'plan-review' | 'other'
export type Answer = { approval: ApprovalDecision } | QuestionAnswer | { revisePlan: true }
export type Outcome = 'accepted' | 'expired' | 'checking' | 'failed' | 'unavailable' | 'syncing'
export type Channel = 'waterfall' | 'rpc' | 'none'

export interface RequestTicket {
  readonly request: NativeRequest
  readonly sessionId: SessionId
  readonly generation: object
  readonly binding: object
  readonly channel: Channel
  readonly revision: string
}

interface CurrentRequest {
  generation(): object | undefined
  binding(sessionId: SessionId): object | undefined
  request(sessionId: SessionId): NativeRequest | undefined
  canReply(sessionId: SessionId): boolean
}

export function requestKind(request: NativeRequest): RequestKind {
  if (request.kind !== 'approval') {
    if (request.questions.some(item => item.intent?.kind === 'approval')) return 'approval'
    if (request.questions.some(item => item.intent?.kind === 'plan-review')) return 'plan-review'
  }
  return request.kind
}

const priorities = { approval: 0, 'plan-review': 1, question: 2, other: 3 }

export function queuePriority({ row, deferred }: { row: { kind: RequestKind; observation?: string }; deferred: boolean }): number {
  return row.observation ? 5 : deferred ? 4 : priorities[row.kind]
}

export function isExpired(request: NativeRequest): boolean {
  if (request.kind === 'approval') return !request.answerable
  const snapshot = request.snapshot()
  return snapshot.closed || request.review !== undefined || snapshot.autoReject?.remainingMs === 0 ||
    (snapshot.countdown?.running === true && snapshot.countdown.remainingMs === 0)
}

export function requestChannel(request: NativeRequest): Channel {
  if (isExpired(request)) return 'none'
  return request.kind === 'approval' ? 'waterfall' : request.snapshot().channel
}

export function requestRevision(request: NativeRequest): string {
  return request.kind === 'approval'
    ? JSON.stringify([request.key, request.toolName, request.callId, request.reason, request.displayReason])
    : JSON.stringify([request.kind, request.key, request.callId, request.questions, request.dismissal])
}

const inFlight = new WeakSet<NativeRequest>()
const submitted = new WeakMap<NativeRequest, string>()

export function isSubmitting(request: NativeRequest): boolean {
  return inFlight.has(request)
}

function decisionVersion(ticket: RequestTicket): string {
  return JSON.stringify([ticket.channel, ticket.revision])
}

export function eligibility(ticket: RequestTicket, current: CurrentRequest): Outcome | undefined {
  const { request, sessionId, generation, binding, channel, revision } = ticket
  if (generation !== current.generation() || binding !== current.binding(sessionId) ||
      request !== current.request(sessionId) || request.sessionId !== sessionId ||
      revision !== requestRevision(request) || channel !== requestChannel(request)) return 'expired'
  if (channel === 'none' || (channel === 'rpc' && !current.canReply(sessionId))) return 'unavailable'
  if (inFlight.has(request) || submitted.get(request) === decisionVersion(ticket)) return 'checking'
}

/** Use the card's sole native channel. A waterfall settlement only confirms local submission. */
export async function respond(ticket: RequestTicket, answer: Answer, current: CurrentRequest): Promise<Outcome> {
  const unavailable = eligibility(ticket, current)
  if (unavailable !== undefined) return unavailable

  const { request, channel } = ticket
  inFlight.add(request)
  try {
    if (request.kind === 'approval') {
      if (!('approval' in answer) || (answer.approval !== 'allowed-once' && answer.approval !== 'rejected')) return 'failed'
      await request.answer(answer.approval)
    } else if ('revisePlan' in answer) {
      if (request.kind !== 'plan-review' || request.dismissal !== 'cancel' || channel !== 'waterfall') return 'failed'
      await request.dismiss()
    } else {
      if (!('answers' in answer) || !validQuestionAnswer(request, answer)) return 'failed'
      await request.answer(answer)
    }
    submitted.set(request, decisionVersion(ticket))
    return channel === 'rpc' ? 'accepted' : 'checking'
  } catch {
    if (ticket.generation !== current.generation()) {
      submitted.set(request, decisionVersion(ticket))
      return 'checking'
    }
    const latest = eligibility(ticket, current)
    return latest === 'expired' || latest === 'unavailable' ? latest : 'failed'
  } finally {
    inFlight.delete(request)
  }
}

function validQuestionAnswer(request: PendingQuestion, answer: QuestionAnswer): boolean {
  if (request.questions.length !== answer.answers.length) return false
  return request.questions.every((item, index) => {
    const entry = answer.answers[index]
    if (!entry || entry.id !== item.id || new Set(entry.selected).size !== entry.selected.length) return false
    if (!item.multiSelect && (entry.selected.length > 1 || (entry.selected.length === 1 && entry.custom !== undefined))) return false
    if (item.intent && (entry.custom !== undefined || entry.selected.length !== 1)) return false
    return entry.selected.every(label => item.options?.some(option => optionValue(item, option.label) === label) === true)
  })
}

export function optionValue(item: PendingQuestion['questions'][number], label: string): string {
  if (item.intent) return label
  const value = label.replace(/\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i, '')
  return item.options?.some(option => option.label === value) ? label : value
}

export function queueOrder<T>(previous: readonly T[], present: readonly T[]): T[] {
  const current = new Set(present)
  const seen = new Set(previous)
  return [...previous.filter(item => current.has(item)), ...present.filter(item => !seen.has(item))]
}
