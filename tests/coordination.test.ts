import { modelContext } from './model-fixture.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { dispatchTask } from '../src/host/dispatch.js'
import { control } from '../src/host/coordination.js'
import { workflowTool } from '../src/workflow/author.js'
import { notices } from '../src/client/notices.js'
import { participates } from '../src/host/participation.js'
import { taskStatus, needsAttention } from '../src/shared/protocol.js'
import { Tasks } from '../src/host/tasks.js'
import type { Catalog } from '../src/host/directory.js'
import type { Workflows } from '../src/host/workflows.js'
import { emptyWorkflow, newWorkflowNode, type WorkflowRun } from '../src/workflow/model.js'
import type { KunState, Task } from '../src/shared/protocol.js'

function deferred() {
  let resolve!:()=>void
  const promise=new Promise<void>(done=>{resolve=done})
  return {promise,resolve}
}

function fixture() {
  const origin:Task={kind:'chat',id:'o',chatId:'chat',sessionId:'chat',title:'report',status:'running',createdAt:1}
  const task:Task={kind:'workflow',id:'child',chatId:'chat',workspaceId:'w',sessionId:'s',workflowId:'g',
    nodeId:'n',title:'交付',createdAt:2,status:'running',ticketId:'r',acceptedSeq:2,messageSeq:3,turn:1}
  const graph={...emptyWorkflow('g','weekly report','w'),nodes:[{...newWorkflowNode('n',1,1,'w'),delivery:true}]}
  const run:WorkflowRun={id:'r',workflow:graph,originId:origin.id,workflowId:'g',confirmations:[],status:'running',
    attempts:[{id:'child',number:1,startedAt:'',nodeId:'n',sessionId:'s',status:'running'}]}
  const state:KunState={active:'chat',chats:[],tasks:[origin,task],history:[],events:[],flowRevision:0,
    flows:{workflows:[graph],templates:[],runs:[run]}}
  let allowed=true
  const paused=deferred()
  const changed=deferred()
  const lifecycle=new AbortController()
  const db={read:()=>structuredClone(state),revision:'first',
    wait:async(_key:string,signal:AbortSignal)=>{
      paused.resolve()
      if (signal.aborted) return
      return Promise.race([changed.promise,new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}))])
    }}
  const catalog={db,signal:lifecycle.signal,assertTarget:async()=>{},
    list:async()=>({workspaces:allowed?[{id:'w'}]:[],sessions:allowed?[{id:'s',workspaceId:'w'}]:[]}),
    ctx:{...modelContext(),on(){},sessions:{get:()=>({readEvents:async()=>[
      {seq:4,type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'原答'}]}}}
    ]})}}} as unknown as Catalog
  const tasks=new Tasks(catalog)
  const inspect=(args:Record<string,unknown>)=>control(tasks,{} as Workflows,origin,{action:'inspect',waitMs:40000,...args})
  const finish=()=>{
    task.status='completed'
    task.evidence={exits:[],files:[{kind:'files',seq:5,path:'合同 24.pdf',digest:'original',size:448}],replySeq:4,replyTurn:1}
    run.attempts[0].status='passed'
    changed.resolve()
  }
  return {origin,task,catalog,tasks,inspect,finish,run,state,waiting:paused.promise,revoke:()=>{allowed=false},lifecycle}
}

test('M09 inspect and updates never treat a reserved ID as a real Session',async()=>{
  const f=fixture()
  f.state.tasks.push({id:'blocked',chatId:'chat',kind:'dispatch',workspaceId:'w',sessionId:'reserved',
    createdAt:4,title:'未派仓库',status:'failed',noSession:true,modelBlocked:true,error:'未找到指定配置'})
  f.catalog.ctx.sessions.get=()=>{throw Error('reserved ID read')}
  const seen=await f.inspect({taskId:'blocked'}) as {sessionId?:string,detail?:string}
  assert.equal(seen.sessionId,undefined)
  assert.equal(seen.detail,'未找到指定配置')
  const query=()=>control(f.tasks,{} as Workflows,f.origin,{action:'updates',taskId:'blocked'})
  const updated=await query() as {taskId:string,total:number}
  assert.equal(updated.taskId,'blocked')
  assert.equal(updated.total,0)
  f.revoke()
  await assert.rejects(query(),/无法核实/)
})

test('wait by run or task ID collects native reply and immutable delivery without polling',async()=>{
  for(const op of [{taskId:'child'},{runId:'r'}]) {
    const f=fixture()
    const result=f.inspect(op)
    await f.waiting
    f.finish()
    const receipt=await result as any
    if ('runId' in op) assert.equal(receipt.runs[0].status,'passed')
    else assert.equal(receipt.reply,'原答')
    const file=(receipt.runs?.[0]?.deliveries?.[0]??receipt).files[0]
    assert.equal(file.href,'/kun-delivery/child/5?path='+encodeURIComponent('合同 24.pdf'))
    assert.equal(file.digest,'original')
  }
})
test('waiting cannot leak a result on revoked scope or aborted invocation',async()=>{
  for(const op of [{taskId:'child'},{runId:'r'}]) {
    const f=fixture()
    const result=f.inspect(op)
    await f.waiting
    f.revoke()
    f.finish()
    await assert.rejects(result,/不可访问/)
    const g=fixture()
    const other=g.inspect(op)
    await g.waiting
    g.lifecycle.abort()
    await assert.rejects(other,{name:'AbortError'})
  }
})
test('status lookup follows a prompt reply, while original access pins its version and owner',async()=>{
  for(const action of ['record','result','moved'] as const){
    const f=fixture()
    f.catalog.assertTarget=async()=>{
      f.finish()
      if (action==='moved') f.task.ticketId='other-ticket'
    }
    const read=f.tasks.receipt(action==='result'?'result':'record','child')
    if(action==='moved') await assert.rejects(read,/不可访问/)
    else if(action==='result') await assert.rejects(read,/回执已变化/)
    else assert.equal((await read as Task).evidence?.replySeq,4)
  }
})

test('returning prose does not imply verification, changed inputs stay pending only until superseded',()=>{
  const {task,run,state,finish}=fixture()
  finish()
  const attempt=run.attempts[0]
  attempt.result={receiptOnly:true}
  assert.equal(taskStatus(task,state),'已返回')
  delete attempt.result
  assert.equal(taskStatus(task,state),'已验证通过')
  attempt.needsRetest='pricing.js'
  assert.equal(taskStatus(task,state),'当前版本待复验')
  assert.ok(needsAttention(taskStatus(task,state)))
  assert.deepEqual(notices(state),[])
  run.attempts.push({...attempt,needsRetest:undefined,id:'retest',number:2,startedAt:'2026-12-23T11:00:00Z'})
  assert.equal(taskStatus(task,state),'历史版本已通过')
  assert.equal(notices(state)[0]?.key,'run:retest')
})

test('a paused workflow retains its adopted task, and an explicit follow-up has its own result notice',()=>{
  const {task,run,state,finish}=fixture()
  finish()
  task.kind='dispatch'
  run.status='paused'
  assert.equal(participates(state,task),true)
  run.status='running'
  assert.equal(participates(state,task),false)
  assert.deepEqual(notices(state).map(n=>n.key),['run:child'])
  state.tasks.push({...task,id:'extra',workflowId:undefined,nodeId:undefined,
    followUp:{workflowId:'g',nodeId:'n',attemptId:'child'}})
  assert.deepEqual(notices(state).map(n=>n.key),['task:extra','run:child'])
})

test('only a confirmed continuation can supersede a failed direct delivery in its Ticket',()=>{
  const {task,state,finish}=fixture()
  finish()
  state.flows.runs=[]
  Object.assign(task,{kind:'dispatch',status:'failed',workflowId:undefined,nodeId:undefined})
  const second:Task={...task,id:'next',status:'completed'}
  state.tasks.push(second)
  assert.deepEqual(notices(state),[])
  second.continues=task.id
  task.unconfirmed=true
  assert.deepEqual(notices(state),[])
  delete task.unconfirmed
  assert.deepEqual(notices(state).map(n=>n.key),['task:next'])
})

test('an invalid recipient field cannot fall back to a binding or a new Session',async()=>{
  const {origin,tasks,catalog}=fixture()
  origin.binding={sessionId:'s',workspaceId:'w'}
  let lookups=0
  const list=catalog.list.bind(catalog)
  catalog.list=async()=>{lookups++;return list()}
  for(const args of [{sessionID:'other'},{newSession:'false'},{mode:null},{external:false},
    {external:{id:'letter',authorization:'send',resend:'old'}},{materials:null}]) {
    await assert.rejects(dispatchTask(tasks,origin,{...args,text:'work'},'send'),/kun_dispatch|sessionId|newSession|mode|external|materials/)
  }
  assert.equal(lookups,0)
})

test('an empty workflow directory exposes the editor contract without saving or starting a draft',async()=>{
  const {tasks,origin,state}=fixture()
  const list=()=>control(tasks,{} as Workflows,origin,{action:'list'}) as Promise<{items:unknown[],authoring?:string}>
  const initial=structuredClone(state.flows)
  assert.equal((await list()).authoring,undefined)
  state.flows={workflows:[],runs:[],templates:[]}
  const empty=await list()
  assert.deepEqual(empty.items,[])
  assert.equal(empty.authoring,workflowTool.description)
  assert.deepEqual(state.flows,{workflows:[],runs:[],templates:[]})
  state.flows=initial
  const paged=await control(tasks,{} as Workflows,origin,{action:'list',offset:1})
  assert.ok(!('authoring' in paged))
})

test('revoking the selected project hides both the workflow and its selection from the directory',async()=>{
  const {tasks,origin,state,revoke}=fixture()
  origin.suggestedFlow='g'
  const list=()=>control(tasks,{} as Workflows,origin,{action:'list'}) as Promise<{selected?:string,total:number}>
  assert.equal((await list()).selected,'g')
  revoke()
  const hidden=await list()
  assert.equal(hidden.total,0)
  assert.equal(hidden.selected,undefined)
  assert.equal(state.flows.workflows.length,1)
  assert.equal(state.flows.runs.length,1)
})

test('control distinguishes a missing action, a mistyped node scope and a valid request',async()=>{
  const {tasks,origin,run}=fixture()
  const writes:unknown[]=[]
  const workflows={action:async(op:unknown)=>{writes.push(op);return {runs:[run]}}} as unknown as Workflows
  const act=(input:Record<string,unknown>)=>control(tasks,workflows,origin,input)
  await assert.rejects(act({list:true}),/action.*list/)
  const directory=await act({action:'list'}) as {items:{workflowId:string}[]}
  assert.deepEqual(directory.items.map(item=>item.workflowId),['g'])
  await assert.rejects(act({action:'stop',runId:'r',node:'n'}),/nodeId/)
  await assert.rejects(act({action:'stop',runId:'r',taskId:'child'}),/taskId/)
  await assert.rejects(act({action:'pause',runId:'r',nodeId:'n'}),/nodeId/)
  await assert.rejects(act({action:'start',workflowId:'g',taskId:'child'}),/taskId/)
  assert.deepEqual(writes,[])
  await act({action:'stop',runId:'r',nodeId:'n'})
  assert.deepEqual(writes,[{type:'stop-node',workflowId:'g',runId:'r',nodeId:'n'}])
})

test('only an explicit common goal or continuation joins independent direct deliveries',async()=>{
  const {origin,state,catalog}=fixture()
  state.tasks=[origin]
  state.flows.runs=[]
  const created:string[]=[]
  const custom={
    catalog:{...catalog,db:{...catalog.db,change:<T>(fn:(value:KunState)=>T)=>fn(state)},
      list:async()=>({workspaces:[{id:'w'}],sessions:['s',...created].map(id=>({id,workspaceId:'w'}))}),
      create:async(_:string,id:string)=>{created.push(id);return true}},
    contents:async()=>[],
    admit:async(task:Task)=>({...task,acceptedSeq:3,status:'accepted',unconfirmed:false}),
  } as unknown as Tasks
  const send=(text:string,extra:Record<string,string>={})=>
    dispatchTask(custom,origin,{text,title:'Review',workspaceId:'w',...extra},'')
  const [first,other,again,a,b,c]=await Promise.all([
    send('Copy',{actionId:'copy'}),send('Totals'), send('Copy',{actionId:'copy'}),
    send('Terms',{goal:'Contract'}),send('Rates',{goal:'Contract'}),send('Revision',{goal:'Other'}),
  ])
  assert.equal(first.taskId,again.taskId)
  assert.equal(first.ticketId,first.taskId)
  assert.equal(other.ticketId,other.taskId)
  assert.equal(a.ticketId,b.ticketId)
  assert.equal(new Set([first,other,a,b,c].map(r=>r.ticketId)).size,4)
  assert.equal(created.length,5)
  const follow=await send('Check dates',{continueTaskId:first.taskId,sessionId:'s'})
  assert.equal(follow.ticketId,first.ticketId)
  assert.equal(follow.sessionId,'s')
  assert.equal(created.length,5)
})

test('an earlier assignee alone does not authorize a new ticket in that Session',async()=>{
  const {origin,state,catalog,run}=fixture()
  run.originId='prior'
  const old=state.tasks.find(t=>t.id==='child')!
  old.status='completed'
  const sent:Task[]=[]
  const custom={
    catalog:{...catalog,db:{...catalog.db,change:<T>(fn:(value:KunState)=>T)=>fn(state)}},
    contents:async()=>[],
    admit:async(task:Task)=>{sent.push(task);return {...task,acceptedSeq:3,status:'accepted',unconfirmed:false}},
  } as unknown as Tasks
  const user='Use the Nordic team for the new audit.'
  const assign=(extra:Record<string,unknown>)=>dispatchTask(custom,origin,
    {workspaceId:'w',sessionId:'s',text:'Check this period',...extra},user)
  await assert.rejects(assign({}),/continueTaskId/)
  await assert.rejects(assign({selection:'Second period reviewer'}),/selection/)
  assert.equal(state.tasks.length,2)
  assert.equal(sent.length,0)
  const continuation=await assign({continueTaskId:old.id})
  assert.equal(continuation.ticketId,old.ticketId)
  const chosen=await assign({selection:'Nordic team'})
  assert.equal(chosen.ticketId,chosen.taskId)
  assert.notEqual(chosen.ticketId,old.ticketId)
  assert.equal((await assign({selection:'Nordic team'})).taskId,chosen.taskId)
  assert.equal(sent.length,2)
  assert.ok(!JSON.stringify(sent).includes('Nordic team'))
  origin.binding={sessionId:'s',workspaceId:'w'}
  const selected=await assign({text:'New bound request'})
  assert.equal(selected.ticketId,selected.taskId)
  assert.equal(sent.length,3)
})

test('a later direct assignment shares the single authorized run of the same request, not an unrelated goal',async()=>{
  for(const situation of ['single','named goal','two runs','another request','another chat','lost access','revoked after dispatch']){
    const {origin,state,catalog,run}=fixture()
    run.chatId=situation==='another chat'?'older':origin.chatId
    if(situation==='another request') run.originId='previous'
    if(situation==='two runs') state.flows.runs.push({...run,id:'another',attempts:[]})
    if(situation==='lost access' || situation==='revoked after dispatch') run.workflow!.workspaceId='archived'
    const existing=structuredClone(state.flows)
    const created:string[]=[]
    const custom={
      catalog:{...catalog,db:{...catalog.db,change:<T>(fn:(value:KunState)=>T)=>fn(state)},
        create:async(_:string,id:string)=>{created.push(id);return true}},
      contents:async()=>[],
      admit:async(task:Task)=>({...task,acceptedSeq:3,status:'accepted',unconfirmed:false}),
    } as unknown as Tasks
    const args={workspaceId:'w',text:'Prepare the copy',...(situation==='named goal'?{goal:'Separate task'}:{})}
    if(situation==='revoked after dispatch') {
      run.workflow!.workspaceId='w'
      const first=await dispatchTask(custom,origin,{...args,text:'Prior work'},'')
      assert.equal(first.ticketId,run.id)
      created.length=0
      run.workflow!.workspaceId='archived'
    }
    const delivered=await dispatchTask(custom,origin,args,'')
    assert.equal(delivered.accepted,true)
    assert.equal(delivered.ticketId,situation==='single'?run.id:delivered.taskId,situation)
    assert.deepEqual(created,[delivered.sessionId])
    assert.deepEqual(state.flows,existing)
  }
})

test('M07 a coordinator cannot grant itself consent on the same RPC after the first conflict',async()=>{
  const {origin,state,catalog}=fixture()
  state.tasks=[origin]
  state.flows.runs=[]
  const sent:Task[]=[]
  const before={provider:'p',model:'before',reasoningEffort:'high'}
  const ctx=modelContext(before)
  ctx.llm.listModels=async provider=>['before','requested'].map(id=>({id,name:id,provider}))
  ctx.llm.isModelInCatalog=async()=>true
  const custom={
    catalog:{...catalog,ctx:{...catalog.ctx,...ctx},db:{...catalog.db,change:<T>(fn:(value:KunState)=>T)=>fn(state)}},
    contents:async()=>[],
    admit:async(task:Task)=>{sent.push(task);return {...task,acceptedSeq:3,status:'accepted',unconfirmed:false}},
    reconcile:async()=>{},
  } as unknown as Tasks
  const request={model:'requested',authorization:'requested'}
  const assignment={text:'check',sessionId:'s',workspaceId:'w',model:request}
  const reply=await dispatchTask(custom,origin,assignment,'please use requested')
  assert.ok(reply.modelBlocked)
  const second={...assignment,model:{...request,switchSession:true}}
  await assert.rejects(dispatchTask(custom,origin,second,'please use requested'),/另行确认|新消息|新的用户/)
  await assert.rejects(dispatchTask(custom,origin,{...second,continueTaskId:reply.taskId},'please use requested'),/另行确认|新消息|新的用户/)
  assert.equal(sent.length,0)
  const confirm={...origin,id:'later',modelConflicts:undefined}
  state.tasks.push(confirm)
  const accepted=await dispatchTask(custom,confirm,{...second,continueTaskId:reply.taskId},'yes, change to requested')
  assert.ok(accepted.accepted)
  assert.equal(accepted.sessionId,'s')
  assert.equal(accepted.ticketId,reply.ticketId)
  assert.equal(sent.length,1)
})

test('M07/M09 unresolved direct work cannot silently change recipient or fall back to the next chat on retry',async()=>{
  const {origin,state,catalog}=fixture()
  state.tasks=[origin]
  state.flows.runs=[]
  const created:string[]=[], sent:Task[]=[]
  const A={provider:'p',model:'first',reasoningEffort:'high'}
  const ctx=modelContext(A)
  const available=new Set(['first','other'])
  ctx.llm.listModels=async provider=>[...available].map(id=>({id,name:id,provider}))
  ctx.llm.isModelInCatalog=async(_,id)=>available.has(id)
  const custom={
    catalog:{...catalog,ctx:{...catalog.ctx,...ctx},db:{...catalog.db,change:<T>(fn:(value:KunState)=>T)=>fn(state)},
      create:async(_:string,id:string)=>{created.push(id);return true}},
    contents:async()=>[],reconcile:async()=>{},
    admit:async(task:Task)=>{sent.push(task);return {...task,acceptedSeq:0,status:'accepted',unconfirmed:false}},
  } as unknown as Tasks
  const conflict=await dispatchTask(custom,origin,{text:'check',sessionId:'s',
    model:{model:'other',authorization:'other'}},'use other')
  assert.ok(conflict.modelBlocked)
  await assert.rejects(dispatchTask(custom,origin,{continueTaskId:conflict.taskId,newSession:true,text:'check'},'use other'),/另行确认|授权/)
  assert.deepEqual(created,[])
  const missing=await dispatchTask(custom,origin,{workspaceId:'w',text:'unrelated',
    model:{model:'missing',authorization:'missing'}},'use missing')
  assert.ok(missing.modelBlocked)
  const later={...origin,id:'retry',modelConflicts:undefined}
  state.tasks.push(later)
  const same=await dispatchTask(custom,later,{continueTaskId:conflict.taskId,text:'check'},'try again')
  assert.ok(same.modelBlocked)
  const retry=await dispatchTask(custom,later,{continueTaskId:missing.taskId,text:'unrelated'},'try again')
  assert.ok(retry.modelBlocked)
  assert.equal(retry.ticketId,missing.ticketId)
  assert.equal(sent.length,0)
  const final={...later,id:'retry2',modelConflicts:undefined}
  state.tasks.push(final)
  available.add('missing')
  const recovered=await dispatchTask(custom,final,{continueTaskId:retry.taskId,text:'unrelated'},'try again')
  assert.equal(recovered.model?.model,'missing')
  assert.equal(recovered.ticketId,missing.ticketId)
  assert.equal(recovered.accepted,true)
  assert.equal(created.length,1)
  assert.equal(sent.length,1)
})

test('M09 effort-only changes to a direct assignment before delivery never switch to the new caller',async()=>{
  const {origin,state,catalog}=fixture()
  state.tasks=[origin]
  state.flows.runs=[]
  const a={provider:'p',model:'first',reasoningEffort:'high'}
  const active={...a}
  const ctx=modelContext(active)
  const available=new Set(['second'])
  const delivered:Task[]=[]
  ctx.llm.listModels=async provider=>[...available].map(id=>({id,name:id,provider}))
  ctx.llm.isModelInCatalog=async(_,id)=>available.has(id)
  const custom={
    catalog:{...catalog,ctx:{...catalog.ctx,...ctx},db:{...catalog.db,change:<T>(fn:(value:KunState)=>T)=>fn(state)},
      create:async()=>true},
    contents:async()=>[],reconcile:async()=>{},
    admit:async(task:Task)=>{delivered.push(task);return {...task,acceptedSeq:0,status:'accepted',unconfirmed:false}},
  } as unknown as Tasks
  const inherited=await dispatchTask(custom,origin,{workspaceId:'w',text:'x'},'x')
  const named=await dispatchTask(custom,origin,{workspaceId:'w',text:'y',
    model:{model:'absent',provider:'p',authorization:'absent'}},'use absent')
  assert.ok(inherited.modelBlocked && named.modelBlocked)
  active.model='second'
  const edit={...origin,id:'adjust'}
  state.tasks.push(edit)
  for(const [old,expected] of [[inherited,'first'],[named,'absent']] as const) {
    const text='check '+expected
    const changed=await dispatchTask(custom,edit,{continueTaskId:old.taskId,text,
      model:{reasoningEffort:'low',authorization:'low'}},'use low only')
    assert.ok(changed.modelBlocked)
    assert.equal(changed.ticketId,old.ticketId)
    assert.equal(changed.accepted,false)
    available.add(expected)
    const retry={...origin,id:'retry-'+expected}
    state.tasks.push(retry)
    const next=await dispatchTask(custom,retry,{continueTaskId:changed.taskId,text},'retry')
    assert.deepEqual(next.model,{provider:'p',model:expected,reasoningEffort:'low'})
    assert.equal(next.ticketId,old.ticketId)
    assert.equal(next.accepted,true)
  }
  assert.deepEqual(delivered.map(t=>t.model?.model),['first','absent'])
})
