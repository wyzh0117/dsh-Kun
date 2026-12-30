import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-client-ui-session-status'
import { closed, taskStatus, unverifiedCount, type Directory, type KunState } from '../shared/protocol.js'
import type { Catalog } from './directory.js'
import { statusKeys } from './lookup-history.js'
import { workflowAccess } from './workflow-access.js'

export const statusTool: ToolSchema = {
  name:'kun_status',
  description:'查询此刻可见会话。totals 仅普通会话，kun 为发起查询的 Kun，combined 含两者。运行、等待、未读和错误可重叠。问哪些会话时查明细，问总数可用 totalsOnly。每轮重新查询，具体回执用 kun_sessions。',
  parameters:{type:'object', properties:{
    allWorkspaces:{type:'boolean',description:'Defaults to all visible projects. To narrow the scope use workspaceId or sessionId. Omit workspaceId with allWorkspaces=true.'},
    totalsOnly:{type:'boolean',description:'Anonymous counts only. Omit this flag when asked which Sessions, names, or details. Scope still respects workspaceId and sessionId.'},
    filter:{type:'string',enum:['activity','running','waiting','unread','error','all'],description:'Use all for the full directory of ordinary recipient candidates, including idle Sessions.'},
    workspaceId:{type:'string',description:'Restrict totals and rows to this project. Leave out for ordinary totals, even when a project is currently selected.'}, sessionId:{type:'string',description:'Scope to one exact, visible ordinary Session ID. Omit for project or all-project totals.'},
    offset:{type:'integer',minimum:0,description:'Begin at 0, then use nextOffset with the same scope, filter and limit.'},
    limit:{type:'integer',minimum:1,maximum:100,description:'Rows per page. Use the requested page size starting with the first call. Default 12.'},
  },additionalProperties:false},
}

// Follow only through the first authoritative frame. A client snapshot must
// never confer authority or become a second persistent reading database.
async function readStatus({ctx, signal}:Catalog) {
  const source = ctx.get('sessionStatus')
  if (!source) return
  const life = new AbortController()
  try {
    for await (const frame of source.follow(AbortSignal.any([signal,life.signal]))) {
      if (frame.type !== 'baseline') return
      return new Map<string,{unread:boolean;error:boolean}>(frame.items.map(r=>[
        r.sessionId,{unread:r.manualUnread || r.completedTurn>r.readTurn,error:r.failed},
      ]))
    }
  } catch { signal.throwIfAborted() }
  finally { life.abort() }
}

// SessionController.state collapses pending inputs by kind. The native gateway
// supplies one record per outstanding request without revealing its contents.
function pendingSnapshot({ctx}:Catalog) {
  try {
    const gateway:{getPendingRemoteEvents():readonly {event:string;agentId:unknown}[]}|undefined=ctx.get('typertGateway')
    if (!gateway) return
    const result=new Map<string,string[]>()
    for (const {agentId,event} of gateway.getPendingRemoteEvents()) {
      const id=String(agentId)
      const items=result.get(id)??[]
      items.push(event==='approval/request'?'approval':event==='user-questions/request'?'question':'other')
      result.set(id,items)
    }
    return result
  } catch { return undefined }
}

// Timed questions can remain answerable after the foreground wait has ended.
// Only use native projections that already exist, including the querying Agent.
function ownQuestions({ctx}:Catalog,id:string) {
  try {
    const agent=ctx.agents?.get(id as SessionId)
    if (!agent) return null
    const snapshot=ctx.sessionProjections.getProjections(agent.session,['userQuestions'])
    if (!('error' in snapshot)) return snapshot.values.userQuestions?.active.filter(q=>q.state==='continued').length ?? null
  } catch { /* no verified projection */ }
  return null
}

function pendingFlags(kinds:readonly string[]|null,exact=false) {
  if (kinds===null) return {waiting:null,requests:null,approvals:null,questions:null,otherRequests:null}
  const user=kinds.filter(k=>k==='approval' || k==='question')
  const approvals=user.filter(k=>k==='approval').length
  const count=(n:number)=>exact || n===0 ? n : null
  return {waiting:[...new Set(user)],requests:count(user.length),approvals:count(approvals),
    questions:count(user.length-approvals),otherRequests:count(kinds.length-user.length)}
}

// A missing reminder says nothing about who read a conversation. Keep
// running, pending and native reminders separate in the model's wording,
// including intentionally unsampled fields and the plugin's own Session.
function describeState({running,waiting,unread,error,otherRequests,continuedQuestions}:{
  continuedQuestions:number|null
  error:boolean|null
  otherRequests:number|null
  running:boolean|null
  waiting:readonly unknown[]|null
  unread:boolean|null
}) {
  return [
    running===null?'运行状态未知':running?'运行中':'未在运行',
    waiting===null?'等待状态未知':waiting.length?'等待用户交互':continuedQuestions || otherRequests?'无阻塞审批或问题':'无待交互项',
    unread===null?'未读状态未知':unread?'有未读提醒':'无未读提醒',
    ...(error ? ['最近一轮出错'] : []),
    ...(otherRequests ? ['另有其他请求'] : []),
    ...(continuedQuestions ? ['另有可补答问题'] : []),
  ].join('，')
}

export async function queryStatus(catalog:Catalog, initial:Directory, selfId:string, input:Record<string,unknown>,
  refresh:()=>Promise<{directory:Directory;state:KunState}>) {
  if (Object.keys(input).some(key=>!statusKeys.includes(key)))
    throw new Error('kun_status 仅支持 filter、totalsOnly、workspaceId、allWorkspaces、sessionId、offset、limit。查找历史任务请用 kun_sessions。')
  if ('allWorkspaces' in input && (typeof input.allWorkspaces!=='boolean' ||
      (input.allWorkspaces ? 'workspaceId' in input : input.workspaceId===undefined && input.sessionId===undefined)))
    throw new Error('跨项目列清单默认包含所有可见项目。allWorkspaces=true 时省略 workspaceId，false 时指定 workspaceId 或 sessionId。')
  const filter = input.filter === undefined ? (input.sessionId===undefined ? 'activity' : 'all') : input.filter
  const {offset=0,limit=12,totalsOnly=false} = input
  if (typeof totalsOnly!=='boolean') throw new Error('totalsOnly 应为布尔值 true 或 false。')
  if (typeof filter!=='string' || !['activity','running','waiting','unread','error','all'].includes(filter))
    throw new Error('filter 可用 activity/running/waiting/unread/error/all。')
  if (typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0)
    throw new Error('offset 应为从 0 开始的整数。')
  if (typeof limit!=='number' || !Number.isSafeInteger(limit) || limit<1 || limit>100)
    throw new Error('limit 应为 1–100 的整数。')
  function scope(directory:Directory) {
    const projects = new Map(directory.workspaces.map(w=>[w.id,w.name]))
    if (input.workspaceId !== undefined && (typeof input.workspaceId!=='string' || !projects.has(input.workspaceId))) throw new Error('指定的 Workspace 不可见。该项目的会话数未知。权限和标识不变时无需重试或换工具。其他项目可独立核实。')
    const included=directory.sessions.filter(s=>projects.has(s.workspaceId) && (!input.workspaceId || s.workspaceId===input.workspaceId) &&
      (input.sessionId===undefined || s.id===input.sessionId))
    if (input.sessionId!==undefined && !included.length)
      throw new Error('该 sessionId 不在指定范围的可见普通会话中，无法核实。请用目录中的完整 id。查看 Kun 自身状态请省略 sessionId，读取结果的 kun 字段。')
    return {included,projects}
  }

  async function snapshot(start:Directory) {
    const before=scope(start)
    const reading = await readStatus(catalog)
    const pending = pendingSnapshot(catalog)
    const { ctx,signal } = catalog
    const sample = async (id:string, running:boolean | null, live:boolean) => {
      const flags = reading ? reading.get(id) ?? {unread:false,error:false} : {unread:null,error:null}
      const requests = pending ? pendingFlags(pending.get(id)??[],true) : undefined
      if (requests && running!==null) return {...flags, running, ...requests}
      if (!live && !running) return {...flags, running, ...pendingFlags([])}
      try {
        const s = await ctx.sessionController.state({sessionId:id as SessionId}, signal)
        return {...flags, running:s.running, ...(requests??pendingFlags(s.pendingInput))}
      } catch {
        signal.throwIfAborted()
        return {...flags, running, ...(requests??pendingFlags(null))}
      }
    }
    const self={...await sample(selfId,null,true),continuedQuestions:ownQuestions(catalog,selfId)}
    const values=new Map(await Promise.all(before.included.map(async s=>[s.id,{
      workspaceId:s.workspaceId,live:s.live,running:s.running,flags:await sample(s.id,s.running,s.live),
    }] as const)))
    const {directory,state}=await refresh()
    const {included,projects}=scope(directory)
    // Removed or archived rows drop out of every total and page. If a row
    // joined the scope or changed state, sample again before claiming totals.
    const changed=new Set(included.filter(row=>{
      const prev=values.get(row.id)
      return !prev || prev.workspaceId!==row.workspaceId || prev.live!==row.live || prev.running!==row.running
    }).map(row=>row.id))
    return {directory,state,included,projects,reading,self,values,changed}
  }
  let current=await snapshot(initial)
  if (current.changed.size) current=await snapshot(current.directory)
  const {directory,state,included,projects,reading,self,values,changed}=current
  const unverified = input.sessionId===undefined ? unverifiedCount(directory,input.workspaceId as string | undefined) : 0
  const access = workflowAccess(state,directory)
  const tickets = new Map<string,string[]>()
  for (const t of state.tasks) {
    if ((t.kind!=='dispatch' && t.kind!=='workflow') || closed(t) || t.stoppedAt || !access.readableTasks.has(t.id)) continue
    const list=tickets.get(t.sessionId)??[]
    list.push(t.ticketId??t.id)
    tickets.set(t.sessionId,list)
  }
  const counts = new Map<string,number>()
  const receipts = new Map(state.tasks.filter(t => !totalsOnly && !t.cleared && (t.kind!=='chat' || t.sessionId===selfId) && access.readableTasks.has(t.id))
    .sort((a,b)=>a.createdAt-b.createdAt)
    .map(t=>{
      counts.set(t.sessionId,(counts.get(t.sessionId) ?? 0)+1)
      return [t.sessionId,{id:t.id,status:taskStatus(t,state)}] as const
    }))
  const rows = included.map(s=>{
    // Continued churn in one project must not hide independently verified rows.
    const flags=changed.has(s.id) ? {running:s.running,...pendingFlags(null),unread:null,error:null} : values.get(s.id)!.flags
    return {id:s.id, title:s.title, recipientCandidate:true, workspace:projects.get(s.workspaceId) ?? null, workspaceId:s.workspaceId,
      ...flags, continuedQuestions:changed.has(s.id)?null:s.continuedQuestions??null, receiptCount:counts.get(s.id) ?? 0, lastReceipt:receipts.get(s.id) ?? null, updatedAt:s.updatedAt}
  })
  const waiting = rows.filter(s=>s.waiting?.length)
  const unknown = rows.filter(s=>!s.waiting).length
  const matching = totalsOnly ? [] : rows.filter(s=>filter==='all' || filter==='running' && s.running || filter==='waiting' && s.waiting?.length ||
    filter==='unread' && s.unread || filter==='error' && s.error ||
    filter==='activity' && (s.running || s.waiting?.length || s.otherRequests || s.continuedQuestions || s.unread || s.error || s.lastReceipt))
    .sort((a,b)=> Number(!!b.waiting?.length)-Number(!!a.waiting?.length) || Number(b.running)-Number(a.running) || b.updatedAt-a.updatedAt)
  const byWorkspace = new Map<string,typeof rows>()
  for (const row of rows) {
    const group = byWorkspace.get(row.workspaceId)
    if (group) group.push(row)
    else byWorkspace.set(row.workspaceId,[row])
  }
  const projectsOnPage = new Set(matching.slice(offset,offset+limit).map(s=>s.workspaceId))
  const totals = (group:readonly (typeof self & {id:string})[], skipped:number) => {
    const sum=(field:'running'|'unread'|'error'|'requests'|'approvals'|'questions'|'otherRequests'|'continuedQuestions')=>
      skipped || group.some(s=>s[field]===null) ? null : group.reduce((n,s)=>n+Number(s[field]),0)
    return {
      sessions:skipped ? null : group.length, running:sum('running'),
      waiting:skipped || group.some(s=>!s.waiting) ? null : group.filter(s=>s.waiting?.length).length,
      unread:reading ? sum('unread') : null, errors:reading ? sum('error') : null,
      requests:sum('requests'),approvals:sum('approvals'),questions:sum('questions'),
      otherRequests:sum('otherRequests'),continuedQuestions:sum('continuedQuestions'),
      tickets:skipped ? null : new Set(group.flatMap(s=>tickets.get(s.id)??[])).size,
      ...(skipped && {knownSessions:group.length, unverifiedPresets:skipped}),
    }
  }
  const projectTotals = [...byWorkspace].filter(([id])=>projectsOnPage.has(id)).map(([workspaceId,group])=>({
    workspaceId,name:projects.get(workspaceId),...totals(group,unverified ? unverifiedCount(directory,workspaceId) : 0),
  }))
  const currentTotals={...totals(rows,unverified),knownWaiting:waiting.length}
  const range=input.sessionId!==undefined?'仅指定会话，不能代表全局。':input.workspaceId!==undefined?'仅指定项目，不能代表全局。':'所有可见项目。'
  // A page of the combined feed can look identical to a project-filtered
  // result. Scope comes from the request, never from a row on that page.
  const onPage=projectTotals[0]?.sessions
  const pageScope=input.sessionId===undefined && input.workspaceId===undefined && projectTotals.length===1
    ? '按所有可见项目合并分页。本页条目恰好来自同一项目，查询未按项目筛选。'+
      (onPage==null ? '该项目的普通会话数尚未核实。' : '该项目共有 '+onPage+' 个普通会话。') : ''
  // Describe the same snapshot, including unknowns, without consulting chat
  // text or resolving another Session. Anonymous counts never include names.
  const count=(n:number|null)=>n===null ? '数量未知' : ' '+n+' 个'
  const headline=(currentTotals.sessions===null ? '普通会话总数未知' : '普通会话共 '+currentTotals.sessions+' 个')+
    '，运行中'+count(currentTotals.running)+'，有未读提醒的'+count(currentTotals.unread)+'。'
  const pending=currentTotals.waiting===null ? '等待用户交互的普通会话数尚未核实。'
    : currentTotals.waiting===0 ? '当前没有普通会话在等待用户交互。'
    : '当前有 '+currentTotals.waiting+' 个普通会话在等待用户交互。'
  const ownReceipt=receipts.has(selfId)
    ? 'kun.id 和 kun.lastReceipt 只描述 Kun 自身，不能作为普通会话或委托的标识。读取委托原答用 kun_sessions 返回的 tasks[].id 和对应的 workspaceId。' : ''
  const detail=totalsOnly
    ? '本次只有数量。要回答哪些会话，请在同一范围省略 totalsOnly 后查明细。'
    : '本页 filter='+filter+'，limit='+limit+'（每页上限），offset='+offset+'。nextOffset 为下一页起点，null 表示本筛选已结束。'+
      ownReceipt+'projectTotals 仅列本页涉及的项目，sessions 为查询范围内的普通会话数，不可跨页累加。未统计项目个数。逐条按 items 中的项目与名称核对对象，不用前一条的项目补全后一条。投递前另行核实接收对象。'
  return {
    scope:(pageScope || range)+(pageScope ? '所有可见项目合计，' : '本次查询范围内，')+headline+pending+detail+'totals 不受 filter 和分页影响。0 表示已确认没有，null 表示未知。totals 为普通会话，combined 另含本次 Kun。运行、等待、未读提醒、最近一次原生完成出错按会话计，可重叠。未读不是消息条数。requests 为待审批 approvals 和问题 questions 合计条数（含暂缓），otherRequests 为其他原生请求条数，continuedQuestions 为等待已结束、仍可补答的问题条数。tickets 为有未结束执行记录的不同委托数，不能据此认定请求归属。子代理、归档和插件自管会话不计。下轮询问现状需重新核实。',
    ...(unverified && {warning:'部分会话的预设暂时无法核实。只列已核实的普通会话，完整统计未知。'}),
    ...(changed.size && {unstable:changed.size,note:'部分会话在采样时发生变化，其未读及等待状态暂时未知。'}),
    totals:currentTotals,combined:totals([...rows,{...self,id:selfId}],unverified),
    missing:{reading:!reading || changed.size>0, pendingSkipped:false, pendingSessions:unknown, kunPending:self.waiting===null},
    kun:{recipientCandidate:false,...self,stateText:describeState(self),...(!totalsOnly && {id:selfId,receiptCount:counts.get(selfId) ?? 0,lastReceipt:receipts.get(selfId) ?? null})},
    projectTotals, matched:totalsOnly ? null : matching.length, items:matching.slice(offset,offset+limit).map(s=>({...s,stateText:describeState(s)})),
    ...(totalsOnly && {totalsOnly:true}),
    nextOffset:offset+limit<matching.length?offset+limit:null }
}
