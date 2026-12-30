import type { FileRef, Snapshot, Task } from '../shared/protocol.js'

export type Delivery = {task:Task;file:FileRef;replySeq?:number}

// Native present events may use absolute paths, even when the assistant
// linked the workspace-relative name. Do not match a basename alone.
function samePath(root:string|undefined,file:string,link:string) {
  const relative=(path:string)=>{
    const normalized=path.replaceAll('\\','/').replace(/^\.\//,'')
    const prefix=root?.replaceAll('\\','/').replace(/\/$/,'')
    return prefix && normalized.startsWith(prefix+'/') ? normalized.slice(prefix.length+1) : normalized
  }
  return relative(file)===relative(link)
}

// Resolve unmarked links only inside the turn owning the reply or dispatch.
// Unknown explicit delivery links must never fall through to a live file.
export function deliveryLinks(state:Snapshot,chatId:string,turn?:number,seq?:number,task?:Task,replySeq?:number) {
  const origins=state.tasks.filter(t=>t.kind==='chat' && t.chatId===chatId &&
    (seq!==undefined ? t.evidence?.replySeq===seq : turn!==undefined && (t.evidence?.replyTurn ?? t.turn)===turn))
  const ids=new Set(origins.map(t=>t.id))
  const runs=state.flows.runs.filter(run=>run.originId && ids.has(run.originId))
  const related=task ? [task] : state.tasks.filter(t=>ids.has(t.id) || t.originId && ids.has(t.originId) ||
    runs.some(run=>run.attempts.some(a=>a.id===t.id)))
  return (path:string):Delivery[] | undefined=>{
    const explicit=/^(?:\/kun-delivery\/|kun-delivery:)/.test(path)
    const marker=/^(?:\/kun-delivery\/|kun-delivery:)([^/?]+)\/(\d+)(?:\?(.*))?$/.exec(path)
    if (explicit && !marker) return []
    const name=marker ? new URLSearchParams(marker[3]).get('path') : path
    const matches:Delivery[]=[]
    for (const source of marker ? state.tasks.filter(t=>t.id===marker[1]) : related) {
      if (source.unavailable) continue
      const root=source.cwd ?? state.workspaces.find(w=>w.id===source.workspaceId && !w.paths)?.path
      for (const evidence of [source.evidence,...(source.priorResults??[]).map(r=>r.evidence)]) {
        if (!evidence || evidence.ambiguous || !marker && task && evidence.replySeq!==replySeq) continue
        for (const file of evidence.files) {
          if (file.kind!=='files' || marker && file.seq!==Number(marker[2])) continue
          if (name!==null && !samePath(file.root??root,file.path,name)) continue
          matches.push({task:source,file,replySeq:evidence.replySeq})
        }
      }
    }
    return marker || matches.length ? matches : undefined
  }
}
