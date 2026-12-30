import test from 'node:test'
import assert from 'node:assert/strict'
import {authorWorkflow} from '../src/workflow/author.js'
import {allWorkflowGraphs, applyWorkflowAction, emptyWorkflow, newWorkflowNode, startScheduledRun, workflowVersion, type WorkflowDefinition, type WorkflowState} from '../src/workflow/model.js'
import type {Directory, KunState} from '../src/shared/protocol.js'

import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {dispatchTask} from '../src/host/dispatch.js'
import {operationKey} from '../src/host/operation-key.js'
import {control} from '../src/host/coordination.js'
import {Store} from '../src/host/store.js'
import {plan,Workflows} from '../src/host/workflows.js'
import type {Tasks} from '../src/host/tasks.js'
import type {ModelRoute} from '../src/shared/models.js'
import type {Task} from '../src/shared/protocol.js'
import {modelContext} from './model-fixture.js'

const a={provider:'p',model:'a',reasoningEffort:'high'}
const b={provider:'p',model:'b',reasoningEffort:'low'}
const directory:Directory={workspaces:[{id:'p',name:'example',path:'.'}],sessions:[{id:'fixed',workspaceId:'p',title:'Original',updatedAt:0,live:true,blank:false,running:false}]}
const leaf=(id:string)=>({...newWorkflowNode(id,0,0,'p'),title:id,prompt:'do '+id,target:{kind:'new' as const}})
const graph:WorkflowDefinition={...emptyWorkflow('g','Example','p'),version:1,nodes:[leaf('one'),leaf('two')]}
const state=():WorkflowState=>({workflows:[structuredClone(graph)],templates:[],runs:[]})

test('M05 editing the same targets in another order preserves the routes of stable nodes only',()=>{
  const previous=structuredClone(graph)
  previous.nodes[0].model=a
  previous.nodes[1].model=b
  const next=authorWorkflow({name:'Edited',nodes:['two','one','extra'].map(id=>({id,title:'renamed',prompt:'updated',sessionMode:'new'}))},directory,'p',undefined,previous)
  assert.deepEqual(next.nodes.map(n=>n.model),[b,a,undefined])
})

test('M10 an unbound copy and pinned child keep formal routes without acquiring the source session',()=>{
  let flows=state()
  flows.workflows[0].nodes[0]={...leaf('one'),target:{kind:'existing',sessionId:'fixed'},model:a}
  flows=applyWorkflowAction(flows,{type:'duplicate',workflowId:'g',id:'copy',name:'copy'},directory)
  const copy=flows.workflows.at(-1)!
  assert.equal(copy.nodes[0].target.kind,'new')
  assert.deepEqual(copy.nodes.map(n=>n.model),[a,undefined])
  flows=applyWorkflowAction(flows,{type:'embed',workflowId:'copy',graphId:'copy',nodeId:'child',sourceId:'g'},directory)
  flows=applyWorkflowAction(flows,{type:'rename',workflowId:'g',name:'Later'},directory)
  const subflow=allWorkflowGraphs(workflowVersion(flows,'copy')!)[1]
  assert.deepEqual(subflow.origin,{id:'g',version:1})
  assert.deepEqual(subflow.nodes[0].model,a)
  assert.equal(subflow.nodes[0].target.kind,'existing')
})

test('S02 a scheduled first start fills only the authorized version, once, never a random candidate',()=>{
  const flows=applyWorkflowAction(state(),{type:'rename',workflowId:'g',name:'future'})
  const db={flows,flowRevision:0} as KunState
  const grant=structuredClone(graph)
  grant.nodes[0].model=a
  grant.nodes[1].target={kind:'auto'}
  const period=structuredClone(grant)
  period.nodes[1].target={kind:'existing',sessionId:'fixed'}
  period.nodes[1].model=b
  startScheduledRun(db,period,directory,'chat',grant)
  assert.deepEqual(workflowVersion(db.flows,'g',1)?.nodes.map(n=>n.model),[a,undefined])
  assert.deepEqual(db.flows.workflows[0].nodes.map(n=>n.model),[undefined,undefined])
  grant.nodes[0].model=b
  startScheduledRun(db,grant,directory,'chat',grant)
  assert.deepEqual(workflowVersion(db.flows,'g',1)?.nodes.map(n=>n.model),[a,undefined])
  assert.deepEqual(db.flows.runs.map(r=>r.workflow?.nodes[0].model),[b,a])
})

const text='Assign b temporarily for this work, keep high effort for the other branch'
const request={model:'b',authorization:'Assign b'}
const node=(id:string)=>({id,title:id,prompt:'initial '+id})
function fixture(t:import('node:test').TestContext) {
  const root=mkdtempSync(join(tmpdir(),'kun-routes-'))
  let db=new Store(root)
  const visible=structuredClone(directory)
  const chatId=db.read().active
  const choices=new Map<string,ModelRoute>([[chatId,a],['fixed',a]])
  const headers=new Map<string,ModelRoute>()
  const events:{type:string;seq:number;data:ModelRoute}[]=[]
  const nativeSession={get seq(){return (events.at(-1)?.seq??0)+1},readEvents:async()=>events}
  const blocked=new Set<string>()
  const calls:{task:Task;text:string}[]=[]
  const ctx=modelContext(a)
  const tasks={
    catalog:{
      get db(){return db}, signal:new AbortController().signal,
      list:async()=>visible, assertTarget:async()=>{},accessible:async()=>true,
      currentWorkspace:()=>visible.workspaces[0],
      owner:(id:string)=>visible.sessions.some(s=>s.id===id)?visible.workspaces[0]:undefined,
      async create(_:string,id:string,title:string,ready:()=>boolean,options:{model:ModelRoute}){
        if (!ready()) return false
        assert.ok(options.model)
        choices.set(id,options.model)
        visible.sessions.push({...visible.sessions[0],id,title})
        return true
      },
      ctx:{
        agents:{get:(id:string)=>({session:id==='fixed'?nativeSession:{requestHeader:()=>({config:headers.get(id)})},model:{current:()=>choices.get(id)}})},
        llm:{...ctx.llm,
          listModels:async()=>[a,b].map(m=>({id:m.model,provider:m.provider,name:m.model})),
          isModelInCatalog:async(p:string,m:string)=>p==='p' && ['a','b'].includes(m) && !blocked.has(m),
          async resolveCallConfig(route:ModelRoute){
            if (route.reasoningEffort==='impossible') throw Error('unsupported')
            return {reasoningEffort:'low',...route}
          },
        },
      },
    },
    async receipt(){return null},
    async admit(task:Task,content:{text?:string}[],_:unknown,__:unknown,commit:()=>boolean){
      if (!commit()) return
      calls.push({task,text:content.map(p=>p.text).join(' ')})
      return task
    },
  } as unknown as Tasks
  const open=()=>{
    const flows=new Workflows(tasks)
    flows.wake=()=>{}
    return flows
  }
  let flows=open()
  const origin=(id:string):Task=>{
    const task:Task={id,sessionId:chatId,chatId,createdAt:Date.now(),kind:'chat',status:'running',title:'work'}
    db.change(s=>s.tasks.push(task))
    return task
  }
  const source=origin('origin')
  const send=async (title:string)=>{
    const claim=db.change(plan).find(c=>c.node.title===title)
    assert.ok(claim,title)
    await flows['dispatch'](claim)
    return calls.find(c=>c.task.id===claim.attempt.id)!
  }
  const complete=(id:string,failure=false)=>db.change(s=>{
    const task=s.tasks.find(t=>t.id===id)!
    delete task.unconfirmed
    task.status=failure?'failed':'completed'
    if (failure) task.modelBlocked=true
    task.acceptedSeq=4
    task.evidence={files:[],exits:[],endSeq:9,replySeq:8,reason:failure?'error':'completed'}
    plan(s)
  })
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true})})
  return {
    get db(){return db},get flows(){return flows},tasks,events,chatId,choices,headers,blocked,calls,origin,source,send,complete,
    restart(){db.close();db=new Store(root);flows=open()},
    invoke:(input:Record<string,unknown>,task=source)=>control(tasks,flows,task,input,undefined,text),
  }
}

test('M03/M04 independent claims, omitted effort, invalid effort and a later join use the issuing chat',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'Pair',start:true,nodes:[node('read'),{...node('count'),model:request},
    {...node('invalid'),model:{...request,reasoningEffort:'impossible'}},node('join')],
    edges:['read','count'].map(from=>({from,to:'join',condition:'success'}))},f.source,text)
  const graph=workflowVersion(f.db.read().flows,workflowId)!
  assert.deepEqual(graph.nodes.map(n=>n.model),[a,b,undefined,a])
  assert.match(graph.nodes[2].modelIssue!,/档位/)
  assert.deepEqual(f.db.change(plan).map(c=>c.node.title),['read','count','invalid'])
  const [read,count,invalid]=await Promise.all([f.send('read'),f.send('count'),f.send('invalid')])
  assert.equal(f.calls.length,2)
  assert.deepEqual(f.calls.map(c=>c.task.model?.model).sort(),['a','b'])
  assert.equal(invalid,undefined)
  f.choices.set(f.chatId,b)
  f.complete(read.task.id)
  f.complete(count.task.id)
  f.restart()
  assert.deepEqual((await f.send('join')).task.model,a)
  assert.equal(f.db.read().flows.runs[0].attempts.find(c=>c.nodeId===graph.nodes[2].id)?.result?.modelBlocked,true)
})

test('M05/M06 draft defers defaults, first override and pending edits survive restart and never pollute reuse or later versions',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'Later',nodes:[node('x'),node('y')],edges:[{from:'x',to:'y',condition:'success'}]},f.source)
  const draft=f.db.read().flows.workflows[0]
  const [x,y]=draft.nodes
  assert.deepEqual(draft.nodes.map(n=>n.model),[undefined,undefined])
  f.choices.set(f.chatId,b)
  const override={model:'a',reasoningEffort:'high',authorization:'high effort'}
  const op={action:'start',workflowId,inputs:[{nodeId:x.id,model:override}]}
  await f.invoke(op)
  const run=f.db.read().flows.runs[0]
  assert.deepEqual(run.workflow?.nodes.map(n=>n.model),[b,b])
  assert.deepEqual(run.assignments?.[x.id].model,a)
  assert.ok(!JSON.stringify(run).includes('high effort'))
  await f.invoke(op)
  await assert.rejects(f.invoke({...op,inputs:[{nodeId:x.id,model:request}]}),/已启动/)
  f.choices.set(f.chatId,a)
  const first=await f.send('x')
  assert.deepEqual(first.task.model,a)
  await assert.rejects(f.invoke({action:'assign',runId:run.id,nodeId:x.id,model:request}),/尚未派发/)
  await f.invoke({action:'assign',runId:run.id,nodeId:y.id,model:override})
  f.complete(first.task.id)
  f.restart()
  const next=await f.send('y')
  assert.deepEqual(next.task.model,a)
  f.complete(next.task.id)
  await f.invoke({action:'start',workflowId},f.origin('second'))
  assert.deepEqual((await f.send('x')).task.model,b)
  await f.flows.author({workflowId,name:'New',nodes:[{...node(y.id),sessionMode:'new'},node(x.id),node('added')],start:true},f.origin('third'))
  const flows=f.db.read().flows
  assert.equal(flows.workflows[0].version,2)
  assert.deepEqual(flows.workflows[0].nodes.map(n=>n.model),[b,b,a])
  assert.deepEqual(workflowVersion(flows,workflowId,1)?.nodes.map(n=>n.model),[b,b])
})

test('M07/M10 a conflict never changes an existing assignee, temporary first use keeps the real baseline in an unbound copy',async t=>{
  const f=fixture(t)
  const fixed={...node('pinned'),sessionId:'fixed'}
  const first=await f.flows.author({name:'Pinned',start:true,nodes:[{...fixed,runModel:request}]},f.source,text)
  assert.equal(await f.send('pinned'),undefined)
  assert.match(f.db.read().flows.runs[0].attempts[0].result?.summary!,/确认/)
  const nodeId=f.db.read().flows.workflows[0].nodes[0].id
  await f.invoke({action:'start',workflowId:first.workflowId,inputs:[{nodeId,model:{...request,switchSession:true,temporary:true}}]},f.origin('second'))
  const call=await f.send('pinned')
  assert.deepEqual(call.task.modelSwitch,{from:a,temporary:true})
  assert.deepEqual(call.task.model,b)
  assert.equal(call.task.sessionId,'fixed')
  f.complete(call.task.id)
  f.choices.set(f.chatId,b)
  f.choices.set('fixed',b)
  await f.invoke({action:'start',workflowId:first.workflowId},f.origin('third'))
  const manual=await f.send('pinned')
  assert.deepEqual(manual.task.model,b)
  assert.equal(manual.task.modelSwitch,undefined)
  await f.flows.action({type:'duplicate',workflowId:first.workflowId,id:'copy',name:'again'})
  await f.invoke({action:'start',workflowId:'copy'},f.origin('fourth'))
  const copy=await f.send('pinned')
  assert.deepEqual(copy.task.model,a)
  assert.notEqual(copy.task.sessionId,'fixed')
  assert.equal(copy.task.modelSwitch,undefined)
})

for (const existing of [false,true]) test('M08/M09 original ticket and '+(existing?'existing':'new')+' assignee continue only unfinished work after a model failure',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Continue',start:true,nodes:[{...node('a'),...(existing && {sessionId:'fixed'})},node('other')]},f.source)
  const first=await f.send('a')
  const other=await f.send('other')
  f.complete(other.task.id)
  const retry={action:'retry',runId:first.task.ticketId,nodeId:first.task.nodeId,attemptId:first.task.id,input:'only remainder',model:request}
  await assert.rejects(f.invoke(retry),/不可重试|回执/)
  assert.equal(f.calls.length,2)
  f.complete(first.task.id,true)
  f.restart()
  f.blocked.add('a')
  await assert.rejects(f.invoke({...retry,model:{...request,authorization:'external'}}),/原话/)
  await f.invoke(retry)
  const continued=await f.send('a')
  assert.equal(continued.task.sessionId,first.task.sessionId)
  assert.equal(continued.task.ticketId,first.task.ticketId)
  assert.equal(continued.task.continues,first.task.id)
  assert.deepEqual(continued.task.model,b)
  assert.deepEqual(continued.task.modelSwitch?.from,a)
  assert.match(continued.text,/only remainder/)
  assert.doesNotMatch(continued.text,/initial a/)
  assert.deepEqual(f.db.read().flows.workflows[0].nodes[0].model,a)
  await f.invoke(retry)
  assert.equal(f.calls.length,3)
  assert.deepEqual(f.db.change(plan),[])
})

test('M03 issuer request outranks a later model selection even for auto and pending leaves',async t=>{
  const f=fixture(t)
  f.db.change(s=>{s.tasks[0].modelCalls=[{time:100,seq:2,route:b}]})
  await f.flows.author({name:'B request',start:true,nodes:[{...node('x'),sessionMode:'auto'},node('y')],edges:[{from:'x',to:'y',condition:'success'}]},f.source)
  assert.deepEqual(f.db.read().flows.workflows[0].nodes.map(n=>n.model),[b,b])
  assert.deepEqual((await f.send('x')).task.model,b)
})

test('M06 an explicitly temporary model on first use cannot become a permanent assignment',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'One run',start:true,nodes:[{...node('x'),model:{...request,temporary:true}}]},f.source,text)
  assert.deepEqual((await f.send('x')).task.model,b)
  assert.deepEqual(f.db.read().flows.workflows[0].nodes[0].model,a)
})

test('M06 changing just the effort on a reusable definition retains the established provider and model',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'Reuse',start:true,nodes:[node('x')]},f.source,text)
  f.choices.set(f.chatId,b)
  const old=f.db.read().flows.workflows[0]
  await f.flows.author({name:'Changed',start:true,workflowId,nodes:[
    {...node(old.nodes[0].id),model:{reasoningEffort:'high',authorization:'high effort'}},
  ]},f.origin('again'),text)
  assert.deepEqual(f.db.read().flows.workflows[0].nodes[0].model,a)
  assert.equal(f.db.read().flows.workflows[0].version,2)
})

test('M09 model unavailable before sending blocks only that leaf, explicit retry after recovery uses the original request',async t=>{
  const f=fixture(t)
  f.blocked.add('b')
  await f.flows.author({name:'No switch',start:true,nodes:[{...node('x'),model:request},node('other'),node('join')],
    edges:[{from:'x',to:'join',condition:'failure'}]},f.source,text)
  assert.equal(await f.send('x'),undefined)
  f.complete((await f.send('other')).task.id)
  const run=f.db.read().flows.runs[0]
  const attempt=run.attempts.find(a=>a.result?.modelBlocked)!
  assert.equal(attempt.sessionId,undefined)
  assert.deepEqual(f.db.change(plan),[])
  f.blocked.clear()
  f.restart()
  assert.deepEqual(f.db.change(plan),[])
  await f.invoke({action:'retry',runId:run.id,nodeId:attempt.nodeId,attemptId:attempt.id})
  const next=await f.send('x')
  assert.deepEqual(next.task.model,b)
  assert.equal(next.task.ticketId,run.id)
  assert.deepEqual(f.calls.map(c=>c.task.title),['other','x'])
})

test('S02 concurrent manual and timed launch share the winning baseline without replacing the plan',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'race',nodes:[node('x')]},f.source)
  const draft=f.db.read().flows.workflows[0]
  const manual=f.flows.action({type:'start',workflowId,base:JSON.stringify(draft)})
  const snapshot=structuredClone(draft)
  snapshot.nodes[0].model=b
  f.db.change(s=>startScheduledRun(s,snapshot,directory,s.active))
  await manual
  const flows=f.db.read().flows
  assert.deepEqual(flows.runs.map(r=>r.workflow?.nodes[0].model),[b,b])
  assert.deepEqual(flows.workflows[0].nodes[0].model,b)
  assert.equal(flows.workflows[0].version,1)
})
test('M03 live Kun tools read this step header but manual launch after picker change ignores a stale header',async t=>{
  const f=fixture(t)
  f.headers.set(f.chatId,b)
  await f.flows.author({name:'Live',start:true,nodes:[node('one')]},f.source)
  const draft=await f.flows.author({name:'Manual',createNew:true,nodes:[node('two')]},f.source)
  await f.flows.action({type:'start',workflowId:draft.workflowId,base:JSON.stringify(workflowVersion(f.db.read().flows,draft.workflowId))})
  const later=await f.flows.author({name:'Tool',createNew:true,nodes:[node('three')]},f.source)
  await f.invoke({action:'start',workflowId:later.workflowId})
  assert.deepEqual(f.db.read().flows.runs.map(r=>r.workflow?.nodes[0].model),[b,a,b])
})

test('M09 an unavailable fixed route can recover without user substitution',async t=>{
  const f=fixture(t)
  f.blocked.add('a')
  await f.flows.author({name:'Unavailable',start:true,nodes:[{...node('x'),sessionId:'fixed'}]},f.source)
  assert.equal(await f.send('x'),undefined)
  const run=f.db.read().flows.runs[0]
  f.blocked.clear()
  f.choices.set(f.chatId,b)
  const prior=run.attempts[0]
  await f.invoke({action:'retry',runId:run.id,nodeId:prior.nodeId,attemptId:prior.id})
  const current=await f.send('x')
  assert.equal(current.task.sessionId,'fixed')
  assert.deepEqual(current.task.model,a)
  assert.equal(current.task.modelSwitch,undefined)
})

test('M10 an unstarted copy keeps the choice, never consent or a selection derived from planning time',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'Draft',nodes:[
    {...node('x'),model:{...request,switchSession:true},sessionId:'fixed'},node('y'),
  ]},f.source,text)
  await f.flows.action({type:'duplicate',workflowId,id:'copy',name:'Draft copy'})
  const draft=f.db.read().flows
  assert.deepEqual(draft.runs,[])
  const copy=workflowVersion(draft,'copy')!
  assert.deepEqual(copy.nodes.map(n=>n.model),[undefined,undefined])
  assert.deepEqual(copy.nodes.map(n=>n.modelRequest),[{model:'b'},undefined])
  assert.ok(!JSON.stringify(copy).includes('fixed'))
  assert.ok(!JSON.stringify(draft).includes('Assign b'))
  assert.equal(f.choices.size,2)
  await f.invoke({action:'start',workflowId:'copy'})
  assert.deepEqual((await f.send('x')).task.model,b)
  assert.deepEqual((await f.send('y')).task.model,a)
  assert.deepEqual(workflowVersion(f.db.read().flows,workflowId)?.nodes.map(n=>n.model),[undefined,undefined])
})

test('M03 adopting accepted work records the actual route without replay or retroactive override',async t=>{
  const f=fixture(t)
  f.db.change(s=>s.tasks.push({id:'original',chatId:f.chatId,ticketId:'ticket',kind:'dispatch',title:'First',workspaceId:'p',
    sessionId:'fixed',status:'running',acceptedSeq:1,createdAt:1,originId:f.source.id,model:b,
    modelCalls:[{seq:3,time:100,route:a}]}))
  const x={...node('x'),adoptTaskId:'original'}
  await assert.rejects(f.flows.author({name:'Bad',start:true,nodes:[{...x,model:request}]},f.source,text),/追改模型/)
  assert.deepEqual(f.db.read().flows.runs,[])
  await f.flows.author({name:'Join',start:true,nodes:[x]},f.source)
  const run=f.db.read().flows.runs[0]
  assert.equal(run.id,'ticket')
  assert.deepEqual(run.attempts[0].assignment?.model,a)
  assert.deepEqual(f.db.change(plan),[])
})

test('M06 a run-scoped switch of a fixed session cannot change its next use',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'For this run',start:true,nodes:[
    {...node('x'),sessionId:'fixed',runModel:{...request,switchSession:true}},
  ]},f.source,text)
  const call=await f.send('x')
  assert.deepEqual(call.task.modelSwitch,{from:a,temporary:true})
  assert.deepEqual(call.task.model,b)
})

test('M07 a blocked first proposal is not a prior delivery and grants no switch on retry',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Blocked',start:true,nodes:[
    {...node('x'),sessionId:'fixed',runModel:request},
  ]},f.source,text)
  assert.equal(await f.send('x'),undefined)
  const run=f.db.read().flows.runs[0]
  const op={action:'retry',runId:run.id,nodeId:run.attempts[0].nodeId,attemptId:run.attempts[0].id}
  await assert.rejects(f.invoke({...op,model:request}),/确认/)
  await assert.rejects(f.invoke({...op,model:{...request,switchSession:true}}),/另行确认|新消息|新的用户/)
  assert.equal(f.calls.length,0)
  await f.invoke({...op,model:{...request,switchSession:true,temporary:true}},f.origin('confirm'))
  const delivery=await f.send('x')
  assert.deepEqual(delivery.task.modelSwitch,{from:a,temporary:true})
  assert.deepEqual(delivery.task.model,b)
  assert.equal(delivery.task.sessionId,'fixed')
})

test('M09 recovery rechecks the captured issuing route, never the later active chat',async t=>{
  const f=fixture(t)
  f.headers.set(f.chatId,a)
  f.blocked.add('a')
  await f.flows.author({name:'Recover',start:true,nodes:[node('x')]},f.source)
  assert.equal(await f.send('x'),undefined)
  const run=f.db.read().flows.runs[0]
  f.headers.clear()
  f.choices.set(f.chatId,b)
  f.blocked.clear()
  f.restart()
  await f.invoke({action:'retry',runId:run.id,nodeId:run.attempts[0].nodeId,attemptId:run.attempts[0].id})
  assert.deepEqual((await f.send('x')).task.model,a)
})

test('M08/M09 a temporary outage before delivery cannot drop or replay the remaining-work instruction',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Original',start:true,nodes:[node('x')]},f.source)
  const first=await f.send('x')
  f.complete(first.task.id)
  const retry={action:'retry',runId:first.task.ticketId,nodeId:first.task.nodeId}
  await f.invoke({...retry,attemptId:first.task.id,input:'subtract 25 from the previous total',model:request})
  f.blocked.add('b')
  assert.equal(await f.send('x'),undefined)
  const prior=f.db.read().flows.runs[0].attempts.at(-1)!
  assert.equal(prior.result?.modelBlocked,true)
  assert.equal(prior.receiptId,undefined)
  f.blocked.clear()
  f.restart()
  await f.invoke({...retry,attemptId:prior.id})
  const resumed=await f.send('x')
  assert.equal(resumed.task.sessionId,first.task.sessionId)
  assert.deepEqual(resumed.task.model,b)
  assert.equal(resumed.task.continues,first.task.id)
  assert.match(resumed.text,/subtract 25/)
  assert.doesNotMatch(resumed.text,/initial x/)
  assert.equal(f.calls.length,2)
})

test('M07 same RPC cannot erase a rejected switch on a fresh graph, after restart or by retry',async t=>{
  const f=fixture(t)
  const fixed={...node('first'),sessionId:'fixed'}
  await f.flows.author({name:'Conflict',start:true,nodes:[{...fixed,runModel:request}]},f.source,text)
  assert.equal(await f.send('first'),undefined)
  const failed=f.db.read().flows.runs[0]
  const op={action:'retry',runId:failed.id,nodeId:failed.attempts[0].nodeId,attemptId:failed.attempts[0].id}
  f.restart()
  await f.flows.author({name:'Attempted workaround',createNew:true,start:true,nodes:[
    {...node('again'),sessionId:'fixed'},node('independent'),
  ]},f.source,text)
  assert.equal(await f.send('again'),undefined)
  assert.deepEqual((await f.send('independent')).task.model,a)
  const blocked=f.db.read().flows.runs[0].attempts.find(n=>n.status==='blocked')!
  assert.match(blocked.result?.summary!,/新消息/)
  for(const model of [undefined,{...request,switchSession:true},{reasoningEffort:'high',authorization:'high effort'}])
    await assert.rejects(f.invoke({...op,...(model && {model})}),/新消息/)
  await f.invoke({...op,model:{...request,switchSession:true}},f.origin('user confirms'))
  const delivery=await f.send('first')
  assert.equal(delivery.task.sessionId,'fixed')
  assert.deepEqual(delivery.task.model,b)
  assert.equal(f.calls.length,2)
})

test('M07 direct conflict prevents same RPC reusing a pinned draft without a model',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'Pinned',nodes:[{...node('pinned'),sessionId:'fixed'}]},f.source)
  f.db.change(s=>{s.tasks[0].modelConflicts=['fixed']})
  await f.invoke({action:'start',workflowId})
  assert.equal(await f.send('pinned'),undefined)
  assert.equal(f.calls.length,0)
  await f.invoke({action:'start',workflowId},f.origin('new user asks for existing choice'))
  assert.deepEqual((await f.send('pinned')).task.model,a)
})

test('M07 cannot adopt a direct assignment blocked before receipt to retry as a new assignee',async t=>{
  const f=fixture(t)
  f.db.change(s=>s.tasks.push({id:'refused',chatId:f.chatId,ticketId:'ticket',kind:'dispatch',title:'First',workspaceId:'p',
    sessionId:'fixed',status:'failed',createdAt:1,originId:f.source.id,model:b,modelBlocked:true}))
  await assert.rejects(f.flows.author({name:'No receipt',start:true,nodes:[
    {...node('takeover'),adoptTaskId:'refused'},
  ]},f.source,text),/未投递|未接收|直派/)
  assert.equal(f.db.read().flows.runs.length,0)
})

test('M09 an unavailable requested assignment holds the pending branch instead of dispatching the old choice',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Pending',start:true,nodes:[node('x'),node('y')],edges:[{from:'x',to:'y',condition:'success'}]},f.source)
  const run=f.db.read().flows.runs[0]
  const first=await f.send('x')
  f.blocked.add('b')
  await f.invoke({action:'assign',runId:run.id,nodeId:run.workflow!.nodes[1].id,model:request})
  f.complete(first.task.id)
  assert.equal(await f.send('y'),undefined)
  const blocked=f.db.read().flows.runs[0].attempts.at(-1)!
  assert.equal(blocked.result?.modelBlocked,true)
  assert.equal(f.calls.length,1)
  f.blocked.clear()
  await f.invoke({action:'retry',runId:run.id,nodeId:blocked.nodeId,attemptId:blocked.id},f.origin('retry'))
  assert.deepEqual((await f.send('y')).task.model,b)
})

test('M09 an approved first switch that was blocked before sending recovers only from the authorized selection',async t=>{
  const f=fixture(t)
  f.blocked.add('b')
  await f.flows.author({name:'Outage',start:true,nodes:[
    {...node('x'),sessionId:'fixed',runModel:{...request,switchSession:true}},
  ]},f.source,text)
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  f.restart()
  const retry=async()=>{
    const run=f.db.read().flows.runs[0]
    const prior=run.attempts.at(-1)!
    await f.invoke({action:'retry',runId:run.id,nodeId:prior.nodeId,attemptId:prior.id},f.origin('recover-'+prior.number))
    return f.send('x')
  }
  f.choices.set('fixed',{...a,reasoningEffort:'low'})
  assert.equal(await retry(),undefined)
  f.choices.set('fixed',a)
  const accepted=await retry()
  assert.deepEqual(accepted.task.modelSwitch,{temporary:true,from:a})
  assert.deepEqual(accepted.task.model,b)
  assert.equal(f.calls.length,1)
})

test('M08 the original receipt must still identify the same ticket before a model continuation',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Continue',start:true,nodes:[node('x')]},f.source)
  const first=await f.send('x')
  f.complete(first.task.id)
  f.db.change(s=>{s.tasks.find(t=>t.id===first.task.id)!.ticketId='different'})
  await assert.rejects(f.invoke({action:'retry',runId:first.task.ticketId,nodeId:first.task.nodeId,attemptId:first.task.id,
    model:request,input:'only remainder'}),/回执|工单/)
  assert.equal(f.calls.length,1)
  assert.deepEqual(f.db.change(plan),[])
})

test('M09 a pending fixed assignment keeps its one-run grant and replaces stale run failure after recovery',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Pending',start:true,nodes:[node('x'),{...node('y'),sessionId:'fixed'}],
    edges:[{from:'x',to:'y',condition:'success'}]},f.source)
  const run=f.db.read().flows.runs[0]
  const first=await f.send('x')
  f.blocked.add('b')
  const nodeId=run.workflow!.nodes[1].id
  await f.invoke({action:'assign',runId:run.id,nodeId,model:{...request,switchSession:true}})
  f.complete(first.task.id)
  assert.equal(await f.send('y'),undefined)
  const prior=f.db.read().flows.runs[0].attempts.at(-1)!
  f.blocked.clear()
  await f.invoke({action:'retry',runId:run.id,nodeId,attemptId:prior.id},f.origin('retry'))
  const call=await f.send('y')
  assert.deepEqual(call.task.model,b)
  assert.deepEqual(call.task.modelSwitch,{from:a,temporary:true})
  const assigned=f.db.read().flows.runs[0].assignments![nodeId]
  assert.deepEqual(assigned.model,b)
  assert.equal(assigned.modelIssue,undefined)
  assert.equal(assigned.switchFrom,undefined)
})

function temporaryLease(f:ReturnType<typeof fixture>) {
  f.db.change(s=>s.tasks.push({id:'temporary',ticketId:'T',chatId:f.chatId,sessionId:'fixed',workspaceId:'p',kind:'dispatch',
    createdAt:1,title:'earlier',acceptedSeq:7,status:'running',model:b,
    modelSwitch:{temporary:true,from:a,original:a,phase:'submitting',selectedSeq:4}}))
  f.choices.set('fixed',b)
  f.events.push({type:'model/selection',seq:4,data:b})
}

test('M06/M10 in-flight temporary selection never becomes another workflow baseline or copy',async t=>{
  const f=fixture(t)
  temporaryLease(f)
  const selection='Use fixed for a separate calculation'
  const {workflowId}=await f.flows.author({name:'Other',start:true,nodes:[{...node('y'),sessionId:'fixed',selection}]},f.source,selection)
  f.db.change(s=>{
    const task=s.tasks.find(t=>t.id==='temporary')!
    task.modelSwitch!.restored=true
    task.status='completed'
  })
  f.choices.set('fixed',a)
  f.restart()
  await f.flows.action({type:'duplicate',workflowId,id:'copy',name:'copy'})
  await f.invoke({action:'start',workflowId:'copy'},f.origin('later'))
  const claim=f.db.change(plan).find(c=>c.workflowId==='copy')!
  await f.flows['dispatch'](claim)
  const fresh=f.calls.find(c=>c.task.id===claim.attempt.id)!
  assert.notEqual(fresh.task.sessionId,'fixed')
  assert.deepEqual(fresh.task.model,a)
})

test('M06 a later explicit native reselection outranks the recorded temporary choice',async t=>{
  const f=fixture(t)
  temporaryLease(f)
  f.events.push({type:'model/selection',seq:8,data:a},{type:'model/selection',seq:9,data:b})
  const selection='Use fixed'
  await f.flows.author({name:'Other',start:true,nodes:[{...node('y'),sessionId:'fixed',selection}]},f.source,selection)
  assert.deepEqual(f.db.read().flows.workflows[0].nodes[0].model,b)
})

test('M09 temporary ownership with missing native evidence holds only its own leaf and recovers',async t=>{
  const f=fixture(t)
  temporaryLease(f)
  f.events.length=0
  const selection='Use fixed'
  const {workflowId}=await f.flows.author({name:'Other',start:true,nodes:[{...node('y'),sessionId:'fixed',selection},node('z')]},f.source,selection)
  assert.equal(await f.send('y'),undefined)
  assert.deepEqual((await f.send('z')).task.model,a)
  assert.equal(f.db.read().flows.workflows[0].nodes[0].model,undefined)
  f.db.change(s=>{
    const task=s.tasks.find(t=>t.id==='temporary')!
    task.modelSwitch!.restored=true
    task.status='completed'
  })
  f.choices.set('fixed',a)
  f.restart()
  const run=f.db.read().flows.runs[0]
  const prior=run.attempts.find(c=>c.nodeId===run.workflow!.nodes[0].id)!
  await f.invoke({action:'retry',runId:run.id,nodeId:prior.nodeId,attemptId:prior.id})
  assert.deepEqual((await f.send('y')).task.model,a)
  assert.deepEqual(f.db.read().flows.workflows[0].nodes[0].model,a)
  f.choices.set('fixed',b)
  await f.invoke({action:'start',workflowId},f.origin('later'))
  assert.deepEqual(f.db.read().flows.workflows[0].nodes[0].model,a)
})

test('M08 an adopted dispatch resumes on the same workflow node and ticket',async t=>{
  const f=fixture(t)
  f.db.change(s=>s.tasks.push({id:'original',chatId:f.chatId,ticketId:'ticket',kind:'dispatch',title:'First',workspaceId:'p',
    sessionId:'fixed',status:'running',acceptedSeq:1,createdAt:1,originId:f.source.id,model:a}))
  await f.flows.author({name:'Join',start:true,nodes:[{...node('x'),adoptTaskId:'original'}]},f.source)
  f.complete('original',true)
  f.restart()
  const source=f.origin('second')
  const {id:runId,attempts:[{nodeId,id:attemptId}]}=f.db.read().flows.runs[0]
  await assert.rejects(dispatchTask(f.tasks,source,{continueTaskId:'original',text:'finish remainder',model:request},text),
    new RegExp('retry.*runId='+runId+'.*nodeId='+nodeId+'.*attemptId='+attemptId))
  await f.invoke({action:'retry',runId,nodeId,attemptId,input:'finish remainder',model:request},source)
  const next=await f.send('x')
  assert.equal(next.task.nodeId,nodeId)
  assert.equal(next.task.ticketId,runId)
  assert.equal(next.task.sessionId,'fixed')
  assert.equal(next.task.continues,'original')
  assert.deepEqual(next.task.model,b)
  assert.match(next.text,/finish remainder/)
  assert.doesNotMatch(next.text,/initial x/)
})

test('M09 canvas launch retains known unavailable selection for recovery without a tool header',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'Later',nodes:[node('x')]},f.source)
  const draft=f.db.read().flows.workflows[0]
  f.blocked.add('a')
  await f.flows.action({type:'start',workflowId,base:JSON.stringify(draft)})
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  f.choices.set(f.chatId,b)
  f.restart()
  const run=f.db.read().flows.runs[0], prior=run.attempts[0]
  await f.invoke({action:'retry',runId:run.id,nodeId:prior.nodeId,attemptId:prior.id})
  assert.deepEqual((await f.send('x'))?.task.model,a)
})

test('M06 a pending effort-only edit cannot borrow another task’s temporary model',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Pending',start:true,nodes:[node('x'),{...node('y'),sessionId:'fixed'}],
    edges:[{from:'x',to:'y',condition:'success'}]},f.source)
  const run=f.db.read().flows.runs[0]
  const nodeId=run.workflow!.nodes[1].id
  temporaryLease(f)
  await f.invoke({action:'assign',runId:run.id,nodeId,model:{reasoningEffort:'high',authorization:'high effort'}})
  const assignment=f.db.read().flows.runs[0].assignments![nodeId]
  assert.deepEqual(assignment.model,a)
  assert.equal(assignment.modelIssue,undefined)
  assert.equal(assignment.switchFrom,undefined)
})

test('S02 manual snapshot taken before the schedule transaction can arrive after that transaction',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'First launch',nodes:[node('x')]},f.source)
  const draft=f.db.read().flows.workflows[0]
  const base=JSON.stringify(draft)
  const scheduled=structuredClone(draft)
  scheduled.nodes[0].model=b
  f.db.change(s=>startScheduledRun(s,scheduled,directory,s.active))
  // The request was already on the wire when the plan became the first run.
  f.restart()
  await f.flows.action({type:'start',workflowId,base})
  const state=f.db.read().flows
  assert.equal(state.runs.length,2)
  assert.deepEqual(state.runs.map(r=>r.workflow?.nodes[0].model),[b,b])
  assert.equal(state.workflows[0].version,1)
  assert.deepEqual(state.workflows[0].nodes[0].model,b)
  assert.deepEqual((await f.send('x')).task.model,b)
})
test('S02 an established default cannot bypass a draft, permission or version check',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'First launch',nodes:[node('x')]},f.source)
  const draft=structuredClone(f.db.read().flows.workflows[0])
  const scheduled=structuredClone(draft)
  scheduled.nodes[0].model=b
  f.db.change(s=>startScheduledRun(s,scheduled,directory,s.active))
  for(const change of [{prompt:'different work'},{target:{kind:'existing',sessionId:'fixed'}},
    {workspaceId:'different'},{model:a},{modelRequest:{model:'a'}},{modelIssue:'previously unavailable'}]) {
    const changed=structuredClone(draft)
    Object.assign(changed.nodes[0],change)
    await assert.rejects(f.flows.action({type:'start',workflowId,base:JSON.stringify(changed)}),/草稿已更新/)
  }
  await assert.rejects(f.flows.action({type:'start',workflowId,base:'{' }),/草稿已更新/)
  const saved=f.db.read().flows.workflows[0]
  await f.flows.action({type:'edit',workflowId,workflow:{...saved,name:'New'}})
  await assert.rejects(f.flows.action({type:'start',workflowId,base:JSON.stringify(draft)}),/草稿已更新/)
  assert.equal(f.db.read().flows.runs.length,1)
})

test('S02 embedded choices and failed resolutions keep their first committed result, other nodes still launch',async t=>{
  const f=fixture(t)
  const child=await f.flows.author({name:'Source',nodes:[node('inside')]},f.source)
  const main=await f.flows.author({name:'Parent',createNew:true,nodes:[node('outside'),node('independent')]},f.origin('parent'))
  const {workflowId}=main
  await f.flows.action({type:'embed',workflowId,sourceId:child.workflowId,graphId:workflowId,nodeId:'embedded'})
  const draft=workflowVersion(f.db.read().flows,workflowId)!
  const base=JSON.stringify(draft)
  const grant=structuredClone(draft)
  grant.nodes[0].modelIssue='Model unresolved at first start'
  grant.nodes[1].model=b
  allWorkflowGraphs(grant)[1].nodes[0].model=b
  f.db.change(s=>startScheduledRun(s,grant,directory,s.active))
  await f.flows.action({type:'start',workflowId,base})
  const current=workflowVersion(f.db.read().flows,workflowId)!
  assert.equal(current.nodes[0].modelIssue,'Model unresolved at first start')
  assert.equal(current.nodes[0].model,undefined)
  assert.deepEqual(current.nodes[1].model,b)
  assert.deepEqual(allWorkflowGraphs(current)[1].nodes[0].model,b)
  assert.equal(workflowVersion(f.db.read().flows,child.workflowId)!.nodes[0].model,undefined)
  const altered=JSON.parse(base)
  allWorkflowGraphs(altered)[1].nodes[0].prompt='other requirement'
  await assert.rejects(f.flows.action({type:'start',workflowId,base:JSON.stringify(altered)}),/草稿已更新/)
  assert.equal(f.db.read().flows.runs.length,2)
})

for (const revoke of [false,true]) test('M08 continuation after revised upstream work '+(revoke ?
  'checks source access before admitting the revision' : 'transfers only the new reply'),async t=>{
  const f=fixture(t)
  const reply=(seq:number,text:string)=>({seq,type:'assistant/message',data:{message:{content:[{type:'text',text}]}}})
  const reads:string[]=[]
  Object.assign(f.tasks.catalog.ctx,{sessions:{get:(id:string)=>({readEvents:async()=>{
    reads.push(id)
    return [reply(8,id===stable.task.sessionId?'unchanged':'old figures'),reply(18,'revised figures')]
  }})}})
  await f.flows.author({name:'Report',start:true,nodes:[node('data'),node('notes'),node('report')],
    edges:['data','notes'].map(from=>({from,to:'report',condition:'success',transfer:['reply']}))},f.source)
  const first=await f.send('data')
  const stable=await f.send('notes')
  f.complete(first.task.id)
  f.complete(stable.task.id)
  const consumed=await f.send('report')
  assert.match(consumed.text,/old figures/)
  assert.match(consumed.text,/unchanged/)
  f.complete(consumed.task.id,true)
  const runId=consumed.task.ticketId
  await f.invoke({action:'retry',runId,nodeId:first.task.nodeId,attemptId:first.task.id,input:'revise'},f.origin('revise'))
  const revised=await f.send('data')
  f.db.change(s=>{
    const task=s.tasks.find(t=>t.id===revised.task.id)!
    delete task.unconfirmed
    task.status='completed'
    task.acceptedSeq=14
    task.evidence={files:[],exits:[],endSeq:19,replySeq:18,reason:'completed'}
    plan(s)
  })
  f.restart()
  await f.invoke({action:'retry',runId,nodeId:consumed.task.nodeId,attemptId:consumed.task.id,
    input:'finish with updated figures',model:request},f.origin('continue'))
  reads.length=0
  if (revoke) f.tasks.catalog.assertTarget=async target=>{
    if (target.sessionId===revised.task.sessionId) throw new Error('source access revoked')
  }
  let next=await f.send('report')
  const attempt=f.db.read().flows.runs[0].attempts.at(-1)!
  assert.ok(Object.values(attempt.handoffs!).includes(revised.task.id))
  if (revoke) {
    assert.equal(next,undefined)
    assert.deepEqual(reads,[])
    assert.match(attempt.result!.summary!,/source access revoked/)
    f.tasks.catalog.assertTarget=async()=>{}
    f.restart()
    await f.invoke({action:'retry',runId,nodeId:consumed.task.nodeId,attemptId:attempt.id},f.origin('authorized'))
    next=await f.send('report')
  }
  assert.equal(next.task.sessionId,consumed.task.sessionId)
  assert.equal(next.task.ticketId,runId)
  assert.deepEqual(next.task.model,b)
  assert.match(next.text,/revised figures/)
  assert.match(next.text,/finish with updated figures/)
  assert.doesNotMatch(next.text,/unchanged|old figures|initial report/)
  assert.deepEqual(reads,[revised.task.sessionId])
  // An unconfirmed admission cannot be repeated. A later failure after
  // acceptance must rely on the existing native input and delivery.
  const retry={action:'retry',runId,nodeId:next.task.nodeId,attemptId:next.task.id}
  await assert.rejects(f.invoke(retry,f.origin('unknown')),/回执|不可重试/)
  f.choices.set(next.task.sessionId,b)
  f.complete(next.task.id,true)
  await f.invoke(retry,f.origin('recheck'))
  const again=await f.send('report')
  assert.equal(again.task.continues,next.task.id)
  assert.doesNotMatch(again.text,/finish with updated figures|revised figures|unchanged|old figures|initial report/)
  assert.deepEqual(reads,[revised.task.sessionId])
})

async function retryLastX(f:ReturnType<typeof fixture>) {
   const run=f.db.read().flows.runs[0]
   const prior=run.attempts.at(-1)!
   await f.invoke({action:'retry',runId:run.id,nodeId:prior.nodeId,attemptId:prior.id},f.origin('recover-'+prior.number))
   return f.send('x')
}
test('M09 + M10 formerly unavailable pinned route must survive copying after successful retry',async t=>{
  const f=fixture(t)
  f.blocked.add('a')
  const {workflowId}=await f.flows.author({name:'Unavailable',start:true,nodes:[{...node('x'),sessionId:'fixed'}]},f.source)
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  f.choices.set(f.chatId,b)
  const current=await retryLastX(f)
  assert.deepEqual(current.task.model,a)
  f.complete(current.task.id)
  f.restart()
  await f.flows.action({type:'duplicate',workflowId,id:'copy',name:'copy'})
  await f.invoke({action:'start',workflowId:'copy'},f.origin('copy'))
  const sent=await f.send('x')
  assert.deepEqual(sent?.task.model,a)
  assert.notEqual(sent.task.sessionId,'fixed')
})
test('M09 initial effort alone preserves issuer during outage',async t=>{
  const f=fixture(t)
  f.blocked.add('a')
  await f.flows.author({name:'Unavailable',start:true,nodes:[{...node('x'),model:{reasoningEffort:'high',authorization:'high effort'}}]},f.source,text)
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  f.choices.set(f.chatId,b)
  f.restart()
  const current=await retryLastX(f)
  assert.deepEqual(current?.task.model,a)
})
test('M09 pending effort alone preserves original A during outage',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Pending',start:true,nodes:[node('z'),node('x')],edges:[{from:'z',to:'x',condition:'success'}]},f.source)
  const first=await f.send('z')
  const run=f.db.read().flows.runs[0]
  f.blocked.add('a')
  await control(f.tasks,f.flows,f.origin('change'),{action:'assign',runId:run.id,nodeId:run.workflow!.nodes[1].id,model:{reasoningEffort:'low',authorization:'low effort'}},undefined,'low effort')
  f.complete(first.task.id)
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  f.choices.set(f.chatId,b)
  f.restart()
  const current=await retryLastX(f)
  assert.deepEqual(current?.task.model,{...a,reasoningEffort:'low'})
})

test('concurrent manual effort-only launch must follow the original model established by first scheduled run', async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'First',nodes:[node('x')]},f.source)
  const current=f.db.read().flows.workflows[0], id=current.nodes[0].id
  const scheduled=structuredClone(current)
  scheduled.nodes[0].model=b
  const promise=f.flows.action({type:'start',workflowId,base:JSON.stringify(current),models:{[id]:{reasoningEffort:'high',authorization:'high effort'}}},undefined,f.source,text)
  f.db.change(s=>startScheduledRun(s,scheduled,directory,s.active))
  await promise
  const run=f.db.read().flows.runs[0]
  assert.deepEqual(run.workflow?.nodes[0].model,b)
  const sent=await f.send('x')
  assert.deepEqual(sent.task.model,{...b,reasoningEffort:'high'})
})

test('createNew same user RPC and arguments with JSON object key order changed should not duplicate work',async t=>{
  const f=fixture(t)
  const first=await f.flows.author({name:'One',start:true,createNew:true,nodes:[{...node('x'),model:request}]},f.source,text)
  await f.send('x')
  f.restart()
  const next=await f.flows.author({name:'One',createNew:true,start:true,nodes:[{model:{authorization:'Assign b',model:'b'},...node('x')}]},f.source,text)
  assert.ok('runId' in first && 'runId' in next)
  if (first.runId!==next.runId) await f.send('x')
  assert.equal(f.calls.length,1)
  assert.equal(first.runId,next.runId)
  const later=await f.flows.author({name:'One',start:true,createNew:true,nodes:[{...node('x'),model:request}]},f.origin('another-user-turn'),text)
  assert.ok('runId' in later && later.runId!==first.runId)
  await f.send('x')
  assert.equal(f.calls.length,2)
})

test('operation identity ignores object order but preserves input order, repetitions and field values',()=>{
  const first=operationKey([{model:'b',provider:'p'},['x','y']])
  assert.equal(operationKey([{provider:'p',model:'b'},['x','y']]),first)
  assert.notEqual(operationKey([{model:'b',provider:'p'},['y','x']]),first)
  assert.notEqual(operationKey([{model:'b',provider:'p'},['x','y','y']]),first)
  assert.notEqual(operationKey([{model:'b',provider:'q'},['x','y']]),first)
})

test('M09 a one-time effort must not adopt the later chat or persist beyond the blocked run',async t=>{
  const f=fixture(t)
  f.blocked.add('a')
  const {workflowId}=await f.flows.author({name:'Temp',start:true,nodes:[{...node('x'),
    runModel:{reasoningEffort:'low',authorization:'low effort'}}]},f.source,'low effort')
  assert.equal(await f.send('x'),undefined)
  f.choices.set(f.chatId,b)
  f.blocked.clear()
  f.restart()
  const current=await retryLastX(f)
  assert.deepEqual(current?.task.model,{...a,reasoningEffort:'low'})
  f.complete(current.task.id)
  await f.invoke({action:'start',workflowId},f.origin('next'))
  assert.deepEqual((await f.send('x')).task.model,a)
})

test('M09 fixed target effort cannot change a later manual model or fabricate consent',async t=>{
  for (const switchSession of [true,false]) {
    const f=fixture(t)
    f.blocked.add('a')
    await f.flows.author({name:'Fixed',start:true,nodes:[{...node('x'),sessionId:'fixed',
      runModel:{reasoningEffort:'low',authorization:'low effort',switchSession}}]},f.source,'low effort')
    assert.equal(await f.send('x'),undefined)
    f.choices.set('fixed',b)
    f.blocked.clear()
    f.restart()
    assert.equal(await retryLastX(f),undefined)
    assert.equal(f.calls.length,0)
    assert.deepEqual(f.choices.get('fixed'),b)
  }
})

test('M09 a recovered effort-only override on the same fixed Session stays temporary',async t=>{
  const f=fixture(t)
  f.blocked.add('a')
  await f.flows.author({name:'Fixed',start:true,nodes:[{...node('x'),sessionId:'fixed',
    runModel:{reasoningEffort:'low',authorization:'low effort',switchSession:true}}]},f.source,'low effort')
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  f.restart()
  const next=await retryLastX(f)
  assert.deepEqual(next.task.model,{...a,reasoningEffort:'low'})
  assert.deepEqual(next.task.modelSwitch,{from:a,temporary:true})
})

test('M09 effort-only change of an unresolved pending assignment keeps the explicitly requested model',async t=>{
  const f=fixture(t)
  await f.flows.author({name:'Pending',start:true,nodes:[node('z'),node('x')],
    edges:[{from:'z',to:'x',condition:'success'}]},f.source)
  const first=await f.send('z')
  const run=f.db.read().flows.runs[0]
  const edit={action:'assign',runId:run.id,nodeId:run.workflow!.nodes[1].id}
  f.blocked.add('b')
  await f.invoke({...edit,model:request},f.origin('choose'))
  await f.invoke({...edit,model:{reasoningEffort:'high',authorization:'high effort'}},f.origin('change'))
  f.complete(first.task.id)
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  f.restart()
  const next=await retryLastX(f)
  assert.deepEqual(next.task.model,{...b,reasoningEffort:'high'})
})

test('S02 and Q51 a definition-only edit cannot rewrite a scheduled run snapshot by including its runId',async t=>{
  const f=fixture(t)
  const child=await f.flows.author({name:'Other',nodes:[node('added')]},f.source)
  const {workflowId}=await f.flows.author({name:'Scheduled',createNew:true,nodes:[node('x')]},f.origin('parent'))
  const grant=structuredClone(workflowVersion(f.db.read().flows,workflowId)!)
  grant.nodes[0].model=b
  f.db.change(s=>startScheduledRun(s,grant,directory,s.active))
  const run=f.db.read().flows.runs[0]
  const embed={type:'embed' as const,workflowId,graphId:workflowId,nodeId:'child',sourceId:child.workflowId}
  await assert.rejects(f.flows.action({...embed,runId:run.id}),/运行|runId/)
  await f.flows.action(embed)
  const state=f.db.read().flows
  assert.deepEqual(state.runs[0],run)
  assert.equal(workflowVersion(state,workflowId)?.nodes.length,2)
})

test('M09 run-only effort preserves unavailable explicit formal model without borrowing the caller route',async t=>{
  const f=fixture(t)
  f.blocked.add('b')
  const {workflowId}=await f.flows.author({name:'Explicit',start:true,nodes:[{...node('x'),model:request,
    runModel:{reasoningEffort:'high',authorization:'high effort'}}]},f.source,text)
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  f.restart()
  const next=await retryLastX(f)
  assert.deepEqual(next?.task.model,{...b,reasoningEffort:'high'})
  f.complete(next.task.id)
  await f.invoke({action:'start',workflowId},f.origin('reuse'))
  assert.deepEqual((await f.send('x')).task.model,b)
})

test('M07 a fixed assignee with no user model now uses its changed selector for a temporary effort',async t=>{
  const f=fixture(t)
  const {workflowId}=await f.flows.author({name:'Pinned',start:true,nodes:[{...node('x'),sessionId:'fixed'}]},f.source)
  const first=await f.send('x')
  f.complete(first.task.id)
  f.choices.set('fixed',b)
  f.blocked.add('b')
  const nodeId=f.db.read().flows.workflows[0].nodes[0].id
  await f.invoke({action:'start',workflowId,inputs:[{nodeId,model:{reasoningEffort:'high',authorization:'high effort',switchSession:true}}]},f.origin('second'))
  assert.equal(await f.send('x'),undefined)
  f.blocked.clear()
  const next=await retryLastX(f)
  assert.deepEqual(next?.task.model,{...b,reasoningEffort:'high'})
  assert.deepEqual(next?.task.modelSwitch,{from:b,temporary:true})
})

test('M05/M06 effort edits to drafts preserve an explicit model even before its first resolution',async t=>{
  for(const missingAtFirstUse of [false,true]) {
    const f=fixture(t)
    const {workflowId}=await f.flows.author({name:'Draft',nodes:[{...node('x'),
      model:{...request,provider:'p'}}]},f.source,text)
    const original=f.db.read().flows.workflows[0]
    if (missingAtFirstUse) {
      f.blocked.add('b')
      await f.invoke({action:'start',workflowId},f.origin('first try'))
      assert.equal(await f.send('x'),undefined)
      f.blocked.clear()
      f.restart()
    }
    await f.flows.author({workflowId,name:'Only the effort changed',start:true,nodes:[
      {...node('x'),id:original.nodes[0].id,model:{reasoningEffort:'high',authorization:'high effort'}},
    ]},f.origin('edit'),text)
    const changed=f.db.read().flows.workflows[0].nodes[0]
    assert.deepEqual(changed.modelRequest,{provider:'p',model:'b',reasoningEffort:'high'})
    assert.deepEqual((await f.send('x')).task.model,{...b,reasoningEffort:'high'})
    assert.equal(workflowVersion(f.db.read().flows,workflowId,1)?.nodes[0].modelRequest?.reasoningEffort,undefined)
  }
})

for(const situation of ['ready','provider outage','no grant','manual change']) {
  test('M06 effort-only edits respect a pending fixed model and its original one-run scope during '+situation,async t=>{
    const f=fixture(t)
    await f.flows.author({name:'Pending',start:true,nodes:[node('z'),{...node('x'),sessionId:'fixed'}],
      edges:[{from:'z',to:'x',condition:'success'}]},f.source)
    const first=await f.send('z')
    const run=f.db.read().flows.runs[0]
    const edit={action:'assign',runId:run.id,nodeId:run.workflow!.nodes[1].id}
    if (situation==='provider outage') f.blocked.add('b')
    await f.invoke({...edit,model:{...request,switchSession:situation!=='no grant'}},f.origin('choose'))
    if(situation==='manual change') f.choices.set('fixed',{...a,reasoningEffort:'low'})
    f.restart()
    await f.invoke({...edit,model:{reasoningEffort:'high',authorization:'high effort'}},f.origin('change'))
    f.complete(first.task.id)
    const sent=await f.send('x')
    if(situation!=='ready') assert.equal(sent,undefined)
    if(situation==='manual change' || situation==='no grant') {
       assert.equal(f.calls.length,1)
       assert.equal(await retryLastX(f),undefined)
       return
    }
    f.blocked.clear()
    const x=sent??await retryLastX(f)
    assert.deepEqual(x.task.model,{...b,reasoningEffort:'high'})
    assert.deepEqual(x.task.modelSwitch,{from:a,temporary:true})
    assert.equal(x.task.sessionId,'fixed')
    assert.equal(x.task.ticketId,run.id)
  })
}
