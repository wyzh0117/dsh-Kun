import { t as tr } from './i18n.js'
import type { Context } from '@deepseek-ai/cordis'
import type { DraftSnapshot, SessionInput, ConversationController } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import { selfRanges } from '../shared/self-reference.js'

// DSH's retained input supports the same structured document used by its
// draft adopter. Its public setDraft signature only describes plain text.
// Guard that extra capability before touching chips, commands or quotes.
function documentOf(facade:SessionInput):DraftSnapshot {
  const current=facade.state.getSnapshot()
  if ('draftSnapshot' in facade) {
    const doc=facade.draftSnapshot as DraftSnapshot
    if (doc?.text===current.draft && Array.isArray(doc.references)) return doc
  }
  if (current.occurrences.length || current.phase!=='plain') throw new Error(tr('宿主暂时无法保留原生引用，请在输入框内修改。'))
  return {text:current.draft,references:[]}
}
function write(facade:SessionInput, doc:DraftSnapshot) {
  if (doc.command || doc.references.length || doc.quotes?.length) {
    if (!('draftSnapshot' in facade)) throw new Error(tr('无法安全迁移原生引用，原草稿已保留。'))
    const edit = facade as unknown as {setDraft(value:DraftSnapshot):void}
    edit.setDraft(doc)
  } else facade.setDraft(doc.text)
}

export function withoutSelf(doc:DraftSnapshot, id:string):DraftSnapshot {
  const ranges=selfRanges(doc.text,id)
  if (!ranges.length) throw new Error(tr('原生引用已变化，请重新核对草稿。'))
  const shift=<T extends {offset:number;length:number}>(part:T):T[]=>{
    let delta=0
    for (const {start,end} of ranges) {
      if (end<=part.offset) delta+=end-start
      else if (start < part.offset+part.length) {
        if (part.offset===start && part.length===end-start) return []
        throw new Error(tr('引用与其他内容重叠，请在输入框内核对并修改。'))
      }
    }
    return [{...part,offset:part.offset-delta}]
  }
  let text=doc.text
  for (const {start,end} of ranges.toReversed()) text=text.slice(0,start)+text.slice(end)
  return {...doc,text,references:doc.references.flatMap(shift),quotes:doc.quotes?.flatMap(shift)}
}

export function removeSelf(facade:SessionInput, id:string, rev:number) {
  const current=facade.state.getSnapshot()
  if (current.draftRev!==rev || current.phase!=='plain') throw new Error(tr('草稿已变化，请重新核对。'))
  write(facade,withoutSelf(documentOf(facade),id))
}

// Use the native attachment registry. Never serialize file bytes or carry
// the previous Session's recipient into the newly created conversation.
export function adopt(ctx:Context, from:SessionReference, to:SessionReference) {
  const source=ctx.conversation.input.for(from.binding.ctx)
  const target=ctx.conversation.input.for(to.binding.ctx)
  const doc=documentOf(source)
  const ids=source.state.getSnapshot().attachmentIds
  if (ids.length && !target.addAttachments(ids)) throw new Error(tr('当前输入框无法接收附件，原草稿已保留。'))
  try {
    write(target,doc)
    const controller=ctx.conversation as ConversationController
    controller.rebindDraftFiles(to.sessionId,ids,to.binding.session.getSnapshot().subagent===null)
  } catch (error) {
    for (const id of ids) target.removeAttachment(id)
    throw error
  }
  source.setDraft('')
  for (const id of ids) source.removeAttachment(id)
}
