import type { Task } from './protocol.js'

// Within a ticket the same Session can return a revision. A prior reply or
// file is still addressable by its immutable native event sequence.
export function receiptEvidence(task:Task,replySeq?:number) {
  const current=task.evidence
  const found=replySeq===undefined || current?.replySeq===replySeq ?
    current:task.priorResults?.find(row=>row.evidence.replySeq===replySeq)?.evidence
  return found?.ambiguous ? undefined : found
}

export function receiptFiles(task:Task) {
  const all=[...task.priorResults?.map(row=>row.evidence)??[],task.evidence]
  return all.flatMap(proof=>proof && !proof.ambiguous?proof.files:[])
}

// DSH may process several explicit additions in a single native turn.
// A ticket or a common recipient alone cannot establish a shared reply.
// Tasks are appended after their parent. Missing or filtered parents split
// the chain, so a projected directory cannot infer hidden relationships.
export function deliveryGroups(tasks:readonly Task[]) {
  const groups=new Map<string,Set<string>>()
  const earlier=new Map<string,Task>()
  for (const row of tasks) {
    if ((row.kind!=='dispatch' && row.kind!=='workflow') || !row.ticketId || !row.workspaceId || row.unavailable) continue
    const key=row.continues??row.followUp?.attemptId
    const prior=key && earlier.get(key)
    if (prior && row.ticketId===prior.ticketId && row.sessionId===prior.sessionId && row.workspaceId===prior.workspaceId) {
      const group=groups.get(prior.id)??new Set([prior.id])
      group.add(row.id)
      groups.set(prior.id,group)
      groups.set(row.id,group)
    }
    earlier.set(row.id,row)
  }
  return groups
}
