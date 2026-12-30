import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import type { Directory, Task } from '../shared/protocol.js'
import { plain, requestId } from './history.js'

// A final answer can repeat all the obsolete flags after the tool steps
// themselves have expired. Only retire the answer of a completed, unambiguous
// status lookup. A PTC wrapper is not enough to establish what it did.
type Access = {directory:Directory; tasks:readonly Task[]; readableTasks:Set<string>}
export function statusAnswer(task:Task,events:readonly SessionEvent[],access?:Access) {
  const receipt=task.evidence
  if (task.kind!=='chat' || task.status!=='completed' || task.turn===undefined ||
      task.messageSeq===undefined || receipt?.replySeq===undefined || receipt.endSeq===undefined ||
      receipt.ambiguous || receipt.goalId || task.historySummary || task.citations?.length || task.references?.length ||
      task.proposal || task.suggestedFlow || task.memory?.length || receipt.files.length) return false
  const start=events[task.messageSeq],reply=events[receipt.replySeq],end=events[receipt.endSeq]
  if (start?.type!=='user/message' || requestId(start.data)!==task.id ||
      start.data.content.some(b=>b.type!=='text') || reply?.type!=='assistant/message' ||
      reply.surfaceOp!=='append' || reply.data.turn!==task.turn || reply.data.interrupted ||
      !plain(reply.data.message).trim() || reply.data.message.content.some(b=>b.type!=='text' && b.type!=='reasoning') ||
      end?.type!=='turn/end' || end.data.turn!==task.turn || end.data.reason.kind!=='completed' ||
      start.seq>=reply.seq || reply.seq>=end.seq) return false

  const roots=new Map<string,Extract<SessionEvent,{type:'tool/call'}>>()
  const leaves=new Set<string>()
  const pending=new Set<string>()
  let verified=false
  for(let i=start.seq+1;i<reply.seq;i++){
    const e=events[i]
    if (!e || e.seq!==i) return false
    if (e.type==='user/message' && ['user','goal','schedule','agent-message','team-message','retry'].includes(e.data.source.kind)) return false
    if (e.type==='tool/call') {
      if (e.data.turn!==task.turn || !['kun_status','run_code'].includes(e.data.name)) return false
      roots.set(e.data.callId,e)
    } else if (e.type==='tool/ptc-dispatch-start' || e.type==='tool/ptc-dispatch') {
      const {rootCallId,name,subCallId}=e.data
      if (name!=='kun_status' || roots.get(rootCallId)?.data.name!=='run_code') return false
      if (e.type==='tool/ptc-dispatch-start') {pending.add(subCallId);continue}
      if (!pending.delete(subCallId)) return false
      leaves.add(rootCallId)
      if (e.data.isError) continue
      if (access && !visibleStatus(access,task.sessionId,e.data.arguments,e.data.content)) return false
      verified=true
    } else if (e.type==='tool/result' && e.surfaceOp==='append'){
      const id=e.data.message.toolCallId
      const root=roots.get(id)
      if (!root || !e.sourceEventSeqs?.includes(root.seq) || e.data.turn!==task.turn ||
          e.data.step!==root.data.step) return false
      roots.delete(id)
      if (root.data.name==='run_code') {
        if (!leaves.delete(id)) return false
      } else if (!e.data.message.isError) {
        if (access && !visibleStatus(access,task.sessionId,root.data.arguments,e.data.message.content)) return false
        verified=true
      }
    }
  }
  return verified && !roots.size && !pending.size
}

// Reading an old answer is opt-in. Never hand back a saved tool payload.
// Names and receipt labels mentioned at the time must remain in scope.
function visibleStatus({directory,tasks,readableTasks}:Access,self:string,input:unknown,content:readonly {type:string;text?:string}[]) {
  try {
    const args=typeof input==='string'?JSON.parse(input):input
    if (!args || typeof args!=='object') return false
    const snapshot=JSON.parse(content.find(b=>b.type==='text')?.text??'')
    const sessions=new Map(directory.sessions.map(row=>[row.id,row.workspaceId]))
    const projects=new Set(directory.workspaces.map(row=>row.id))
    if (args.workspaceId!==undefined && !projects.has(args.workspaceId) ||
        args.sessionId!==undefined && !sessions.has(args.sessionId)) return false
    const receiptVisible=(receipt:{id:string}|null|undefined,id:string,workspaceId?:string)=>{
      if (receipt==null) return true
      const task=tasks.find(t=>t.id===receipt.id)
      return !!task && readableTasks.has(task.id) && task.sessionId===id &&
        (id===self ? task.kind==='chat' : task.workspaceId===workspaceId)
    }
    return receiptVisible(snapshot.kun?.lastReceipt,self) && Array.isArray(snapshot.items) &&
      snapshot.items.every((row:{id:string;workspaceId:string;lastReceipt?:{id:string}})=>
        projects.has(row.workspaceId) && sessions.get(row.id)===row.workspaceId &&
        receiptVisible(row.lastReceipt,row.id,row.workspaceId))
  } catch { return false }
}
