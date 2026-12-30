import { t as tr, uiMessage, localeTag } from './i18n.js'
import { taskStatus, type Snapshot, type Task } from '../shared/protocol.js'
import { workflowOutcome } from '../workflow/model.js'

export type TaskNotice={key:string;label:string;at:number;taskId?:string;runId?:string;skipped?:boolean}
export function notices(state:Pick<Snapshot,'tasks'|'flows'|'automation'>):TaskNotice[] {
  const items:TaskNotice[]=[]
  const groups=new Map<string,Task[]>()
  for (const task of state.tasks) {
    // Attempts are represented by the run below. An explicit continuation
    // belongs to the same Ticket but has its own new delivery and notice.
    if (task.kind!=='dispatch' || task.workflowId) continue
    const id=task.ticketId ?? task.id
    const group=groups.get(id) ?? []
    group.push(task)
    groups.set(id,group)
  }
  for (const group of groups.values()) {
    const continued=new Set(group.map(t=>t.continues).filter(Boolean))
    const current=group.filter(t=>!(continued.has(t.id) && !t.unconfirmed &&
      (t.status==='failed' || t.status==='cancelled' || t.stoppedAt)))
    if (!current.length || current.some(t=>t.impact==='pending' || taskStatus(t,state)!=='已返回')) continue
    const task=current.reduce((a,b)=>(a.endedAt??a.createdAt)>(b.endedAt??b.createdAt)?a:b)
    items.push({taskId:task.id,label:tr('{0} 已完成',task.ticketTitle || task.title),at:task.endedAt??0,key:'task:'+task.id})
  }
  for (const run of state.flows.runs) {
    const graph=run.workflow ?? state.flows.workflows.find(g=>g.id===run.workflowId)
    const last=run.attempts.at(-1)
    if (last && graph && workflowOutcome(graph,run)==='passed') items.push({
      runId:run.id??graph.id,label:tr('{0} 已完成',graph.name),at:Date.parse(last.endedAt??last.startedAt),key:'run:'+last.id,
    })
  }
  for (const receipt of state.automation?.receipts??[]) if (receipt.outcome==='skipped' && receipt.notice) {
    items.push({skipped:true,key:JSON.stringify([receipt.scheduleId,receipt.scheduledAt??receipt.messageId]),
      runId:receipt.previousRunId,label:automationNotice(receipt.notice,receipt.title),at:Date.parse(receipt.scheduledAt??receipt.deliveredAt??'')})
  }
  return items
}

// Earlier versions stored a complete skip notice. Keep its title and
// timestamps verbatim and translate only the fixed receipt format.
export function automationNotice(message:string, title?:string) {
  if (localeTag()==='zh-CN') return message
  if (title && message.startsWith(title+' ')) {
    const body=message.slice(title.length+1)
    const match=/^([^。]+?) 已跳过，([^。]+?) 的任务(仍在等待业务输入|仍在暂停|已停止，仍有在途请求或回执待核对|仍在返工|尚未结束)。(?: 下次计划 ([^。]+)。)?$/u.exec(body)
    if (match) {
      const [,at,previous,status,next]=match
      return tr('{0} 已跳过，{1} 的任务{2}。',title+' '+at,tr(previous),tr(status)) +
        (next ? tr(' 下次计划 {0}。',next) : '')
    }
  }
  return uiMessage(message)
}
