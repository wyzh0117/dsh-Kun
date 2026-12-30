import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/types'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  eligibility, isExpired, isSubmitting, requestChannel, requestKind, requestRevision, respond,
  type Answer, type NativeRequest, type RequestKind, type RequestTicket,
} from './model.js'

export interface RequestRow {
  readonly version: number
  readonly observedAt: number
  readonly sessionId: SessionId
  readonly kind: RequestKind
  readonly observation?: 'sampled' | 'unavailable'
  readonly request?: NativeRequest
  readonly ticket?: RequestTicket
}

export type RequestHealth = 'ready' | 'syncing' | 'disconnected'

interface RequestSnapshot {
  readonly rows: readonly RequestRow[]
  readonly health: RequestHealth
  readonly hasSnapshot: boolean
  readonly questionSessions?: readonly SessionId[]
}

type RequestContext = Pick<Context, 'sessions' | 'uiSession' | 'remote'>
const emptyRows: readonly RequestRow[] = []

export class RequestSource {
  private snapshot: RequestSnapshot = { rows: emptyRows, health: 'syncing', hasSnapshot: false }
  private serial = 0
  private readonly listeners = new Set<() => void>()
  private readonly access = new Map<SessionId, { visible: boolean; stop: () => void }>()
  private readonly questions = new Map<NativeRequest, () => void>()
  private readonly passive = new Map<SessionId, { kind: RequestKind; observedAt: number; observation: 'sampled' | 'unavailable' }>()
  private readonly streams = new Map<SessionId, () => void>()
  private running = new Set<SessionId>()
  private readonly connection: ConnectionHandle
  private generation: object | undefined
  private catalogGeneration: object | undefined
  private catalogRetry?: ReturnType<typeof setTimeout>
  private attempt?: object
  private failures = 0
  private readonly pendingBaselines = new Set<SessionId>()
  private active = false

  constructor(ctx: Context) {
    this.ctx = ctx
    this.connection = ctx.get('connection') as ConnectionHandle
  }

  private readonly ctx: RequestContext

  readonly getSnapshot = (): RequestSnapshot => this.snapshot

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  start(): () => void {
    this.active = true
    const stops = [
      this.connection.generation.subscribe(this.reconnect),
      this.connection.state.subscribe(this.refresh),
      this.ctx.uiSession.pendingInteractions.subscribe(this.refresh),
      this.ctx.sessions.list.subscribe(this.refresh),
    ]
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.verify)
      window.addEventListener('focus', this.verify)
      stops.push(() => {
        window.removeEventListener('online', this.verify)
        window.removeEventListener('focus', this.verify)
      })
    }
    this.reconnect()
    return () => {
      this.active = false
      this.attempt = undefined
      clearTimeout(this.catalogRetry)
      stops.forEach(stop => { stop() })
      this.stopStreams()
      this.questions.forEach(stop => { stop() })
      this.questions.clear()
      this.clearAccess()
      this.passive.clear()
      this.generation = undefined
      this.catalogGeneration = undefined
    }
  }

  private readonly reconnect = (): void => {
    const generation = this.connection.generation.getSnapshot()
    clearTimeout(this.catalogRetry)
    this.attempt = undefined
    this.failures = 0
    this.clearAccess()
    this.generation = generation
    this.catalogGeneration = undefined
    this.stopStreams()
    this.passive.clear()
    this.refresh()
    this.syncStreams()
    this.verify()
  }

  readonly retry = (): void => {
    if (!this.active) return
    if (!this.generation && this.connection.state.getSnapshot() === 'disconnected') this.connection.reconnect()
    else this.verify()
  }

  private readonly verify = (): void => {
    if (!this.active || this.attempt || !this.generation) return
    clearTimeout(this.catalogRetry)
    const attempt = this.attempt = {}
    void this.syncCatalog(this.generation, attempt)
  }

  private async syncCatalog(generation: object, attempt: object): Promise<void> {
    // DSH can retain ready after a failed refresh. Check Host membership and
    // source identity, even on the first pull. Exclude local presentation fields.
    const sessions = this.ctx.sessions
    let confirmed = false
    try {
      await sessions.refresh()
      if (attempt !== this.attempt) return
      const result = await this.ctx.remote.session.list({})
      if (attempt !== this.attempt) return
      const applied = sessions.list.getSnapshot()
      const remaining = new Set(applied.ids)
      confirmed = result.ok && applied.phase === 'ready' && result.value.items.every((item: SessionSummary) => {
        const local = applied.byId?.[item.sessionId]
        return remaining.delete(item.sessionId) && local?.cwd === item.cwd &&
          local?.parentId === item.parentSessionId && local?.running === item.running &&
          local?.updatedAt === item.updatedAt
      }) && remaining.size === 0
    } catch { /* A transport failure leaves the last trusted snapshot frozen. */ }
    if (attempt !== this.attempt) return
    this.attempt = undefined
    if (confirmed) {
      this.failures = 0
      this.catalogGeneration = generation
    } else {
      this.catalogGeneration = undefined
      this.catalogRetry = setTimeout(this.verify, Math.min(60000, 1000 * 2 ** this.failures++))
    }
    this.refresh()
  }

  setRunning(ids: readonly SessionId[]): void {
    this.running = new Set(ids)
    this.syncStreams()
    this.refresh()
  }

  private stopStreams(): void {
    for (const stop of this.streams.values()) stop()
    this.streams.clear()
    this.pendingBaselines.clear()
  }

  private syncStreams(): void {
    if (this.connection.generation.getSnapshot() === undefined) return
    for (const [id, stop] of this.streams) {
      if (this.running.has(id)) continue
      this.streams.delete(id)
      this.pendingBaselines.delete(id)
      stop()
    }
    for (const id of this.running) {
      if (!this.streams.has(id)) this.streams.set(id, this.watch(id))
    }
  }

  /** The passive observer only reads running catalogued Sessions. The Host enforces its resource grant. */
  private watch(sessionId: SessionId): () => void {
    return this.ctx.uiSession.whenAccess(sessionId, 'session/observeState', () => {
      this.pendingBaselines.add(sessionId)
      this.passive.set(sessionId, { kind: 'other', observedAt: Date.now(), observation: 'unavailable' })
      this.refresh()
      const abort = new AbortController()
      const lifetime = abort.signal
      const generation = this.connection.generation.getSnapshot()
      let retry: ReturnType<typeof setTimeout> | undefined
      let failures = 0
      const observe = async (): Promise<void> => {
        try {
          for await (const state of this.ctx.remote.session.observeState({ sessionId }, lifetime)) {
            if (lifetime.aborted || generation !== this.connection.generation.getSnapshot()) return
            failures = 0
            this.pendingBaselines.delete(sessionId)
            const kind = state.pendingInput[0]
            if (kind === undefined) {
              this.passive.delete(sessionId)
            } else {
              this.passive.set(sessionId, { kind, observedAt: Date.now(), observation: 'sampled' })
            }
            this.refresh()
          }
        } catch {
          // A failed observer cannot establish that the Session has no pending request.
        } finally {
          if (!lifetime.aborted && generation === this.connection.generation.getSnapshot()) {
            this.pendingBaselines.delete(sessionId)
            const last = this.passive.get(sessionId)
            this.passive.set(sessionId, {
              kind: last?.kind ?? 'other', observedAt: last?.observedAt ?? Date.now(), observation: 'unavailable',
            })
            retry = setTimeout(() => { void observe() }, Math.min(60000, 1000 * 2 ** failures++))
            this.refresh()
          }
        }
      }
      void observe()
      return () => {
        clearTimeout(retry)
        abort.abort()
        this.pendingBaselines.delete(sessionId)
        this.passive.delete(sessionId)
        this.refresh()
      }
    })
  }

  answerStatus(row: RequestRow): ReturnType<typeof eligibility> | 'submitting' {
    if (!this.active || this.snapshot.health !== 'ready') return 'syncing'
    if (!this.snapshot.rows.includes(row)) return 'expired'
    if (row.ticket === undefined) return 'unavailable'
    if (isSubmitting(row.ticket.request)) return 'submitting'
    return eligibility(row.ticket, this.current)
  }

  canAnswer(row: RequestRow): boolean {
    return this.answerStatus(row) === undefined
  }

  async answer(row: RequestRow, choice: Answer): ReturnType<typeof respond> {
    if (!this.active || this.snapshot.health !== 'ready') return 'syncing'
    if (!this.snapshot.rows.includes(row)) return 'expired'
    if (row.ticket === undefined) return 'unavailable'
    const response = respond(row.ticket, choice, this.current)
    this.publish({ ...this.snapshot })
    try { return await response }
    finally { this.refresh(); this.publish({ ...this.snapshot }) }
  }

  private readonly current = {
    generation: () => this.connection.generation.getSnapshot(),
    binding: (sessionId: SessionId) => this.ctx.sessions.binding(sessionId),
    request: (sessionId: SessionId) => this.access.get(sessionId)?.visible &&
      this.ctx.sessions.list.getSnapshot().ids.includes(sessionId)
      ? this.ctx.uiSession.pendingInteractions.getSnapshot().get(sessionId) : undefined,
    canReply: (sessionId: SessionId) => {
      let allowed = false
      const stop = this.ctx.uiSession.whenAccess(sessionId, 'userQuestions/answer', () => {
        allowed = true
        return () => { allowed = false }
      })
      const result = allowed
      stop()
      return result
    },
  }

  private clearAccess(): void {
    const entries = [...this.access.values()]
    this.access.clear()
    entries.forEach(entry => { entry.stop() })
  }

  // The original waterfall owns the decision channel. Observe permission to
  // display its Session separately, including when the source is no longer running.
  private syncAccess(ids: Set<SessionId>): void {
    for (const [id, entry] of this.access) {
      if (ids.has(id)) continue
      this.access.delete(id)
      entry.stop()
    }
    for (const id of ids) {
      if (this.access.has(id)) continue
      const entry = { visible: false, stop: (): void => {} }
      this.access.set(id, entry)
      let installing = true
      entry.stop = this.ctx.uiSession.whenAccess(id, 'session/observeState', () => {
        entry.visible = true
        if (!installing) this.refresh()
        return () => {
          entry.visible = false
          if (this.access.get(id) === entry) this.refresh()
        }
      })
      installing = false
    }
  }

  private readonly refresh = (): void => {
    if (!this.active) return
    const generation = this.generation
    if (generation === undefined || this.catalogGeneration !== generation ||
        this.ctx.sessions.list.getSnapshot().phase !== 'ready' ||
        (this.snapshot.health !== 'ready' && this.pendingBaselines.size > 0)) {
      const health = generation === undefined && (this.snapshot.hasSnapshot ||
        this.connection.state.getSnapshot() === 'disconnected') ? 'disconnected' : 'syncing'
      if (health !== this.snapshot.health) this.publish({ ...this.snapshot, health })
      return
    }
    const current = this.ctx.uiSession.pendingInteractions.getSnapshot()
    const catalog = new Set(this.ctx.sessions.list.getSnapshot().ids)
    this.syncAccess(new Set([...current.keys()].filter(id => catalog.has(id))))
    const native = new Set([...current.values()].filter(request => this.access.get(request.sessionId)?.visible))
    for (const [request, stop] of this.questions) {
      if (native.has(request)) continue
      stop()
      this.questions.delete(request)
    }
    for (const request of native) {
      if (request.kind !== 'approval' && !this.questions.has(request)) {
        this.questions.set(request, request.subscribe(this.refresh))
      }
    }
    // DSH detaches the waterfall before publishing the continued RPC channel.
    // Keep the live call attached across this gap without enabling a stale ticket.
    const questionSessions: SessionId[] = []
    for (const [id, request] of current) {
      if (request.kind === 'question' && request.callId && request.sessionId === id && native.has(request) &&
          !request.snapshot().closed && request.review === undefined) questionSessions.push(id)
    }
    const oldBySession = new Map(this.snapshot.rows.map(row => [row.sessionId, row]))
    const rows: RequestRow[] = []
    for (const [sessionId, request] of current) {
      if (!this.access.get(sessionId)?.visible || request.sessionId !== sessionId || isExpired(request)) continue
      const channel = requestChannel(request)
      const binding = this.ctx.sessions.binding(sessionId)
      const revision = requestRevision(request)
      const old = oldBySession.get(sessionId)
      if (binding === undefined || channel === 'none') {
        const kind = requestKind(request)
        rows.push(old?.observation === 'unavailable' && old.kind === kind ? old : {
          version: ++this.serial, sessionId, kind, observedAt: Date.now(), observation: 'unavailable',
        })
        continue
      }
      const ticket = { request, sessionId, generation, binding, channel, revision }
      if (old && old.request === request && old.ticket?.generation === ticket.generation &&
          old.ticket.binding === ticket.binding && old.ticket.channel === ticket.channel &&
          old.ticket.revision === ticket.revision) {
        rows.push(old)
        continue
      }
      rows.push({
        sessionId, request, ticket, kind: requestKind(request),
        observedAt: old?.request === request && old.ticket?.revision === revision ? old.observedAt : Date.now(),
        version: ++this.serial,
      })
    }
    const identified = new Set(rows.map(row => row.sessionId))
    for (const [sessionId, observation] of this.passive) {
      if (!catalog.has(sessionId) || identified.has(sessionId)) continue
      const old = this.snapshot.health === 'ready' ? oldBySession.get(sessionId) : undefined
      if (old?.observation === observation.observation && old.kind === observation.kind &&
          old.observedAt === observation.observedAt) rows.push(old)
      else rows.push({ version: ++this.serial, sessionId, ...observation })
    }
    if (this.snapshot.health === 'ready' && rows.length === this.snapshot.rows.length &&
        questionSessions.length === (this.snapshot.questionSessions?.length ?? 0) &&
        questionSessions.every((id, i) => id === this.snapshot.questionSessions?.[i]) &&
        rows.every((row, index) => row === this.snapshot.rows[index])) return
    this.publish({ rows, health: 'ready', hasSnapshot: true, ...(questionSessions.length && { questionSessions }) })
  }

  private publish(snapshot: RequestSnapshot): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
}
