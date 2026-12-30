import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { containsCredential } from '../shared/credentials.js'
import { closed, requireText, type Task, type KunState } from '../shared/protocol.js'
import { allWorkflowGraphs } from '../workflow/model.js'
import type { Tasks } from './tasks.js'

function expectation(state:KunState,task:Task) {
  const run=state.flows.runs.find(r=>r.attempts.some(a=>a.id===task.id && !a.superseded && !a.stoppedAt))
  if (!run || run.status==='stopped') return
  const root=run.workflow??state.flows.workflows.find(w=>w.id===task.workflowId)
  if (!root) return
  return allWorkflowGraphs(root).flatMap(w=>w.nodes).find(n=>n.id===task.nodeId)?.expect
}

// Optional task-specific evidence. No response format, tool interception or
// general-purpose delegation controls are installed on ordinary Sessions.
export function installOutcomes(tasks:Tasks) {
  const {ctx,db}=tasks.catalog
  let disposed=false
  const inactive=()=>disposed || tasks.catalog.signal?.aborted || ctx.fiber?.isLive===false
  const registrations=new Map<Agent,Map<string,ReturnType<Context['inject']>>>()
  function release(agent:Agent,all=false) {
    const entries=registrations.get(agent)
    if (!entries || inactive()) return
    const state=db.read()
    for (const [kind,fiber] of entries) {
      if (!all && state.tasks.some(t=>t.sessionId===agent.id && !closed(t) && !t.stoppedAt && expectation(state,t)===kind)) continue
      entries.delete(kind)
      void fiber.dispose()
    }
    if (!entries.size) registrations.delete(agent)
  }
  tasks.prepareOutcome=async(sessionId:SessionId,task:Task)=>{
    if (inactive()) return
    const kind=expectation(db.read(),task)
    if (kind!=='test' && kind!=='review') return
    let agent=ctx.agents.get(sessionId)
    if (!agent) {
      const result=await ctx.sessionController.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      agent=result.agent
    }
    await register(agent,kind)
  }
  async function register(agent:Agent,kind:'review'|'test') {
    // resolveAgent can finish after the plugin and its stores have closed.
    if (inactive() || agent.ctx.fiber?.isLive===false) return
    const sessionId=agent.id
    const entries=registrations.get(agent)??new Map<string,ReturnType<Context['inject']>>()
    registrations.set(agent,entries)
    if (entries.has(kind)) {await entries.get(kind);return}
    const test=kind==='test'
    const fiber=agent.ctx.inject(['tools'],scope=>{
      if (inactive()) return
      scope.tools.register({
        name:test?'kun_test_result':'kun_review_result',host:'independent',
        description:test?'可标记当前委托实际采用的测试命令和结论。自动推进仍须匹配本轮原生退出状态。':'可标记本次独立审查的业务结论。passed 表示审查通过，failed 表示发现阻碍交付的问题。请在回复中说明依据。',
        parameters:{type:'object',additionalProperties:false,required:test?['verdict','command']:['verdict'],properties:{
          verdict:{type:'string',enum:['passed','failed']},
          ...(test && {command:{type:'string'},details:{type:'string'}}),
        }},
        output:{schema:{type:'object'},render:(_,result)=>[{type:'text',text:JSON.stringify(result)}]},
        async execute(args,exec) {
          if (inactive()) throw new Error('Kun 已停用。')
          exec.signal.throwIfAborted()
          if (exec.agent!==agent) throw new Error('只适用于原核验会话。')
          const input=args as Record<string,unknown>
          const verdict=input.verdict
          if (verdict!=='passed' && verdict!=='failed') throw new Error('请给出 passed 或 failed。')
          return db.change(state=>{
            const active=state.tasks.filter(t=>t.sessionId===sessionId && t.status==='running' && !t.stoppedAt)
            const row=active[0]
            if (active.length!==1 || row.kind!=='workflow' || expectation(state,row)!==kind ||
                !row.workspaceId || tasks.catalog.owner(sessionId,'current')?.id!==row.workspaceId)
              throw new Error('未能核实当前唯一的核验委托，请保留原生答复。')
            const proof=row.evidence??={files:[],exits:[]}
            if (test) {
              const command=requireText(input.command,'实际测试命令')
              const details=typeof input.details==='string' && !containsCredential(input.details)?input.details.slice(0,1500):undefined
              proof.test={command,verdict,details}
            } else proof.review=verdict
            return {recorded:true,verdict}
          })
        },
      })
    })
    entries.set(kind,fiber)
    await fiber
  }
  // DSH may restore an accepted turn without another Kun prompt.
  ctx.on('agent/created',async ({agent})=>{
    if (inactive()) return
    const state=db.read()
    for (const row of state.tasks) {
      if (row.sessionId!==agent.id || row.kind!=='workflow' || row.stoppedAt || closed(row) || row.acceptedSeq===undefined) continue
      const kind=expectation(state,row)
      if (kind==='test' || kind==='review') await register(agent,kind)
    }
  },{global:true})
  ctx.on('agent/disposed',({agent})=>{release(agent,true)},{global:true})
  ctx.on('agent/status',({agent,status})=>{
    if (status==='idle' && registrations.has(agent)) {
      void Promise.allSettled(tasks.running).then(()=>{if (!inactive()) release(agent)})
    }
  },{global:true})
  ctx.effect(()=>async()=>{
    disposed=true
    await Promise.allSettled([...registrations.values()].flatMap(map=>[...map.values()].map(f=>f.dispose())))
    registrations.clear()
  },'kun: release attempt evidence tools')
}
