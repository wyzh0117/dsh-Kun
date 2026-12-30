import type { InboxSettlement } from '@deepseek-ai/dsh-agent/types'
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import { closed, type KunState, type Task } from '../shared/protocol.js'
import { allWorkflowGraphs, latestAttempt, workflowOutcome } from '../workflow/model.js'
import { requestId } from './history.js'

// Only an open assignment can absorb a native update. There is no text
// classifier: use the exact queue message and the recipient's current run.
export function participates(state:KunState,task:Task) {
  if (task.kind!=='workflow' && task.kind!=='dispatch' || task.stoppedAt || task.acceptedSeq===undefined) return false
  if (!closed(task)) return true
  if (!task.workflowId) return !!task.ticketId && state.tasks.some(t=>t.ticketId===task.ticketId && !closed(t) && !t.stoppedAt)
  const run=state.flows.runs.find(r=>r.attempts.some(a=>a.id===task.id && !a.stoppedAt && !a.superseded))
  const root=run?.workflow??state.flows.workflows.find(w=>w.id===task.workflowId)
  return !!(run && root && run.status!=='stopped' && latestAttempt(run,task.nodeId!)?.id===task.id &&
    workflowOutcome(root,run)!=='passed')
}

export function recordUpdate(state:KunState,id:string,message:UserMessage,event:SessionEvent,pending:boolean) {
  const source=message.source
  const via=['agent-message','team-message'].includes(source.kind)?'relay':source.kind==='user' && !('principal' in source && source.principal)?'user':undefined
  if (!via) return
  const rpc=requestId(message)
  if (rpc && state.tasks.some(t=>t.id===rpc && t.kind!=='observed')) return
  const all=state.tasks.filter(t=>t.sessionId===id && participates(state,t) && event.seq>t.acceptedSeq!)
  if (!all.length) return
  // Prefer the exact current recipient. Never attribute one update to several
  // concurrent Tickets, or revive an unrelated finished Ticket.
  const prior=all.find(t=>t.updates?.some(u=>u.messageId===message.id))
  const running=all.filter(t=>t.messageSeq!==undefined && !closed(t))
  const candidates=running.length ? running : all
  const task=prior??(new Set(candidates.map(t=>t.ticketId??t.id)).size===1 ? candidates.at(-1) : undefined)
  if (!task) return
  const updates=task.updates??=[]
  const index=updates.findIndex(u=>u.messageId===message.id)
  if (index>=0 && !updates[index].pending) return
  const update:typeof updates[number]={messageId:message.id,requestId:rpc,seq:event.seq,time:event.time,via,
    ...(pending && {pending:true})}
  if (index>=0) updates[index]=update
  else updates.push(update)
  if (via==='relay') return
  const run=state.flows.runs.find(r=>r.attempts.some(a=>a.id===task.id))
  const root=run?.workflow??state.flows.workflows.find(w=>w.id===task.workflowId)
  if (run && root) {
    const successors=allWorkflowGraphs(root).flatMap(g=>g.edges.filter(e=>e.from===task.nodeId).map(e=>e.to))
    const affected=run.attempts.filter(a=>successors.includes(a.nodeId) && !a.stoppedAt && !a.superseded &&
      state.tasks.some(t=>t.id===a.id && t.acceptedSeq!==undefined))
    if (affected.length) {
      task.updateNotice=affected.some(a=>state.tasks.some(t=>t.id===a.id && closed(t)))?'completed':'active'
    }
  }
  if (closed(task) && task.evidence && !task.priorResults?.some(p=>p.evidence.endSeq===task.evidence!.endSeq))
    (task.priorResults??=[]).push({turn:task.turn,endedAt:task.endedAt,evidence:task.evidence})
  task.impact='pending'
  if (!pending && closed(task)) {
    task.status='running'
    delete task.endedAt
    task.evidence={files:[],exits:[]}
  }
}

// Native queue edits and moves retain their identity. A confirmed removal
// is the only event that releases a pending update without a new answer.
export function retireCancelledUpdates(task:Task,events:readonly SessionEvent[],settled?:readonly InboxSettlement[]) {
  const through=events.at(-1)?.seq
  if (through===undefined || !task.updates?.some(u=>u.pending)) return
  const queues:Record<string,string[]>={'next-step':[],'next-turn':[]}
  const latest=new Map<string,{seq:number;rpcId?:string}>()
  const cancelled=new Set<string>()
  for (const event of events) {
    if (event.type!=='agent/inbox/spliced') continue
    const {target,start,inserted,removedCount,outcome}=event.data
    const removed=queues[target].splice(start,removedCount??0,...inserted.map(m=>m.id))
    if (outcome==='canceled') for (const id of removed) cancelled.add(id)
    for (const item of inserted) {
      cancelled.delete(item.id)
      latest.set(item.id,{seq:event.seq,rpcId:requestId(item)})
    }
  }
  task.updates=task.updates.filter(update=>{
    if (!update.pending) return true
    const queued=latest.get(update.messageId)
    if (!queued || queued.rpcId!==update.requestId || queued.seq<update.seq) return true
    if (cancelled.has(update.messageId)) return false
    return !settled?.some(row=>row.id===update.messageId && row.rpcId===queued.rpcId &&
      row.outcome==='canceled' && row.seq>queued.seq && row.seq<=through)
  })
}

export function canInterrupt(task:Task,events:readonly SessionEvent[]) {
  const start=events.findLastIndex(e=>e.type==='turn/start')
  if (start<0 || !task.messageSeq) return false
  let found=false
  for (const e of events.slice(start+1)) {
    if (e.type==='turn/end') return false
    if (e.type!=='user/message') continue
    const source=e.data.source.kind
    if (source==='user' && e.seq===task.messageSeq && requestId(e.data)===task.id) found=true
    else if (['user','agent-message','team-message','schedule','goal','retry'].includes(source)) return false
  }
  return found
}
