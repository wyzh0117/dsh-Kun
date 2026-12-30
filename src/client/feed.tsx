import { t as tr, uiMessage } from './i18n.js'
import { modelCallLabels, modelLabel } from '../shared/models.js'
import { deliveryGroups } from '../shared/receipts.js'
import { notices, type TaskNotice } from './notices.js'
export type { TaskNotice } from './notices.js'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { closed, needsAttention, taskStatus, type Snapshot, type Task } from '../shared/protocol.js'
import { WorkflowSummary, type WorkflowResultProps } from '../workflow/WorkflowEditor.js'
import { MemoryNotice } from '../memory/ui.js'
import type { MemoryRequest, MemoryResponse } from '../memory/contract.js'
import type { RequestTask } from '../requests/index.js'
import { call, readSaved } from './api.js'
import { errorText, Icon, projectName, sessionLabel, sessionQualifier, type Actions } from './panel.js'

export const requestMemory = (request:MemoryRequest) => call<MemoryResponse>('memory',{request})

export function taskRows(state: Snapshot): RequestTask[] {
  const rows: RequestTask[] = []
  for (const s of state.sessions) {
    const common = { sessionId:s.id as SessionId, workspaceId:s.workspaceId, workspaceTitle:projectName(state,s.workspaceId) }
    const tasks = state.tasks.filter(t => t.sessionId === s.id && !t.unavailable && (!t.workspaceId || t.workspaceId===s.workspaceId))
    const name = [s.title,sessionQualifier(state,s)].filter(Boolean).join(' · ')
    // DSH can have several queued receipts. Only a uniquely started turn
    // may lend its task name to a native approval in this Session.
    const started = tasks.filter(t => t.status === 'running' && t.messageSeq !== undefined)
    const group=started.length>1 && deliveryGroups(tasks).get(started[0].id)
    const owner = (started.length === 1 || group && started.every(t=>group.has(t.id))) &&
      started.every(t=>!t.unconfirmed && !t.evidence?.ambiguous && t.kind!=='observed') ? started.at(-1) : undefined
    if (!owner) {
      rows.push({ ...common,title:name,requestOwner:true,state:s.running && !tasks.some(t=>!closed(t))?'running':'idle' })
    }
    for (const t of tasks) {
      const run = t.workflowId && state.flows.runs.find(r=>r.workflowId===t.workflowId && r.attempts.some(a=>a.id===t.id))
      const flow = run && (run.workflow ?? state.flows.workflows.find(g=>g.id===t.workflowId))
      const ticket = t.ticketId ?? (run && run.id) ?? (t.kind==='dispatch' || t.kind==='workflow' ? t.workflowId ?? t.id : undefined)
      const resultLabel = taskStatus(t,state)
      const updateMessage=[
        t.impact==='pending' && tr('执行会话收到补充，等待新的回复后再交接。'),
        t.updateNotice==='active' && tr('下游已开工，可向受影响的执行会话定向补充。'),
        t.updateNotice==='completed' && tr('下游已完成，请决定是否需要重做。'),
      ].filter(Boolean).join(' ')
      rows.push({...common, id:t.id, resultLabel:tr(resultLabel), updateMessage, at:t.endedAt ?? t.createdAt, requestOwner:t===owner,
        title:t.title===s.title ? name : name+' · '+t.title,
        state:needsAttention(resultLabel) ? 'checking' : closed(t)?'completed':'running',
        groupId:ticket || undefined,groupTitle:t.ticketTitle || (flow && flow.name) || (ticket ? t.title : name)})
    }
  }
  // The active kun Session already owns the native DSH composer takeover.
  for (const c of state.chats) if (c.archivedAt) {
    const running = state.tasks.some(t => t.sessionId === c.id && !closed(t))
    rows.push({ sessionId:c.id as SessionId,title:'Kun · '+c.title,requestOwner:true,state:running?'running':'idle' })
  }
  return rows
}

export function resultProps(actions: Actions, id: string, openFlow: (id:string) => void, run = actions.state.flows.runs.find(r=>r.workflowId===id)): WorkflowResultProps {
  const {state,show,open} = actions
  return {
    workflow:run?.workflow ?? state.flows.workflows.find(g=>g.id===id)!, run, tasks:state.tasks,
    sessionName:id=>{
      const row=state.sessions.find(s=>s.id===id)
      return row && sessionLabel(state,row)
    },
    onOpenSession:open,onOpenWorkflow:state.flows.workflows.some(w=>w.id===id) ? openFlow : undefined,onOpenReference: ref => {
      const [taskId, index] = ref.reference.split('#')
      const task = state.tasks.find(t => t.id === taskId)
      if (task) show({type:'result',task,file:index ? task.evidence?.files[Number(index)] : undefined})
      else void call<Task>('record',{id:taskId}).then(original => show({type:'result',task:original,
        file:index ? original.evidence?.files[Number(index)] : undefined}), () => open(''))
    },
  }
}

export async function checkReceipt(id:string) {
  const receipt = await call<{error?:string; label?:string} | null>('check',{id})
  return receipt ? receipt.error ?? receipt.label ?? tr('回执仍待核对') : tr('尚无接收记录。')
}

function Delivery({ task, actions, waiting }: {task:Task; actions:Actions; waiting:boolean}) {
  const {state, open, show} = actions
  const session = state.sessions.find(s => s.id === task.sessionId)
  const [notice,update] = useState('')
  const mixed = task.evidence?.ambiguous
  const routes=modelCallLabels(task)
  const change=task.modelSwitch
  const selection=change?.retained || (change?.restored ? tr('已恢复原会话设置') :
    change?.temporary && change.phase==='submitting' ? tr('临时使用，待核对恢复') :
    change && task.acceptedSeq!==undefined ? tr('已更改原会话的模型选择') : undefined)
  return <article className="kun-delivery" data-status={task.status} id={'kun-task-' + task.id}>
    <div className="kun-row">
      {task.noSession ? <span className="kun-grow">{tr('尚未创建执行会话')}</span>
        : task.unavailable ? <span className="kun-grow" >{tr('投递回执待核对')}</span>
        : <button className="kun-btn kun-grow" title={session && sessionLabel(state,session)} onClick={() => open(task.sessionId)}>
          <Icon name="open" size={14}/><span className="kun-grow">{session ? sessionLabel(state,session) : task.title}</span></button>}
      {task.actual && <small>{task.requested && task.requested !== task.actual ? task.requested + ' → ' : ''}{task.actual}</small>}
      <span>{mixed ? tr('共同轮次 · 待核对') : waiting && task.status==='running' ? tr('等待用户') : tr(taskStatus(task,state))}</span>
    </div>
    <div className="kun-row">
      <span className="kun-grow" title={task.title}>{task.title}</span>
      {closed(task) && !task.noSession && !mixed && !task.unavailable && task.acceptedSeq!==undefined && <button className="kun-btn" onClick={() => show({type:'result',task})}>{tr('查看原件')}</button>}
      {!closed(task) && task.kind==='dispatch' && !task.stoppedAt && <button className="kun-btn" onClick={()=>{
        void call<{detail:string}>('stop',{id:task.id}).then(r=>update(r.detail),e=>update(errorText(e)))
      }}>{tr('停止任务')}</button>}
      {!closed(task) && <button className="kun-btn" onClick={() => {
        void checkReceipt(task.id).then(update,e => update(errorText(e)))
      }}>{tr('核对')}</button>}
    </div>
    {(task.modelRequest || change || task.modelMismatch) && task.model && !mixed && <small>
      {routes.length ? tr('实际调用 · ')+routes.join(' → ') : tr('要求 · ')+modelLabel(task.model)}
      {selection && ' · '+uiMessage(selection)}
    </small>}
    {(notice || task.error) && <small role="status">{uiMessage(notice || task.error || '')}</small>}
  </article>
}

export type Feed = { before?: ReactNode; tails: Map<number,ReactNode>; after?: ReactNode; queue?: ReactNode }

// The native user.before slot excludes steering rows. Keep the native turn slot
// for ordinary messages and place only our own element before a later steer.
function InlineQueue({ children, steer }: { children:ReactNode; steer?:string }) {
  const fallback = useRef<HTMLDivElement>(null)
  const [seat] = useState(() => document.createElement('div'))
  useLayoutEffect(() => {
    const end = fallback.current!
    const root = end.closest('[data-conversation-scroll]')
    if (!root) return
    seat.className = 'kun'
    const place = () => {
      const row = steer === 'pending' ? root.querySelector('[data-pending-steering]') :
        steer && root.querySelector('[data-chat-node-key$="' + CSS.escape(steer) + '"][data-chat-flow-kind="steering"]')
      if (row) {
        if (row.previousSibling !== seat) row.before(seat)
        return
      }
      const anchor = root.querySelector('[data-kun-queue-anchor]') ?? end
      if (seat.parentNode !== anchor) anchor.append(seat)
    }
    place()
    const changes = new MutationObserver(place)
    changes.observe(root,{childList:true,subtree:true})
    return () => { changes.disconnect(); seat.remove() }
  },[seat,steer])
  return <><div ref={fallback} className="kun-inline kun-queue-end"/>{createPortal(children,seat)}</>
}

export function feed(actions:Actions, requests:{anchor?:number;queue:ReactNode;pendingIds:ReadonlySet<string>}, openFlow:(id:string)=>void,
  propose:(task:Task)=>void):Feed {
  const {state,show} = actions
  const messages = state.tasks.filter(t => t.kind === 'chat' && t.chatId === state.active)
  const blocks = new Map<number, {key:string; time:number; content:ReactNode}[]>()
  const at = (key:string, time:number, content:ReactNode, origin?:Task) => {
    const message = origin ?? messages.findLast(t => t.createdAt <= time)
    const target = !message ? -1 : closed(message) ? message.turn ?? -2 : -2
    if (!blocks.has(target)) blocks.set(target,[])
    blocks.get(target)!.push({key,time,content})
  }
  let queue: ReactNode
  if (requests.anchor !== undefined) {
    const time = requests.anchor
    const previous = messages.findLast(t=>t.createdAt<=time)
    const next = messages.find(t=>t.createdAt>time && (t.messageSeq!==undefined || !closed(t)))
    const steer = previous && next?.actual==='steer' ?
      !next.messageId ? 'pending' : previous.turn===next.turn ? next.messageId : undefined : undefined
    at('queue',time,<div data-kun-queue-anchor=""/>)
    queue = <InlineQueue steer={steer}>{requests.queue}</InlineQueue>
  }
  for (const t of messages) {
    if (t.historySummary && t.evidence?.replySeq!==undefined) {
      for (const cite of t.citations ?? []) if (cite.kind==='history' && cite.version)
        at('history:'+t.id+':'+cite.id,t.createdAt,
          <button className="kun-btn kun-source" title={cite.label} onClick={()=>show({type:'reply',citation:cite})}>
            <Icon name="history"/>{tr('总结来源 ·')} {cite.label}
          </button>,t)
    }
    for (const receipt of t.memory ?? []) at('memory:'+receipt.id+':'+receipt.version,t.createdAt,<MemoryNotice receipt={receipt} workspaces={state.workspaces}
      open={item => show({type:'memory',scope:item.scope,id:item.id})} undo={target => requestMemory({action:'undo',target})}/>,t)
    if (t.proposal) at('proposal:'+t.id,t.createdAt,
      <button className="kun-btn kun-action" onClick={() => propose(t)}>{tr('核对目标 ·')} {state.sessions.find(s=>s.id===t.proposal!.target.sessionId)?.title ?? tr('已失效')}</button>,t)
    if (t.monitoring) at('monitor:'+t.id,t.createdAt,
      <button className="kun-btn kun-action" onClick={() => show({type:'monitor',request:t.monitoring!})}>{tr('选择监测方式')}</button>,t)
  }
  // Other Sessions remain discoverable through the inbox and project panel.
  // Keep their approval cards in the chat without repeating every native turn.
  const singles = state.tasks.filter(t => !t.cleared && t.chatId===state.active && (t.kind === 'dispatch' || t.kind === 'workflow' && t.unavailable ||
    t.kind === 'chat' && t.status === 'unknown' && t.unconfirmed ||
    t.kind === 'observed' && !messages.length && !closed(t) && !requests.pendingIds.has(t.sessionId)))
  for (const task of singles) at('task:'+task.id,task.createdAt,<Delivery waiting={requests.pendingIds.has(task.sessionId)} task={task} actions={actions}/>,messages.find(m=>m.id===task.originId))
  for (const run of state.flows.runs) {
    const first = run.attempts[run.clearedAttempts ?? 0]
    const task = first && state.tasks.find(t=>t.id===first.id)
    if (!first || task?.cleared || (run.chatId ?? task?.chatId)!==state.active) continue
    const props = resultProps(actions,run.workflowId,openFlow,run)
    if (!props.workflow) continue
    const key = run.id ?? run.workflowId
    at('workflow:'+key,task?.createdAt ?? Date.parse(first.startedAt),
      <div id={'kun-task-'+key}><WorkflowSummary {...props}/></div>)
  }
  const elements = (i:number) => blocks.get(i)?.sort((a,b)=>a.time-b.time).map(({content,key}) =>
    <div key={key} className={i < 0 ? 'kun-inline' : 'kun-tail'}>{content}</div>)
  const tails = new Map<number,ReactNode>()
  for (const key of blocks.keys()) if (key >= 0) tails.set(key,elements(key))
  return {before:elements(-1),after:elements(-2),tails,queue}
}

export function Completed({state, go}: {state:Snapshot;go:(notice:TaskNotice)=>void}) {
  const items = notices(state)
  // Persist only identities. A different Kun chat or a detour to the worker
  // must not swallow completions, nor expose a revoked result from a cache.
  const seen = useRef<Set<string> | undefined>(undefined)
  const [keys,queue]=useState<string[]>([])
  const next=items.find(i=>i.key===keys[0])
  useEffect(()=>{
    const seenKeys=seen.current ??=new Set(readSaved<string[]>('notices',items.filter(i=>!i.skipped).map(i=>i.key)))
    const pending=items.filter(i=>!seenKeys.has(i.key)).sort((a,b)=>a.at-b.at).map(i=>i.key)
    queue(pending)
    try {sessionStorage.setItem('dsh-kun/notices',JSON.stringify([...seenKeys]))} catch { /* storage disabled */ }
  },[state.revision])
  const dismiss=()=>{
    if (!next || !seen.current) return
    seen.current.add(next.key)
    try {sessionStorage.setItem('dsh-kun/notices',JSON.stringify([...seen.current]))} catch { /* storage disabled */ }
    queue(old=>old.filter(k=>k!==next.key))
  }
  useEffect(()=>{
    if (!next) return
    const timer=setTimeout(dismiss,next.skipped?10000:5000)
    return ()=>clearTimeout(timer)
  },[next?.key])
  if (!next) return null
  return <button className="kun-btn kun-toast" aria-live="polite" title={next.label} onClick={()=>{go(next);dismiss()}}>
    {!next.skipped && <i className="kun-dot kun-done"/>}<span>{next.label}</span><Icon name="open"/>
  </button>
}
