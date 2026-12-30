import assert from 'node:assert/strict'
import { test } from 'node:test'
import { realpathSync } from 'node:fs'
import type { Tasks } from '../src/host/tasks.js'
import { Workflows, plan } from '../src/host/workflows.js'
import { emptyWorkflow, newWorkflowEdge, newWorkflowNode, type WorkflowRun } from '../src/workflow/model.js'
import type { KunState } from '../src/shared/protocol.js'

const leaf = (id:string) => ({...newWorkflowNode(id,0,0,id.toUpperCase()),title:id,prompt:'note',
  target:{kind:'existing' as const,sessionId:id}})

function fixture(phase:string, target:'auto'|'new'='auto') {
  const run:WorkflowRun={workflowId:'w',attempts:[],status:'running',confirmations:[]}
  const root={...emptyWorkflow('w','flow','A'),nodes:[
    {...leaf('a'),target:{kind:target}},
    {...leaf('sub'),workspaceId:'A',target:{kind:'subflow' as const,workflow:{...emptyWorkflow('subflow','nested','A'),nodes:[leaf('c')]}}},
  ]}
  const state:KunState={active:'chat',chats:[],tasks:[],flows:{workflows:[root],runs:[run],templates:[]},history:[],events:[],flowRevision:0}
  let ordinary=true, related=phase!=='hidden'
  const trace={streams:0,creates:0,admissions:0}
  const sessions=[{id:'a',workspaceId:'A',title:'old',running:false}]
  const signal=new AbortController().signal
  const catalog={
    db:{read:()=>structuredClone(state),change:(f:(s:KunState)=>unknown)=>f(state)},signal,
    list:async()=>({workspaces:[{id:'A',name:'example'},...related?[{id:'C'}]:[]],sessions:ordinary?sessions:[]}),
    ensureChat:async()=>{},accessible:async()=>{if(phase==='switch')state.active='other';return true},
    currentWorkspace:(id:string)=>id==='A'||related,
    assertTarget:async()=>{},owner:()=>undefined,
    async create(_:string,id:string,_title:string,ready:()=>boolean){
      if(phase==='creating') related=false
      if(!ready()) return false
      trace.creates++
      sessions.push({id,workspaceId:'A',title:'new',running:false})
      return true
    },
    ctx:{agents:{get:()=>({id:'chat'})}},
  }
  const flows=new Workflows({catalog,admit:async()=>{trace.admissions++;return false}} as unknown as Tasks)
  return {trace,run,
    dispatch:()=>flows['dispatch'](plan(state).find(c=>c.node.id==='a')!)}
}

test('a new automatic assignment never borrows historic sessions or calls a selection model',async()=>{
  const {trace,dispatch,run}=fixture('normal')
  await dispatch()
  assert.deepEqual(trace,{streams:0,creates:1,admissions:1})
  assert.notEqual(run.attempts[0].sessionId,'a')
  assert.equal(run.attempts[0].createSession,true)
})

test('explicit and automatic new sessions require nested grants up to the creation callback',async()=>{
  for(const target of ['new','auto'] as const) for(const phase of ['hidden','creating','choose-new']){
    const {trace,dispatch}=fixture(phase,target)
    await dispatch()
    assert.equal(trace.creates,phase==='choose-new'?1:0,target+phase)
    assert.equal(trace.admissions,trace.creates)
  }
})

test('loss of a third workspace before or during a file transfer prevents receipt creation',async()=>{
  for(const phase of ['normal','hidden','eof']){
    let visible=phase!=='hidden', receipts=0
    const path='host-workflow-permissions.test.ts'
    const projects=['A','B','C'].map(id=>({id,path:realpathSync(id==='A'?'tests':id==='B'?'src':'src/host')}))
    const graph={...emptyWorkflow('w','flow','A'),nodes:['a','b','c'].map(leaf),
      edges:[{...newWorkflowEdge('edge','a','b'),transfer:['files' as const]}]}
    const run:WorkflowRun={workflowId:'w',status:'running',confirmations:[],attempts:[
      {id:'t',nodeId:'a',sessionId:'a',number:1,startedAt:'',status:'passed',
        result:{summary:'file',references:[{kind:'files',reference:'t#0',label:path}]}},
      {id:'z',nodeId:'b',number:1,startedAt:'',status:'claimed',sessionId:'b',handoffs:{edge:'t'}},
    ]}
    const state:KunState={active:'k',chats:[],history:[],events:[],flowRevision:0,
      tasks:[{id:'t',chatId:'k',title:'file',kind:'workflow',workflowId:'w',sessionId:'a',workspaceId:'A',nodeId:'a',
        createdAt:1,status:'completed',evidence:{files:[{seq:1,kind:'files',path}],exits:[]}}],
      flows:{runs:[run],workflows:[graph],templates:[]}}
    const events=[{type:'deliverables/presented',seq:1,time:Date.now(),data:{turn:1,files:[{path}]}}]
    const catalog={
      signal:new AbortController().signal,db:{read:()=>structuredClone(state),change:(f:(s:KunState)=>unknown)=>f(state)},
      list:async()=>({workspaces:visible?projects:projects.slice(0,2),sessions:['a','b'].map(id=>({id,workspaceId:id.toUpperCase()}))}),
      owner:(id:string)=>projects.find(p=>p.id===id.toUpperCase()),currentWorkspace:(id:string)=>id!=='C'||visible,
      accessible:async()=>true,assertTarget:async()=>{},
      ctx:{agents:{get(){}},sessions:{get:()=>({readEvents:async()=>events})},
        fileUploads:{async uploadStream({data}:{data:AsyncIterable<Uint8Array>}){
          for await(const chunk of data) if(chunk.length && phase==='eof') visible=false
          receipts++
          return {receiptId:'receipt'}
        }}},
    }
    const flows=new Workflows({catalog,admit:async()=>false} as unknown as Tasks)
    await flows['dispatch']({workflowId:'w',graph,node:graph.nodes[1],attempt:run.attempts[1]})
    assert.equal(receipts,phase==='normal'?1:0,phase)
    if(phase!=='normal') assert.equal(run.attempts[1].status,'blocked')
  }
})
