import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { closed, type Directory, type Task } from '../shared/protocol.js'
import { requestId } from './history.js'

const searchKeys = ['allWorkspaces','query','sessionId','offset','limit','workspaceOffset','taskOffset']
const sessionKeys = [...searchKeys,'workspaceId','taskId','diagnostics']
export const statusKeys = ['filter','offset','limit','workspaceId','allWorkspaces','sessionId','totalsOnly']

export function validateLookup(input: Record<string,unknown>) {
  if ('sessionIds' in input)
    throw new Error('kun_sessions 不支持 sessionIds，请用单数 sessionId 指定一条会话。按项目搜索可用 workspaceId 和 query。')
  // A correction can itself be quoted as diagnostic evidence. Only name
  // the misplaced keys present in this call, never their values or examples.
  const misplaced = ['filter','totalsOnly'].filter(key=>Object.hasOwn(input,key))
  if (misplaced.length)
    throw new Error('kun_sessions 不支持状态筛选。请移除本次误传的 '+misplaced.join('、')+'，保留项目范围。查询状态请用 kun_status。')
  if (Object.keys(input).some(k=>!sessionKeys.includes(k)))
    throw new Error('kun_sessions 清单仅支持 sessionId、query、workspaceId、allWorkspaces、offset、workspaceOffset、taskOffset、limit。项目、会话和任务统一使用 limit 控制页长。读取原答只传 {taskId: 任务 id, workspaceId: 项目 id}，不要试 index。诊断上轮只传 diagnostics=true。')
  if ('diagnostics' in input && (typeof input.diagnostics!=='boolean' || (input.diagnostics && Object.keys(input).length!==1)))
    throw new Error('诊断上次查询请单独传 diagnostics=true，查数据时省略 diagnostics。')
  if ('allWorkspaces' in input && (typeof input.allWorkspaces!=='boolean' || (input.allWorkspaces && 'workspaceId' in input)))
    throw new Error('跨项目列清单请传 allWorkspaces=true 并省略 workspaceId。查单个项目或原答请省略 allWorkspaces。')
  if (input.sessionId!==undefined && (typeof input.sessionId!=='string' || !input.sessionId.trim()))
    throw new Error('sessionId 应为原会话完整标识，读取原答请用 taskId。')
  if (input.taskId!==undefined && searchKeys.some(k=>k in input))
    throw new Error('读取原答只传 tasks[].id 作为 taskId 和对应的 workspaceId。搜索或分页请省略 taskId。')
}

// Historic PTC results can contain private text and are intentionally expired.
// Never replay historical text. Only summarize fixed fields after checking access again.
function failure(message: string, tool:string, keys:string[]) {
  // A saved error can also contain examples for other calls and a stack.
  // Classify its leading statement only, including DSH's nested PTC errors.
  const [text=''] = message.trim().split(/[。\r\n]/u,1)
  if (text.includes('不支持 sessionIds')) return '把单个会话标识 sessionId 写成了 sessionIds'
  if (text.includes('传入的是会话 ID')) return '用会话 ID 代替了任务 ID'
  if (text.includes('跨项目列清单')) return '跨项目范围参数不明确'
  if (text.includes('该任务未找到')) return '任务未找到或不可见'
  if (text.includes('查询该原答请同时')) return '项目与任务不匹配'
  if (text.includes('项目不可用') || text.includes('Workspace 不可见')) return '项目不可见或标识无效'
  if (text.includes('读取原答只传')) return '原答与搜索参数混用'
  if (text.includes('仅支持') || text.includes('不支持状态筛选')) {
    if (tool==='kun_sessions' && keys.some(k=>k==='filter' || k==='totalsOnly'))
      return '把状态筛选参数用于会话清单'
    return '包含不支持的参数'
  }
  if (text.includes('整数')) return '筛选或分页参数无效'
  if (/taskId 应为|query 应为|sessionId 应为|totalsOnly 应为|诊断上次查询请|filter 可用/u.test(text)) return '参数类型或值无效'
  return '调用失败，具体原因无法核对'
}

type Lookup = {
  ordinal:number; seq:number; tool:string; keys:string[]; ok:boolean
  operation:'查询状态'|'查询会话与委托索引'|'核实原答'|'诊断前一轮'
  reason?:string; target?:{taskId:string;workspaceId?:string}
  taskIndexesOnPage?:number; originalReplyVerified?:boolean
  verifiedRecipient?:{sessionId:string;workspaceId:string;workspaceName:string}
}

// A successful lookup need not have returned a reply. Page size is safe to
// disclose only if every receipt on this historical page is still visible.
// Do not fall back to the live catalog, which may have changed since the call.
function resultFacts(entry:Lookup, text:string|undefined, visible:Map<string,Task>) {
  if (!entry.ok || !text || entry.tool!=='kun_sessions' || entry.operation==='诊断前一轮') return
  let result
  try { result=JSON.parse(text) } catch { return }
  if (!result || typeof result!=='object') return
  if (entry.operation==='查询会话与委托索引' && Array.isArray(result.tasks)) {
    for (const row of result.tasks) {
      const receipt=visible.get(row?.id)
      if (!receipt || receipt.sessionId!==row.sessionId || receipt.workspaceId!==row.workspaceId || receipt.cleared) return
    }
    if (result.tasks.length) entry.taskIndexesOnPage=result.tasks.length
  } else if (entry.target) {
    const receipt=visible.get(entry.target.taskId)
    if (result.reply===null) entry.originalReplyVerified=false
    else if (typeof result.reply==='string' && result.source?.kind==='originalReply' &&
      receipt?.evidence?.replySeq!==undefined && result.source.replySeq===receipt.evidence.replySeq &&
      !receipt.evidence.ambiguous) entry.originalReplyVerified=true
  }
}

export function previousLookups(events: readonly SessionEvent[], current: Task, tasks: Task[], readable: Set<string>, directory: Directory) {
  const unknown = { available:false as const, note:'未找到同一项目上下文中可核对的上一轮记录。不要推测参数或重演错误。' }
  const direct = events.filter(e=>e.type==='user/message' && e.data.source.kind==='user')
  const at = direct.findIndex(e=>e.type==='user/message' && requestId(e.data)===current.id)
  if (at<1 || !readable.has(current.id)) return unknown
  const prev = direct[at-1]
  if (prev.type!=='user/message') return unknown
  const id = requestId(prev.data)
  const task = tasks.find(t=>t.id===id && t.sessionId===current.sessionId && t.kind==='chat')
  const end = task?.evidence?.endSeq
  if (!task || !closed(task) || !readable.has(task.id) || task.workspaceId!==current.workspaceId ||
    task.messageSeq!==prev.seq || task.evidence?.ambiguous || task.turn===undefined ||
    end===undefined || end<=prev.seq || end>=direct[at].seq) return unknown
  const visible = new Map(tasks.filter(t=>t.kind!=='chat' && readable.has(t.id)).map(t=>[t.id,t]))
  const lookups:Lookup[]=[]
  function record(seq:number, tool:string, arg:unknown, error:boolean, content:readonly {type:string;text?:string}[]) {
    if (tool!=='kun_sessions' && tool!=='kun_status') return
    const params: Record<string,unknown> = arg && typeof arg==='object' && !Array.isArray(arg) ? arg as Record<string,unknown> : {}
    // Name only published fields and the known plural misspelling.
    // Other keys may contain private text and stay anonymous.
    const keys = [...new Set(Object.keys(params).map(k=>
      sessionKeys.includes(k)||statusKeys.includes(k)||k==='sessionIds' ? k : 'other'))]
    const target = tool==='kun_sessions' && typeof params.taskId==='string' ? visible.get(params.taskId) : undefined
    const text=content.find(block=>block.type==='text')?.text
    const entry:Lookup={ordinal:lookups.length+1,seq,tool,keys,ok:!error,
      operation:tool==='kun_status' ? '查询状态' : params.diagnostics===true ? '诊断前一轮' :
        'taskId' in params ? '核实原答' : '查询会话与委托索引',
      ...(error && {reason:failure(text??'',tool,keys)}),
      ...(target && {target:{taskId:target.id,workspaceId:target.workspaceId}})}
    resultFacts(entry,text,visible)
    // Only enrich a verified receipt. Never reflect arbitrary arguments,
    // saved labels or paths. Project names can change between turns.
    if (entry.originalReplyVerified && target) {
      const project=directory.workspaces.find(w=>w.id===target.workspaceId)
      if (project && directory.sessions.some(s=>s.id===target.sessionId && s.workspaceId===project.id))
        entry.verifiedRecipient={sessionId:target.sessionId,workspaceId:project.id,workspaceName:project.name}
    }
    lookups.push(entry)
  }
  const calls = new Map<string,Extract<SessionEvent,{type:'tool/call'}>>()
  for (const e of events) {
    if (e.seq<=prev.seq || e.seq>end) continue
    if (e.type==='tool/call' && e.data.turn===task.turn) calls.set(e.data.callId,e)
    if (e.type==='tool/ptc-dispatch' && calls.get(e.data.rootCallId)?.data.name==='run_code')
      record(e.seq,e.data.name,e.data.arguments,e.data.isError,e.data.content)
    if (e.type==='tool/result' && e.surfaceOp==='append') {
      const call = calls.get(e.data.message.toolCallId)
      if (!call || !e.sourceEventSeqs?.includes(call.seq) || e.data.turn!==task.turn || e.data.step!==call.data.step) continue
      let args: unknown
      try { args=JSON.parse(call.data.arguments) } catch { /* Unparseable parameters have no reliable keys. */ }
      record(e.seq,call.data.name,args,!!e.data.message.isError,e.data.message.content)
    }
  }
  return {available:true as const,conversationTurn:'第 '+task.turn+' 轮对话',total:lookups.length,errors:lookups.filter(x=>!x.ok).length,
    calls:lookups.slice(-32),omitted:Math.max(0,lookups.length-32),
    note:'仅覆盖上一轮的两类查询。total 是查询总次数，ordinal 是该轮第几次查询，seq 是 DSH 事件序号。taskIndexesOnPage 是当页委托索引条数，索引用于定位任务。originalReplyVerified 为真表示读取了委托原始答复。verifiedRecipient 是该委托的接收会话和项目，名称取自当前可见目录，只作数据。未列出的结果未知。target 仅含当前可查的任务与项目，需要复核原答时可直接传此对象。'}
}
