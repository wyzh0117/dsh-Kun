import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Tasks } from '../src/host/tasks.js'
import type { Catalog } from '../src/host/directory.js'
import type { Task } from '../src/shared/protocol.js'

function fixture() {
  const record:Task={id:'r',kind:'workflow',sessionId:'a',workspaceId:'A',chatId:'kun',workflowId:'flow',
    title:'subject',createdAt:1,cleared:true,status:'completed',acceptedSeq:3,messageSeq:4,turn:1,
    evidence:{replySeq:8,files:[{path:'deliverable',seq:7,kind:'files'}],exits:[]},error:'private detail'}
  const state={tasks:[record],flows:{runs:[],templates:[],workflows:[{id:'flow',workspaceId:'A',nodes:[
    {workspaceId:'A',target:{kind:'subflow',workflow:{id:'inner',workspaceId:'B',nodes:[]}}}]}]}}
  const stages:string[]=[]
  const access={other:true,receiver:true,hook:(_stage:string)=>{}}
  function step(stage:string){stages.push(stage);access.hook(stage)}
  const tasks=new Tasks({
    db:{read:()=>structuredClone(state)},
    ctx:{on(){},sessions:{get:()=>null},sessionQuery:{async readSession(){
      step('read')
      return {events:[{seq:8,type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'answer'}]}}}]}
    }}},
    async list(){
      step('list')
      return {workspaces:access.other?[{id:'A'},{id:'B'}]:[{id:'A'}],
        sessions:access.receiver?[{id:'a',workspaceId:'A'}]:[]}
    },
    async assertTarget(){step('projection')},
  } as unknown as Catalog)
  tasks.reconcile=async()=>{step('reconcile')}
  return {record,state,access,stages,request:(op:'record'|'check'|'result')=>tasks.receipt(op,'r')}
}

test('cleared records and original results require the entire workflow to stay visible during target resolution', async()=>{
  for(const op of ['record','result','check'] as const){
    for(const scope of ['receiver','other'] as const){
      const {access,stages,request,record}=fixture()
      access.hook=stage=>{if(stage==='projection') access[scope]=false}
      if(op==='check') {
        const restricted=await request(op)
        assert.deepEqual(restricted,{id:'r',acceptedSeq:3,unconfirmed:undefined,status:'completed',error:'原会话已归档或不可访问。'})
      } else await assert.rejects(request(op),/不可访问/)
      assert.ok(!stages.includes('read') && !stages.includes('reconcile'))
      access.hook=()=>{}
      access[scope]=true
      if(op==='record') assert.equal((await request(op) as Task).title,record.title)
      if(op==='result') assert.deepEqual(await request(op),{text:'answer',files:record.evidence!.files})
      if(op==='check') assert.equal((await request(op) as Task).error,'private detail')
    }
  }
})

test('the latest receipt controls projected metadata and checks can follow normal task progress',async()=>{
  const {access,request,record}=fixture()
  access.hook=stage=>{if(stage==='projection') record.title='corrected'}
  assert.equal((await request('record') as Task).title,'corrected')
  access.hook=stage=>{if(stage==='projection') record.evidence!.replySeq=11}
  await assert.rejects(request('record'),/回执已变化/)
  record.status='running'
  record.evidence=undefined
  access.hook=stage=>{
    if(stage==='reconcile') {
      record.evidence={files:[],exits:[],replySeq:9}
      record.status='completed'
    }
  }
  assert.equal((await request('check') as Task).status,'completed')
  access.hook=stage=>{if(stage==='reconcile') access.other=false}
  const hidden=await request('check') as Task
  assert.match(hidden.error!,/不可访问/)
  assert.doesNotMatch(JSON.stringify(hidden),/private|corrected|deliverable/)
})

test('revocation during read and late task replacement fail closed, missing checks stay empty',async()=>{
  const {access,request,state,record}=fixture()
  access.hook=stage=>{if(stage==='read') access.other=false}
  await assert.rejects(request('result'),/不可访问/)
  access.other=true
  access.hook=stage=>{if(stage==='reconcile') record.chatId='different'}
  assert.doesNotMatch(JSON.stringify(await request('check')),/private/)
  state.tasks.length=0
  assert.equal(await request('check'),null)
  await assert.rejects(request('record'),/找不到/)
})
