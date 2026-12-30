import { t as tr, uiMessage } from './i18n.js'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { IconLinkOutlineRegular, IconNewChatOutlineMedium, IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationController, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import type { WorkflowSelection } from '../workflow/WorkflowEditor.js'
import { findWorkflowGraph, latestAttempt, replaceWorkflowGraph, type WorkflowAction } from '../workflow/model.js'
import { address, checkFollowUp, deliveryMode, resolveRecipient } from '../shared/routing.js'
import { closed, findTarget, type Citation, type Mode, type Send, type SessionRow, type Snapshot, type Target, type Task } from '../shared/protocol.js'
import { call, readSaved, Rejected, useSaved } from './api.js'
import { Hint } from './hint.js'
import { adopt, removeSelf } from './document.js'
import { selfRanges } from '../shared/self-reference.js'
import { previousChat } from '../shared/summary.js'
import { Icon, citationVisible, errorText, projectName, sessionLabel, type Detail } from './panel.js'

type Bound = Target & { persistent: boolean; origins?: string[] }
type Draft = { bound?: Bound; resume?:Bound; citations: Citation[]; source?: Send['source'] }
type Pending = { message: Send; preserveDraft?:boolean; rev: number; original: string; attachments: InputState['attachmentIds'] }
type NewDelivery = { key: string; chatId:string; target?:Target; ids: string[]; accelerated: boolean; gesture: 'enter'|'click' }
type Show = (detail?: Detail) => void

export type ArchivedDraft = { ref: SessionReference }

function currentTarget(state:Snapshot,target?:Target) {
  if (target && state.workspaces.some(w=>w.id===target.workspaceId)) return findTarget(state,target)
}

type DeliveryReceipt=Pick<Task,'id'|'acceptedSeq'|'unconfirmed'|'status'|'error'|'actual'> & {sessionId?:string}
function receiptUnclear(task: DeliveryReceipt) {
  return !!task.unconfirmed || task.status === 'unknown' && task.acceptedSeq === undefined
}

function hasContent(input: InputState, draft: Draft) {
  return !!(input.draft.trim() || input.attachmentIds.length || draft.source || draft.citations.length)
}

export function hasArchivedDraft(ctx: Context, ref: SessionReference) {
  const input = ctx.conversation.input.for(ref.binding.ctx).state.getSnapshot()
  return hasContent(input, readSaved<Draft>(ref.sessionId + '/draft', {citations:[]}))
}

function decision(state: Snapshot, input: InputState, bound?: Bound) {
  try {
    return resolveRecipient(state, input.draft, bound, input.occurrences.some(c => c.offset === 0))
  } catch (e) { return { text:input.draft, error:errorText(e) } }
}

function useBusyMode(ctx:Context) {
  const form = ctx.configForms.get<{ busyEnter:Mode }>('ui-conversation')
  return useSyncExternalStore(notify => form?.subscribe(notify) ?? (() => {}),
    () => form?.getSnapshot().value?.busyEnter ?? 'queue')
}

export function useComposer(ctx: Context, session: SessionReference, state: Snapshot, show: Show, selection?: WorkflowSelection | null) {
  const facade = ctx.conversation.input.for(session.binding.ctx)
  const input = useSyncExternalStore<InputState>(facade.state.subscribe, facade.state.getSnapshot)
  const busyEnter = useBusyMode(ctx)
  const [draft, save] = useSaved<Draft>(state.active + '/draft', {citations:[]})
  const [pending, hold] = useSaved<Pending | undefined>(state.active + '/pending',undefined)
  const greeting=state.chats.find(c=>c.id===state.active)?.greeting
  const untouched=!state.tasks.some(t=>t.chatId===state.active && t.acceptedSeq!==undefined &&
    (t.kind==='chat' || t.kind==='dispatch'))
  const invited=greeting==='new' && untouched && !!previousChat(state.chats,state.tasks)
  const [self,setSelf]=useState<{target:Target; chatId:string; rev:number}>()
  const [unseen, setUnseen] = useState(false)
  const [quarantine, allowQuarantine] = useState(false)
  const [newDelivery, confirmNew] = useState<NewDelivery>()
  const checkedReceipts = useRef(new Set<string>())
  const recentUnclear = useRef<{id:string; sessionId:string}>(undefined)
  const [warning, warn] = useState<string | {receiptError:string}>('')
  const [submitting, setBusy] = useState(false)
  const [nodeDraft, setNodes] = useSaved<(WorkflowSelection & {stamp:string}) | null>(state.active + '/selection', null)
  const [supplement, remember] = useSaved<{id:string; key:string} | undefined>(state.active + '/supplement',undefined)
  const composingUntil=useRef(0)
  const locked = useRef(false)
  const adjudication = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => adjudication.current?.abort(), [])
  const hasDraft = !!(input.draft.trim() || input.attachmentIds.length)
  const empty = !hasDraft && !draft.bound && !draft.source && !draft.citations.length
  const { bound, resume, source, citations } = draft
  const fallback=currentTarget(state,resume)
  const current = decision(state,input,bound)
  const target = currentTarget(state,'row' in current && current.row ? address(current.row) : bound)
  const error = 'error' in current ? current.error : ''
  const mode = target?.running ? busyEnter : undefined
  const controller = ctx.conversation as ConversationController
  const root = state.flows.workflows.find(g => g.id === nodeDraft?.workflowId)
  const graph = root && nodeDraft && findWorkflowGraph(root,nodeDraft.graphId)
  const nodes = graph?.nodes.filter(n => nodeDraft?.nodeIds.includes(n.id)) ?? []
  function selectedRun(flow:typeof root) {
    const latest=flow && state.flows.runs.find(r=>r.workflowId===flow.id)
    return latest?.workflow && latest.workflow.version===flow?.version ? latest : undefined
  }
  const run = selectedRun(root)
  function stamp(pick: WorkflowSelection) {
    const flow = state.flows.workflows.find(w=>w.id===pick.workflowId)
    const group = flow && findWorkflowGraph(flow,pick.graphId)
    const current = selectedRun(flow)
    return JSON.stringify(pick.nodeIds.map(id=>{
      const node = group?.nodes.find(n=>n.id===id)
      const attempt = latestAttempt(current,id)
      return [node?.workspaceId ?? group?.workspaceId ?? flow?.workspaceId,node?.target,attempt?.id,attempt?.sessionId]
    }))
  }
  const selectionStamp = selection?.nodeIds.length ? stamp(selection) : ''
  const staleNodes = nodeDraft && nodeDraft.stamp!==stamp(nodeDraft)
  // Prompt state holds addresses, never a cached project or session title.
  // Suppress invalid actions in this render, then forget the old approval
  // even if the same target becomes visible again later.
  function promptTarget(recipient:Target) {
    if (nodeDraft) return staleNodes ? undefined : currentTarget(state,recipient)
    if (target?.id===recipient.sessionId && target.workspaceId===recipient.workspaceId) return target
  }
  const selfRow=self && self.chatId===state.active && self.rev===input.draftRev
    ? promptTarget(self.target) : undefined
  const deliveryRow=newDelivery?.target && promptTarget(newDelivery.target)
  const deliveryVisible=newDelivery && newDelivery.chatId===state.active &&
    (newDelivery.target ? !!deliveryRow : !bound && !nodeDraft)
  const correction=useRef<AbortController | undefined>(undefined)
  useEffect(()=>()=>{
    correction.current?.abort()
  },[self,!!selfRow])
  useEffect(()=>{if (self && !selfRow) setSelf(undefined)},[self,selfRow])
  useEffect(()=>{setSelf(undefined)},[input.draftRev,bound,nodeDraft])
  useEffect(()=>{if (newDelivery && !deliveryVisible) confirmNew(undefined)},[newDelivery,deliveryVisible])
  useEffect(() => { if (!pending) warn('') }, [input.draftRev])
  useEffect(() => { confirmNew(undefined) }, [input.draftRev, input.attachmentIds, draft, nodeDraft])
  useEffect(() => {
    if (checkedReceipts.current.size)
      for (const task of state.tasks) if (!receiptUnclear(task)) checkedReceipts.current.delete(task.id)
    if (state.tasks.some(task => task.id === recentUnclear.current?.id)) recentUnclear.current = undefined
  }, [state.tasks])
  useEffect(() => {
    if (empty && !pending && !submitting) {
      const next = selection?.nodeIds.length ? {...selection,stamp:selectionStamp} : null
      if (JSON.stringify(next) !== JSON.stringify(nodeDraft)) setNodes(next)
    }
  }, [selection, selectionStamp, empty, submitting, pending])
  const freeze = submitting || !!pending
  // Admission into Kun and delivery to the chosen Session are independent.
  // Bind each receipt to the exact selection that originated the request.
  useEffect(() => {
    if (freeze || !bound?.origins?.length || bound.persistent) return
    if (state.tasks.some(t=>t.originId && bound.origins!.includes(t.originId) &&
        t.sessionId===bound.sessionId && t.workspaceId===bound.workspaceId &&
        t.acceptedSeq!==undefined && !t.unconfirmed)) {
      save({...draft,bound:resume,resume:undefined})
    }
  },[state.tasks,freeze,draft])
  const patch = (part: Partial<Draft>) => {
    if (freeze) return
    save({...draft,...part})
    warn('')
  }
  const bind = (row:SessionRow,persistent:boolean) => {
    if (freeze || locked.current) return
    if (!currentTarget(state,address(row))) {
      warn('目标已失效，请重新选择。')
      return
    }
    setNodes(null)
    patch({bound:{...address(row),persistent}, resume:persistent ? undefined : bound?.persistent ? bound : resume})
    show()
    facade.focus()
  }
  const cite = async (item:Citation) => {
    if (freeze || locked.current) return
    show()
    try {
      if ((item.kind === 'session' || item.kind === 'history') && item.version === undefined) {
        locked.current = true
        setBusy(true)
        warn('正在锁定引用…')
        const pinned = item.kind === 'session'
          ? await call<Citation>('freeze-reference',{id:item.id,workspaceId:item.workspaceId})
          : await call<Citation>('freeze-history',{id:item.id,scope:item.scope})
        item = {...pinned,label:item.label}
      }
      if (!citations.some(c => c.id === item.id && c.kind === item.kind && c.seq === item.seq &&
          c.path === item.path && c.version === item.version && c.taskId===item.taskId))
        patch({citations:[...citations,item]})
      else warn('')
    } catch (e) { warn(errorText(e)) }
    finally { locked.current = false; setBusy(false); facade.focus() }
  }
  const replaceCitation=(from:Citation,to:Citation)=>{
    if (freeze || !citations.includes(from)) { warn('引用已经变化，请重新选择。'); show(); return }
    if (from.kind!=='session' || to.kind!=='session' || from.id!==to.id || from.workspaceId!==to.workspaceId || !to.version) {
      warn('新回复与原项目或会话不符，引用已保留。')
      show()
      return
    }
    patch({citations:citations.map(c=>c===from?to:c)})
    show({type:'reply',citation:to})
  }
  const compose = (text: string, source?: Send['source'], destination?:Target) => {
    show()
    if (!empty || freeze) { warn('已保留当前草稿及接收者。请先处理草稿或解除绑定，再引用这项内容。'); return false }
    setNodes(null)
    patch({ source, bound: destination && { ...destination, persistent:false } })
    facade.setDraft(text)
    facade.focus()
    return true
  }
  const restore = ({ref}: ArchivedDraft) => {
    const now = facade.state.getSnapshot()
    if (freeze || locked.current || now.phase !== 'plain' || hasContent(now,draft) || bound || nodeDraft || !facade.canInsertReferences()) {
      warn('请先处理当前输入和通信目标，旧草稿仍保留。')
      return false
    }
    const previous = ctx.conversation.input.for(ref.binding.ctx).state.getSnapshot()
    if (readSaved<Pending | undefined>(ref.sessionId + '/pending', undefined) ||
      (previous.phase !== 'plain' && previous.phase !== 'claimed')) {
      warn('旧草稿的投递仍待核对，暂不能取回。')
      return false
    }
    const {citations, source} = readSaved<Draft>(ref.sessionId + '/draft', {citations:[]})
    if (!hasContent(previous, {citations,source})) {
      warn('上一段对话没有可取回的未发内容。')
      return true
    }
    adopt(ctx,ref,session)
    save({citations,source})
    setNodes(null)
    warn('旧草稿已取回，请重新核对通信目标。')
    facade.focus()
    return true
  }
  const clearIfSame = (p:Pending) => {
    const now = facade.state.getSnapshot()
    if (now.draft !== p.original || JSON.stringify(now.attachmentIds) !== JSON.stringify(p.attachments)) return
    if (now.draftRev !== p.rev) return
    for (const id of p.attachments) if (facade.removeAttachment(id)) controller.releaseDraftAttachment(id)
    facade.setDraft('')
  }
  const received = (p:Pending,t:DeliveryReceipt) => {
    setUnseen(false)
    if (t.id!==p.message.id || t.sessionId!==undefined && t.sessionId!==(p.message.followUp ? p.message.target?.sessionId : p.message.chatId)) {
      hold(undefined)
      allowQuarantine(false)
      warn('返回了其他投递的记录，未确认本次接收。已保留草稿、附件和通信目标，请先核对原任务。')
      return
    }
    if (receiptUnclear(t) || t.status === 'sending') {
      if (t.id === p.message.id && receiptUnclear(t))
        recentUnclear.current = {id:t.id,sessionId:p.message.followUp && p.message.target ? p.message.target.sessionId : p.message.chatId}
      hold(p)
      allowQuarantine(true)
      warn({receiptError:t.error ?? ''})
      return
    }
    if (recentUnclear.current?.id === t.id) recentUnclear.current = undefined
    checkedReceipts.current.add(t.id)
    allowQuarantine(false)
    hold(undefined)
    if (t.acceptedSeq === undefined) {
      warn(t.error || '原会话没有接收，已保留草稿。')
      return
    }
    if (!p.preserveDraft) clearIfSame(p)
    if (!p.message.summary) {
      const awaiting = bound && !bound.persistent && !p.message.followUp && p.message.target?.sessionId===bound.sessionId && p.message.target.workspaceId===bound.workspaceId
      save({bound:awaiting ? {...bound,origins:[...bound.origins ?? [],t.id]} : bound, resume, citations:[]})
    }
    warn('')
    facade.focus()
  }
  const check = async () => {
    if (!pending || locked.current) return
    locked.current = true
    setBusy(true)
    try {
      const task = await call<DeliveryReceipt|null>('check',{id:pending.message.id})
      if (!task) {
        if (!unseen) {
          setUnseen(true)
          allowQuarantine(false)
          warn('宿主尚未记录请求。可用相同标识重试，原目标和内容保持不变。')
          return
        }
        received(pending,await call<DeliveryReceipt>('send',{message:pending.message}))
        return
      }
      received(pending,task)
    } catch (e) {
      if (e instanceof Rejected) {
        if (unseen) { hold(undefined);setUnseen(false) }
        else allowQuarantine(true)
      }
      warn(errorText(e))
    }
    finally { setBusy(false); locked.current = false }
  }

  const release = async () => {
    if (!pending || locked.current) return
    if (quarantine) {
      hold(undefined)
      allowQuarantine(false)
      warn('已保留原投递记录和草稿。请先核对原任务，避免重复提交。')
      return
    }
    if (!unseen) return
    locked.current = true
    setBusy(true)
    try {
      if (await call<boolean>('withdraw',{id:pending.message.id})) {
        hold(undefined)
        warn('已撤回未接收的请求，草稿和接收者保留。')
      } else warn('宿主已经记录请求，请重新核对回执。')
      setUnseen(false)
    } catch(e) { warn(errorText(e)) }
    finally { locked.current = false;setBusy(false) }
  }

  async function checkPrior(delivery:NewDelivery) {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    try {
      let remaining = 0
      for (const task of await Promise.all(delivery.ids.map(id => call<DeliveryReceipt|null>('check',{id})))) {
        if (!task || receiptUnclear(task) || task.status === 'sending') remaining++
        else checkedReceipts.current.add(task.id)
      }
      if (!remaining) confirmNew(undefined)
      warn(remaining ? '仍有原投递待核对。你可以继续编辑或改投其他目标。' : '原回执已核对，请重新提交当前草稿。')
    } catch (e) { warn(errorText(e)) }
    finally { locked.current = false; setBusy(false) }
  }

  async function submit(accelerated:boolean, gesture:'enter'|'click', approved?:NewDelivery, summaryButton=false) {
    if (locked.current || pending) return
    locked.current = true
    setBusy(true)
    warn('')
    let intent: Pending | undefined
    try {
      const snapshot: InputState = facade.state.getSnapshot()
      if (snapshot.phase !== 'plain') return
      if (summaryButton) {
        const message:Send={id:crypto.randomUUID(),chatId:state.active,
          text:tr('帮我总结上一次的对话'),summary:true,
          mode:deliveryMode(busyEnter,session.binding.session.getSnapshot().running,accelerated)}
        intent={message,original:snapshot.draft,rev:snapshot.draftRev,attachments:snapshot.attachmentIds,preserveDraft:summaryButton}
        hold(intent)
        received(intent,await call<DeliveryReceipt>('send',{message}))
        return
      }
      const triggers = ctx.get('inputTriggers')?.sessionOf(session.binding.ctx)
      const slash = /^\s*(\/\S*)/u.exec(snapshot.draft)
      if (!approved && slash && triggers && !snapshot.occurrences.some(c => c.offset < slash[0].length)) {
        const attempt = new AbortController()
        adjudication.current = attempt
        const outcome = await triggers.adjudicate(snapshot.draft.trim(), attempt.signal, {attachments:snapshot.attachmentIds.length})
        if (attempt.signal.aborted || outcome === 'handled') return
        const current = facade.state.getSnapshot()
        if (current.draftRev !== snapshot.draftRev || current.attachmentIds !== snapshot.attachmentIds)
          throw new Error('草稿已经改变，未提交。')
        if (outcome !== undefined) {
          if ('claim' in outcome) {
            if (!facade.beginCommand(outcome.claim, {start:slash[0].length-slash[1].length,end:slash[0].length,draftRev:snapshot.draftRev}))
              throw new Error('草稿已经改变，命令未执行。')
            facade.submit(undefined,gesture)
          }
          return
        }
      }
      const live = decision(state,snapshot,bound)
      if ('error' in live) return
      let row = live.row
      let followUp: Send['followUp']
      if (row && !bound) {
        show({type:'target',target:address(row)})
        return
      }
      if (nodeDraft && nodes.every(n => !latestAttempt(run,n.id)) &&
          (snapshot.occurrences.length || /dsh-session:/iu.test(snapshot.draft))) {
        throw new Error('未启动节点只接收任务说明。会话引用仍保留在草稿中，可在启动后发送。')
      }
      let text = ''
      let cursor = 0
      const references: [number,number][] = []
      for (const c of snapshot.occurrences) {
        if (!triggers || c.invalid || c.offset < cursor) throw new Error('有失效的原生引用，请先核对。')
        const value = await triggers.serializeReference(c.source,c.ref,new AbortController().signal)
        text += snapshot.draft.slice(cursor,c.offset)
        references.push([text.length, text.length + value.length])
        text += value
        cursor = c.offset + c.length
      }
      text += snapshot.draft.slice(cursor)
      if (nodeDraft) {
        if (staleNodes || !root || !graph || nodes.length !== nodeDraft.nodeIds.length || row)
          throw new Error('草稿的工作流目标已变更或冲突，请重新核对。')
        const attempts = nodes.map(n => latestAttempt(run,n.id))
        if (attempts.every(a => !a)) {
          if (snapshot.attachmentIds.length || citations.length || source) throw new Error('未启动节点只接收任务说明。附件与引用仍保留在草稿中，可在启动后发送。')
          const next = { ...graph, nodes:graph.nodes.map(n => nodes.includes(n) ? { ...n, prompt:n.prompt + '\n\n' + text } : n) }
          const key = JSON.stringify([root.id, graph.id, nodes.map(n=>n.id).sort(), text])
          const request = supplement?.key === key ? supplement : {id:crypto.randomUUID(),key}
          const operation: WorkflowAction = {type:'edit', workflowId:root.id, workflow:replaceWorkflowGraph(root,next), base:JSON.stringify(root)}
          remember(request)
          await call('workflow',{operation,supplementId:request.id})
          remember(undefined)
          if (facade.state.getSnapshot().draftRev === snapshot.draftRev) facade.setDraft('')
          return
        }
        if (attempts.length !== 1 || !attempts[0]?.sessionId) throw new Error('请单选需要继续的已启动任务，或选择尚未派发的任务组。')
        row = state.sessions.find(s => s.id === attempts[0]!.sessionId)
        if (!row) throw new Error('原会话不可访问。')
        followUp = {workflowId:root.id,nodeId:nodes[0].id,attemptId:attempts[0].id}
        checkFollowUp(state.flows,followUp,address(row))
      }
      const target = row ? address(row) : undefined
      const sessionId = (row?.id ?? state.active) as SessionId
      if (selfRanges(text,sessionId).length) {
        if (!row) throw new Error('当前对话不能引用自身会话，请先移除对应引用。')
        if (facade.state.getSnapshot().draftRev!==snapshot.draftRev) throw new Error('草稿已经改变，未提交。')
        setSelf({target:address(row),chatId:state.active,rev:snapshot.draftRev})
        return
      }
      const ids = state.tasks.filter(t => t.sessionId === sessionId && !checkedReceipts.current.has(t.id) &&
        (t.kind === 'dispatch' || t.kind === 'chat') && receiptUnclear(t)).map(t => t.id)
      const recent = recentUnclear.current
      if (recent?.sessionId === sessionId && !checkedReceipts.current.has(recent.id) && !ids.includes(recent.id)) ids.push(recent.id)
      const key = JSON.stringify([target, snapshot.draftRev, snapshot.attachmentIds, draft, followUp, text, references])
      if (approved && approved.key !== key) {
        confirmNew(undefined)
        throw new Error('草稿或通信目标已变化，请重新提交。')
      }
      if (ids.some(id => !approved?.ids.includes(id))) {
        const current = facade.state.getSnapshot()
        if (current.draftRev !== snapshot.draftRev || current.attachmentIds !== snapshot.attachmentIds)
          throw new Error('草稿已经改变，未提交。')
        confirmNew({key,chatId:state.active,target,ids,accelerated,gesture})
        return
      }
      confirmNew(undefined)
      if (row && snapshot.attachmentIds.length) await call('validate',{target})
      const uploadTo = followUp ? sessionId : state.active as SessionId
      const resolved = controller.resolveDraftAttachments(snapshot.attachmentIds)
      if (resolved.length !== snapshot.attachmentIds.length) throw new Error('请重新选择失效的附件。')
      const files = []
      for (const attachment of resolved) {
        const file = attachment.file
        const result = attachment.kind === 'image'
          ? await ctx.fileUpload.uploadImage(uploadTo,file,file.type as Parameters<typeof ctx.fileUpload.uploadImage>[2],file.name)
          : await ctx.fileUpload.upload(uploadTo,file,file.name)
        if (!result.ok) throw new Error('附件上传失败，已保留草稿。')
        files.push(result.value.receiptId)
      }
      const now = facade.state.getSnapshot()
      if (snapshot.draftRev !== now.draftRev || JSON.stringify(now.attachmentIds) !== JSON.stringify(snapshot.attachmentIds))
        throw new Error('草稿已经改变，未提交。')
      const running = row?.running ?? session.binding.session.getSnapshot().running
      const message:Send = { id:crypto.randomUUID(), chatId:state.active, text, flowId:selection?.workflowId, target,
        nativeReference:references[0]?.[0] === 0, references, mode:deliveryMode(busyEnter,running,accelerated),
        ...(approved && {confirmedReceipts:approved.ids}),
        files, citations, followUp, source:source && {id:source.id,
          intent:resolveRecipient(state,text,target,references[0]?.[0] === 0).text} }
      intent = {message,original:snapshot.draft,rev:snapshot.draftRev,attachments:snapshot.attachmentIds}
      hold(intent)
      received(intent,await call<DeliveryReceipt>('send',{message}))
    } catch (e) {
      if (intent && !(e instanceof Rejected)) warn('连接中断，回执待核对，未自动重发。')
      else { hold(undefined); warn(errorText(e)) }
    } finally { adjudication.current = undefined; locked.current = false; setBusy(false) }
  }

  // Keep ordinary submissions native. Scoped input must keep its recipient even
  // when the native slash pipeline has no command for the text.
  function route(e:KeyboardEvent|MouseEvent, accelerated:boolean, gesture:'enter'|'click') {
    const snapshot: InputState = facade.state.getSnapshot()
    if (snapshot.phase !== 'plain' || !snapshot.draft.trim() && !snapshot.attachmentIds.length) return
    if (!locked.current && !pending && recentUnclear.current?.sessionId !== state.active && !nodeDraft && !selection && !source && !bound && !citations.length && !snapshot.occurrences.length &&
      !state.tasks.some(t=>t.sessionId===state.active && (t.unconfirmed || t.status==='unknown') && !closed(t)) &&
      !/^\s*[@＠]/.test(snapshot.draft)) return
    const triggers = ctx.get('inputTriggers')?.sessionOf(session.binding.ctx)
    e.preventDefault()
    e.stopPropagation()
    if (gesture === 'enter' && triggers?.menu.getSnapshot().open && triggers.arbitrate('enter', false) !== 'pass') return
    void submit(accelerated,gesture)
  }
  const handlers = {
    onCompositionEndCapture() { composingUntil.current=Date.now()+10 },
    onKeyDownCapture(e:KeyboardEvent) {
      // Read DSH's live Lexical root marker. Its registration follows
      // editor replacements, so a detached root cannot leave Kun composing.
      // Preserve the native 10 ms guard for a trailing macOS Enter.
      if (e.key!=='Enter' || e.shiftKey || e.altKey || e.repeat || e.getModifierState?.('AltGraph') ||
          e.ctrlKey && e.metaKey || e.keyCode===229 || e.isComposing || Date.now()<composingUntil.current ||
          (e.target as Element).closest('[data-composer-composing]') ||
          !(e.target as Element).closest('[data-composer-input]')) return
      route(e,e.metaKey || e.ctrlKey,'enter')
    },
    onClickCapture(e:MouseEvent) {
      const button = (e.target as Element).closest<HTMLButtonElement>('button[aria-busy]')
      if (button && !button.disabled && button.closest('[data-slot]')?.getAttribute('data-slot') === 'conversation.composer.bar') route(e,false,'click')
    },
  }
  async function correctSelf(reply:boolean) {
    if (!self || !selfRow || freeze || locked.current) return
    const row=selfRow
    const request=correction.current=new AbortController()
    locked.current=true
    setBusy(true)
    try {
      const pinned=reply ? await call<Citation>('freeze-reference',{id:row.id,workspaceId:row.workspaceId},request.signal) : undefined
      if (request.signal.aborted) return
      removeSelf(facade,row.id,self.rev)
      if (pinned && !citations.some(c=>c.kind===pinned.kind && c.id===pinned.id && c.seq===pinned.seq && c.version===pinned.version))
        patch({citations:[...citations,{...pinned,label:row.title}]})
      setSelf(undefined)
      warn('')
      facade.focus()
    } catch (e) { if (!request.signal.aborted) warn(errorText(e)) }
    finally { correction.current=undefined;locked.current=false;setBusy(false) }
  }
  const welcome=greeting==='first' || (greeting==='new' && untouched) ?
    <div data-kun-welcome="" className="kun-welcome">
      <p>{greeting==='first'
        ? tr('你好，我是 Kun。我可以帮你查看会话进度、处理待办、转交任务，也可以把多个会话组织成一个工作流。直接告诉我想做什么，或从左侧拖入一个会话。')
        : invited ? tr('你好，我是 Kun。需要我帮你总结上一次的对话吗？') : tr('你好，我是 Kun。')}</p>
      {invited && <div className="kun-row">
        <button className="kun-btn kun-action" disabled={freeze} onClick={()=>void submit(false,'click',undefined,true)}>{tr('帮我总结')}</button>
        <button className="kun-btn" disabled={freeze} onClick={()=>void call('dismiss-greeting',{id:state.active}).catch(e=>warn(errorText(e)))}>{tr('暂时不用')}</button>
      </div>}
    </div> : null
  const tools = <>
    <Hint label={tr('选择通信目标')} side="top">
      <button className="kun-btn kun-tool" disabled={freeze} aria-label={tr('选择通信目标')}
        aria-pressed={!!bound} onClick={() => show({type:'target'})}><IconLinkOutlineRegular size={17}/></button>
    </Hint>
    <Hint label={tr('清空 Kun 的面板记录')} side="top">
      <button className="kun-btn kun-tool" aria-label={tr('清空 Kun 的面板记录')}
        onClick={() => show({type:'clear'})}><IconTrashOutlineRegular size={17}/></button>
    </Hint>
    <Hint label={tr('开启新对话')} side="top">
      <button className="kun-btn kun-tool" aria-label={tr('开启新对话')}
        onClick={() => show({type:'new'})}><IconNewChatOutlineMedium size={17}/></button>
    </Hint>
  </>
  const dock = <>
    {selfRow && <div className="kun-warning" role="group" aria-label={tr('核对会话自引用')}>
      {tr('接收者「{0}」不能引用自身会话，草稿和附件已保留。',sessionLabel(state,selfRow))}
      <button className="kun-btn" disabled={freeze} onClick={()=>void correctSelf(false)}>{tr('移除会话引用')}</button>
      <button className="kun-btn" disabled={freeze} onClick={()=>void correctSelf(true)}>{tr('改引具体回复')}</button>
      <button className="kun-btn" disabled={freeze} onClick={()=>show({type:'target'})}>{tr('更换接收者')}</button>
    </div>}
    {(bound || target || nodeDraft || source || citations.length > 0) && <div className="kun-chips">
      {(bound || target) && <button className="kun-btn kun-chip" title={tr('解除绑定')} disabled={freeze} onClick={() => {
        if (!bound && target) facade.setDraft(current.text)
        patch({bound:resume,resume:undefined})
      }}><Icon name="link" size={14}/>{target ? sessionLabel(state,target) : tr('目标已失效，请重新选择')} · {bound?.persistent ? tr('持续通信') : tr('单次通信')}
        {resume && (fallback ? tr(' · 本次发给 {0}，目标接收后恢复 {1}（{2}）',target?.title ?? tr('已失效的目标'),fallback.title,projectName(state,fallback.workspaceId)) : tr(' · 原持续目标已失效，恢复后须重选'))}
        {mode && tr(' · 忙碌 ') + mode}<Icon name="close" size={13}/></button>}
      {nodeDraft && <button className="kun-btn kun-chip" disabled={freeze} onClick={() => setNodes(null)}>
        {staleNodes ? tr('节点已变化，请重新核对') : nodes.length > 1 ? tr('已选 {0} 个节点',nodes.length) : nodes[0]?.title ?? tr('请核对任务')}<Icon name="close" size={13}/></button>}
      {source && <button className="kun-btn kun-chip" disabled={freeze} onClick={() => patch({source:undefined})}>
        {tr('引用事件 ·')} {state.events.find(e => e.id === source.id)?.title ?? tr('发送时核对访问权限')}<Icon name="close" size={13}/></button>}
      {citations.map((c,i) => {
        const hidden = !citationVisible(state,c)
        const label = hidden ? tr('来源不可访问') : c.label
        const original=!hidden && (c.kind==='task' || c.kind==='file') ?
          state.tasks.find(t=>t.id===(c.kind==='task'?c.id:c.taskId)) : undefined
        const version=original && c.kind==='file' && [original.evidence,...(original.priorResults??[]).map(r=>r.evidence)]
          .find(e=>e?.files.some(f=>f.path===c.path && f.seq===c.seq))
        const file=version && version.files.find(f=>f.path===c.path && f.seq===c.seq)
        return <span key={JSON.stringify([i,c.kind,c.id,c.seq,c.path,c.version])} className="kun-reference-chip kun-chip">
        {(c.kind === 'session' || c.kind==='history') && c.version ? <button className="kun-btn" onClick={() => show({type:'reply',citation:c})}
          title={hidden ? label : c.kind==='history' ? tr('查看历史引用 · ')+label : projectName(state,c.workspaceId) + ' / ' + label + tr(' · 回复 #') + c.seq}>
          <Icon name="book" size={14}/>{label}
        </button> : original && (c.kind==='task' || file) ? <button className="kun-btn"
          onClick={()=>show({type:'result',task:original,file:file||undefined,replySeq:version?version.replySeq:c.seq})}
          title={tr('查看引用原件 · ')+label}><Icon name="book" size={14}/>{label}</button>
          : <span><Icon name="book" size={14}/>{label}</span>}
        <button className="kun-btn" disabled={freeze} aria-label={tr('移除引用 ') + label}
          onClick={() => patch({citations:citations.filter(x => x !== c)})}><Icon name="close" size={13}/></button>
      </span>})}
    </div>}
    {((warning || error) || freeze) && <div className="kun-warning" role="status">{typeof warning==='string' ? uiMessage(warning || (submitting ? '正在核对接收…' : error || '回执待核对')) :
      [uiMessage(warning.receiptError),tr('回执待核对，已阻止重复发送。')].filter(Boolean).join(' ')}
      {pending && !submitting && <button className="kun-btn" onClick={() => void check()}>{unseen ? tr('重试原请求') : tr('核对回执')}</button>}
      {pending && !submitting && (unseen || quarantine) &&
        <button className="kun-btn" onClick={() => void release()}>{unseen?tr('撤回未接收请求'):tr('保留待核对，继续编辑')}</button>}
      {warning && !pending && <button className="kun-btn" onClick={() => warn('')}>{tr('关闭')}</button>}</div>}
    {newDelivery && deliveryVisible && <div className="kun-warning" role="group" aria-label={tr('另发任务确认')}>
      <span role="status">{tr('「{0}」有原投递回执待核对。确认后会将当前草稿作为独立的新任务发送。',deliveryRow ? sessionLabel(state,deliveryRow) : tr('当前 Kun 对话'))}</span>
      <button className="kun-btn" disabled={freeze} onClick={() => void checkPrior(newDelivery)}>{tr('核对原回执')}</button>
      <button className="kun-btn" disabled={freeze} onClick={() => { confirmNew(undefined); facade.focus() }}>{tr('继续编辑')}</button>
      <button className="kun-btn kun-action" disabled={freeze}
        onClick={() => void submit(newDelivery.accelerated,newDelivery.gesture,newDelivery)}>{tr('确认另发新任务')}</button>
    </div>}
  </>
  return { draft, bind, cite, replaceCitation, compose, restore, tools, dock, welcome, handlers, freeze, hasDraft:hasContent(input,draft),
    discard:() => {
      for (const id of facade.state.getSnapshot().attachmentIds) if (facade.removeAttachment(id)) controller.releaseDraftAttachment(id)
      facade.setDraft('')
      save({citations:[]})
    } }
}
