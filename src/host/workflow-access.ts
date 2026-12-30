import { closed, type Chat, type Citation, type Directory, type KunState, type Material, type Task } from '../shared/protocol.js'
import { receiptFiles, receiptEvidence } from '../shared/receipts.js'
import { readableTitle } from '../shared/self-reference.js'
import { hasChatContent } from '../shared/summary.js'
import { allWorkflowGraphs, workflowVersion, type WorkflowAction, type WorkflowAssignment, type WorkflowDefinition, type WorkflowState } from '../workflow/model.js'

export function sameReceipt(task:Task,prior:Task) {
  return task.id===prior.id && task.sessionId===prior.sessionId && task.workspaceId===prior.workspaceId &&
    task.chatId===prior.chatId && task.kind===prior.kind && task.workflowId===prior.workflowId &&
    task.ticketId===prior.ticketId && task.nodeId===prior.nodeId && task.messageSeq===prior.messageSeq && task.turn===prior.turn &&
    task.evidence?.replySeq===prior.evidence?.replySeq && task.evidence?.replyTurn===prior.evidence?.replyTurn &&
    task.evidence?.ambiguous===prior.evidence?.ambiguous
}

export function workflowAccess(state: Pick<KunState, 'flows' | 'tasks'> & Partial<Pick<KunState,'chats'|'stagedMaterials'>>, directory: Directory) {
  const workspaces = new Set(directory.workspaces.map(row => row.id))
  const sessions = new Map(directory.sessions.map(row => [row.id, row.workspaceId]))
  const workspace = (id?: string | null) => id == null || workspaces.has(id)
  const taskById = new Map(state.tasks.map(t=>[t.id,t]))
  const targetVisible = (task:Task) => workspace(task.workspaceId) &&
    (task.kind==='chat' || !!task.workspaceId && (sessions.get(task.sessionId)===task.workspaceId ||
      task.kind==='dispatch' && task.noSession && task.modelBlocked && !task.unconfirmed && task.acceptedSeq===undefined))
  const byAttempt = new Map(state.flows.runs.flatMap(run=>run.attempts.map(attempt=>[attempt.id,{run,attempt}] as const)))
  const byDefinition = new Map(state.flows.workflows.map(g=>[g.id,g]))
  // A historical delivery can itself be derived from a multi-project run.
  // Follow those source grants even when the delivery Session remains visible.
  function readableScope(initial?:WorkflowDefinition, run?:WorkflowState['runs'][number]) {
    const graphs=initial?[initial]:[]
    const runs=run?[run]:[]
    const checked=new Set<WorkflowDefinition>()
    const checkedRuns=new Set<WorkflowState['runs'][number]>()
    function visibleMaterials(materials:Material[] = []):boolean {
      return materials.every(item=>{
        if (item.kind==='path' || item.kind==='latest') return workspace(item.workspaceId)
        if (!('taskId' in item)) return false
        const staged=state.stagedMaterials?.[item.taskId]
        if (item.kind==='upload' && item.index===0 && staged && state.chats?.some(c=>c.id===staged.chatId)) return true
        const source=taskById.get(item.taskId)
        if (!source || !targetVisible(source)) return false
        const owner=byAttempt.get(item.taskId)
        if (owner) {
          if (owner.run.workflowId!==source.workflowId || owner.attempt.sessionId && owner.attempt.sessionId!==source.sessionId) return false
          runs.push(owner.run)
        } else if (source.workflowId) {
          const definition=byDefinition.get(source.workflowId)
          if (!definition) return false
          graphs.push(definition)
        }
        return true
      })
    }
    while (runs.length || graphs.length) {
      const current=runs.pop()
      if (current) {
        if (checkedRuns.has(current)) continue
        checkedRuns.add(current)
        const source=current.inputSource
        if (source && !(source.workspaceId ? workspace(source.workspaceId) && sessions.get(source.sessionId)===source.workspaceId
          : state.chats?.some(c=>c.id===source.sessionId))) return false
        const graph=current.workflow ?? byDefinition.get(current.workflowId)
        if (!graph || !Object.values(current.materials??{}).every(visibleMaterials)) return false
        graphs.push(graph)
      }
      const graph=graphs.pop()!
      if (checked.has(graph)) continue
      checked.add(graph)
      if (!allWorkflowGraphs(graph).every(g=>workspace(g.workspaceId) &&
          g.nodes.every(n=>workspace(n.workspaceId) && visibleMaterials(n.materials)))) return false
    }
    return true
  }
  const canReadGraph=(graph:WorkflowDefinition)=>readableScope(graph)
  const canReadRun=(run:WorkflowState['runs'][number])=>readableScope(undefined,run)

  // A visible branch can receive text or files from any prior branch of the graph.
  const workflows = state.flows.workflows.filter(canReadGraph)
  const templates = state.flows.templates.filter(template => template.versions.every(version => canReadGraph(version.workflow)))
  const workflowIds = new Set(workflows.map(row => row.id))
  const templateIds = new Set(templates.map(row => row.id))
  const versions = state.flows.versions?.filter(canReadGraph)
  const historicalIds = new Set([...workflowIds,...versions?.map(g=>g.id)??[]])
  const canReadTask = (task:Task) => {
    if (!targetVisible(task)) return false
    if (task.followUp) {
      const source=taskById.get(task.followUp.attemptId)
      const parent=byAttempt.get(task.followUp.attemptId)
      if (!source || !targetVisible(source) || !parent || parent.run.workflowId!==task.followUp.workflowId ||
          source.sessionId!==task.sessionId || source.workspaceId!==task.workspaceId ||
          parent.attempt.nodeId!==task.followUp.nodeId || !canReadRun(parent.run)) return false
    }
    const found=byAttempt.get(task.id)
    if (found) return found.run.workflowId===task.workflowId && canReadRun(found.run)
    return !task.workflowId || workflowIds.has(task.workflowId)
  }
  const readable = new Map(state.tasks.filter(canReadTask).map(task => [task.id,task]))
  const readableTasks = new Set(readable.keys())
  function canReadCitation(c:Citation) {
    if (c.kind==='history') return !historyIssue(c.id,c.scope)
    if (c.kind!=='task' && (!sessions.has(c.id) || c.workspaceId && sessions.get(c.id)!==c.workspaceId)) return false
    if (c.kind==='session') return true
    // Old project-file chips have only a session and path. A file selected
    // from a task also depends on the original workflow and receipt.
    if (c.kind==='file' && c.taskId===undefined) return c.workflowId===undefined
    const task=readable.get(c.kind==='task' ? c.id : c.taskId!)
    if (!task || c.workflowId!==undefined && c.workflowId!==task.workflowId ||
        c.workspaceId!==undefined && c.workspaceId!==task.workspaceId) return false
    if (c.kind==='task') return (c.sessionId===undefined || c.sessionId===task.sessionId) &&
      (c.seq===undefined || !!receiptEvidence(task,c.seq))
    return task.sessionId===c.id && receiptFiles(task).some(f=>f.seq===c.seq && f.path===c.path && f.kind!=='changes')
  }

  // Chat Sessions are neutral. A project-scoped recall may include a whole
  // user turn only when it has one unambiguous project. Keep the individual
  // receipts addressable even if a mixed turn must be excluded.
  let origins:Map<string,Set<string>>|undefined
  function chatProject(row:Task) {
    if (row.workspaceId) return row.workspaceId
    if (row.kind!=='chat') return
    if (!origins) {
      origins=new Map()
      for (const task of state.tasks) {
        const id=task.originId??byAttempt.get(task.id)?.run.originId
        if (!id || !task.workspaceId) continue
        const group=origins.get(id)??new Set<string>()
        group.add(task.workspaceId)
        origins.set(id,group)
      }
    }
    const projects=new Set(origins.get(row.id))
    if (row.binding) projects.add(row.binding.workspaceId)
    for (const c of row.citations??[]) {
      const id=c.kind==='history'?c.scope?.workspaceId:c.workspaceId
      if (id) projects.add(id)
    }
    return projects.size===1 ? [...projects][0] : undefined
  }
  // A title is a prefix of user text. Reuse the same source-chain checks for
  // a label, search hit or open transcript, without loading any cold session.
  let content:Map<string,Task[]> | undefined
  const checked = new Map<string,string>()
  // Use the same ordered set for authorization and rendering. Panel
  // clearing never removes a workflow dependency from an archive.
  type Attempt=WorkflowState['runs'][number]['attempts'][number]
  let receipts:Map<string,{task:Task;attempt?:Attempt}[]> | undefined
  function archiveRows(id:string,workspaceId?:string){
    if (!receipts) {
      receipts=new Map()
      for (const task of state.tasks) {
        if (task.kind!=='workflow' && task.kind!=='dispatch') continue
        const attempt=byAttempt.get(task.id)?.attempt
        if (!receipts.has(task.chatId)) receipts.set(task.chatId,[])
        receipts.get(task.chatId)!.push({task,attempt})
      }
    }
    const rows=receipts.get(id) ?? []
    return workspaceId ? rows.filter(r=>r.task.workspaceId===workspaceId) : rows
  }
  function historyIssue(id:string,scope?:Citation['scope'],includeReceipts=!scope?.seqs) {
    if (!content) {
      content=new Map(state.chats?.map(c=>[c.id,[]]))
      for (const t of state.tasks) if (hasChatContent(t)) content.get(t.sessionId)?.push(t)
    }
    const key = JSON.stringify([id,scope?.workspaceId,includeReceipts])
    const prior = checked.get(key)
    if (prior!==undefined) return prior
    const pending = [{id,scope,includeReceipts}]
    const seen = new Set<string>()
    let issue = ''
    while (pending.length && !issue) {
      const current = pending.pop()!
      const next = JSON.stringify([current.id,current.scope?.workspaceId,current.includeReceipts])
      if (seen.has(next)) continue
      seen.add(next)
      if (checked.has(next)) { issue=checked.get(next)!; continue }
      const rows=content.get(current.id)
      if (!rows || !workspace(current.scope?.workspaceId)) {
        issue='历史中引用的对话或项目已不可访问。'
        break
      }
      if (current.includeReceipts && archiveRows(current.id,current.scope?.workspaceId).some(({task,attempt})=>
        !readableTasks.has(task.id) || attempt?.sessionId!==undefined && attempt.sessionId!==task.sessionId)) {
        issue='历史中的工作流回执已失权或来源已改变。请核对原会话，或只选择仍可访问的消息。'
        break
      }
      for (const row of rows) {
        if (current.scope?.workspaceId && chatProject(row)!==current.scope.workspaceId) continue
        if (!readableTasks.has(row.id) || row.suggestedFlow && !historicalIds.has(row.suggestedFlow)) {
          issue='历史含有已失权的项目或工作流，无法核实完整范围。'
          break
        }
        for (const c of row.citations ?? []) {
          if (c.kind==='history') pending.push({id:c.id,scope:c.scope,includeReceipts:!c.scope?.seqs})
          else if (!canReadCitation(c))
            issue='历史含有已失权的来源，无法核实完整范围。'
        }
      }
    }
    checked.set(key,issue)
    if (!issue) for (const k of seen) checked.set(k,'')
    return issue
  }

  function historyReceipts(id:string,scope?:Citation['scope']){
    const issue=historyIssue(id,scope)
    if (issue) throw new Error(issue)
    if (scope?.seqs) return []
    return archiveRows(id,scope?.workspaceId).map(({task,attempt})=>({
      workflow:byAttempt.get(task.id)?.run.workflow?.name ?? workflows.find(g=>g.id===task.workflowId)?.name ?? task.ticketTitle ?? task.title,
      ticketId:task.ticketId,taskId:task.id,workspaceId:task.workspaceId,title:task.title,
      attempt:attempt?.number??1,status:attempt?.status??task.status,summary:attempt?.result?.summary??task.error,files:task.evidence?.filesChecked,
    }))
  }

  function projectChat(chat:Chat):Chat {
    if (historyIssue(chat.id,undefined,false)) return {...chat,title:'历史范围不可访问',unavailable:true}
    return {...chat,title:readableTitle(chat.title),...(historyIssue(chat.id) && {receiptsUnavailable:true as const})}
  }
  function projectCitation(cite:Citation):Citation[] {
    if (cite.kind==='history') {
      if (historyIssue(cite.id,cite.scope)) return []
      return cite.scope?.workspaceId || historyIssue(cite.id,undefined,false) ? [{...cite,label:'指定项目的对话'}] : [{...cite,label:readableTitle(cite.label)}]
    }
    return canReadCitation(cite) ? [cite] : []
  }

  function visibleAssignment({continues,...rest}:WorkflowAssignment) {
    return {...rest,...(continues && readableTasks.has(continues) && {continues})}
  }

  function projectFlows(): WorkflowState {
    const byId = new Map(workflows.map(row => [row.id, row]))
    const runs = state.flows.runs.flatMap(run => {
      if (!canReadRun(run)) return []
      const root = run.workflow ?? byId.get(run.workflowId)
      if (!root) return []
      const nodeWorkspaces = new Map(allWorkflowGraphs(root).flatMap(graph => graph.nodes.map(node =>
        [node.id, node.workspaceId ?? graph.workspaceId ?? root.workspaceId] as const)))
      const {authorKey,modelRetries,startModels,retryInputs,retryRoots,assignments,...visible}=run
      return [{ ...visible,
        ...(assignments && {assignments:Object.fromEntries(Object.entries(assignments).map(([k,v])=>[k,visibleAssignment(v)]))}),
        attempts: run.attempts.map(attempt => {
          const { sessionId, result, needsRetest, retryInput, assignment, ...receipt } = attempt
          const project = nodeWorkspaces.get(attempt.nodeId)
          if (sessionId && (!project || sessions.get(sessionId) !== project)) return receipt
          return { ...attempt, ...(assignment && {assignment:visibleAssignment(assignment)}),
            result: result && { ...result, references: result.references?.filter(ref =>
              readableTasks.has(ref.reference.split('#', 1)[0])) } }
        }) }]
    })
    return { workflows, templates, runs, ...(versions && {versions}) }
  }

  function materialVisible(source:Material, digest?:string) {
    if (source.kind==='path'||source.kind==='latest') return workspaces.has(source.workspaceId)
    if (!('taskId' in source)) return false
    const staged=state.stagedMaterials?.[source.taskId]
    if (source.kind==='upload' && source.index===0 && staged && state.chats?.some(c=>c.id===staged.chatId))
      return digest===undefined || staged.file.attachmentId==='sha256:'+digest
    const task=readable.get(source.taskId)
    if (!task || task.citations?.some(c=>!canReadCitation(c))) return false
    return source.kind==='upload' || receiptFiles(task).some(f=>f.kind==='files' && f.path===source.path && f.seq===source.seq &&
      (digest===undefined || digest===f.digest))
  }

  function presentTask(task: Task): Task {
    const { modelConflicts, continues, goalKey, actionKey, dispatchDigest, priorResults, materialRecords, preparation, binding, digest, sourceKey, intentKey, citations, proposal, suggestedFlow, evidence, ...visible } = task
    return { ...visible,title:readableTitle(visible.title),
      ...(continues && readableTasks.has(continues) && {continues}),
      ...(priorResults && {priorResults:priorResults.filter(row=>!row.evidence.ambiguous)}),
      ...(materialRecords && {materialRecords:materialRecords.filter(record=>materialVisible(record.source))}),
      evidence: evidence?.ambiguous
        ? { ambiguous:true, endSeq:evidence.endSeq, reason:evidence.reason, files:[], exits:[] }
        : evidence,
      citations: citations?.flatMap(projectCitation),
      proposal: proposal && sessions.get(proposal.target.sessionId) === proposal.target.workspaceId ? proposal : undefined,
      suggestedFlow: suggestedFlow && workflowIds.has(suggestedFlow) ? suggestedFlow : undefined,
    }
  }

  function projectTask(task: Task): Task[] {
    if (readableTasks.has(task.id)) return [presentTask(task)]
    if (closed(task) || (task.kind !== 'dispatch' && task.kind !== 'workflow')) return []
    const { id, chatId, kind, createdAt, status, acceptedSeq, unconfirmed } = task
    return [{ id, chatId, kind, createdAt, status, acceptedSeq, unconfirmed,
      unavailable: true, sessionId: '', title: '原会话已归档或不可访问。' }]
  }

  // A source can change while a cold reply is being read. Revalidate the
  // full graph (including subflows) and the exact receipt in the latest view.
  function requireReceipt(prior: Task) {
    const task=readable.get(prior.id)
    if (!task) throw new Error('原任务或关联项目已不可访问。')
    if (!sameReceipt(task,prior))
      throw new Error('原任务回执已变化，请重新核对。')
    return task
  }

  function assertAction(action: WorkflowAction) {
    if ('workflowId' in action && !workflowIds.has(action.workflowId)) throw new Error('工作流不可访问。')
    if ('sourceId' in action && !workflowIds.has(action.sourceId)) throw new Error('子工作流不可访问。')
    if ((action.type==='start' || action.type==='embed' || action.type==='upgrade') && action.version!==undefined) {
      const selected=workflowVersion(state.flows,action.type==='start'?action.workflowId:action.sourceId,action.version)
      if (!selected || !canReadGraph(selected)) throw new Error('指定版本不可访问。')
    }
    if ('workflowId' in action && action.type!=='start' && (action.runId || ['pause','resume','retry','assign','confirm-node','confirm-edge','stop','stop-node'].includes(action.type))) {
      const run=state.flows.runs.find(r=>r.workflowId===action.workflowId && (!action.runId || r.id===action.runId))
      if (run && !canReadRun(run)) throw new Error('当前运行不可访问。')
    }
    if ('templateId' in action && !templateIds.has(action.templateId)) throw new Error('工作流模板不可访问。')
  }

  return { workspace, chatProject, canReadRun, canReadGraph, workflowIds, templateIds, readableTasks, canReadCitation, materialVisible, requireReceipt, projectFlows, projectTask, presentTask, projectChat, historyIssue, historyReceipts, assertAction }
}
