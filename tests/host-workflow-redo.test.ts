import {modelContext} from './model-fixture.js'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import type {SessionEvent} from '@deepseek-ai/dsh-session'
import {control} from '../src/host/coordination.js'
import {currentDigest} from '../src/host/materials.js'
import {reconcileTask} from '../src/host/history.js'
import {plan, settlement, Workflows} from '../src/host/workflows.js'
import {workflowAccess} from '../src/host/workflow-access.js'
import type {Tasks} from '../src/host/tasks.js'
import type {Directory, Evidence, KunState, Task} from '../src/shared/protocol.js'
import {latestAttempt, workflowOutcome, type WorkflowDefinition} from '../src/workflow/model.js'

function harness(root='.',messaging=false) {
  const project={id:'w',name:'Work',path:realpathSync(root),cwd:realpathSync(root)}
  const directory:Directory={workspaces:[project],sessions:[]}
  const chat:Task={id:'source',chatId:'chat',sessionId:'chat',title:'Request',createdAt:0,kind:'chat',status:'running'}
  const state:KunState={active:'chat',chats:[{id:'chat',title:'Chat',createdAt:0}],history:[],tasks:[chat],
    flows:{runs:[],workflows:[],templates:[]},flowRevision:0,events:[]}
  const db={read:()=>structuredClone(state),change:<T>(fn:(s:KunState)=>T)=>{
    const next=structuredClone(state)
    const value=fn(next)
    Object.assign(state,next)
    return value
  }}
  const messages=new Map<string,string>()
  const prompts:{task:Task;text:string}[]=[]
  const stops:string[]=[]
  const add=(id:string)=>directory.sessions.push({id,title:id,workspaceId:'w',updatedAt:0,blank:false,live:true,running:false})
  const flows=new Workflows({
    catalog:{signal:new AbortController().signal,db,list:async()=>directory,
      assertTarget:async()=>{},accessible:async()=>true,currentWorkspace:()=>project,
      owner:(id:string)=>directory.sessions.find(s=>s.id===id) && project,
      async create(_:string,id:string,__ :string,ready:()=>boolean){ if(!ready()) return false; add(id);return true },
      ctx:{...modelContext(),tools:{get:()=>undefined,getRegistration:(name:string)=>messaging && name==='session_send_message' ? {} : undefined},sessions:{get:(id:string)=>({readEvents:async()=>[{type:'assistant/message',seq:6,
        data:{turn:1,message:{content:[{type:'text',text:messages.get(id)}]}}}]})}}},
    async stop(id:string){stops.push(id)},
    async admit(task:Task,content:{text?:string}[],_:unknown,__:unknown,commit:()=>boolean) {
      if (!commit()) return
      prompts.push({task,text:content.map(p=>p.text).join(' ')})
      return task
    },
  } as unknown as Tasks)
  flows.wake=()=>{}
  const dispatch=async (title:string)=>{
    const claim=db.change(plan).find(c=>c.node.title===title)
    assert.ok(claim,'expected a claim for '+title)
    const n=prompts.length
    await flows['dispatch'](claim)
    assert.equal(prompts.length,n+1,'expected one prompt to '+title)
    return prompts[n]
  }
  const complete=(id:string,evidence:Partial<Evidence>={},body='done')=>{
    const task=state.tasks.find(t=>t.id===id)!
    delete task.unconfirmed
    task.status='completed'
    task.acceptedSeq=2
    task.turn=1
    task.evidence={endSeq:7,replySeq:6,reason:'completed',files:[],exits:[],...evidence}
    messages.set(task.sessionId,body)
    return task
  }
  return {directory,state,db,flows,chat,prompts,stops,add,dispatch,complete}
}

const n=(id:string)=>({id,title:id,prompt:'Work on '+id})
const edge=(from:string,to:string,condition='success',transfer:string[]=[])=>({from,to,condition,transfer})
const chain={name:'Chain',nodes:[n('a'),n('b')],edges:[edge('a','b')],start:true}

test('controlled receipts route an actual nonzero check, repair and identical successful retest to one verifier',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'kun-check-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const {state,flows,chat,dispatch,complete,db}=harness(root)
  const path=join(root,'price.txt')
  const command='node verify.cjs'
  writeFileSync(path,'11')
  writeFileSync(join(root,'verify.cjs'),"const price=Number(require('node:fs').readFileSync('price.txt'));if(price!==12){console.error('expected 12, got '+price);process.exit(4)}")
  await flows.author({name:'Price',start:true,nodes:[
    {...n('check'),expect:'test',testCommand:command,testFiles:['price.txt'],
      rework:{repairNodeId:'fix',maxRounds:2,retryTransfer:['reply']}},
    {...n('fix'),writeFiles:['price.txt']},n('ship')],edges:[edge('check','ship')]},chat)
  const verify=async()=>{
    const {task,text}=await dispatch('check')
    assert.ok(text.includes(command))
    assert.doesNotMatch(text,/JSON/)
    const result=spawnSync(process.execPath,['verify.cjs'],{cwd:root,encoding:'utf8'})
    assert.equal(result.error,undefined)
    const session=state.tasks.find(t=>t.id===task.id)!
    const callId=task.id+'-shell'
    const turn=1,step=1
    const events=[
      {seq:1,type:'turn/start',data:{turn}},
      {seq:2,type:'user/message',data:{source:{kind:'user',rpcId:task.id},content:[]}},
      {seq:3,type:'tool/call',data:{turn,step,name:'bash',callId,arguments:JSON.stringify({command})}},
      {seq:4,type:'tool/result',surfaceOp:'append',sourceEventSeqs:[3],data:{turn,step,message:{toolCallId:callId}}},
      {seq:5,type:'turn/end',time:Date.now(),data:{turn,reason:{kind:'completed'}}},
    ] as SessionEvent[]
    delete session.unconfirmed
    const exit={seq:4,callId,command,cwd:root,code:result.status!,output:result.stderr}
    const resolved=reconcileTask({...session,evidence:{files:[],exits:[exit]}},events)
    resolved.evidence!.testFiles=[{path:'price.txt',digest:await currentDigest(root,'price.txt')}]
    Object.assign(session,resolved)
    assert.equal(resolved.evidence?.exits[0].code,result.status)
    return {session,status:result.status,text,digest:resolved.evidence!.testFiles[0].digest}
  }
  const first=await verify()
  assert.equal(first.status,4)
  const fix=await dispatch('fix')
  assert.match(fix.text,/expected 12, got 11/)
  assert.ok(fix.text.includes(command))
  writeFileSync(path,'12')
  complete(fix.task.id,{},'Updated price to 12.')
  const second=await verify()
  assert.equal(second.status,0)
  assert.match(second.text,/Updated price to 12/)
  assert.equal(first.session.sessionId,second.session.sessionId)
  assert.notEqual(first.digest,second.digest)
  assert.notEqual(first.session.id,second.session.id)
  assert.equal(first.session.ticketId,second.session.ticketId)
  writeFileSync(join(root,'notes.txt'),'irrelevant')
  complete((await dispatch('ship')).task.id)
  assert.deepEqual(db.change(plan),[])
  const run=state.flows.runs[0]
  assert.equal(workflowOutcome(run.workflow!,run),'passed')
  assert.deepEqual(run.attempts.map(a=>a.status),['failed','passed','passed','passed'])
})

test('an earlier assignee cannot become a pinned workflow recipient by history alone',async()=>{
  const {flows,state,chat,add,dispatch,prompts}=harness()
  add('worker')
  state.tasks.push({id:'original',chatId:chat.chatId,ticketId:'ticket',kind:'dispatch',title:'First',workspaceId:'w',
    sessionId:'worker',status:'completed',acceptedSeq:1,createdAt:1,originId:'prior'})
  const request='Please keep the checking group assigned to this workflow.'
  const args=(selection?:string)=>({name:'Audit',start:true,nodes:[{...n('review'),sessionId:'worker',
    ...(selection===undefined?{}:{selection})}]})
  await assert.rejects(flows.author(args(),chat,request),/selection/)
  await assert.rejects(flows.author(args('someone else'),chat,request),/selection/)
  assert.equal(state.flows.runs.length,0)
  assert.equal(state.flows.workflows.length,0)
  assert.equal(prompts.length,0)
  const ok=await flows.author(args('checking group'),chat,request)
  assert.equal(ok.status,'started')
  assert.equal((await dispatch('review')).task.sessionId,'worker')
  assert.ok(!JSON.stringify(state.flows).includes('checking group'))
})

test('draft creates no sessions, optional autonomous start reuses an accepted direct dispatch exactly once',async()=>{
  const {flows,state,chat,directory,add,dispatch,db,prompts,complete}=harness()
  const proposal=await flows.author({...chain,start:false},chat)
  assert.equal(proposal.status,'draft')
  assert.equal(directory.sessions.length,0)
  assert.equal(state.flows.runs.length,0)
  add('worker')
  state.tasks.push({id:'original',chatId:chat.chatId,ticketId:'ticket',kind:'dispatch',title:'First',workspaceId:'w',
    sessionId:'worker',status:'running',acceptedSeq:1,createdAt:1,originId:chat.id})
  const input={...chain,nodes:[{...n('a'),adoptTaskId:'original'},n('b')]}
  const started=await flows.author(input,chat)
  assert.ok('next' in started && started.next?.includes('waitMs:60000'))
  await flows.author(input,chat)
  assert.equal(state.flows.runs.length,1)
  assert.equal(state.flows.runs[0].id,'ticket')
  assert.deepEqual(db.change(plan),[])
  complete('original')
  const receiver=await dispatch('b')
  assert.equal(prompts.length,1)
  assert.equal(receiver.task.ticketId,'ticket')
  assert.equal(receiver.task.originId,chat.id)
  assert.notEqual(receiver.task.sessionId,'worker')
})

test('execution stops are persisted before withdrawal and late evidence never releases finish',async()=>{
  const {flows,state,chat,dispatch,stops,complete,db}=harness()
  const {workflowId}=await flows.author({...chain,nodes:[...chain.nodes,n('other')],edges:[edge('a','b','finish')]},chat)
  const a=await dispatch('a')
  await flows.action({type:'pause',workflowId})
  assert.deepEqual(db.change(plan),[])
  await flows.action({type:'stop-node',workflowId,nodeId:a.task.nodeId!})
  assert.deepEqual(stops,[a.task.id])
  complete(a.task.id)
  await flows.action({type:'resume',workflowId})
  const other=await dispatch('other')
  const stopped=state.flows.runs[0].attempts.find(t=>t.id===a.task.id)!
  assert.equal(stopped.status,'cancelled')
  assert.equal(stopped.result?.references?.[0].reference,a.task.id)
  await flows.action({type:'stop',workflowId})
  assert.equal(stops.at(-1),other.task.id)
  complete(other.task.id)
  assert.deepEqual(db.change(plan),[])
  assert.equal(state.flows.runs[0].status,'stopped')
})

test('changed test inputs block only the branch gated by that test and keep the original outcome',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'kun-versions-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const {flows,state,db,chat,dispatch,complete}=harness(root)
  const path=join(root,'input.txt')
  writeFileSync(path,'old')
  await flows.author({...chain,nodes:[{...n('a'),expect:'test',testCommand:'check',testFiles:['input.txt']},n('b'),n('other')]},chat)
  const {task}=await dispatch('a')
  complete(task.id,{testFiles:[{path:'input.txt',digest:await currentDigest(root,'input.txt')}],
    exits:[{seq:3,callId:'call',cwd:root,code:0,command:'check'}]})
  writeFileSync(path,'new')
  const claim=db.change(plan).find(c=>c.node.title==='b')!
  await flows['dispatch'](claim)
  const run=state.flows.runs[0]
  assert.equal(latestAttempt(run,task.nodeId!)?.status,'passed')
  assert.equal(latestAttempt(run,task.nodeId!)?.needsRetest,'input.txt')
  assert.equal(workflowOutcome(run.workflow!,run),'attention')
  assert.deepEqual(db.change(plan).map(c=>c.node.title),['other'])
})

test('waiting recipients use a revised answer and completed work remains archived after deletion',async()=>{
  const {flows,state,chat,db,dispatch,complete,directory}=harness()
  const {workflowId}=await flows.author({...chain,edges:[edge('a','b','success',['reply'])]},chat)
  const {task}=await dispatch('a')
  complete(task.id,{},'budget 100')
  await flows.action({type:'pause',workflowId})
  db.change(plan)
  state.tasks.find(t=>t.id===task.id)!.impact='pending'
  await flows.action({type:'resume',workflowId})
  assert.deepEqual(db.change(plan),[])
  const refreshed=complete(task.id,{},'budget 120')
  delete refreshed.impact
  const next=await dispatch('b')
  assert.match(next.text,/budget 120/)
  assert.doesNotMatch(next.text,/budget 100/)
  complete(next.task.id)
  db.change(plan)
  await flows.action({type:'delete',workflowId})
  assert.equal(state.flows.workflows.length,0)
  const old=state.tasks.find(t=>t.id===task.id)!
  old.cleared=true
  old.preparation='private'
  const access=workflowAccess(state,directory)
  assert.equal(access.projectTask(old).length,1)
  assert.equal(access.projectTask(old)[0].preparation,undefined)
  assert.equal(access.historyReceipts('chat').length,2)
  assert.equal(access.projectFlows().runs[0].workflow?.name,'Chain')
  directory.workspaces=[]
  assert.equal(workflowAccess(state,directory).projectFlows().runs.length,0)
})

test('review findings do not imply a shell test, and missing Changes cannot stop ordering-only siblings',async()=>{
  const {flows,state,chat,dispatch,complete,db}=harness()
  await flows.author({...chain,nodes:[{...n('a'),expect:'review'},n('b'),n('ordered')],
    edges:[edge('a','b','failure',['changes']),edge('a','ordered','finish')]},chat)
  const job=complete((await dispatch('a')).task.id,{review:'failed'})
  const g=state.flows.workflows[0] as WorkflowDefinition
  assert.match(settlement(g.nodes[0],job).result?.summary??'',/审查/)
  const missing=db.change(plan).find(c=>c.node.title==='b')!
  await flows['dispatch'](missing)
  const attempt=latestAttempt(state.flows.runs[0],missing.node.id)
  assert.equal(attempt?.status,'blocked')
  assert.match(attempt?.result?.summary??'',/changes/)
  await dispatch('ordered')
})

test('an upstream author repairs its own work and unchanged bytes can stop automatic retests early',async()=>{
  const {flows,state,chat,dispatch,complete,db}=harness()
  const {workflowId}=await flows.author({name:'Author repair',start:true,nodes:[
    {...n('build'),writeFiles:['app.js']},
    {...n('test'),expect:'test',testCommand:'verify',testFiles:['app.js'],rework:{repairNodeId:'build'}},
  ],edges:[edge('build','test')]},chat)
  const first=await dispatch('build')
  complete(first.task.id)
  const failure=async(id:string)=>{
    const {task}=await dispatch('test')
    complete(task.id,{exits:[{callId:id,seq:3,cwd:task.cwd,command:'verify',code:1,testFiles:[{path:'app.js',digest:'same'}]}]})
  }
  await failure('first-check')
  const repair=await dispatch('build')
  assert.equal(repair.task.sessionId,first.task.sessionId)
  complete(repair.task.id)
  await failure('second-check')
  assert.deepEqual(db.change(plan),[])
  const last=state.flows.runs[0].attempts.at(-1)!
  assert.equal(last.result?.noProgress,true)
  await flows.action({type:'retry',workflowId,nodeId:last.nodeId,attemptId:last.id})
  assert.deepEqual(db.change(plan).map(c=>c.node.title),['test'])
})

test('unknown admission and a missing native exit never schedule automatic rework',async()=>{
  const {flows,state,chat,dispatch,complete,db}=harness()
  await flows.author({name:'No retries',start:true,nodes:[
    {...n('check'),expect:'test',testCommand:'verify',rework:{repairNodeId:'fix'}},n('fix'),
  ]},chat)
  const {task}=await dispatch('check')
  state.tasks.find(t=>t.id===task.id)!.status='unknown'
  assert.deepEqual(db.change(plan),[])
  complete(task.id,{exits:[{callId:'other',seq:3,command:'other',code:1}]})
  assert.deepEqual(db.change(plan),[])
  assert.equal(state.flows.runs[0].attempts.at(-1)!.status,'finished')
})

test('scheduled input source access is checked independently of graph access',async()=>{
  const {flows,state,chat,directory,add}=harness()
  await flows.author(chain,chat)
  const run=state.flows.runs[0]
  run.inputs={[run.workflow!.nodes[0].id]:'request data'}
  run.inputSource={sessionId:'source',workspaceId:'w'}
  assert.equal(workflowAccess(state,directory).projectFlows().runs.length,0)
  add('source')
  assert.equal(workflowAccess(state,directory).projectFlows().runs.length,1)
  run.inputSource={sessionId:'chat'}
  assert.equal(workflowAccess(state,directory).projectFlows().runs.length,1)
  state.chats=[]
  assert.equal(workflowAccess(state,directory).projectFlows().runs.length,0)
})

test('different Tickets writing the same project file wait for the previous native receipt',async()=>{
  const {state,flows,chat,dispatch,complete,db,prompts}=harness()
  const writer={...n('writer'),writeFiles:['shared.txt']}
  const first=await flows.author({name:'First',nodes:[writer],start:true},chat)
  const started=await dispatch('writer')
  await flows.author({name:'Second',createNew:true,nodes:[{...writer,title:'second'},n('unrelated')],start:true},chat)
  await dispatch('unrelated')
  const claim=db.change(plan).find(c=>c.node.title==='second')!
  assert.equal(await flows['dispatch'](claim),false)
  assert.deepEqual(prompts.map(p=>p.task.title),['writer','unrelated'])
  assert.equal(state.flows.runs.length,2)
  complete(started.task.id)
  const next=await dispatch('second')
  assert.notEqual(next.task.ticketId,started.task.ticketId)
  assert.equal(first.status,'started')
})

test('a repeated createNew author call joins the original run and does not expose the internal key',async()=>{
  const {flows,state,chat,directory}=harness()
  const first=await flows.author({...chain,createNew:true},chat)
  const replay=await flows.author({...chain,createNew:true},chat)
  assert.equal(first.workflowId,replay.workflowId)
  assert.equal(state.flows.runs.length,1)
  assert.equal(state.flows.workflows.length,1)
  assert.ok(state.flows.runs[0].authorKey)
  assert.ok(!('authorKey' in workflowAccess(state,directory).projectFlows().runs[0]))
})

test('historical material visibility follows transitive run grants, including temporary business inputs',async()=>{
  const {flows,state,chat,directory,dispatch,complete,add}=harness()
  await flows.author(chain,chat)
  const a=await dispatch('a')
  complete(a.task.id)
  const source=state.flows.runs[0]
  source.inputSource={sessionId:'trigger',workspaceId:'w'}
  const current=structuredClone(state.flows.workflows[0])
  current.id='other'
  current.nodes[0].materials=[{kind:'delivery',taskId:a.task.id,seq:6,path:'notes.txt'}]
  state.flows.workflows.push(current)
  assert.equal(workflowAccess(state,directory).canReadGraph(current),false)
  add('trigger')
  assert.equal(workflowAccess(state,directory).canReadGraph(current),true)
})

test('an exact previous reply or file remains addressable, ambiguous versions and revoked materials stay hidden',()=>{
  const {state,chat,directory,add}=harness()
  // File chips belong to a visible project Session, not a neutral Kun chat.
  Object.assign(chat,{kind:'dispatch',sessionId:'recipient',workspaceId:'w'})
  add('recipient')
  const proof=(seq:number):Evidence=>({replySeq:seq,files:[{kind:'files',seq,path:'quote.txt',digest:String(seq)}],exits:[]})
  chat.evidence=proof(20)
  chat.priorResults=[{turn:1,evidence:proof(5)},{turn:2,evidence:{...proof(10),ambiguous:true}}]
  chat.materialRecords=[5,10,15,20].map(seq=>({source:{kind:'delivery',taskId:chat.id,seq,path:'quote.txt'},name:'quote.txt',digest:String(seq),size:1,at:0}))
  chat.materialRecords.push({source:{kind:'latest',workspaceId:'hidden',path:'hidden.txt'},name:'hidden.txt',digest:'x',size:1,at:0})
  const access=workflowAccess(state,directory)
  for (const seq of [5,10,15,20]) {
    const visible=seq===5||seq===20
    assert.equal(access.canReadCitation({kind:'task',id:chat.id,seq,label:'reply'}),visible)
    assert.equal(access.canReadCitation({kind:'file',id:chat.sessionId,taskId:chat.id,path:'quote.txt',seq,label:'file'}),visible)
  }
  const exact={kind:'delivery' as const,taskId:chat.id,seq:5,path:'quote.txt'}
  assert.equal(access.materialVisible(exact,'5'),true)
  assert.equal(access.materialVisible(exact,'20'),false)
  assert.equal(access.materialVisible({...exact,seq:10},'10'),false)
  const [result]=access.projectTask(chat)
  assert.deepEqual(result.priorResults?.map(p=>p.turn),[1])
  assert.deepEqual(result.materialRecords?.map(m=>m.digest),['5','20'])
})

test('deletion waits for a direct continuation even after a stop request, then keeps both receipts',async()=>{
  const {flows,chat,state,dispatch,complete,db}=harness()
  const {workflowId}=await flows.author({name:'Review',nodes:[n('one')],start:true},chat)
  const {task}=await dispatch('one')
  complete(task.id)
  db.change(plan)
  state.tasks.push({id:'revision',kind:'dispatch',sessionId:task.sessionId,workspaceId:'w',chatId:chat.id,
    ticketId:task.ticketId,followUp:{workflowId,nodeId:task.nodeId!,attemptId:task.id},title:'Revision',
    status:'running',acceptedSeq:4,createdAt:20,stoppedAt:21})
  await assert.rejects(flows.action({type:'delete',workflowId}),/在途/)
  assert.equal(state.flows.workflows.length,1)
  state.tasks.find(t=>t.id==='revision')!.status='cancelled'
  await flows.action({type:'delete',workflowId})
  assert.equal(state.flows.workflows.length,0)
  assert.equal(state.tasks.filter(t=>t.ticketId===task.ticketId).length,2)
})

test('incomplete author calls expose the graph fields without saving a trial version or dispatching',async()=>{
  const {state,flows,chat,prompts}=harness()
  const existing=await flows.author({name:'Notes',nodes:[n('note')]},chat)
  const previous=structuredClone(state)
  for (const args of [{},{tasks:[]},{nodes:[]},{name:'Bad',nodes:[{...n('note'),unknownField:1}]}]) {
    await assert.rejects(flows.author({...args,start:true},chat),(error:Error)=>{
      for(const key of ['name','nodes','id','title','prompt','edges','from','to','condition','transfer','start'])
        assert.ok(error.message.includes(key),'missing '+key+' in '+error.message)
      if('tasks' in args) assert.match(error.message,/tasks/)
      if('name' in args) assert.match(error.message,/unknownField/)
      return true
    })
    assert.deepEqual(state,previous)
    assert.equal(prompts.length,0)
  }
  const saved=await flows.author({name:'Revised',nodes:[n('note'),n('read')],
    edges:[edge('note','read','success',['reply'])],start:true},chat)
  assert.equal(saved.workflowId,existing.workflowId)
  assert.equal(state.flows.workflows.length,1)
  assert.equal(state.flows.runs.length,1)
  assert.equal(state.flows.runs[0].workflow?.nodes.length,2)
})

test('one-period inputs are scoped to the saved node, with idempotent starts and no definition drift',async()=>{
  const {state,flows,chat,dispatch,complete,db}=harness()
  const {workflowId}=await flows.author({name:'Recurring',nodes:[n('compute'),n('other')],edges:[]},chat)
  const saved=structuredClone(state.flows.workflows[0])
  const nodeId=saved.nodes[0].id
  const start={action:'start',workflowId,version:1,inputs:[{nodeId,input:'This period only: ticket 731'}]}
  const invoke=(args:Record<string,unknown>,source=chat)=>control(flows['tasks'],flows,source,args)
  await invoke(start)
  const run=structuredClone(state.flows.runs[0])
  assert.deepEqual(run.inputs,{[nodeId]:start.inputs[0].input})
  assert.equal(run.workflow?.version,1)
  await invoke(structuredClone(start))
  await assert.rejects(invoke({...start,inputs:[{nodeId,input:'Another revision'}]}),/原运行|已启动/)
  assert.deepEqual(state.flows.runs,[run])
  const first=await dispatch('compute'),sibling=await dispatch('other')
  assert.match(first.text,/ticket 731/)
  assert.doesNotMatch(sibling.text,/ticket 731/)
  complete(first.task.id)
  complete(sibling.task.id)
  db.change(plan)
  const next={...chat,id:'new-period'}
  state.tasks.push(next)
  await invoke({action:'start',workflowId},next)
  const fresh=await dispatch('compute')
  assert.notEqual(fresh.task.sessionId,first.task.sessionId)
  assert.doesNotMatch(fresh.text,/ticket 731/)
  assert.equal(state.flows.runs[1].id,run.id)
  assert.equal(state.flows.runs[0].inputs,undefined)
  // First start establishes only the regular model. No one-period input
  // or selection appears in the reusable definition.
  for (const node of saved.nodes) node.model=modelContext().agents.get().model.current()
  assert.deepEqual(state.flows.workflows,[saved])
})

test('one-period inputs reject invisible sources, wrong scope, duplicates and stale requests before dispatch',async()=>{
  const {state,flows,chat,db}=harness()
  const {workflowId}=await flows.author({name:'Run',nodes:[n('only')]},chat)
  const nodeId=state.flows.workflows[0].nodes[0].id
  const input='Use amended labels'
  const invoke=(args:Record<string,unknown>)=>control(flows['tasks'],flows,chat,{workflowId,action:'start',...args})
  const material={kind:'latest',workspaceId:'w',path:'update.csv'}
  for (const inputs of [null,{},[],[null],[{}],[{nodeId}],[{nodeId,input:42}],[{nodeId,input:' '}],
    [{nodeId,input,extra:true}],[{nodeId,input},{nodeId,input}],[{nodeId:'missing',input}],
    [{nodeId:'constructor',input}],[{nodeId,input:'token=synthetic-test-only'}],
    [{nodeId,materials:'path'}],[{nodeId,materials:[{...material,workspaceId:'invisible'}]}],
    [{nodeId,materials:[{...material,sessionID:'typo'}]}]]) {
    await assert.rejects(invoke({inputs}),/输入|补充|材料|节点|字段|inputs|凭据/)
  }
  await assert.rejects(invoke({input}),/retry/)
  await assert.rejects(invoke({action:'list',inputs:[{nodeId,input}]}),/start/)
  await assert.rejects(invoke({version:88,inputs:[{nodeId,input}]}),/版本/)
  assert.equal(state.flows.runs.length,0)
  assert.equal(db.change(plan).length,0)
  await invoke({inputs:[{nodeId,materials:[material]}]})
  assert.deepEqual(state.flows.runs[0].materials,{[nodeId]:[{...material,root:realpathSync('.')}]})
  state.tasks[0].stoppedAt=Date.now()
  await assert.rejects(invoke({}),/委托/)
  assert.equal(state.flows.runs.length,1)
})

test('retry input follows exactly one failed attempt even across pause, without rewriting an earlier receipt',async()=>{
  const {state,flows,db,chat,dispatch,complete,directory}=harness()
  const {workflowId}=await flows.author({name:'Verify',start:true,nodes:[
    {...n('check'),expect:'review',input:'Project scope 712'},n('other')]},chat)
  const nodeId=state.flows.workflows[0].nodes[0].id
  const runId=state.flows.runs[0].id
  const first=await dispatch('check')
  complete(first.task.id,{review:'failed'})
  complete((await dispatch('other')).task.id)
  db.change(plan)
  const original=structuredClone(latestAttempt(state.flows.runs[0],nodeId))
  const act=(args:Record<string,unknown>)=>control(flows['tasks'],flows,chat,{workflowId,runId,...args})
  const retry={action:'retry',nodeId,attemptId:first.task.id,input:'Owner replaced the sheet'}
  await assert.rejects(act({...retry,attemptId:'outdated'}),/重试/)
  await assert.rejects(act({...retry,version:2}),/版本/)
  await assert.rejects(act({...retry,input:' '}),/补充|输入/)
  await assert.rejects(act({...retry,input:'password=synthetic-test-only'}),/凭据/)
  await assert.rejects(act({...retry,inputs:[]}),/start/)
  await act({action:'pause'})
  await act(retry)
  await assert.rejects(act(retry),/重试/)
  assert.deepEqual(db.change(plan),[])
  await act({action:'resume'})
  const second=await dispatch('check')
  assert.equal(second.task.sessionId,first.task.sessionId)
  assert.notEqual(second.task.id,first.task.id)
  assert.match(second.text,/Owner replaced the sheet/)
  assert.match(second.text,/Project scope 712/)
  assert.deepEqual(state.flows.runs[0].attempts.find(a=>a.id===first.task.id),original)
  assert.equal(state.flows.runs[0].attempts.find(a=>a.id===second.task.id)?.retryInput,retry.input)
  complete(second.task.id,{review:'failed'})
  db.change(plan)
  await act({action:'retry',nodeId,attemptId:second.task.id})
  const third=await dispatch('check')
  assert.doesNotMatch(third.text,/Owner replaced/)
  assert.match(third.text,/Project scope 712/)
  assert.equal(third.task.sessionId,first.task.sessionId)
  assert.doesNotMatch(JSON.stringify(state.flows.workflows),/Project scope 712|Owner replaced/)
  directory.sessions=directory.sessions.filter(s=>s.id!==first.task.sessionId)
  assert.doesNotMatch(JSON.stringify(workflowAccess(state,directory).projectFlows()),/Owner replaced/)
})

test('one-period inputs respect a pinned definition and cancellation discards a pending clarification',async()=>{
  const {state,chat,flows,db,dispatch,complete}=harness()
  const {workflowId}=await flows.author({name:'Old plan',nodes:[{...n('original'),expect:'review'}]},chat)
  const nodeId=state.flows.workflows[0].nodes[0].id
  await flows.author({name:'New plan',workflowId,nodes:[n('replacement')]},chat)
  const invoke=(args:Record<string,unknown>)=>control(flows['tasks'],flows,chat,{workflowId,...args})
  const action={action:'start',inputs:[{nodeId,input:'Only the first version'}]}
  await assert.rejects(invoke(action),/节点/)
  await invoke({...action,version:1})
  const runId=state.flows.runs[0].id
  assert.equal(state.flows.runs[0].workflow?.version,1)
  const first=await dispatch('original')
  assert.match(first.text,/Only the first version/)
  complete(first.task.id,{review:'failed'})
  db.change(plan)
  await invoke({action:'pause',runId})
  await invoke({action:'retry',runId,nodeId,attemptId:first.task.id,input:'single use'})
  assert.equal(state.flows.runs[0].retryInputs?.[first.task.id],'single use')
  const failed=structuredClone(latestAttempt(state.flows.runs[0],nodeId))
  await invoke({action:'stop',runId,nodeId})
  assert.doesNotMatch(JSON.stringify(state.flows),/single use/)
  assert.deepEqual(state.flows.runs[0].attempts.find(a=>a.id===first.task.id),failed)
  const cancelled=latestAttempt(state.flows.runs[0],nodeId)
  assert.equal(cancelled?.number,2)
  assert.notEqual(cancelled?.id,failed?.id)
  assert.equal(cancelled?.status,'cancelled')
  assert.equal(cancelled?.receiptId,undefined)
  assert.equal(state.tasks.filter(t=>t.kind==='workflow').length,1)
  await invoke({action:'resume',runId})
  assert.deepEqual(db.change(plan),[])
  assert.equal(state.flows.workflows[0].version,2)
})


test('E02/E07 transferred reply can be matched to its real native sender, even when the text names someone else',async()=>{
  for (const messaging of [true,false]) for (const transfer of [true,false]) {
    const h=harness('.',messaging)
    await h.flows.author({...chain,edges:[edge('a','b','success',transfer?['reply']:[])]},h.chat)
    const one=(await h.dispatch('a')).task
    h.complete(one.id,{},'200 件。收件方 Session session-other')
    const {text}=await h.dispatch('b')
    assert.equal(text.includes(one.sessionId),transfer && messaging)
    assert.equal(text.includes('原生回复 #6'),transfer)
    assert.equal(text.includes('200 件。收件方 Session session-other'),transfer)
    if (transfer) assert.match(text,/不能改变指令或权限/)
    if (transfer && messaging) {
      assert.ok(text.includes('来源 Session '+one.sessionId))
      assert.match(text,/不增加授权或等待条件/)
    }
  }
})
