import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { closed, requireText, type Material, type Task } from '../shared/protocol.js'
import { forThisRun } from './workflow-models.js'
import { modelRequest, modelSchema, type ModelRequest } from '../shared/models.js'
import type { MaterialRedirect, WorkflowAction } from '../workflow/model.js'
import { materialList, workflowTool } from '../workflow/author.js'
import { validateMaterials, workflowOutcome, workflowVersion } from '../workflow/model.js'
import { historyLines } from './references.js'
import type { Catalog } from './directory.js'
import type { Tasks } from './tasks.js'
import type { Workflows } from './workflows.js'
import { workflowAccess } from './workflow-access.js'
import { originalReply, plain, readEvents } from './history.js'

export const historyTool:ToolSchema={
  name:'kun_history',
  description:'回顾获准的 Kun 对话与当时委托。省略 chatId 列出对话标题、时间与标识；current=true 读取当前对话，或传 chatId。按需要限定项目、起止时间（毫秒）与搜索文字。返回可引用的原消息编号、角色、回执和下一页，不提供新授权。',
  parameters:{type:'object',additionalProperties:false,properties:{
    current:{type:'boolean'},chatId:{type:'string'},workspaceId:{type:'string'},from:{type:'integer'},until:{type:'integer'},
    query:{type:'string'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100},
  }},
}

function page<T>(rows:T[],args:Record<string,unknown>) {
  const {limit=20,offset=0}=args
  if (typeof offset!=='number'|| !Number.isSafeInteger(offset) || offset<0 || typeof limit!=='number' ||
      !Number.isSafeInteger(limit) || limit<1 || limit>100) throw new Error('offset 从 0 开始，limit 为 1 至 100 的整数。')
  return {items:rows.slice(offset,offset+limit),total:rows.length,nextOffset:offset+limit<rows.length?offset+limit:null}
}

export async function recallChat(catalog:Catalog,origin:Task,input:Record<string,unknown>) {
  const directory=await catalog.list()
  const state=catalog.db.read()
  const visible=workflowAccess(state,directory)
  const workspaceId=input.workspaceId===undefined?undefined:requireText(input.workspaceId,'项目')
  if (workspaceId && !visible.workspace(workspaceId)) throw new Error('项目已不可访问。')
  const scope=workspaceId?{workspaceId}:undefined
  const query=typeof input.query==='string'?input.query.trim().toLowerCase():''
  const from=typeof input.from==='number'?input.from:0
  const until=typeof input.until==='number'?input.until:Date.now()
  const match=(time:number,text:string)=>time>=from && time<=until && text.toLowerCase().includes(query)
  const id=input.current?origin.sessionId:input.chatId
  if (id===undefined) {
    const chats=state.chats.filter(c=>!visible.historyIssue(c.id,scope) &&
      (!workspaceId || state.tasks.some(t=>t.chatId===c.id && t.workspaceId===workspaceId)) &&
      c.createdAt<=until && (c.archivedAt??Date.now())>=from && c.title.toLowerCase().includes(query))
      .toReversed().map(({id,title,createdAt,archivedAt})=>({id,title,createdAt,archivedAt,current:id===origin.sessionId}))
    return page(chats,input)
  }
  const chatId=requireText(id,'对话')
  const lines=await historyLines(catalog,chatId,scope)
  const latest=await catalog.list()
  const now=catalog.db.read()
  const receipts=workflowAccess(now,latest).historyReceipts(chatId,scope)
    .filter(r=>{const task=now.tasks.find(t=>t.id===r.taskId);return task && match(task.createdAt,task.title)})
  const records=[...lines.filter(l=>match(l.time,l.text) && l.requestId!==origin.id)
    .map(({role,text,seq,time})=>({role,text,seq,time})),...receipts.map(r=>({role:'receipt',...r}))]
  return {chatId,...page(records,input)}
}

export const controlTool={
  name:'kun_tasks',
  description:'查询可见流程、运行与节点回执，或在用户授权下操作。action 必填，list 列可见流程，空目录附编排工具说明，不创建方案。inspect 传 taskId 查单项结果（waitMs 可等待真实回执），传 workflowId 查定义，传 runId 查一次运行及交付链接。inspect 单项或单次运行可传 waitMs 等待回执，单次至多 120000 毫秒，PTC 内须为整段程序留出余量。updates 查某项委托中途补充的原文。start 复用现有方案（默认现行版），可用 inputs 数组给指定节点补充本次说明或替换材料，不改定义。pause/resume/stop 控制指定运行，stop 传 nodeId 仅停相关节点；传独立 taskId 停一次直派。retry 需 runId、nodeId 和原 attemptId，可用 input 仅给这次重试补充依据。本次启动在 inputs[].model 临时指定模型。运行中只改本次尚未派发的任务用 assign(runId,nodeId,model)。已有回执换模续办用 retry(runId,nodeId,attemptId,model,input)，input 只写未完部分，沿用原会话与工单。在途或回执不明先核对。长期调整用 kun_author_workflow 编辑原节点，保留旧节点 id。原生审批由用户操作。',
  parameters:{type:'object',required:['action'],additionalProperties:false,properties:{
    action:{type:'string',enum:['list','inspect','updates','start','pause','resume','stop','retry','assign']},
    waitMs:{type:'integer',minimum:0,maximum:120000},
    taskId:{type:'string',description:'已派出工作的回执标识。不要填用户消息、流程或节点标识。'},
    workflowId:{type:'string',description:'选定流程的标识。inspect 可查定义、节点和各次运行。'},
    runId:{type:'string',description:'一次运行的标识，取自 list 或 inspect 的 runs[].runId。'},
    version:{type:'integer',minimum:1},
    inputs:{type:'array',minItems:1,description:'仅 start。节点标识取自 inspect。按需给相关节点传本期变化、背景或材料。',items:{
      type:'object',additionalProperties:false,required:['nodeId'],properties:{
        nodeId:{type:'string'},input:{type:'string'},materials:materialList,model:modelSchema,
      },
    }},
    model:modelSchema,
    redirects:{type:'array',minItems:1,description:'仅 retry。原始材料读不到时，按用户明确授权只为本次受阻尝试换来源目录。inspect 查 result.blockedMaterial 的原路径与从零计的 index。保留同一项目和相对路径。',items:{
      type:'object',additionalProperties:false,required:['index','root','authorization'],properties:{
        index:{type:'integer',minimum:0},root:{type:'string',description:'获准的替代目录绝对路径。'},
        authorization:{type:'string',description:'本次用户明确更换来源的原话。'},
      },
    }},
    input:{type:'string',description:'仅 retry。只传给这次重试的执行者。'},
    nodeId:{type:'string',description:'本次运行的节点标识，取自对应流程的 nodes[].id。'},
    attemptId:{type:'string',description:'仅 retry。先 inspect 原运行，取指定节点最新一次的 attempts[].id。'},
    offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100},
  }},
} satisfies ToolSchema

// The PTC schema describes a list. Keep the existing per-node maps in a
// run, so omission still preserves that node's fixed files.
function periodInputs(items:unknown,userText?:string) {
  if (items===undefined) return {}
  if (!Array.isArray(items) || !items.length) throw new Error('inputs 需要至少一组节点输入。')
  const models=new Map<string,ModelRequest>(),inputs=new Map<string,string>(), materials=new Map<string,Material[]>()
  for (const item of items) {
    if (!item || typeof item!=='object' || Array.isArray(item) || Object.keys(item).some(k=>!['nodeId','input','materials','model'].includes(k)))
      throw new Error('inputs 的每项仅支持 nodeId、input、materials 和 model。')
    const id=requireText(item.nodeId,'节点 nodeId')
    if (inputs.has(id) || materials.has(id) || models.has(id)) throw new Error('同一节点只能出现一次，请合并它的输入。')
    if (item.input===undefined && item.materials===undefined && item.model===undefined) throw new Error('需指定本次补充 input、本次材料 materials 或本次模型 model。')
    if (item.model!==undefined) models.set(id,forThisRun(modelRequest(item.model,userText)))
    if (item.input!==undefined) inputs.set(id,requireText(item.input,'本次补充'))
    if (item.materials!==undefined) {
      validateMaterials(item.materials)
      for (const ref of item.materials) {
        if (Object.keys(ref).some(k=>!Object.hasOwn(materialList.items.properties,k))) throw new Error('请核对本次材料字段及引用来源。')
      }
      materials.set(id,item.materials)
    }
  }
  return {...(models.size && {models:Object.fromEntries(models)}),...(inputs.size && {inputs:Object.fromEntries(inputs)}),...(materials.size && {materials:Object.fromEntries(materials)})}
}

export function deliveryFiles(task:Task) {
  if (task.evidence?.ambiguous) return []
  return task.evidence?.files.filter(f=>f.kind==='files').map(f=>({
    path:f.path,...(f.root && {root:f.root}),seq:f.seq,digest:f.digest,size:f.size,unavailable:f.unavailable,
    href:f.digest?'/kun-delivery/'+task.id+'/'+f.seq+'?path='+encodeURIComponent(f.path):undefined,
  }))??[]
}

function waitLength(input:Record<string,unknown>) {
  const wait=input.waitMs??0
  if (typeof wait!=='number' || !Number.isSafeInteger(wait) || wait<0 || wait>120000)
    throw new Error('waitMs 应在 0 至 120000 毫秒之间。')
  return wait
}

export async function control(tasks:Tasks,workflows:Workflows,origin:Task,input:Record<string,unknown>,signal=tasks.catalog.signal,userText?:string) {
  const {catalog}=tasks
  const {db}=catalog
  const fields=controlTool.parameters.properties
  const action=input?.action
  if (typeof action!=='string' || !fields.action.enum.includes(action))
    throw new Error('kun_tasks 需要 action 字段。查目录传 {action:"list"}，查结果传 {action:"inspect"} 并指定 taskId 或 runId。可用操作为 '+fields.action.enum.join('、')+'。')
  // An unrecognized node field must never widen a node stop into a run stop.
  if (Object.keys(input).some(k=>!Object.hasOwn(fields,k)))
    throw new Error('kun_tasks 字段不符。仅停一个节点需要 runId 和 nodeId。可用字段为 '+Object.keys(fields).join('、')+'。')
  if (input.taskId!==undefined && (!['updates','inspect','stop'].includes(action) ||
    input.runId!==undefined || input.nodeId!==undefined || input.workflowId!==undefined))
    throw new Error('taskId 用于单项 inspect、updates 或直派 stop。操作流程请单独指定 workflowId 或 runId。')
  if (input.model!==undefined && action!=='assign' && action!=='retry')
    throw new Error('model 用于 assign 或 retry。启动时请用 inputs[].model。')
  if (input.nodeId!==undefined && action!=='stop' && action!=='retry' && action!=='assign')
    throw new Error('nodeId 仅适用于停止、换模或重做该节点。暂停和恢复作用于整次运行。')
  if (input.attemptId!==undefined && action!=='retry') throw new Error('attemptId 仅用于 retry。请核对操作范围。')
  if (input.inputs!==undefined && action!=='start') throw new Error('inputs 仅适用于 start。给本次重试补充说明可用 input。')
  if (input.redirects!==undefined && action!=='retry') throw new Error('redirects 仅用于材料受阻的 retry。')
  if (input.input!==undefined && action!=='retry') throw new Error('input 仅适用于 retry。启动时请用 inputs 数组指定节点。')
  if (input.version!==undefined && (typeof input.version!=='number' || !Number.isSafeInteger(input.version) || input.version<1))
    throw new Error('版本 version 须为正整数。')
  const lifetime=AbortSignal.any([catalog.signal,signal])
  const wait=action==='inspect'?waitLength(input):0
  const directory=await catalog.list()
  const state=db.read()
  const access=workflowAccess(state,directory)
  const flows=access.projectFlows()
  if (action==='list') {
    const selected=origin.suggestedFlow??origin.flowId
    const visible=flows.workflows.map(w=>({
      workflowId:w.id,name:w.name,version:w.version,workspaceId:w.workspaceId,
      runs:flows.runs.filter(r=>r.workflowId===w.id).map(r=>({runId:r.id,status:workflowOutcome(r.workflow??w,r)})),
    }))
    // Querying an empty directory is read-only. Reuse the live tool contract
    // without constructing a sample graph or disclosing a hidden selection.
    return {
      ...page(visible,input),
      ...(selected && access.workflowIds.has(selected) && {selected}),
      ...(!visible.length && {authoring:workflowTool.description}),
    }
  }
  if (action==='inspect' && input.taskId!==undefined) {
    const row=state.tasks.find(t=>t.id===input.taskId && access.readableTasks.has(t.id) && (t.kind==='dispatch'||t.kind==='workflow'))
    if (!row) throw new Error('找不到可见的委托，请核实 taskId。')
    let receipt=row
    if (wait && !closed(row)) {
      const until=AbortSignal.any([lifetime,AbortSignal.timeout(wait)])
      // Subscribe to committed changes only. No polling or new model request.
      while (!until.aborted && !closed(receipt) && !receipt.stoppedAt && receipt.status!=='unknown') {
        const revision=db.revision
        const latest=db.read().tasks.find(t=>t.id===row.id)
        if (!latest || latest.sessionId!==row.sessionId || latest.workspaceId!==row.workspaceId) throw new Error('委托身份已变化。')
        receipt=latest
        if (closed(receipt) || receipt.stoppedAt || receipt.status==='unknown') break
        await db.wait(revision,until)
      }
    }
    lifetime.throwIfAborted()
    const events=receipt.evidence?.replySeq===undefined?[]:await readEvents(catalog.ctx,receipt.sessionId)
    const visible=await catalog.list()
    const active=workflowAccess(db.read(),visible).requireReceipt(receipt)
    const reply=active.evidence?.ambiguous?undefined:originalReply(active,events)
    const files=deliveryFiles(active)
    return {taskId:active.id,ticketId:active.ticketId,sessionId:active.noSession?undefined:active.sessionId,status:active.status,
      model:active.model,modelMismatch:active.modelMismatch,modelCalls:active.modelCalls,modelSwitch:active.modelSwitch,modelBlocked:active.modelBlocked,
      stopped:!!active.stoppedAt,reply,files,detail:active.stopReason??active.error,ambiguous:active.evidence?.ambiguous}
  }
  if (action==='updates') {
    const task=state.tasks.find(t=>t.id===input.taskId && access.readableTasks.has(t.id) && (t.kind==='dispatch'||t.kind==='workflow'))
    if (!task) throw new Error('无法核实参与的委托。')
    const events=task.noSession?[]:await readEvents(catalog.ctx,task.sessionId)
    const latest=await catalog.list()
    const current=workflowAccess(db.read(),latest).requireReceipt(task)
    return {taskId:task.id,impact:current.impact,notice:current.updateNotice,...page((current.updates??[]).map(u=>{
      const event=events.find(e=>e.type==='user/message' && e.seq===u.seq && e.data.id===u.messageId)
      return {time:u.time,seq:u.seq,via:u.via,pending:!!u.pending,text:event?.type==='user/message'?plain(event.data):null}
    }),input)}
  }
  if (action==='stop' && input.taskId!==undefined) {
    const task=state.tasks.find(t=>t.id===input.taskId && t.kind==='dispatch' && access.readableTasks.has(t.id))
    if (!task) throw new Error('请选择可见的直派任务。流程节点请用运行标识和节点标识。')
    return tasks.stop(task.id)
  }
  const identified=input.runId!==undefined && flows.runs.find(r=>r.id===input.runId)
  if (input.runId!==undefined && !identified) throw new Error('未找到该次运行，请核对 runId。')
  const workflowId=requireText(input.workflowId===undefined ? (identified?identified.workflowId:undefined)??origin.suggestedFlow??origin.flowId : input.workflowId,'工作流 workflowId')
  const current=flows.workflows.find(w=>w.id===workflowId)
  const run=flows.runs.find(r=>r.workflowId===workflowId && r.id===input.runId)
  if (input.runId!==undefined && !run) throw new Error('未找到该次运行。')
  if (run && input.version!==undefined && input.version!==(run.workflow?.version??current?.version??1))
    throw new Error('版本与原运行不匹配。请核对 runId 和 version。')
  if (action==='inspect') {
    // Observe the committed run without holding a DB transaction. Recheck
    // permission and the exact run after waiting, including on timeout.
    if (wait && !run) throw new Error('等待一次运行须指定 runId，查看定义时请省略 waitMs。')
    if (wait && run) {
      const until=AbortSignal.any([lifetime,AbortSignal.timeout(wait)])
      while (!until.aborted) {
        const revision=db.revision
        const actual=db.read().flows.runs.find(r=>r.id===run.id && r.workflowId===workflowId)
        if (!actual?.workflow || workflowOutcome(actual.workflow,actual)!=='running') break
        await db.wait(revision,until)
      }
    }
    lifetime.throwIfAborted()
    const latest=wait?await catalog.list():directory
    const now=wait?db.read():state
    const permissions=wait?workflowAccess(now,latest):access
    const currentFlows=wait?permissions.projectFlows():flows
    const runs=currentFlows.runs.filter(r=>r.workflowId===workflowId && (!run || run.id===r.id))
    if (run && !runs.length) throw new Error('原运行或项目已不可访问。')
    const selected=(run && runs[0]?.workflow)??workflowVersion(currentFlows,workflowId,input.version as number|undefined)
    if (!selected) throw new Error('工作流或版本不可用。')
    const receipts=new Map(now.tasks.filter(t=>permissions.readableTasks.has(t.id)).map(t=>[t.id,t]))
    return {workflow:selected,runs:runs.map(r=>({
      runId:r.id,version:r.workflow?.version,status:workflowOutcome(r.workflow??selected,r),assignments:r.assignments,attempts:r.attempts,
      deliveries:r.attempts.flatMap(a=>{
        const t=receipts.get(a.id)
        if (!t || !a.sessionId || a.sessionId!==t.sessionId || a.superseded || !closed(t)) return []
        return [{taskId:t.id,nodeId:a.nodeId,title:t.title,replySeq:t.evidence?.replySeq,files:deliveryFiles(t)}]
      }),
    }))}
  }
  if (!current) throw new Error('工作流已不可用。')
  const base=JSON.stringify(current)
  let op:WorkflowAction
  if (action==='start') {
    if (input.runId!==undefined) throw new Error('继续原运行用 resume，重做某步用 retry。')
    op={type:'start',workflowId,version:input.version as number|undefined,base,...periodInputs(input.inputs,userText)}
  } else {
    const runId=requireText(input.runId,'运行')
    if (action==='stop' && input.nodeId!==undefined) op={type:'stop-node',workflowId,runId,nodeId:requireText(input.nodeId,'节点')}
    else if (action==='stop'||action==='pause'||action==='resume') op={type:action,workflowId,runId}
    else if (action==='assign') op={type:action,workflowId,runId,nodeId:requireText(input.nodeId,'节点'),model:forThisRun(modelRequest(input.model,userText))}
    else if (action==='retry') op={type:action,workflowId,runId,nodeId:requireText(input.nodeId,'节点'),attemptId:requireText(input.attemptId,'原尝试'),
      ...(input.redirects!==undefined && {redirects:input.redirects as MaterialRedirect[]}),
      ...(input.model!==undefined && {model:modelRequest(input.model,userText)}),
      ...(input.input!==undefined && {input:requireText(input.input,'重试补充')})}
    else throw new Error('工作流操作无效。')
  }
  const result=await workflows.action(op,undefined,origin,userText)
  const selected=result.runs.findLast(r=>r.workflowId===workflowId && (action==='start'?r.originId===origin.id:r.id===input.runId))
  return {action,workflowId,runId:selected?.id,status:selected?.status,assignments:selected?.assignments,attempts:selected?.attempts}
}
