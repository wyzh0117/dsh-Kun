import { randomUUID } from 'node:crypto'
import { operationKey } from './operation-key.js'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { requireText, closed, targetOf, type Material, type Task, type Target } from '../shared/protocol.js'
import { modelRequest, modelSchema, sameModel, withRequestedIdentity, type ModelRequest, type ModelRoute } from '../shared/models.js'
import { choice, selectedModel, ModelError, pendingConsent, regularSelection, requireInitialSwitch, resolveModel, temporarySelection, verifyModel } from './models.js'
import { checkRecipient } from './recipient.js'
import { workflowAccess } from './workflow-access.js'
import type { Tasks } from './tasks.js'
import { literalContext } from './history.js'
import { pinMaterials } from './materials.js'
import { materialList } from '../workflow/author.js'
import { requireDirectory, writesInFlight, writeTargets } from './files.js'
import { validateMaterials } from '../workflow/model.js'

export const dispatchTool={
  name:'kun_dispatch',
  description:'将本次已授权的具体工作交给普通 Session，异步返回投递事实。text 写给该执行者的完整内容。默认使用用户本次绑定，或在 workspaceId 新建执行者。点名传 sessionId。新会话默认继承发起 Kun 的模型，点名旧会话沿用其当前设置。用 continueTaskId 续办、改派或增加参与者。换模型续办时传原 continueTaskId 和 model 对象，在原会话和工单只继续未完部分。回执不明时查原任务，勿重发。只交需要的材料，不广播绑定消息。同一请求内用相同的 goal 关联共同目标，独立目标分开。省略 goal 时单独记单，若本次已启动唯一流程则作为该流程的增派。有关联的步骤可用 kun_author_workflow，让后台按依赖推进。',
  parameters:{type:'object',required:['text'],additionalProperties:false,properties:{
    text:{type:'string'}, title:{type:'string',description:'简短任务名称'},
    goal:{type:'string',description:'本轮同一目标的多个直派共用一个简短名称，不同目标分开命名。'},
    workspaceId:{type:'string'},sessionId:{type:'string',description:'用户指定、原参与者或明确获准的候选。'},
    selection:{type:'string',description:'跨工单指定曾接过任务的旧会话时，引用本次用户点名或授权候选范围的原话。原单续办用 continueTaskId。'},
    newSession:{type:'boolean',description:'明确要增加独立执行者，或覆盖默认绑定时使用。'},
    continueTaskId:{type:'string',description:'同一目标的已有投递 taskId。'},
    model:modelSchema,
    mode:{type:'string',enum:['queue','steer']},
    cwd:{type:'string',description:'本任务获准的绝对工作目录，新会话在此启动。'},
    writeFiles:{type:'array',items:{type:'string'},description:'将写入的工作目录内相对文件路径，用于避免并发覆盖。'},
    materials:materialList,
    citations:{type:'array',items:{type:'integer',minimum:0},description:'只转交本次引用中指定的编号，从 0 开始。'},
    actionId:{type:'string',description:'同一请求中多次相同但独立的动作才需区分。重试须沿用。'},
    external:{type:'object',additionalProperties:false,required:['id','authorization'],description:'仅用于 Kun 管理的外发委托。id 稳定标识这份外发目标，授权只适用于本次委托。修订稿默认只准备，明确要求再发时补充 resendOf。',properties:{
      id:{type:'string'},authorization:{type:'string',description:'本次用户明确授权发送的原文片段。'},resendOf:{type:'string'},
    }},
  }},
} satisfies ToolSchema

const facts=(task:Task)=>({
  taskId:task.id,ticketId:task.ticketId??task.id,sessionId:task.noSession?undefined:task.sessionId,workspaceId:task.workspaceId,
  status:task.status,accepted:task.acceptedSeq!==undefined&&!task.unconfirmed,acceptedSeq:task.acceptedSeq,
  model:task.model,modelBlocked:task.modelBlocked,modelMismatch:task.modelMismatch,modelCalls:task.modelCalls,modelSwitch:task.modelSwitch,
  mode:task.actual,replySeq:task.evidence?.replySeq,detail:task.stopReason??task.error,
  next:task.acceptedSeq!==undefined && !task.unconfirmed && !closed(task) ?
    '后台会自动回收并通知用户，可直接结束本轮。仅当后续工作确需结果时，用 kun_tasks({action:"inspect",taskId,waitMs:60000}) 等待并取原答，无需循环查询。':undefined,
})

export async function dispatchTask(tasks:Tasks,origin:Task,input:Record<string,unknown>,userText:string) {
  // Raw DSH tools receive parsed arguments. Check the declared routing fields
  // before a misspelled recipient can default to the selected contact.
  const fields=dispatchTool.parameters.properties
  if (!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(k=>!Object.hasOwn(fields,k)))
    throw new Error('kun_dispatch 字段不符。指定接收者请用 sessionId。可用字段为 '+Object.keys(fields).join('、')+'。未发出委托。')
  if (input.newSession!==undefined && typeof input.newSession!=='boolean') throw new Error('newSession 应为 true 或 false。')
  if (input.mode!==undefined && input.mode!=='steer' && input.mode!=='queue') throw new Error('mode 应为 steer 或 queue。')
  if (input.writeFiles!==undefined && !Array.isArray(input.writeFiles)) throw new Error('writeFiles 应为相对文件路径数组。')
  if (input.materials!==undefined && !Array.isArray(input.materials)) throw new Error('materials 应为材料数组。')
  if (input.external!==undefined && (!input.external || typeof input.external!=='object' || Array.isArray(input.external) ||
    Object.keys(input.external).some(k=>!Object.hasOwn(fields.external.properties,k))))
    throw new Error('external 需 id 和 authorization，授权重发时另传 resendOf。')
  const explicitChoice=input.model===undefined ? undefined : modelRequest(input.model,userText)
  const {catalog}=tasks
  const {db}=catalog
  const text=requireText(input.text,'给执行者的任务 text')
  const goal=input.goal===undefined?undefined:requireText(input.goal,'委托目标')
  const title=input.title===undefined?(goal??text).slice(0,70):requireText(input.title,'任务名称')
  const goalKey=operationKey([origin.id,goal??null])
  const directory=await catalog.list()
  const state=db.read()
  if (!state.tasks.some(t=>t.id===origin.id && t.kind==='chat' && t.sessionId===origin.sessionId && !closed(t) && !t.stoppedAt))
    throw new Error('发起此操作的原消息已结束，请核对对应委托。')
  const access=workflowAccess(state,directory)
  const prior=input.continueTaskId===undefined ? undefined : state.tasks.find(t=>t.id===input.continueTaskId &&
    (t.kind==='workflow'||t.kind==='dispatch') && access.readableTasks.has(t.id))
  if (input.continueTaskId!==undefined && !prior) throw new Error('无法核实原委托，请用可访问的 taskId 继续。')
  // Unavailability does not cancel a requested model. A retry without a new
  // choice retains the exact resolved route, or the unresolved name. Never
  // carry a previous authorization to overwrite a fresh manual selection.
  const effortOnly=explicitChoice && !explicitChoice.model && prior?.acceptedSeq===undefined &&
    (prior?.noSession || prior?.modelRequest?.model)
  const blocked=prior?.modelBlocked && (!explicitChoice || effortOnly) ? prior : undefined
  const request:ModelRequest|undefined=explicitChoice ?
    withRequestedIdentity(explicitChoice,blocked?.modelRequest) : blocked?.modelRequest
  const {authorization:_,...requested}=request??{}
  const retryRoute=blocked?.model && explicitChoice?.reasoningEffort ?
    {...blocked.model,reasoningEffort:explicitChoice.reasoningEffort} : blocked?.model
  if (input.newSession && input.sessionId) throw new Error('新建和使用已有会话只能选择其一。')
  const explicit=input.sessionId===undefined ? undefined : requireText(input.sessionId,'接收会话')
  const established=!!prior && state.tasks.some(t=>t.sessionId===prior.sessionId && (t.ticketId??t.id)===(prior.ticketId??prior.id) &&
    t.acceptedSeq!==undefined && !t.unconfirmed && access.readableTasks.has(t.id))
  const replace=!!prior && (input.newSession || explicit && prior.sessionId!==explicit)
  if (input.selection!==undefined && !explicit && !replace) throw new Error('selection 仅用于指定 sessionId 或明确改派。')
  if (prior && (request || blocked) && replace && !prior.noSession &&
      (!input.selection || !userText.includes(requireText(input.selection,'改派依据'))))
    throw new Error('换模型续办默认保留原会话。确需另派时请用 selection 引用本次用户授权改派的原话。')
  if ((prior?.kind==='workflow' || prior?.workflowId && prior.nodeId) && (request || blocked) && !replace)
    throw new Error('这是流程任务。请用 kun_tasks 的 retry 只续办未完成部分，沿用 runId='+prior.ticketId+'、nodeId='+prior.nodeId+'、attemptId='+prior.id+'，传 model 和剩余工作 input。')
  const recipient=input.newSession ? undefined : explicit??(prior ? (prior.noSession ? undefined : prior.sessionId) : origin.binding?.sessionId)
  const existing=recipient===undefined ? undefined : directory.sessions.find(s=>s.id===recipient)
  const workspaceId=input.workspaceId===undefined ?
    existing?.workspaceId??prior?.workspaceId??origin.binding?.workspaceId??
    (directory.workspaces.length===1 ? directory.workspaces[0].id : undefined) : requireText(input.workspaceId,'项目')
  if (!workspaceId || !directory.workspaces.some(w=>w.id===workspaceId))
    throw new Error('请从 kun_sessions 的 workspaces 选择已获准的 workspaceId。新建 Workspace 须先询问用户。')
  if (recipient) {
    targetOf(directory,{sessionId:recipient,workspaceId})
    if (recipient===origin.binding?.sessionId && origin.binding.workspaceId!==workspaceId ||
        recipient===prior?.sessionId && prior.workspaceId!==workspaceId) throw new Error('原接收会话的项目已改变。')
  }
  const project=directory.workspaces.find(w=>w.id===workspaceId)!
  const cwd=input.cwd===undefined ? (recipient===prior?.sessionId && prior?.cwd || (existing ? existing.cwd : project.path)) :
    requireDirectory(project,requireText(input.cwd,'工作目录'))
  const mode=input.mode??origin.requested??'queue'
  const materials=(input.materials??[]) as Material[]
  validateMaterials(materials)
  if (input.citations!==undefined && !Array.isArray(input.citations)) throw new Error('citations 应为本次引用编号数组。')
  const citations=((input.citations??[]) as number[]).map((n:unknown)=>{
    if (typeof n!=='number'|| !Number.isSafeInteger(n) || !origin.citations?.[n]) throw new Error('引用编号无效。')
    return origin.citations[n]
  })
  const external=input.external as {id?:string;authorization?:string;resendOf?:string}|undefined
  const externalAction=external && requireText(external.id,'外发目标')
  if (external && !userText.includes(requireText(external.authorization,'本次外发的授权依据')))
    throw new Error('外发需要本次用户明确授权，仅准备修订稿。')
  const signature=operationKey([goalKey,recipient??null,workspaceId,input.cwd,input.writeFiles,prior?.id,text,mode,request && requested,materials,citations,externalAction,external?.resendOf])
  const actionKey=operationKey([origin.id,input.actionId===undefined ? signature : requireText(input.actionId,'动作标识')])
  const id=randomUUID()
  const sessionId=recipient??'session-'+randomUUID()
  const ticketId=prior?.ticketId??prior?.id??id
  const task:Task={id,sessionId,workspaceId,cwd,originId:origin.id,continues:prior?.id,chatId:origin.chatId,kind:'dispatch',createdAt:Date.now(),
    ticketId,ticketTitle:prior?.ticketTitle??prior?.title??goal??title,title,status:'sending',requested:mode,unconfirmed:true,
    ...(request && {modelRequest:requested}),goalKey,actionKey,dispatchDigest:signature,externalAction,citations,preparation:'preparing'}
  // Claim and publish the request identity before awaiting Session creation.
  // A second tool call can inspect it, never start a second delivery for it.
  let pinned:Material[]=[]
  const previous=db.change(s=>{
    const same=s.tasks.find(t=>t.actionKey===actionKey)
    if (same) {
      if (same.dispatchDigest!==signature) throw new Error('该动作已用于不同内容，请查原回执。')
      if (!access.readableTasks.has(same.id) && same.originId!==origin.id) throw new Error('原投递不可访问。')
      return same
    }
    if (externalAction) {
      const last=s.tasks.findLast(t=>t.externalAction===externalAction &&
        (t.acceptedSeq!==undefined||t.unconfirmed||t.status==='unknown'))
      if (last && (last.originId===origin.id || last.id!==external?.resendOf || last.unconfirmed ||
          !access.readableTasks.has(last.id))) throw new Error('外发已记录或待核对。重发需要本次明确授权及上一次投递的 taskId。')
      if (!last && external?.resendOf) throw new Error('找不到待重发的原始投递。')
    }
    const parent=s.tasks.find(t=>t.id===origin.id)
    if (!parent || parent.stoppedAt || closed(parent) || parent.sessionId!==origin.sessionId)
      throw new Error('发起委托的消息已结束。')
    if (!established && (recipient && parent.modelConflicts?.includes(recipient) ||
        prior && parent.modelConflicts?.includes(prior.sessionId))) throw new ModelError(pendingConsent)
    // The goal is chosen by the coordinator, never inferred from prose or
    // a recipient title. Keep the original digest for idempotency. An
    // omitted goal alone never identifies another direct assignment.
    if (!prior) {
      const sibling=goal===undefined?undefined:s.tasks.find(t=>t.kind==='dispatch' && t.goalKey===goalKey &&
        t.originId===origin.id && t.chatId===origin.chatId)
      if (sibling) {
        const owner=s.flows.runs.find(r=>r.id && r.id===sibling.ticketId)
        if (!owner || access.canReadRun(owner)) {
          task.ticketId=sibling.ticketId??sibling.id
          task.ticketTitle=sibling.ticketTitle??sibling.title
        }
      } else if (goal===undefined) {
        // A follow-on delivery changes neither the graph nor the execution
        // grants. Never guess between runs or copy their private metadata.
        const runs=s.flows.runs.filter(r=>r.originId===origin.id && r.chatId===origin.chatId)
        const run=runs.length===1 ? runs[0] : undefined
        if (run?.id && access.canReadRun(run)) task.ticketId=run.id
      }
    }
    if (explicit) checkRecipient(s.tasks,explicit,input.selection,userText,task.ticketId,parent.binding)
    pinned=pinMaterials(materials,directory,workspaceId,input.cwd!==undefined || existing ? cwd : undefined)
    if (input.writeFiles!==undefined) {
      task.writeFiles=writeTargets(project,cwd,input.writeFiles as string[])
      if (writesInFlight(s.tasks,task.writeFiles)) throw new Error('已有在途任务写入同一文件，请等回执、另选文件或指定汇总者。')
    }
    s.tasks.push(task)
  })
  if (previous) return facts(previous)
  const needed=()=>!catalog.signal.aborted && db.read().tasks.some(t=>t.id===id && !t.stoppedAt && t.preparation==='preparing')
  let creating=false
  let intended:ModelRoute|undefined=retryRoute
  try {
    if (prior && (request || blocked) && !prior.noSession) {
      // A request which may still be committed must never be submitted again.
      // Inspect the real queue/turn before deciding whether we have a boundary.
      await tasks.reconcile(prior.sessionId)
      const latest=db.read().tasks.find(t=>t.id===prior.id)
      if (!latest || !closed(latest) || latest.evidence?.ambiguous || latest.impact ||
          latest.sessionId!==prior.sessionId || latest.ticketId!==prior.ticketId)
        throw new Error('原任务仍在途或回执待核对，未切换或重发。请先用 kun_tasks 核实原任务 '+prior.id+'。')
    }
    if (blocked && !retryRoute && !request?.model)
      throw new ModelError('原委托的模型无法核实，请明确指定本次配置。未改用当前对话的模型。')
    if (!recipient) {
      // This tool is executing in the issuing step. A picker edit while the
      // request streams belongs to a later step, not to this assignment.
      const call=catalog.ctx.agents.get(origin.sessionId as SessionId)?.session?.requestHeader()?.config ??
        origin.modelCalls?.at(-1)?.route
      if (!intended && !request?.model) {
        const base=call ? choice(call) : await selectedModel(catalog,origin.sessionId)
        intended={...base,...(request?.reasoningEffort && {reasoningEffort:request.reasoningEffort})}
      }
      task.model=intended ? await verifyModel(catalog,intended) : await resolveModel(catalog,request!)
    } else {
      await catalog.assertTarget({sessionId,workspaceId})
      const current=await regularSelection(catalog,sessionId)
      if (!intended && !request?.model) intended={...current,...(request?.reasoningEffort && {reasoningEffort:request.reasoningEffort})}
      task.model=intended ? await verifyModel(catalog,intended) : await resolveModel(catalog,request!,current)
      if (temporarySelection(db.read().tasks,sessionId))
        throw new ModelError('该会话仍在临时换模或等待恢复。请等原回执后再指派。')
      if (request || retryRoute) {
        const effective=await verifyModel(catalog,current).catch(error=>{
          if (error instanceof ModelError && (prior || explicitChoice?.switchSession)) return current
          throw error
        })
        if (!sameModel(effective,task.model)) {
          if (!(explicitChoice && established && prior?.sessionId===sessionId))
            requireInitialSwitch(catalog,origin.id,sessionId,effective,task.model,explicitChoice?.switchSession)
          task.modelSwitch={from:current,...(request?.temporary && {temporary:true})}
        }
      }
    }
    if (!needed()) throw new Error('委托已撤回。')
    creating=!recipient
    if (!recipient && !await catalog.create(workspaceId,sessionId,title,needed,{model:task.model,cwd})) throw new Error('委托已撤回。')
    const target={sessionId,workspaceId}
    await catalog.assertTarget(target)
    const sources:(Target & {receipt?:Task})[]=[]
    const content=await tasks.contents({id,chatId:origin.chatId,mode,text,citations},task,literalContext(text),sources)
    if (cwd && existing && cwd!==existing.cwd) content.push({type:'text',text:literalContext('本次工作目录为 '+JSON.stringify(cwd)+'，命令和项目相对路径均以此为准。')})
    if (materials.length) content.push(...await tasks.materials.attach(task,pinned,needed))
    if (!needed()) throw new Error('委托已停止。')
    db.change(s=>{
      const current=s.tasks.find(t=>t.id===id)!
      if (current.stoppedAt) throw new Error('委托已停止。')
      current.model=task.model
      current.modelSwitch=task.modelSwitch
      current.materialRecords=task.materialRecords
      delete current.preparation
    })
    return facts((await tasks.admit(task,content,sources))!)
  } catch(error) {
    if (catalog.signal.aborted) throw error
    const failed=db.change(s=>{
      const row=s.tasks.find(t=>t.id===id)!
      if (row.preparation) {
        delete row.preparation
        delete row.unconfirmed
        row.status=row.stoppedAt?'cancelled':'failed'
        if (error instanceof ModelError) {
          row.modelBlocked=true
          row.model=task.model??intended
          if (!recipient && !creating) row.noSession=true
        }
        row.error=error instanceof Error?error.message:'准备投递时出错。'
        row.endedAt=Date.now()
      }
      return row
    })
    return facts(failed)
  } finally {
    if (task.writeFiles?.length && !catalog.signal.aborted && db.read().tasks.some(t=>t.id===id && closed(t)))
      tasks.onChange()
  }
}
