import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionId, UserMessage, AssistantMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'
import type { InboxSettlement } from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-tool-present/types'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import type {} from '@deepseek-ai/dsh-workspace-changes'
import { choice } from './models.js'
import { sameModel, type ModelRoute } from '../shared/models.js'
import type { Evidence, FileRef, Task, TranscriptLine } from '../shared/protocol.js'

export function plain(message: UserMessage | AssistantMessage) {
  return message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
}

// DSH interprets this scheme in any native user text block, including quoted data.
export function literalContext(text: string) {
  return text.replaceAll('dsh-session:', 'dsh-session&#58;')
}

export function requestId(message: UserMessage) {
  const source = message.source
  return source.kind === 'user' && 'rpcId' in source && !source.principal ? source.rpcId : undefined
}

export async function readEvents(ctx: Context, id: string): Promise<readonly SessionEvent[]> {
  const live = ctx.sessions.get(id as SessionId)
  return live ? live.readEvents() : (await ctx.sessionQuery.readSession(id as SessionId)).events
}

export function transcript(events: readonly SessionEvent[]) {
  const lines: TranscriptLine[] = []
  let turn: number | undefined
  for (const e of events) {
    if (e.type === 'turn/start') turn = e.data.turn
    const common = { turn, time: e.time, seq: Number(e.seq) }
    if (e.type === 'user/message' && e.data.source.kind === 'user') {
      lines.push({ ...common, role: 'user', text: plain(e.data), requestId: requestId(e.data), messageId: e.data.id })
    }
    if (e.type === 'assistant/message' && !e.data.interrupted && plain(e.data.message)) {
      lines.push({ ...common, role: 'assistant', text: plain(e.data.message) })
    }
  }
  return lines
}

export function sessionReply(events: readonly SessionEvent[], seq?: number) {
  const event = events.findLast(e => (seq === undefined || e.seq === seq) &&
    e.type === 'assistant/message' && !e.data.interrupted && plain(e.data.message).trim())
  if (event?.type !== 'assistant/message') return
  const text = plain(event.data.message)
  const version = createHash('sha256').update(JSON.stringify([event.seq, event.time, event.data.turn, text])).digest('hex')
  return { text, seq: event.seq, time: event.time, version }
}

export function workspaceSnapshot(ref: FileRef) {
  return ref.kind === 'changes' && (ref.index !== undefined || !ref.path)
}

export function filesIn(event: SessionEvent, tools: Map<string, string>, ctx?: Context, id?: string): FileRef[] {
  const seq = Number(event.seq)
  if (event.type === 'tool/call') tools.set(event.data.callId, event.data.name)
  if (event.type === 'deliverables/presented') return event.data.files.map(f => ({ kind: 'files', path: f.path, seq }))
  // Only the project browser supplies a workspace. Its turn-wide Git snapshots
  // can include parallel writes by other sessions and by the user.
  if (event.type === 'workspace/changes' && ctx && id) {
    const summary = ctx.get('workspaceChanges')?.summary(id as SessionId, seq)
    return summary?.files.map((f, index) => ({ kind: 'changes', path: f.path, root:summary.cwd, seq, index })) ??
      [{ kind: 'changes', path: '', seq }]
  }
  if (event.type !== 'tool/result' && event.type !== 'tool/ptc-dispatch') return []
  if (event.type === 'tool/result' ? event.data.message.isError || event.surfaceOp !== 'append' : event.data.isError) return []
  const { meta } = event.data
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return []
  const name = event.type === 'tool/result' ? tools.get(event.data.message.toolCallId) : event.data.name
  // A patch has one entry per applied hunk, with no top-level path.
  // A stopped operation can still have applied changes. Do not infer new
  // files, unexecuted paths or deliveries from the requested patch text.
  const changes=new Set(Array.isArray(meta.diffs) ? meta.diffs.flatMap(h=>
    h && typeof h==='object' && !Array.isArray(h) && typeof h.path==='string' && h.path &&
    (h.oldText===null || typeof h.oldText==='string') && typeof h.newText==='string' && h.oldText!==h.newText ? [h.path] : []) : [])
  if (name==='apply_patch')
    return [...changes].map(path=>({kind:'changes',path,seq,...(meta.stopped!==true && {tool:name})}))
  if (typeof meta.path !== 'string' || !meta.path) return []
  const path = meta.path
  if (name === 'read') return [{ kind: 'sources', path, seq }]
  if (name === 'write' || name === 'edit') {
    const refs:FileRef[]=name==='write' ? [{kind:'files',path,seq}] : []
    if (changes.has(path) || name==='write' && meta.operation==='create') refs.push({kind:'changes',path,seq,tool:name})
    return refs
  }
  if ('diffs' in meta) return [{ kind: 'changes', path, seq }]
  return []
}

// This is an optional DSH plugin source, absent from the base type map.
// Only DSH may emit it. A matching string in user text is never sufficient.
export const nativeResume=(message:UserMessage)=>String(message.source.kind)==='session-auto-resume'

// Replay in native order. In DSH 0.4 schedule changes use agent.inject
// (next-step), whereas a delivery uses followup (next-turn). Both have the
// same source kind. A moved follow-up stays an input, even if it later
// reaches the other queue. Missing provenance also stays an input.
export function trackNativeContext() {
  const schedule = new Map<string, 'next-turn' | 'next-step'>()
  return (event: SessionEvent) => {
    if (event.type === 'agent/inbox/spliced') {
      const { inserted, target } = event.data
      for (const m of inserted) if (String(m.source.kind) === 'schedule' &&
        (target === 'next-turn' || !schedule.has(m.id))) schedule.set(m.id, target)
    }
    if (event.type !== 'user/message') return false
    const { source, id } = event.data
    const kind = String(source.kind)
    if (kind === 'schedule') return schedule.get(id) === 'next-step'
    if (kind === 'runtime-context' || kind === 'kun-context') return true
    return 'form' in source && (kind === 'skill-catalog' && source.form === 'catalog' ||
      kind === 'time-context' && source.form === 'snapshot')
  }
}

// Follow the original RPC, not the most recent answer. DSH can continue the same
// goal in later turns and can move one receipt between its two inboxes.
export function reconcileTask(task: Task, events: readonly SessionEvent[], additions?:ReadonlySet<string>,
  settled?: readonly InboxSettlement[]): Task {
  const next = { ...task }
  const inbox: Record<string, (string | undefined)[]> = { 'next-turn': [], 'next-step': [] }
  const evidence: Evidence = { files: [], exits: task.evidence?.exits ?? [],
    ...(task.evidence?.review && {review:task.evidence.review}),
    ...(task.evidence?.test && {test:task.evidence.test}),
    ...(task.evidence?.testFiles && {testFiles:task.evidence.testFiles}) }
  const amendments=new Set(task.updates?.filter(u=>u.via==='user' && !u.pending).map(u=>u.messageId))
  const calls = new Map<string, string>()
  const shell = new Map<string, SessionEvent<'tool/call'>>()
  const nested = new Map<string, Evidence['exits']>()
  const nestedStarts = new Map<string, number>()
  const verified: Evidence['exits'] = []
  let turn: number | undefined
  let config:ModelRoute|undefined
  const modelCalls:NonNullable<Task['modelCalls']>=[]
  let matched = false
  let otherUser = false
  let goalActive = false
  let cancelled = false
  let interrupted=false, awaitingContinuation=false
  const context = trackNativeContext()
  for (const e of events) {
    if (context(e)) continue
    // DSH only records a new header when it changes. An attempt without a
    // surface reply is still a real attempt, never a verified delivery.
    if (e.type==='request/header') config=choice(e.data.header.config)
    if (e.type === 'agent/inbox/spliced') {
      const { target, start, inserted, removedCount, outcome } = e.data
      const ids: (string | undefined)[] = inserted.map(requestId)
      const removed = inbox[target].splice(start, removedCount ?? 0, ...ids)
      if (removed.includes(task.id) && outcome === 'canceled') cancelled = true
      const request = ids.indexOf(task.id)
      if (request >= 0) {
        // A claimed input can leave both queues and be canceled before a
        // durable user/message. Never infer cancellation from absence alone.
        const message = inserted[request]
        cancelled = !!settled?.some(row => row.id === message.id && row.rpcId === task.id &&
          row.outcome === 'canceled' && row.seq > e.seq && row.seq <= (events.at(-1)?.seq ?? -1))
        next.acceptedSeq ??= e.seq
        next.actual = target === 'next-step' ? 'steer' : 'queue'
        next.status = 'accepted'
      }
      continue
    }
    if (e.type === 'turn/start') {
      awaitingContinuation=interrupted
      interrupted=false
      turn = e.data.turn
      shell.clear()
      nested.clear()
      nestedStarts.clear()
      matched = false
      otherUser = false
    }
    if (e.type === 'user/message') {
      const { source } = e.data
      if (awaitingContinuation) {
        awaitingContinuation=false
        if (nativeResume(e.data) && !evidence.ambiguous) {
          // Preserve the original admission and any completed tool effects.
          // Ignore unrelated new turns, manual retries, and stop requests.
          matched=true
          next.status='running'
          delete evidence.endSeq
          delete evidence.reason
          delete evidence.replySeq
          delete evidence.replyTurn
          delete next.endedAt
          ;(evidence.resumes??=[]).push(e.seq)
        }
      }
      if (source.kind === 'user') {
        const rpc=requestId(e.data)
        if (rpc === task.id && turn !== undefined) {
          if (next.messageSeq && next.messageSeq !== e.seq) evidence.ambiguous = true
          matched = true
          next.turn = turn
          next.messageSeq = e.seq
          next.messageId = e.data.id
          next.acceptedSeq ??= e.seq
          next.status = 'running'
        } else if (amendments.has(e.data.id)) {
          // A later turn may supply the revised delivery. Keep the original
          // RPC identity and use the revised reply only after its own turn.
          if (!matched && next.messageSeq!==undefined && e.seq>next.messageSeq) {
            matched=true
            next.status='running'
            delete next.endedAt
            delete evidence.replySeq
            delete evidence.replyTurn
            delete evidence.endSeq
            delete evidence.reason
            evidence.files=[]
            verified.length=0
          }
        } else if (!rpc || !additions?.has(rpc)) otherUser = true
      }
      if (source.kind === 'goal' && evidence.goalId && source.goalId === evidence.goalId) matched = true
      // Collaboration messages are input, never a recipient's own reply.
      if (['schedule', 'retry'].includes(source.kind) ||
        (source.kind === 'goal' && source.goalId !== evidence.goalId)) otherUser = true
    }
    if (e.type === 'goal/change') {
      const data = e.data
      if (data.operation === 'clear') {
        if (data.cleared.id === evidence.goalId) {
          next.status = 'cancelled'
          next.endedAt = e.time
          evidence.reason = 'goal-cleared'
          break
        }
      } else {
        if (matched && data.operation === 'create') evidence.goalId = data.goal.id
        if (evidence.goalId === data.goal.id) {
          goalActive = data.goal.phase !== 'complete'
          if (data.goal.phase === 'blocked' || data.goal.phase === 'paused') next.status = 'unknown'
          else next.status = 'running'
        }
      }
    }
    if (!matched) continue
    if (e.type === 'tool/ptc-dispatch-start') nestedStarts.set(e.data.subCallId,e.seq)
    if (e.type === 'tool/ptc-dispatch') {
      const { rootCallId,subCallId,name,isError,arguments:args } = e.data
      const start = nestedStarts.get(subCallId)
      if (start === undefined || isError || shell.get(rootCallId)?.data.name !== 'run_code') continue
      if (name === 'bash' || name === 'pwsh') {
        const command = (args as {command?:string})?.command
        const exit = evidence.exits.find(x => x.callId === subCallId && x.seq > start && x.seq <= e.seq && x.command === command)
        if (exit) nested.set(rootCallId,[...nested.get(rootCallId) ?? [],exit])
      }
      evidence.files.push(...filesIn(e, calls))
      continue
    }
    if (!('turn' in e.data) || e.data.turn !== turn) continue
    if (otherUser) evidence.ambiguous = true
    if (config && (e.type==='assistant/message' || e.type==='assistant/attempt')) {
      const source=e.type==='assistant/message' ? e.data.message.source : undefined
      const route=source && (source.provider!==config.provider || source.model!==config.model)
        ? {provider:source.provider,model:source.model} : config
      modelCalls.push({seq:e.seq,turn,time:e.time,route,...(e.type==='assistant/attempt' && {attempt:true})})
    }
    if (e.type === 'tool/call' && ['bash','pwsh','run_code'].includes(e.data.name)) {
      shell.set(e.data.callId, e)
      nested.delete(e.data.callId)
    }
    if (e.type === 'tool/result' && !e.data.message.isError && e.surfaceOp === 'append') {
      const id = e.data.message.toolCallId
      const invocation = shell.get(id)
      if (invocation && invocation.data.turn === turn && invocation.data.step === e.data.step &&
        e.sourceEventSeqs?.includes(invocation.seq)) {
        if (invocation.data.name === 'run_code') verified.push(...nested.get(id) ?? [])
        else {
          let command: unknown
          try { command = JSON.parse(invocation.data.arguments)?.command } catch { /* No verifiable invocation. */ }
          const exit = evidence.exits.find(x => x.callId === id && x.seq > invocation.seq && x.seq <= e.seq && x.command === command)
          if (exit) verified.push(exit)
        }
      }
    }
    if (e.type === 'assistant/message' && !e.data.interrupted && plain(e.data.message).trim()) {
      evidence.replySeq = e.seq
      evidence.replyTurn = turn
    }
    evidence.files.push(...filesIn(e, calls))
    if (e.type === 'turn/end') {
      const reason = e.data.reason.kind
      if (e.data.reason.kind==='error' && e.data.reason.error) {
        const {code,status}=e.data.reason.error
        if (['AUTH','QUOTA','ACCOUNT_QUOTA','RATE_LIMIT','MISSING_CREDENTIAL','MODEL_UNSUPPORTED','NO_ADAPTER',
          'NO_CREDENTIAL_STORE','UNKNOWN_MODEL','UNSUPPORTED_REASONING_EFFORT'].includes(code) ||
            status && [401,402,403,404,429].includes(status)) {
          next.modelBlocked=true
          next.error='宿主报告模型请求受阻（'+code+(status ? ' / '+status : '')+'）。请核对模型访问权或额度，已保留原回执，未替换模型。'
        }
      }
      if (goalActive && reason === 'completed') continue
      evidence.endSeq = e.seq
      if (reason==='interrupted' || e.data.reason.kind==='aborted' && e.data.reason.reason?.kind==='disposed') {
        next.status='unknown'
        evidence.reason='interrupted'
        interrupted=true
        matched=false
        delete next.endedAt
        continue
      }
      if (events.some(later=>later.type==='user/message' && later.seq>e.seq && amendments.has(later.data.id))) continue
      evidence.exits = verified
      evidence.files = evidence.files.filter((f,i,all) => f.kind === 'changes' ||
        i === all.findLastIndex(later => later.kind === f.kind && later.path === f.path))
      evidence.reason = reason
      next.status = reason === 'completed' ? 'completed' : reason === 'aborted' ? 'cancelled' : 'failed'
      next.endedAt = e.time
      break
    }
  }
  if (cancelled && next.messageSeq === undefined) {
    next.status = 'cancelled'
    evidence.reason = 'removed-before-start'
    next.endedAt = events.at(-1)?.time
  }
  if (modelCalls.length) {
    next.modelCalls=modelCalls
    // A native picker can change while a prepared message waits in the
    // inbox. Never credit the requested route for a different first call.
    if (task.model && !sameModel(task.model,modelCalls[0].route)) {
      next.modelMismatch=true
      next.error='实际首个请求与委托模型或档位不符，请核对原会话。未重新执行。'
    }
  }
  if (next.status === 'sending') next.status = 'unknown'
  if (next.messageSeq !== undefined || cancelled) next.evidence = evidence
  return next
}

export function originalReply(task: Task, events: readonly SessionEvent[]) {
  if (task.evidence?.ambiguous) throw new Error('共同轮次无法确定这次委托的原件，请在原会话核对。')
  const reply = events.find(e => e.seq === task.evidence?.replySeq)
  if (reply?.type !== 'assistant/message' || reply.data.turn !== (task.evidence?.replyTurn ?? task.turn) || reply.data.interrupted) return ''
  return plain(reply.data.message)
}
