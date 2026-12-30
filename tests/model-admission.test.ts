import test from 'node:test'
import assert from 'node:assert/strict'
import { Catalog } from '../src/host/directory.js'
import { Tasks } from '../src/host/tasks.js'
import { prepareModelAdmission, restoreSelections } from '../src/host/model-admission.js'
import { resolveModel, verifyModel } from '../src/host/models.js'
import { modelRequest, type ModelRoute } from '../src/shared/models.js'
import type { Task } from '../src/shared/protocol.js'
import { modelContext } from './model-fixture.js'

const A={provider:'p',model:'A',reasoningEffort:'max'}
const B={provider:'p',model:'B',reasoningEffort:'low'}
const C={provider:'q',model:'B',reasoningEffort:'high'}
const workspaceId='w',sessionId='s'
const work=(overrides:Partial<Task>={}):Task=>({
  id:'assignment',kind:'dispatch',sessionId,workspaceId,chatId:'k',title:'assignment',createdAt:1,status:'sending',model:B,
  ...overrides,
})
function fixture(initial:ModelRoute,rows:Task[]=[]){
  const cwd=process.cwd()
  let current:ModelRoute={...initial},owner=workspaceId
  const events:{seq:number,time?:number,type:string,data:unknown}[]=[]
  const session={seq:12,header:{cwd},readEvents:async()=>structuredClone(events)}
  const calls:ModelRoute[]=[]
  const select=(value:ModelRoute)=>{
    current=value
    events.push({seq:session.seq++,type:'model/selection',data:value})
  }
  const agent={session,status:'idle',inbox:{nextStep:[] as string[],nextTurn:[] as string[]},
    model:{current:()=>current,select:(value:ModelRoute)=>{select(value);calls.push(value)}},
    runMaintenance:async <T>(job:(signal:AbortSignal)=>Promise<T>)=>job(new AbortController().signal)}
  const llm={...modelContext(A).llm,
    isModelInCatalog:async(p:string,m:string)=>[A,B,C].some(route=>route.provider===p && route.model===m),
    listProviders:()=>[{id:'p',name:'Primary'},{id:'q',name:'Backup'}],
    listModels:async(p:string)=>[A,B,C].filter(route=>route.provider===p).map(route=>({
      id:route.model,name:'Name '+route.model,provider:p})),
    resolveCallConfig:async(input:ModelRoute)=>({...input,reasoningEffort:['low','max','high'].includes(input.reasoningEffort??'')?input.reasoningEffort:'high'}),
  }
  const state={tasks:rows}
  const catalog={db:{read:()=>structuredClone(state),change:<T>(fn:(s:typeof state)=>T)=>fn(state)},
    ctx:{llm,agents:{get:()=>agent},workspaceRegistry:{get:()=>({id:workspaceId})},
      sessionController:{create:async()=>({sessionId}),rename:async()=>{}},
      sessions:{get:()=>session,flush:async()=>true}},
    signal:new AbortController().signal,accessible:async()=>true,
    owner:()=>({id:owner}),assertTarget:async()=>{},currentWorkspace:()=>({id:workspaceId,path:cwd}),
  } as unknown as Catalog
  return {catalog,events,session,calls,agent,select,move:()=>{owner='moved'},llm}
}

test('M02/M04 exact name, provider, target default, effort only, ambiguity and no adapter fallback', async()=>{
  const {catalog,llm}=fixture(A)
  assert.deepEqual(await resolveModel(catalog,{provider:'Backup',model:'name B'},A),C)
  assert.deepEqual(await resolveModel(catalog,{model:'A'}),{...A,reasoningEffort:'high'})
  assert.deepEqual(await resolveModel(catalog,{reasoningEffort:'low'},A),{...A,reasoningEffort:'low'})
  await assert.rejects(resolveModel(catalog,{model:'B'},A),/p\/B.*q\/B/)
  await assert.rejects(resolveModel(catalog,{model:'missing'},A),/未找到/)
  await assert.rejects(resolveModel(catalog,{model:'A',provider:'missing'}),/提供方不可用/)
  await assert.rejects(resolveModel(catalog,{reasoningEffort:'invalid'},A),/档位未生效/)
  await assert.rejects(resolveModel(catalog,{reasoningEffort:'max'}),/原来的模型/)
  llm.resolveCallConfig=async()=>C
  await assert.rejects(verifyModel(catalog,A),/未生效/)
  llm.listModels=async()=>{throw new Error('untrusted transport detail')}
  await assert.rejects(resolveModel(catalog,{model:'A'}),/^Error: 无法核实提供方/)
  assert.throws(()=>modelRequest({model:'B',authorization:'attachment'},'A'),/authorization/)
  assert.throws(()=>modelRequest({model:'B',switchSession:'yes',authorization:'B'},'B'),/switchSession/)
  assert.throws(()=>modelRequest({model:'A',authorization:'A',rating:1},'A'),/model/)
})

test('M01 creation never overwrites a manual selection or changes a moved Session during model validation',async()=>{
  for(const scenario of ['manual','away-and-back','moved','valid']){
    const f=fixture(A)
    f.llm.resolveCallConfig=async()=>{
      if (scenario.startsWith('manual') || scenario==='away-and-back') f.select(C)
      if (scenario==='away-and-back') f.select(A)
      if (scenario==='moved') f.move()
      return B
    }
    const creating=Catalog.prototype.create.call(f.catalog,workspaceId,sessionId,'title',()=>true,{model:B})
    if (scenario==='valid') {
      assert.equal(await creating,true)
      assert.deepEqual(f.calls,[B])
    } else {
      await assert.rejects(creating,/变化|改变|选择|归属/)
      assert.deepEqual(f.calls,[])
    }
  }
})

test('M08 an unrelated assignment cannot borrow another ticket’s temporary selection while running or awaiting restoration',async()=>{
  for (const status of ['running','completed','unknown'] as const) {
    const temporary=work({id:'temp',ticketId:'first',acceptedSeq:3,status,
      unconfirmed:status==='unknown'?true:undefined,modelSwitch:{from:A,temporary:true,original:A,phase:'submitting',selectedSeq:12}})
    const other=work({ticketId:'second'})
    const f=fixture(B,[temporary,other])
    const admission=await prepareModelAdmission(f.catalog,other)
    let sent=false
    await assert.rejects(async()=>admission!.run(async()=>{sent=true}),/临时|恢复/)
    assert.equal(sent,false)
    const another=work({sessionId:'independent'})
    const independent=await prepareModelAdmission(f.catalog,another)
    assert.equal(await independent!.run(async()=>true),true)
    temporary.status='completed'
    delete temporary.unconfirmed
    temporary.modelSwitch!.retained='manual'
    assert.equal(await admission!.run(async()=>true),true)
  }
})

test('M08 guard rechecks selection, idle queue, prior receipt, and safe restoration preserves later choices',async()=>{
  for (const after of ['normal','reselected','activity','busy','changed','changedBack','unknown','queue']){
    const prior=work({id:'prior',ticketId:'ticket',status:'completed',acceptedSeq:0})
    const next=work({ticketId:'ticket',continues:'prior',modelSwitch:{from:A,temporary:true}})
    const f=fixture(A,[prior,next])
    const admission=await prepareModelAdmission(f.catalog,next)
    if (after==='busy') f.agent.status='running'
    if (after==='changed') f.select(C)
    if (after==='changedBack') { f.select(C);f.select(A) }
    if (after==='unknown') prior.unconfirmed=true
    if (after==='queue') f.agent.inbox.nextTurn.push('other')
    if (['busy','changed','changedBack','unknown','queue'].includes(after)) {
      assert.throws(()=>admission!.guard(),/改变|等待|回执/)
      assert.equal(f.calls.length,0)
      continue
    }
    await admission!.run(async()=>admission!.select())
    assert.equal(next.modelSwitch?.phase,'submitting')
    assert.equal(next.modelSwitch?.selectedSeq,12)
    assert.deepEqual(f.calls,[B])
    next.status='completed'
    next.acceptedSeq=0
    if (after==='reselected') { f.select(C);f.select(B) }
    if (after==='activity') f.events.push({seq:f.session.seq++,type:'turn/start',data:{turn:5}})
    await restoreSelections(f.catalog,sessionId)
    await restoreSelections(f.catalog,sessionId)
    if (after==='normal') {
      assert.deepEqual(f.calls,[B,A])
      assert.equal(next.modelSwitch?.restored,true)
    } else {
      assert.deepEqual(f.calls,[B])
      assert.ok(next.modelSwitch?.retained)
    }
  }
})

function delivery(phase:'selecting'|'selected'|'submitting'|undefined,status:'lost'|'unacknowledged'|'rejected'='lost') {
  const prior=work({id:'prior',ticketId:'original',status:'completed',acceptedSeq:0,model:A})
  const next=work({id:'next',ticketId:'original',continues:prior.id,unconfirmed:true,
    modelSwitch:{from:A,...(phase && {original:A,selectedSeq:12,phase})}})
  const f=fixture(A,[prior,next])
  const {catalog,events,session,select}=f
  if (phase) select(B)
  let prompts=0
  const read=catalog.db.read
  catalog.db.read=()=>({...read(),active:'k',chats:[],flows:{workflows:[],runs:[],templates:[]}})
  Object.assign(catalog,{list:async()=>({workspaces:[{id:workspaceId}],sessions:[{id:sessionId,workspaceId}]})})
  const record=(requestId:string,actual=B)=>{
    const push=(type:string,data:unknown)=>events.push({seq:session.seq++,time:Date.now(),type,data})
    push('turn/start',{turn:5})
    push('user/message',{id:'message',source:{kind:'user',rpcId:requestId},content:[{type:'text',text:'continue'}]})
    push('request/header',{header:{config:actual}})
    push('assistant/message',{turn:5,message:{source:actual,content:[{type:'text',text:'done'}]}})
    push('turn/end',{turn:5,reason:{kind:'completed'}})
  }
  Object.assign(catalog.ctx,{on:()=>{},sessionController:{prompt:async({requestId}:{requestId:string})=>{
    prompts++
    if (status==='lost') record(requestId)
    if (status==='rejected') throw Object.assign(new Error('busy'),{code:'session/agent-busy'})
    throw new Error('transport disconnected')
  }}})
  const tasks=new Tasks(catalog)
  return {...f,tasks,next,prior,record,count:()=>prompts}
}

test('M08 a native receipt outranks lost responses after switching, without a second execution',async()=>{
  const f=delivery(undefined)
  const result=await f.tasks.admit(f.next,[{type:'text',text:'continue'}])
  assert.equal(result?.status,'completed')
  assert.equal(result?.ticketId,'original')
  assert.equal(result?.messageSeq,14)
  assert.equal(result?.evidence?.replySeq,16)
  assert.deepEqual(result?.modelCalls?.map(c=>c.route),[B])
  await f.tasks.reconcile(sessionId,true)
  assert.deepEqual(f.calls,[B])
  assert.equal(f.count(),1)
})

test('M08 a definitive rejection rolls selection back, uncertain submission stays pinned until its original receipt arrives',async()=>{
  for(const mode of ['rejected','unacknowledged'] as const) {
    const f=delivery(undefined,mode)
    const result=await f.tasks.admit(f.next,[{type:'text',text:'continue'}])
    if (mode==='rejected') {
      assert.equal(result?.status,'failed')
      assert.equal(result?.modelSwitch?.restored,true)
      assert.deepEqual(f.calls,[B,A])
    } else {
      assert.equal(result?.status,'unknown')
      assert.ok(result.unconfirmed)
      assert.deepEqual(f.calls,[B])
      f.record(f.next.id)
      await f.tasks.reconcile(sessionId,true)
      assert.equal(f.next.status,'completed')
      assert.equal(f.next.unconfirmed,undefined)
      assert.equal(f.next.evidence?.replySeq,16)
    }
    assert.equal(f.count(),1)
  }
})

test('M08 cold recovery distinguishes pre-submit selection from a potentially committed prompt',async()=>{
  for (const phase of ['selecting','selected','submitting'] as const) {
    const f=delivery(phase)
    await f.tasks.reconcile(sessionId,true)
    if (phase==='submitting') {
      assert.equal(f.next.status,'unknown')
      assert.equal(f.next.unconfirmed,true)
      assert.deepEqual(f.calls,[])
      f.record(f.next.id,A)
      await f.tasks.reconcile(sessionId,true)
      assert.equal(f.next.modelMismatch,true)
      assert.deepEqual(f.next.modelCalls?.map(c=>c.route),[A])
    } else {
      assert.equal(f.next.status,'failed')
      assert.equal(f.next.modelSwitch?.restored,true)
      assert.deepEqual(f.calls,[A])
      assert.equal(f.next.unconfirmed,undefined)
    }
    assert.equal(f.count(),0)
  }
})
