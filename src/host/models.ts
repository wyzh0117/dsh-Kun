import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { Catalog } from './directory.js'
import type { Task } from '../shared/protocol.js'
import { sameModel, modelLabel, type ModelRequest, type ModelRoute } from '../shared/models.js'

export class ModelError extends Error {
  readonly modelBlocked=true
}
export function choice(route:ModelRoute) {
  return {provider:route.provider,model:route.model,...(route.reasoningEffort!==undefined &&
    {reasoningEffort:route.reasoningEffort as ReasoningEffortId})}
}
export { modelLabel }
export async function sessionAgent(catalog:Catalog,sessionId:string) {
  const {ctx}=catalog
  const id=sessionId as SessionId
  const live=ctx.agents.get(id)
  if (live) return live
  const opened=await ctx.sessionController.resolveAgent(id)
  if ('error' in opened) throw Error('无法打开原会话，未更改模型或重新派发。')
  return opened.agent
}

// Resolve defaults now, not at an arbitrary downstream dispatch. Keep the
// adapter's unmaterialized selection separately for temporary restoration.
export async function verifyModel(catalog:Catalog,route:ModelRoute):Promise<ModelRoute> {
  const {ctx,signal}=catalog
  try {
    if (!await ctx.llm.isModelInCatalog(route.provider,route.model))
      throw new ModelError('模型不在可用目录中：'+modelLabel(route)+'。未替换模型。')
    const config=await ctx.llm.resolveCallConfig(choice(route),signal)
    if (!config || config.provider!==route.provider || config.model!==route.model ||
        route.reasoningEffort!==undefined && !sameModel(route,config)) throw new ModelError('指定模型或档位未生效：'+modelLabel(route))
    return choice(config)
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof ModelError) throw error
    throw new ModelError('无法使用 '+modelLabel(route)+'，请核对提供方、模型权限及推理档位。没有改用其他配置。')
  }
}
export async function selectedModel(catalog:Catalog,sessionId:string):Promise<ModelRoute> {
  const agent=await sessionAgent(catalog,sessionId)
  const current=agent.model.current()
  if (!current) throw new ModelError('会话缺少有效模型配置，请先核对该会话的选择。')
  return choice(current)
}
export async function currentModel(catalog:Catalog,sessionId:string):Promise<ModelRoute> {
  return verifyModel(catalog,await selectedModel(catalog,sessionId))
}
export function temporarySelection(rows:readonly Task[],sessionId:string) {
  return rows.find(t=>t.sessionId===sessionId && t.modelSwitch?.temporary && t.modelSwitch.original &&
    !t.modelSwitch.restored && !t.modelSwitch.retained)
}

// A new first run or grant must not turn another task's temporary switch
// into its own default. A later native selection wins even if it chose
// the same model again. Actual admission still checks the live selector.
export async function regularSelection(catalog:Catalog,sessionId:string):Promise<ModelRoute> {
  const agent=await sessionAgent(catalog,sessionId)
  const raw=agent.model.current()
  if (!raw) throw new ModelError('会话缺少有效模型配置，请先核对该会话的选择。')
  const current=choice(raw)
  const task=temporarySelection(catalog.db.read().tasks,sessionId)
  if (!task) return current
  const change=task.modelSwitch!
  const seq=agent.session.seq
  const events=await agent.session.readEvents().catch(()=>{
    catalog.signal.throwIfAborted()
    throw new ModelError('无法读取临时换模期间的会话选择记录，请核对后再试。')
  })
  const last=events.findLast(e=>e.type==='model/selection')
  if (agent.session.seq===seq && catalog.ctx.agents.get(sessionId as SessionId)?.session===agent.session &&
      last && change.selectedSeq!==undefined && sameModel(last.data,current)) {
    if (last.seq>change.selectedSeq) return current
    if (last.seq===change.selectedSeq && task.model && sameModel(current,task.model)) return choice(change.original!)
  }
  throw new ModelError('无法核实临时更改前的会话选择，请在原会话恢复或核对后重试。')
}
const matches=(value:string,record:{id:string;name?:string})=>
  [record.id,record.name].some(label=>label?.toLowerCase()===value.toLowerCase())

export async function resolveModel(catalog:Catalog,request:ModelRequest,base?:ModelRoute):Promise<ModelRoute> {
  const {model,provider,reasoningEffort}=request
  if (!model) {
    if (!base || provider) throw new ModelError('仅调整档位需先核实原来的模型。')
    return verifyModel(catalog,{...base,...(reasoningEffort && {reasoningEffort})})
  }
  // Only resolve an exact caller-supplied identity. Neither a provider order
  // nor an unavailable catalogue is evidence that another route is intended.
  const llm=catalog.ctx.llm
  const providers=llm.listProviders().filter(p=>!provider || matches(provider,p))
  if (!providers.length) throw new ModelError('提供方不可用：'+(provider??'未配置')+'。')
  const entries=(await Promise.all(providers.map(async p=>{
    try { return (await llm.listModels(p.id)).filter(item=>matches(model,item)) }
    catch { throw new ModelError('无法核实提供方 '+p.id+' 的模型目录，请明确可用的路由。') }
  }))).flat()
  if (!entries.length) throw new ModelError('未找到获准的模型 '+model+'，请核对名称及提供方。model 只填模型全名或标识，档位用 reasoningEffort 单列。未选择其他模型。')
  if (entries.length!==1) throw new ModelError('模型名称 '+model+' 对应多条路由，请明确提供方和模型标识：'+
    entries.map(m=>m.provider+'/'+m.id).join('、'))
  const entry=entries[0]
  return verifyModel(catalog,{provider:entry.provider,model:entry.id,...(reasoningEffort && {reasoningEffort})})
}

// A rejected first assignment supplies no new user consent. Record the
// decision on the issuing RPC so a second tool call, a cold resume or a
// switch from dispatch to workflow cannot promote a refusal into a grant.
// The next genuine user instruction has its own RPC. Established tickets
// with an explicit continuation are authorized separately.
export function requireInitialSwitch(catalog:Catalog,originId:string|undefined,sessionId:string,
  from:ModelRoute,to:ModelRoute,explicit?:boolean) {
  if (originId) {
    const pending=catalog.db.change(s=>{
      const source=s.tasks.find(t=>t.id===originId && t.kind==='chat')
      if (!source || source.modelConflicts?.includes(sessionId)) return true
      if (!explicit) (source.modelConflicts??=[]).push(sessionId)
      return false
    })
    if (pending) throw new ModelError(pendingConsent)
  }
  if (!explicit) throw new ModelError('点名的会话当前使用 '+modelLabel(from)+'，要求为 '+modelLabel(to)+
    '。请确认是否授权切换，未修改或改派。'+pendingConsent)
}
export const pendingConsent='请等用户在新消息中另行确认。不能自行改填切换授权、忽略指定模型或另派会话。'
