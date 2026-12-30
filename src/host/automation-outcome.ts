import { closed, type KunState } from '../shared/protocol.js'
import {
  isRepairNode, latestAttempt, nextRework, readyDependencies, staleWorkflowHandoffs,
  untakenFailureBranches, workflowLevels, workflowOutcome, type WorkflowDefinition, type WorkflowRun,
} from '../workflow/model.js'

// Stopping a workflow cannot revoke an accepted or uncertain native delivery.
export function outstandingDelivery(state: KunState, run: WorkflowRun) {
  const attempts = new Set(run.attempts.map(a => a.id))
  return state.tasks.some(task => (!closed(task) || task.impact) && (run.id && task.ticketId === run.id ||
    attempts.has(task.id) || task.followUp && attempts.has(task.followUp.attemptId)))
}

// A blocked period releases the schedule, but keeps its ticket and attempts.
// Derive this from durable evidence so a user retry on the same ticket makes
// it busy again. No timer or model recovery event can enqueue that retry.
export function settledPeriod(state: KunState, run: WorkflowRun) {
  if (!run.workflow || run.status !== 'running' || run.retries?.length) return
  const passed = workflowOutcome(run.workflow, run) === 'passed'
  if (!passed && !run.attempts.some(a => !a.superseded && a.result?.modelBlocked)) return
  // A follow-up can be in flight after all original attempts have passed.
  if (outstandingDelivery(state, run)) return
  if (passed) return { outcome: 'completed' as const }

  const delivered: string[] = []
  const incomplete: string[] = []
  function settled(graph: WorkflowDefinition): boolean {
    if (nextRework(graph, run).length) return false
    const skipped = untakenFailureBranches(graph, run)
    const blocked = new Set<string>()
    for (const [id] of [...workflowLevels(graph)].sort((a,b) => a[1] - b[1])) {
      const node = graph.nodes.find(item => item.id === id)!
      const attempt = latestAttempt(run, id)
      if (!attempt) {
        if (skipped.has(id) || isRepairNode(graph, id)) continue
        const deps = readyDependencies(graph, id, run)
        if (deps.ready || deps.pendingConfirmations.length) return false
        // A failed, declined or otherwise unconfirmed independent branch
        // must not disappear just because another branch lacks a model.
        const incoming = graph.edges.filter(e => e.to === id)
        if (!incoming.some(e => blocked.has(e.from)) ||
            incoming.some(e => e.condition !== 'any' && !blocked.has(e.from) && !deps.edges.some(d => d.edge.id === e.id))) return false
        blocked.add(id)
        incomplete.push(node.title)
        continue
      }
      if (attempt.waitingUpdate || attempt.needsRetest || staleWorkflowHandoffs(run, attempt).length) return false
      if (attempt.status === 'passed') {
        delivered.push(node.title)
        continue
      }
      if (attempt.status !== 'blocked' || !attempt.result?.modelBlocked) return false
      blocked.add(id)
      if (node.target.kind === 'subflow') {
        if (!settled(node.target.workflow)) return false
      } else incomplete.push(node.title + (attempt.result.summary ? '（' + attempt.result.summary + '）' : ''))
    }
    return blocked.size > 0
  }
  if (!settled(run.workflow)) return
  return {
    outcome: delivered.length ? 'partial' as const : 'obstructed' as const,
    notice: (delivered.length ? '已交付 · ' + delivered.join('、') + '。' : '') +
      '未完成 · ' + incomplete.join('、') + '。本期已结，恢复后不会自动补做。',
  }
}
