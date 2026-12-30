import type { SessionId } from '@deepseek-ai/dsh-session'
import { closed, type Task } from '../shared/protocol.js'
import { sameModel } from '../shared/models.js'
import type { Catalog } from './directory.js'
import { choice, ModelError, modelLabel, sessionAgent, temporarySelection, verifyModel } from './models.js'

type Agent = Awaited<ReturnType<typeof sessionAgent>>
const idle=(agent:Agent)=>agent.status==='idle' && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length

// Keep expensive adapter checks out of the final synchronous grant check.
// The controller's selectModel also writes a profile preference. The Agent's
// selector writes just one native model/selection to its existing Session.
export async function prepareModelAdmission(catalog:Catalog,task:Task) {
  const target=task.model
  if (!target) return
  const agent=await sessionAgent(catalog, task.sessionId)
  const raw=agent.model.current()
  const before=agent.session.seq
  if (!raw) throw new ModelError('无法核对接收会话的模型，未发送。')
  const change=task.modelSwitch
  const route=await verifyModel(catalog,change ? target : raw)
  if (!sameModel(route,target) || change && !sameModel(raw,change.from))
    throw new ModelError('接收会话的有效模型或档位已变化，未发送。请核对原选择和 '+modelLabel(target)+'。')
  const guard=()=>{
    const now=agent.model.current()
    if (catalog.ctx.agents.get(task.sessionId as SessionId)!==agent || !now || !sameModel(raw,now) ||
        change && agent.session.seq!==before)
      throw new ModelError('接收会话或模型已改变，未覆盖后来的选择。')
    const tasks=catalog.db.read().tasks
    // An in-flight temporary selection is owned by its original operation.
    // The native picker already shows that route, so a plain "use session"
    // must not mistake it for a new permanent choice for a second ticket.
    const temporary=temporarySelection(tasks,task.sessionId)
    if (temporary && temporary.id!==task.id)
      throw new ModelError('该会话仍在临时换模或等待恢复。请核对原回执和设置后再指派。')
    if (!change) return
    const prior=task.continues && tasks.find(t=>t.id===task.continues)
    if (task.continues && (!prior || prior.sessionId!==task.sessionId || (prior.ticketId??prior.id)!==task.ticketId ||
        prior.impact || prior.evidence?.ambiguous || prior.unconfirmed || !closed(prior)))
      throw new ModelError('原任务仍在途、归属不清或回执待核对，未切换或重发。')
    if (!idle(agent) || tasks.some(t=>t.sessionId===task.sessionId && t.id!==task.id &&
        (!closed(t) || t.unconfirmed || needsRestore(t))))
      throw new ModelError('原会话仍有执行、待核对或排队的工作，不能安全换模。请等待原回执。')
  }
  const select=()=>{
    if (!change) return
    const selectedSeq=agent.session.seq
    const record=(phase:'selecting'|'selected'|'submitting')=>catalog.db.change(s=>{
      const item=s.tasks.find(t=>t.id===task.id)
      if (!item?.modelSwitch || item.stoppedAt || closed(item) || item.acceptedSeq!==undefined)
        throw new Error('委托已停止或已有回执，未重复提交。')
      Object.assign(item.modelSwitch,{original:choice(raw),selectedSeq,phase})
    })
    // Persist the intended native event position before mutating the Session.
    // Crash recovery never infers submission from a changed selector.
    record('selecting')
    agent.model.select(choice(target))
    const selected=agent.model.current()
    if (!selected || !sameModel(selected,target) || agent.session.seq!==selectedSeq+1)
      throw new ModelError('无法读回目标模型与档位，未发送。')
    record('selected')
    catalog.signal.throwIfAborted()
    if (!idle(agent) || catalog.owner(task.sessionId,'current')?.id!==task.workspaceId)
      throw new ModelError('原会话已经接到其他输入或权限已变，未发送。')
    record('submitting')
  }
  return {
    guard, select,
    run<T>(submit:()=>Promise<T>) {
      guard()
      if (!change) return submit()
      try {
        // DSH claims the true idle boundary synchronously. Only the new
        // instruction is admitted. Never combine it with a native empty retry.
        return agent.runMaintenance(async signal=>{
          signal.throwIfAborted()
          return submit()
        })
      } catch {
        throw new ModelError('原会话尚未到达可切换的空闲状态，未改动或重发。')
      }
    },
  }
}

export function needsRestore(task:Task) {
  const change=task.modelSwitch
  return !!(closed(task) && change?.original && !change.restored && !change.retained &&
    (change.temporary || task.acceptedSeq===undefined && !task.unconfirmed))
}

// Restore only the selection we own. Checking the last selection event (not
// just the current value) also protects a later manual switch away and back.
export async function restoreSelections(catalog:Catalog,id:string) {
  const {db,signal}=catalog
  const candidates=db.read().tasks.filter(t=>t.sessionId===id && needsRestore(t))
  for (const task of candidates) {
    const change=task.modelSwitch!
    const mark=(retained?:string)=>db.change(s=>{
      const row=s.tasks.find(t=>t.id===task.id)
      if (!row || !needsRestore(row)) return
      if (retained) row.modelSwitch!.retained=retained
      else row.modelSwitch!.restored=true
    })
    try {
      await catalog.assertTarget({sessionId:id,workspaceId:task.workspaceId!})
      const agent=await sessionAgent(catalog,id)
      if (!idle(agent)) continue
      const session=agent.session, seq=session.seq
      const events=await session.readEvents()
      signal.throwIfAborted()
      if (session.seq!==seq || !idle(agent) || catalog.ctx.agents.get(id as SessionId)!==agent ||
          catalog.owner(id,'current')?.id!==task.workspaceId) continue
      const current=agent.model.current()
      const last=events.findLast(e=>e.type==='model/selection')
      if (!current || !task.model || !last || last.seq!==change.selectedSeq ||
          !sameModel(last.data,task.model) || !sameModel(current,task.model) ||
          events.some(e=>e.seq>(task.evidence?.endSeq??change.selectedSeq!) && e.type==='turn/start')) {
        mark('会话已有后续活动或选择，未覆盖。请在原会话核对当前模型。')
        continue
      }
      await agent.runMaintenance(async stop=>{
        stop.throwIfAborted()
        const row=db.read().tasks.find(t=>t.id===task.id)
        if (!row || !needsRestore(row)) return
        agent.model.select(choice(change.original!))
        const after=agent.model.current()
        if (!after || !sameModel(after,change.original!)) throw new Error('模型恢复未确认。')
        if (!await catalog.ctx.sessions.flush(session)) throw new Error('模型恢复写入未确认。')
        signal.throwIfAborted()
        mark()
      })
    } catch {
      signal.throwIfAborted()
      mark('未能安全确认原选择已恢复，请在原会话核对，未重复修改。')
    }
  }
}
