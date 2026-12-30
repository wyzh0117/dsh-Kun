import { receiptEvidence } from '../shared/receipts.js'
import { resolve } from 'node:path'
import { readableTitle } from '../shared/self-reference.js'
import { locationAt } from './artifacts.js'
import { fileRoot, openInProject } from './files.js'
import { createHash } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Citation, Directory, KunState, Task } from '../shared/protocol.js'
import { hasChatContent, previousChats } from '../shared/summary.js'
import type { Catalog } from './directory.js'
import { literalContext, readEvents, sessionReply, transcript } from './history.js'
import { workflowAccess } from './workflow-access.js'

// Do not await between checking the live owners and releasing text. A grant
// checked before another project's status or projection can already be stale.
function currentOwner(catalog:Catalog,id:string,workspaceId:unknown) {
  const owner=catalog.owner(id,'current')
  if (!owner || owner.id!==workspaceId) throw new Error('会话已归档、不可访问或项目已改变。')
  return owner
}

export async function listReplies(catalog:Catalog, id:string, workspaceId:string, offset:unknown=0, limit:unknown=20) {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset<0 ||
      typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit<1 || limit>80)
    throw new Error('回复 offset 从 0 开始，limit 为 1–80 的整数。')
  const target = {sessionId:id, workspaceId}
  await catalog.assertTarget(target)
  const {events} = await catalog.ctx.sessionQuery.readSurface(id as SessionId)
  await catalog.assertTarget(target)
  currentOwner(catalog,id,workspaceId)
  const items: (Citation & {preview:string})[] = []
  let total = 0
  for (let i=events.length-1; i>=0; i--) {
    const event = events[i]
    if (event.type !== 'assistant/message') continue
    const reply = sessionReply([event])
    if (!reply || total++ < offset || items.length >= limit) continue
    const {seq,time,version,text} = reply
    items.push({kind:'session',id,workspaceId,label:id,seq,time,version,preview:text.slice(0,200)})
  }
  return {items,total,nextOffset:offset+limit<total ? offset+limit : null}
}

export async function frozenReply(catalog:Catalog,cite:Citation) {
  if (cite?.kind !== 'session' || typeof cite.workspaceId !== 'string' ||
      !Number.isSafeInteger(cite.seq) || typeof cite.version !== 'string')
    throw new Error('这条引用没有锁定回复。请移除后重新引用。')
  const target = {sessionId:cite.id,workspaceId:cite.workspaceId}
  try { await catalog.assertTarget(target) }
  catch { throw new Error('引用的原会话或项目已不可访问。请移除或重选这条引用。') }
  const reply = sessionReply((await catalog.ctx.sessionQuery.readSurface(cite.id as SessionId)).events, cite.seq)
  await catalog.assertTarget(target)
  currentOwner(catalog,cite.id,cite.workspaceId)
  if (!reply || reply.version !== cite.version)
    throw new Error('锁定的回复已删除或版本已改变。请移除或重选这条引用。')
  return reply
}

function historyScope(state:KunState, directory:Directory, id:string, scope?:Citation['scope']) {
  const access = workflowAccess(state,directory)
  const issue = access.historyIssue(id,scope,false)
  if (issue) throw new Error(issue)
  const tasks = state.tasks.filter(t => hasChatContent(t) && t.sessionId===id)
  const taskGraphs = new Set(state.tasks.filter(t => t.kind==='workflow' && t.chatId===id &&
    (!scope?.workspaceId || t.workspaceId===scope.workspaceId)).map(t=>t.workflowId))
  const workflows = state.flows.workflows.filter(g => access.workflowIds.has(g.id) &&
    (taskGraphs.has(g.id) || (state.flowChats?.[g.id]===id || tasks.some(t => t.suggestedFlow===g.id)) &&
      (!scope?.workspaceId || g.workspaceId===scope.workspaceId)))
  return {tasks,workflows,chatProject:access.chatProject}
}

// Title matches may avoid opening a transcript, but still need the same
// source-chain check as a full-text hit. A missing archive must not discard
// matches in unrelated conversations or become an implicit empty result.
export async function searchHistory(catalog:Catalog, text:string, signal:AbortSignal) {
  const query=text.trim().toLowerCase()
  const matches:string[]=[]
  let incomplete=false
  const directory=await catalog.list()
  const state=catalog.db.read()
  for (const chat of state.chats.filter(c=>c.archivedAt!==undefined)) {
    signal.throwIfAborted()
    try {
      if (readableTitle(chat.title).toLowerCase().includes(query)) historyScope(state,directory,chat.id)
      else if (!(await historyLines(catalog,chat.id)).some(line=>line.text.toLowerCase().includes(query))) continue
      matches.push(chat.id)
    } catch {
      signal.throwIfAborted()
      incomplete=true
    }
  }
  signal.throwIfAborted()
  const latest=await catalog.list()
  const now=catalog.db.read()
  const visible=matches.filter(id=>{
    try { historyScope(now,latest,id); return true }
    catch { return false }
  })
  signal.throwIfAborted()
  return {matches:visible,incomplete:incomplete || visible.length!==matches.length}
}

export async function historyLines(catalog:Catalog,id:string,scope?:Citation['scope']) {
  const before = await catalog.list()
  historyScope(catalog.db.read(),before,id,scope)
  const lines = transcript(await readEvents(catalog.ctx,id))
  const after = await catalog.list()
  const {tasks,workflows,chatProject} = historyScope(catalog.db.read(),after,id,scope)
  const receipts = new Map(tasks.map(t => [t.id,t]))
  const selected = new Set<number>()
  const excluded = new Set<number>()
  for (const line of lines) {
    if (line.role!=='user') continue
    const task = line.requestId && receipts.get(line.requestId)
    if (!task) {
      if (line.turn!==undefined) excluded.add(line.turn)
      continue
    }
    // Do not recursively include injected citation blocks or model context.
    if (task.userLength!==undefined) line.text = line.text.slice(0,task.userLength)
    if (line.turn===undefined) continue
    if ((!scope?.workspaceId || chatProject(task)===scope.workspaceId) &&
      (!scope?.workflow || workflows.some(g => g.id===task.suggestedFlow || g.id===task.flowId)))
      selected.add(line.turn)
    else excluded.add(line.turn)
  }
  const allowed = scope?.workspaceId || scope?.workflow ? lines.filter(l => l.turn!==undefined && selected.has(l.turn) && !excluded.has(l.turn)) : lines
  if (scope?.seqs===undefined) return allowed
  if (!Array.isArray(scope.seqs) || !scope.seqs.length || !scope.seqs.every(Number.isSafeInteger))
    throw new Error('请指定有效的历史消息序号。')
  const chosen=new Set(scope.seqs)
  const subset=allowed.filter(l=>chosen.has(l.seq))
  if (subset.length!==scope.seqs.length) throw new Error('所选历史消息已失效或重复，请重新选择。')
  return subset
}

export async function historySnapshot(catalog:Catalog,id:string,scope?:Citation['scope'],pinnedVersion?:string) {
  const chat = catalog.db.read().chats.find(c => c.id===id && c.archivedAt!==undefined)
  if (!chat) throw new Error('所选对话尚未归档或已不可用。')
  const lines = await historyLines(catalog,id,scope)
  // A workflow may have finished after its draft appeared in chat. Include
  // only verified receipt metadata belonging to this conversation and scope.
  const directory = await catalog.list()
  const state = catalog.db.read()
  const receipts = workflowAccess(state,directory).historyReceipts(id,scope)
  // Receipt labels belong only to this readable, ordered snapshot. An
  // existing pin must still return the exact text (and offsets) it froze.
  const material=[id,scope?.workspaceId,scope?.workflow,lines,receipts]
  const fingerprint=(parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  const previous=fingerprint(material)
  const numbered=receipts.length>0 && pinnedVersion!==previous
  const version=numbered ? fingerprint([...material,'receipt-labels-v1']) : previous
  const indexed=receipts.map((r,i)=>({...r,...(numbered && {label:'R'+(i+1)})}))
  // Keep the origin on every independently paged record. Mentioned Session
  // IDs in quoted replies belong to the data and are not archive locators.
  const text = [...lines.map(l => '[Kun '+id+' #'+l.seq+'] '+l.role+': '+l.text),
    ...receipts.map((r,i)=>'[Kun '+id+' 工作流回执'+(numbered ? ' '+indexed[i].label : '')+'] '+JSON.stringify(r))].join('\n')
  if (!text) throw new Error('指定历史范围没有可引用的正文，请重新选择。')
  return {text,lines,receipts:indexed,version,time:chat.archivedAt!,seq:lines.at(-1)?.seq ?? 0}
}

export async function freezeHistory(catalog:Catalog,id:string,scope?:Citation['scope']):Promise<Citation> {
  const {version,seq,time} = await historySnapshot(catalog,id,scope)
  return {kind:'history',id,label:scope?.workspaceId?'指定项目的对话':readableTitle(catalog.db.read().chats.find(c=>c.id===id)!.title),scope,version,seq,time}
}

export async function readReference(catalog:Catalog,cite:Citation) {
  if (cite?.kind!=='history') return frozenReply(catalog,cite)
  if (!cite.version) throw new Error('历史版本未锁定，请移除并重新引用。')
  const snapshot = await historySnapshot(catalog,cite.id,cite.scope,cite.version)
  if (snapshot.version!==cite.version || snapshot.seq!==cite.seq)
    throw new Error('引用历史已改变，请移除或重选。')
  return snapshot
}

// Capture only the workflow evidence. A recipient check can yield long
// enough for an attempt to change even when the conversation is read-only.
export function pinReceipts(cite:Citation,value:Awaited<ReturnType<typeof historySnapshot>>) {
  const expected=JSON.stringify(value.receipts.map(({label,...raw})=>raw))
  return (access:ReturnType<typeof workflowAccess>)=>{
    if (JSON.stringify(access.historyReceipts(cite.id,cite.scope))!==expected)
      throw new Error('引用的工作流回执已改变，请移除或重选。')
  }
}

// Only the explicit summary button or a scoped model lookup supplies a range.
// Free text never selects projects, recipients or a number of conversations.
export async function summaryReferences(catalog:Catalog,directory:Directory,
  range:{count?:number;workspaceId?:string;workflow?:true}={}) {
  const state = catalog.db.read()
  const {count=1,workspaceId,workflow}=range
  if (!Number.isSafeInteger(count) || count<1) throw new Error('请指定有效的历史范围。')
  if (workspaceId!==undefined && !directory.workspaces.some(w=>w.id===workspaceId))
    throw new Error('指定项目不可访问。')
  const scope=workflow || workspaceId ? {workspaceId,workflow} : undefined
  // Select on raw receipts first. Hiding a project or clearing a panel must
  // never silently substitute an older chat for the one the user agreed to.
  const chats=previousChats(state.chats,state.tasks)
  const selected=chats.filter(c=>!workspaceId || state.tasks.some(t=>t.workspaceId===workspaceId &&
    ((hasChatContent(t) && t.sessionId===c.id) ||
      ((t.kind==='workflow' || t.kind==='dispatch') && t.chatId===c.id)))).slice(0,count)
  if (!selected.length) throw new Error('没有匹配指定历史范围的对话。')
  for (const chat of selected) historyScope(state,directory,chat.id,scope)
  const citations: Citation[] = []
  for (const chat of selected) citations.push(await freezeHistory(catalog,chat.id,scope))
  return citations
}

// Offsets and omission counts use the same UTF-16 units as DSH text ranges.
export function referencePreview(value:string,taskId:string,index:number,budget:number) {
  if (value.length<=budget) return literalContext(value)
  const head = Math.floor(budget/2), tail = budget-head
  const locator = JSON.stringify({taskId,index,offset:head})
  return literalContext(value.slice(0,head)) +
    '\n[省略 ' + (value.length-budget) + ' 个 UTF-16 单元，共 ' + value.length +
    '。调用 kun_read_reference ' + locator + ' 按 nextOffset 读取。全文分析须读足全文，无法读取请说明缺失范围。]\n' +
    literalContext(value.slice(value.length-tail))
}

export async function readPage(catalog:Catalog,sessionId:string,input:Record<string,unknown>) {
  const {taskId,index,offset=0} = input
  const hint = catalog.db.read().active===sessionId
    ? '若要查委托原答，用 kun_sessions({taskId: 任务 id, workspaceId: 项目 id})，不要猜测 index。'
    : '仅使用省略提示中的定位信息，不要猜测编号。'
  if (typeof taskId!=='string' || typeof index!=='number' || !Number.isSafeInteger(index) || index<0 ||
     typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0)
    throw new Error('请使用引用中给出的 taskId、index 和非负整数 offset。'+hint)
  const initial=catalog.db.read()
  const task = initial.tasks.find(t=>t.id===taskId && t.sessionId===sessionId)
  const cite = task?.citations?.[index]
  if (!task || !cite || !['session','history'].includes(cite.kind) || task.messageSeq===undefined)
    throw new Error('未找到当前接收者已收到的指定引用，请核对 taskId 和 index。'+hint)
  // A receipt can acquire unrelated evidence while we read. Pin only the
  // recipient, consumed message and exact citation that grant this page.
  const grant = (row:Task) => JSON.stringify([row.kind,row.chatId,row.workspaceId,row.messageSeq,row.citations?.[index]])
  const expected=grant(task)
  const check = async () => {
    if (task.kind!=='chat') await catalog.assertTarget({sessionId,workspaceId:task.workspaceId!})
    else if (task.workspaceId && !await catalog.accessible(task.workspaceId))
      throw new Error('接收对话已变更或项目已不可用。')
  }
  const receiver = (state:KunState) => {
    const current=state.tasks.find(t=>t.id===taskId && t.sessionId===sessionId)
    if (!current || grant(current)!==expected) throw new Error('接收回执或引用已变更。')
    if (current.kind!=='chat') currentOwner(catalog,sessionId,current.workspaceId)
    else if (state.active!==sessionId)
      throw new Error('接收对话已变更或项目已不可用。')
  }
  if (task.kind==='chat') receiver(initial)
  await check()
  receiver(catalog.db.read())
  const value = await readReference(catalog,cite)
  const {text,version} = value
  const recheck='receipts' in value ? pinReceipts(cite,value) : undefined
  await check()
  // Archived Kun content can depend on multiple sessions and projects.
  // Refresh that entire graph after the recipient check, then check both
  // ends synchronously in the same turn, including the current chat context.
  const directory=cite.kind==='history' ? await catalog.list() : undefined
  const state=catalog.db.read()
  receiver(state)
  if (directory) {
    if (task.workspaceId && !directory.workspaces.some(w=>w.id===task.workspaceId))
      throw new Error('接收项目已不可用。')
    recheck!(workflowAccess(state,directory))
  } else currentOwner(catalog,cite.id,cite.workspaceId)
  if (offset>=text.length) throw new Error('offset 已超出正文，共 '+text.length+' 个 UTF-16 单元。')
  const end = Math.min(offset+8000,text.length)
  return {version,offset,total:text.length,nextOffset:end<text.length ? end : null,text:text.slice(offset,end)}
}


export async function referenceFile(catalog:Catalog,id:string,workspaceId:unknown,path:string,citation?:Citation) {
  let recheck:ReturnType<typeof pinReceipts> | undefined
  const result=citation?.kind==='task' ? citation : undefined
  if (result && (result.sessionId!==id || result.workspaceId!==workspaceId || !Number.isSafeInteger(result.seq)))
    throw new Error('原答坐标与会话不匹配。')
  if (citation && !result) {
    if (citation.id!==id || citation.kind==='session' && citation.workspaceId!==workspaceId) throw new Error('引用来源不匹配。')
    const value=await readReference(catalog,citation)
    if ('receipts' in value) recheck=pinReceipts(citation,value)
  }
  const own = catalog.db.read().chats.some(c=>c.id===id)
  const receipt=result && catalog.db.read().tasks.find(t=>t.id===result.id)
  const check = async () => {
    if (result) {
      if (!own && typeof workspaceId==='string') await catalog.assertTarget({sessionId:id,workspaceId})
      const directory=await catalog.list()
      const state=catalog.db.read()
      const access=workflowAccess(state,directory)
      const task=receipt && access.requireReceipt(receipt)
      if (!task || !access.canReadCitation(result) || task.sessionId!==id || task.workspaceId!==workspaceId ||
          !receiptEvidence(task,result.seq)) throw new Error('该次原答或关联项目已不可访问。')
      return
    }
    if (own) {
      const directory=await catalog.list()
      if (recheck) recheck(workflowAccess(catalog.db.read(),directory))
      else historyScope(catalog.db.read(),directory,id,citation?.scope)
    } else {
      if (typeof workspaceId!=='string') throw new Error('缺少来源项目，无法核实原件。')
      await catalog.assertTarget({sessionId:id,workspaceId})
    }
  }
  await check()
  const events=!own && citation?.seq!==undefined ? await readEvents(catalog.ctx,id) : undefined
  if (events && result && !sessionReply(events,result.seq)) throw new Error('原答事件已失效。')
  const locate=()=>{
    if (own) return catalog.neutral
    const owner=currentOwner(catalog,id,workspaceId)
    const location=events ? locationAt(owner.startDirectory,events,citation!.seq!) : {root:owner.cwd,remote:owner.remote}
    if (location.remote) throw new Error('不能在本机读取远程执行文件。')
    return fileRoot(owner,path,location.root)
  }
  const root=locate()
  if (!root) throw new Error('原项目不可用。')
  const file = await openInProject(root,path).catch(()=>{throw new Error('文件已失效、越出原项目或无法读取，请回原会话核对。')})
  await file.close()
  await check()
  if (locate()!==root)
    throw new Error('原项目路径已变更。')
  return resolve(root,path)
}
