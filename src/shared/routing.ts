import type { Directory, Target, SessionRow, Mode, NodePin } from './protocol.js'
import { targetOf } from './protocol.js'
import { allWorkflowGraphs, latestAttempt, type WorkflowState } from '../workflow/model.js'

export function checkFollowUp(flows:WorkflowState, pin:NodePin, target?:Target) {
  const run = flows.runs.find(r=>r.workflowId===pin.workflowId && r.attempts.some(a=>a.id===pin.attemptId))
  const attempt = latestAttempt(run,pin.nodeId)
  const root=run?.workflow ?? flows.workflows.find(g=>g.id===pin.workflowId)
  const graph=root && allWorkflowGraphs(root).find(g=>g.nodes.some(n=>n.id===pin.nodeId))
  const node=graph?.nodes.find(n=>n.id===pin.nodeId)
  const workspaceId=node?.workspaceId ?? graph?.workspaceId ?? root?.workspaceId
  if (!target || !run || run.status==='stopped' || !node || node.target.kind==='subflow' ||
      workspaceId!==target.workspaceId || !attempt?.sessionId || attempt.sessionId!==target.sessionId ||
      attempt.id!==pin.attemptId || attempt.stoppedAt || run.retries?.includes(pin.nodeId) ||
      ['claimed','unknown','blocked','cancelled'].includes(attempt.status) ||
      (run.id && attempt.receiptId!==attempt.id)) {
    throw new Error('原任务未接收、已停止、已重试或接收者发生变化。请核对原任务并重新选择。')
  }
}

export function resolveRecipient(directory: Directory, text: string, binding?: Target, nativeReference = false) {
  const bound = binding && targetOf(directory, binding)
  if (nativeReference) return { row: bound, text }
  // Only an explicit leading address is executable. Quoted mentions inside a message stay text.
  const match = text.match(/^\s*[@＠](?:\[([^\]\n]+)\]|([^\s，,：:]+))(?=$|[\s，,：:])/u)
  if (!match) return { row: bound, text }
  const name = match[1] ?? match[2]
  // A session title can itself look like a qualified address. Never let it
  // displace an explicit identifier or the name in an explicit project.
  const byId = directory.sessions.filter(s => s.id === name)
  const scoped = directory.workspaces.filter(w => name.startsWith(w.name + '/'))
  const matches = byId.length || /^session-[\da-f-]{36}$/i.test(name) ? byId
    : scoped.length ? directory.sessions.filter(s => scoped.some(w => w.id === s.workspaceId && name === w.name + '/' + s.title))
    : directory.sessions.filter(s => s.title === name)
  if (bound && matches.some(s => s.id === bound.id)) matches.splice(0, matches.length, bound)
  if (matches.length !== 1)
    throw new Error(matches.length ? '有同名会话，请打开“选择通信目标”核对。' : '未找到点名的会话，请核对项目和会话。')
  return { row: matches[0], text: text.slice(match[0].length).replace(/^[，,：:\s]+/u, '') }
}

export function deliveryMode(preferred: Mode, running: boolean, accelerated: boolean): Mode {
  if (!running) return 'queue'
  return accelerated ? (preferred === 'queue' ? 'steer' : 'queue') : preferred
}

export function address(row: SessionRow): Target {
  return { sessionId: row.id, workspaceId: row.workspaceId }
}
