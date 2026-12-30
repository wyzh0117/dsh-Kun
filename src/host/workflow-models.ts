import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Task } from '../shared/protocol.js'
import { sameModel, withRequestedIdentity, type ModelRequest, type ModelRoute } from '../shared/models.js'
import { allWorkflowGraphs, type WorkflowAssignment, type WorkflowDefinition, type WorkflowNode } from '../workflow/model.js'
import type { Catalog } from './directory.js'
import { choice, regularSelection, ModelError, modelLabel, requireInitialSwitch, resolveModel, selectedModel, verifyModel } from './models.js'

export function forThisRun(request:ModelRequest) {
  return request.switchSession ? {...request,temporary:true} : request
}

export function withoutQuote({authorization:_, ...choice}:ModelRequest) {
  return choice
}

// Keep the known identity even if the provider cannot resolve it now.
// A request naming another model cannot borrow any part of this identity.
function capturedRoute(base?:ModelRoute,request?:ModelRequest):ModelRoute|undefined {
  if (!base || request?.model) return
  return {...choice(base),...(request?.reasoningEffort && {reasoningEffort:request.reasoningEffort})}
}

// The competing launch may have established a different default after
// preflight. An effort-only override belongs to the winning route. As for
// every leaf, dispatch verifies it before creating or contacting a Session.
export function reconcileRunEfforts(graph:WorkflowDefinition,assignments:Record<string,WorkflowAssignment>) {
  for (const g of allWorkflowGraphs(graph)) for (const node of g.nodes) {
    if (node.target.kind==='existing' || node.target.kind==='subflow') continue
    const item=Object.hasOwn(assignments,node.id) && assignments[node.id]
    if (!item || !item.modelRequest?.reasoningEffort || item.modelRequest.model) continue
    const proposed=capturedRoute(node.model,item.modelRequest)
    if (!proposed) {
      delete item.model
      item.modelIssue=node.modelIssue??'无法核实原模型，未应用本次推理档位。'
    } else if (!item.model || !sameModel(item.model,proposed)) {
      item.model=proposed
      delete item.modelIssue
    }
  }
}

// Only a tool running on behalf of this chat turn can use its header.
// The canvas may be starting after an unsent picker change.
export function issuingStep(catalog:Catalog, origin:Task) {
  return catalog.ctx.agents.get(origin.sessionId as SessionId)?.session?.requestHeader()?.config ??
    origin.modelCalls?.at(-1)?.route
}

type Options = {
  originId?:string
  issuer?:ModelRoute
  skipCandidates?:boolean
  overrides?: Record<string, ModelRequest>
}

// Read the issuing chat once, before claiming any leaf, including deferred
// dependencies. Mutate a detached proposal only. The transaction at start
// reconciles it with the first committed baseline for this exact version.
export async function prepareWorkflowModels(catalog:Catalog, graph:WorkflowDefinition, chatId:string, options:Options={}) {
  const assignments = new Map<string,WorkflowAssignment>()
  let issuingModel:Promise<ModelRoute>|undefined
  let issuer=options.issuer
  const readIssuer=()=>issuingModel??=(async()=>{
    issuer??=await selectedModel(catalog,chatId)
    return verifyModel(catalog,issuer)
  })()
  const nodes=allWorkflowGraphs(graph).flatMap(g=>g.nodes.map(node=>({
    node,workspaceId:node.workspaceId??g.workspaceId??graph.workspaceId,
  })))
  await Promise.all(nodes.map(async ({node,workspaceId})=>{
    if (node.target.kind==='subflow') return
    const fixed=node.target.kind==='existing' ? node.target.sessionId : undefined
    let override=options.overrides && Object.hasOwn(options.overrides,node.id) ? options.overrides[node.id] : undefined
    if (node.target.kind==='auto' && options.skipCandidates && !node.modelRequest?.model) return
    let current:ModelRoute|undefined, selected:ModelRoute|undefined
    try {
      if (fixed) {
        if (!workspaceId) throw new Error('无法核实目标项目。')
        await catalog.assertTarget({sessionId:fixed,workspaceId})
        selected=await regularSelection(catalog,fixed)
        try { current=await verifyModel(catalog,selected) }
        catch (error) {
          if (!override?.switchSession) throw error
          current=selected
        }
      }
      if (fixed && !node.modelRequest) node.model=current
      else if (!node.model && (!node.modelIssue || node.modelRequest?.model)) {
        const base=node.modelRequest?.model ? undefined : current??await readIssuer()
        node.model=node.modelRequest ? await resolveModel(catalog,node.modelRequest,base) : base
      }
      if (node.model) delete node.modelIssue
    } catch(error) {
      // The fixed selector, issuing step or manual launch's picker is
      // captured before verification. Never substitute a later picker.
      node.model??=capturedRoute(fixed ? selected : issuer,node.modelRequest)
      node.modelIssue=detail(error)
    }
    if (options.skipCandidates) {
      if (current && node.model && !sameModel(current,node.model)) node.modelIssue=conflict(current,node.model)
      return
    }
    if (!fixed && !override) return
    const assignment:WorkflowAssignment = {
      model:fixed && !node.modelRequest ? current??selected : node.model,
      modelRequest:node.modelRequest,modelIssue:node.modelIssue,
      ...(fixed && !selected && !node.modelRequest && !override && {pendingSelection:true}),
    }
    const overrideBase=assignment.model??current??selected
    if (override && !node.model) override=withRequestedIdentity(override,node.modelRequest)
    try {
      if (override) {
        assignment.modelRequest=withoutQuote(override)
        delete assignment.model
        assignment.model=await resolveModel(catalog,override,overrideBase)
        if (!fixed || current) delete assignment.modelIssue
      }
      if (assignment.model && current && !sameModel(current,assignment.model)) {
        requireInitialSwitch(catalog,options.originId,fixed!,current,assignment.model,override?.switchSession)
        assignment.switchFrom=selected
      }
    } catch(error) {
      // Preserve a one-run user grant through a pre-delivery outage, bound
      // to the actual prior picker value. A conflict cannot create a grant.
      if (selected && override?.switchSession && !assignment.model && error instanceof ModelError)
        assignment.switchFrom=selected
      if (override) assignment.model??=capturedRoute(overrideBase,override)
      assignment.modelIssue=detail(error)
    }
    assignments.set(node.id,assignment)
  }))
  return Object.fromEntries(assignments)
}

const detail=(error:unknown)=>error instanceof Error ? error.message : '无法核实模型配置。'
function conflict(from:ModelRoute,to:ModelRoute) {
  return '已有会话当前为 '+modelLabel(from)+'，要求为 '+modelLabel(to)+'。请确认是否允许切换，未更改原会话。'
}

// Reassigning a pending leaf never reads the current Kun chat. A request
// to change just the effort uses the original route (or actual assignee).
export async function prepareAssignment(catalog:Catalog, node:WorkflowNode, request:ModelRequest,
  options:{prior?:WorkflowAssignment; sessionId?:string; continues?:string; originId?:string; pending?:boolean}={}) {
  const {prior,sessionId,continues,originId,pending}=options
  const fixed=sessionId??(node.target.kind==='existing' ? node.target.sessionId : undefined)
  // Before a first delivery an explicitly assigned model can differ from
  // the assignee's unchanged picker. An effort edit belongs to that model.
  const pinnedEdit=fixed && !sessionId && !request.model && prior?.modelRequest?.model
  if (fixed) await catalog.assertTarget({sessionId:fixed,workspaceId:node.workspaceId!})
  if (pinnedEdit) request=withRequestedIdentity(request,prior.model??prior.modelRequest)
  else if (!fixed && !prior?.model)
    request=withRequestedIdentity(request,prior?.modelRequest??(!node.model ? node.modelRequest : undefined))
  const assignment:WorkflowAssignment={modelRequest:withoutQuote(request)}
  if (continues) assignment.continues=continues
  let current:ModelRoute|undefined
  try {
    if (fixed) current=await regularSelection(catalog,fixed)
    if (pinnedEdit && request.switchSession===undefined && current && prior.switchFrom &&
        prior.modelRequest?.switchSession && sameModel(prior.switchFrom,current)) {
      request={...request,switchSession:true,temporary:true}
      assignment.modelRequest=withoutQuote(request)
    }
    const base=current??prior?.model??node.model
    const model=assignment.model=await resolveModel(catalog,request,base)
    const effective=current && await verifyModel(catalog,current).catch(error=>{
      if (error instanceof ModelError && (sessionId || request.switchSession)) return current
      throw error
    })
    if (current && effective && !sameModel(effective,model)) {
      if (!sessionId) requireInitialSwitch(catalog,originId,fixed!,effective,model,request.switchSession)
      assignment.switchFrom=current
    }
  } catch(error) {
    // A pending leaf may become ready as soon as its dependencies finish.
    // Hold it instead of silently issuing its former route.
    if (!pending || !(error instanceof ModelError)) throw error
    assignment.modelIssue=error.message
    if (current && request.switchSession && !assignment.model) assignment.switchFrom=current
    assignment.model??=capturedRoute(current??prior?.model??node.model,request)
  }
  return assignment
}
