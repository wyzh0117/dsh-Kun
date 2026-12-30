// Only for the synthetic inquiry and query fixtures. A directory result may
// also contain replies, task titles and diagnostic prose. Never copy those.
const labels=new Set(['src-test','cli-test','mini-board','task-detail','默认工作区','新会话',
  '类型检查','命令行审查','性能回归','性能','回归','性能 回归','A 需求','B 实现','C 测试','D 说明'])
const id=/^(?:session-)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu
const status=new Set(['已验证通过','等待条件','验证失败','正在投递','待核对','已接收','运行中','已返回','失败','已取消'])
const numbers=['sessions','running','waiting','unread','knownSessions','knownWaiting','unverifiedPresets']
const counts=['total','totalTasks','totalWorkspaces','errors','omitted','selectedWorkspaceId','nextOffset','nextTaskOffset','nextWorkspaceOffset']
const options=['workspaceId','sessionId','taskId','limit','offset','workspaceOffset','taskOffset','index','allWorkspaces','filter','totalsOnly','diagnostics']
const flags=new Set(['reading','pendingSkipped','kunPending','recipientCandidate','running','unread','blank','live','hasReply','allWorkspaces','totalsOnly','diagnostics'])

function fields(row,keys) {
  const out={}
  for(const k of keys) {
    const v=row?.[k]
    if(v===null || flags.has(k) && typeof v==='boolean' ||
        Number.isSafeInteger(v) && !['id','name','title','workspace','query','filter','status'].includes(k) && !k.endsWith('Id')) out[k]=v
    else if(typeof v==='string' && (
      (k==='id'||k.endsWith('Id')) && id.test(v) ||
      ['name','title','workspace','query'].includes(k) && labels.has(v) ||
      k==='status' && status.has(v) ||
      k==='filter' && ['activity','running','waiting','unread','all'].includes(v)
    )) out[k]=v
  }
  return out
}

function item(row) {
  const result=fields(row,['id','workspaceId','title','workspace','running','live','blank','unread','recipientCandidate','updatedAt','receiptCount'])
  if(row.waiting===null || Array.isArray(row.waiting) && row.waiting.every(v=>['approval','question'].includes(v)))
    result.waiting=row.waiting
  if(typeof row.stateText==='string' && /^(运行中|未在运行|运行状态未知)，(等待用户交互|无待交互项|等待状态未知)，(有未读提醒|无未读提醒|未读状态未知)$/u.test(row.stateText))
    result.stateText=row.stateText
  if(row.lastReceipt!==undefined) result.lastReceipt=row.lastReceipt===null?null:fields(row.lastReceipt,['id','status'])
  return result
}

export function queryEvidence(data) {
  if(!['kun_status','kun_sessions'].includes(data.name)) return {}
  const args=data.arguments??{}
  const evidence={params:Object.keys(args).map(k=>k==='query'||options.includes(k)?k:'other'),
    options:fields(args,[...options,'query'])}
  if(data.isError) return evidence
  const raw=data.output??data.result??data.content
  const text=Array.isArray(raw)?raw[0]?.text:raw
  let result=text
  if(typeof text==='string') {
    try { result=JSON.parse(text) }
    catch { throw Error('查询工具未返回有效 JSON，已省略原始内容') }
  }
  if(!result || typeof result!=='object') return evidence
  evidence.counts=fields(result,counts)
  if(data.name==='kun_status' && result.totals) {
    // Keep only this fixed host-generated label, never general response text.
    const range=result.scope?.match?.(/^按所有可见项目合并分页。本页条目恰好来自同一项目，查询未按项目筛选。(?:该项目共有 \d+ 个普通会话。|该项目的普通会话数尚未核实。)?/u)?.[0]
    const headline=result.scope?.match?.(/普通会话(?:共 \d+ 个|总数未知)，运行中(?: \d+ 个|数量未知)，有未读提醒的(?: \d+ 个|数量未知)。/u)?.[0]
    evidence.snapshot={
      ...fields(result,['matched','totalsOnly','nextOffset']),
      ...(range && {range}),...(headline && {headline}),
      totals:fields(result.totals,numbers),
      missing:fields(result.missing,['reading','pendingSkipped','pendingSessions','kunPending']),
      kun:result.kun && item(result.kun),
      projectTotals:result.projectTotals?.map(p=>fields(p,['workspaceId','name',...numbers])),
      items:result.items?.map(item),
    }
  } else if(data.name==='kun_sessions' && Array.isArray(result.sessions)) {
    evidence.directory={...evidence.counts,...fields(result,['unverifiedPresets']),
      workspaces:result.workspaces?.map(w=>fields(w,['id','name'])),
      items:result.sessions.map(item),
      tasks:result.tasks?.map(t=>fields(t,['id','workspaceId','sessionId','hasReply']))}
  }
  return evidence
}

// Match the actual user block, excluding citations, uploads and other context.
// Never echo a mismatched native event in an assertion or log.
export function submittedQuestion(events,task,expected) {
  const messages=events.filter(e=>e.type==='user/message' && e.data.source?.kind==='user' && e.data.source.rpcId===task.id)
  const first=messages[0]?.data.content?.[0]
  if(messages.length!==1 || messages[0].seq!==task.messageSeq || first?.type!=='text' ||
      typeof expected!=='string' || !expected.trim() || first.text!==expected)
    throw Error('原生接收的提问与本轮合成输入不一致')
  return first.text
}
