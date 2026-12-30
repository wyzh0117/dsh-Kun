import { requireText, type Task } from '../shared/protocol.js'

// A Session ID identifies a recipient, not a standing grant for later work.
// The coordinator interprets the user's choice. Check only provenance, identity
// and ticket membership here. The excerpt is never sent on or persisted.
export function checkRecipient(
  tasks: readonly Task[], sessionId: string, selection: unknown, userText: string,
  sameTicket?: string, binding?: Task['binding'],
) {
  if (selection!==undefined) {
    const excerpt=requireText(selection,'selection')
    if (!userText.includes(excerpt)) throw new Error('selection 需引用本次用户指定接收者或候选范围的原话。')
    return
  }
  if (binding?.sessionId===sessionId) return
  let seen=false
  for (const task of tasks) {
    if (task.sessionId!==sessionId || (task.kind!=='dispatch' && task.kind!=='workflow')) continue
    if (task.acceptedSeq===undefined && !task.unconfirmed && (task.status==='failed' || task.status==='cancelled')) continue
    if (sameTicket && (task.ticketId??task.id)===sameTicket) return
    seen=true
  }
  if (seen) throw new Error(
    '未投递或保存。旧会话不自动用于新委托。续办原任务请用 kun_dispatch 的 continueTaskId。' +
    '新委托默认新建会话，可省略 sessionId。流程接回本次投递只传 adoptTaskId。用户明确点名或指定候选范围时用 selection 引用本次原话。')
}
