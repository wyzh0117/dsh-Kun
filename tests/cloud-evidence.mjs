// Keep only the fields needed for offline evidence checks.
import { toolFacts } from './cloud-profile.mjs'
import { redactTestOutput } from './redact.mjs'

export const text=m=>m?.content?.filter(p=>p.type==='text').map(p=>p.text).join('\n')??''
export const clean=value=>{
  const data=redactTestOutput(value)
  return data
    .replace(/\b(?:sk-|ghp_|github_pat_|Bearer\s+)[\w.-]{8,}/gi,'[redacted]')
    .replace(/(?:\/[^\s\u4e00-\u9fa5]*?)?\/kun-host-[\w.-]+\//g,'<fixture>/')
}
export function taskRows(rows) {
  return rows.map(({id,sessionId,chatId,kind,workflowId,nodeId,ticketId,originId,continues,createdAt,acceptedSeq,
    status,messageSeq,endedAt,updates,impact,updateNotice,model,modelRequest,modelSwitch,modelCalls,modelBlocked,
    evidence,error,priorResults})=>({
    id,sessionId,chatId,kind,workflowId,nodeId,ticketId,originId,continues,createdAt,acceptedSeq,status,messageSeq,endedAt,
    updates,impact,updateNotice,model,modelRequest,modelSwitch,modelCalls,modelBlocked,
    detail:error && clean(error).slice(0,250),prior:priorResults?.map(row=>row.evidence.replySeq),
    reply:evidence?.replySeq,reason:evidence?.reason,ambiguous:evidence?.ambiguous,
    files:evidence?.files?.filter(f=>f.kind==='files').map(({seq,path,digest,size})=>({seq,path:clean(path),digest,size})),
  }))
}
// Only reproduce a command when its entire syntax is a harmless, known
// fixture operation. Unknown inputs stay opaque and cannot prove isolation.
function safeFixtureCommand(raw) {
  if (typeof raw!=='string' || raw.length>300) return
  const commands=raw.trim().split(/\s*(?:&&|;|\n)\s*/)
  // Only a local, read-only name listing. No external path, file content,
  // symlink following, substitutions or user-defined find actions.
  const listing=/^find \.(?: -maxdepth [1-9])?(?: -type f)?(?: -print)?(?: \| head(?: -(?:n )?\d{1,3})?)?$/
  if (!commands.every(c=>listing.test(c) ||
    /^(?:pwd|ls(?: -[alh1F]+)?(?: \.)?|cat (?:\.\/)?tariff\.csv|echo \$\(\([0-9 +*/-]+\)\)|python3? -c ['"]print\([0-9 +*/-]+\)['"]|node -[ep] ['"](?:console\.log\()?[0-9 +*/-]+\)?['"])$/.test(c))) return
  return raw.trim()
}
export const trail=events=>events.flatMap(e=>{
  const {seq,time,type,data}=e
  const row={seq,time,type}
  if (type==='user/message' && ['user','agent-message','team-message','retry','schedule'].includes(data.source.kind))
    return [{...row,source:data.source.kind,sender:data.source.senderSessionId,rpc:data.source.rpcId,
      text:clean(text(data)).slice(0,1300)}]
  if (type==='assistant/message' && !data.interrupted && text(data.message))
    return [{...row,turn:data.turn,text:clean(text(data.message)).slice(0,1500)}]
  if (type==='turn/start'||type==='turn/end') return [{...row,turn:data.turn,reason:data.reason?.kind,
    ...(data.reason?.error && {failure:{code:data.reason.error.code,status:data.reason.error.status}})}]
  if (type==='model/selection'||type==='request/header') {
    const {provider,model,reasoningEffort}=type==='model/selection'?data:data.header.config
    return [{...row,provider,model,reasoningEffort}]
  }
  if (type.startsWith('compaction/') || type==='session/compact' ||
      type==='user/message' && data.source.kind.includes('compact'))
    return [{...row,source:data.source?.kind,form:data.source?.form,replaced:e.sourceEventSeqs?.length}]
  if (type==='tool/ptc-dispatch') {
    const a=data.arguments
    return [{...row,...toolFacts(e)[0],...(data.name==='bash' && {fixtureCommand:safeFixtureCommand(a?.command)}),
      ...(data.name==='glob' && {emptyListing:!data.isError && text(data).trim()==='No files found'}),
      ...(data.name==='session_send_message' &&
      {target:a?.session_id,body:clean(a?.message??'').slice(0,420)}),
      ...(['read','write','edit'].includes(data.name) && {file:clean(a?.file_path??a?.path??'').slice(0,180)}),
      ...(data.name==='kun_tasks' && {action:a?.action,runId:a?.runId,taskId:a?.taskId}),
      ...(data.isError && {detail:clean(JSON.stringify(data.content??{})).slice(0,500)})}]
  }
  return toolFacts(e).map(f=>({...row,...f}))
})
